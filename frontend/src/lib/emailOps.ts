import { apiFetch } from './http';
// Tier-agnostic helpers for the SendGrid preflight / reconciliation / ledger APIs.
// Used by both T0/T1 and T2/T3 SendPages; keeps the surface area small and typed.


export type SuppressionKind = 'bounces' | 'blocks' | 'invalid_emails' | 'spam_reports';

export interface PreflightEntry { email: string; kind: SuppressionKind; reason?: string | null }
export interface PreflightErrorPerKind { kind: SuppressionKind; statusCode: number; message: string }
export interface PreflightResult {
  configured: boolean;
  blocked: PreflightEntry[];
  totals?: Array<{ kind: SuppressionKind; count: number; capHit?: boolean }>;
  errors?: PreflightErrorPerKind[];
  note?: string;
  error?: string;
}

export async function preflightSuppressions(emails: string[]): Promise<PreflightResult> {
  try {
    const res = await apiFetch(`/api/email/preflight`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Emails: emails }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { configured: false, blocked: [], error: data.error || `HTTP ${res.status}` };
    }
    return (await res.json()) as PreflightResult;
  } catch (e) {
    return { configured: false, blocked: [], error: e instanceof Error ? e.message : String(e) };
  }
}

export interface RecipientStatus { email: string; status: string; opensCount?: number; lastEventTime: number; subject: string; code?: string | null }
export interface ReconcileResult {
  configured: boolean;
  message?: string;
  total?: number;                   // raw row count (To + CC)
  uniqueTotal?: number;             // distinct recipients (To only when toOnly)
  toOnly?: boolean;                 // counts are To-only (CC copies excluded)
  toExpected?: number;              // employees passed in from the loaded file
  toNotFound?: Array<{ email: string; code: string }>;
  allAddresses?: number;            // every address incl. CC, for reference
  ccRowsExcluded?: number;
  uniqueDelivered?: number;
  uniqueBounced?: number;
  uniqueOpened?: number;
  deliveryRatePct?: number;
  openRatePct?: number;
  bounceRatePct?: number;
  slicesWalked?: number;
  cappedSlices?: number;
  byStatus?: Record<string, number>;
  recipients?: RecipientStatus[];
  capHit?: boolean;
  note?: string | null;
  error?: string;
}

export async function reconcileDelivery(
  fromEmail: string,
  sinceUtc: Date,
  untilUtc?: Date,
  filters?: { subjectContains?: string; toContains?: string; toRecipients?: Array<{ code: string; email: string }> },
): Promise<ReconcileResult> {
  try {
    const res = await apiFetch(`/api/email/reconcile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        FromEmail: fromEmail,
        SinceUtc: sinceUtc.toISOString(),
        UntilUtc: untilUtc?.toISOString() ?? null,
        SubjectContains: filters?.subjectContains ?? null,
        ToContains: filters?.toContains ?? null,
        ToRecipients: filters?.toRecipients?.length
          ? filters.toRecipients.map((r) => ({ Code: r.code, Email: r.email }))
          : null,
      }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { configured: false, error: data.error || `HTTP ${res.status}` };
    }
    return (await res.json()) as ReconcileResult;
  } catch (e) {
    return { configured: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface LedgerEntry { empCode: string; email: string; via: 'sendgrid' | 'smtp'; sentAtUtc: string }
export interface LedgerResult { ddShort: string; count: number; entries: LedgerEntry[] }

export async function fetchLedger(ddShort: string): Promise<LedgerResult | null> {
  if (!ddShort) return null;
  try {
    const res = await apiFetch(`/api/email/ledger/${encodeURIComponent(ddShort)}`);
    if (!res.ok) return null;
    return (await res.json()) as LedgerResult;
  } catch {
    return null;
  }
}

export interface SuppressionRemoveResult {
  configured: boolean;
  requested?: number;
  totalRemoved?: number;
  perKind?: Array<{ kind: SuppressionKind; removed: number }>;
  errors?: PreflightErrorPerKind[];
  note?: string;
  error?: string;
}

// Removes the given emails from SendGrid's four suppression buckets so the next
// send actually attempts SMTP delivery. Fires DELETE across bounces/blocks/
// invalid_emails/spam_reports in parallel server-side (an address can be on more
// than one list). Requires a SendGrid key with suppression.*.delete scopes.
export async function removeSendGridSuppressions(emails: string[], excludeKinds?: string[]): Promise<SuppressionRemoveResult | null> {
  const list = emails.filter((e) => e && e.includes('@'));
  if (list.length === 0) return null;
  try {
    const res = await apiFetch(`/api/email/suppressions/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Emails: list, ExcludeKinds: excludeKinds && excludeKinds.length > 0 ? excludeKinds : undefined }),
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      return { configured: false, error: data.error || `HTTP ${res.status}` };
    }
    return (await res.json()) as SuppressionRemoveResult;
  } catch (e) {
    return { configured: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export interface LedgerRemoveResult { ddShort: string; removed: number; remaining: number }

// Removes the given empCodes from the backend's sent ledger. Used by the Send page's
// "Move suppressed to pending" button so the operator can retry addresses that were
// marked as sent locally but actually got dropped by SendGrid's suppression list.
export async function removeFromLedger(ddShort: string, empCodes: string[]): Promise<LedgerRemoveResult | null> {
  if (!ddShort || empCodes.length === 0) return null;
  try {
    const res = await apiFetch(`/api/email/ledger/${encodeURIComponent(ddShort)}/remove`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ EmpCodes: empCodes }),
    });
    if (!res.ok) return null;
    return (await res.json()) as LedgerRemoveResult;
  } catch {
    return null;
  }
}

// Sentinel used by the Send page to wake Render before the first big batch  -  hitting
// /api/health while the user stares at "Preparing…" turns the ~30-second cold boot
// into a visible progress step rather than a frozen spinner.
export async function pingHealth(timeoutMs = 45000): Promise<boolean> {
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await apiFetch(`/api/health`, { signal: ctrl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(to);
  }
}
