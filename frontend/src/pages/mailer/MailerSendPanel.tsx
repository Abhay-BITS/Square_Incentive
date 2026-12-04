import { Fragment, useCallback, useMemo, useState } from 'react';
import { useSendCycle, type SendableRm } from '../../lib/useSendCycle';
import { sendMail } from '../../lib/mailer/mailerApi';
import { ReconcileModal } from '../../components/ReconcileModal';

export interface Recipient extends SendableRm {
  /** Lower-cased email: the send-ledger key, so one address is mailed once per campaign. */
  empCode: string;
  email: string;
  name: string;
  deals: never[];
  cc: string[];
  category: string;
  rowNum: number;
  lookup: Map<string, string>;
}

type ToastKind = '' | 'success' | 'err' | 'warn';

interface Props {
  campaign: string;
  campaignKey: string;
  recipients: Recipient[];
  renderFor: (r: Recipient, preview?: boolean) => { subject: string; html: string };
  fromEmail: string;
  fromName: string;
  replyTo: string;
  blockers: string[];
  emptyTags: Array<{ key: string; empty: number }>;
  toast: (msg: string, kind?: ToastKind) => void;
}

const storageKey = (key: string) => `mailer_sent_${key}`;
const getCc = (r: Recipient) => r.cc;

// Steps 5 and 6 of the mailer: suppression preflight and the bulk send. Built on the
// same useSendCycle hook as the incentive send pages (6 in parallel, pause, retry,
// server ledger, auto-reset of suppressed "sent" rows). Remounted per campaign.
export function MailerSendPanel(props: Props) {
  const { campaign, campaignKey, recipients, renderFor, fromEmail, fromName, replyTo, blockers, emptyTags, toast } = props;

  const sendEmail = useCallback(async (r: Recipient, cc: string[], _u?: string, _p?: string, fe?: string, fn?: string) => {
    const { subject, html } = renderFor(r);
    return sendMail({
      To: r.email,
      ToName: r.name || undefined,
      Cc: cc.length > 0 ? cc : undefined,
      Subject: subject,
      Html: html,
      FromEmail: fe || undefined,
      FromName: fn || undefined,
      ReplyTo: replyTo || undefined,
      Categories: [campaign, r.category].filter(Boolean),
      CampaignKey: campaignKey,
      RecipientKey: r.empCode,
    }, r.empCode);
  }, [renderFor, replyTo, campaign, campaignKey]);

  const cycle = useSendCycle<Recipient>({
    rms: recipients, ddShort: campaignKey, storageKey, getCc, sendEmail, fromEmail, fromName, toast,
  });

  const [filter, setFilter] = useState<'all' | 'pending' | 'sent' | 'failed' | 'suppressed'>('all');
  const [search, setSearch] = useState('');
  const [previewR, setPreviewR] = useState<Recipient | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [reconcileOpen, setReconcileOpen] = useState(false);

  const rows = useMemo(() => {
    let list: Recipient[] = cycle.sendableRms;
    if (filter === 'pending') list = cycle.pendingRms;
    else if (filter === 'sent') list = cycle.sentRms;
    else if (filter === 'failed') list = cycle.failedRms;
    else if (filter === 'suppressed') list = list.filter((r) => cycle.suppressedSet.has(r.empCode));
    const q = search.trim().toLowerCase();
    if (q) list = list.filter((r) => r.email.toLowerCase().includes(q) || r.name.toLowerCase().includes(q));
    return list;
  }, [cycle.sendableRms, cycle.pendingRms, cycle.sentRms, cycle.failedRms, cycle.suppressedSet, filter, search]);

  const blocked = blockers.length > 0;
  const sending = cycle.status === 'sending';
  const suppressedPending = cycle.pendingRms.filter((r) => cycle.suppressedSet.has(r.empCode)).length;
  const pct = cycle.sendTotal > 0 ? Math.min(100, Math.round((cycle.currentIdx / cycle.sendTotal) * 100)) : 0;

  return (
    <>
      <div className="send-section">
        <h3>5. Suppression check</h3>
        <p className="hint">
          Asks SendGrid which recipients it would silently drop (earlier bounce, block, invalid address or spam report). Run it before a big send.
        </p>
        <div className="smtp-row" style={{ alignItems: 'center' }}>
          <button className="btn secondary" onClick={cycle.runPreflight} disabled={cycle.preflight.loading || recipients.length === 0}>
            {cycle.preflight.loading ? <><span className="spinner"></span> Checking…</> : 'Check suppressions'}
          </button>
          {cycle.preflight.error && <span className="smtp-badge fail">{cycle.preflight.error}</span>}
          {cycle.preflight.hasRun && !cycle.preflight.loading && !cycle.preflight.error && cycle.suppressedSet.size === 0 && cycle.preflight.configured && (
            <span className="smtp-badge ok">No recipients suppressed</span>
          )}
          {cycle.suppressedSet.size > 0 && <span className="smtp-badge fail">{cycle.suppressedSet.size} suppressed, will be dropped</span>}
          {cycle.suppressedSet.size > 0 && (
            <button
              className="btn ghost"
              disabled={cycle.removingSupp.active}
              onClick={() => cycle.removeSuppressionsFromSendGrid({ excludeKinds: ['spam_reports'] })}
              title="Removes them from SendGrid's bounce, block and invalid lists. Spam reports are left alone."
            >
              {cycle.removingSupp.active ? <><span className="spinner"></span> {cycle.removingSupp.label || 'Working…'}</> : 'Remove from SendGrid lists (not spam reports)'}
            </button>
          )}
        </div>
        {cycle.preflight.note && <div className="mailer-note warn" style={{ marginTop: 10 }}>{cycle.preflight.note}</div>}
      </div>

      <div className="send-section">
        <h3>6. Send</h3>
        {cycle.ledgerSeeded && cycle.ledgerSeeded.count > 0 && (
          <div className="mailer-note">
            This campaign already has <strong>{cycle.ledgerSeeded.count}</strong> send(s) on record (latest {cycle.ledgerSeeded.whenUtc.slice(0, 16).replace('T', ' ')} UTC).
            Those addresses are marked Sent and won't be emailed again. Use a new campaign name to send to them again.
          </div>
        )}

        <div className="diag">
          <div className="diag-row"><span className="k">Recipients</span><span className="v">{cycle.sendableRms.length}</span></div>
          <div className="diag-row"><span className="k">Already sent (this campaign)</span><span className="v sent-count">{cycle.sentRms.length}</span></div>
          <div className="diag-row"><span className="k">Remaining</span><span className="v pending-count">{cycle.pendingRms.length}</span></div>
          {cycle.failedMap.size > 0 && <div className="diag-row"><span className="k">Failed</span><span className="v failed-count">{cycle.failedMap.size}</span></div>}
          {suppressedPending > 0 && <div className="diag-row"><span className="k" style={{ color: 'var(--red)' }}>Remaining but suppressed</span><span className="v" style={{ color: 'var(--red)' }}>{suppressedPending}</span></div>}
        </div>

        {blocked && (
          <div className="mailer-note err">
            <strong>Before you can send:</strong>
            <ul>{blockers.map((b) => <li key={b}>{b}</li>)}</ul>
          </div>
        )}

        <div className="send-controls" style={{ marginTop: 16 }}>
          {!sending ? (
            <>
              <button className="btn primary" onClick={() => setConfirmOpen(true)} disabled={blocked || cycle.pendingRms.length === 0}>
                {cycle.status === 'done' && cycle.pendingRms.length > 0
                  ? `Retry remaining ${cycle.pendingRms.length}`
                  : `Send to ${cycle.pendingRms.length} recipient${cycle.pendingRms.length === 1 ? '' : 's'}`}
              </button>
              <button className="btn ghost" onClick={() => setReconcileOpen(true)} disabled={!fromEmail}
                title="Delivery, bounce and open numbers from SendGrid for any past send from this From address">
                Delivery report
              </button>
              {cycle.sentSet.size > 0 && (
                <button className="btn ghost" onClick={cycle.handleClearSent}>Clear local sent marks</button>
              )}
            </>
          ) : (
            <>
              <button className="btn secondary" onClick={cycle.handlePause} disabled={cycle.pauseRequested}>
                <span className="spinner"></span> {cycle.pauseRequested ? 'Pausing after this batch…' : 'Pause'}
              </button>
              <span className="send-progress-text">
                {cycle.currentIdx} of {cycle.sendTotal} done · {cycle.sendCount} sent{cycle.failedMap.size > 0 ? ` · ${cycle.failedMap.size} failed` : ''}
              </span>
            </>
          )}
        </div>

        {cycle.wakeMessage && <div className="mailer-note warn"><span className="spinner"></span> {cycle.wakeMessage}</div>}

        {sending && (
          <div className="zip-progress" role="status" aria-live="polite">
            <div className="progress"><div className="progress-bar" style={{ width: `${pct}%` }} /></div>
            <div className="zip-progress-row">
              <span className="zip-progress-text">Sending {cycle.sendingCurrent?.name}</span>
              <span className="zip-progress-percent">{pct}%</span>
            </div>
          </div>
        )}

        <div className="send-filters" style={{ marginTop: 16 }}>
          {(['all', 'pending', 'sent', 'failed', 'suppressed'] as const).map((f) => (
            <button key={f} className={'btn sm ' + (filter === f ? 'primary' : 'ghost')} onClick={() => setFilter(f)}>
              {f === 'all' && `All (${cycle.sendableRms.length})`}
              {f === 'pending' && `Pending (${cycle.pendingRms.length})`}
              {f === 'sent' && `Sent (${cycle.sentRms.length})`}
              {f === 'failed' && `Failed (${cycle.failedRms.length})`}
              {f === 'suppressed' && `Suppressed (${cycle.suppressedSet.size})`}
            </button>
          ))}
          <input className="input search-input" placeholder="Search name or email…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>

        <div className="send-table-wrap">
          <table className="send-table">
            <thead>
              <tr><th>Row</th><th>Name</th><th>Email</th><th>CC</th><th>Tag</th><th>Status</th><th></th></tr>
            </thead>
            <tbody>
              {rows.slice(0, 200).map((r) => {
                const isSent = cycle.sentSet.has(r.empCode);
                const err = cycle.failedMap.get(r.empCode);
                const suppressed = cycle.suppressedSet.has(r.empCode);
                const busy = cycle.sendingOne === r.empCode;
                return (
                  <tr key={r.empCode} className={isSent ? 'row-sent' : err || suppressed ? 'row-failed' : ''}>
                    <td className="mono">{r.rowNum}</td>
                    <td className="nowrap">{r.name || '-'}</td>
                    <td className="email-cell nowrap">{r.email}</td>
                    <td className="nowrap" title={r.cc.join(', ')}>{r.cc.length > 0 ? `${r.cc.length} CC` : '-'}</td>
                    <td className="nowrap">{r.category || '-'}</td>
                    <td>
                      {suppressed && !isSent && <span className="badge-failed" title="On a SendGrid suppression list: will be dropped">Suppressed</span>}
                      {isSent && <span className="badge-sent">Sent</span>}
                      {err && <span className="badge-failed" title={err}>Failed</span>}
                      {!isSent && !err && !suppressed && <span className="badge-pending">Pending</span>}
                      {err && <div className="mailer-row-err">{err}</div>}
                    </td>
                    <td className="actions-cell">
                      <button className="btn ghost sm" onClick={() => setPreviewR(r)}>Preview</button>
                      <button
                        className={'btn sm ' + (err ? 'secondary' : 'primary')}
                        onClick={() => cycle.handleSendOne(r)}
                        disabled={blocked || isSent || busy || sending}
                      >
                        {busy ? <span className="spinner"></span> : isSent ? 'Sent' : err ? 'Retry' : 'Send'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {rows.length > 200 && <p className="hint" style={{ textAlign: 'center', marginTop: 8 }}>Showing the first 200 of {rows.length}. Use search to narrow.</p>}
          {rows.length === 0 && <p className="hint" style={{ textAlign: 'center', padding: 24 }}>No recipients match this filter.</p>}
        </div>
      </div>

      {previewR && (() => {
        const p = renderFor(previewR, true);
        return (
          <div className="modal-overlay" onClick={() => setPreviewR(null)}>
            <div className="modal-body mailer-modal" onClick={(e) => e.stopPropagation()}>
              <h3>Row {previewR.rowNum}: {previewR.name || previewR.email}</h3>
              <div className="preview-field"><span className="preview-label">From:</span><span>{fromName} &lt;{fromEmail}&gt;</span></div>
              <div className="preview-field"><span className="preview-label">To:</span><span>{previewR.email}</span></div>
              <div className="preview-field"><span className="preview-label">CC:</span><span>{previewR.cc.join(', ') || '(none)'}</span></div>
              {replyTo && <div className="preview-field"><span className="preview-label">Reply-to:</span><span>{replyTo}</span></div>}
              <div className="preview-field"><span className="preview-label">Subject:</span><strong>{p.subject}</strong></div>
              <div className="mailer-frame-wrap" style={{ height: 420 }}>
                <iframe title="Recipient preview" sandbox="" srcDoc={p.html} style={{ width: '100%' }} />
              </div>
              <button className="btn ghost" onClick={() => setPreviewR(null)} style={{ marginTop: 16 }}>Close</button>
            </div>
          </div>
        );
      })()}

      {confirmOpen && (() => {
        const total = cycle.pendingRms.length;
        const etaSec = Math.ceil(total / 6) * 1.5;
        const eta = etaSec < 60 ? `${Math.ceil(etaSec)}s` : `about ${Math.ceil(etaSec / 60)} min`;
        const first = cycle.pendingRms[0];
        const ccTotal = cycle.pendingRms.reduce((a, r) => a + r.cc.length, 0);
        return (
          <div className="modal-overlay" onClick={() => setConfirmOpen(false)}>
            <div className="modal-body" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 580 }}>
              <h3>Confirm bulk send</h3>
              <div className="mailer-confirm-grid">
                <span>Campaign</span><strong>{campaign}</strong>
                <span>Recipients</span><strong>{total.toLocaleString()}{ccTotal > 0 ? ` (+${ccTotal} CC)` : ''}</strong>
                <span>From</span><span className="mono">{fromName} &lt;{fromEmail}&gt;</span>
                {first && <><span>Subject (first)</span><span>{renderFor(first).subject}</span></>}
                <span>Tracking</span><span>Opens tracked · links not rewritten</span>
                <span>Estimated time</span><span>{eta}, 6 at a time</span>
                {suppressedPending > 0 && <><span style={{ color: 'var(--red)' }}>Will be dropped</span><span style={{ color: 'var(--red)' }}><strong>{suppressedPending}</strong> on a SendGrid suppression list</span></>}
                {!cycle.preflight.hasRun && <><span style={{ color: 'var(--orange-deep)' }}>Note</span><span style={{ color: 'var(--orange-deep)' }}>Suppression check not run yet.</span></>}
                {emptyTags.map((t) => (
                  <Fragment key={t.key}><span style={{ color: 'var(--orange-deep)' }}>Blank tag</span><span style={{ color: 'var(--orange-deep)' }}>{`{{${t.key}}}`} is empty for {t.empty} recipient(s)</span></Fragment>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
                <button className="btn ghost" onClick={() => setConfirmOpen(false)}>Cancel</button>
                <button className="btn primary" onClick={() => { setConfirmOpen(false); cycle.handleSend(); }}>Send {total.toLocaleString()} emails</button>
              </div>
            </div>
          </div>
        );
      })()}

      {reconcileOpen && (
        <ReconcileModal
          fromEmail={fromEmail}
          defaultSinceUtc={new Date(Date.now() - 2 * 60 * 60 * 1000)}
          onClose={() => setReconcileOpen(false)}
          // To-only stats for this list. Mailer subjects carry no employee code, so
          // recipients are matched by email alone (code left blank).
          toRecipients={recipients.map((r) => ({ code: '', email: r.email }))}
        />
      )}
    </>
  );
}
