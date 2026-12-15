'use strict';

/* Settling imported SmartLife documents here after the cutover (supabase/acc-schema-v19-source-settlements.sql):
   receiving money against a SmartLife sales invoice that is still unpaid, paying a SmartLife purchase invoice that is
   still owed, and paying out or receiving a credit balance.

   The database decides everything that matters: what is open, whether a settlement is allowed and why not, the
   direction, the lock, the journal entry and the audit row. This module (1) rejects obviously bad input early,
   (2) calls the functions with the session user as actor, (3) maps ACC:* codes to plain messages and (4) shapes the
   answer for the dialog. The imported row itself is never written.

   kind: 'invoice' = SmartLife sales invoice, 'bill' = SmartLife purchase invoice (the words the payment functions use). */

const { DocumentError, ERRORS, call, assertNotVoucherPayment, voucherLinks } = require('./nativeDocuments');

const KINDS = Object.freeze({ invoice: 'sales_invoice', bill: 'purchase_invoice' });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const AMOUNT = /^\d{1,13}(\.\d{1,2})?$/;

/* Why nothing can be recorded, in the dialog's words [English, Arabic]. Keys are the database's reason codes. */
const BLOCKED = Object.freeze({
  NO_CUTOVER_DATE: ['No cutover date is set. Money against SmartLife documents is recorded here only after the cutover.',
    'لم يُحدد تاريخ التحويل. تُسجَّل المبالغ على مستندات سمارت لايف هنا بعد التحويل فقط.'],
  SOURCE_NOT_BEFORE_CUTOVER: ['Dated on or after the cutover, so it is not part of the balances brought over.',
    'مؤرخ في تاريخ التحويل أو بعده، فليس ضمن الأرصدة المنقولة.'],
  SOURCE_ALREADY_SETTLED: ['Nothing is open: SmartLife shows this document as settled.', 'لا يوجد مبلغ مفتوح: يُظهر سمارت لايف هذا المستند مسدداً.'],
  NOTHING_OPEN: ['Nothing is open: it has been settled here in full.', 'لا يوجد مبلغ مفتوح: تمت التسوية هنا بالكامل.'],
  OVER_SETTLED: ['Over-settled: the balance in SmartLife is now less than what was recorded here. Review it and reverse a settlement recorded here.',
    'تسوية زائدة: الرصيد في سمارت لايف أصبح أقل مما سُجّل هنا. راجع المستند واعكس تسوية مسجلة هنا.'],
});

function fail(code, message) {
  const known = ERRORS[code];
  return new DocumentError(known ? known[0] : 400, code, message || (known && known[1]) || 'The request is not valid.');
}

/* Two decimals as text, never "-0.00". */
function money(value) {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  return (n === 0 ? 0 : n).toFixed(2);
}

function realDate(value) {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function cleanExternalId(value) {
  const id = String(value ?? '').trim();
  if (!id || id.length > 200) throw fail('NOT_FOUND');
  return id;
}

/* Pure: the payload acc_record_source_settlement takes, or a DocumentError naming what is wrong. */
function settlementPayload(kind, externalId, body, headerKey) {
  if (!KINDS[kind]) throw fail('INVALID_PAYMENT_TARGET');
  const input = body && typeof body === 'object' ? body : {};
  const amount = String(input.amount ?? '').trim();
  if (!AMOUNT.test(amount) || Number(amount) <= 0) throw fail('INVALID_AMOUNT', 'Enter an amount above zero with at most 2 decimals.');
  const date = String(input.date ?? input.payment_date ?? '').trim();
  if (date && !realDate(date)) throw fail('INVALID_INPUT', 'The date is not valid. Write it as YYYY-MM-DD.');
  const account = String(input.account_key ?? 'bank').trim() || 'bank';
  if (account !== 'cash' && account !== 'bank') throw fail('INVALID_PAYMENT_ACCOUNT');
  const key = String(headerKey || input.idempotency_key || '').trim().slice(0, 120);
  if (!key) throw fail('IDEMPOTENCY_KEY_REQUIRED');
  return {
    doc_type: kind, external_id: cleanExternalId(externalId), amount, date: date || undefined, account_key: account,
    reference: String(input.reference ?? '').trim().slice(0, 120) || undefined,
    note: String(input.note ?? '').trim().slice(0, 500) || undefined,
    idempotency_key: key,
  };
}

/* What one recorded settlement was: receipt | payment | credit_payout | credit_receipt. */
function settlementKind(kind, row) {
  if (row.purpose === 'refund') return kind === 'invoice' ? 'credit_payout' : 'credit_receipt';
  return kind === 'invoice' ? 'receipt' : 'payment';
}

/* Pure: the database's state (+ settlements) as the API answers it. Amounts are two-decimal text. */
function shapeInfo(kind, state, extra = {}) {
  const reason = state.reason || null;
  return {
    document: {
      doc_type: kind, record_type: KINDS[kind], external_id: state.external_id, reference: state.reference || null, party: state.party || null,
      date: state.record_date || null, currency: state.currency || 'SAR', total_amount: money(state.total_amount),
      smartlife_paid_amount: money(state.source_paid_amount), smartlife_balance_amount: money(state.source_balance_amount),
    },
    /* Signed: above zero is still owed (to us for a sale, by us for a purchase); below zero is a credit. */
    open_amount: money(state.open_amount),
    max_amount: money(state.max_amount),
    settled_amount: money(state.settled_amount),
    direction: state.direction || null,
    over_settled: !!state.over_settled,
    cutover_date: state.cutover_date || null,
    can_settle: !!state.can_settle,
    blocked: reason ? { code: reason, message: (BLOCKED[reason] || [ERRORS[reason]?.[1] || reason])[0], message_ar: (BLOCKED[reason] || [])[1] || null } : null,
    settlements: (state.settlements || []).map(row => ({
      id: row.id, number: row.payment_number, kind: settlementKind(kind, row), date: row.payment_date, amount: money(row.amount),
      /* Signed effect on the open amount: a receipt or payment lowers it, a credit paid out or received raises it towards zero. */
      allocated: money(row.allocated), account_key: row.account_key, reference: row.reference || null, note: row.notes || null,
      journal_entry_id: row.journal_entry_id || null, reversed: !!row.reversed_at, reversed_at: row.reversed_at || null,
      reversal_reason: row.reversal_reason || null, created_at: row.created_at || null,
    })),
    ...extra,
  };
}

/* The document's open amount, what SmartLife shows as paid, the settlements recorded here and whether another may be
   recorded (and why not). */
async function settlementInfo(sb, kind, externalId, extra) {
  if (!KINDS[kind]) throw fail('INVALID_PAYMENT_TARGET');
  const state = await call(sb, 'acc_source_settlement_info', { p_doc_type: kind, p_external_id: cleanExternalId(externalId) });
  if (!state) throw fail('NOT_FOUND');
  return withVoucherLinks(sb, shapeInfo(kind, state, extra));
}

/* A settlement written by a receipt or payment voucher (v25) carries its voucher, so the screen links to it instead of
   offering Reverse (it is reversed through the voucher only; the server refuses the settlement route for it). Only a
   label: when the lookup cannot be made the settlements are returned as they are. */
async function withVoucherLinks(sb, info) {
  const ids = (info.settlements || []).map(s => s.id);
  if (!ids.length) return info;
  try {
    const { data, error } = await sb.from('acc_payments').select('id,voucher_id').in('id', ids);
    if (error) throw error;
    const links = await voucherLinks(sb, data || []);
    return { ...info, settlements: info.settlements.map(s => ({ ...s, voucher: links.get(s.id) || null })) };
  } catch (error) {
    console.error('[source-settlements] voucher lookup failed:', error && error.message);
    return info;
  }
}

/* Records one settlement. A retry with the same Idempotency-Key returns the first one. */
async function recordSettlement(sb, kind, externalId, body, actor, headerKey) {
  const payload = settlementPayload(kind, externalId, body, headerKey);
  const result = await call(sb, 'acc_record_source_settlement', { p_payload: payload, p_actor: actor || null });
  return { payment: result.payment, replayed: !!result.replayed };
}

/* Reverses one settlement of this document (reason required). The payment must be a settlement of exactly this
   imported document; anything else is refused before the database is asked to reverse it. */
async function reverseSettlement(sb, kind, externalId, paymentId, reason, actor) {
  if (!KINDS[kind]) throw fail('INVALID_PAYMENT_TARGET');
  const id = cleanExternalId(externalId);
  if (!UUID.test(String(paymentId || ''))) throw fail('NOT_SOURCE_SETTLEMENT');
  if (!String(reason || '').trim()) throw fail('REASON_REQUIRED');
  const { data, error } = await sb.from('acc_payment_allocations').select('payment_id')
    .eq('payment_id', paymentId).eq('source_record_type', KINDS[kind]).eq('source_external_id', id).limit(1);
  if (error) {
    console.error('[source-settlements] lookup failed:', error.message);
    throw new DocumentError(500, 'SERVER_ERROR', 'Could not complete the request.');
  }
  if (!data || !data.length) throw fail('NOT_SOURCE_SETTLEMENT');
  /* A receipt or payment voucher (v25) that settled this document is reversed through the voucher only. */
  await assertNotVoucherPayment(sb, paymentId);
  const result = await call(sb, 'acc_reverse_payment', { p_payment: paymentId, p_reason: String(reason).trim().slice(0, 500), p_actor: actor || null });
  return { payment: result.payment, replayed: !!result.replayed };
}

/* Whether the opening-balance journal of the cutover is posted (v18). Null when that cannot be read. The dialog says
   so when it is not: until then the ledger's receivables and payables do not hold the balance being settled. */
async function openingBalancePosted(sb) {
  const { count, error } = await sb.from('acc_opening_balances').select('id', { count: 'exact', head: true }).is('reversed_at', null);
  if (error) return null;
  return (count || 0) > 0;
}

module.exports = { KINDS, BLOCKED, money, realDate, settlementPayload, settlementKind, shapeInfo, settlementInfo, recordSettlement, reverseSettlement,
  openingBalancePosted };
