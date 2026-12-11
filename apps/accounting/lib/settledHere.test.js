'use strict';

/* The "Settled in Alfarooque Accounting" block of an imported document (lib/settledHere.js), built from the answer of
   the settlements API (lib/sourceSettlements.js shapeInfo). Every figure is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { settledHereBlock, money } = require('./settledHere');
const { shapeInfo } = require('./sourceSettlements');

const state = (over = {}) => ({
  external_id: '101', reference: 'REF-101', party: 'Acme', record_date: '2026-10-05', currency: 'SAR', total_amount: 1150, source_paid_amount: 150, source_balance_amount: 1000,
  settled_amount: 0, open_amount: 1000, max_amount: 1000, direction: 'receipt', over_settled: false, cutover_date: '2026-12-01', can_settle: true, reason: null, settlements: [], ...over,
});
const row = (id, over = {}) => ({ id, payment_number: `RCPT-2026-0000${id}`, payment_type: 'receipt', purpose: 'payment', payment_date: '2026-12-05', amount: 100, allocated: 100, account_key: 'bank',
  reversed_at: null, reversal_reason: null, created_at: `2026-12-05T10:00:0${id}Z`, ...over });

test('a document nobody settled here has no block', () => {
  assert.equal(settledHereBlock(shapeInfo('invoice', state())), null);
  for (const nothing of [null, undefined, {}, { settlements: null }, { settlements: [] }]) assert.equal(settledHereBlock(nothing), null);
});

test('the block lists every settlement with its state and carries the open amount as the API gave it', () => {
  const info = shapeInfo('invoice', state({
    settled_amount: 250.5, open_amount: 749.5, max_amount: 749.5,
    settlements: [row(1, { amount: 400, allocated: 400, reversed_at: '2026-12-06T08:00:00Z', reversal_reason: 'entered twice' }), row(2, { amount: 250.5, allocated: 250.5, account_key: 'cash' })],
  }));
  const block = settledHereBlock(info);
  assert.deepEqual(block, {
    doc_type: 'invoice', currency: 'SAR', smartlife_paid_amount: '150.00', smartlife_balance_amount: '1000.00',
    settled_amount: '250.50', open_amount: '749.50', over_settled: false, in_force_count: 1, reversed_count: 1,
    settlements: [
      { id: 1, number: 'RCPT-2026-00001', date: '2026-12-05', kind: 'receipt', amount: '400.00', state: 'reversed', reversed_at: '2026-12-06T08:00:00Z' },
      { id: 2, number: 'RCPT-2026-00002', date: '2026-12-05', kind: 'receipt', amount: '250.50', state: 'in_force', reversed_at: null },
    ],
  });
  assert.equal(block.open_amount, info.open_amount, 'the same text the API answered, so it equals the register');
  /* SmartLife's balance minus what is in force here is the open amount: the block adds up on its own page. */
  assert.equal(money(Number(block.smartlife_balance_amount) - Number(block.settled_amount)), block.open_amount);
});

test('only reversed settlements: the block stays, with nothing in force and the open amount back at the SmartLife balance', () => {
  const block = settledHereBlock(shapeInfo('bill', state({ settlements: [row(1, { payment_type: 'payment', reversed_at: '2026-12-06T08:00:00Z' })] })));
  assert.deepEqual([block.in_force_count, block.reversed_count, block.settled_amount, block.open_amount, block.smartlife_balance_amount, block.settlements[0].kind, block.doc_type],
    [0, 1, '0.00', '1000.00', '1000.00', 'payment', 'bill']);
});

test('a credit paid out: negative open amount and settled amount keep their sign; over-settlement is flagged', () => {
  const credit = settledHereBlock(shapeInfo('invoice', state({ source_balance_amount: -200, settled_amount: -80, open_amount: -120, max_amount: 120, direction: 'credit_payout',
    settlements: [row(1, { payment_number: 'RFND-2026-00001', payment_type: 'payment', purpose: 'refund', amount: 80, allocated: -80 })] })));
  assert.deepEqual([credit.smartlife_balance_amount, credit.settled_amount, credit.open_amount, credit.settlements[0].kind, credit.settlements[0].amount],
    ['-200.00', '-80.00', '-120.00', 'credit_payout', '80.00']);
  const over = settledHereBlock(shapeInfo('invoice', state({ source_balance_amount: 50, settled_amount: 100, open_amount: -50, over_settled: true, can_settle: false, reason: 'OVER_SETTLED', settlements: [row(1)] })));
  assert.deepEqual([over.over_settled, over.open_amount], [true, '-50.00']);
});
