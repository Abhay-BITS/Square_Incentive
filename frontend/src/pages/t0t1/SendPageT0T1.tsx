import React, { useMemo, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { fmtINR } from '../../lib/t0t1/engine-t0t1.js';
import type { Rm } from '../../lib/t0t1/engine-t0t1.js';
import {
  buildEmailBody,
  buildEmailSubject,
  sendEmail,
  sendTestEmail,
  testSmtp,
} from '../../lib/t0t1/emailApi-t0t1.js';
import { useApp } from '../../context/AppContextT0T1.js';
import { Layout } from '../../components/LayoutT0T1.js';
import { BackLink } from '../../components/BackLink.js';
import { ReconcileModal } from '../../components/ReconcileModal.js';
import { useSendCycle } from '../../lib/useSendCycle.js';

function storageKey(ddShort: string) {
  return `incentive_sent_${ddShort}`;
}

function getCc(rm: Rm): string[] {
  // Dedupe by normalized address: same manager in T2 + T3 should not get two CC copies.
  const seen = new Set<string>();
  const cc: string[] = [];
  for (const raw of [rm.t2Email, rm.t3Email]) {
    if (!raw || !raw.includes('@')) continue;
    const norm = raw.trim().toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    cc.push(raw.trim());
  }
  return cc;
}

export default function SendPage() {
  const { rms, toast } = useApp();

  const ddShort = rms[0]?.calc?.ddShort || '';

  const [fromEmail, setFromEmail] = useState('incentive@Squareyards.com');
  const [fromName, setFromName] = useState('Incentive Team');

  const [smtpUser, setSmtpUser] = useState('incentive@squareyards.com');
  const [smtpPass, setSmtpPass] = useState('');
  const [smtpOk, setSmtpOk] = useState<boolean | null>(null);
  const [smtpTesting, setSmtpTesting] = useState(false);

  const cycle = useSendCycle<Rm>({
    rms, ddShort, storageKey, getCc, sendEmail,
    smtpUser, smtpPass, fromEmail, fromName, toast,
  });

  const [filter, setFilter] = useState<'all' | 'pending' | 'sent' | 'failed' | 'new_no_deals' | 'suppressed'>('all');
  const [search, setSearch] = useState('');
  const [previewRm, setPreviewRm] = useState<Rm | null>(null);
  const [reconcileOpen, setReconcileOpen] = useState(false);
  // Confirm modal shown before firing the bulk send. Displays recipient count,
  // sender, suppression-likely-bounce estimate, and ETA so the operator never
  // launches a 1,500-row run without seeing what it will do.
  const [confirmSendOpen, setConfirmSendOpen] = useState(false);
  // Per-kind exclude flags for the "Remove suppressed" action. spam_reports is
  // unchecked by default because touching those entries is a deliverability risk.
  const [excludeKinds, setExcludeKinds] = useState<Record<string, boolean>>({ spam_reports: true });

  const displayRms = useMemo(() => {
    let list: Rm[] = cycle.sendableRms;
    if (filter === 'pending') list = cycle.pendingRms;
    else if (filter === 'sent') list = cycle.sentRms;
    else if (filter === 'failed') list = cycle.failedRms;
    else if (filter === 'new_no_deals') list = cycle.newNoDealRms;
    else if (filter === 'suppressed') list = cycle.sendableRms.filter((rm) => cycle.suppressedSet.has(rm.email.toLowerCase()));

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      list = list.filter(
        (rm) =>
          rm.empCode.toLowerCase().includes(q) ||
          rm.name.toLowerCase().includes(q) ||
          rm.email.toLowerCase().includes(q)
      );
    }
    return list;
  }, [cycle.sendableRms, cycle.pendingRms, cycle.sentRms, cycle.failedRms, cycle.newNoDealRms, cycle.suppressedSet, filter, search]);

  const [testEmail, setTestEmail] = useState('');
  const [testRmCode, setTestRmCode] = useState('');
  const [testSending, setTestSending] = useState(false);
  const [testResult, setTestResult] = useState<{ success: boolean; via?: string; error?: string } | null>(null);
  const testRm = useMemo(() => {
    if (cycle.sendableRms.length === 0) return null;
    const chosen = cycle.sendableRms.find((r) => r.empCode === testRmCode);
    return chosen ?? cycle.sendableRms[0];
  }, [cycle.sendableRms, testRmCode]);

  async function handleTestSmtp() {
    if (!smtpPass) { toast('Enter the SMTP password first', 'err'); return; }
    setSmtpTesting(true);
    const res = await testSmtp(smtpUser, smtpPass);
    setSmtpOk(res.success);
    toast(res.success ? 'SMTP connection verified' : `SMTP failed: ${res.error}`, res.success ? 'success' : 'err');
    setSmtpTesting(false);
  }

  async function handleTestEmail() {
    if (!testEmail || !testEmail.includes('@')) { toast('Enter a valid email address', 'err'); return; }
    if (!testRm) { toast('No employees to preview', 'err'); return; }
    setTestSending(true);
    setTestResult(null);
    const res = await sendTestEmail(testRm, testEmail, smtpPass ? smtpUser : undefined, smtpPass || undefined, fromEmail, fromName);
    setTestResult(res);
    toast(res.success ? `Test email sent via ${res.via}` : `Test failed: ${res.error}`, res.success ? 'success' : 'err');
    setTestSending(false);
  }

  if (rms.length === 0) return <Navigate to="/t0" replace />;

  const noEmail = rms.filter((rm) => !rm.email);
  const suppressedPending = cycle.pendingRms.filter((rm) => cycle.suppressedSet.has(rm.email.toLowerCase()));

  return (
    <Layout>
      <section className="view active">
        <div className="export send-page">
          <BackLink to="/t0/export">Back to export</BackLink>
          <h1>Send incentive emails</h1>
          <p className="lede">
            Email each RM their PDF incentive statement. Primary sender: <strong>SendGrid</strong>. If a SendGrid send fails, the server falls back to <strong>Gmail SMTP</strong> using the credentials in step 3 (if provided). Each row below shows which path actually delivered it.
          </p>

          {cycle.ledgerSeeded && cycle.ledgerSeeded.count > 0 && (
            <div className="panel panel-navy" style={{ marginBottom: 12 }}>
              Server ledger: <strong>{cycle.ledgerSeeded.count}</strong> send(s) already on record for this cycle (latest {cycle.ledgerSeeded.whenUtc.slice(0, 19)}Z). These RMs are marked as sent even on a fresh browser.
            </div>
          )}

          {/* Sender Identity */}
          <div className="send-section">
            <h3>1. Sender</h3>
            <div className="smtp-row">
              <label>
                From Email
                <input type="email" value={fromEmail} onChange={(e) => setFromEmail(e.target.value)} className="input" />
              </label>
              <label>
                From Name
                <input type="text" value={fromName} onChange={(e) => setFromName(e.target.value)} className="input" />
              </label>
            </div>
          </div>

          {/* Test Email */}
          <div className="send-section">
            <h3>2. Test Email</h3>
            <p className="hint" style={{ marginBottom: 8 }}>Pick an employee and send their PDF to a test address to verify delivery.</p>
            <div className="smtp-row">
              <label>
                Test with employee
                <select
                  className="input"
                  value={testRm?.empCode ?? ''}
                  onChange={(e) => { setTestRmCode(e.target.value); setTestResult(null); }}
                  disabled={cycle.sendableRms.length === 0}
                >
                  {cycle.sendableRms.slice(0, 500).map((rm) => (
                    <option key={rm.empCode} value={rm.empCode}>{rm.empCode}  -  {rm.name}</option>
                  ))}
                </select>
              </label>
              <label>
                Send test to
                <input
                  type="email"
                  value={testEmail}
                  onChange={(e) => { setTestEmail(e.target.value); setTestResult(null); }}
                  placeholder="your.email@example.com"
                  className="input"
                />
              </label>
              <button
                className="btn secondary"
                onClick={handleTestEmail}
                disabled={testSending || !testEmail || !testRm}
              >
                {testSending ? <><span className="spinner"></span> Sending…</> : 'Send test'}
              </button>
              {testResult?.success && <span className="smtp-badge ok">Sent via {testResult.via}</span>}
              {testResult && !testResult.success && <span className="smtp-badge fail">Failed</span>}
            </div>
          </div>

          {/* Backup SMTP */}
          <div className="send-section">
            <h3>3. Backup SMTP (optional)</h3>
            <p className="hint" style={{ marginBottom: 8 }}>SendGrid is the primary sender. SMTP is used as a fallback only if SendGrid fails.</p>
            <div className="smtp-row">
              <label>
                Email
                <input type="text" value={smtpUser} onChange={(e) => setSmtpUser(e.target.value)} className="input" />
              </label>
              <label>
                App Password
                <input
                  type="password"
                  value={smtpPass}
                  onChange={(e) => { setSmtpPass(e.target.value); setSmtpOk(null); }}
                  placeholder="Google App Password"
                  className="input"
                />
              </label>
              <button className="btn secondary" onClick={handleTestSmtp} disabled={smtpTesting || !smtpPass}>
                {smtpTesting ? <><span className="spinner"></span> Testing…</> : 'Test connection'}
              </button>
              {smtpOk === true && <span className="smtp-badge ok">Connected</span>}
              {smtpOk === false && <span className="smtp-badge fail">Failed</span>}
            </div>
          </div>

          {/* Pre-flight suppression check */}
          <div className="send-section">
            <h3>4. Pre-flight suppression check</h3>
            <p className="hint" style={{ marginBottom: 8 }}>
              Asks SendGrid which of your recipients it would silently drop (bounced, blocked, invalid, spam-reported). Run this <strong>before</strong> committing to a big send.
            </p>
            <div className="smtp-row" style={{ alignItems: 'center' }}>
              <button className="btn secondary" onClick={cycle.runPreflight} disabled={cycle.preflight.loading}>
                {cycle.preflight.loading ? <><span className="spinner"></span> Checking…</> : 'Check suppressions'}
              </button>
              {cycle.preflight.error && <span className="smtp-badge fail">{cycle.preflight.error}</span>}
              {!cycle.preflight.loading && !cycle.preflight.error && cycle.preflight.blocked.length === 0 && cycle.preflight.configured && (
                <span className="smtp-badge ok">No recipients on suppression lists</span>
              )}
              {cycle.preflight.blocked.length > 0 && (
                <span className="smtp-badge fail">{cycle.preflight.blocked.length} suppressed  -  will be dropped</span>
              )}
            </div>
            {cycle.preflight.note && (
              <div className="panel panel-amber" style={{ marginTop: 10, fontSize: 12 }}>
                <strong>Heads up:</strong> {cycle.preflight.note}
              </div>
            )}
            {suppressedPending.length > 0 && (
              <div className="panel panel-red" style={{ marginTop: 10, fontSize: 12 }}>
                <strong>{suppressedPending.length}</strong> pending recipient(s) are on SendGrid suppression list and will not receive the email unless you remove them from Settings &gt; Suppressions on sendgrid.com, or click the button below. Filter by "Suppressed" below to see which.
              </div>
            )}
            {cycle.suppressedSet.size > 0 && (() => {
              const bk = cycle.suppressedByKind;
              const kindRows: Array<[string, string, number, string]> = [
                ['bounces', 'Bounces', bk.bounces.length, 'Mail server rejected the address previously.'],
                ['blocks', 'Blocks', bk.blocks.length, 'Delivery was blocked (greylist / reputation / server throttle).'],
                ['invalid_emails', 'Invalid emails', bk.invalid_emails.length, 'Address is malformed or flagged as never existed.'],
                ['spam_reports', 'Spam reports', bk.spam_reports.length, 'Recipient clicked "Report Spam" - clearing is risky.'],
              ];
              const toRemove = kindRows.filter(([k, , n]) => n > 0 && !excludeKinds[k]).reduce((acc, [, , n]) => acc + n, 0);
              return (
                <div className="panel" style={{ marginTop: 10, padding: 12, borderRadius: 8, background: 'var(--surface-alt, #f5f7fb)' }}>
                  <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
                    Suppression breakdown by kind ({cycle.suppressedSet.size} total)
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr auto', gap: '6px 12px', fontSize: 12 }}>
                    {kindRows.map(([k, label, n, desc]) => (
                      <React.Fragment key={k}>
                        <label style={{ display: 'flex', alignItems: 'center', gap: 6, opacity: n === 0 ? 0.5 : 1 }}>
                          <input
                            type="checkbox"
                            checked={n > 0 && !excludeKinds[k]}
                            disabled={n === 0 || cycle.removingSupp.active}
                            onChange={(e) => setExcludeKinds((prev) => ({ ...prev, [k]: !e.target.checked }))}
                          />
                          <strong>{label}</strong>
                        </label>
                        <span style={{ color: 'var(--muted)', fontSize: 11 }}>{desc}</span>
                        <span className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>{n}</span>
                      </React.Fragment>
                    ))}
                  </div>
                  <div className="smtp-row" style={{ marginTop: 12, alignItems: 'center' }}>
                    <button
                      className="btn primary"
                      onClick={() => cycle.removeSuppressionsFromSendGrid({ excludeKinds: Object.keys(excludeKinds).filter((k) => excludeKinds[k]) })}
                      disabled={cycle.removingSupp.active || toRemove === 0}
                      title="Removes these recipients from the selected SendGrid suppression lists so the next send actually attempts delivery"
                    >
                      {cycle.removingSupp.active
                        ? (cycle.removingSupp.phase === 'deleting' ? `Deleting ${cycle.removingSupp.total}...`
                          : cycle.removingSupp.phase === 'waiting'  ? 'Waiting for SendGrid...'
                          : cycle.removingSupp.phase === 'rechecking' ? `Re-checking ${cycle.removingSupp.total}...`
                          : 'Working...')
                        : `Remove ${toRemove} suppressed from SendGrid`}
                    </button>
                    <span className="hint" style={{ fontSize: 11, color: 'var(--muted)' }}>
                      {cycle.removingSupp.active
                        ? cycle.removingSupp.label
                        : (excludeKinds.spam_reports && bk.spam_reports.length > 0
                            ? `Skipping ${bk.spam_reports.length} spam_reports - uncheck to include.`
                            : 'Truly invalid addresses will re-bounce and get re-suppressed automatically.')}
                    </span>
                  </div>
                </div>
              );
            })()}
            {cycle.removingSupp.active && (
              <div className="panel" style={{ marginTop: 10, padding: 10, background: 'var(--surface-alt, #f5f7fb)', borderRadius: 8, fontSize: 12 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <span className="spinner" style={{ width: 14, height: 14, borderRadius: '50%', border: '2px solid var(--muted,#999)', borderTopColor: 'transparent', animation: 'sg-spin 0.9s linear infinite', display: 'inline-block' }} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 600 }}>
                      Step {cycle.removingSupp.phase === 'deleting' ? '1 of 3' : cycle.removingSupp.phase === 'waiting' ? '2 of 3' : '3 of 3'}: {cycle.removingSupp.phase === 'deleting' ? 'DELETE on SendGrid' : cycle.removingSupp.phase === 'waiting' ? 'Wait for cache' : 'Re-check suppressions'}
                    </div>
                    <div style={{ color: 'var(--muted)' }}>{cycle.removingSupp.label}</div>
                  </div>
                </div>
                <style>{`@keyframes sg-spin { to { transform: rotate(360deg); } }`}</style>
              </div>
            )}
          </div>

          {/* Stats */}
          <div className="send-section">
            <h3>5. Send list</h3>
            <div className="diag">
              <div className="diag-row">
                <span className="k">Total employees in input file</span>
                <span className="v">{rms.length}</span>
              </div>
              <div className="diag-row">
                <span className="k">Total eligible for email</span>
                <span className="v">{cycle.sendableRms.length}</span>
              </div>
              {cycle.newNoDealRms.length > 0 && (
                <div className="diag-row">
                  <span className="k">M &amp; M-1 employees (No Deal)</span>
                  <span className="v">{cycle.newNoDealRms.length}</span>
                </div>
              )}
              {noEmail.length > 0 && (
                <div className="diag-row">
                  <span className="k">Missing email (skipped)</span>
                  <span className="v">{noEmail.length}</span>
                </div>
              )}
              {cycle.suppressedSet.size > 0 && (
                <div className="diag-row">
                  <span className="k" style={{ color: '#DC2626' }}>Suppressed by SendGrid</span>
                  <span className="v" style={{ color: '#DC2626' }}>{cycle.suppressedSet.size}</span>
                </div>
              )}
              <div className="diag-row">
                <span className="k">Already sent (this cycle)</span>
                <span className="v sent-count">{cycle.sentSet.size}</span>
              </div>
              <div className="diag-row">
                <span className="k">Remaining</span>
                <span className="v pending-count">{cycle.pendingRms.length}</span>
              </div>
              {(cycle.sendgridCount > 0 || cycle.smtpCount > 0) && (
                <>
                  <div className="diag-row">
                    <span className="k"> -  via SendGrid (primary)</span>
                    <span className="v sent-count">{cycle.sendgridCount}</span>
                  </div>
                  <div className="diag-row">
                    <span className="k"> -  via Gmail SMTP (fallback)</span>
                    <span className="v" style={{ color: cycle.smtpCount > 0 ? '#B45309' : undefined }}>{cycle.smtpCount}</span>
                  </div>
                </>
              )}
              {cycle.failedMap.size > 0 && (
                <div className="diag-row">
                  <span className="k">Failed</span>
                  <span className="v failed-count">{cycle.failedMap.size}</span>
                </div>
              )}
            </div>
          </div>

          {/* Controls */}
          <div className="send-controls">
            {cycle.status === 'idle' || cycle.status === 'paused' || cycle.status === 'done' ? (
              <>
                <button
                  className="btn primary"
                  onClick={() => setConfirmSendOpen(true)}
                  disabled={cycle.pendingRms.length === 0}
                >
                  {cycle.status === 'done'
                    ? 'Send again (retry remaining)'
                    : `Send to ${cycle.pendingRms.length} RMs`}
                </button>
                {/* Always available: the operator may want to check metrics on a
                    send from yesterday, last week, etc. - not just the fresh cycle. */}
                <button
                  className="btn ghost"
                  onClick={() => setReconcileOpen(true)}
                  title="Check SendGrid delivery and open rates for any past send. You can narrow by time window, subject, or recipient."
                >
                  Post-flight check / delivery metrics
                </button>
                {cycle.sentSet.size > 0 && (
                  <button className="btn ghost" onClick={cycle.handleClearSent}>
                    Clear local sent cache
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  className="btn secondary"
                  onClick={cycle.handlePause}
                  disabled={cycle.pauseRequested}
                  title={cycle.pauseRequested ? 'Pause requested; in-flight batch is draining...' : 'Pause after the current batch finishes'}
                >
                  <span className="spinner"></span>
                  {cycle.pauseRequested
                    ? ' Pausing - draining in-flight batch...'
                    : ' Pause after this batch'}
                </button>
                <span className="send-progress-text">
                  {cycle.currentIdx} of {cycle.sendTotal} completed · {cycle.sendCount} sent{cycle.failedMap.size > 0 ? ` · ${cycle.failedMap.size} failed` : ''}
                </span>
              </>
            )}
          </div>

          {cycle.wakeMessage && (
            <div className="panel panel-amber" style={{ marginTop: 10, fontSize: 13 }}>
              <span className="spinner"></span> {cycle.wakeMessage}
            </div>
          )}

          {cycle.status === 'sending' && (
            <div className="zip-progress" role="status" aria-live="polite">
              <div className="progress">
                <div
                  className="progress-bar"
                  style={{ width: `${cycle.sendTotal > 0 ? Math.min(100, Math.round((cycle.currentIdx / cycle.sendTotal) * 100)) : 0}%` }}
                />
              </div>
              <div className="zip-progress-row">
                <span className="zip-progress-text">
                  Sending to {cycle.sendingCurrent?.name} ({cycle.sendingCurrent?.empCode})
                </span>
                <span className="zip-progress-percent">
                  {cycle.sendTotal > 0 ? Math.min(100, Math.round((cycle.currentIdx / cycle.sendTotal) * 100)) : 0}%
                </span>
              </div>
            </div>
          )}

          {/* Filter + Table */}
          <div className="send-section">
            <div className="send-filters">
              {(['all', 'pending', 'sent', 'failed', 'new_no_deals', 'suppressed'] as const).map((f) => (
                <button
                  key={f}
                  className={'btn ' + (filter === f ? 'primary' : 'ghost') + ' sm'}
                  onClick={() => setFilter(f)}
                >
                  {f === 'all' && `All (${cycle.sendableRms.length})`}
                  {f === 'pending' && `Pending (${cycle.pendingRms.length})`}
                  {f === 'sent' && `Sent (${cycle.sentRms.length})`}
                  {f === 'failed' && `Failed (${cycle.failedRms.length})`}
                  {f === 'new_no_deals' && `M & M-1 No Deals (${cycle.newNoDealRms.length})`}
                  {f === 'suppressed' && `Suppressed (${cycle.suppressedSet.size})`}
                </button>
              ))}
              <input
                type="text"
                placeholder="Search name, code, email…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="input search-input"
              />
            </div>

            <div className="send-table-wrap">
              <table className="send-table">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Name</th>
                    <th>Email</th>
                    <th title="Due Incentive (cash side)  -  this is what the Dollar Day will disburse before PIP/CRM gate">Due</th>
                    <th>CC</th>
                    <th>Status</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {displayRms.slice(0, 200).map((rm) => {
                    const isSent = cycle.sentSet.has(rm.empCode);
                    const err = cycle.failedMap.get(rm.empCode);
                    const cc = getCc(rm);
                    const due = rm.calc.due;
                    const isSendingThis = cycle.sendingOne === rm.empCode;
                    const suppressed = cycle.suppressedSet.has(rm.email.toLowerCase());
                    return (
                      <tr key={rm.empCode} className={isSent ? 'row-sent' : err ? 'row-failed' : suppressed ? 'row-failed' : ''}>
                        <td className="mono nowrap">{rm.empCode}</td>
                        <td className="nowrap">{rm.name}</td>
                        <td className="email-cell nowrap">{rm.email}</td>
                        <td className="mono nowrap">{fmtINR(due)}</td>
                        <td className="nowrap">{cc.length > 0 ? `${cc.length} CC` : ' - '}</td>
                        <td>
                          {suppressed && !isSent && <span className="badge-failed" title="On SendGrid suppression list  -  will be dropped">Suppressed</span>}
                          {isSent && (
                            <>
                              <span className="badge-sent">Sent</span>
                              {cycle.viaMap.get(rm.empCode) === 'sendgrid' && <span className="via-badge via-sg" title="Delivered via SendGrid">SG</span>}
                              {cycle.viaMap.get(rm.empCode) === 'smtp' && <span className="via-badge via-smtp" title="Delivered via Gmail SMTP fallback (SendGrid failed)">SMTP</span>}
                            </>
                          )}
                          {err && <span className="badge-failed" title={err}>Failed</span>}
                          {!isSent && !err && !suppressed && <span className="badge-pending">Pending</span>}
                        </td>
                        <td className="actions-cell">
                          <button className="btn ghost sm" onClick={() => setPreviewRm(rm)}>Preview</button>
                          <button
                            className={`btn ${err ? 'secondary' : 'primary'} sm`}
                            onClick={() => cycle.handleSendOne(rm)}
                            disabled={isSent || isSendingThis || cycle.status === 'sending'}
                            title={err ? `Last error: ${err}` : undefined}
                          >
                            {isSendingThis ? <><span className="spinner"></span></> : isSent ? 'Sent' : err ? 'Retry' : 'Send'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {displayRms.length > 200 && (
                <p className="hint" style={{ textAlign: 'center', marginTop: 8 }}>
                  Showing first 200 of {displayRms.length}. Use search to filter.
                </p>
              )}
              {displayRms.length === 0 && (
                <p className="hint" style={{ textAlign: 'center', padding: 24 }}>
                  No RMs match this filter.
                </p>
              )}
            </div>
          </div>

          {/* Preview Modal */}
          {previewRm && (
            <div className="modal-overlay" onClick={() => setPreviewRm(null)}>
              <div className="modal-body" onClick={(e) => e.stopPropagation()}>
                <h3>Email Preview {previewRm.empCode}</h3>
                <div className="preview-field">
                  <span className="preview-label">To:</span>
                  <span>{previewRm.email}</span>
                </div>
                <div className="preview-field">
                  <span className="preview-label">CC:</span>
                  <span>{getCc(previewRm).join(', ') || '(none)'}</span>
                </div>
                <div className="preview-field">
                  <span className="preview-label">Subject:</span>
                  <span>{buildEmailSubject(previewRm)}</span>
                </div>
                <pre className="preview-body">{buildEmailBody(previewRm)}</pre>
                <div className="preview-field">
                  <span className="preview-label">Attachment:</span>
                  <span>{previewRm.empCode}_{previewRm.calc.ddShort}DD.pdf</span>
                </div>
                <button className="btn ghost" onClick={() => setPreviewRm(null)} style={{ marginTop: 16 }}>
                  Close
                </button>
              </div>
            </div>
          )}

          {reconcileOpen && (
            <ReconcileModal
              fromEmail={fromEmail}
              defaultSinceUtc={new Date(Date.now() - 2 * 60 * 60 * 1000)}
              onClose={() => setReconcileOpen(false)}
              toRecipients={cycle.sendableRms.map((r) => ({ code: r.empCode, email: r.email }))}
            />
          )}

          {/* Pre-send confirmation modal - shows the operator exactly what will
              fire before a 1,500-row run. The last incident shipped because the
              initial confirm had no numbers; this one exposes recipient count,
              likely-bounce count (from preflight), sender identity, and an ETA
              computed from the standard 6-way concurrency. */}
          {confirmSendOpen && (() => {
            const total = cycle.pendingRms.length;
            const likelyBounce = cycle.pendingRms.filter((rm) => cycle.suppressedSet.has(rm.email.toLowerCase())).length;
            const batches = Math.ceil(total / 6);
            const etaSec = batches * 2;   // ~2s per batch empirically
            const etaStr = etaSec < 60 ? `${etaSec}s` : `~${Math.ceil(etaSec / 60)} min`;
            return (
              <div className="modal-overlay" onClick={() => setConfirmSendOpen(false)}>
                <div className="modal-body" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 560 }}>
                  <h3 style={{ marginTop: 0 }}>Confirm bulk send</h3>
                  <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '10px 16px', fontSize: 14, margin: '16px 0' }}>
                    <span style={{ color: 'var(--muted)' }}>Recipients:</span>
                    <strong>{total.toLocaleString()}</strong>
                    <span style={{ color: 'var(--muted)' }}>From:</span>
                    <span className="mono">{fromName} &lt;{fromEmail}&gt;</span>
                    <span style={{ color: 'var(--muted)' }}>Estimated time:</span>
                    <span>{etaStr} ({batches} batches of up to 6 in parallel)</span>
                    {likelyBounce > 0 && (
                      <>
                        <span style={{ color: '#DC2626' }}>Likely bounce:</span>
                        <span style={{ color: '#DC2626' }}>
                          <strong>{likelyBounce}</strong> recipient(s) still on SendGrid suppression list.
                        </span>
                      </>
                    )}
                    {!cycle.preflight.hasRun && (
                      <>
                        <span style={{ color: '#CA8A04' }}>Note:</span>
                        <span style={{ color: '#CA8A04', fontSize: 12 }}>
                          Preflight not run yet. Suppression-based drops cannot be estimated.
                        </span>
                      </>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 20 }}>
                    <button className="btn ghost" onClick={() => setConfirmSendOpen(false)}>Cancel</button>
                    <button
                      className="btn primary"
                      onClick={() => { setConfirmSendOpen(false); cycle.handleSend(); }}
                    >
                      Confirm and start sending
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
      </section>
    </Layout>
  );
}
