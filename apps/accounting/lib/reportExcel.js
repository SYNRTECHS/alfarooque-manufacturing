'use strict';

/* Excel (.xlsx) writer for the ledger reports, using exceljs (already a
   dependency — no new package). Server-side on purpose: it re-runs the SAME
   adapter query as the screen with the SAME filters, so the workbook cannot
   drift from what the user is looking at, and it covers the COMPLETE
   selected period rather than the visible page.

   Real .xlsx (not CSV renamed): typed numeric cells so totals can be
   re-summed in Excel, a frozen header row, and column widths from the
   shared report definition. */

const ExcelJS = require('exceljs');
const { formatMoney, periodLabel } = require('./ledgerReportDefs');

const BRAND = 'FF0F877E';

function metaRow(sheet, label, value) {
  const row = sheet.addRow([label, value]);
  row.getCell(1).font = { bold: true, size: 9, color: { argb: 'FF55534C' } };
  row.getCell(2).font = { size: 9 };
  return row;
}

async function buildLedgerWorkbook({ report, rows, totals, filters, companyName, branchLabel, sourceLabel }) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = companyName || 'AL FAROOQUE ERP';
  const sheet = workbook.addWorksheet(report.title.slice(0, 31));

  const titleRow = sheet.addRow([companyName || 'AL FAROOQUE']);
  titleRow.getCell(1).font = { bold: true, size: 14 };
  const reportRow = sheet.addRow([report.title]);
  reportRow.getCell(1).font = { bold: true, size: 12, color: { argb: BRAND } };

  metaRow(sheet, 'Period', periodLabel(filters?.from, filters?.to));
  metaRow(sheet, 'Branch', branchLabel || 'All branches');
  metaRow(sheet, 'Generated', new Date().toISOString().slice(0, 10));
  /* sourceLabel: the native-books listings say where their rows come from; every existing caller omits it. */
  metaRow(sheet, 'Source', sourceLabel || 'Synchronized SmartERP general ledger (accounting/get_entry)');
  sheet.addRow([]);

  const headerRow = sheet.addRow(report.columns.map(col => col.label));
  headerRow.eachCell(cell => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
    cell.alignment = { vertical: 'middle' };
  });
  sheet.views = [{ state: 'frozen', ySplit: headerRow.number }];

  for (const record of rows) {
    const row = sheet.addRow(report.columns.map(col => {
      const value = record[col.key];
      if (value == null || value === '') return null;
      /* Money stays a real number so Excel can sum it; formatting is
         applied as a cell number format, not by writing a string. */
      return col.money ? Number(value) : String(value);
    }));
    report.columns.forEach((col, index) => {
      if (col.money) {
        const cell = row.getCell(index + 1);
        cell.numFmt = '#,##0.00';
        cell.alignment = { horizontal: 'right' };
      }
    });
  }

  report.columns.forEach((col, index) => {
    sheet.getColumn(index + 1).width = col.width || 14;
  });

  sheet.addRow([]);
  const totalsHeading = sheet.addRow(['TOTALS']);
  totalsHeading.getCell(1).font = { bold: true, size: 10, color: { argb: BRAND } };
  for (const total of totals) {
    const row = sheet.addRow([total.label, total.value]);
    row.getCell(1).font = { bold: true, size: 10 };
    row.getCell(2).alignment = { horizontal: 'left' };
  }

  return workbook.xlsx.writeBuffer();
}

/* Workbook for the reports of the books (lib/bookReportTables.js): the same table the screen shows — title, period,
   basis and its date ranges, warnings, the main table, any further section (e.g. the open documents behind an aging)
   and the checks. Money cells are numbers with four decimals available, so a total can be re-summed in Excel. */
async function buildTableWorkbook({ table, companyName, lang }) {
  const rtl = lang === 'ar';
  const workbook = new ExcelJS.Workbook();
  workbook.creator = companyName || 'AL FAROOQUE ERP';
  const sheet = workbook.addWorksheet(String(table.title || 'Report').replace(/[\\/*?:[\]]/g, ' ').slice(0, 31), { views: [{ rightToLeft: rtl }] });
  sheet.addRow([companyName || 'AL FAROOQUE']).getCell(1).font = { bold: true, size: 14 };
  sheet.addRow([table.title]).getCell(1).font = { bold: true, size: 12, color: { argb: BRAND } };
  if (table.period) metaRow(sheet, rtl ? 'الفترة' : 'Period', table.period);
  if (table.basis) metaRow(sheet, rtl ? 'الأساس' : 'Basis', table.basis);
  for (const note of table.notes || []) metaRow(sheet, rtl ? 'ملاحظة' : 'Note', note);
  for (const warning of [table.unavailable, ...(table.warnings || [])].filter(Boolean)) metaRow(sheet, rtl ? 'تنبيه' : 'Attention', warning);
  for (const item of table.missing || []) metaRow(sheet, rtl ? 'ناقص' : 'Missing', item);
  metaRow(sheet, rtl ? 'تاريخ الإنشاء' : 'Generated', new Date().toISOString().slice(0, 10));

  const widths = [];
  const writeTable = (title, columns, rows) => {
    sheet.addRow([]);
    if (title) sheet.addRow([title]).getCell(1).font = { bold: true, size: 11, color: { argb: BRAND } };
    const header = sheet.addRow(columns.map(col => col.label));
    header.eachCell(cell => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: BRAND } };
    });
    /* A row's indent (an account under its heading, a line under its section) goes on the first wide column. */
    const indentAt = Math.max(0, columns.findIndex(col => col.wide));
    for (const record of rows || []) {
      const row = sheet.addRow(columns.map((col, index) => {
        const value = record[col.key];
        if (value == null || value === '') return null;
        if (col.money || (col.numeric && typeof value === 'number')) return Number(value);
        return index === indentAt ? `${'  '.repeat(record._indent || 0)}${value}` : String(value);
      }));
      columns.forEach((col, index) => {
        const cell = row.getCell(index + 1);
        if (col.money) { cell.numFmt = '#,##0.00##'; cell.alignment = { horizontal: 'right' }; }
      });
      if (record._kind === 'heading' || record._kind === 'total' || record._kind === 'check') row.font = { bold: true };
    }
    columns.forEach((col, index) => { widths[index] = Math.max(widths[index] || 0, col.width || 14); });
  };
  if ((table.columns || []).length) writeTable(null, table.columns, table.rows);
  for (const section of table.sections || []) writeTable(section.title, section.columns, section.rows);
  widths.forEach((width, index) => { sheet.getColumn(index + 1).width = width; });

  if ((table.checks || []).length) {
    sheet.addRow([]);
    sheet.addRow([rtl ? 'التحقق' : 'CHECKS']).getCell(1).font = { bold: true, size: 10, color: { argb: BRAND } };
    for (const check of table.checks) {
      /* ok null = a check that does not apply to this view (e.g. an equation on a filtered subset). */
      /* check.state: the report's own wording for the result (the financial reports say "nothing found" / "found"). */
      const state = check.state || (check.ok === null ? (rtl ? 'غير مختبر' : 'not tested') : check.ok ? (rtl ? 'صحيح' : 'holds') : (rtl ? 'فرق' : 'difference'));
      sheet.addRow([check.label, check.value === undefined || check.value === null ? state : `${state}: ${Number(check.value).toFixed(4)}`]);
    }
  }
  return workbook.xlsx.writeBuffer();
}

module.exports = { buildLedgerWorkbook, buildTableWorkbook, formatMoney };
