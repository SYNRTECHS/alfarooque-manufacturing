'use strict';
/* lib/salesOrderFlow.js: a sales order action is one so_transition call (inv-schema-v14); refusals become our own
   text; nothing writes stock, movement or invoice tables. The database behaviour itself is tested in
   apps/inventory/lib/salesOrderTransitions.db.test.js. Made-up ids only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const flow = require('./salesOrderFlow');

const ID = '11111111-1111-4111-8111-111111111111';
const USER = { sub: '22222222-2222-4222-8222-222222222222' };
const fake = result => { const calls = []; return { calls, rpc: async (fn, args) => { calls.push([fn, args]); return result; } }; };

test('each action is one so_transition call; mark-paid becomes paid; the actor is the session user', async () => {
  for (const [action, step] of Object.entries(flow.ACTIONS)) {
    const sb = fake({ data: { id: ID, status: 'X' }, error: null });
    assert.deepEqual(await flow.transition(sb, ID, action, USER), { id: ID, status: 'X' });
    assert.deepEqual(sb.calls, [['so_transition', { p_id: ID, p_action: step, p_actor: USER.sub }]]);
  }
  assert.equal(flow.ACTIONS['mark-paid'], 'paid');
});

test('unknown actions and ids are refused before the database', async () => {
  const sb = fake({ data: null, error: null });
  await assert.rejects(flow.transition(sb, ID, 'explode', USER), e => e.status === 400);
  await assert.rejects(flow.transition(sb, 'not-a-uuid', 'reserve', USER), e => e.status === 404);
  assert.equal(sb.calls.length, 0);
});

test('database refusals become our text (SO, INV, ACC codes); other errors a generic 500 without database text', async () => {
  const short = fake({ data: null, error: { code: 'P0001', message: 'INV:INSUFFICIENT_AVAILABLE', details: '{"item":"x"}' } });
  await assert.rejects(flow.transition(short, ID, 'reserve', USER), e => e.status === 409 && /available stock/.test(e.message));
  const draft = fake({ data: null, error: { code: 'P0001', message: 'SO:INVOICE_DRAFT_OPEN', details: 'INV-0007' } });
  await assert.rejects(flow.transition(draft, ID, 'cancel', USER), e => e.status === 409 && /INV-0007/.test(e.message));
  const spoof = fake({ data: null, error: { code: '22007', message: 'invalid input syntax for type date: "SO:WRONG_STATUS"' } });
  const original = console.error; console.error = () => {};
  try {
    await assert.rejects(flow.transition(spoof, ID, 'reserve', USER), e => e.status === 500 && !/syntax|date/.test(e.message));
  } finally { console.error = original; }
});

test('the route writes no stock, movement or invoice table directly (it may read the linked invoice)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'api', 'sales-orders', '[id]', 'route.js'), 'utf8');
  assert.doesNotMatch(src, /from\('(inv_stock|inv_stock_movements|inv_stock_reservations|inv_products|inv_materials|acc_invoice_lines)'\)/);
  assert.doesNotMatch(src, /from\('acc_invoices'\)\.(update|insert|upsert|delete)/);
  assert.match(src, /flow\.transition\(sb, params\.id, action, session\)/);
});
