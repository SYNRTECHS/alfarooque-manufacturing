'use strict';

/* The application layer of the stock documents: what is refused before the database is asked, what is sent to the
   v13 functions, and how their refusals become answers. The stock rules themselves (transactions, locks, reserved
   stock, idempotent replay, purchase order checks) are proved against a real Postgres in
   lib/stockTransactions.db.test.js; here the database functions are stand-ins that record the call, on top of the
   schema-checked stand-in database (lib/invTestkit.js) for the supplier reference row. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { strictDb } = require('./invTestkit');
const docs = require('./stockDocuments');
const { refusal, idempotencyKeyOf, callInv } = require('./stockTransactions');

const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const WH1 = U(1), WH2 = U(2), P1 = U(11), M1 = U(21), SUP_LOCAL = U(31), SUP_SHARED = U(32), SUP_GONE = U(33), USER = U(99);
const session = { sub: USER, role: 'admin' };
const silence = async fn => { const original = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = original; } };

/* Every v13 function answers with what it was given, or with the error a test queues. */
function db(errors = {}) {
  const calls = [];
  const handler = name => args => {
    calls.push({ name, args });
    if (errors[name]) throw errors[name];
    return { replayed: false, echo: args, reservation: { id: U(70) }, adjustment: { id: U(71) }, qty_on_hand: 5 };
  };
  const names = ['inv_post_adjustment', 'inv_post_goods_receipt', 'inv_delete_goods_receipt', 'inv_post_goods_issue', 'inv_post_transfer', 'inv_create_reservation', 'inv_settle_reservation'];
  const sb = strictDb({
    inv_warehouses: [{ id: WH1, name: 'Main store' }, { id: WH2, name: 'Site store' }],
    inv_products: [{ id: P1, name: 'Hinge 4 inch', sku: 'H-4' }],
    inv_materials: [{ id: M1, name: 'MDF 18mm' }],
    inv_suppliers: [{ id: SUP_LOCAL, name: 'Local hardware' }],
    qt_suppliers: [{ id: SUP_SHARED, name: 'Shared supplier Co', vat_number: '300000000000003' }, { id: SUP_GONE, name: 'Removed Co', deleted_at: '2026-01-01T00:00:00Z' }],
  }, { rpc: Object.fromEntries(names.map(n => [n, handler(n)])) });
  sb.calls = calls;
  return sb;
}
const dbError = (message, details = null) => Object.assign(new Error(message), { code: 'P0001', details });

test('adjustment: request shape is checked before the database; the payload sent is normalised; cost left empty is sent as none', async () => {
  const sb = db();
  const cases = [
    [{ product_id: P1, qty_adjustment: 1 }, 'Warehouse is required.'],
    [{ warehouse_id: WH1, qty_adjustment: 1 }, 'Product or material is required.'],
    [{ warehouse_id: WH1, product_id: P1 }, 'Adjustment quantity is required.'],
    [{ warehouse_id: WH1, product_id: P1, qty_adjustment: 0 }, 'Adjustment quantity is required.'],
    [{ warehouse_id: WH1, product_id: P1, qty_adjustment: 2, cost: -1 }, 'Unit cost cannot be negative.'],
    [{ warehouse_id: '1', product_id: P1, qty_adjustment: 2 }, /Add it under Warehouses first/],
    [{ warehouse_id: WH1, product_id: '4711', qty_adjustment: 2 }, /not in the Inventory item master/],
    [{ warehouse_id: WH1, product_id: P1, material_id: M1, qty_adjustment: 2 }, 'A line cannot be both a product and a material.'],
  ];
  for (const [body, message] of cases) {
    const r = await docs.postAdjustment(sb, session, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    if (message instanceof RegExp) assert.match(r.body.error, message); else assert.equal(r.body.error, message);
  }
  assert.equal(sb.calls.length, 0);
  assert.equal(sb.writes.length, 0);

  const r = await docs.postAdjustment(sb, session, { warehouse_id: WH1, product_id: P1, qty_adjustment: '3.123456', reference: ' OPEN ', notes: '' }, { idempotencyKey: 'key-00000001' });
  assert.deepEqual([r.status, r.body.ok, r.body.qty_on_hand], [200, true, 5]);
  assert.deepEqual(sb.calls[0], { name: 'inv_post_adjustment', args: {
    p_payload: { warehouse_id: WH1, product_id: P1, material_id: null, qty_adjustment: 3.1235, cost: null, location_id: null, reference: 'OPEN', notes: null },
    p_actor: USER, p_idempotency_key: 'key-00000001' } });
});

test('goods receipt: a supplier of the shared master gets its reference row; a removed one (item 18) and unknown ones are refused before the database', async () => {
  const sb = db();
  const line = [{ product_id: P1, qty_received: 2, unit_cost: '1.5', location_id: '', po_item_id: '' }];
  const r = await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_SHARED, warehouse_id: WH1, items: line, receipt_date: '2026-12-10' }, { idempotencyKey: 'gr-00000001' });
  assert.equal(r.status, 201, r.body.error);
  assert.equal(sb.tables.inv_suppliers.find(s => s.id === SUP_SHARED).name, 'Shared supplier Co');
  assert.deepEqual(sb.calls[0].args.p_payload, {
    supplier_id: SUP_SHARED, warehouse_id: WH1, po_id: null, gr_number: null, receipt_date: '2026-12-10', delivery_note: null, invoice_number: null, notes: null,
    items: [{ product_id: P1, material_id: null, qty_received: 2, unit_cost: 1.5 }],
  });
  assert.equal(sb.calls[0].args.p_idempotency_key, 'gr-00000001');

  const gone = await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_GONE, warehouse_id: WH1, items: line });
  assert.deepEqual([gone.status, gone.body.error], [400, 'This supplier was removed from the shared supplier master and cannot be used.']);
  assert.equal((await docs.postGoodsReceipt(sb, session, { supplier_id: U(404), warehouse_id: WH1, items: line })).body.error, 'Supplier not found.');
  assert.equal((await docs.postGoodsReceipt(sb, session, { warehouse_id: WH1, items: line })).body.error, 'Supplier is required.');
  assert.equal((await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_LOCAL, items: line })).body.error, 'Warehouse is required.');
  assert.equal((await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_LOCAL, warehouse_id: WH1, items: [] })).body.error, 'At least one item is required.');
  assert.equal((await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_LOCAL, warehouse_id: WH1, items: [{ product_id: P1, qty_received: 0 }] })).body.error, 'Each item needs a positive quantity.');
  assert.equal((await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_LOCAL, warehouse_id: WH1, items: [{ product_id: P1, qty_received: 1, po_item_id: U(5) }] })).status, 400);   // a PO line without the PO
  assert.equal(sb.calls.length, 1);
});

test('a removed shared supplier cannot be revived through the reference row Inventory kept for it (item 18)', async () => {
  const sb = db();
  sb.tables.inv_suppliers.push({ ...sb.tables.inv_suppliers[0], id: SUP_GONE, name: 'Removed Co' });   // the reference row from before the removal
  const r = await docs.postGoodsReceipt(sb, session, { supplier_id: SUP_GONE, warehouse_id: WH1, items: [{ product_id: P1, qty_received: 1 }] });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /removed from the shared supplier master/);
  assert.equal(sb.calls.length, 0);
});

test('issue, transfer, reservation and settle: shape checks first, then one call each', async () => {
  const sb = db();
  assert.equal((await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, reference_type: 'customer', items: [{ product_id: P1, qty_issued: 1 }] })).body.error, 'Unknown reference type.');
  assert.equal((await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, reference_id: 'SO-1', items: [{ product_id: P1, qty_issued: 1 }] })).body.error, 'Unknown reference.');
  assert.equal((await docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH1, items: [{ product_id: P1, qty: 1 }] })).body.error, 'Source and destination warehouses must differ.');
  assert.equal((await docs.postTransfer(sb, session, { to_warehouse_id: WH1, items: [{ product_id: P1, qty: 1 }] })).body.error, 'Source warehouse is required.');
  assert.equal((await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: -1 })).body.error, 'Reservation quantity must be positive.');
  assert.equal((await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 1, reference_type: 'x' })).body.error, 'Unknown reference type.');
  assert.equal((await docs.settleReservation(sb, session, U(70), 'steal')).body.error, 'action must be release or fulfill.');
  assert.equal((await docs.settleReservation(sb, session, 'abc', 'release')).status, 404);
  assert.equal(sb.calls.length, 0);

  assert.equal((await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ material_id: M1, qty_issued: 2 }] })).status, 201);
  assert.equal((await docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH2, items: [{ product_id: P1, qty: 1, unit_cost: 99 }] })).status, 201);
  assert.equal((await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 1 })).status, 201);
  assert.equal((await docs.settleReservation(sb, session, U(70), 'fulfill')).status, 200);
  assert.deepEqual(sb.calls.map(c => c.name), ['inv_post_goods_issue', 'inv_post_transfer', 'inv_create_reservation', 'inv_settle_reservation']);
  assert.deepEqual(sb.calls[1].args.p_payload.items, [{ product_id: P1, material_id: null, qty: 1 }]);   // a transfer moves at the source cost, a sent cost is not used
  assert.deepEqual(sb.calls[3].args, { p_id: U(70), p_action: 'fulfill', p_actor: USER });
});

test('refusals of the database become safe answers: INV codes to 400/404/409 with our text, anything else to the generic message', async () => {
  const sb = db({
    inv_post_goods_issue: dbError('INV:INSUFFICIENT_AVAILABLE', JSON.stringify({ item: 'Hinge 4 inch', available: 2, requested: 3 })),
    inv_delete_goods_receipt: dbError('INV:NOT_FOUND'),
    inv_settle_reservation: dbError('INV:NOT_ACTIVE', '{"status":"fulfilled"}'),
    inv_post_transfer: Object.assign(new Error('relation "inv_stock" violates check constraint at line 12 of inv_stock_apply'), { code: 'XX000' }),
  });
  const issue = await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ product_id: P1, qty_issued: 3 }] });
  assert.deepEqual([issue.status, issue.body.error, issue.body.code], [409, 'Insufficient available stock for Hinge 4 inch (available: 2). Reserved stock cannot be used.', 'INSUFFICIENT_AVAILABLE']);
  assert.deepEqual((await docs.deleteGoodsReceipt(sb, session, U(5))), { status: 404, body: { error: 'Goods receipt not found.', code: 'NOT_FOUND' } });
  assert.equal((await docs.settleReservation(sb, session, U(70), 'release')).status, 409);
  const hidden = await silence(() => docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH2, items: [{ product_id: P1, qty: 1 }] }));
  assert.deepEqual(hidden, { status: 500, body: { error: 'Could not create transfer.' } });

  assert.deepEqual(refusal('x', { code: '23505', message: 'duplicate key value violates unique constraint "inv_goods_receipts_gr_number_key"' }, 'Fallback.'), { status: 409, body: { error: 'This record already exists.' } });
  assert.deepEqual(await silence(() => refusal('x', { code: '42883', message: 'function inv_post_x does not exist' }, 'Fallback.')), { status: 500, body: { error: 'Fallback.' } });
  const thrown = await silence(() => callInv({ rpc: async () => { throw new Error('fetch failed'); } }, 'x', 'inv_post_x', {}, 'Fallback.'));
  assert.deepEqual(thrown.response, { status: 500, body: { error: 'Fallback.' } });
});

test('Idempotency-Key: header first, then body; required (Codex inv-2 item 3); malformed is a 400', () => {
  const req = header => ({ headers: { get: name => (name === 'idempotency-key' ? header : null) } });
  assert.deepEqual(idempotencyKeyOf(req('3f2a9c1e-1111-4222-8333-444455556666'), { idempotency_key: 'body-key-0001' }), { key: '3f2a9c1e-1111-4222-8333-444455556666' });
  assert.deepEqual(idempotencyKeyOf(req(null), { idempotency_key: 'body-key-0001' }), { key: 'body-key-0001' });
  const missing = idempotencyKeyOf(req(null), {});
  assert.deepEqual([missing.key, missing.response.status, missing.response.body.code], [undefined, 400, 'KEY_REQUIRED']);
  assert.equal(idempotencyKeyOf(req('   '), { idempotency_key: '' }).response.status, 400);
  assert.equal(idempotencyKeyOf(req('short'), {}).response.status, 400);
  assert.equal(idempotencyKeyOf(req("x'; drop table inv_stock;--"), {}).response.status, 400);
});
