'use strict';

/* Shared Excel export helper — ported from apps/quotation/lib/sheets.js
   (the established project convention for .xlsx export: exceljs, branded
   header row, RTL-aware sheet orientation). Export-only here (Accounting
   has no import/template workflow), so parseUpload/csvResponse/col/toNum
   are intentionally omitted. */

const ExcelJS = require('exceljs');

/* totalsRows: [{ label, values: { columnKey: number | text } }] are written under the data as bold rows. The caller
   computes them from the complete filtered dataset (never from one page), so the sheet foots to the same figures as the
   screen and the PDF. The label goes in the first column that has no value of its own. */
async function buildXlsx({ sheetName, columns, rows, rtl, totalsRows }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName || 'Sheet1', { views: [{ state: 'frozen', ySplit: 1, rightToLeft: !!rtl }] });
  /* A column is as wide as its longest line (capped), so descriptions and multi-line account lists are readable without
     resizing; long text wraps. Numbers keep their stored precision and are only displayed to two decimals. */
  const longest = c => (rows || []).reduce((m, r) => {
    const v = r[c.key];
    return typeof v === 'number' ? Math.max(m, 14) : Math.max(m, ...String(v ?? '').split('\n').map(s => s.length));
  }, 0);
  ws.columns = columns.map(c => ({ header: c.header, key: c.key, width: c.width || Math.min(60, Math.max(14, c.header.length + 4, longest(c) + 2)) }));
  ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF46512F' } };
  (rows || []).forEach(r => {
    const row = ws.addRow(r);
    row.eachCell((cell, n) => {
      const isNum = typeof cell.value === 'number';
      cell.alignment = { vertical: 'top', wrapText: true, horizontal: isNum ? (rtl ? 'left' : 'right') : undefined };
      if (isNum && columns[n - 1]?.money) cell.numFmt = '#,##0.00';
    });
  });
  (totalsRows || []).forEach((t, i) => {
    const values = t.values || {};
    const labelKey = (columns.find(c => values[c.key] == null) || columns[0]).key;
    const row = ws.addRow({ ...values, [labelKey]: String(t.label ?? '') });
    if (i === 0) row.eachCell({ includeEmpty: true }, cell => { cell.border = { top: { style: 'thin' } }; });
    row.eachCell({ includeEmpty: true }, (cell, n) => {
      const isNum = typeof cell.value === 'number';
      cell.font = { bold: true };
      cell.alignment = { vertical: 'top', horizontal: isNum ? (rtl ? 'left' : 'right') : undefined };
      if (isNum && columns[n - 1]?.money) cell.numFmt = '#,##0.00';
    });
  });
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

function xlsxResponse(buffer, filename) {
  return new Response(buffer, {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
}

module.exports = { buildXlsx, xlsxResponse };
