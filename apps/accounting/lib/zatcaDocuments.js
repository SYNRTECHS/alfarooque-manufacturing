'use strict';

/* How a native Alfarooque sales document becomes the input of lib/zatcaPhase2.js buildZatcaInvoice().
   One place for both the read-only simulation route and the submission store (lib/zatcaStore.js), so the two can
   never describe the same invoice differently.

   Only native documents are read here: posted rows of acc_invoices (source = 'native'), the full-reversal credit
   note an invoice carries (migration v05) and its partial credit / debit notes (acc_adjustment_notes, v12).
   Documents imported from SmartLife live in other tables and are never turned into outgoing ZATCA documents. */

const crypto = require('crypto');
const { resolveInvoiceSeller, INVOICE_COMPANY } = require('./invoiceCompany');
const { sellerAddressFromSettings } = require('./sellerAddress');

const INVOICE_COLUMNS = 'id,created_at,invoice_number,invoice_date,posted_at,reversed_at,reversal_reason,credit_note_number,customer_name,customer_vat_number,customer_street,customer_additional_street,customer_building_number,customer_plot_identification,customer_district,customer_city,customer_postal_code,customer_country_code,subtotal,tax_amount,total_amount,status,currency';
const NOTE_COLUMNS = 'id,invoice_id,note_type,note_number,note_date,reason,subtotal,tax_amount,total_amount,created_at,acc_adjustment_note_lines(description,qty,unit_price,tax_rate,line_gross,line_discount,line_net,line_tax,sort_order)';
const LINE_COLUMNS = 'invoice_id,description,qty,unit_price,tax_rate,line_gross,line_discount,line_net,line_tax,sort_order';

/* Structured buyer address (migration v11); null when none of its fields was entered. */
function buyerAddress(inv) {
  const a = { street: inv.customer_street, additionalStreet: inv.customer_additional_street, buildingNumber: inv.customer_building_number,
    plotIdentification: inv.customer_plot_identification, district: inv.customer_district, city: inv.customer_city,
    postalCode: inv.customer_postal_code, countryCode: inv.customer_country_code || 'SA' };
  return [a.street, a.buildingNumber, a.district, a.city, a.postalCode].some(Boolean) ? a : null;
}

/* A full-reversal credit note has no row of its own; give it a stable UUID derived from its invoice. */
function derivedUuid(seed) {
  const h = crypto.createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/* The seller as documents state it. Structured national address comes from Settings (migration v09); null until an
   administrator enters it. */
function sellerFromSettings(settings) {
  const s = resolveInvoiceSeller(settings || {});
  return { name: s.sellerName, vatNumber: s.vatNumber, crNumber: settings?.cr_number || INVOICE_COMPANY.cr_number || null, address: sellerAddressFromSettings(settings) };
}

/* kind: 'invoice' | 'credit_note' | 'debit_note'. note: an acc_adjustment_notes row (with its lines) or null; a
   credit note without a note row is the invoice's full reversal. lines: the invoice's lines (unused for a note). */
function documentInput({ kind, inv, note, lines }) {
  const fullCredit = kind === 'credit_note' && !note;
  const doc = note
    ? { kind, number: note.note_number, uuid: note.id, invoiceDate: note.note_date, postedAt: note.created_at,
        lines: [...(note.acc_adjustment_note_lines || [])].sort((a, b) => a.sort_order - b.sort_order),
        subtotal: note.subtotal, tax_amount: note.tax_amount, total_amount: note.total_amount, reason: note.reason }
    : { kind, number: fullCredit ? inv.credit_note_number : inv.invoice_number, uuid: fullCredit ? derivedUuid(`${inv.id}:credit_note`) : inv.id,
        invoiceDate: fullCredit ? String(inv.reversed_at).slice(0, 10) : inv.invoice_date, postedAt: fullCredit ? inv.reversed_at : inv.posted_at,
        lines: lines || [], subtotal: inv.subtotal, tax_amount: inv.tax_amount, total_amount: inv.total_amount,
        reason: fullCredit ? inv.reversal_reason : null };
  return {
    ...doc, currency: inv.currency, customerName: inv.customer_name, customerVat: inv.customer_vat_number || null, customerAddress: buyerAddress(inv),
    original: kind === 'invoice' ? null : { number: inv.invoice_number, date: inv.invoice_date },
  };
}

/* Stable identity of a document inside the submissions table. */
function documentKey({ kind, inv, note }) {
  if (note) return `note:${note.id}`;
  return kind === 'credit_note' ? `credit_note:${inv.id}` : `invoice:${inv.id}`;
}

class ZatcaDocumentError extends Error {
  constructor(status, code, message) { super(message); this.name = 'ZatcaDocumentError'; this.status = status; this.code = code; }
}

/* Loads ONE native document for submission. ref: { invoiceId, doc: 'invoice' | 'credit_note', noteId }.
   Returns { kind, inv, note, input, key, seller }. Refuses anything that is not a posted native document. */
async function loadZatcaDocument(sb, ref, { validateDraft = false } = {}) {
  const invoiceId = String(ref?.invoiceId || '');
  const noteId = ref?.noteId ? String(ref.noteId) : null;
  const [{ data: inv, error: e1 }, { data: settings, error: e0 }] = await Promise.all([
    sb.from('acc_invoices').select(`${INVOICE_COLUMNS},source`).eq('id', invoiceId).maybeSingle(),
    sb.from('acc_settings').select('*').limit(1).maybeSingle(),
  ]);
  if (e1 || e0) throw new ZatcaDocumentError(503, 'STORAGE_UNAVAILABLE', 'Could not read the document.');
  if (!inv) throw new ZatcaDocumentError(404, 'NOT_FOUND', 'Sales invoice not found.');
  if (inv.source !== 'native') throw new ZatcaDocumentError(409, 'NOT_NATIVE', 'Only documents created in this app are submitted to ZATCA. Imported SmartLife documents are never eligible.');
  const draft = validateDraft && !noteId && ref.doc === 'invoice' && inv.status === 'Draft';
  if (!draft && (!inv.posted_at || !inv.invoice_number)) throw new ZatcaDocumentError(409, 'NOT_POSTED', 'Only a posted sales invoice can be prepared for ZATCA.');

  let note = null;
  let kind = ref?.doc === 'credit_note' ? 'credit_note' : 'invoice';
  if (noteId) {
    const { data, error } = await sb.from('acc_adjustment_notes').select(NOTE_COLUMNS).eq('id', noteId).eq('doc_type', 'invoice').maybeSingle();
    if (error) throw new ZatcaDocumentError(503, 'STORAGE_UNAVAILABLE', 'Could not read the credit or debit note.');
    if (!data || data.invoice_id !== inv.id || !data.note_number) throw new ZatcaDocumentError(404, 'NOT_FOUND', 'This invoice has no such credit or debit note.');
    note = data;
    kind = note.note_type === 'debit' ? 'debit_note' : 'credit_note';
  } else if (kind === 'credit_note' && !(inv.credit_note_number && inv.reversed_at)) {
    throw new ZatcaDocumentError(404, 'NOT_FOUND', 'This invoice has no credit note.');
  }

  let lines = [];
  if (!note) {
    const { data, error } = await sb.from('acc_invoice_lines').select(LINE_COLUMNS).eq('invoice_id', inv.id).order('sort_order', { ascending: true });
    if (error) throw new ZatcaDocumentError(503, 'STORAGE_UNAVAILABLE', 'Could not read the invoice lines.');
    lines = data || [];
  }
  return { kind, inv, note, input: documentInput({ kind, inv, note, lines }), key: documentKey({ kind, inv, note }), seller: sellerFromSettings(settings), settings: settings || null };
}

module.exports = { INVOICE_COLUMNS, NOTE_COLUMNS, LINE_COLUMNS, buyerAddress, derivedUuid, sellerFromSettings, documentInput, documentKey, loadZatcaDocument, ZatcaDocumentError };
