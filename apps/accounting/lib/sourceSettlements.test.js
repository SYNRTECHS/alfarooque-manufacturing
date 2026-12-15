'use strict';

/* Settling imported SmartLife documents: the parts that need no database (input checks, the shape of the answer, the
   messages). The rules themselves are tested against a real Postgres in sourceSettlements.db.test.js. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { KINDS, BLOCKED, money, realDate, settlementPayload, settlementKind, shapeInfo, reverseSettlement, recordSettlement, settlementInfo } = require('./sourceSettlements');
const { DocumentError, ERRORS, mapDatabaseError } = require('./nativeDocuments');

const refused = (fn, code, status) => assert.throws(fn, error => { assert.ok(error instanceof DocumentError); assert.equal(error.code, code); if (status) assert.equal(error.status, status); return true; });
const refusedAsync = (promise, code, status) => assert.rejects(promise, error => { assert.ok(error instanceof DocumentError); assert.equal(error.code, code); if (status) assert.equal(error.status, status); return true; });

test('money is two-decimal text and never minus zero', () => {
  assert.deepEqual([money(0), money(-0.001), money('100.0049'), money(-115), money(null), money('abc'), money(0.005)], ['0.00', '0.00', '100.00', '-115.00', '0.00', '0.00', '0.01']);
});

test('dates must exist on the calendar', () => {
  assert.deepEqual([realDate('2026-12-05'), realDate('2026-02-30'), realDate('2026-13-01'), realDate('05/12/2026'), realDate('')], [true, false, false, false, false]);
});

test('the payload: amount, date, account and key are checked before the database is asked', () => {
  const p = settlementPayload('invoice', ' 101 ', { amount: ' 400.5 ', date: '2026-12-05', account_key: 'cash', reference: '  TRF-1 ', note: ' part ', extra: 'ignored', doc_type: 'bill', external_id: '999' }, ' key-1 ');
  assert.deepEqual(p, { doc_type: 'invoice', external_id: '101', amount: '400.5', date: '2026-12-05', account_key: 'cash', reference: 'TRF-1', note: 'part', idempotency_key: 'key-1' },
    'the document comes from the URL, never from the body');
  assert.deepEqual(settlementPayload('bill', '7', { amount: 12, payment_date: '2026-12-06', idempotency_key: 'body-key' }),
    { doc_type: 'bill', external_id: '7', amount: '12', date: '2026-12-06', account_key: 'bank', reference: undefined, note: undefined, idempotency_key: 'body-key' });
  assert.equal(settlementPayload('invoice', '1', { amount: '1' }, 'k').date, undefined, 'no date sent: the database uses today');
  for (const amount of [undefined, null, '', '0', '0.00', '-1', '1.234', '1,000', '1e3', 'ten', {}]) refused(() => settlementPayload('invoice', '1', { amount }, 'k'), 'INVALID_AMOUNT', 400);
  refused(() => settlementPayload('invoice', '1', { amount: '1', date: '2026-02-30' }, 'k'), 'INVALID_INPUT', 400);
  refused(() => settlementPayload('invoice', '1', { amount: '1', account_key: 'card' }, 'k'), 'INVALID_PAYMENT_ACCOUNT', 400);
  refused(() => settlementPayload('invoice', '1', { amount: '1' }, ''), 'IDEMPOTENCY_KEY_REQUIRED', 400);
  refused(() => settlementPayload('invoice', '  ', { amount: '1' }, 'k'), 'NOT_FOUND', 404);
  refused(() => settlementPayload('invoice', 'x'.repeat(201), { amount: '1' }, 'k'), 'NOT_FOUND', 404);
  refused(() => settlementPayload('quote', '1', { amount: '1' }, 'k'), 'INVALID_PAYMENT_TARGET', 400);
  refused(() => settlementPayload('invoice', '1', null, 'k'), 'INVALID_AMOUNT');
  assert.equal(settlementPayload('invoice', '1', { amount: '1', reference: 'r'.repeat(300), note: 'n'.repeat(900) }, 'k'.repeat(300)).reference.length, 120);
  assert.equal(settlementPayload('invoice', '1', { amount: '1', note: 'n'.repeat(900) }, 'k'.repeat(300)).note.length, 500);
  assert.equal(settlementPayload('invoice', '1', { amount: '1' }, 'k'.repeat(300)).idempotency_key.length, 120);
});

test('what a recorded settlement was, on each side', () => {
  assert.deepEqual([settlementKind('invoice', { purpose: 'payment' }), settlementKind('bill', { purpose: 'payment' }), settlementKind('invoice', { purpose: 'refund' }), settlementKind('bill', { purpose: 'refund' })],
    ['receipt', 'payment', 'credit_payout', 'credit_receipt']);
  assert.deepEqual(KINDS, { invoice: 'sales_invoice', bill: 'purchase_invoice' });
});

test('the answer: two-decimal amounts, the reason in both languages, each settlement with its reversal state', () => {
  const info = shapeInfo('invoice', {
    external_id: '101', reference: 'REF-101', party: 'Acme', record_date: '2026-10-05', currency: 'SAR', total_amount: 1000, source_paid_amount: 300.5, source_balance_amount: 699.5,
    settled_amount: 199.5, open_amount: 500, max_amount: 500, direction: 'receipt', over_settled: false, cutover_date: '2026-12-01', can_settle: true, reason: null,
    settlements: [
      { id: 'a', payment_number: 'RCPT-2026-00001', payment_type: 'receipt', purpose: 'payment', payment_date: '2026-12-05', amount: 199.5, allocated: 199.5, account_key: 'bank', reference: 'T', notes: 'n',
        journal_entry_id: 'j', reversed_at: null, reversal_reason: null, created_at: 'c' },
      { id: 'b', payment_number: 'RCPT-2026-00002', payment_type: 'receipt', purpose: 'payment', payment_date: '2026-12-06', amount: 10, allocated: 10, account_key: 'cash', reversed_at: '2026-12-07T00:00:00Z', reversal_reason: 'twice' },
    ],
  }, { permissions: { record: true } });
  assert.deepEqual(info.document, { doc_type: 'invoice', record_type: 'sales_invoice', external_id: '101', reference: 'REF-101', party: 'Acme', date: '2026-10-05', currency: 'SAR',
    total_amount: '1000.00', smartlife_paid_amount: '300.50', smartlife_balance_amount: '699.50' });
  assert.deepEqual([info.open_amount, info.max_amount, info.settled_amount, info.direction, info.can_settle, info.blocked, info.over_settled, info.cutover_date, info.permissions],
    ['500.00', '500.00', '199.50', 'receipt', true, null, false, '2026-12-01', { record: true }]);
  assert.deepEqual(info.settlements.map(s => [s.id, s.number, s.kind, s.date, s.amount, s.allocated, s.account_key, s.reference, s.note, s.reversed, s.reversal_reason]),
    [['a', 'RCPT-2026-00001', 'receipt', '2026-12-05', '199.50', '199.50', 'bank', 'T', 'n', false, null], ['b', 'RCPT-2026-00002', 'receipt', '2026-12-06', '10.00', '10.00', 'cash', null, null, true, 'twice']]);

  for (const code of Object.keys(BLOCKED)) {
    const blocked = shapeInfo('bill', { external_id: '1', open_amount: -80, max_amount: 80, reason: code, can_settle: false }).blocked;
    assert.equal(blocked.code, code);
    assert.ok(blocked.message && blocked.message_ar, `${code} has an English and an Arabic sentence`);
    assert.doesNotMatch(blocked.message, /ACC:|acc_|erp_/);
    assert.ok(ERRORS[code], `${code} is also a mapped refusal`);
  }
  assert.deepEqual(shapeInfo('bill', { external_id: '1', open_amount: -80, max_amount: 80, direction: 'credit_receipt', can_settle: true }).settlements, []);
});

test('every refusal of the database maps to a status and a plain sentence', () => {
  for (const [code, status] of [['NO_CUTOVER_DATE', 409], ['SETTLEMENT_BEFORE_CUTOVER', 409], ['SOURCE_NOT_BEFORE_CUTOVER', 409], ['SOURCE_ALREADY_SETTLED', 409], ['NOTHING_OPEN', 409],
    ['EXCEEDS_OPEN', 409], ['OVER_SETTLED', 409], ['PERIOD_CLOSED', 409], ['IDEMPOTENCY_KEY_REUSED', 409], ['NOT_FOUND', 404], ['INVALID_AMOUNT', 400], ['REASON_REQUIRED', 400]]) {
    const mapped = mapDatabaseError({ message: `ACC:${code}` });
    assert.deepEqual([mapped.code, mapped.status], [code, status]);
    assert.doesNotMatch(mapped.message, /ACC:|acc_|erp_/);
  }
  assert.equal(mapDatabaseError({ message: 'ACC:POSTING_ACCOUNT_MISSING:receivables' }).message, 'Posting accounts are not configured (missing: receivables).');
});

/* A client that answers each call from a script and records what was asked. */
function fakeSb({ allocation = [], allocationError = null, rpc = async () => ({ data: null, error: null }) } = {}) {
  const calls = [];
  return {
    calls,
    from(table) {
      const filters = {};
      const api = { select() { return api; }, eq(c, v) { filters[c] = v; return api; }, limit: async () => { calls.push(['from', table, filters]); return { data: allocationError ? null : allocation, error: allocationError }; } };
      return api;
    },
    rpc: async (fn, args) => { calls.push(['rpc', fn, args]); return rpc(fn, args); },
  };
}

test('reversal: only a settlement of exactly this imported document is passed on to the database', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const none = fakeSb();
  await refusedAsync(reverseSettlement(none, 'invoice', '101', id, 'reason', 'actor'), 'NOT_SOURCE_SETTLEMENT', 404);
  assert.deepEqual(none.calls, [['from', 'acc_payment_allocations', { payment_id: id, source_record_type: 'sales_invoice', source_external_id: '101' }]], 'no reversal was attempted');
  await refusedAsync(reverseSettlement(fakeSb(), 'invoice', '101', "1' or '1'='1", 'reason', 'actor'), 'NOT_SOURCE_SETTLEMENT', 404);
  await refusedAsync(reverseSettlement(fakeSb(), 'invoice', '101', id, '', 'actor'), 'REASON_REQUIRED', 400);
  await refusedAsync(reverseSettlement(fakeSb({ allocationError: { message: 'connection reset' } }), 'bill', '7', id, 'reason', 'actor'), 'SERVER_ERROR', 500);

  const ok = fakeSb({ allocation: [{ payment_id: id }], rpc: async () => ({ data: { payment: { id, reversed_at: 'now' } }, error: null }) });
  const result = await reverseSettlement(ok, 'bill', '7', id, '  entered twice  ', 'actor-1');
  assert.deepEqual(result, { payment: { id, reversed_at: 'now' }, replayed: false });
  /* Second call: the payment row is checked for a voucher (v25) before the reversal (lib/nativeDocuments.js assertNotVoucherPayment). */
  assert.deepEqual(ok.calls[1], ['from', 'acc_payments', { id }]);
  assert.deepEqual(ok.calls[2], ['rpc', 'acc_reverse_payment', { p_payment: id, p_reason: 'entered twice', p_actor: 'actor-1' }]);
});

test('a database failure that is not a rule never reaches the user as raw text', async () => {
  const broken = fakeSb({ rpc: async () => ({ data: null, error: { message: 'relation "acc_payments" does not exist' } }) });
  const quiet = console.error; console.error = () => {};
  try {
    await refusedAsync(recordSettlement(broken, 'invoice', '101', { amount: '1.00' }, 'actor', 'k'), 'SERVER_ERROR', 500);
    await assert.rejects(settlementInfo(broken, 'invoice', '101'), error => { assert.equal(error.message, 'Could not complete the request.'); return true; });
  } finally { console.error = quiet; }
  const refusedByRule = fakeSb({ rpc: async () => ({ data: null, error: { message: 'ACC:EXCEEDS_OPEN' } }) });
  await refusedAsync(recordSettlement(refusedByRule, 'invoice', '101', { amount: '1.00' }, 'actor', 'k'), 'EXCEEDS_OPEN', 409);
  assert.deepEqual(refusedByRule.calls[0], ['rpc', 'acc_record_source_settlement', { p_payload: { doc_type: 'invoice', external_id: '101', amount: '1.00', date: undefined, account_key: 'bank', reference: undefined, note: undefined, idempotency_key: 'k' }, p_actor: 'actor' }]);
});
