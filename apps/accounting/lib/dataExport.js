'use strict';

/* Data export: the pure part. A fixed catalogue of datasets an administrator may download for their own archive.
   Only tables of the accounting books and their master data are listed; nothing that holds a secret (certificates,
   ZATCA keys, integration credentials, messages) is, and a column that carries a raw source payload is dropped.
   Money and dates are written exactly as stored. CSV opens in Excel with Arabic text (UTF-8 with a byte-order mark). */

const MAX_ROWS = 250000;
const XLSX_MAX_ROWS = 60000;
const MAX_RANGE_DAYS = 400;

class ExportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new ExportError(status, code, message);

/* key -> { table, en, ar, order (columns ending in a unique one, so paging never skips or repeats a row), dateColumn?, rangeRequired?, drop?: columns left out } */
const DATASETS = {
  chart_of_accounts: { table: 'acc_chart_of_accounts', en: 'Chart of accounts', ar: 'دليل الحسابات', order: ['account_code'] },
  ledger_lines: { table: 'acc_ledger_all_lines', en: 'Ledger lines (imported history and native)', ar: 'بنود الدفتر (السجل المستورد والأصلي)', order: ['entry_date', 'src', 'entry_key', 'line_key'], dateColumn: 'entry_date', rangeRequired: true },
  cost_centers: { table: 'acc_cost_centers', en: 'Cost centres', ar: 'مراكز التكلفة', order: ['id'] },
  invoices: { table: 'acc_invoices', en: 'Sales invoices (native)', ar: 'فواتير المبيعات (الأصلية)', order: ['invoice_date', 'id'], dateColumn: 'invoice_date' },
  invoice_lines: { table: 'acc_invoice_lines', en: 'Sales invoice lines (native)', ar: 'بنود فواتير المبيعات (الأصلية)', order: ['id'] },
  bills: { table: 'acc_bills', en: 'Purchase invoices (native)', ar: 'فواتير المشتريات (الأصلية)', order: ['bill_date', 'id'], dateColumn: 'bill_date' },
  bill_lines: { table: 'acc_bill_lines', en: 'Purchase invoice lines (native)', ar: 'بنود فواتير المشتريات (الأصلية)', order: ['id'] },
  payments: { table: 'acc_payments', en: 'Payments (native)', ar: 'المدفوعات (الأصلية)', order: ['payment_date', 'id'], dateColumn: 'payment_date' },
  vouchers: { table: 'acc_vouchers', en: 'Vouchers (native)', ar: 'السندات (الأصلية)', order: ['voucher_date', 'id'], dateColumn: 'voucher_date' },
  expenses: { table: 'acc_expenses', en: 'Expenses (native)', ar: 'المصروفات (الأصلية)', order: ['id'] },
  assets: { table: 'acc_assets', en: 'Fixed assets', ar: 'الأصول الثابتة', order: ['id'] },
  source_vouchers: { table: 'acc_source_vouchers', en: 'Imported vouchers (SmartLife history)', ar: 'السندات المستوردة (سجل SmartLife)', order: ['id'] },
  source_payments: { table: 'acc_source_payments', en: 'Imported payments (SmartLife history)', ar: 'المدفوعات المستوردة (سجل SmartLife)', order: ['id'] },
  source_documents: { table: 'erp_financial_source_records', en: 'Imported sales and purchase documents (SmartLife history)', ar: 'مستندات المبيعات والمشتريات المستوردة (سجل SmartLife)', order: ['record_date', 'id'], dateColumn: 'record_date', drop: ['raw_payload'] },
  payment_methods: { table: 'acc_payment_methods', en: 'Payment methods', ar: 'طرق الدفع', order: ['sort_order', 'id'] },
  budgets: { table: 'acc_budgets', en: 'Budgets', ar: 'الموازنات', order: ['fiscal_year', 'id'] },
  budget_lines: { table: 'acc_budget_lines', en: 'Budget lines', ar: 'بنود الموازنات', order: ['id'] },
  bank_reconciliations: { table: 'acc_bank_reconciliations', en: 'Bank reconciliations', ar: 'تسويات البنك', order: ['statement_date', 'id'] },
  document_numbering: { table: 'acc_document_sequences', en: 'Document counters', ar: 'عدادات المستندات', order: ['doc_type', 'seq_year'] },
};

const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

function cleanRequest(q) {
  const key = String((q && q.dataset) || '').trim();
  const def = DATASETS[key];
  if (!def) throw bad('UNKNOWN_DATASET', 'Choose a dataset from the list.');
  const format = String((q && q.format) || 'csv').trim();
  if (!['csv', 'xlsx'].includes(format)) throw bad('INVALID_FORMAT', 'Choose CSV or Excel.');
  const from = String((q && q.from) || '').trim(), to = String((q && q.to) || '').trim();
  if ((from && !isDate(from)) || (to && !isDate(to))) throw bad('INVALID_DATE', 'Dates must be YYYY-MM-DD.');
  if (from && to && from > to) throw bad('INVALID_DATE_RANGE', 'The first date must not be after the last.');
  if ((from || to) && !def.dateColumn) throw bad('NO_DATE_FILTER', 'This dataset has no date to filter on. Leave the dates empty.');
  if (def.rangeRequired) {
    if (!from || !to) throw bad('RANGE_REQUIRED', 'Choose the first and last date for this dataset.');
    if ((Date.parse(to) - Date.parse(from)) / 86400000 > MAX_RANGE_DAYS) throw bad('RANGE_TOO_LONG', `Choose at most ${MAX_RANGE_DAYS} days at a time.`);
  }
  return { key, def, format, from: from || null, to: to || null };
}

/* CSV: every value quoted when it holds a comma, quote, CR or LF; objects as JSON; BOM first. */
function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(columns, rows) {
  const lines = [columns.map(csvCell).join(',')];
  for (const r of rows) lines.push(columns.map(c => csvCell(r[c])).join(','));
  return `﻿${lines.join('\r\n')}\r\n`;
}

/* The columns, in the order of the first row, minus the dropped ones. */
function columnsOf(rows, drop = []) {
  const seen = [];
  const set = new Set(drop);
  for (const r of rows) for (const k of Object.keys(r)) if (!set.has(k) && !seen.includes(k)) seen.push(k);
  return seen;
}

module.exports = { MAX_ROWS, XLSX_MAX_ROWS, MAX_RANGE_DAYS, DATASETS, ExportError, cleanRequest, csvCell, toCsv, columnsOf };
