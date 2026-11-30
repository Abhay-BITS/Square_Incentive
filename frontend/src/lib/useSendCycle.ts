import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchLedger, pingHealth, preflightSuppressions, removeFromLedger, removeSendGridSuppressions, type PreflightEntry } from './emailOps';
import { askConfirm } from './confirmDialog';

// Shared-between-tiers "send cycle" hook. Encapsulates sent/failed/via sets, counters,
// handleSend/handleSendOne/handlePause/handleClearSent, pre-flight suppression check,
// and backend-ledger seeding. Each tier passes in its tier-specific sendEmail and
// a getCc() that knows which fields to pull from the Rm.
//
// Rationale for extraction: last cycle the T0/T1 and T2/T3 SendPages had ~95%
// identical bodies. A bug fix in one needed to be remembered in the other; the
// 1,290 silent-drop class of bug could and did ship twice. This hook is the
// single source of truth for the send flow.

export type SendVia = 'sendgrid' | 'smtp';

export interface SendResult {
  empCode: string;
  success: boolean;
  error?: string;
  status?: number;
  via?: SendVia;
}

// Minimum fields the hook requires from an Rm. Each tier's Rm satisfies this.
export interface SendableRm {
  empCode: string;
  name: string;
  email: string;
  deals: unknown[];
  doj?: string;
  ddDate?: string;
  calc?: { ddShort?: string } | null;
}

export type SendStatus = 'idle' | 'sending' | 'paused' | 'done';

export interface UseSendCycleOptions<R extends SendableRm> {
  rms: R[];
  ddShort: string;
  storageKey: (ddShort: string) => string;
  getCc: (rm: R) => string[];
  sendEmail: (rm: R, cc: string[], smtpUser?: string, smtpPass?: string, fromEmail?: string, fromName?: string) => Promise<SendResult>;
  smtpUser?: string;
  smtpPass?: string;
  fromEmail: string;
  fromName: string;
  toast: (msg: string, kind?: '' | 'success' | 'err' | 'warn') => void;
}

const SEND_CONCURRENCY = 6;
const RATE_LIMIT_BACKOFF_MS = 2000;

export function useSendCycle<R extends SendableRm>(opts: UseSendCycleOptions<R>) {
  const { rms, ddShort, storageKey, getCc, sendEmail, smtpUser, smtpPass, fromEmail, fromName, toast } = opts;

  const [sentSet, setSentSet] = useState<Set<string>>(() => loadLocal(storageKey(ddShort)));
  const [failedMap, setFailedMap] = useState<Map<string, string>>(new Map());
  const [viaMap, setViaMap] = useState<Map<string, SendVia>>(new Map());
  const [status, setStatus] = useState<SendStatus>('idle');
  const [currentIdx, setCurrentIdx] = useState(0);
  const [sendCount, setSendCount] = useState(0);
  const [sendgridCount, setSendgridCount] = useState(0);
  const [smtpCount, setSmtpCount] = useState(0);
  const [sendTotal, setSendTotal] = useState(0);
  const [sendingCurrent, setSendingCurrent] = useState<{ name: string; empCode: string } | null>(null);
  const [sendingOne, setSendingOne] = useState<string | null>(null);
  const [wakeMessage, setWakeMessage] = useState<string | null>(null);

  const [preflight, setPreflight] = useState<{ configured: boolean; blocked: PreflightEntry[]; error?: string; note?: string; loading: boolean; hasRun: boolean }>({ configured: false, blocked: [], loading: false, hasRun: false });
  const [ledgerSeeded, setLedgerSeeded] = useState<{ count: number; whenUtc: string } | null>(null);
  // Progress state for the "Remove suppressed from SendGrid" action. The DELETE +
  // preflight-recheck sequence takes 5-20 seconds for a thousand-row list, so without
  // a visible state the operator wonders if their click did anything.
  const [removingSupp, setRemovingSupp] = useState<{ active: boolean; phase: 'idle' | 'deleting' | 'waiting' | 'rechecking'; total: number; label: string }>({ active: false, phase: 'idle', total: 0, label: '' });
  // Pause pipeline: handlePause sets abortRef, but the running send loop can't exit
  // until the in-flight batch completes. Without a visible signal, the Pause button
  // looks like it did nothing for 3-10 seconds. Flip pauseRequested=true the instant
  // Pause is clicked; the loop flips it back to false when it actually stops.
  const [pauseRequested, setPauseRequested] = useState(false);

  const abortRef = useRef(false);

  // Seed from the backend ledger once per ddShort  -  merges server-truth into the
  // browser's localStorage so switching machines / incognito / cleared cookies
  // can't double-send.
  useEffect(() => {
    if (!ddShort) return;
    let cancelled = false;
    (async () => {
      const res = await fetchLedger(ddShort);
      if (cancelled || !res || res.count === 0) return;
      setSentSet((prev) => {
        const next = new Set(prev);
        for (const e of res.entries) next.add(e.empCode);
        return next;
      });
      setViaMap((prev) => {
        const next = new Map(prev);
        for (const e of res.entries) next.set(e.empCode, e.via);
        return next;
      });
      const latest = res.entries.reduce((max, e) => e.sentAtUtc > max ? e.sentAtUtc : max, '');
      setLedgerSeeded({ count: res.count, whenUtc: latest });
    })();
    return () => { cancelled = true; };
  }, [ddShort]);

  // Persist sent set to localStorage. Ledger remains source of truth across sessions.
  useEffect(() => {
    if (!ddShort) return;
    try { localStorage.setItem(storageKey(ddShort), JSON.stringify([...sentSet])); } catch { /* quota */ }
  }, [sentSet, ddShort, storageKey]);

  // Abort in-flight loop if the component unmounts (back button / tab close).
  useEffect(() => () => { abortRef.current = true; }, []);

  // Derive sendable + pending + sent + failed sets.
  const sendableRms = useMemo(() => rms.filter((rm) => rm.email && !isNewNoDeal(rm)), [rms]);
  const newNoDealRms = useMemo(() => rms.filter((rm) => rm.email && isNewNoDeal(rm)), [rms]);
  const pendingRms = useMemo(() => sendableRms.filter((rm) => !sentSet.has(rm.empCode)), [sendableRms, sentSet]);
  const sentRms = useMemo(() => sendableRms.filter((rm) => sentSet.has(rm.empCode)), [sendableRms, sentSet]);
  const failedRms = useMemo(() => sendableRms.filter((rm) => failedMap.has(rm.empCode)), [sendableRms, failedMap]);

  // Suppressed emails from preflight, used to visually mark rows that SendGrid
  // will silently drop before the user commits to a big run. Defensive: a
  // malformed server response must never crash the render (optional access
  // on `b.email` since it could be undefined if the server returns the wrong casing).
  const suppressedSet = useMemo(() => {
    const s = new Set<string>();
    for (const b of preflight.blocked) {
      const em = typeof b?.email === 'string' ? b.email.toLowerCase() : '';
      if (em) s.add(em);
    }
    return s;
  }, [preflight.blocked]);

  // Per-kind suppression counts so the UI can show an informed breakdown before
  // the operator fires the DELETE. spam_reports deserves extra caution - those
  // are addresses that pressed "Report Spam" on an earlier email, and clearing
  // them without a conversation is bad hygiene.
  const suppressedByKind = useMemo(() => {
    const m: Record<string, string[]> = { bounces: [], blocks: [], invalid_emails: [], spam_reports: [] };
    for (const b of preflight.blocked) {
      const em = typeof b?.email === 'string' ? b.email.toLowerCase() : '';
      const k = typeof b?.kind === 'string' ? b.kind : '';
      if (em && k && m[k]) m[k].push(em);
    }
    return m;
  }, [preflight.blocked]);

  const runPreflight = useCallback(async () => {
    const emails = sendableRms.map((r) => r.email).filter(Boolean);
    if (emails.length === 0) { toast('No recipients to check', 'err'); return; }
    setPreflight((p) => ({ ...p, loading: true }));
    const result = await preflightSuppressions(emails);
    const scopeIssue = (result.errors ?? []).some((e) => e.statusCode === 403 || /scope|forbidden/i.test(e.message));
    setPreflight({ configured: result.configured, blocked: result.blocked, error: result.error, note: result.note, loading: false, hasRun: true });
    if (result.error) {
      toast(`Preflight error: ${result.error}`, 'err');
      return;
    }
    if (!result.configured) {
      toast('SendGrid API not configured on server, preflight unavailable', 'warn');
      return;
    }
    if (scopeIssue) {
      toast('SendGrid API key is missing the suppressions.read scope. Results may be incomplete.', 'warn');
    }
    if (result.blocked.length === 0) {
      toast('Preflight ok, no recipients on SendGrid suppression lists', 'success');
      return;
    }

    // Auto-reset: any "Sent" recipient whose email is on SendGrid's suppression list
    // gets flipped back to Pending right here, without needing a separate button
    // click. The operator is almost never going to say "no, keep them as Sent even
    // though the mail got silently dropped" - that was the 1,290 silent-drop bug we
    // shipped by trusting the Sent flag. Doing it automatically makes the right thing
    // the default, and matches the mental model: "preflight found them stuck" ->
    // "preflight unsticks them."
    const foundEmails = new Set<string>();
    for (const b of result.blocked) {
      const em = typeof b?.email === 'string' ? b.email.toLowerCase() : '';
      if (em) foundEmails.add(em);
    }
    const toResetEmps = sendableRms
      .filter((rm) => foundEmails.has(rm.email.toLowerCase()) && sentSet.has(rm.empCode))
      .map((rm) => rm.empCode);

    if (toResetEmps.length === 0) {
      // Nothing was marked Sent yet; just warn the operator so they know a send attempt will drop these.
      toast(`${result.blocked.length} recipient(s) are on SendGrid suppression list; they will be dropped unless cleared.`, 'warn');
      return;
    }

    if (!ddShort) {
      toast(`${result.blocked.length} suppressed; cannot auto-reset because no cycle (ddShort) is loaded.`, 'warn');
      return;
    }

    const ledgerResult = await removeFromLedger(ddShort, toResetEmps);
    if (!ledgerResult) {
      toast(`${result.blocked.length} suppressed found, but could not reach the server to reset the ledger.`, 'err');
      return;
    }
    const removeSet = new Set(toResetEmps);
    setSentSet((prev) => {
      const next = new Set<string>();
      for (const c of prev) if (!removeSet.has(c)) next.add(c);
      return next;
    });
    setViaMap((prev) => {
      const next = new Map(prev);
      for (const c of removeSet) next.delete(c);
      return next;
    });
    setStatus('idle');
    toast(
      `${result.blocked.length} on SendGrid suppression list. Moved ${ledgerResult.removed} back to Pending automatically.`,
      'warn',
    );
  }, [sendableRms, sentSet, ddShort, toast]);

  const handleSendOne = useCallback(async (rm: R) => {
    setSendingOne(rm.empCode);
    const cc = getCc(rm);
    const result = await sendEmail(rm, cc, smtpPass ? smtpUser : undefined, smtpPass || undefined, fromEmail, fromName);
    if (result.success) {
      setSentSet((prev) => { const next = new Set(prev); next.add(rm.empCode); return next; });
      setFailedMap((prev) => { if (!prev.has(rm.empCode)) return prev; const next = new Map(prev); next.delete(rm.empCode); return next; });
      if (result.via) setViaMap((prev) => new Map(prev).set(rm.empCode, result.via!));
      toast(`Sent to ${rm.name}${result.via ? ` via ${result.via === 'sendgrid' ? 'SendGrid' : 'SMTP fallback'}` : ''}`, 'success');
    } else {
      setFailedMap((prev) => new Map(prev).set(rm.empCode, result.error || 'Unknown error'));
      toast(`Failed: ${result.error}`, 'err');
    }
    setSendingOne(null);
  }, [getCc, sendEmail, smtpPass, smtpUser, fromEmail, fromName, toast]);

  const handleSend = useCallback(async () => {
    abortRef.current = false;
    setPauseRequested(false);
    setStatus('sending');

    // Cold-start UX: tell the user if the server is asleep rather than show a
    // frozen "Sending…" spinner for ~30s. First HEAD is capped at 45s.
    setWakeMessage('Waking up the server (may take ~30s on first send)…');
    const awake = await pingHealth(45000);
    setWakeMessage(null);
    if (!awake) {
      toast('Server did not respond within 45s  -  proceeding anyway; first few sends may be slow.', 'warn');
    }

    const toSend = pendingRms;
    setSendTotal(toSend.length);
    setSendCount(0);
    setSendgridCount(0);
    setSmtpCount(0);
    setCurrentIdx(0);
    let count = 0;
    let failedCount = 0;
    let sgLocal = 0;
    let smtpLocal = 0;

    for (let i = 0; i < toSend.length; i += SEND_CONCURRENCY) {
      if (abortRef.current) { setStatus('paused'); setPauseRequested(false); return; }

      const batch = toSend.slice(i, i + SEND_CONCURRENCY);
      setSendingCurrent({
        name: batch.length === 1 ? batch[0].name : `${batch.length} in parallel`,
        empCode: batch.map((r) => r.empCode).join(', '),
      });

      const results = await Promise.all(batch.map((rm) =>
        sendEmail(rm, getCc(rm), smtpPass ? smtpUser : undefined, smtpPass || undefined, fromEmail, fromName)
      ));

      const nowSent: string[] = [];
      const nowFailed: Array<[string, string]> = [];
      const nowVia: Array<[string, SendVia]> = [];
      let sawRateLimit = false;
      for (let j = 0; j < batch.length; j++) {
        const rm = batch[j];
        const result = results[j];
        if (result.success) {
          nowSent.push(rm.empCode);
          count++;
          if (result.via === 'sendgrid') sgLocal++;
          else if (result.via === 'smtp') smtpLocal++;
          if (result.via) nowVia.push([rm.empCode, result.via]);
        } else {
          if (result.status === 429) sawRateLimit = true;
          nowFailed.push([rm.empCode, result.error || 'Unknown error']);
          failedCount++;
        }
      }
      if (nowSent.length > 0) {
        setSentSet((prev) => { const next = new Set(prev); for (const c of nowSent) next.add(c); return next; });
        setFailedMap((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const c of nowSent) if (next.delete(c)) changed = true;
          return changed ? next : prev;
        });
      }
      if (nowVia.length > 0) {
        setViaMap((prev) => { const next = new Map(prev); for (const [c, v] of nowVia) next.set(c, v); return next; });
      }
      if (nowFailed.length > 0) {
        setFailedMap((prev) => { const next = new Map(prev); for (const [c, e] of nowFailed) next.set(c, e); return next; });
      }

      setSendCount(count);
      setSendgridCount(sgLocal);
      setSmtpCount(smtpLocal);
      setCurrentIdx(Math.min(i + batch.length, toSend.length));

      if (sawRateLimit && i + SEND_CONCURRENCY < toSend.length && !abortRef.current) {
        await new Promise((r) => setTimeout(r, RATE_LIMIT_BACKOFF_MS));
      }
    }

    setSendCount(count);
    setSendgridCount(sgLocal);
    setSmtpCount(smtpLocal);
    setStatus('done');
    setPauseRequested(false);
    const breakdown = sgLocal > 0 || smtpLocal > 0 ? ` (SendGrid: ${sgLocal} · SMTP fallback: ${smtpLocal})` : '';
    toast(`Finished! ${count} sent${breakdown}, ${failedCount} failed.`, failedCount > 0 ? 'err' : 'success');
  }, [pendingRms, sendEmail, getCc, smtpPass, smtpUser, fromEmail, fromName, toast]);

  const handlePause = useCallback(() => {
    abortRef.current = true;
    setPauseRequested(true);
  }, []);

  // Clean up SendGrid suppressions for every recipient that preflight flagged as
  // suppressed. Fires DELETE against all four buckets so an address stuck in more
  // than one list gets fully cleared. After it finishes, re-runs preflight so the
  // UI reflects the new (expected: much smaller) suppressed count.
  const removeSuppressionsFromSendGrid = useCallback(async (opts?: { excludeKinds?: string[] }): Promise<number> => {
    if (suppressedSet.size === 0) {
      toast('Nothing to remove. Run "Check suppressions" first.', 'warn');
      return 0;
    }
    // If the caller nominated kinds to skip (e.g. spam_reports), restrict the
    // DELETE payload to the remaining kinds' addresses so SendGrid doesn't touch
    // the sensitive entries.
    const exclude = new Set(opts?.excludeKinds ?? []);
    let emails: string[];
    if (exclude.size > 0) {
      const keep = new Set<string>();
      for (const k of Object.keys(suppressedByKind)) {
        if (exclude.has(k)) continue;
        for (const e of suppressedByKind[k]) keep.add(e);
      }
      emails = Array.from(keep);
      if (emails.length === 0) { toast('Nothing to remove after excluding the selected kinds.', 'warn'); return 0; }
    } else {
      emails = Array.from(suppressedSet);
    }
    const excludeMsg = exclude.size > 0 ? `\n\nSkipping: ${Array.from(exclude).join(', ')}` : '';
    const ok = await askConfirm(
      `Remove ${emails.length} recipient(s) from SendGrid's suppression lists?\n\n`
      + `Each address is removed from bounces, blocks, invalid_emails, and spam_reports${exclude.size > 0 ? ' (except the skipped kinds below)' : ''}.${excludeMsg}\n\n`
      + `After this, next send will attempt real SMTP delivery. If any address is still truly invalid, it will bounce again and get re-suppressed automatically.\n\n`
      + `Proceed?`,
    );
    if (!ok) return 0;
    const hitKinds = 4 - exclude.size;
    setRemovingSupp({ active: true, phase: 'deleting', total: emails.length, label: `Sending DELETE for ${emails.length} address(es) across ${hitKinds} list${hitKinds === 1 ? '' : 's'}...` });
    try {
      const result = await removeSendGridSuppressions(emails, Array.from(exclude));
      if (!result) { toast('Could not reach the server', 'err'); return 0; }
      if (result.error) { toast(`Remove failed: ${result.error}`, 'err'); return 0; }
      if (!result.configured) { toast(result.note || 'SendGrid not configured on server', 'warn'); return 0; }
      const scopeIssue = (result.errors ?? []).some((e) => e.statusCode === 403 || /scope|forbidden/i.test(e.message));
      if (scopeIssue) {
        toast('SendGrid API key lacks suppression.*.delete scope. Add Full Access on Suppressions to the key and retry.', 'warn');
        return 0;
      }
      toast(`Fired DELETE on ${result.requested ?? 0} address(es) across 4 lists. Re-running preflight to confirm what cleared.`, 'success');
      // SendGrid's DELETE returns 204 whether the entry existed or not, so re-run preflight
      // to see the actual drop in the suppressed count. Give SendGrid's read cache a moment
      // to catch up to writes (~3s empirically).
      setRemovingSupp({ active: true, phase: 'waiting', total: emails.length, label: `Waiting ~3s for SendGrid's read cache to catch up...` });
      await new Promise((r) => setTimeout(r, 3500));
      setRemovingSupp({ active: true, phase: 'rechecking', total: emails.length, label: `Re-running preflight on ${emails.length} address(es) to confirm what cleared...` });
      setPreflight((p) => ({ ...p, loading: true }));
      const refreshed = await preflightSuppressions(emails);
      setPreflight({ configured: refreshed.configured, blocked: refreshed.blocked, error: refreshed.error, note: refreshed.note, loading: false, hasRun: true });
      const stillSuppressed = refreshed.blocked.length;
      const actuallyRemoved = emails.length - stillSuppressed;
      toast(`Cleaned ${actuallyRemoved} of ${emails.length} on SendGrid. ${stillSuppressed > 0 ? `${stillSuppressed} still showing - SendGrid read cache may lag; try again if stuck.` : 'All clear.'}`, stillSuppressed > 0 ? 'warn' : 'success');
      return actuallyRemoved;
    } finally {
      setRemovingSupp({ active: false, phase: 'idle', total: 0, label: '' });
    }
  }, [suppressedSet, toast]);

  const handleClearSent = useCallback(async () => {
    if (!(await askConfirm('Clear the sent tracking for this cycle? This does NOT unsend any emails and will NOT remove the backend ledger (which will re-seed on refresh).'))) return;
    setSentSet(new Set());
    setFailedMap(new Map());
    setViaMap(new Map());
    setSendgridCount(0);
    setSmtpCount(0);
    setStatus('idle');
  }, []);

  // Suppressed-to-Pending reset used to be a manual button; it is now folded into
  // `runPreflight` which auto-moves any "Sent" recipient whose email is on SendGrid's
  // suppression list back into Pending as part of the same action. Keeping the
  // manual version around created two paths to the same state - gone now.

  return {
    // state
    sentSet, failedMap, viaMap, status, currentIdx, sendCount, sendgridCount, smtpCount, sendTotal,
    sendingCurrent, sendingOne, wakeMessage, preflight, ledgerSeeded, suppressedSet, suppressedByKind, removingSupp, pauseRequested,
    // derived
    sendableRms, newNoDealRms, pendingRms, sentRms, failedRms,
    // actions
    handleSend, handleSendOne, handlePause, handleClearSent, runPreflight,
    removeSuppressionsFromSendGrid,
  };

}

function loadLocal(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return new Set(JSON.parse(raw) as string[]);
  } catch { /* empty */ }
  return new Set();
}

function isNewNoDeal(rm: SendableRm): boolean {
  if (!rm.doj || !rm.ddDate || rm.deals.length > 0) return false;
  const doj = new Date(rm.doj);
  const dd = new Date(rm.ddDate);
  if (isNaN(doj.getTime()) || isNaN(dd.getTime())) return false;
  const ddM = dd.getFullYear() * 12 + dd.getMonth();
  const dojM = doj.getFullYear() * 12 + doj.getMonth();
  return dojM === ddM || dojM === ddM - 1;
}
