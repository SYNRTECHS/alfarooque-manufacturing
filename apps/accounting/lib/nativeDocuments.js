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
  STOCK_RESERVED: [409, 'Part of this stock is reserved in Inventory (for a project or order). Release or fulfil the reservation in Inventory first, or use fewer units.'],
  STALE_VERSION: [409, 'Someone else changed this document. Reload it and try again.'],
  NOTHING_TO_POST: [422, 'A document needs at least one line and a total above zero before it can be posted.'],
  ISSUING_DISABLED: [403, 'Posting native sales invoices is switched off: ZATCA Phase 2 clearance/reporting is not implemented here. Keep issuing tax invoices in SmartLife.'],
  POSTING_DISABLED: [403, 'Posting native purchase bills is switched off. Bills can be saved as drafts only until posting is approved.'],
  POSTING_ACCOUNT_MISSING: [409, 'Posting accounts are not configured'],
  // Credit and debit notes (supabase/acc-schema-v12-adjustment-notes.sql)
  INVALID_NOTE_TARGET: [400, 'Unknown document for this note.'],
  INVALID_NOTE_TYPE: [400, 'Choose a credit note or a debit note.'],
  NOT_ADJUSTABLE: [409, 'Credit and debit notes are for posted documents that are not reversed. A draft is changed through Edit.'],
  INVALID_NOTE_DATE: [400, 'The note date cannot be before the document date.'],
  LINE_REQUIRED: [400, 'Each returned line must name the original line.'],
  UNKNOWN_LINE: [400, 'A returned line does not belong to this document.'],
  DUPLICATE_LINE: [400, 'Each original line can appear only once in a note.'],
  QTY_EXCEEDS_REMAINING: [409, 'The quantity is more than what remains on that line after earlier credit notes.'],
  CREDIT_EXCEEDS_DOCUMENT: [409, 'A credit note cannot be larger than what remains of the document after earlier notes.'],
  // Credits, refunds and applying a credit (supabase/acc-schema-v14-credits-refunds.sql)
  IDEMPOTENCY_KEY_REQUIRED: [400, 'An Idempotency-Key header is required for this action.'],
  IDEMPOTENCY_KEY_REUSED: [409, 'This request key was already used for a different action.'],
  NOT_REFUNDABLE: [409, 'Only a posted document can hold a credit.'],
  NO_CREDIT: [409, 'This document has no credit: nothing was paid beyond the amount owed.'],
  EXCEEDS_CREDIT: [409, 'The amount is larger than the credit available on this document.'],
  DIFFERENT_PARTY: [409, 'A credit can only be applied to another document of the same customer or supplier.'],
  CREDIT_ALREADY_USED: [409, 'Credit from this payment has been refunded or applied elsewhere. Reverse that refund or application first.'],
  // Fiscal periods (supabase/acc-schema-v18-accounting-setup.sql)
  PERIOD_CLOSED: [409, 'This date falls in a closed accounting period. Choose a date in an open period, or have an administrator reopen the period.'],
  HAS_ADJUSTMENT_NOTES: [409, 'This document has credit or debit notes, so it cannot be reversed as a whole. Issue a credit note for the remaining lines.'],
  IDEMPOTENCY_KEY_REUSED: [409, 'This request key was already used for another document.'],
  // Settling imported SmartLife documents after the cutover (supabase/acc-schema-v19-source-settlements.sql)
  NO_CUTOVER_DATE: [409, 'No cutover date is set. Money against SmartLife documents can be recorded here only after the cutover date is set in Accounting setup.'],
  SETTLEMENT_BEFORE_CUTOVER: [409, 'The date is before the cutover date. Until the cutover, payments belong in SmartLife.'],
  SOURCE_NOT_BEFORE_CUTOVER: [409, 'This SmartLife document is dated on or after the cutover date, so it is not part of the balances brought over. It cannot be settled here.'],
  SOURCE_ALREADY_SETTLED: [409, 'Nothing is open: SmartLife shows this document as settled.'],
  NOTHING_OPEN: [409, 'Nothing is open: this document has been settled here in full.'],
  EXCEEDS_OPEN: [409, 'The amount is larger than what is still open on this document.'],
  OVER_SETTLED: [409, 'The balance in SmartLife changed and is now less than what was recorded here. Review the document and reverse a settlement recorded here before recording another.'],
  NOT_SOURCE_SETTLEMENT: [404, 'That settlement does not belong to this document.'],
  // Receipt and payment vouchers (supabase/acc-schema-v25-vouchers-journals.sql)
  USE_VOUCHER_REVERSAL: [409, 'This payment belongs to a voucher. Reverse it from the voucher, not from this document.'],
  // Purchase invoice from an Inventory purchase order (supabase/acc-schema-v26-bill-from-purchase-order.sql)
  PO_NOT_FOUND: [404, 'Purchase order not found.'],
  PO_CANCELLED: [409, 'This purchase order is cancelled.'],
  PO_NOT_ORDERED: [409, 'This purchase order has not been placed yet. Mark it as ordered in Inventory first.'],
  PO_ALREADY_INVOICED: [409, 'A purchase invoice already exists for this purchase order. Open it from the purchase invoices list, or reverse it first.'],
  PO_STOCK_VIA_RECEIPT: [400, 'A purchase invoice made from a purchase order does not receive stock. Receive the goods with an Inventory goods receipt against the order.'],
  PO_LINK_FIXED: [409, 'The purchase order of this invoice cannot be changed.'],
  PO_ITEM_NOT_ON_ORDER: [400, 'An item on this invoice is not on the purchase order. Remove it, or invoice it separately.'],
  PO_NEW_BILL_ONLY: [400, 'Only a new purchase invoice can be made from a purchase order.'],
};

class DocumentError extends Error {
  constructor(status, code, message) { super(message); this.name = 'DocumentError'; this.status = status; this.code = code; }
}

function mapDatabaseError(error) {
  const text = String(error && error.message || '');
  /* Only an exception raised by our functions (SQLSTATE P0001) carries an ACC: code. Other errors can quote client input
     (an invalid date "ACC:..."), which must never be read as an application code. */
  const sqlstate = error && error.code;
  const match = !sqlstate || sqlstate === 'P0001' ? /ACC:([A-Z_]+)(?::([a-z_]+))?/.exec(text) : null;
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
/* A payment row written by a receipt or payment voucher (v25, acc_payments.voucher_id) is reversed through its voucher
   only (acc_reverse_voucher). acc_reverse_payment derives the side from one document, so for a voucher over several
   documents or over none it would post a wrong reversal. The database refuses it too (trigger, USE_VOUCHER_REVERSAL), but
   for a customer receipt over a native invoice the old function raises CREDIT_ALREADY_USED first, which would send the
   user looking for a refund that does not exist. So the server looks first and answers 409 with the voucher to open.
   `select('*')`: before v25 is applied the column does not exist and the row simply has no voucher_id. */
const VOUCHER_PAGES = { receipt: '/receipts', payment: '/payments', expense: '/expenses', transfer: '/banking/transfers', journal: '/journal-entries' };
const VOUCHER_LABELS = { receipt: 'receipt voucher', payment: 'payment voucher', expense: 'expense', transfer: 'transfer', journal: 'journal entry' };
async function assertNotVoucherPayment(sb, paymentId) {
  const { data, error } = await sb.from('acc_payments').select('*').eq('id', paymentId).limit(1);
  if (error) {
    const mapped = mapDatabaseError(error);
    if (mapped) throw mapped;
    console.error('[native-documents] payment lookup failed:', error.message);
    throw new DocumentError(500, 'SERVER_ERROR', 'Could not complete the request.');
  }
  const row = data && data[0];
  if (!row || !row.voucher_id) return;
  let voucher = { id: row.voucher_id, kind: null, number: null };
  const found = await sb.from('acc_vouchers').select('id,kind,voucher_number').eq('id', row.voucher_id).limit(1);
  if (!found.error && found.data && found.data[0]) voucher = { id: found.data[0].id, kind: found.data[0].kind, number: found.data[0].voucher_number || null };
  const label = VOUCHER_LABELS[voucher.kind] || 'voucher';
  const refusal = new DocumentError(409, 'USE_VOUCHER_REVERSAL',
    `This payment belongs to ${label}${voucher.number ? ` ${voucher.number}` : ''}. Reverse it from the voucher, not from this document.`);
  refusal.voucher = { ...voucher, href: VOUCHER_PAGES[voucher.kind] ? `${VOUCHER_PAGES[voucher.kind]}/${voucher.id}` : null };
  throw refusal;
}
/* The voucher each of these payment rows belongs to, keyed by payment id: { id, kind, number, href }. Rows of no
   voucher are absent. A label for the screens: a lookup that fails gives no links (the server still refuses the old
   reversal path for a voucher's payment, above). */
async function voucherLinks(sb, rows) {
  const ids = [...new Set((rows || []).map(r => r && r.voucher_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const { data, error } = await sb.from('acc_vouchers').select('id,kind,voucher_number').in('id', ids);
  if (error) { console.error('[native-documents] voucher lookup failed:', error.message); return new Map(); }
  const byVoucher = new Map((data || []).map(v => [v.id, { id: v.id, kind: v.kind, number: v.voucher_number || null,
    href: VOUCHER_PAGES[v.kind] ? `${VOUCHER_PAGES[v.kind]}/${v.id}` : null }]));
  return new Map((rows || []).filter(r => r && byVoucher.has(r.voucher_id)).map(r => [r.id, byVoucher.get(r.voucher_id)]));
}

async function reversePayment(sb, paymentId, reason, actor) {
  await assertNotVoucherPayment(sb, paymentId);
  return call(sb, 'acc_reverse_payment', { p_payment: paymentId, p_reason: String(reason || ''), p_actor: actor });
}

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

/* Credit note (line-level return: [{source_line_id, qty}]) or debit note (charge lines like a draft line) on a posted
   document. The database computes every amount from the original line or the line rule; the client sends quantities
   and charge lines only. A retried click with the same Idempotency-Key returns the same note. */
async function issueAdjustmentNote(sb, kind, id, body, actor, headerKey) {
  const noteType = body.note_type;
  if (noteType !== 'credit' && noteType !== 'debit') throw new DocumentError(400, 'INVALID_NOTE_TYPE', ERRORS.INVALID_NOTE_TYPE[1]);
  if (!String(body.reason || '').trim()) throw new DocumentError(400, 'REASON_REQUIRED', ERRORS.REASON_REQUIRED[1]);
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw new DocumentError(400, 'NO_LINES', ERRORS.NO_LINES[1]);
  let payloadLines;
  if (noteType === 'credit') {
    payloadLines = lines.map(line => {
      const qty = String((line && line.qty) ?? '').trim();
      if (!line || !line.source_line_id) throw new DocumentError(400, 'LINE_REQUIRED', ERRORS.LINE_REQUIRED[1]);
      if (!/^\d+(\.\d{1,3})?$/.test(qty) || Number(qty) <= 0) throw new DocumentError(400, 'INVALID_QTY', ERRORS.INVALID_QTY[1]);
      return { source_line_id: String(line.source_line_id), qty };
    });
  } else {
    preflightLines(lines);
    payloadLines = lines.map(line => ({
      description: line.description, qty: line.qty, unit_price: line.unit_price, discount_pct: line.discount_pct ?? 0,
      tax_rate: line.tax_rate, tax_code_id: line.tax_code_id || undefined,
    }));
  }
  const payload = {
    doc_type: kind, doc_id: id, note_type: noteType, reason: String(body.reason).trim(), note_date: body.note_date || undefined,
    expected_version: version(body.expected_version), restock: body.restock === false ? false : undefined, lines: payloadLines,
    idempotency_key: String(headerKey || body.idempotency_key || '').trim().slice(0, 120) || undefined,
  };
  return call(sb, 'acc_issue_adjustment_note', { p_payload: payload, p_actor: actor });
}

/* Notes on one document with their lines, oldest first. Empty before migration v12 is applied. */
async function adjustmentNotes(sb, kind, id) {
  const { data, error } = await sb.from('acc_adjustment_notes')
    .select('id,note_type,note_number,note_date,reason,subtotal,tax_amount,total_amount,restocked,journal_entry_id,created_at,acc_adjustment_note_lines(id,source_line_id,description,qty,unit_price,discount_pct,tax_rate,line_gross,line_discount,line_net,line_tax,line_total,restock_qty,sort_order)')
    .eq(kind === 'invoice' ? 'invoice_id' : 'bill_id', id).order('created_at');
  if (error) return [];
  return (data || []).map(({ acc_adjustment_note_lines: noteLines, ...note }) => ({
    ...note, lines: (noteLines || []).sort((a, b) => a.sort_order - b.sort_order),
  }));
}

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

const requestKey = (headerKey, body) => String(headerKey || body.idempotency_key || '').trim().slice(0, 120) || undefined;

/* Pays a document's credit out (invoice) or receives it back (bill). The credit is what was paid beyond the amount owed. */
async function recordRefund(sb, kind, id, body, actor, headerKey) {
  const payload = { doc_type: kind, doc_id: id, amount: body.amount, refund_date: body.refund_date, account_key: body.account_key,
    reference: body.reference, reason: body.reason, idempotency_key: requestKey(headerKey, body) };
  return call(sb, 'acc_record_refund', { p_payload: payload, p_actor: actor });
}

/* Moves credit from this document to another posted document of the same party. No cash moves. */
async function applyCredit(sb, kind, id, body, actor, headerKey) {
  const payload = { doc_type: kind, from_id: id, to_id: body.to_id, amount: body.amount, apply_date: body.apply_date, idempotency_key: requestKey(headerKey, body) };
  return call(sb, 'acc_apply_credit', { p_payload: payload, p_actor: actor });
}

/* Every payment row that touches the document, with the signed amount allocated to it: a receipt or payment is
   positive, a refund and credit moved away are negative. The allocations of live rows add up to the paid amount. */
async function payments(sb, kind, id) {
  const column = kind === 'invoice' ? 'invoice_id' : 'bill_id';
  const { data: allocations, error } = await sb.from('acc_payment_allocations').select('payment_id,amount,created_at').eq(column, id).order('created_at');
  if (error) { console.error('[native-documents] payments failed:', error.message); return []; }
  if (!allocations || !allocations.length) return [];
  const ids = [...new Set(allocations.map(a => a.payment_id))];
  const COLUMNS = 'id,payment_number,payment_type,purpose,payment_date,amount,account_key,reference,notes,reversed_at,reversal_reason,journal_entry_id';
  let { data: rows, error: paymentError } = await sb.from('acc_payments').select(`${COLUMNS},voucher_id`).in('id', ids);
  /* A database without v25 has no voucher_id column: read the history without it rather than lose it. */
  if (paymentError && (String(paymentError.code) === '42703' || /voucher_id/.test(String(paymentError.message)))) {
    ({ data: rows, error: paymentError } = await sb.from('acc_payments').select(COLUMNS).in('id', ids));
  }
  if (paymentError) { console.error('[native-documents] payments failed:', paymentError.message); return []; }
  const byId = new Map((rows || []).map(r => [r.id, r]));
  /* A payment written by a receipt or payment voucher (v25) carries its voucher: the screen links to it instead of
     offering Reverse, because it is reversed through the voucher only. */
  const vouchers = await voucherLinks(sb, rows);
  return allocations.filter(a => byId.has(a.payment_id)).map(a => ({ ...byId.get(a.payment_id), allocated: a.amount, voucher: vouchers.get(a.payment_id) || null }));
}

/* Other posted documents of the same party that still have something to pay: where a credit can be applied. */
async function creditTargets(sb, kind, doc) {
  const table = kind === 'invoice' ? 'acc_invoices' : 'acc_bills';
  const party = kind === 'invoice' ? 'customer_name' : 'vendor_name';
  const number = kind === 'invoice' ? 'invoice_number' : 'bill_number';
  const date = kind === 'invoice' ? 'invoice_date' : 'bill_date';
  if (!doc || !doc[party]) return [];
  const { data } = await sb.from(table).select(`id,${number},${date},total_amount,adjusted_total,paid_amount,status`)
    .ilike(party, String(doc[party]).trim().replace(/[%_\\]/g, m => '\\' + m)).in('status', ['Posted', 'Partially Paid']).neq('id', doc.id).order(date).limit(50);
  return (data || []).map(r => ({ id: r.id, number: r[number], date: r[date], status: r.status,
    due: (Math.round((Number(r.total_amount) + Number(r.adjusted_total || 0) - Number(r.paid_amount || 0)) * 100) / 100).toFixed(2) }))
    .filter(r => Number(r.due) > 0);
}

/* Maps a thrown DocumentError (or anything else) to an HTTP JSON response using the app's json() helper. */
function errorResponse(json, error) {
  if (error instanceof DocumentError) return json({ error: error.message, code: error.code, ...(error.voucher ? { voucher: error.voucher } : {}) }, error.status);
  console.error('[native-documents] unexpected:', error && error.message);
  return json({ error: 'Could not complete the request.' }, 500);
}

module.exports = {
  DocumentError, ERRORS, mapDatabaseError, preflightLines, cleanPayload, saveDraft, post, reverse, removeDraft,
  recordPayment, reversePayment, assertNotVoucherPayment, voucherLinks, recordRefund, applyCredit, creditTargets, capabilities, payments, errorResponse, duplicatePayload, duplicate, updateNotes,
  issueAdjustmentNote, adjustmentNotes,
  call,
};
