import * as XLSX from 'xlsx';
import { normKey } from './merge';

export interface ParsedSheet {
  fileName: string;
  headers: string[];
  rows: Record<string, string>[];
}

// Reads a CSV (or the first sheet of an .xlsx/.xls) into header names plus one string
// record per row. CSV is read as text so UTF-8 names survive, and with raw:true so
// values like "00123" or "1/2/2026" stay exactly as typed.
export async function parseRecipientFile(file: File): Promise<ParsedSheet> {
  const isCsv = /\.(csv|tsv|txt)$/i.test(file.name) || file.type === 'text/csv';
  const wb = isCsv
    ? XLSX.read((await file.text()).replace(/^﻿/, ''), { type: 'string', raw: true })
    : XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) throw new Error('The file has no sheets.');

  const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: '', raw: false, blankrows: false });
  const cell = (v: unknown) => (v == null ? '' : String(v)).trim();
  const headerIdx = grid.findIndex((r) => r.some((v) => cell(v) !== ''));
  if (headerIdx < 0) throw new Error('The file is empty.');

  const seen = new Map<string, number>();
  const headers = grid[headerIdx].map((v, i) => {
    let h = cell(v) || `Column ${i + 1}`;
    const n = seen.get(h.toLowerCase()) ?? 0;
    seen.set(h.toLowerCase(), n + 1);
    if (n > 0) h = `${h} (${n + 1})`;
    return h;
  });

  const rows: Record<string, string>[] = [];
  for (const r of grid.slice(headerIdx + 1)) {
    if (!r.some((v) => cell(v) !== '')) continue;
    const rec: Record<string, string> = {};
    headers.forEach((h, i) => { rec[h] = cell(r[i]); });
    rows.push(rec);
  }
  if (rows.length === 0) throw new Error('The file has a header row but no data rows.');
  return { fileName: file.name, headers, rows };
}

export interface ColumnMap {
  email: string;
  name: string;
  cc: string;
  category: string;
}

export function detectColumns(headers: string[]): ColumnMap {
  const n = headers.map((h) => ({ h, k: normKey(h) }));
  const find = (exact: string[], contains?: (k: string) => boolean) =>
    n.find((x) => exact.includes(x.k))?.h ?? (contains ? n.find((x) => contains(x.k))?.h : undefined) ?? '';
  return {
    email: find(['email', 'emailid', 'emailaddress', 'mail', 'officialemail', 'officialemailid', 'to'],
      (k) => k.includes('email') && !k.includes('cc')),
    name: find(['name', 'fullname', 'employeename', 'recipientname', 'firstname', 'empname'],
      (k) => k.endsWith('name') && !k.includes('manager') && !k.includes('company')),
    cc: find(['cc', 'ccemail', 'ccemails', 'emailcc'], (k) => k.startsWith('cc') || k.endsWith('cc')),
    category: '',
  };
}

const EMAIL_RX = /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"()]{2,}$/;

export function isValidEmail(s: string): boolean {
  return EMAIL_RX.test(s.trim());
}

export function splitEmails(raw: string): string[] {
  return (raw || '').split(/[,;\s]+/).map((e) => e.trim()).filter((e) => isValidEmail(e));
}
