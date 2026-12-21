'use strict';

/* Payment methods: the pure rules. A method is master data (how money is received or paid, the account it goes
   through, the fee and the statement text); it posts nothing by itself. Methods are never deleted, only made
   inactive, so a document that names one keeps its meaning. */

const TYPES = ['cash', 'bank_transfer', 'card', 'cheque', 'other'];

class MethodError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new MethodError(status, code, message);
const text = v => (v == null ? '' : String(v).trim());
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* body -> the columns to write. partial: only the keys present (an update). */
function cleanMethod(body, { partial = false } = {}) {
  const b = body || {};
  const out = {};
  const has = k => b[k] !== undefined;
  if (!partial || has('name')) {
    out.name = text(b.name);
    if (!out.name) throw bad('NAME_REQUIRED', 'Give the payment method a name.');
    if (out.name.length > 120) throw bad('NAME_TOO_LONG', 'The name is too long (120 characters at most).');
  }
  if (has('name_ar')) { out.name_ar = text(b.name_ar) || null; if (out.name_ar && out.name_ar.length > 120) throw bad('NAME_TOO_LONG', 'The Arabic name is too long (120 characters at most).'); }
  if (!partial || has('method_type')) {
    out.method_type = text(b.method_type);
    if (!TYPES.includes(out.method_type)) throw bad('INVALID_TYPE', 'Choose cash, bank transfer, card, cheque or other.');
  }
  if (has('commission_pct')) {
    const raw = b.commission_pct === '' || b.commission_pct === null ? 0 : Number(b.commission_pct);
    if (!Number.isFinite(raw) || raw < 0 || raw > 100) throw bad('INVALID_COMMISSION', 'The fee is a percentage from 0 to 100.');
    out.commission_pct = Math.round(raw * 10000) / 10000;
  }
  if (has('statement_text')) { out.statement_text = text(b.statement_text) || null; if (out.statement_text && out.statement_text.length > 120) throw bad('TEXT_TOO_LONG', 'The statement text is too long (120 characters at most).'); }
  if (has('notes')) { out.notes = text(b.notes) || null; if (out.notes && out.notes.length > 500) throw bad('TEXT_TOO_LONG', 'The notes are too long (500 characters at most).'); }
  if (has('sort_order')) {
    const n = Number(b.sort_order);
    if (!Number.isInteger(n) || n < 0 || n > 9999) throw bad('INVALID_ORDER', 'The order is a whole number from 0 to 9999.');
    out.sort_order = n;
  }
  if (has('is_active')) out.is_active = !!b.is_active;
  if (has('is_default')) out.is_default = !!b.is_default;
  if (has('money_account_id')) {
    const v = b.money_account_id;
    if (v === null || v === '') out.money_account_id = null;
    else if (UUID.test(String(v))) out.money_account_id = String(v);
    else throw bad('INVALID_ACCOUNT', 'Choose a cash or bank account from the list.');
  }
  if (out.is_default && out.is_active === false) throw bad('DEFAULT_INACTIVE', 'An inactive method cannot be the default.');
  return out;
}

module.exports = { TYPES, MethodError, cleanMethod, UUID };
