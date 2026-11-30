import { createContext, useContext, useRef, useState, type ReactNode } from 'react';
import { calculateIncentive, validateAndNormalize } from '../lib/t2t3/engine-t2t3.js';
import type { Issue, Rm } from '../lib/t2t3/engine-t2t3.js';
import { uploadWorkbook } from '../lib/api.js';
import { parseExcelLocal } from '../lib/parseLocal.js';

type ToastKind = '' | 'success' | 'err' | 'warn';

export interface LoadStage {
  kind: 'uploading' | 'processing' | 'calculating';
  percent?: number;
  detail?: string;
}
interface Toast {
  id: number;
  msg: string;
  kind: ToastKind;
}

interface AppState {
  rms: Rm[];
  issues: Issue[];
  joinedCount: number;
  rawRmRows: Record<string, unknown>[];
  rawDlRows: Record<string, unknown>[];
  navStatus: string;
  activeRmId: string | null;
  setActiveRmId: (id: string | null) => void;
  toast: (msg: string, kind?: ToastKind) => void;
  loadFile: (file: File, onStage?: (stage: LoadStage) => void) => Promise<boolean>;
  loadFromRows: (rmRows: Record<string, unknown>[], dlRows: Record<string, unknown>[], label: string, onStage?: (stage: LoadStage) => void) => Promise<boolean>;
  reset: () => void;
}

const Ctx = createContext<AppState | null>(null);

export function AppProviderT2T3({ children }: { children: ReactNode }) {
  const [rms, setRms] = useState<Rm[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [joinedCount, setJoinedCount] = useState(0);
  const [rawRmRows, setRawRmRows] = useState<Record<string, unknown>[]>([]);
  const [rawDlRows, setRawDlRows] = useState<Record<string, unknown>[]>([]);
  const [navStatus, setNavStatus] = useState('No file loaded');
  const [activeRmId, setActiveRmId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastIdRef = useRef(0);

  function toast(msg: string, kind: ToastKind = '') {
    const id = ++toastIdRef.current;
    setToasts((t) => [...t, { id, msg, kind }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 2800);
  }

  function reset() {
    setRms([]);
    setIssues([]);
    setJoinedCount(0);
    setRawRmRows([]);
    setRawDlRows([]);
    setActiveRmId(null);
    setNavStatus('No file loaded');
  }

  async function loadFile(file: File, onStage?: (stage: LoadStage) => void): Promise<boolean> {
    const tick = () => new Promise<void>((r) => setTimeout(r, 0));
    try {
      let rmRowsParsed: Record<string, unknown>[];
      let dlRowsParsed: Record<string, unknown>[];
      try {
        onStage?.({ kind: 'uploading', percent: 0 });
        const res = await uploadWorkbook(file, (f) => {
          onStage?.(f >= 1 ? { kind: 'processing' } : { kind: 'uploading', percent: Math.round(f * 100) });
        });
        if (!res.success || !res.rmRows || !res.dlRows) throw new Error(res.error || 'Server parse failed');
        rmRowsParsed = res.rmRows;
        dlRowsParsed = res.dlRows;
      } catch {
        onStage?.({ kind: 'processing', detail: 'Server unavailable  -  parsing locally…' });
        await tick();
        const local = await parseExcelLocal(file, 't2t3');
        rmRowsParsed = local.rmRows;
        dlRowsParsed = local.dlRows;
      }
      onStage?.({ kind: 'calculating', percent: 0, detail: 'Validating rows' });
      await tick();
      setRawRmRows(rmRowsParsed);
      setRawDlRows(dlRowsParsed);
      const { rms: parsedRms, issues: parsedIssues, joinedCount: jc } = validateAndNormalize(rmRowsParsed, dlRowsParsed);
      for (let i = 0; i < parsedRms.length; i++) {
        parsedRms[i].calc = calculateIncentive(parsedRms[i]);
        if (i % 100 === 99 || i === parsedRms.length - 1) {
          onStage?.({
            kind: 'calculating',
            percent: Math.round(((i + 1) / parsedRms.length) * 100),
            detail: `Calculating incentives for ${i + 1} of ${parsedRms.length} employees`,
          });
          await tick();
        }
      }
      setRms(parsedRms);
      setIssues(parsedIssues);
      setJoinedCount(jc);
      setActiveRmId(null);
      setNavStatus(file.name + ' · ' + parsedRms.length + ' employees');
      return true;
    } catch (e) {
      toast('Could not parse file: ' + (e instanceof Error ? e.message : String(e)), 'err');
      return false;
    }
  }

  async function loadFromRows(
    rmRows: Record<string, unknown>[],
    dlRows: Record<string, unknown>[],
    label: string,
    onStage?: (stage: LoadStage) => void,
  ): Promise<boolean> {
    const tick = () => new Promise<void>((r) => setTimeout(r, 0));
    try {
      onStage?.({ kind: 'calculating', percent: 0, detail: 'Validating rows' });
      await tick();
      setRawRmRows(rmRows);
      setRawDlRows(dlRows);
      const { rms: parsedRms, issues: parsedIssues, joinedCount: jc } = validateAndNormalize(rmRows, dlRows);
      for (let i = 0; i < parsedRms.length; i++) {
        parsedRms[i].calc = calculateIncentive(parsedRms[i]);
        if (i % 100 === 99 || i === parsedRms.length - 1) {
          onStage?.({
            kind: 'calculating',
            percent: Math.round(((i + 1) / parsedRms.length) * 100),
            detail: `Calculating incentives for ${i + 1} of ${parsedRms.length} employees`,
          });
          await tick();
        }
      }
      setRms(parsedRms);
      setIssues(parsedIssues);
      setJoinedCount(jc);
      setActiveRmId(null);
      setNavStatus(label + ' · ' + parsedRms.length + ' employees');
      return true;
    } catch (e) {
      toast('Could not process data: ' + (e instanceof Error ? e.message : String(e)), 'err');
      return false;
    }
  }

  return (
    <Ctx.Provider value={{ rms, issues, joinedCount, rawRmRows, rawDlRows, navStatus, activeRmId, setActiveRmId, toast, loadFile, loadFromRows, reset }}>
      {children}
      <div className="toast-container">
        {toasts.map((t) => (
          <div key={t.id} className={'toast' + (t.kind ? ' ' + t.kind : '')}>
            {t.msg}
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export function useAppT2T3() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAppT2T3 must be used inside AppProviderT2T3');
  return v;
}
