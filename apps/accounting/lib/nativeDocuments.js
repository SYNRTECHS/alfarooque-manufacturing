'use strict';

/* Server-side service for native (Alfarooque-owned) sales invoices and purchase bills.
   All state changes go through the acc_* database functions (supabase/acc-schema-v05-native-documents.sql), which are
   atomic, idempotent and version-checked. This module only (1) rejects obviously bad input early with the same exact-decimal
   engine the UI uses, (2) calls the function with the session user as actor, and (3) maps ACC:* codes to safe responses. */

const { computeDocument, DocumentMathError } = require('./documentMath');

const KINDS = {
  invoice: { save: 'acc_save_invoice', issue: 'acc_issue_invoice', cancel: 'acc_cancel_invoice', remove: 'acc_delete_draft_invoice', party: 'customer_name' },
  bill: { save: 'acc_save_bill', issue: 'acc_issue_bill', cancel: 'acc_cancel_bill', remove: 'acc_delete_draft_bill', party: 'vendor_name' },
};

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
  REASON_REQUIRED: [400, 'A reason is required to cancel an issued document.'],
  NOT_FOUND: [404, 'Document not found.'],
  NOT_DRAFT: [409, 'Only a draft can be edited or deleted. Issued documents are corrected by cancelling or by a credit/debit note.'],
  NOT_CANCELLABLE: [409, 'Only an issued document can be cancelled.'],
  HAS_PAYMENTS: [409, 'This document has payments. Reverse the payments before cancelling it.'],
  STALE_VERSION: [409, 'Someone else changed this document. Reload it and try again.'],
  ISSUING_DISABLED: [403, 'Issuing native sales invoices is switched off because ZATCA Phase 2 clearance is not implemented in this app. Keep issuing tax invoices in SmartLife.'],
  NOTHING_TO_ISSUE: [422, 'A document needs at least one line and a total above zero before it can be issued.'],
};

class DocumentError extends Error {
  constructor(status, code, message) { super(message); this.name = 'DocumentError'; this.status = status; this.code = code; }
}

function mapDatabaseError(error) {
  const text = String(error && error.message || '');
  const match = /ACC:([A-Z_]+)/.exec(text);
  if (match && ERRORS[match[1]]) return new DocumentError(ERRORS[match[1]][0], match[1], ERRORS[match[1]][1]);
  if (/invalid input syntax|22P02|date\/time field value out of range/i.test(text)) return new DocumentError(400, 'INVALID_INPUT', 'One of the values is not valid (check dates and numbers).');
  if (/foreign key|violates/i.test(text)) return new DocumentError(400, 'INVALID_REFERENCE', 'A referenced record does not exist.');
  return null;
}

/* Early rejection with the exact-decimal rules; a tax code line is validated with rate 0 here (the database resolves its rate). */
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
    ? ['customer_name', 'customer_email', 'customer_address', 'customer_vat_number', 'invoice_date', 'due_date', 'currency', 'notes', 'project_id', 'warehouse_id']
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

async function saveDraft(sb, kind, body, actor, { id, headerKey } = {}) {
  const cfg = KINDS[kind];
  if (!String(body[cfg.party] || '').trim()) throw new DocumentError(400, 'PARTY_REQUIRED', ERRORS[kind === 'invoice' ? 'CUSTOMER_REQUIRED' : 'VENDOR_REQUIRED'][1]);
  preflightLines(body.lines);
  const key = String(headerKey || body.idempotency_key || '').trim().slice(0, 120) || undefined;
  const payload = cleanPayload(kind, body, id ? { id, expected_version: body.expected_version } : { idempotency_key: key });
  return call(sb, cfg.save, { p_payload: payload, p_actor: actor });
}
const issue = (sb, kind, id, expectedVersion, actor) => call(sb, KINDS[kind].issue, { p_id: id, p_expected_version: Number.isInteger(Number(expectedVersion)) ? Number(expectedVersion) : null, p_actor: actor });
const cancel = (sb, kind, id, reason, expectedVersion, actor) => call(sb, KINDS[kind].cancel, { p_id: id, p_reason: String(reason || ''), p_expected_version: Number.isInteger(Number(expectedVersion)) ? Number(expectedVersion) : null, p_actor: actor });
const removeDraft = (sb, kind, id, actor) => call(sb, KINDS[kind].remove, { p_id: id, p_actor: actor });

/* Maps a thrown DocumentError (or anything else) to an HTTP JSON response using the app's json() helper. */
function errorResponse(json, error) {
  if (error instanceof DocumentError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[native-documents] unexpected:', error && error.message);
  return json({ error: 'Could not complete the request.' }, 500);
}

module.exports = { DocumentError, ERRORS, mapDatabaseError, preflightLines, cleanPayload, saveDraft, issue, cancel, removeDraft, errorResponse };
