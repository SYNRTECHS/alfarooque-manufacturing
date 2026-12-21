'use strict';

/* Bank reconciliation: the pure rules. A reconciliation matches the books to a bank (or cash) statement. The opening
   balance is the statement balance of the previous completed reconciliation of the account (or what the accountant
   enters for the first one); the cleared balance is the opening balance plus the net (debit - credit) of the ticked
   ledger lines; it is reconciled when it equals the statement's ending balance. Amounts are in the ledger's own
   direction, so a bank account (an asset) is positive when the bank holds money. Nothing is estimated. */

const TOLERANCE = 0.005;   // half a halala: statement figures have two decimals, the ledger four

class ReconError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new ReconError(status, code, message);

const text = v => (v == null ? '' : String(v).trim());
const round4 = n => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

function money(value, label) {
  if (value === '' || value === null || value === undefined) throw bad('INVALID_AMOUNT', `${label} is required.`);
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) >= 1e12) throw bad('INVALID_AMOUNT', `${label} is not a valid amount.`);
  return round4(n);
}

/* body: {account_code, statement_date, statement_balance, opening_balance?, notes?}. */
function cleanReconciliation(body, { partial = false } = {}) {
  const b = body || {};
  const out = {};
  if (!partial || b.account_code !== undefined) {
    out.account_code = text(b.account_code);
    if (!out.account_code) throw bad('ACCOUNT_REQUIRED', 'Choose the bank or cash account to reconcile.');
    if (out.account_code.length > 40) throw bad('INVALID_ACCOUNT', 'The account number is too long.');
  }
  if (!partial || b.statement_date !== undefined) {
    out.statement_date = text(b.statement_date);
    if (!isDate(out.statement_date)) throw bad('INVALID_DATE', 'Enter the statement date as YYYY-MM-DD.');
  }
  if (!partial || b.statement_balance !== undefined) out.statement_balance = money(b.statement_balance, 'The statement ending balance');
  if (b.opening_balance !== undefined && b.opening_balance !== '' && b.opening_balance !== null) out.opening_balance = money(b.opening_balance, 'The opening balance');
  if (b.notes !== undefined) {
    const notes = text(b.notes);
    if (notes.length > 2000) throw bad('NOTES_TOO_LONG', 'The notes are too long (2000 characters at most).');
    out.notes = notes || null;
  }
  return out;
}

/* ticks: [{src, entry_key, line_key}] */
function cleanTicks(list) {
  if (!Array.isArray(list)) throw bad('INVALID_TICKS', 'The ticked lines must be a list.');
  if (list.length > 2000) throw bad('TOO_MANY_TICKS', 'Tick at most 2,000 lines in one request.');
  return list.map(t => {
    const src = text(t && t.src), entry_key = text(t && t.entry_key), line_key = text(t && t.line_key);
    if (!['imported', 'native'].includes(src) || !entry_key || !line_key) throw bad('INVALID_TICKS', 'A ticked line is not valid.');
    return { src, entry_key, line_key };
  });
}

const lineId = l => `${l.src}|${l.entry_key}|${l.line_key}`;
const net = l => round4((Number(l.debit) || 0) - (Number(l.credit) || 0));

/* The figures of a reconciliation. ticked: set of lineId; lines: the candidate lines (each with debit, credit). */
function summarize({ opening_balance, statement_balance, lines, ticked }) {
  let tickedNet = 0, tickedCount = 0, unclearedNet = 0, unclearedCount = 0;
  for (const l of lines) {
    if (ticked.has(lineId(l))) { tickedNet += net(l); tickedCount++; } else { unclearedNet += net(l); unclearedCount++; }
  }
  const opening = round4(opening_balance), statement = round4(statement_balance);
  const cleared = round4(opening + tickedNet);
  const difference = round4(statement - cleared);
  return { opening_balance: opening, statement_balance: statement, ticked_net: round4(tickedNet), ticked_count: tickedCount,
    uncleared_net: round4(unclearedNet), uncleared_count: unclearedCount, cleared_balance: cleared, difference, balanced: Math.abs(difference) <= TOLERANCE };
}

module.exports = { TOLERANCE, ReconError, cleanReconciliation, cleanTicks, lineId, net, summarize, round4, isDate };
