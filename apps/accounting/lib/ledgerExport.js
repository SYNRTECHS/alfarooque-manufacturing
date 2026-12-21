'use client';

/* The ONE export entry point of the ledger-core pages (chart of accounts, account statement, journal entry, cost
   centres): Excel through the app's generic workbook route (/api/export/xlsx) and PDF / print through the shared A4
   report engine (lib/reportPdf.js). Every page passes the rows it shows after its own filters, so the file matches the
   screen. Keep calls going through this helper so a change to the export layer is made in one place. */

import { exportReportPdf } from '@/lib/reportPdf';
import { plainText } from '@/lib/plainText';

/* format: 'excel' | 'pdf' | 'print'.
   columns: [{ key, en, ar, money? }]; rows: plain objects read by key (money as numbers or decimal text).
   totals: [[label, text]] printed under a PDF table; summary: [[label, text]] printed above it. */
export async function exportLedger({ format, title, columns, rows, lang = 'en', fileName = 'ledger', period, totals = [], summary = [], orientation, totalsRows = [] }) {
  const ar = lang === 'ar';
  const header = c => (ar ? c.ar || c.en : c.en);
  if (format === 'excel') {
    const response = await fetch('/api/export/xlsx', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sheetName: String(title).slice(0, 31), filename: `${fileName}.xlsx`, rtl: ar,
        columns: columns.map(c => ({ key: c.key, header: header(c), money: !!c.money })),
        rows: rows.map(r => Object.fromEntries(columns.map(c => [c.key, c.money ? (r[c.key] === '' || r[c.key] == null ? null : Number(r[c.key])) : plainText(r[c.key] ?? '')]))),
        totalsRows: totalsRows.map(t => ({ label: t.label, values: Object.fromEntries(Object.entries(t.values).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, typeof v === 'number' || /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(v) : String(v)])) })),
      }),
    });
    const isJson = (response.headers.get('content-type') || '').includes('application/json');
    if (!response.ok) throw new Error((isJson && (await response.json().catch(() => ({}))).error) || 'Could not generate the Excel file.');
    const url = URL.createObjectURL(await response.blob());
    const a = document.createElement('a'); a.href = url; a.download = `${fileName}.xlsx`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  const fmt = v => {
    if (v === '' || v == null) return '';
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    const text = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });   // printed to the halala; Excel keeps the stored figure
    return n < 0 ? `(${text})` : text;
  };
  await exportReportPdf({
    title, lang, period, totals, summary, fileName: `${fileName}.pdf`, action: format === 'print' ? 'print' : 'save',
    orientation: orientation || (columns.length > 7 ? 'landscape' : 'portrait'),
    columns: columns.map(c => ({ key: c.key, header: header(c) })),
    rows: rows.map(r => Object.fromEntries(columns.map(c => [c.key, c.money ? fmt(r[c.key]) : plainText(r[c.key] ?? '')]))),
  });
}
