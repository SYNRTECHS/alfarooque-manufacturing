'use strict';

/* SmartLife payment history: reading an authorised export, validating it, and linking its rows.

   Two exports are understood (supabase/acc-schema-v13-source-payment-history.sql):
   - payments  one row per line of SmartLife's payments report: the part of a voucher allocated to one sale or purchase;
   - vouchers  one row per receipt voucher (money in) or payment voucher (money out), with its cash/bank account and the
               ledger entry it posted.

   Everything here is pure: no database, no network. Source values are never changed; a row that fails validation is
   reported, not repaired. Amounts keep SmartLife's four decimals. Links are derived and each carries the rule that
   produced it, so a reviewer can tell an exact match from an inferred one. */

const crypto = require('crypto');

const PAYMENT_KINDS = ['received', 'sent', 'returned'];
/* Voucher operation types SmartLife sets when a document produced the voucher; its `reference` is then that
   document's own id. Any other value is a voucher keyed by hand, whose reference is free text. */
const VOUCHER_DOCUMENT_TYPES = { sales: 'invoice', return_sales: 'invoice', purchases: 'bill', return_purchases: 'bill' };
const RECORD_TYPE = { invoice: 'sales_invoice', bill: 'purchase_invoice' };
const LINK_TOLERANCE = 0.011;      // SmartLife prints halalas; its four-decimal amounts differ by rounding
const VOUCHER_DATE_WINDOW_DAYS = 2; // the report and the voucher list store the same payment up to a day apart

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const text = v => (v === null || v === undefined ? null : String(v).trim() || null);

function amount4(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, '').trim());
  if (!Number.isFinite(n)) return null;
  const rounded = Math.round(n * 10000) / 10000;
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(4);
}

/* 'YYYY-MM-DD HH:MM[:SS]' as SmartLife prints it (company local time, no zone). Returned without a zone on purpose. */
function sourceTimestamp(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(String(value || '').trim());
  if (!m) return null;
  const [, y, mo, d, h = '00', mi = '00', s = '00'] = m;
  const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s));
  if (date.getUTCFullYear() !== +y || date.getUTCMonth() !== +mo - 1 || date.getUTCDate() !== +d || +h > 23 || +mi > 59 || +s > 59) return null;
  return `${y}-${mo}-${d}T${h}:${mi}:${s}`;
}

/* SmartLife stores notes as escaped HTML (&lt;p&gt;…). The raw value is kept in raw_payload; this is the readable text. */
function readableNote(value) {
  const raw = text(value);
  if (!raw) return null;
  const decoded = raw.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&sol;/g, '/').replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, '&');
  return decoded.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim() || null;
}

const hashOf = fields => sha256(JSON.stringify(Object.keys(fields).sort().map(k => [k, fields[k]])));

/* One line of the payments report. Returns { row } or { error, field }. */
function normalizePayment(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'NOT_A_ROW' };
  const external_id = text(raw.id);
  if (!external_id || !/^\d+$/.test(external_id)) return { error: 'INVALID_ID', field: 'id' };
  const payment_kind = text(raw.type);
  if (!PAYMENT_KINDS.includes(payment_kind)) return { error: 'INVALID_TYPE', field: 'type' };
  const payment_date = sourceTimestamp(raw.date);
  if (!payment_date) return { error: 'INVALID_DATE', field: 'date' };
  const amount = amount4(raw.amount);
  if (amount === null) return { error: 'INVALID_AMOUNT', field: 'amount' };
  const sale = text(raw.sale_ref), purchase = text(raw.purchase_ref);
  if (sale && purchase) return { error: 'TWO_DOCUMENT_REFERENCES', field: 'sale_ref' };
  if (!sale && !purchase) return { error: 'NO_DOCUMENT_REFERENCE', field: 'sale_ref' };
  const doc_type = sale ? 'invoice' : 'bill';
  // Money in: a customer paying, or a supplier refunding. Money out: paying a supplier, or refunding a customer.
  const direction = payment_kind === 'received' ? 'in' : payment_kind === 'sent' ? 'out' : (doc_type === 'invoice' ? 'out' : 'in');
  const fields = {
    external_id, payment_kind, direction, doc_type, document_reference: sale || purchase, payment_date, amount,
    voucher_number: text(raw.bond_number), payment_reference: text(raw.payment_ref),
    party_name: text(doc_type === 'invoice' ? raw.customer : raw.supplier), biller: text(raw.biller),
    payment_method: text(raw.paid_by), note: readableNote(raw.note), operation_type: text(raw.operation_type),
    created_by_name: text(raw.created_by),
  };
  const warnings = [];
  if (payment_kind === 'returned' ? Number(amount) > 0 : Number(amount) < 0) warnings.push('SIGN_DOES_NOT_MATCH_TYPE');
  return { row: { ...fields, row_hash: hashOf(fields), raw }, warnings };
}

/* One voucher. voucherKind: 'receipt' (money in) or 'payment' (money out) — the export does not say per row. */
function normalizeVoucher(raw, voucherKind) {
  if (!raw || typeof raw !== 'object') return { error: 'NOT_A_ROW' };
  if (voucherKind !== 'receipt' && voucherKind !== 'payment') return { error: 'VOUCHER_KIND_REQUIRED' };
  const external_id = text(raw.bond_id);
  if (!external_id || !/^\d+$/.test(external_id)) return { error: 'INVALID_ID', field: 'bond_id' };
  const voucher_date = sourceTimestamp(raw.date);
  if (!voucher_date) return { error: 'INVALID_DATE', field: 'date' };
  const amount = amount4(raw.amount);
  if (amount === null) return { error: 'INVALID_AMOUNT', field: 'amount' };
  // A receipt moves money from the party's account into ours; a payment the other way.
  const party = voucherKind === 'receipt' ? 'from' : 'to', cash = voucherKind === 'receipt' ? 'to' : 'from';
  const fields = {
    external_id, voucher_kind: voucherKind, voucher_number: text(raw.bond_number), reference: text(raw.reference), voucher_date, amount,
    currency: text(raw.currency) || 'SAR',
    party_account_id: text(raw[`${party}_account_id`]), party_account_name: text(raw[`${party}_account`]),
    cash_account_id: text(raw[`${cash}_account_id`]), cash_account_name: text(raw[`${cash}_account`]),
    payment_method_id: text(raw.payment_method_id), payment_method: text(raw.payment_method), operation_type: text(raw.operation_type),
    journal_entry_id: text(raw.journal_id), cost_center: text(raw.cost_center), notes: text(raw.notes), created_by_name: text(raw.created_by),
  };
  return { row: { ...fields, row_hash: hashOf(fields), raw }, warnings: [] };
}

const REQUIRED_COLUMNS = {
  payments: ['id', 'date', 'amount', 'type'],
  vouchers: ['bond_id', 'date', 'amount'],
};

/* Minimal RFC 4180 reader: quoted fields, doubled quotes, CRLF. Returns objects keyed by the header row. */
function parseCsv(textValue) {
  const rows = []; let field = '', row = [], quoted = false;
  const src = String(textValue).replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(v => v !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some(v => v !== '')) rows.push(row);
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] === undefined || r[i] === '' ? null : r[i]])));
}

/* Reads a JSON or CSV export. Returns { kind, voucherKind, rows, declared } or { error }.
   kind/voucherKind are detected from the columns and, for a saved capture, its `source` label; the caller may override. */
function readExport(content, fileName = '') {
  const body = String(content || '').replace(/^﻿/, '').trim();
  if (!body) return { error: 'EMPTY_FILE' };
  let rows, declared = {}, source = '';
  if (body[0] === '{' || body[0] === '[') {
    let parsed;
    try { parsed = JSON.parse(body); } catch (_) { return { error: 'INVALID_JSON' }; }
    rows = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.rows) ? parsed.rows : null;
    if (!rows) return { error: 'NO_ROWS_ARRAY' };
    if (!Array.isArray(parsed)) {
      source = String(parsed.source || '');
      declared = { row_count: Number.isInteger(parsed.row_count) ? parsed.row_count : null, amount_sum: amount4(parsed.amount_sum), captured_at: text(parsed.captured_at) };
    }
  } else {
    rows = parseCsv(body);
  }
  if (!rows.length) return { error: 'NO_ROWS' };
  const columns = new Set(); for (const r of rows.slice(0, 50)) for (const k of Object.keys(r || {})) columns.add(k);
  const kind = columns.has('bond_id') ? 'vouchers' : columns.has('id') && (columns.has('sale_ref') || columns.has('purchase_ref') || columns.has('type')) ? 'payments' : null;
  if (!kind) return { error: 'UNKNOWN_COLUMNS', columns: [...columns].slice(0, 40), expected: REQUIRED_COLUMNS };
  const missing = REQUIRED_COLUMNS[kind].filter(c => !columns.has(c));
  if (missing.length) return { error: 'MISSING_COLUMNS', missing, columns: [...columns].slice(0, 40) };
  let voucherKind = null;
  if (kind === 'vouchers') {
    const label = `${source} ${fileName}`.toLowerCase();
    voucherKind = /catch|قبض|receipt-voucher|money-in/.test(label) ? 'receipt' : /receipts_bonds|صرف|payment-voucher|money-out/.test(label) ? 'payment' : null;
  }
  return { kind, voucherKind, rows, declared };
}

/* Validates every row of an export. Duplicated ids inside one file are rejected after the first occurrence. */
function validateExport(rows, kind, voucherKind) {
  const valid = [], rejected = [], warnings = [];
  const seen = new Set();
  rows.forEach((raw, index) => {
    const result = kind === 'payments' ? normalizePayment(raw) : normalizeVoucher(raw, voucherKind);
    if (result.error) { rejected.push({ row_index: index, error: result.error, field: result.field || null, id: text(raw && (raw.id ?? raw.bond_id)) }); return; }
    if (seen.has(result.row.external_id)) { rejected.push({ row_index: index, error: 'DUPLICATE_IN_FILE', field: 'id', id: result.row.external_id }); return; }
    seen.add(result.row.external_id);
    for (const w of result.warnings) warnings.push({ row_index: index, warning: w, id: result.row.external_id });
    valid.push({ ...result.row, row_index: index });
  });
  const total = valid.reduce((s, r) => s + Math.round(Number(r.amount) * 10000), 0) / 10000;
  return { valid, rejected, warnings, amount_sum: total.toFixed(4) };
}

/* ── Linking ──────────────────────────────────────────────────────────────────────────────────────────────────────
   documents: [{ record_type, external_id, source_reference, total_amount, paid_amount, source_status }]
   payments / vouchers: rows as stored (acc_source_payments / acc_source_vouchers).

   1. voucher → document   a voucher a document produced carries that document's id (exact).
   2. payment → voucher    same direction and voucher number, within two days, with room left on the voucher (a voucher
                           keyed by hand often pays several invoices, so several rows may share it).
   3. payment → document   by the document reference; where a sale and its return share a reference, by the voucher's
                           document, then by return/not-return, then by amount.
   4. payment → voucher    rows still without one: a voucher of the same document and direction with room left.
   5. voucher-only         a document with no payment-report rows at all whose vouchers are the only record of its
                           payments: those vouchers stand in as its allocations.
   Nothing is guessed beyond these rules; what they cannot place stays unlinked and is reported. */
const days = ts => Date.parse(`${String(ts).slice(0, 19)}Z`) / 864e5;
const isReturnDocument = d => Number(d.total_amount) < 0 || /مرتجع|return/i.test(String(d.source_status || ''));

function linkPaymentHistory({ payments, vouchers, documents }) {
  const byId = new Map(), byRef = new Map();
  for (const d of documents) {
    byId.set(`${d.record_type}|${d.external_id}`, d);
    const k = `${d.record_type}|${d.source_reference}`;
    if (!byRef.has(k)) byRef.set(k, []);
    byRef.get(k).push(d);
  }

  const V = vouchers.map(v => {
    const docType = VOUCHER_DOCUMENT_TYPES[v.operation_type] || null;
    const doc = docType ? byId.get(`${RECORD_TYPE[docType]}|${v.reference}`) : null;
    return { v, dir: v.voucher_kind === 'receipt' ? 'in' : 'out', left: Math.abs(Number(v.amount)), rows: 0, docType: doc ? docType : null, doc: doc || null, automatic: !!docType };
  });
  const byNumber = new Map(), byDocument = new Map();
  for (const x of V) {
    const k = `${x.dir}|${x.v.voucher_number}`;
    if (!byNumber.has(k)) byNumber.set(k, []);
    byNumber.get(k).push(x);
    if (x.doc) { const dk = `${x.docType}|${x.doc.external_id}|${x.dir}`; if (!byDocument.has(dk)) byDocument.set(dk, []); byDocument.get(dk).push(x); }
  }

  const P = payments.map(p => ({ p, abs: Math.abs(Number(p.amount)), voucher: null, voucherVia: null, doc: null, docVia: null }));
  const closeness = (x, y) => (Math.abs(Math.abs(Number(x.v.amount)) - y.abs));
  const take = (y, x, via) => { y.voucher = x; y.voucherVia = via; x.left -= y.abs; x.rows += 1; };

  // 2. Largest rows first, so a small row cannot use up the room a large one needs; ties by id for a stable result.
  const ordered = [...P].sort((a, b) => (b.abs - a.abs) || (Number(a.p.external_id) - Number(b.p.external_id)));
  for (const y of ordered) {
    const when = days(y.p.payment_date);
    const candidates = (byNumber.get(`${y.p.direction}|${y.p.voucher_number}`) || [])
      .filter(x => Math.abs(days(x.v.voucher_date) - when) <= VOUCHER_DATE_WINDOW_DAYS && x.left >= y.abs - LINK_TOLERANCE)
      .sort((a, b) => (closeness(a, y) - closeness(b, y)) || (Math.abs(days(a.v.voucher_date) - when) - Math.abs(days(b.v.voucher_date) - when)) || (Number(a.v.external_id) - Number(b.v.external_id)));
    if (candidates[0]) take(y, candidates[0], 'voucher-number');
  }

  // 3.
  for (const y of P) {
    let c = byRef.get(`${RECORD_TYPE[y.p.doc_type]}|${y.p.document_reference}`) || [];
    if (!c.length) continue;
    let via = 'reference';
    if (c.length > 1) {
      const fromVoucher = y.voucher && y.voucher.doc && y.voucher.docType === y.p.doc_type ? c.filter(d => d.external_id === y.voucher.doc.external_id) : [];
      if (fromVoucher.length === 1) { c = fromVoucher; via = 'reference+voucher'; }
      else {
        const wantReturn = y.p.payment_kind === 'returned' || Number(y.p.amount) < 0;
        const sameKind = c.filter(d => isReturnDocument(d) === wantReturn);
        if (sameKind.length) { c = sameKind; via = 'reference+return'; }
        if (c.length > 1) {
          const sameAmount = c.filter(d => Math.abs(Math.abs(Number(d.paid_amount)) - y.abs) < LINK_TOLERANCE);
          if (sameAmount.length === 1) { c = sameAmount; via = 'reference+amount'; }
        }
      }
    }
    if (c.length === 1) { y.doc = c[0]; y.docVia = via; }
  }

  // 4.
  for (const y of ordered) {
    if (y.voucher || !y.doc) continue;
    const candidates = (byDocument.get(`${y.p.doc_type}|${y.doc.external_id}|${y.p.direction}`) || [])
      .filter(x => x.left >= y.abs - LINK_TOLERANCE)
      .sort((a, b) => (closeness(a, y) - closeness(b, y)) || (Number(a.v.external_id) - Number(b.v.external_id)));
    if (candidates[0]) take(y, candidates[0], 'document');
  }

  // 5.
  const documentsWithRows = new Set(P.filter(y => y.doc).map(y => `${y.p.doc_type}|${y.doc.external_id}`));
  for (const x of V) x.allocates = !!(x.doc && x.rows === 0 && !documentsWithRows.has(`${x.docType}|${x.doc.external_id}`));

  return {
    payments: P.map(y => ({ kind: 'payments', external_id: y.p.external_id, document_external_id: y.doc ? y.doc.external_id : null, link_method: y.docVia,
      voucher_external_id: y.voucher ? y.voucher.v.external_id : null, voucher_link_method: y.voucherVia })),
    vouchers: V.map(x => ({ kind: 'vouchers', external_id: x.v.external_id, doc_type: x.docType, document_external_id: x.doc ? x.doc.external_id : null, allocates_document: x.allocates })),
  };
}

/* Document paid totals against their payment history. history rows: { doc_type, document_external_id, amount }.
   Agreement is to the halala (SmartLife's own printed precision). */
function reconcileDocuments(documents, history) {
  const sums = new Map();
  for (const h of history) {
    if (!h.document_external_id) continue;
    const k = `${RECORD_TYPE[h.doc_type]}|${h.document_external_id}`;
    sums.set(k, (sums.get(k) || 0) + Math.round(Number(h.amount) * 10000));
  }
  const out = {};
  for (const [docType, recordType] of Object.entries(RECORD_TYPE)) {
    const docs = documents.filter(d => d.record_type === recordType);
    const exceptions = []; let agree = 0, paid = 0, rows = 0;
    for (const d of docs) {
      const history4 = sums.get(`${recordType}|${d.external_id}`) || 0;
      const paid2 = Math.round(Number(d.paid_amount || 0) * 100), rows2 = Math.round(history4 / 100);
      paid += paid2; rows += rows2;
      if (Math.abs(paid2 - rows2) <= 1) agree++;
      else exceptions.push({ external_id: d.external_id, reference: d.source_reference, date: d.record_date || null, party: d.party_name || null,
        total: Number(d.total_amount), paid: paid2 / 100, history: rows2 / 100, difference: (paid2 - rows2) / 100 });
    }
    out[docType] = { documents: docs.length, agree, differ: exceptions.length, paid_total: paid / 100, history_total: rows / 100,
      difference: (paid - rows) / 100, exceptions: exceptions.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)) };
  }
  return out;
}

const ERRORS = {
  INVALID_IMPORT_KIND: [400, 'Choose payments or vouchers.'],
  INVALID_FILE_HASH: [400, 'The file could not be identified. Choose it again.'],
  EMPTY_IMPORT: [400, 'The file has no rows to import.'],
  IMPORT_NOT_FOUND: [404, 'This import was not found.'],
  IMPORT_NOT_RUNNING: [409, 'This import has already finished.'],
  IMPORT_INCOMPLETE: [409, 'Not every row has been sent yet. Resume the import.'],
  INVALID_IMPORT_ROW: [400, 'A row is missing its identifier.'],
  CHUNK_TOO_LARGE: [400, 'Too many rows in one request.'],
  INVALID_IMPORT_STATUS: [400, 'Unknown import status.'],
  INVALID_LINKS: [400, 'Links could not be stored.'],
};
function mapDbError(error) {
  const code = (/ACC:([A-Z_]+)/.exec(String(error && error.message)) || [])[1];
  const hit = code && ERRORS[code];
  return hit ? { status: hit[0], code, error: hit[1] } : null;
}

module.exports = { PAYMENT_KINDS, VOUCHER_DOCUMENT_TYPES, RECORD_TYPE, amount4, sourceTimestamp, readableNote, normalizePayment, normalizeVoucher,
  parseCsv, readExport, validateExport, linkPaymentHistory, reconcileDocuments, isReturnDocument, mapDbError, sha256, REQUIRED_COLUMNS };
