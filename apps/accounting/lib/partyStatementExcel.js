'use strict';

/* Excel (.xlsx) of one account statement. Server-side on purpose, like the ledger export (lib/reportExcel.js): the
   route re-reads the same database function as the screen with the same party and dates, so the workbook cannot
   differ from the statement on screen. Same exceljs conventions as reportExcel.js and lib/sheets.js: typed numeric
   cells that Excel can re-sum, a frozen header row, right-to-left sheet for Arabic. Headers are written in the
   chosen language as real Unicode text. */

const ExcelJS = require('exceljs');
const { SIDES, kindLabel, sourceLabel, periodLabel, LIMITATION } = require('./partyStatement');

const BRAND = 'FF0F877E';
const NUMBER = '#,##0.00;[Red]-#,##0.00';

async function buildStatementWorkbook({ statement, side, lang, company }) {
  const ar = lang === 'ar';
  const t = pair => pair[ar ? 1 : 0];
  const cfg = SIDES[side];
  const workbook = new ExcelJS.Workbook();
  workbook.creator = (company && company.name_en) || 'AL FAROOQUE ERP';
  const sheet = workbook.addWorksheet(ar ? 'كشف حساب' : 'Statement', { views: [{ rightToLeft: ar }] });

  const meta = (label, value) => {
    const row = sheet.addRow([label, value]);
    row.getCell(1).font = { bold: true, size: 9, color: { argb: 'FF55534C' } };
    row.getCell(2).font = { size: 9 };
    return row;
  };
  sheet.addRow([(ar ? company && company.name_ar : company && company.name_en) || 'AL FAROOQUE']).getCell(1).font = { bold: true, size: 14 };
  sheet.addRow([t(cfg.title)]).getCell(1).font = { bold: true, size: 12, color: { argb: BRAND } };
  meta(t(cfg.party), statement.party);
  meta(ar ? 'الفترة' : 'Period', periodLabel(statement.from, statement.to, lang));
  meta(ar ? 'تاريخ الإصدار' : 'Generated', new Date().toISOString().slice(0, 10));
  meta(ar ? 'العملة' : 'Currency', 'SAR');
  meta(ar ? 'الأساس' : 'Basis', t(LIMITATION));
  sheet.addRow([]);

  const headers = ar
    ? ['م', 'التاريخ', 'النوع', 'المصدر', 'المستند', 'المرجع', 'البيان', 'مدين', 'دائن', t(cfg.balance)]
    : ['#', 'Date', 'Type', 'Source', 'Document', 'Reference', 'Description', 'Debit', 'Credit', t(cfg.balance)];
  const headerRow = sheet.addRow(headers);
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
    cell.alignment = { vertical: 'middle' };
  });
  sheet.views = [{ state: 'frozen', ySplit: headerRow.number, rightToLeft: ar }];

  const moneyCells = row => [8, 9, 10].forEach(i => {
    const cell = row.getCell(i);
    if (cell.value !== null && cell.value !== undefined) { cell.numFmt = NUMBER; cell.alignment = { horizontal: 'right' }; }
  });
  const opening = sheet.addRow([null, statement.from || null, ar ? 'رصيد افتتاحي' : 'Opening balance', null, null, null,
    statement.from ? (ar ? `كل ما قبل ${statement.from}` : `Everything before ${statement.from}`) : (ar ? 'لا يوجد تاريخ بداية' : 'No start date'),
    null, null, Number(statement.opening_balance)]);
  opening.font = { italic: true }; moneyCells(opening);
  const lines = statement.lines || [];
  for (const line of lines) {
    const row = sheet.addRow([line.n, line.date || null, t(kindLabel(side, line)), t(sourceLabel(line.source)), line.doc_number || null,
      line.reference || null, [line.description, line.method].filter(Boolean).join(' · ') || null,
      Number(line.debit) || null, Number(line.credit) || null, Number(line.balance)]);
    moneyCells(row);
  }
  const totals = sheet.addRow([null, null, ar ? 'الإجمالي' : 'Totals', null, null, null, null, Number(statement.total_debit), Number(statement.total_credit), null]);
  totals.font = { bold: true }; moneyCells(totals);
  const closing = sheet.addRow([null, statement.to || null, ar ? 'الرصيد الختامي' : 'Closing balance', null, null, null, null, null, null, Number(statement.closing_balance)]);
  closing.font = { bold: true }; moneyCells(closing);

  [6, 12, 34, 12, 18, 18, 44, 15, 15, 18].forEach((width, i) => { sheet.getColumn(i + 1).width = width; });
  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return { buffer, layout: { header_row: headerRow.number, opening_row: opening.number, line_rows: lines.length, totals_row: totals.number, closing_row: closing.number } };
}

module.exports = { buildStatementWorkbook };
