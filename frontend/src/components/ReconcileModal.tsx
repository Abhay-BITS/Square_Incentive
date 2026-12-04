import { useState } from 'react';
import { reconcileDelivery, type ReconcileResult } from '../lib/emailOps';

interface Props {
  fromEmail: string;
  defaultSinceUtc?: Date;
  onClose: () => void;
  /** Employees the statements were addressed to. When given, all counts are To only
   *  (CC copies to managers are excluded). */
  toRecipients?: Array<{ code: string; email: string }>;
}

// Post-flight delivery reconciliation: queries SendGrid's Email Activity API
// for sends from `fromEmail` within the time window, groups by actual
// delivery status (delivered / bounce / drop / deferred / processed / ...)
// and shows the breakdown. Answers "was the 'Sent' badge true?"
export function ReconcileModal({ fromEmail, defaultSinceUtc, onClose, toRecipients }: Props) {
  const defaultSince = defaultSinceUtc ?? new Date(Date.now() - 2 * 60 * 60 * 1000);
  const [sinceLocal, setSinceLocal] = useState(toLocalInput(defaultSince));
  const [untilLocal, setUntilLocal] = useState<string>('');
  const [subjectFilter, setSubjectFilter] = useState('');
  const [toFilter, setToFilter] = useState('');
  const [result, setResult] = useState<ReconcileResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState<string>('all');

  function setWindow(preset: 'last2h' | 'today' | 'yesterday' | 'last24h' | 'last7d') {
    const now = new Date();
    let since: Date;
    let until: Date | null = null;
    if (preset === 'last2h') { since = new Date(now.getTime() - 2 * 60 * 60 * 1000); }
    else if (preset === 'last24h') { since = new Date(now.getTime() - 24 * 60 * 60 * 1000); }
    else if (preset === 'last7d') { since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000); }
    else if (preset === 'today') { since = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0); }
    else {
      // yesterday 00:00 to today 00:00 local time
      since = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0);
      until = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0);
    }
    setSinceLocal(toLocalInput(since));
    setUntilLocal(until ? toLocalInput(until) : '');
  }

  async function run() {
    setLoading(true);
    setResult(null);
    const sinceDate = new Date(sinceLocal);
    const untilDate = untilLocal ? new Date(untilLocal) : undefined;
    const res = await reconcileDelivery(fromEmail, sinceDate, untilDate, {
      subjectContains: subjectFilter.trim() || undefined,
      toContains: toFilter.trim() || undefined,
      toRecipients,
    });
    setResult(res);
    setLoading(false);
  }

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal-body" style={{ maxWidth: 820 }} onClick={(e) => e.stopPropagation()}>
        <h3>Post-flight delivery check</h3>

        <div style={{ marginTop: 14, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 0.5 }}>Quick window:</span>
          <button className="btn ghost sm" onClick={() => setWindow('last2h')}>Last 2h</button>
          <button className="btn ghost sm" onClick={() => setWindow('today')}>Today</button>
          <button className="btn ghost sm" onClick={() => setWindow('yesterday')}>Yesterday</button>
          <button className="btn ghost sm" onClick={() => setWindow('last24h')}>Last 24h</button>
          <button className="btn ghost sm" onClick={() => setWindow('last7d')}>Last 7 days</button>
        </div>

        <div className="smtp-row" style={{ marginTop: 10, alignItems: 'end', flexWrap: 'wrap' }}>
          <label>
            From email
            <input type="email" value={fromEmail} readOnly className="input" />
          </label>
          <label>
            Since (local time)
            <input
              type="datetime-local"
              value={sinceLocal}
              onChange={(e) => setSinceLocal(e.target.value)}
              className="input"
            />
          </label>
          <label>
            Until (optional)
            <input
              type="datetime-local"
              value={untilLocal}
              onChange={(e) => setUntilLocal(e.target.value)}
              className="input"
              placeholder="now"
            />
          </label>
        </div>
        <p className="hint" style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--muted)' }}>
          For a past send, set only Since and leave Until empty. Emails are grouped by their latest event, so anyone who opened after Until drops out of the count.
        </p>

        <div className="smtp-row" style={{ marginTop: 10, alignItems: 'end', flexWrap: 'wrap' }}>
          <label>
            Subject contains (optional)
            <input
              type="text"
              value={subjectFilter}
              onChange={(e) => setSubjectFilter(e.target.value)}
              className="input"
              placeholder='e.g. "October Dollar Day"'
            />
          </label>
          <label>
            Recipient contains (optional)
            <input
              type="text"
              value={toFilter}
              onChange={(e) => setToFilter(e.target.value)}
              className="input"
              placeholder="e.g. abhay.maddheshiya"
            />
          </label>
          <button className="btn primary" onClick={run} disabled={loading}>
            {loading ? <><span className="spinner"></span> Walking time window…</> : 'Run check'}
          </button>
        </div>

        {result && !result.configured && (
          <div className="panel panel-amber" style={{ marginTop: 16 }}>
            SendGrid API key not configured on the server, or the API returned an error.
            {result.error && <div style={{ marginTop: 4 }}><code>{result.error}</code></div>}
            {result.message && <div style={{ marginTop: 4 }}>{result.message}</div>}
          </div>
        )}

        {result && result.configured && (
          <>
            {result.capHit && (
              <div style={{ marginTop: 16, padding: '10px 14px', borderRadius: 8, background: '#FEE2E2', border: '1px solid #FCA5A5', color: '#B02E2E', fontSize: 13 }}>
                <strong>These numbers are incomplete.</strong> SendGrid could not return every email in this window. {result.note}
              </div>
            )}
            {/* Top-line summary cards: delivery rate + open rate are what the operator
                really wants to know. Everything else (per-status breakdown, per-row list)
                is there if they want to drill in. */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 12, marginTop: 16 }}>
              <SummaryCard
                label={result.toOnly ? 'Employees (To)' : 'Unique recipients'}
                value={(result.uniqueTotal ?? 0).toLocaleString()}
                sub={result.toOnly ? `of ${(result.toExpected ?? 0).toLocaleString()} in the loaded file · CC excluded` : 'includes CC copies'}
              />
              <SummaryCard label="Delivered" value={`${result.uniqueDelivered ?? 0}`} pct={result.deliveryRatePct} color="#16A34A" />
              <SummaryCard label="Opened" value={`${result.uniqueOpened ?? 0}`} pct={result.openRatePct} pctLabel="of delivered" color="#0066FF" />
              <SummaryCard label="Bounced" value={`${result.uniqueBounced ?? 0}`} pct={result.bounceRatePct} color="#DC2626" />
            </div>

            {result.toOnly && (result.toNotFound?.length ?? 0) > 0 && (
              <div style={{ marginTop: 12, fontSize: 12, color: 'var(--muted)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span>
                  <strong style={{ color: 'var(--ink)' }}>{result.toNotFound!.length.toLocaleString()}</strong> employee(s) in the loaded file have no statement in this window
                  (not sent yet, sent before Since, or not visible in SendGrid yet).
                </span>
                <button className="btn sm ghost" onClick={() => downloadNotFoundCsv(result.toNotFound ?? [], sinceLocal)}>Download list</button>
              </div>
            )}
            {result.toOnly && (result.allAddresses ?? 0) > (result.uniqueTotal ?? 0) && (
              <div style={{ marginTop: 6, fontSize: 12, color: 'var(--muted)' }}>
                Not counted: {((result.allAddresses ?? 0) - (result.uniqueTotal ?? 0)).toLocaleString()} other address(es) in this window, mostly managers on CC.
              </div>
            )}

            <div className="send-filters" style={{ marginTop: 16 }}>
              <button className={'btn sm ' + (filter === 'all' ? 'primary' : 'ghost')} onClick={() => setFilter('all')}>All ({result.recipients?.length ?? 0})</button>
              <button className={'btn sm ' + (filter === 'delivered' ? 'primary' : 'ghost')} onClick={() => setFilter('delivered')}>delivered ({result.uniqueDelivered ?? 0})</button>
              <button className={'btn sm ' + (filter === 'opened' ? 'primary' : 'ghost')} onClick={() => setFilter('opened')}>opened ({result.uniqueOpened ?? 0})</button>
              <button className={'btn sm ' + (filter === 'not_delivered' ? 'primary' : 'ghost')} onClick={() => setFilter('not_delivered')}>bounced ({result.uniqueBounced ?? 0})</button>
              {(result.uniqueBounced ?? 0) > 0 && (
                <button
                  className="btn sm secondary"
                  style={{ marginLeft: 'auto' }}
                  onClick={() => downloadBouncedCsv(result.recipients ?? [], sinceLocal)}
                  title="Download the bounced recipients as CSV"
                >
                  Download bounced CSV
                </button>
              )}
            </div>

            <div style={{ maxHeight: 320, overflowY: 'auto', marginTop: 8, border: '1px solid var(--border)', borderRadius: 4 }}>
              <table className="send-table">
                <thead>
                  <tr>
                    {result.toOnly && <th>Code</th>}
                    <th>Recipient</th>
                    <th>Status</th>
                    <th>Opens</th>
                    <th>Last event (UTC)</th>
                    <th>Subject</th>
                  </tr>
                </thead>
                <tbody>
                  {(result.recipients ?? [])
                    .filter((r) => filter === 'all'
                      ? true
                      : filter === 'opened' ? (r.opensCount ?? 0) > 0
                      : r.status.toLowerCase() === filter)
                    .slice(0, 500)
                    .map((r, i) => (
                      <tr key={`${r.email}-${i}`}>
                        {result.toOnly && <td className="nowrap mono">{r.code ?? ''}</td>}
                        <td className="nowrap">{r.email}</td>
                        <td className="nowrap" style={{ color: statusColor(r.status) }}>{r.status}</td>
                        <td className="mono">{r.opensCount ?? 0}</td>
                        <td className="nowrap mono" style={{ fontSize: 11 }}>{r.lastEventTime > 0 ? new Date(r.lastEventTime * 1000).toISOString().slice(0, 19) : ' - '}</td>
                        <td style={{ fontSize: 11 }}>{r.subject}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
              {(result.recipients?.length ?? 0) > 500 && (
                <p className="hint" style={{ padding: 8, textAlign: 'center' }}>
                  Showing first 500 of {result.recipients?.length}
                </p>
              )}
            </div>
          </>
        )}

        <button className="btn ghost" onClick={onClose} style={{ marginTop: 16 }}>Close</button>
      </div>
    </div>
  );
}

interface SummaryCardProps { label: string; value: string; pct?: number; pctLabel?: string; color?: string; sub?: string }
function SummaryCard({ label, value, pct, pctLabel, color, sub }: SummaryCardProps) {
  return (
    <div style={{ padding: 12, borderRadius: 8, background: 'var(--surface-alt, #f5f7fb)', border: '1px solid var(--border, #e3e8ee)' }}>
      <div style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 24, fontWeight: 700, color: color ?? 'inherit', lineHeight: 1.1 }}>{value}</div>
      {pct !== undefined && (
        <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 4 }}>
          <strong style={{ color: color ?? 'inherit' }}>{pct}%</strong> {pctLabel ?? ''}
        </div>
      )}
      {sub && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 4 }}>{sub}</div>}
    </div>
  );
}

function toLocalInput(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function downloadNotFoundCsv(rows: Array<{ email: string; code: string }>, sinceLocal: string): void {
  if (rows.length === 0) return;
  const csv = ['employee_code,email', ...rows.map((r) => `${r.code},${r.email}`)].join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `not_found_in_sendgrid_${sinceLocal.replace(/[:T]/g, '-').slice(0, 16)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function downloadBouncedCsv(recipients: Array<{ email: string; status: string; opensCount?: number; lastEventTime: number; subject: string; code?: string | null }>, sinceLocal: string): void {
  const bounced = recipients.filter((r) => r.status.toLowerCase() === 'not_delivered');
  if (bounced.length === 0) return;
  const escape = (s: string | number | undefined) => {
    const str = String(s ?? '');
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  const header = ['employee_code', 'email', 'status', 'last_event_utc', 'opens_count', 'last_subject'];
  const rows = bounced.map((r) => [
    r.code ?? '',
    r.email,
    r.status,
    r.lastEventTime > 0 ? new Date(r.lastEventTime * 1000).toISOString() : '',
    r.opensCount ?? 0,
    r.subject,
  ].map(escape).join(','));
  const csv = [header.join(','), ...rows].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  // Build a filename anchored on the since-date so repeated downloads don't collide.
  const safeSince = sinceLocal.replace(/[:T]/g, '-').slice(0, 16);
  a.download = `bounced_recipients_${safeSince}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function statusColor(status: string): string | undefined {
  const s = status.toLowerCase();
  if (s === 'delivered') return '#16A34A';
  if (s === 'processed' || s === 'deferred') return '#B45309';
  if (s === 'bounce' || s === 'drop' || s === 'dropped' || s === 'blocked' || s === 'spam') return '#DC2626';
  return undefined;
}
