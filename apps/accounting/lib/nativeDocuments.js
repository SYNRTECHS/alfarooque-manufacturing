'use strict';

/* Server-side service for native (Alfarooque-owned) sales invoices and purchase bills.
   Every state change goes through the acc_* database functions (supabase/acc-schema-v05-native-documents.sql): atomic,
   idempotent on retry, version-checked and audited. This module only (1) rejects obviously bad input early with the same
   exact-decimal engine the UI uses, (2) calls the function with the session user as actor, and (3) maps ACC:* codes to
   safe responses. Lifecycle: Draft -> Posted -> Partially Paid / Paid, or Posted -> Reversed. */

const { computeDocument, DocumentMathError } = require('./documentMath');

const KINDS = {
  invoice: { save: 'acc_save_invoice', post: 'acc_post_invoice', reverse: 'acc_reverse_invoice', remove: 'acc_delete_draft_invoice', party: 'customer_name' },
  bill: { save: 'acc_save_bill', post: 'acc_post_bill', reverse: 'acc_reverse_bill', remove: 'acc_delete_draft_bill', party: 'vendor_name' },
};

const REQUIRED_POSTING_KEYS = ['sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'cash', 'bank'];

const ERRORS = {
  CUSTOMER_REQUIRED: [400, 'Customer name is required.'],
  VENDOR_REQUIRED: [400, 'Supplier name is required.'],
  NO_LINES: [400, 'Add at least one line.'],
  LINE_DESCRIPTION_REQUIRED: [400, 'Every line needs a description.'],
  INVALID_QTY: [400, 'Quantity must be greater than zero.'],
  INVALID_PRICE: [400, 'Unit price cannot be negative.'],
  INVALID_DISCOUNT: [400, 'Discount must be between 0 and 100 percent.'],
  INVALID_TAX_RATE: [400, 'Tax rate must be between 0 and 100 percent.'],
  TOO_MANY_DECIMALS: [400, 'Too many decimals: quantity allows 3, price 4, discount and tax rate 4.'],
  UNKNOWN_TAX_CODE: [400, 'Unknown or inactive tax code.'],
  WAREHOUSE_REQUIRED: [400, 'Choose the receiving warehouse for a warehouse purchase.'],
  REASON_REQUIRED: [400, 'A reason is required.'],
  INVALID_AMOUNT: [400, 'Enter a payment amount above zero with at most 2 decimals.'],
  INVALID_PAYMENT_ACCOUNT: [400, 'Choose cash or bank.'],
  INVALID_PAYMENT_TARGET: [400, 'Unknown document for this payment.'],
  NOT_FOUND: [404, 'Document not found.'],
  NOT_DRAFT: [409, 'Only a draft can be edited, posted or deleted. A posted document is corrected by reversing it.'],
  NOT_POSTED: [409, 'A draft changes its note through Edit. Edit note is for posted documents.'],
  NOT_REVERSIBLE: [409, 'Only a posted document without payments can be reversed.'],
  HAS_PAYMENTS: [409, 'This document has payments. Reverse the payments first.'],
  NOT_PAYABLE: [409, 'Payments can only be recorded against a posted, unpaid or partly paid document.'],
  OVERPAYMENT: [409, 'The payment is larger than the amount still due.'],
  INSUFFICIENT_STOCK: [409, 'Not enough stock in the selected warehouse for this document.'],
  STALE_VERSION: [409, 'Someone else changed this document. Reload it and try again.'],
  NOTHING_TO_POST: [422, 'A document needs at least one line and a total above zero before it can be posted.'],
  ISSUING_DISABLED: [403, 'Posting native sales invoices is switched off: ZATCA Phase 2 clearance/reporting is not implemented here. Keep issuing tax invoices in SmartLife.'],
  POSTING_DISABLED: [403, 'Posting native purchase bills is switched off. Bills can be saved as drafts only until posting is approved.'],
  POSTING_ACCOUNT_MISSING: [409, 'Posting accounts are not configured'],
};

class DocumentError extends Error {
  constructor(status, code, message) { super(message); this.name = 'DocumentError'; this.status = status; this.code = code; }
}

function mapDatabaseError(error) {
  const text = String(error && error.message || '');
  const match = /ACC:([A-Z_]+)(?::([a-z_]+))?/.exec(text);
  if (match && ERRORS[match[1]]) {
    const [status, message] = ERRORS[match[1]];
    return new DocumentError(status, match[1], match[2] ? `${message} (missing: ${match[2]}).` : message);
  }
  if (/invalid input syntax|22P02|date\/time field value out of range/i.test(text)) return new DocumentError(400, 'INVALID_INPUT', 'One of the values is not valid (check dates and numbers).');
  if (/foreign key|violates/i.test(text)) return new DocumentError(400, 'INVALID_REFERENCE', 'A referenced record does not exist.');
  return null;
}

/* Early rejection with the exact-decimal rules; a tax-code line is validated with rate 0 here (the database resolves its rate). */
function preflightLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw new DocumentError(400, 'NO_LINES', ERRORS.NO_LINES[1]);
  try {
    computeDocument(lines.map(line => ({
      qty: line && line.qty, unit_price: line && line.unit_price, discount_pct: (line && line.discount_pct) ?? 0,
      tax_rate: line && line.tax_code_id ? 0 : ((line && line.tax_rate) ?? 0),
    })));
  } catch (error) {
    if (error instanceof DocumentMathError) throw new DocumentError(400, 'INVALID_LINE', error.message);
    throw error;
  }
}

async function call(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) {
    const mapped = mapDatabaseError(error);
    if (mapped) throw mapped;
    console.error(`[native-documents] ${fn} failed:`, error.message);
    throw new DocumentError(500, 'SERVER_ERROR', 'Could not complete the request.');
  }
  return data;
}

function cleanPayload(kind, body, extra = {}) {
  const allowed = kind === 'invoice'
    ? ['customer_name', 'customer_email', 'customer_address', 'customer_vat_number', 'customer_street', 'customer_additional_street', 'customer_building_number', 'customer_plot_identification', 'customer_district', 'customer_city', 'customer_postal_code', 'customer_country_code', 'invoice_date', 'due_date', 'currency', 'notes', 'project_id', 'warehouse_id']
    : ['vendor_name', 'vendor_email', 'vendor_address', 'vendor_vat_number', 'bill_date', 'due_date', 'currency', 'notes', 'project_id', 'destination_type', 'destination_warehouse_id', 'asset_category'];
  const payload = {};
  for (const key of allowed) if (body[key] !== undefined) payload[key] = body[key];
  payload.lines = (Array.isArray(body.lines) ? body.lines : []).map(line => ({
    description: line.description, qty: line.qty, unit_price: line.unit_price, discount_pct: line.discount_pct ?? 0,
    tax_rate: line.tax_rate, tax_code_id: line.tax_code_id || undefined,
    inv_product_id: line.inv_product_id || undefined, inv_material_id: line.inv_material_id || undefined,
  }));
  return { ...payload, ...extra };
}

const version = v => (Number.isInteger(Number(v)) && v !== null && v !== '' ? Number(v) : null);

async function saveDraft(sb, kind, body, actor, { id, headerKey } = {}) {
  const cfg = KINDS[kind];
  if (!String(body[cfg.party] || '').trim()) throw new DocumentError(400, 'PARTY_REQUIRED', ERRORS[kind === 'invoice' ? 'CUSTOMER_REQUIRED' : 'VENDOR_REQUIRED'][1]);
  preflightLines(body.lines);
  if (kind === 'invoice') {
    const addressErrors = require('./sellerAddress').normalizeBuyerAddress(body);
    if (Object.keys(addressErrors).length) throw Object.assign(new DocumentError(400, 'INVALID_BUYER_ADDRESS', Object.values(addressErrors)[0]), { fields: addressErrors });
  }
  const key = String(headerKey || body.idempotency_key || '').trim().slice(0, 120) || undefined;
  const payload = cleanPayload(kind, body, id ? { id, expected_version: body.expected_version } : { idempotency_key: key });
  return call(sb, cfg.save, { p_payload: payload, p_actor: actor });
}
const post = (sb, kind, id, expectedVersion, actor) => call(sb, KINDS[kind].post, { p_id: id, p_expected_version: version(expectedVersion), p_actor: actor });
const reverse = (sb, kind, id, reason, expectedVersion, actor) => call(sb, KINDS[kind].reverse, { p_id: id, p_reason: String(reason || ''), p_expected_version: version(expectedVersion), p_actor: actor });
const removeDraft = (sb, kind, id, actor) => call(sb, KINDS[kind].remove, { p_id: id, p_actor: actor });

async function recordPayment(sb, kind, id, body, actor, headerKey) {
  const payload = {
    doc_type: kind, doc_id: id, amount: body.amount, payment_date: body.payment_date, account_key: body.account_key,
    reference: body.reference, bank_account_id: body.bank_account_id,
    idempotency_key: String(headerKey || body.idempotency_key || '').trim().slice(0, 120) || undefined,
  };
  return call(sb, 'acc_record_payment', { p_payload: payload, p_actor: actor });
}
const reversePayment = (sb, paymentId, reason, actor) => call(sb, 'acc_reverse_payment', { p_payment: paymentId, p_reason: String(reason || ''), p_actor: actor });

/* Pure: the draft payload that duplicating a document creates. Party, notes, currency, project, destination and every
   line are copied; the new draft is dated today and keeps the original's payment terms (days from date to due date).
   Numbers, status, payments, journals and stock movements are not copied: the copy is an ordinary draft. */
function duplicatePayload(kind, doc, lines, today) {
  const dateKey = kind === 'invoice' ? 'invoice_date' : 'bill_date';
  const days = doc.due_date && doc[dateKey] ? Math.round((Date.parse(doc.due_date) - Date.parse(doc[dateKey])) / 86400000) : null;
  const due = days !== null && days >= 0 ? new Date(Date.parse(today) + days * 86400000).toISOString().slice(0, 10) : undefined;
  const copy = kind === 'invoice'
    ? ['customer_name', 'customer_email', 'customer_address', 'customer_vat_number', 'customer_street', 'customer_additional_street', 'customer_building_number', 'customer_plot_identification', 'customer_district', 'customer_city', 'customer_postal_code', 'customer_country_code', 'currency', 'notes', 'project_id', 'warehouse_id']
    : ['vendor_name', 'vendor_email', 'vendor_address', 'vendor_vat_number', 'currency', 'notes', 'project_id', 'destination_type', 'destination_warehouse_id', 'asset_category'];
  const payload = { [dateKey]: today, due_date: due };
  for (const key of copy) if (doc[key] !== null && doc[key] !== undefined) payload[key] = doc[key];
  payload.lines = lines.map(line => ({
    description: line.description, qty: line.qty, unit_price: kind === 'invoice' ? line.unit_price : (line.unit_cost ?? line.unit_price),
    discount_pct: line.discount_pct ?? 0, tax_rate: line.tax_rate, tax_code_id: line.tax_code_id || undefined,
    inv_product_id: line.inv_product_id || undefined, inv_material_id: line.inv_material_id || undefined,
  }));
  return payload;
}

/* Duplicate a native document into a new draft. A retried click with the same Idempotency-Key returns the same draft. */
async function duplicate(sb, kind, id, actor, headerKey, today = new Date().toISOString().slice(0, 10)) {
  const table = kind === 'invoice' ? 'acc_invoices' : 'acc_bills';
  const lineTable = kind === 'invoice' ? 'acc_invoice_lines' : 'acc_bill_lines';
  const [{ data: doc, error: docError }, { data: lines, error: lineError }] = await Promise.all([
    sb.from(table).select('*').eq('id', id).maybeSingle(),
    sb.from(lineTable).select('*').eq(kind === 'invoice' ? 'invoice_id' : 'bill_id', id).order('sort_order'),
  ]);
  if (docError || lineError) throw new DocumentError(500, 'SERVER_ERROR', 'Could not complete the request.');
  if (!doc) throw new DocumentError(404, 'NOT_FOUND', ERRORS.NOT_FOUND[1]);
  const key = String(headerKey || '').trim().slice(0, 120);
  if (!key) throw new DocumentError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Duplicate needs an Idempotency-Key header so a double click creates one draft.');
  return saveDraft(sb, kind, duplicatePayload(kind, doc, lines || [], today), actor, { headerKey: `dup:${id}:${key}` });
}

/* Change the note on any native document, including posted, paid or reversed ones. Nothing else changes. */
const updateNotes = (sb, kind, id, notes, expectedVersion, actor) =>
  call(sb, 'acc_update_document_notes', { p_doc_type: kind, p_id: id, p_notes: String(notes ?? ''), p_expected_version: version(expectedVersion), p_actor: actor });

/* What the UI may offer. Reads the same gates the database enforces, so a hidden button never hides a working path. */
async function capabilities(sb) {
  const [{ data: settings }, { data: mapped }] = await Promise.all([
    sb.from('acc_settings').select('native_invoice_issuing_enabled,native_bill_posting_enabled,cutover_date').limit(1).maybeSingle(),
    sb.from('acc_posting_accounts').select('key'),
  ]);
  const have = new Set((mapped || []).map(row => row.key));
  const accountsMapped = REQUIRED_POSTING_KEYS.every(key => have.has(key));
  return {
    invoicePosting: !!settings?.native_invoice_issuing_enabled && accountsMapped,
    billPosting: !!settings?.native_bill_posting_enabled && accountsMapped,
    accountsMapped, cutoverDate: settings?.cutover_date || null,
  };
}

async function payments(sb, kind, id) {
  const { data } = await sb.from('acc_payments')
    .select('id,payment_number,payment_type,payment_date,amount,account_key,reference,reversed_at,reversal_reason,journal_entry_id')
    .eq(kind === 'invoice' ? 'invoice_id' : 'bill_id', id).order('created_at');
  return data || [];
}

/* Maps a thrown DocumentError (or anything else) to an HTTP JSON response using the app's json() helper. */
function errorResponse(json, error) {
  if (error instanceof DocumentError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[native-documents] unexpected:', error && error.message);
  return json({ error: 'Could not complete the request.' }, 500);
}

module.exports = {
  DocumentError, ERRORS, mapDatabaseError, preflightLines, cleanPayload, saveDraft, post, reverse, removeDraft,
  recordPayment, reversePayment, capabilities, payments, errorResponse, duplicatePayload, duplicate, updateNotes,
};
