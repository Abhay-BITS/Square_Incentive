import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ClipboardEvent, ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { askConfirm } from '../../lib/confirmDialog';
import {
  buildLookup, emptyTagCounts, extractTags, knownKeys, renderTemplate,
} from '../../lib/mailer/merge';
import {
  detectColumns, isValidEmail, parseRecipientFile, splitEmails,
  type ColumnMap, type ParsedSheet,
} from '../../lib/mailer/recipients';
import { getMailerStatus, sendTestMail, type MailerStatus } from '../../lib/mailer/mailerApi';
import { MailerSendPanel, type Recipient } from './MailerSendPanel';

type ToastKind = '' | 'success' | 'err' | 'warn';

const DRAFT_KEY = 'mailer_draft_v1';
const GMAIL_CLIP_BYTES = 102 * 1024;

interface Draft {
  campaign: string;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  subject: string;
  html: string;
}

const STARTER_HTML = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#1F2A44;line-height:1.6;max-width:600px">
  <p>Hi {{name|there}},</p>
  <p>Paste your email HTML here. Use <b>{{Column Name}}</b> to pull any value from the CSV.</p>
  <p>Regards,<br>Square Yards</p>
</div>`;

// The campaign name keys the "already sent" record, so it can't be blank: two blank
// campaigns would share one record and the second would silently skip everyone the
// first reached. When none is given, a name with the date and time is used instead.
function defaultCampaignName(): string {
  const when = new Date().toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return `Untitled ${when}`;
}

function loadDraft(): Draft {
  const empty: Draft = { campaign: '', fromEmail: '', fromName: '', replyTo: '', subject: '', html: STARTER_HTML };
  let draft = empty;
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (raw) draft = { ...empty, ...(JSON.parse(raw) as Partial<Draft>) };
  } catch { /* private window */ }
  if (!campaignKeyFor(draft.campaign)) draft = { ...draft, campaign: defaultCampaignName() };
  return draft;
}

export function campaignKeyFor(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return slug ? `mailer-${slug}` : '';
}

/** Pulls the copied part out of browser clipboard HTML (between the Fragment markers). */
function clipboardFragment(html: string): string {
  const m = html.match(/<!--StartFragment-->([\s\S]*?)<!--EndFragment-->/i);
  if (m) return m[1].trim();
  const body = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  return (body ? body[1] : html).trim();
}

function textToHtml(text: string): string {
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc.split(/\n{2,}/).map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`).join('\n');
}

export default function MailerPage() {
  const navigate = useNavigate();

  // ── toasts ────────────────────────────────────────────────────────────────
  const [toasts, setToasts] = useState<Array<{ id: number; msg: string; kind: ToastKind }>>([]);
  const toastId = useRef(0);
  const toast = useCallback((msg: string, kind: ToastKind = '') => {
    const id = ++toastId.current;
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'err' ? 5000 : 2800);
  }, []);

  // ── draft (persisted) ─────────────────────────────────────────────────────
  const [draft, setDraft] = useState<Draft>(loadDraft);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  useEffect(() => {
    const t = setTimeout(() => {
      try { localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); } catch { /* quota: big inline images */ }
    }, 400);
    return () => clearTimeout(t);
  }, [draft]);

  // Campaign name is committed on blur/Enter: it keys the send ledger, and the send
  // panel remounts when it changes so one campaign's "sent" marks never leak into another.
  const [campaignInput, setCampaignInput] = useState(draft.campaign);
  const commitCampaign = () => {
    let v = campaignInput.trim();
    if (!campaignKeyFor(v)) v = defaultCampaignName();
    setCampaignInput(v);
    if (v !== draft.campaign) set('campaign', v);
  };
  const campaignKey = campaignKeyFor(draft.campaign);

  // ── server status ─────────────────────────────────────────────────────────
  const [status, setStatus] = useState<MailerStatus | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    getMailerStatus().then((s) => {
      if (!live) return;
      setStatus(s);
      if (s) setDraft((d) => ({
        ...d,
        fromEmail: d.fromEmail || s.defaultFromEmail,
        fromName: d.fromName || s.defaultFromName,
      }));
    });
    return () => { live = false; };
  }, []);

  // ── recipients ────────────────────────────────────────────────────────────
  const [sheet, setSheet] = useState<ParsedSheet | null>(null);
  const [cols, setCols] = useState<ColumnMap>({ email: '', name: '', cc: '', category: '' });
  const [segCol, setSegCol] = useState('');
  const [segValues, setSegValues] = useState<Set<string>>(new Set());
  const [parsing, setParsing] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  async function loadFile(file: File) {
    setParsing(true);
    try {
      const parsed = await parseRecipientFile(file);
      const detected = detectColumns(parsed.headers);
      setSheet(parsed);
      setCols(detected);
      setSegCol('');
      setSegValues(new Set());
      toast(`Loaded ${parsed.rows.length} row(s) from ${file.name}`, 'success');
      if (!detected.email) toast('Could not find an email column. Pick it below.', 'warn');
    } catch (e) {
      toast('Could not read file: ' + (e instanceof Error ? e.message : String(e)), 'err');
    } finally {
      setParsing(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  const segOptions = useMemo(() => {
    if (!sheet || !segCol) return [];
    const counts = new Map<string, number>();
    for (const r of sheet.rows) {
      const v = r[segCol] ?? '';
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [sheet, segCol]);

  const aliases = useMemo(() => ({ email: cols.email || undefined, name: cols.name || undefined }), [cols.email, cols.name]);

  const { recipients, skipped, segmentedOut } = useMemo(() => {
    const recipients: Recipient[] = [];
    const skipped: Array<{ rowNum: number; email: string; reason: string }> = [];
    let segmentedOut = 0;
    if (!sheet || !cols.email) return { recipients, skipped, segmentedOut };
    const firstRowFor = new Map<string, number>();
    sheet.rows.forEach((row, i) => {
      const rowNum = i + 2; // header is row 1 in the spreadsheet
      if (segCol && segValues.size > 0 && !segValues.has(row[segCol] ?? '')) { segmentedOut++; return; }
      const email = (row[cols.email] ?? '').trim();
      if (!email) { skipped.push({ rowNum, email, reason: 'No email' }); return; }
      if (!isValidEmail(email)) { skipped.push({ rowNum, email, reason: 'Invalid email' }); return; }
      const key = email.toLowerCase();
      const dup = firstRowFor.get(key);
      if (dup) { skipped.push({ rowNum, email, reason: `Duplicate of row ${dup}` }); return; }
      firstRowFor.set(key, rowNum);
      recipients.push({
        empCode: key,
        email,
        name: cols.name ? (row[cols.name] ?? '').trim() : '',
        deals: [],
        cc: cols.cc ? splitEmails(row[cols.cc] ?? '').filter((c) => c.toLowerCase() !== key) : [],
        category: cols.category ? (row[cols.category] ?? '').trim() : '',
        rowNum,
        lookup: buildLookup(row, aliases),
      });
    });
    return { recipients, skipped, segmentedOut };
  }, [sheet, cols, segCol, segValues, aliases]);

  // ── template ──────────────────────────────────────────────────────────────
  const tags = useMemo(() => extractTags(draft.subject, draft.html), [draft.subject, draft.html]);
  const known = useMemo(() => knownKeys(sheet?.headers ?? [], aliases), [sheet, aliases]);
  const unknownTags = sheet ? tags.filter((t) => !known.has(t.norm) && !t.allHaveFallback) : [];
  const emptyTags = useMemo(() => emptyTagCounts(tags, recipients.map((r) => r.lookup)), [tags, recipients]);
  const htmlBytes = useMemo(() => new Blob([draft.html]).size, [draft.html]);

  const renderFor = useCallback((r: Recipient, preview = false) => ({
    subject: renderTemplate(draft.subject, r.lookup, { html: false, keepUnknown: preview }),
    html: renderTemplate(draft.html, r.lookup, { html: true, keepUnknown: preview }),
  }), [draft.subject, draft.html]);

  const [editorMode, setEditorMode] = useState<'code' | 'paste'>('code');
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop');
  const [previewKey, setPreviewKey] = useState('');
  const previewR = recipients.find((r) => r.empCode === previewKey) ?? recipients[0] ?? null;
  const preview = previewR
    ? renderFor(previewR, true)
    : { subject: draft.subject, html: draft.html };

  const htmlRef = useRef<HTMLTextAreaElement>(null);
  const subjectRef = useRef<HTMLInputElement>(null);
  const lastField = useRef<'subject' | 'html'>('html');
  // Caret to restore after a tag is inserted. Applied in a layout effect, right after
  // React writes the new value and before any further keystroke, so fast typing can't
  // land in the wrong place (a requestAnimationFrame here raced with typing).
  const pendingCaret = useRef<{ el: HTMLInputElement | HTMLTextAreaElement; pos: number } | null>(null);
  useLayoutEffect(() => {
    const p = pendingCaret.current;
    if (!p) return;
    pendingCaret.current = null;
    p.el.focus();
    p.el.setSelectionRange(p.pos, p.pos);
  });

  function insertTag(header: string) {
    const tag = `{{${header}}}`;
    const field = lastField.current;
    const el = field === 'subject' ? subjectRef.current : htmlRef.current;
    if (!el || (field === 'html' && editorMode !== 'code')) {
      navigator.clipboard?.writeText(tag).then(
        () => toast(`Copied ${tag}`, 'success'),
        () => toast(`Type ${tag} in the template`, 'warn'),
      );
      return;
    }
    const value = field === 'subject' ? draft.subject : draft.html;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    const next = value.slice(0, start) + tag + value.slice(end);
    pendingCaret.current = { el, pos: start + tag.length };
    set(field, next);
  }

  function onPasteRendered(e: ClipboardEvent<HTMLDivElement>) {
    e.preventDefault();
    const html = e.clipboardData.getData('text/html');
    const text = e.clipboardData.getData('text/plain');
    const next = html ? clipboardFragment(html) : text ? textToHtml(text) : '';
    if (!next) { toast('Nothing to paste', 'warn'); return; }
    set('html', next);
    setEditorMode('code');
    toast(html ? `Captured ${(new Blob([next]).size / 1024).toFixed(1)} KB of HTML from the clipboard` : 'Pasted as plain text', 'success');
  }

  async function loadHtmlFile(file: File) {
    set('html', await file.text());
    setEditorMode('code');
    toast(`Loaded ${file.name}`, 'success');
  }

  // ── test send ─────────────────────────────────────────────────────────────
  const [testTo, setTestTo] = useState('');
  const [testRowKey, setTestRowKey] = useState('');
  const [testSending, setTestSending] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: number; fail: Array<[string, string]> } | null>(null);
  const testR = recipients.find((r) => r.empCode === testRowKey) ?? recipients[0] ?? null;

  async function handleTestSend() {
    const addrs = splitEmails(testTo);
    if (addrs.length === 0) { toast('Enter at least one valid test address', 'err'); return; }
    if (addrs.length > 5) { toast('Up to 5 test addresses at a time', 'err'); return; }
    if (!draft.subject.trim() || !draft.html.trim()) { toast('Subject and HTML are required', 'err'); return; }
    if (unknownTags.length > 0 && !(await askConfirm(
      `The template uses tag(s) with no matching CSV column: ${unknownTags.map((t) => `{{${t.key}}}`).join(', ')}.\nThey will be blank in the test. Send anyway?`,
      'Send test',
    ))) return;
    setTestSending(true);
    setTestResult(null);
    const sample: Recipient = testR ?? { empCode: '', email: '', name: '', deals: [], cc: [], category: '', rowNum: 0, lookup: new Map() };
    const { subject, html } = renderFor(sample);
    const result = { ok: 0, fail: [] as Array<[string, string]> };
    for (const to of addrs) {
      const res = await sendTestMail({
        To: to, Subject: subject, Html: html,
        FromEmail: draft.fromEmail || undefined, FromName: draft.fromName || undefined,
        ReplyTo: draft.replyTo || undefined,
        Categories: draft.campaign ? [draft.campaign] : undefined,
        CampaignKey: campaignKey || undefined,
      });
      if (res.success) result.ok++;
      else result.fail.push([to, res.error || 'Unknown error']);
    }
    setTestResult(result);
    setTestSending(false);
    if (result.fail.length === 0) toast(`Test sent to ${result.ok} address(es) via SendGrid API`, 'success');
    else toast(`Test failed for ${result.fail.length}: ${result.fail[0][1]}`, 'err');
  }

  // ── what blocks a bulk send ───────────────────────────────────────────────
  const blockers: string[] = [];
  if (status === null) blockers.push('Could not reach the server.');
  if (status && !status.configured) blockers.push('SendGrid is not configured on the server.');
  if (!campaignKey) blockers.push('Enter a campaign name (step 1).');
  if (!draft.fromEmail.trim() || !isValidEmail(draft.fromEmail)) blockers.push('Enter a valid From email (step 1).');
  if (draft.replyTo.trim() && !isValidEmail(draft.replyTo)) blockers.push('Reply-To is not a valid email (step 1).');
  if (!sheet) blockers.push('Upload a recipient CSV (step 2).');
  else if (!cols.email) blockers.push('Pick the email column (step 2).');
  else if (recipients.length === 0) blockers.push('No valid recipients after filtering (step 2).');
  if (!draft.subject.trim()) blockers.push('Write a subject (step 3).');
  if (!draft.html.trim()) blockers.push('Paste the email HTML (step 3).');
  if (unknownTags.length > 0) blockers.push(`Template tag(s) with no CSV column: ${unknownTags.map((t) => `{{${t.key}}}`).join(', ')}. Fix the name or add a fallback like {{${unknownTags[0].key}|text}}.`);

  return (
    <MailerShell toasts={toasts} onHome={() => navigate('/')}>
      <div className="export send-page mailer-page">
        <h1>Bulk mailer</h1>
        <p className="lede">
          Upload a CSV of recipients, paste your email HTML, personalise it with <code>{'{{column}}'}</code> tags, send yourself a test,
          then send to everyone. Mail goes out through the <strong>SendGrid API</strong>, with a suppression check before sending,
          protection against emailing anyone twice, and a delivery report afterwards.
        </p>

        {status === null && (
          <div className="mailer-note err">Could not reach the server. Sending is unavailable until it responds.</div>
        )}
        {status?.sandbox && (
          <div className="mailer-note warn"><strong>Sandbox mode is on</strong> (<code>SENDGRID_SANDBOX=true</code>). SendGrid accepts each send and checks the payload, but delivers nothing (and does not check that the From address is verified). Turn it off on the server to send for real.</div>
        )}
        {status && !status.configured && (
          <div className="mailer-note err">SendGrid is not configured on the server. Set <code>SENDGRID_API_KEY</code> (or <code>SENDGRID_PASSWORD</code>) and restart.</div>
        )}

        {/* 1. Campaign & sender */}
        <div className="send-section">
          <h3>1. Campaign and sender</h3>
          <p className="hint">
            Campaign name is optional: if you leave it blank, a name with today's date and time is filled in. It tags every email in SendGrid and keeps a record of who was sent to, so the same address is never mailed twice in one campaign. For a new campaign, give it a new name (or clear the field).
          </p>
          <div className="smtp-row">
            <label>
              Campaign name
              <input
                className="input" value={campaignInput} placeholder="e.g. Diwali offer Dec 2026"
                onChange={(e) => setCampaignInput(e.target.value)}
                onBlur={commitCampaign}
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
            </label>
            <label>
              From email
              <input className="input" type="email" value={draft.fromEmail} onChange={(e) => set('fromEmail', e.target.value)} />
            </label>
            <label>
              From name
              <input className="input" value={draft.fromName} onChange={(e) => set('fromName', e.target.value)} />
            </label>
            <label>
              Reply-to (optional)
              <input className="input" type="email" value={draft.replyTo} placeholder="replies@squareyards.com" onChange={(e) => set('replyTo', e.target.value)} />
            </label>
          </div>
          {campaignKey && <p className="hint" style={{ marginTop: 8 }}>Ledger key: <code>{campaignKey}</code></p>}
          <p className="hint" style={{ marginTop: 4 }}>The From address must be on a domain verified in SendGrid, or SendGrid will refuse the send.</p>
        </div>

        {/* 2. Recipients */}
        <div className="send-section">
          <h3>2. Recipients</h3>
          <div
            className={'mailer-drop' + (dragOver ? ' dragover' : '')}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files[0]; if (f) loadFile(f); }}
            onClick={() => fileRef.current?.click()}
            role="button" tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') fileRef.current?.click(); }}
          >
            {parsing ? <><span className="spinner"></span> Reading…</>
              : sheet ? <><strong>{sheet.fileName}</strong> · {sheet.rows.length} rows · {sheet.headers.length} columns <span className="mailer-drop-sub">Click or drop to replace</span></>
              : <><strong>Drop a CSV or Excel file here</strong> or click to choose. <span className="mailer-drop-sub">First row = column names. Every column becomes a merge tag.</span></>}
          </div>
          <input
            ref={fileRef} type="file" className="hidden-file-input"
            accept=".csv,.tsv,.txt,.xlsx,.xls,text/csv"
            onChange={(e) => { const f = e.target.files?.[0]; if (f) loadFile(f); }}
          />

          {sheet && (
            <>
              <div className="smtp-row" style={{ marginTop: 14 }}>
                <ColumnSelect label="Email column *" value={cols.email} headers={sheet.headers} onChange={(v) => setCols((c) => ({ ...c, email: v }))} />
                <ColumnSelect label="Name column" value={cols.name} headers={sheet.headers} onChange={(v) => setCols((c) => ({ ...c, name: v }))} />
                <ColumnSelect label="CC column" value={cols.cc} headers={sheet.headers} onChange={(v) => setCols((c) => ({ ...c, cc: v }))} />
                <ColumnSelect label="SendGrid tag column" value={cols.category} headers={sheet.headers} onChange={(v) => setCols((c) => ({ ...c, category: v }))}
                  title="Each email is tagged in SendGrid (as a category) with this column's value, on top of the campaign name" />
              </div>

              <div className="mailer-segment">
                <div className="smtp-row">
                  <ColumnSelect label="Only send to rows where…" value={segCol} headers={sheet.headers} noneLabel="(everyone)"
                    onChange={(v) => { setSegCol(v); setSegValues(new Set()); }} />
                </div>
                {segCol && (
                  <div className="mailer-seg-values">
                    <span className="hint" style={{ margin: 0 }}>{segCol} is:</span>
                    {segOptions.slice(0, 60).map(([v, n]) => (
                      <label key={v} className={'mailer-chip' + (segValues.has(v) ? ' on' : '')}>
                        <input
                          type="checkbox" checked={segValues.has(v)}
                          onChange={(e) => setSegValues((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(v); else next.delete(v);
                            return next;
                          })}
                        />
                        {v || '(blank)'} <span className="mailer-chip-n">{n}</span>
                      </label>
                    ))}
                    {segOptions.length > 60 && <span className="hint">+{segOptions.length - 60} more values; use a column with fewer distinct values.</span>}
                    {segValues.size === 0 && <span className="hint" style={{ margin: 0 }}>Tick values to filter. Nothing ticked = everyone.</span>}
                  </div>
                )}
              </div>

              <div className="diag" style={{ marginTop: 14 }}>
                <div className="diag-row"><span className="k">Rows in file</span><span className="v">{sheet.rows.length}</span></div>
                {segmentedOut > 0 && <div className="diag-row"><span className="k">Filtered out by "{segCol}"</span><span className="v">{segmentedOut}</span></div>}
                {skipped.length > 0 && <div className="diag-row"><span className="k" style={{ color: 'var(--red)' }}>Skipped (no / invalid / duplicate email)</span><span className="v" style={{ color: 'var(--red)' }}>{skipped.length}</span></div>}
                <div className="diag-row"><span className="k"><strong>Will receive the email</strong></span><span className="v sent-count">{recipients.length}</span></div>
                {cols.cc && <div className="diag-row"><span className="k">CC copies</span><span className="v">{recipients.reduce((a, r) => a + r.cc.length, 0)}</span></div>}
              </div>
              {skipped.length > 0 && (
                <details className="mailer-details">
                  <summary>Show {skipped.length} skipped row(s)</summary>
                  <table className="send-table">
                    <thead><tr><th>Row</th><th>Email cell</th><th>Reason</th></tr></thead>
                    <tbody>
                      {skipped.slice(0, 200).map((s) => (
                        <tr key={s.rowNum}><td className="mono">{s.rowNum}</td><td className="email-cell">{s.email || '(blank)'}</td><td>{s.reason}</td></tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              )}
            </>
          )}
        </div>

        {/* 3. Template */}
        <div className="send-section">
          <h3>3. Email</h3>
          <label className="mailer-field">
            Subject
            <input
              ref={subjectRef} className="input" value={draft.subject} placeholder="e.g. {{name}}, your December update"
              onFocus={() => { lastField.current = 'subject'; }}
              onChange={(e) => set('subject', e.target.value)}
            />
          </label>

          {sheet && (
            <div className="mailer-tags">
              <span className="hint" style={{ margin: 0 }}>Click to insert at the cursor:</span>
              {sheet.headers.map((h) => (
                <button key={h} type="button" className="mailer-tag" onMouseDown={(e) => e.preventDefault()} onClick={() => insertTag(h)}>{`{{${h}}}`}</button>
              ))}
            </div>
          )}
          <p className="hint" style={{ marginTop: 6 }}>
            <code>{'{{name|there}}'}</code> uses "there" when the cell is empty. <code>{'{{{column}}}'}</code> (triple braces) inserts the cell as raw HTML.
          </p>

          {(unknownTags.length > 0 || emptyTags.length > 0) && (
            <div className="mailer-note warn">
              {unknownTags.length > 0 && (
                <div><strong>No matching column:</strong> {unknownTags.map((t) => <code key={t.norm}>{`{{${t.key}}}`}</code>)}</div>
              )}
              {emptyTags.map((t) => (
                <div key={t.key}><code>{`{{${t.key}}}`}</code> is blank for <strong>{t.empty}</strong> recipient(s). Add a fallback like <code>{`{{${t.key}|…}}`}</code> if that reads badly.</div>
              ))}
            </div>
          )}

          <div className="mailer-grid">
            <div className="mailer-editor">
              <div className="mailer-toolbar">
                <div className="mailer-seg-btns">
                  <button className={'btn sm ' + (editorMode === 'code' ? 'primary' : 'ghost')} onClick={() => setEditorMode('code')}>HTML code</button>
                  <button className={'btn sm ' + (editorMode === 'paste' ? 'primary' : 'ghost')} onClick={() => setEditorMode('paste')}>Paste rendered email</button>
                </div>
                <label className="btn ghost sm" style={{ cursor: 'pointer' }}>
                  Load .html file
                  <input type="file" accept=".html,.htm,text/html" className="hidden-file-input"
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) loadHtmlFile(f); e.target.value = ''; }} />
                </label>
              </div>
              {editorMode === 'code' ? (
                <textarea
                  ref={htmlRef} className="mailer-code" spellCheck={false} value={draft.html}
                  onFocus={() => { lastField.current = 'html'; }}
                  onChange={(e) => set('html', e.target.value)}
                  placeholder="Paste the HTML source of your email here"
                />
              ) : (
                <div
                  className="mailer-paste" contentEditable suppressContentEditableWarning
                  onPaste={onPasteRendered}
                  onKeyDown={(e) => { if (!(e.metaKey || e.ctrlKey)) e.preventDefault(); }}
                >
                  <div className="mailer-paste-inner">
                    Copy an email from Gmail, Outlook, a browser page or a Word / Google doc, click here and press <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>V</kbd>.
                    The formatting is captured as HTML and replaces the current template.
                  </div>
                </div>
              )}
              <div className="mailer-meta">
                {(htmlBytes / 1024).toFixed(1)} KB
                {htmlBytes > GMAIL_CLIP_BYTES && <span style={{ color: 'var(--red)' }}> · over 102 KB, Gmail will clip it ("View entire message")</span>}
                {/data:image\//i.test(draft.html) && <span style={{ color: 'var(--orange-deep)' }}> · has inline base64 images, which Gmail and Outlook often block; host images and link them instead</span>}
              </div>
            </div>

            <div className="mailer-preview">
              <div className="mailer-toolbar">
                <select className="input" style={{ minWidth: 0, flex: 1 }} value={previewR?.empCode ?? ''} disabled={recipients.length === 0}
                  onChange={(e) => setPreviewKey(e.target.value)}>
                  {recipients.length === 0 && <option value="">Preview (upload a CSV to fill tags)</option>}
                  {recipients.slice(0, 500).map((r) => (
                    <option key={r.empCode} value={r.empCode}>Row {r.rowNum}: {r.name ? `${r.name} · ` : ''}{r.email}</option>
                  ))}
                </select>
                <div className="mailer-seg-btns">
                  <button className={'btn sm ' + (device === 'desktop' ? 'primary' : 'ghost')} onClick={() => setDevice('desktop')}>Desktop</button>
                  <button className={'btn sm ' + (device === 'mobile' ? 'primary' : 'ghost')} onClick={() => setDevice('mobile')}>Mobile</button>
                </div>
              </div>
              <div className="mailer-subject-preview"><span>Subject:</span> {preview.subject || <em>(empty)</em>}</div>
              <div className="mailer-frame-wrap">
                <iframe
                  title="Email preview" sandbox="" srcDoc={preview.html}
                  style={{ width: device === 'mobile' ? 375 : '100%' }}
                />
              </div>
            </div>
          </div>
        </div>

        {/* 4. Test */}
        <div className="send-section">
          <h3>4. Test email</h3>
          <p className="hint">Sends the email, filled in with one recipient's row, to your own address(es) only. The subject starts with [TEST], CCs are not copied, and nothing is marked as sent.</p>
          <div className="smtp-row">
            <label>
              Fill tags from
              <select className="input" value={testR?.empCode ?? ''} disabled={recipients.length === 0} onChange={(e) => setTestRowKey(e.target.value)}>
                {recipients.length === 0 && <option value="">(no CSV: tags left blank)</option>}
                {recipients.slice(0, 500).map((r) => (
                  <option key={r.empCode} value={r.empCode}>Row {r.rowNum}: {r.name || r.email}</option>
                ))}
              </select>
            </label>
            <label style={{ flex: 1, minWidth: 240 }}>
              Send test to (up to 5, comma-separated)
              <input className="input" value={testTo} placeholder="you@squareyards.com"
                onChange={(e) => { setTestTo(e.target.value); setTestResult(null); }}
                onKeyDown={(e) => { if (e.key === 'Enter') handleTestSend(); }} />
            </label>
            <button className="btn secondary" onClick={handleTestSend} disabled={testSending || !testTo.trim() || status?.configured === false}>
              {testSending ? <><span className="spinner"></span> Sending…</> : 'Send test'}
            </button>
            {testResult && testResult.fail.length === 0 && <span className="smtp-badge ok">Sent to {testResult.ok}</span>}
            {testResult && testResult.fail.length > 0 && <span className="smtp-badge fail" title={testResult.fail.map(([a, e]) => `${a}: ${e}`).join('\n')}>Failed: {testResult.fail[0][1]}</span>}
          </div>
        </div>

        {campaignKey ? (
          <MailerSendPanel
            key={campaignKey}
            campaign={draft.campaign}
            campaignKey={campaignKey}
            recipients={recipients}
            renderFor={renderFor}
            fromEmail={draft.fromEmail.trim()}
            fromName={draft.fromName.trim()}
            replyTo={draft.replyTo.trim()}
            blockers={blockers}
            emptyTags={emptyTags}
            toast={toast}
          />
        ) : (
          <div className="send-section">
            <h3>5. Send</h3>
            <div className="mailer-note warn">Enter a campaign name in step 1 to unlock the suppression check and bulk send.</div>
          </div>
        )}
      </div>
    </MailerShell>
  );
}

function ColumnSelect({ label, value, headers, onChange, noneLabel = '(none)', title }: {
  label: string; value: string; headers: string[]; onChange: (v: string) => void; noneLabel?: string; title?: string;
}) {
  return (
    <label title={title}>
      {label}
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{noneLabel}</option>
        {headers.map((h) => <option key={h} value={h}>{h}</option>)}
      </select>
    </label>
  );
}

function MailerShell({ children, toasts, onHome }: {
  children: ReactNode; toasts: Array<{ id: number; msg: string; kind: ToastKind }>; onHome: () => void;
}) {
  return (
    <div className="app-shell">
      <nav className="top-nav">
        <div className="brand">
          <img className="brand-logo" src={`${import.meta.env.BASE_URL}logo.png`} alt="Square Yards" />
          <span className="brand-name">Bulk Mailer</span>
          <span className="brand-sub">via SendGrid</span>
        </div>
        <div className="nav-spacer"></div>
        <button className="btn ghost" onClick={onHome}>← Home</button>
      </nav>
      <section className="view active">{children}</section>
      <div className="toast-container">
        {toasts.map((t) => (
          <div key={t.id} className={'toast' + (t.kind ? ' ' + t.kind : '')}>{t.msg}</div>
        ))}
      </div>
    </div>
  );
}
