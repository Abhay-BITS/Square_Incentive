import XLSX from 'xlsx-js-style';
import { saveAs } from 'file-saver';
import type { Rm as RmT0T1, Calc as CalcT0T1, DealResult as DRT0T1 } from './t0t1/engine-t0t1.js';
import type { Rm as RmT2T3, Calc as CalcT2T3, DealResult as DRT2T3, BlockCalc } from './t2t3/engine-t2t3.js';

type Row = Record<string, unknown>;

function num(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/,/g, '').trim());
  return isNaN(n) ? 0 : n;
}

function str(v: unknown): string {
  if (v === null || v === undefined) return '';
  return String(v).trim();
}

function round(n: number): number {
  return Math.round(n);
}

// Safe display helper: returns a '-' when the value is not a finite number so the
// sheet never shows "NaN" or "Infinity" leaking in from a half-computed calc.
// Used in place of `round(...)` for every engine-side numeric cell.
function dispNum(n: unknown): number | string {
  if (typeof n !== 'number' || !isFinite(n)) return '-';
  return Math.round(n);
}

// Three-state match label:
//   |diff| <= 5     -> "Yes"          (exact, within rounding tolerance)
//   5 < |diff| <= 300 -> "Close Match" (off by a rupee-rounding or small split)
//   |diff| > 300    -> "No"           (true mismatch worth investigating)
const MATCH_EXACT = 5;
const MATCH_CLOSE = 300;
function matchLabel(diff: number): string {
  if (!isFinite(diff)) return '-';
  const abs = Math.abs(diff);
  if (abs <= MATCH_EXACT) return 'Yes';
  if (abs <= MATCH_CLOSE) return 'Close Match';
  return 'No';
}

const EMAIL_PATTERNS = /email|e-mail|e_mail/i;

function indexByEmpCode(rows: Row[]): Map<string, Row[]> {
  const map = new Map<string, Row[]>();
  for (const r of rows) {
    const code = str(r['Employee Code']);
    if (!code) continue;
    if (!map.has(code)) map.set(code, []);
    map.get(code)!.push(r);
  }
  return map;
}

function rawDealKey(r: Row): string {
  return str(r['Employee Code']) + '|' + str(r['TCFNumber']);
}

function getHeaders(rows: Row[]): string[] {
  if (rows.length === 0) return [];
  return Object.keys(rows[0]).filter(
    (h) => !h.startsWith('__EMPTY') && !EMAIL_PATTERNS.test(h),
  );
}

// ── Style constants ──
const HEADER_STYLE = {
  font: { bold: true, color: { rgb: 'FFFFFF' }, name: 'Arial', sz: 10 },
  fill: { fgColor: { rgb: '1E3A5F' } },
  alignment: { horizontal: 'center' as const, wrapText: true },
  border: {
    top: { style: 'thin' as const, color: { rgb: '000000' } },
    bottom: { style: 'thin' as const, color: { rgb: '000000' } },
    left: { style: 'thin' as const, color: { rgb: '000000' } },
    right: { style: 'thin' as const, color: { rgb: '000000' } },
  },
};

const ENGINE_HEADER_STYLE = {
  font: { bold: true, color: { rgb: 'FFFFFF' }, name: 'Arial', sz: 10 },
  fill: { fgColor: { rgb: '2E75B6' } },
  alignment: { horizontal: 'center' as const, wrapText: true },
  border: {
    top: { style: 'thin' as const, color: { rgb: '000000' } },
    bottom: { style: 'thin' as const, color: { rgb: '000000' } },
    left: { style: 'thin' as const, color: { rgb: '000000' } },
    right: { style: 'thin' as const, color: { rgb: '000000' } },
  },
};

const ENGINE_CELL_STYLE = {
  fill: { fgColor: { rgb: 'DCE6F1' } },
  font: { name: 'Arial', sz: 10 },
};

function applyStyles(
  ws: XLSX.WorkSheet,
  totalCols: number,
  engineStartCol: number,
  rowCount: number,
) {
  for (let c = 0; c < totalCols; c++) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    if (!ws[addr]) ws[addr] = { v: '', t: 's' };
    ws[addr].s = c >= engineStartCol ? ENGINE_HEADER_STYLE : HEADER_STYLE;
  }
  for (let r = 1; r <= rowCount; r++) {
    for (let c = engineStartCol; c < totalCols; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (!ws[addr]) ws[addr] = { v: '', t: 's' };
      ws[addr].s = ENGINE_CELL_STYLE;
    }
  }
}

function setColWidths(ws: XLSX.WorkSheet, headers: string[]) {
  ws['!cols'] = headers.map((h) => ({ wch: Math.max(h.length + 2, 13) }));
}

function addAutoFilter(ws: XLSX.WorkSheet, colCount: number, rowCount: number) {
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: rowCount, c: colCount - 1 },
    }),
  };
}

// ═══════════════════════════════════════════════════════════════════
//                        T0/T1 COMPARISON
// ═══════════════════════════════════════════════════════════════════
export function exportComparisonT0T1(
  rms: RmT0T1[],
  rawRmRows: Row[],
  rawDlRows: Row[],
) {
  const wb = XLSX.utils.book_new();

  // ── Sheet 1: RMs ──
  const rmOrigHeaders = getHeaders(rawRmRows);
  const engineCols = [
    'Target (5×Cost)',
    'Counted Revenue',
    'Conf+Coll Revenue',
    'Prov Base',
    'Prov Payable Incentive',
    'Conf Base',
    'Conf Payable Incentive',
    'Engine FY Payable',
    'Engine FY Cash (80%)',
    'Sheet FY Payable',
    'Diff',
    'Match',
  ];
  const engineStartCol = rmOrigHeaders.length;
  const allRmHeaders = [...rmOrigHeaders, ...engineCols];
  const rmDataRows: unknown[][] = [];

  const rmMap = new Map<string, RmT0T1>();
  for (const rm of rms) rmMap.set(rm.empCode, rm);

  for (const rawRow of rawRmRows) {
    const code = str(rawRow['Employee Code']);
    const rm = rmMap.get(code);
    const calc: CalcT0T1 | undefined = rm?.calc;

    const origValues = rmOrigHeaders.map((h) => rawRow[h] ?? '');
    const sheetFyPay = round(num(rawRow['FY-202627 Final Payable']));
    const engCash = calc ? round(calc.fy27CashPayable) : 0;
    const diff = engCash - sheetFyPay;

    const confCollDeals = rm ? rm.deals.filter((d) => d.stage === 'Confirmed' || d.stage === 'Collected') : [];
    const countedDeals = rm ? rm.deals.filter((d) => d.stage === 'Counted') : [];

    const engineValues = [
      calc ? dispNum(calc.eligibilityTarget) : '-',
      dispNum(countedDeals.reduce((s, d) => s + d.revenue, 0)),
      dispNum(confCollDeals.reduce((s, d) => s + d.revenue, 0)),
      calc ? dispNum(calc.provBase) : '-',
      calc ? dispNum(calc.provIncentive) : '-',
      calc ? dispNum(calc.confBase) : '-',
      calc ? dispNum(calc.confIncentive) : '-',
      calc ? dispNum(calc.fy27Payable) : '-',
      dispNum(engCash),
      dispNum(sheetFyPay),
      dispNum(diff),
      matchLabel(diff),
    ];

    rmDataRows.push([...origValues, ...engineValues]);
  }

  const rmWs = XLSX.utils.aoa_to_sheet([allRmHeaders, ...rmDataRows]);
  setColWidths(rmWs, allRmHeaders);
  applyStyles(rmWs, allRmHeaders.length, engineStartCol, rmDataRows.length);
  addAutoFilter(rmWs, allRmHeaders.length, rmDataRows.length);
  XLSX.utils.book_append_sheet(wb, rmWs, 'T0-T1 RMs');

  // ── Sheet 2: Deals ──
  const dlOrigHeaders = getHeaders(rawDlRows);
  const dealEngineCols = [
    'Deal ProvShare',
    'Deal ConfShare',
    'Engine Payable (100%)',
    'Engine Cash (80%)',
    'Sheet Payable',
    'Diff',
    'Match',
  ];
  const dlEngineStartCol = dlOrigHeaders.length;
  const allDlHeaders = [...dlOrigHeaders, ...dealEngineCols];
  const dlDataRows: unknown[][] = [];

  const dealResultMap = new Map<string, DRT0T1>();
  for (const rm of rms) {
    if (!rm.calc?.dealResults) continue;
    for (const dr of rm.calc.dealResults) {
      dealResultMap.set(rm.empCode + '|' + dr.deal.tcfId, dr);
    }
  }

  for (const rawDeal of rawDlRows) {
    const key = rawDealKey(rawDeal);
    const dr = dealResultMap.get(key);

    const origValues = dlOrigHeaders.map((h) => rawDeal[h] ?? '');
    const sheetPay = round(num(rawDeal['Payable']));
    const engCash = dr ? round(dr.cashPayable) : 0;
    const diff = engCash - sheetPay;

    const engineValues = [
      dr ? dispNum(dr.provShare) : '-',
      dr ? dispNum(dr.confShare) : '-',
      dr ? dispNum(dr.payable) : '-',
      dispNum(engCash),
      dispNum(sheetPay),
      dispNum(diff),
      matchLabel(diff),
    ];

    dlDataRows.push([...origValues, ...engineValues]);
  }

  const dlWs = XLSX.utils.aoa_to_sheet([allDlHeaders, ...dlDataRows]);
  setColWidths(dlWs, allDlHeaders);
  applyStyles(dlWs, allDlHeaders.length, dlEngineStartCol, dlDataRows.length);
  addAutoFilter(dlWs, allDlHeaders.length, dlDataRows.length);
  XLSX.utils.book_append_sheet(wb, dlWs, 'Deals');

  // ── Sheet 3: Summary ──
  buildSummarySheet(wb, rmDataRows, dlDataRows, allRmHeaders, allDlHeaders, 't0t1');

  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const ts = new Date().toISOString().slice(0, 10);
  saveAs(new Blob([buf], { type: 'application/octet-stream' }), `T0T1_Comparison_${ts}.xlsx`);
}

// ═══════════════════════════════════════════════════════════════════
//                        T2/T3 COMPARISON
// ═══════════════════════════════════════════════════════════════════
export function exportComparisonT2T3(
  rms: RmT2T3[],
  rawRmRows: Row[],
  rawDlRows: Row[],
) {
  const wb = XLSX.utils.book_new();

  // ── Sheet 1: RMs ──
  const rmOrigHeaders = getHeaders(rawRmRows);
  const engineCols = [
    'Target',
    'Target Smx',
    'Counted Revenue',
    'Conf+Coll Revenue',
    'Total Incentive',           // combined Team + Self (collapsed from two columns per request)
    'Prov Base',
    'Prov Payable Incentive',
    'Conf Base',
    'Conf Payable Incentive',
    'Engine FY Payable',
    'Engine FY Cash (80%)',
    'Sheet FY Payable',
    'Diff',
    'Match',
  ];
  const engineStartCol = rmOrigHeaders.length;
  const allRmHeaders = [...rmOrigHeaders, ...engineCols];
  const rmDataRows: unknown[][] = [];

  const rmMap = new Map<string, RmT2T3>();
  for (const rm of rms) rmMap.set(rm.empCode, rm);

  const rawRmByCode = indexByEmpCode(rawRmRows);
  const processedCodes = new Set<string>();

  for (const rawRow of rawRmRows) {
    const code = str(rawRow['Employee Code']);
    if (processedCodes.has(code)) continue;

    const rm = rmMap.get(code);
    const calc: CalcT2T3 | undefined = rm?.calc;
    const allRawForCode = rawRmByCode.get(code) || [rawRow];
    const isPromo = allRawForCode.length > 1 && calc?.blockCalcs && calc.blockCalcs.length > 1;

    if (isPromo && calc?.blockCalcs) {
      for (let bi = 0; bi < allRawForCode.length; bi++) {
        const raw = allRawForCode[bi];
        const origValues = rmOrigHeaders.map((h) => raw[h] ?? '');
        const bc: BlockCalc | undefined = calc.blockCalcs[bi];

        const blockDeals = rm!.blocks?.[bi]?.deals || [];
        const confCollDeals = blockDeals.filter((d) => d.stage === 'Confirmed' || d.stage === 'Collected');
        const countedDeals = blockDeals.filter((d) => d.stage === 'Counted');

        const tier = bc?.tier || '';
        const smxLabel = tier === 'T2' ? '4x' : tier === 'T3' ? '3x' : 'no target';

        const totalIncentive = bc ? (bc.teamPayable || 0) + (bc.selfPayable || 0) : NaN;
        const engineValues = [
          bc ? dispNum(bc.teamTarget) : '-',
          smxLabel,
          dispNum(countedDeals.reduce((s, d) => s + d.revenue, 0)),
          dispNum(confCollDeals.reduce((s, d) => s + d.revenue, 0)),
          dispNum(totalIncentive),               // Team + Self combined
          bc ? dispNum(bc.selfProvBase) : '-',
          bc ? dispNum(bc.selfProvIncentive) : '-',
          bc ? dispNum(bc.selfConfBase) : '-',
          bc ? dispNum(bc.selfConfIncentive) : '-',
          '-',
          '-',
          '-',
          '-',
          `Block ${bi + 1}`,
        ];
        rmDataRows.push([...origValues, ...engineValues]);
      }

      const sheetFyPay = round(num(allRawForCode[0]['FY-202627 Final Payable']));
      const engCash = calc ? round(calc.fyCashPayable) : 0;
      const diff = engCash - sheetFyPay;

      const confCollDeals = rm!.deals.filter((d) => d.stage === 'Confirmed' || d.stage === 'Collected');
      const countedDeals = rm!.deals.filter((d) => d.stage === 'Counted');

      const summaryOrig = rmOrigHeaders.map((h) => {
        if (h === 'Employee Code') return code;
        if (h === 'Full Name') return rm?.name || '';
        return ' -  TOTAL  - ';
      });
      const totalIncentiveSum = calc ? (calc.teamPayable || 0) + (calc.selfPayable || 0) : NaN;
      const summaryEngine = [
        '-',
        '-',
        dispNum(countedDeals.reduce((s, d) => s + d.revenue, 0)),
        dispNum(confCollDeals.reduce((s, d) => s + d.revenue, 0)),
        dispNum(totalIncentiveSum),            // Team + Self combined
        '-',
        calc ? dispNum(calc.selfProvIncentive) : '-',
        '-',
        calc ? dispNum(calc.selfConfIncentive) : '-',
        calc ? dispNum(calc.fyPayable) : '-',
        dispNum(engCash),
        dispNum(sheetFyPay),
        dispNum(diff),
        matchLabel(diff),
      ];
      rmDataRows.push([...summaryOrig, ...summaryEngine]);
    } else {
      const origValues = rmOrigHeaders.map((h) => rawRow[h] ?? '');
      const sheetFyPay = round(num(rawRow['FY-202627 Final Payable']));
      const engCash = calc ? round(calc.fyCashPayable) : 0;
      const diff = engCash - sheetFyPay;

      const confCollDeals = rm ? rm.deals.filter((d) => d.stage === 'Confirmed' || d.stage === 'Collected') : [];
      const countedDeals = rm ? rm.deals.filter((d) => d.stage === 'Counted') : [];

      const tier = rm?.tier || str(rawRow['Tier']);
      const smxLabel = tier === 'T2' ? '4x' : tier === 'T3' ? '3x' : 'no target';

      const totalIncentiveSingle = calc ? (calc.teamPayable || 0) + (calc.selfPayable || 0) : NaN;
      const engineValues = [
        calc ? dispNum(calc.teamTarget) : '-',
        smxLabel,
        dispNum(countedDeals.reduce((s, d) => s + d.revenue, 0)),
        dispNum(confCollDeals.reduce((s, d) => s + d.revenue, 0)),
        dispNum(totalIncentiveSingle),         // Team + Self combined
        calc ? dispNum(calc.selfProvBase) : '-',
        calc ? dispNum(calc.selfProvIncentive) : '-',
        calc ? dispNum(calc.selfConfBase) : '-',
        calc ? dispNum(calc.selfConfIncentive) : '-',
        calc ? dispNum(calc.fyPayable) : '-',
        dispNum(engCash),
        dispNum(sheetFyPay),
        dispNum(diff),
        matchLabel(diff),
      ];
      rmDataRows.push([...origValues, ...engineValues]);
    }
    processedCodes.add(code);
  }

  const rmWs = XLSX.utils.aoa_to_sheet([allRmHeaders, ...rmDataRows]);
  setColWidths(rmWs, allRmHeaders);
  applyStyles(rmWs, allRmHeaders.length, engineStartCol, rmDataRows.length);
  addAutoFilter(rmWs, allRmHeaders.length, rmDataRows.length);
  XLSX.utils.book_append_sheet(wb, rmWs, 'T2-T3 RMs');

  // ── Sheet 2: Deals ──
  const dlOrigHeaders = getHeaders(rawDlRows);
  const dealEngineCols = [
    'Deal ProvShare',
    'Deal ConfShare',
    'Engine Payable (100%)',
    'Engine Cash (80%)',
    'Sheet Payable',
    'Diff',
    'Match',
  ];
  const dlEngineStartCol = dlOrigHeaders.length;
  const allDlHeaders = [...dlOrigHeaders, ...dealEngineCols];
  const dlDataRows: unknown[][] = [];

  const dealResultMap = new Map<string, DRT2T3>();
  for (const rm of rms) {
    if (!rm.calc?.dealResults) continue;
    for (const dr of rm.calc.dealResults) {
      dealResultMap.set(rm.empCode + '|' + dr.deal.tcfId, dr);
    }
  }

  for (const rawDeal of rawDlRows) {
    const key = rawDealKey(rawDeal);
    const dr = dealResultMap.get(key);

    const origValues = dlOrigHeaders.map((h) => rawDeal[h] ?? '');
    const sheetPay = round(num(rawDeal['Payable']));
    const engCash = dr ? round(dr.cashPayable) : 0;
    const diff = engCash - sheetPay;

    const isTeam = dr ? dr.deal.selfTeam === 'Team' : str(rawDeal['Self/Team']).toLowerCase() === 'team';

    const engineValues = [
      isTeam ? '-' : (dr ? dispNum(dr.provShare) : '-'),
      dr ? dispNum(dr.confShare) : '-',
      dr ? dispNum(dr.payable) : '-',
      dispNum(engCash),
      dispNum(sheetPay),
      dispNum(diff),
      matchLabel(diff),
    ];

    dlDataRows.push([...origValues, ...engineValues]);
  }

  const dlWs = XLSX.utils.aoa_to_sheet([allDlHeaders, ...dlDataRows]);
  setColWidths(dlWs, allDlHeaders);
  applyStyles(dlWs, allDlHeaders.length, dlEngineStartCol, dlDataRows.length);
  addAutoFilter(dlWs, allDlHeaders.length, dlDataRows.length);
  XLSX.utils.book_append_sheet(wb, dlWs, 'Deals');

  // ── Sheet 3: Summary ──
  buildSummarySheet(wb, rmDataRows, dlDataRows, allRmHeaders, allDlHeaders, 't2t3');

  const buf = XLSX.write(wb, { bookType: 'xlsx', type: 'array' });
  const ts = new Date().toISOString().slice(0, 10);
  saveAs(new Blob([buf], { type: 'application/octet-stream' }), `T2T3_Comparison_${ts}.xlsx`);
}

// ═══════════════════════════════════════════════════════════════════
//  Summary sheet (shared)
// ═══════════════════════════════════════════════════════════════════
function buildSummarySheet(
  wb: XLSX.WorkBook,
  rmDataRows: unknown[][],
  _dlDataRows: unknown[][],
  allRmHeaders: string[],
  allDlHeaders: string[],
  _tier: 't0t1' | 't2t3',
) {
  const matchIdx = allRmHeaders.indexOf('Match');
  const dlMatchIdx = allDlHeaders.indexOf('Match');

  // Three-state label split: Yes (<=5), Close Match (5-300), No (>300)
  const rmRows = rmDataRows.filter((r) => {
    const m = String(r[matchIdx] || '');
    return m === 'Yes' || m === 'Close Match' || m === 'No';
  });
  const rmTotal = rmRows.length;
  const rmExact = rmRows.filter((r) => r[matchIdx] === 'Yes').length;
  const rmClose = rmRows.filter((r) => r[matchIdx] === 'Close Match').length;
  const rmNo    = rmRows.filter((r) => r[matchIdx] === 'No').length;

  const dlTotal = _dlDataRows.length;
  const dlExact = _dlDataRows.filter((r) => r[dlMatchIdx] === 'Yes').length;
  const dlClose = _dlDataRows.filter((r) => r[dlMatchIdx] === 'Close Match').length;
  const dlNo    = _dlDataRows.filter((r) => r[dlMatchIdx] === 'No').length;

  const engCashIdx = allRmHeaders.indexOf('Engine FY Cash (80%)');
  const sheetPayIdx = allRmHeaders.indexOf('Sheet FY Payable');
  const rmNzBoth = rmRows.filter(
    (r) => num(r[engCashIdx]) !== 0 && num(r[sheetPayIdx]) !== 0,
  );
  const rmNzExact = rmNzBoth.filter((r) => r[matchIdx] === 'Yes').length;
  const rmNzClose = rmNzBoth.filter((r) => r[matchIdx] === 'Close Match').length;

  const pct = (n: number, d: number) => (d ? ((n / d) * 100).toFixed(1) : '0');

  const summaryData: unknown[][] = [
    ['Metric', 'Value'],
    [],
    [' -  RM Level  - ', ''],
    ['Total RMs', rmTotal],
    ['Exact match (±5)', `${rmExact} / ${rmTotal} (${pct(rmExact, rmTotal)}%)`],
    ['Close match (5-300)', `${rmClose} / ${rmTotal} (${pct(rmClose, rmTotal)}%)`],
    ['Mismatch (>300)', `${rmNo} / ${rmTotal} (${pct(rmNo, rmTotal)}%)`],
    ['Non-Zero Both Sides', rmNzBoth.length],
    ['Non-Zero Exact', `${rmNzExact} / ${rmNzBoth.length} (${pct(rmNzExact, rmNzBoth.length)}%)`],
    ['Non-Zero Close', `${rmNzClose} / ${rmNzBoth.length} (${pct(rmNzClose, rmNzBoth.length)}%)`],
    [],
    [' -  Deal Level  - ', ''],
    ['Total Deals', dlTotal],
    ['Exact match (±5)', `${dlExact} / ${dlTotal} (${pct(dlExact, dlTotal)}%)`],
    ['Close match (5-300)', `${dlClose} / ${dlTotal} (${pct(dlClose, dlTotal)}%)`],
    ['Mismatch (>300)', `${dlNo} / ${dlTotal} (${pct(dlNo, dlTotal)}%)`],
  ];

  const sumWs = XLSX.utils.aoa_to_sheet(summaryData);
  sumWs['!cols'] = [{ wch: 35 }, { wch: 50 }];
  // Style header row
  for (let c = 0; c < 2; c++) {
    const addr = XLSX.utils.encode_cell({ r: 0, c });
    if (sumWs[addr]) sumWs[addr].s = HEADER_STYLE;
  }
  XLSX.utils.book_append_sheet(wb, sumWs, 'Summary');
}
