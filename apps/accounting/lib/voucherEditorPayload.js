'use strict';

/* What the full-page voucher editor (components/VoucherEditor.js) sends to /api/receipts and /api/payments, and the
   small rules the page applies before sending. Kept here, without React, so the tests check exactly what the page does
   and the database test sends exactly the shape the page sends.

   A party voucher (from a customer / to a supplier) carries one allocation per open document the user ticked; what is
   not allocated stays on the party's account as an advance. A ticked document needs an amount: leaving a document out
   is done by unticking it, never by leaving its amount blank. An account voucher carries account lines; a line the user
   started (account, description or amount) must be completed or removed. Amounts are read by the one parser the
   server uses (lib/voucherAmount.js) and added in halalas, never in floating point. */

const { parseAmount, amountToHalalas } = require('./voucherAmount');

const toH = amountToHalalas;
const fromH = h => ((h === 0 ? 0 : h) / 100).toFixed(2);
const blank = value => String(value ?? '').trim() === '';

const emptyAccountLine = () => ({ account_id: '', description: '', amount: '' });

/* A refusal of the page, worded in both languages like the server's. */
function refusal(code, message, ar) {
  const error = new Error(message);
  error.code = code;
  error.ar = ar;
  return error;
}

/* The document keys an open-documents row carries (acc_voucher_open_documents), nothing else. */
function documentKeys(doc) {
  if (!doc) return null;
  if (doc.invoice_id) return { invoice_id: doc.invoice_id };
  if (doc.bill_id) return { bill_id: doc.bill_id };
  if (doc.source_external_id) return { source_record_type: doc.source_record_type, source_external_id: doc.source_external_id };
  return null;
}
const documentKey = doc => {
  const k = documentKeys(doc);
  return !k ? null : k.invoice_id || k.bill_id || `${k.source_record_type}:${k.source_external_id}`;
};
const documentLabel = doc => (doc && (doc.number || doc.source_external_id)) || 'document';

const lineStarted = line => !!line && (!!line.account_id || !blank(line.description) || !blank(line.amount));

function editorPayload(form, { allocations = [], accountLines = [] } = {}) {
  const f = form || {};
  const counterpart = f.counterpart === 'account' ? 'account' : 'party';
  const payload = {
    counterpart,
    voucher_date: f.voucher_date || undefined,
    money_account_id: f.money_account_id || undefined,
    party_name: String(f.party_name || '').trim() || undefined,
    party_ref: String(f.party_ref || '').trim() || undefined,
    party_vat_number: String(f.party_vat_number || '').trim() || undefined,
    reference: String(f.reference || '').trim() || undefined,
    notes: String(f.notes || '').trim() || undefined,
  };
  if (counterpart === 'party') {
    payload.amount = String(f.amount ?? '').trim() || undefined;
    payload.lines = allocations.filter(a => a && documentKeys(a.doc)).map(a => {
      if (blank(a.amount)) {
        const label = documentLabel(a.doc);
        throw refusal('ALLOCATION_AMOUNT_REQUIRED', `Enter the amount for ${label}, or untick it.`, `أدخل المبلغ المخصص لـ ${label} أو ألغِ تحديده.`);
      }
      return { ...documentKeys(a.doc), amount: String(a.amount).trim() };
    });
  } else {
    payload.lines = accountLines.filter(lineStarted).map((l, i) => {
      if (!l.account_id || blank(l.amount)) {
        throw refusal('LINE_INCOMPLETE', `Line ${i + 1}: choose an account and enter an amount, or remove the line.`, `السطر ${i + 1}: اختر حساباً وأدخل مبلغاً، أو احذف السطر.`);
      }
      return { account_id: l.account_id, description: String(l.description || '').trim() || undefined, amount: String(l.amount).trim() };
    });
    const sum = accountTotal(accountLines);
    payload.amount = sum === null ? undefined : fromH(sum);
  }
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/* Halalas of the account lines, or null when a started line is incomplete or an amount is not a valid figure. */
function accountTotal(accountLines = []) {
  let sum = 0;
  for (const line of accountLines) {
    if (!lineStarted(line)) continue;
    const h = toH(line.amount);
    if (!line.account_id || h === null || h <= 0) return null;
    sum += h;
  }
  return sum;
}

/* What the page shows under a party voucher: allocated, left on account, and whether that adds up. */
function allocationSummary(amount, allocations = []) {
  const total = toH(amount);
  let allocated = 0;
  let invalid = false;
  for (const a of allocations) {
    if (!a || !documentKeys(a.doc) || blank(a.amount)) continue;     // the same rows editorPayload sends
    const h = toH(a.amount);
    if (h === null || h <= 0) { invalid = true; continue; }
    allocated += h;
  }
  return {
    allocated: fromH(allocated),
    unallocated: total === null ? null : fromH(total - allocated),
    over: total !== null && allocated > total,
    invalid,
  };
}

/* The ticked documents that the current document list does not show (a different party, a failed or pending lookup,
   a document no longer open). The page shows each with a remove control and refuses to save until none is left. */
function unresolvedAllocations(picked, docs) {
  const shown = new Set(docs && docs.status === 'ready' ? (docs.rows || []).map(documentKey) : []);
  return Object.values(picked || {}).map(p => p && p.doc).filter(d => d && !shown.has(documentKey(d)));
}

/* The form fields a change of the customer or supplier sets. Another party (by trimmed, case-insensitive name, or a
   different picked record) clears the old party's VAT number and reference; a picked party fills them. */
function partyChange(form, name, picked) {
  const f = form || {};
  const same = String(name || '').trim().toLowerCase() === String(f.party_name || '').trim().toLowerCase();
  if (picked) return { party_name: name, party_vat_number: String(picked.vat_number || '').trim(), party_ref: picked.id ? String(picked.id) : '' };
  if (same) return { party_name: name };
  return { party_name: name, party_vat_number: '', party_ref: '' };
}

/* The request key of a new voucher form, kept for the browser tab's session so a reload after a lost answer replays
   the same create instead of making a second draft. Storage that is missing or refuses still gives a key. */
function formSessionKey(storage, name, make) {
  try {
    const kept = storage && storage.getItem(name);
    if (kept) return kept;
  } catch (_) { /* storage refused: fall through to a fresh key */ }
  const key = make();
  try { if (storage) storage.setItem(name, key); } catch (_) { /* kept for this page only */ }
  return key;
}
function forgetFormSessionKey(storage, name) {
  try { if (storage) storage.removeItem(name); } catch (_) { /* nothing to forget */ }
}

module.exports = {
  emptyAccountLine, documentKeys, documentKey, editorPayload, accountTotal, allocationSummary, unresolvedAllocations, partyChange,
  formSessionKey, forgetFormSessionKey, parseAmount, toH, fromH,
};
