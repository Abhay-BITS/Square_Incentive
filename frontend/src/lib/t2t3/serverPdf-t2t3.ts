import { saveAs } from 'file-saver';
import JSZip from 'jszip';
import type { Rm } from './engine-t2t3.js';

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'https://square-incentive.onrender.com';

async function post(path: string, body: unknown): Promise<Blob> {
  const res = await fetch(`${API_BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `Server error (${res.status})`;
    try {
      msg = ((await res.json()) as { error?: string }).error || msg;
    } catch {
      // response was not JSON
    }
    throw new Error(msg);
  }
  return res.blob();
}

export async function downloadServerPdf(rm: Rm, onProgress?: (p: ZipProgress) => void): Promise<void> {
  if (rm.blocks && rm.blocks.length > 0) {
    throw new Error('Server PDF not available for promoted employees. Use HTML download instead.');
  }
  const blob = await postWithRetry('/api/pdf/single', { rm, tier: 't2t3' }, onProgress);
  saveAs(blob, `${rm.empCode}_${rm.calc.ddShort}DD.pdf`);
}

const BATCH_SIZE = 25;
const MAX_PART_BYTES = 450 * 1024 * 1024;
const RETRIES = 2;

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

async function postWithRetry(path: string, body: unknown, onProgress?: (p: ZipProgress) => void): Promise<Blob> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      if (attempt > 0) {
        onProgress?.({ message: `Retrying  -  attempt ${attempt + 1} of ${RETRIES + 1}`, detail: 'the PDF server may still be waking up' });
      }
      return await post(path, body);
    } catch (e) {
      lastError = e;
      if (attempt < RETRIES) {
        const waitMs = 3000 * (attempt + 1);
        onProgress?.({
          message: `Server not ready  -  waiting ${Math.round(waitMs / 1000)}s before retry`,
          detail: 'Render dynos take ~30s to cold-start; please keep this tab open',
        });
        await new Promise((r) => setTimeout(r, waitMs));
      }
    }
  }
  throw lastError;
}

function uniqueName(zip: JSZip, name: string): string {
  if (!zip.file(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let n = 2; n < 1000; n++) {
    const candidate = `${stem}_${n}${ext}`;
    if (!zip.file(candidate)) return candidate;
  }
  return `${stem}_${Date.now()}${ext}`;
}

function formatEta(ms: number): string {
  const min = Math.round(ms / 60000);
  if (min < 1) return 'less than a minute left';
  if (min < 60) return `about ${min} min left`;
  return `about ${Math.floor(min / 60)} h ${min % 60} min left`;
}

export interface ZipProgress {
  message: string;
  percent?: number;
  detail?: string;
}

export interface ZipResult {
  parts: number;
  generated: number;
  skippedPromo: string[];
}

export async function downloadServerPdfZip(rms: Rm[], onProgress?: (progress: ZipProgress) => void): Promise<ZipResult> {
  const nonPromo = rms.filter(rm => !rm.blocks || rm.blocks.length === 0);
  const skippedPromo = rms.filter(rm => rm.blocks && rm.blocks.length > 0).map(rm => rm.empCode);
  if (skippedPromo.length > 0) {
    console.warn(`Skipping ${skippedPromo.length} promo employee(s) from server PDF  -  use HTML export for those: ${skippedPromo.join(', ')}`);
  }
  if (nonPromo.length === 0) {
    throw new Error('All selected employees are promoted. Use HTML export instead.');
  }
  const ts = stamp();

  if (nonPromo.length <= BATCH_SIZE) {
    onProgress?.({ message: 'Generating PDFs…' });
    saveAs(await postWithRetry('/api/pdf/zip', { rms: nonPromo, tier: 't2t3' }, onProgress), `incentive_t2t3_pdfs_${ts}.zip`);
    return { parts: 1, generated: nonPromo.length, skippedPromo };
  }

  let part = new JSZip();
  let partBytes = 0;
  let savedParts = 0;
  const started = Date.now();

  async function flush() {
    if (partBytes === 0) return;
    savedParts++;
    const blob = await part.generateAsync({ type: 'blob', compression: 'STORE' });
    saveAs(blob, `incentive_t2t3_pdfs_${ts}_part${savedParts}.zip`);
    part = new JSZip();
    partBytes = 0;
  }

  try {
    for (let i = 0; i < nonPromo.length; i += BATCH_SIZE) {
      const done = i;
      const elapsed = Date.now() - started;
      onProgress?.({
        message: `Generating ${done} of ${nonPromo.length} PDFs`,
        percent: Math.round((done / nonPromo.length) * 100),
        detail: [
          savedParts > 0 ? `${savedParts} ZIP file${savedParts > 1 ? 's' : ''} saved` : '',
          done > 0 ? formatEta((elapsed / done) * (nonPromo.length - done)) : 'estimating time…',
        ]
          .filter(Boolean)
          .join(' · '),
      });

      const batch = await JSZip.loadAsync(await postWithRetry('/api/pdf/zip', { rms: nonPromo.slice(i, i + BATCH_SIZE), tier: 't2t3' }, onProgress));
      for (const name of Object.keys(batch.files)) {
        const data = await batch.files[name].async('uint8array');
        if (partBytes + data.length > MAX_PART_BYTES) await flush();
        // JSZip's internal map is name-keyed: a duplicate filename (duplicate empCode in
        // the input) silently overwrites the earlier entry. Append a numeric suffix so
        // both copies survive and the user can see the collision.
        part.file(uniqueName(part, name), data, { compression: 'STORE' });
        partBytes += data.length;
      }
    }
    onProgress?.({ message: 'Saving the last ZIP file…', percent: 100 });
    await flush();
  } catch (e) {
    if (savedParts > 0 || partBytes > 0) {
      await flush();
      throw new Error(
        `${e instanceof Error ? e.message : String(e)}. The PDFs generated so far were saved in ${savedParts} ZIP file(s); run the export again for the rest.`
      );
    }
    throw e;
  }
  return { parts: savedParts, generated: nonPromo.length, skippedPromo };
}
