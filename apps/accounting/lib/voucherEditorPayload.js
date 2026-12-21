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

/* The payment method chosen on the form: sent when the form has the field (null clears it), left out otherwise. */
function methodPart(f) { return f.payment_method_id === undefined ? {} : { payment_method_id: f.payment_method_id || null }; }

function editorPayload(form, { allocations = [], accountLines = [] } = {}) {
  const f = form || {};
  const counterpart = f.counterpart === 'account' ? 'account' : 'party';
  const payload = {
    counterpart,
    voucher_date: f.voucher_date || undefined,
    money_account_id: f.money_account_id || undefined,
    ...methodPart(f),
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

/* ------------------------------------------------------------------ expenses */

const emptyExpenseLine = () => ({ account_id: '', description: '', amount: '', tax_code_id: '' });
const expenseLineStarted = line => lineStarted(line) || !!(line && line.tax_code_id);

/* What the expense page sends: the started lines (each needs an account and a net amount), the supplier details and
   the cash or bank account. No amount: the database adds net and VAT itself. */
function expensePayload(form, lines = []) {
  const f = form || {};
  const started = lines.filter(expenseLineStarted);
  if (!started.length) throw refusal('NO_LINES', 'Add at least one expense line.', 'أضف سطر مصروف واحداً على الأقل.');
  const payload = {
    voucher_date: f.voucher_date || undefined,
    money_account_id: f.money_account_id || undefined,
    ...methodPart(f),
    party_name: String(f.party_name || '').trim() || undefined,
    party_vat_number: String(f.party_vat_number || '').trim() || undefined,
    supplier_invoice_number: String(f.supplier_invoice_number || '').trim() || undefined,
    reference: String(f.reference || '').trim() || undefined,
    notes: String(f.notes || '').trim() || undefined,
    lines: started.map((l, i) => {
      if (!l.account_id || blank(l.amount)) {
        throw refusal('LINE_INCOMPLETE', `Line ${i + 1}: choose an account and enter an amount, or remove the line.`, `السطر ${i + 1}: اختر حساباً وأدخل مبلغاً، أو احذف السطر.`);
      }
      return { account_id: l.account_id, description: String(l.description || '').trim() || undefined, amount: String(l.amount).trim(), tax_code_id: l.tax_code_id || undefined };
    }),
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/* Tax of one line in halalas, as the database computes it: round(net x rate / 100, 2), half away from zero. Exact
   (BigInt), so the preview never differs from the posted figure by a halala. */
function lineTaxH(netH, ratePct) {
  const rate = String(ratePct ?? '0').trim();
  if (!/^\d{1,3}(\.\d{1,4})?$/.test(rate)) return null;
  const [whole, fraction = ''] = rate.split('.');
  const units = BigInt(whole) * 10000n + BigInt((fraction + '0000').slice(0, 4));     // rate x 10000
  const scaled = BigInt(netH) * units;                                                  // halalas x rate x 10000
  return Number((scaled * 2n + 1000000n) / 2000000n);                                   // / (100 x 10000), half up
}

/* Net, VAT and total of the expense lines, in halalas, or null when a started line is incomplete or invalid. */
function expenseTotals(lines = [], taxCodes = []) {
  const rates = new Map((taxCodes || []).map(t => [t.id, t.rate_pct]));
  let net = 0;
  let tax = 0;
  for (const line of lines) {
    if (!expenseLineStarted(line)) continue;
    const h = toH(line.amount);
    if (!line.account_id || h === null || h <= 0) return null;
    net += h;
    if (line.tax_code_id) {
      if (!rates.has(line.tax_code_id)) return null;
      const t = lineTaxH(h, rates.get(line.tax_code_id));
      if (t === null) return null;
      tax += t;
    }
  }
  return { net, tax, total: net + tax };
}

/* ------------------------------------------------------------------ transfers */

/* What the transfer page sends: from, to, amount, date, reference, notes. A blank amount or the same account twice is
   refused here with a sentence, before the server is asked. */
function transferPayload(form) {
  const f = form || {};
  if (blank(f.amount)) throw refusal('INVALID_AMOUNT', 'Enter the amount to transfer.', 'أدخل المبلغ المراد تحويله.');
  if (f.money_account_id && f.money_account_id === f.to_money_account_id) {
    throw refusal('TRANSFER_ACCOUNTS_INVALID', 'Choose two different cash or bank accounts.', 'اختر حسابين مختلفين للنقدية أو البنك.');
  }
  const payload = {
    voucher_date: f.voucher_date || undefined,
    amount: String(f.amount).trim(),
    money_account_id: f.money_account_id || undefined,
    to_money_account_id: f.to_money_account_id || undefined,
    reference: String(f.reference || '').trim() || undefined,
    notes: String(f.notes || '').trim() || undefined,
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/* ------------------------------------------------------------------ manual journals */

const emptyJournalLine = () => ({ account_id: '', description: '', debit: '', credit: '' });
const journalLineStarted = l => !!l && (!!l.account_id || !blank(l.description) || !blank(l.debit) || !blank(l.credit));

/* What the journal page sends: the started lines, each with an account and exactly one of debit and credit. At least
   two lines. A draft may be unbalanced; posting refuses it (journalTotals tells the page beforehand). */
function journalPayload(form, lines = []) {
  const f = form || {};
  const started = lines.filter(journalLineStarted);
  if (started.length < 2) throw refusal('NO_LINES', 'A journal entry needs at least two lines.', 'يحتاج قيد اليومية إلى سطرين على الأقل.');
  const payload = {
    voucher_date: f.voucher_date || undefined,
    reference: String(f.reference || '').trim() || undefined,
    notes: String(f.notes || '').trim() || undefined,
    lines: started.map((l, i) => {
      if (!l.account_id || blank(l.debit) === blank(l.credit)) {
        throw refusal('LINE_INCOMPLETE', `Line ${i + 1}: choose an account and enter either a debit or a credit, or remove the line.`, `السطر ${i + 1}: اختر حساباً وأدخل مديناً أو دائناً، أو احذف السطر.`);
      }
      return { account_id: l.account_id, description: String(l.description || '').trim() || undefined,
        ...(blank(l.debit) ? { credit: String(l.credit).trim() } : { debit: String(l.debit).trim() }) };
    }),
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/* Total debit and credit of the started lines in halalas, and whether they balance; null when a started line is
   incomplete or holds an invalid figure. */
function journalTotals(lines = []) {
  let debit = 0;
  let credit = 0;
  let count = 0;
  for (const l of lines) {
    if (!journalLineStarted(l)) continue;
    if (!l.account_id || blank(l.debit) === blank(l.credit)) return null;
    const h = toH(blank(l.debit) ? l.credit : l.debit);
    if (h === null || h <= 0) return null;
    if (blank(l.debit)) credit += h; else debit += h;
    count += 1;
  }
  return { debit, credit, count, balanced: count >= 2 && debit === credit };
}

/* What an editor does after the draft is saved. A replayed create means this form's draft was already saved earlier
   (the answer to the first click was lost): the recovered draft is opened for review and is never posted from here,
   even after "Save and post". Posting it is a separate, explicit click on the voucher. */
function nextStepAfterSave(doc, thenPost) {
  return thenPost && !(doc && doc.replayed) ? 'post' : 'open';
}

module.exports = {
  nextStepAfterSave,
  emptyJournalLine, journalPayload, journalTotals,
  transferPayload,
  emptyExpenseLine, expensePayload, expenseTotals, lineTaxH,
  emptyAccountLine, documentKeys, documentKey, editorPayload, accountTotal, allocationSummary, unresolvedAllocations, partyChange,
  formSessionKey, forgetFormSessionKey, parseAmount, toH, fromH,
};
