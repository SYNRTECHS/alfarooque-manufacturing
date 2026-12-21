'use strict';

/* Document numbering: the pure part. Every number is PREFIX-YEAR-00001, issued gap-free by acc_next_document_number
   (supabase/acc-schema-v05-native-documents.sql); formatNumber must agree with it (tested). Three prefixes are
   settings (invoice, bill, journal); the others are fixed in the database functions and are shown, not edited.
   A counter can only be raised, never lowered, so a number cannot be issued twice. */

class NumberingError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new NumberingError(status, code, message);

/* [doc_type, English, Arabic, settings column or null, fixed prefix or null, default prefix] */
const DOC_TYPES = [
  ['invoice', 'Sales invoice', 'فاتورة مبيعات', 'invoice_prefix', null, 'INV-'],
  ['bill', 'Purchase invoice', 'فاتورة مشتريات', 'bill_prefix', null, 'BILL-'],
  ['journal', 'Journal entry', 'قيد يومية', 'journal_prefix', null, 'JE-'],
  ['receipt', 'Receipt voucher', 'سند قبض', null, 'RCPT-', 'RCPT-'],
  ['payment', 'Payment voucher', 'سند صرف', null, 'PAY-', 'PAY-'],
  ['credit_note', 'Sales credit note', 'إشعار دائن مبيعات', null, 'CN-', 'CN-'],
  ['debit_note', 'Sales debit note', 'إشعار مدين مبيعات', null, 'DN-', 'DN-'],
  ['bill_credit_note', 'Purchase credit note', 'إشعار دائن مشتريات', null, 'PCN-', 'PCN-'],
  ['bill_debit_note', 'Purchase debit note', 'إشعار مدين مشتريات', null, 'PDN-', 'PDN-'],
  ['refund', 'Customer refund', 'استرداد عميل', null, 'RFND-', 'RFND-'],
  ['supplier_refund', 'Supplier refund', 'استرداد مورد', null, 'SRFD-', 'SRFD-'],
  ['credit_application', 'Credit application', 'تطبيق رصيد دائن', null, 'CRA-', 'CRA-'],
];
const KNOWN = new Map(DOC_TYPES.map(d => [d[0], { type: d[0], en: d[1], ar: d[2], setting: d[3], fixed: d[4], fallback: d[5] }]));

const PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9/_-]{0,11}$/;

/* The text the database builds: a prefix without a trailing separator gets a dash. */
function formatNumber(prefix, year, n) {
  const p = String(prefix || '');
  return `${/[-/_]$/.test(p) ? p : `${p}-`}${year}-${String(n).padStart(5, '0')}`;
}

function cleanPrefix(value, column) {
  const v = String(value == null ? '' : value).trim();
  if (!v) throw bad('PREFIX_REQUIRED', `The ${column.replace('_prefix', '')} prefix cannot be empty.`);
  if (!PREFIX_RE.test(v)) throw bad('INVALID_PREFIX', 'A prefix starts with a letter or digit and uses letters, digits, dash, slash or underscore only (12 characters at most).');
  return v;
}

/* body: {invoice_prefix?, bill_prefix?, journal_prefix?} -> the columns to change. */
function cleanPrefixes(body) {
  const out = {};
  for (const col of ['invoice_prefix', 'bill_prefix', 'journal_prefix']) if (body && body[col] !== undefined) out[col] = cleanPrefix(body[col], col);
  if (!Object.keys(out).length) throw bad('NOTHING_TO_CHANGE', 'Nothing to change.');
  return out;
}

function cleanAdvance(body) {
  const b = body || {};
  const type = String(b.doc_type || '').trim();
  if (!/^[a-z_]{2,40}$/.test(type)) throw bad('INVALID_DOC_TYPE', 'Choose a document type.');
  const year = Number(b.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw bad('INVALID_YEAR', 'Choose a year between 2000 and 2100.');
  const last = Number(b.last_no);
  if (!Number.isInteger(last) || last < 1 || last > 99999999) throw bad('INVALID_NUMBER', 'Enter the last number used, a whole number from 1 to 99,999,999.');
  const reason = String(b.reason || '').trim();
  if (!reason) throw bad('REASON_REQUIRED', 'Give a reason for raising the counter.');
  if (reason.length > 500) throw bad('REASON_TOO_LONG', 'The reason is too long (500 characters at most).');
  return { doc_type: type, year, last_no: last, reason };
}

/* One row per known document type for `year`, then any other type found in the counters. */
function buildOverview({ settings, sequences, year }) {
  const s = settings || {};
  const counters = new Map((sequences || []).map(q => [`${q.doc_type}|${q.seq_year}`, Number(q.last_no)]));
  const rows = [];
  const seen = new Set();
  const row = (type, meta) => {
    seen.add(type);
    const column = meta.setting;
    const prefix = column ? (String(s[column] || '').trim() || meta.fallback) : (meta.fixed || null);
    const last = counters.get(`${type}|${year}`) || 0;
    rows.push({ doc_type: type, en: meta.en, ar: meta.ar, prefix, editable: !!column, setting: column || null, last_no: last,
      next_number: prefix ? formatNumber(prefix, year, last + 1) : null,
      years: (sequences || []).filter(q => q.doc_type === type).map(q => ({ year: q.seq_year, last_no: Number(q.last_no) })).sort((a, b) => b.year - a.year) });
  };
  for (const meta of KNOWN.values()) row(meta.type, meta);
  for (const q of sequences || []) if (!seen.has(q.doc_type)) row(q.doc_type, { type: q.doc_type, en: q.doc_type, ar: q.doc_type, setting: null, fixed: null, fallback: null });
  return rows;
}

module.exports = { NumberingError, DOC_TYPES, KNOWN, PREFIX_RE, formatNumber, cleanPrefix, cleanPrefixes, cleanAdvance, buildOverview };
