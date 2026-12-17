'use strict';

/* The stock documents against a real Postgres (PGlite, in process) with inv-schema v01, v03, v11, v12 and v13 applied
   (lib/invPgTestkit.js says why those). The application functions (lib/stockDocuments.js, lib/purchasing.js) are
   called exactly as the routes call them, with a Supabase-shaped client whose rpc() runs the v13 functions; so each
   test covers the database rule AND the answer the user gets. Each test names the defect of the 2026-12-17 Codex
   review it proves fixed.

   What these tests cannot show: concurrency. PGlite is one connection, so two transactions never overlap here. The
   lost-update fixes (items 2 and 10) rest on SELECT ... FOR UPDATE of the inv_stock / reservation / purchase order row
   inside each function, which these tests exercise but cannot race. A two-connection test needs a real Postgres
   server; none is available to this test suite. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, invDb, closeAll, pgClient, read } = require('./invPgTestkit');
const docs = require('./stockDocuments');
const po = require('./purchasing');

const skip = PGlite ? false : 'PGlite (@electric-sql/pglite) is not installed in apps/inventory or apps/accounting';
const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const WH1 = U(1), WH2 = U(2), WH_OFF = U(3), LOC1 = U(5), LOC2 = U(6), P1 = U(11), P2 = U(12), M1 = U(21), SUP = U(31), SUP2 = U(32), USER = U(99);
const session = { sub: USER, role: 'admin' };
const silence = async fn => { const original = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = original; } };

test.after(closeAll);

async function setup() {
  const db = await invDb();
  await db.exec(`
    insert into platform_users (id, email) values ('${USER}', 'tester@example.invalid');
    insert into inv_warehouses (id, name) values ('${WH1}', 'Main store'), ('${WH2}', 'Site store');
    insert into inv_warehouses (id, name, is_active) values ('${WH_OFF}', 'Closed store', false);
    insert into inv_locations (id, warehouse_id, name) values ('${LOC1}', '${WH1}', 'Bin 1'), ('${LOC2}', '${WH2}', 'Bin 2');
    insert into inv_products (id, name, sku) values ('${P1}', 'Hinge 4 inch', 'H-4'), ('${P2}', 'Door closer', 'DC-1');
    insert into inv_materials (id, name, material_code) values ('${M1}', 'MDF 18mm', 'MDF-18');
    insert into inv_suppliers (id, name) values ('${SUP}', 'Local hardware'), ('${SUP2}', 'Other supplier');`);
  return { db, sb: pgClient(db) };
}
const rows = async (db, sql, params) => (await db.query(sql, params)).rows;
async function stock(db, item, wh = WH1) {
  const [r] = await rows(db, 'select qty_on_hand, qty_reserved, avg_cost, last_cost from inv_stock where warehouse_id = $1 and (product_id = $2 or material_id = $2)', [wh, item]);
  return r ? { onHand: Number(r.qty_on_hand), reserved: Number(r.qty_reserved), avg: Number(r.avg_cost), last: r.last_cost === null ? null : Number(r.last_cost) } : null;
}
const total = async (db, item) => Number((await rows(db, 'select qty_on_hand from inv_products where id = $1 union all select qty_on_hand from inv_materials where id = $1', [item]))[0].qty_on_hand);
const count = async (db, table, where = 'true', params = []) => Number((await rows(db, `select count(*)::int n from ${table} where ${where}`, params))[0].n);
const adjust = (sb, item, qty, over = {}, key = null) => docs.postAdjustment(sb, session, { warehouse_id: WH1, product_id: item, qty_adjustment: qty, ...over }, { idempotencyKey: key });
const receive = (sb, items, over = {}, key = null) => docs.postGoodsReceipt(sb, session, { supplier_id: SUP, warehouse_id: WH1, items, ...over }, { idempotencyKey: key });

/* Failure injection: a trigger that fails one kind of movement insert, so a failure can be placed after the stock row
   was already updated inside the same function. */
async function failMovements(db, condition) {
  await db.exec(`
    create or replace function test_fail_movement() returns trigger language plpgsql as $$
    begin if ${condition} then raise exception 'injected failure'; end if; return new; end $$;
    drop trigger if exists test_fail_movement on inv_stock_movements;
    create trigger test_fail_movement before insert on inv_stock_movements for each row execute function test_fail_movement();`);
}

/* ── Items 1 and 7: adjustment ───────────────────────────────────────────── */

test('adjustment: stock row, movement and the denormalised total agree; a removal larger than the stock is refused (409) with nothing written', { skip }, async () => {
  const { db, sb } = await setup();
  const r = await adjust(sb, P1, 12, { cost: 3.5, reference: 'OPENING', location_id: LOC1 });
  assert.equal(r.status, 200, r.body.error);
  assert.deepEqual([r.body.ok, r.body.qty_on_hand, r.body.replayed], [true, 12, false]);
  assert.deepEqual(await stock(db, P1), { onHand: 12, reserved: 0, avg: 3.5, last: 3.5 });
  assert.equal(await total(db, P1), 12);
  const [m] = await rows(db, 'select movement_type, qty::float8 qty, unit_cost::float8 cost, reference, reference_type, reference_id, created_by, location_id from inv_stock_movements');
  assert.deepEqual([m.movement_type, m.qty, m.cost, m.reference, m.reference_type, m.reference_id, m.created_by, m.location_id],
    ['adjustment_in', 12, 3.5, 'OPENING', 'stock_adjustment', r.body.adjustment.id, USER, LOC1]);

  const out = await adjust(sb, P1, -20);
  assert.deepEqual([out.status, out.body.error], [409, 'Cannot remove 20: only 12 on hand in this warehouse.']);
  assert.equal((await stock(db, P1)).onHand, 12);
  assert.equal(await count(db, 'inv_stock_movements'), 1);
  assert.equal(await count(db, 'inv_stock_adjustments'), 1);
  assert.equal((await adjust(sb, P1, 5, { warehouse_id: WH_OFF })).body.error, 'This warehouse is inactive.');
  assert.equal((await adjust(sb, P1, 5, { location_id: LOC2 })).body.error, 'The storage location is not a location of this warehouse.');
  assert.match((await adjust(sb, U(404), 5)).body.error, /not in the Inventory item master/);
});

test('item 1: a failure after the stock row was updated (the movement insert) rolls the whole adjustment back', { skip }, async () => {
  const { db, sb } = await setup();
  await adjust(sb, P1, 10);
  await failMovements(db, "new.reference = 'BOOM'");
  const r = await silence(() => adjust(sb, P1, 5, { reference: 'BOOM' }));
  assert.deepEqual([r.status, r.body.error], [500, 'Could not save the adjustment.']);
  assert.doesNotMatch(JSON.stringify(r.body), /injected|INV:|inv_/);                      // no database text reaches the client
  assert.equal((await stock(db, P1)).onHand, 10);
  assert.equal(await total(db, P1), 10);
  assert.equal(await count(db, 'inv_stock_movements'), 1);
  assert.equal(await count(db, 'inv_stock_adjustments'), 1);
});

test('item 7: an adjustment retried with the same idempotency key returns the first one and moves nothing', { skip }, async () => {
  const { db, sb } = await setup();
  const first = await adjust(sb, P1, 7, {}, 'adj-key-0001');
  const again = await adjust(sb, P1, 7, {}, 'adj-key-0001');
  assert.deepEqual([again.status, again.body.replayed, again.body.adjustment.id, again.body.qty_on_hand], [200, true, first.body.adjustment.id, 7]);
  assert.equal((await stock(db, P1)).onHand, 7);
  assert.equal(await count(db, 'inv_stock_movements'), 1);
  assert.equal((await adjust(sb, P1, 7, {}, 'adj-key-0002')).body.qty_on_hand, 14);        // another key is another document
});

/* ── Item 3: reserved stock ──────────────────────────────────────────────── */

test('item 3: reserved stock cannot be taken by an adjustment out, a goods issue or a receipt deletion; after release it can', { skip }, async () => {
  const { db, sb } = await setup();
  const gr = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }]);
  assert.equal(gr.status, 201, gr.body.error);
  const hold = await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 8, reference_label: 'SO-1' });
  assert.equal(hold.status, 201, hold.body.error);
  assert.deepEqual(await stock(db, P1), { onHand: 10, reserved: 8, avg: 2, last: 2 });

  const adj = await adjust(sb, P1, -3);
  assert.deepEqual([adj.status, adj.body.error], [409, 'Cannot remove 3: only 2 is available in this warehouse (the rest is reserved).']);
  const issue = await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ product_id: P1, qty_issued: 3 }] });
  assert.deepEqual([issue.status, issue.body.error], [409, 'Insufficient available stock for Hinge 4 inch (available: 2). Reserved stock cannot be used.']);
  const del = await docs.deleteGoodsReceipt(sb, session, gr.body.receipt.id);
  assert.equal(del.status, 409);
  assert.match(del.body.error, /cannot be deleted: Hinge 4 inch has only 2 available; the rest is reserved/);
  assert.deepEqual(await stock(db, P1), { onHand: 10, reserved: 8, avg: 2, last: 2 });
  assert.equal(await count(db, 'inv_goods_receipts'), 1);

  assert.equal((await adjust(sb, P1, -2)).status, 200);                                     // exactly the free part is fine
  assert.equal((await docs.settleReservation(sb, session, hold.body.reservation.id, 'release')).status, 200);
  assert.equal((await adjust(sb, P1, -8)).status, 200);
  assert.deepEqual(await stock(db, P1), { onHand: 0, reserved: 0, avg: 2, last: 2 });
});

/* ── Items 4 and 7: transfer ─────────────────────────────────────────────── */

test('transfer: source down, destination up at the source average cost, two movements, product total unchanged', { skip }, async () => {
  const { db, sb } = await setup();
  await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 4 }]);
  await docs.postGoodsReceipt(sb, session, { supplier_id: SUP, warehouse_id: WH2, items: [{ product_id: P1, qty_received: 10, unit_cost: 1 }] });
  const t = await docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH2, transfer_number: 'TR-1', items: [{ product_id: P1, qty: 6 }] });
  assert.equal(t.status, 201, t.body.error);
  assert.deepEqual([t.body.transfer.transfer_number, t.body.transfer.items.length], ['TR-1', 1]);
  assert.deepEqual([(await stock(db, P1, WH1)).onHand, (await stock(db, P1, WH2)).onHand, (await stock(db, P1, WH2)).avg], [4, 16, 2.125]);   // (10*1 + 6*4) / 16
  assert.equal(await total(db, P1), 20);
  const legs = await rows(db, "select movement_type, unit_cost::float8 c from inv_stock_movements where reference_type = 'stock_transfer' order by movement_type");
  assert.deepEqual(legs.map(l => [l.movement_type, l.c]), [['transfer_in', 4], ['transfer_out', 4]]);
  assert.equal((await docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH1, items: [{ product_id: P1, qty: 1 }] })).status, 400);
  assert.equal((await docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH2, items: [{ product_id: P1, qty: 5 }] })).status, 409);
});

test('item 4: when the destination leg fails, the source leg is rolled back too: no stock is lost, no transfer is saved', { skip }, async () => {
  const { db, sb } = await setup();
  await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 4 }, { product_id: P2, qty_received: 5, unit_cost: 9 }]);
  await failMovements(db, "new.movement_type = 'transfer_in' and new.product_id = '" + P2 + "'");
  const t = await silence(() => docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH2, items: [{ product_id: P1, qty: 6 }, { product_id: P2, qty: 2 }] }));
  assert.deepEqual([t.status, t.body.error], [500, 'Could not create transfer.']);
  assert.deepEqual([(await stock(db, P1, WH1)).onHand, (await stock(db, P2, WH1)).onHand], [10, 5]);
  assert.equal(await stock(db, P1, WH2), null);                                              // the row the first line created is gone as well
  assert.deepEqual([await total(db, P1), await total(db, P2)], [10, 5]);
  assert.equal(await count(db, 'inv_stock_transfers'), 0);
  assert.equal(await count(db, 'inv_stock_movements', "reference_type = 'stock_transfer'"), 0);
});

/* ── Items 5, 6 and 7: goods receipt ─────────────────────────────────────── */

test('goods receipt: header, lines, stock with weighted average cost, movements, totals; a second receipt averages the cost', { skip }, async () => {
  const { db, sb } = await setup();
  const r = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2, location_id: LOC1 }, { material_id: M1, qty_received: 4, unit_cost: 50 }], { gr_number: 'GR-1', invoice_number: 'INV-9' });
  assert.equal(r.status, 201, r.body.error);
  assert.deepEqual([r.body.receipt.gr_number, r.body.receipt.received_by, r.body.receipt.items.length, r.body.replayed], ['GR-1', USER, 2, false]);
  await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 4 }]);
  assert.deepEqual(await stock(db, P1), { onHand: 20, reserved: 0, avg: 3, last: 4 });
  assert.deepEqual([await total(db, P1), await total(db, M1)], [20, 4]);
  assert.equal(await count(db, 'inv_stock_movements', "movement_type = 'receipt'"), 3);
  assert.equal((await receive(sb, [{ product_id: P1, qty_received: 1 }], { gr_number: 'GR-1' })).status, 409);   // number used
  assert.equal((await receive(sb, [{ product_id: P1, qty_received: 1 }], { supplier_id: U(404) })).body.error, 'Supplier not found.');
});

test('item 6: a receipt with one bad line posts nothing at all (no header, no line, no stock), so no half-posted receipt can exist', { skip }, async () => {
  const { db, sb } = await setup();
  const r = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }, { product_id: U(404), qty_received: 1 }]);
  assert.equal(r.status, 400);
  assert.match(r.body.error, /not in the Inventory item master/);
  assert.deepEqual([await count(db, 'inv_goods_receipts'), await count(db, 'inv_goods_receipt_items'), await count(db, 'inv_stock_movements'), await total(db, P1)], [0, 0, 0, 0]);
  /* a failure on the LAST stock write of the receipt: the earlier lines are rolled back with it */
  await failMovements(db, "new.material_id is not null");
  const late = await silence(() => receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }, { material_id: M1, qty_received: 2 }]));
  assert.equal(late.status, 500);
  assert.deepEqual([await count(db, 'inv_goods_receipts'), await count(db, 'inv_stock'), await total(db, P1)], [0, 0, 0]);
});

test('item 5: deleting a receipt takes its stock out once; a second delete (retry, double click) is 404 and moves nothing', { skip }, async () => {
  const { db, sb } = await setup();
  await adjust(sb, P1, 3);
  const r = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }]);
  const id = r.body.receipt.id;
  assert.deepEqual(await docs.deleteGoodsReceipt(sb, session, id), { status: 200, body: { ok: true } });
  const again = await docs.deleteGoodsReceipt(sb, session, id);
  assert.deepEqual([again.status, again.body.error], [404, 'Goods receipt not found.']);
  assert.equal((await stock(db, P1)).onHand, 3);
  assert.equal(await total(db, P1), 3);
  assert.equal(await count(db, 'inv_stock_movements', "reference_type = 'goods_receipt_deleted'"), 1);
  assert.deepEqual([await count(db, 'inv_goods_receipts'), await count(db, 'inv_goods_receipt_items')], [0, 0]);
  assert.equal((await docs.deleteGoodsReceipt(sb, session, 'x')).status, 404);
});

test('a receipt whose stock has already left the warehouse cannot be deleted', { skip }, async () => {
  const { db, sb } = await setup();
  const r = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }]);
  await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ product_id: P1, qty_issued: 4 }] });
  const del = await docs.deleteGoodsReceipt(sb, session, r.body.receipt.id);
  assert.equal(del.status, 409);
  assert.match(del.body.error, /only 6 of Hinge 4 inch is still on hand/);
  assert.equal((await stock(db, P1)).onHand, 6);
});

test('item 7: receipt, issue, transfer and reservation retried with the same key return the first document and move nothing; the key of a deleted receipt is refused', { skip }, async () => {
  const { db, sb } = await setup();
  const items = [{ product_id: P1, qty_received: 10, unit_cost: 2 }];
  const first = await receive(sb, items, {}, 'gr-key-0001');
  const second = await receive(sb, items, {}, 'gr-key-0001');
  assert.deepEqual([second.status, second.body.replayed, second.body.receipt.id], [200, true, first.body.receipt.id]);
  assert.equal((await stock(db, P1)).onHand, 10);

  const issue = { warehouse_id: WH1, items: [{ product_id: P1, qty_issued: 2 }] };
  const gi1 = await docs.postGoodsIssue(sb, session, issue, { idempotencyKey: 'gi-key-0001' });
  const gi2 = await docs.postGoodsIssue(sb, session, issue, { idempotencyKey: 'gi-key-0001' });
  assert.deepEqual([gi1.status, gi2.status, gi2.body.issue.id], [201, 200, gi1.body.issue.id]);
  const transfer = { from_warehouse_id: WH1, to_warehouse_id: WH2, items: [{ product_id: P1, qty: 3 }] };
  const t1 = await docs.postTransfer(sb, session, transfer, { idempotencyKey: 'tr-key-0001' });
  const t2 = await docs.postTransfer(sb, session, transfer, { idempotencyKey: 'tr-key-0001' });
  assert.deepEqual([t1.status, t2.status, t2.body.transfer.id], [201, 200, t1.body.transfer.id]);
  const hold = { warehouse_id: WH1, product_id: P1, qty: 1 };
  const h1 = await docs.createReservation(sb, session, hold, { idempotencyKey: 'rs-key-0001' });
  const h2 = await docs.createReservation(sb, session, hold, { idempotencyKey: 'rs-key-0001' });
  assert.deepEqual([h1.status, h2.status, h2.body.reservation.id], [201, 200, h1.body.reservation.id]);
  assert.deepEqual([(await stock(db, P1, WH1)).onHand, (await stock(db, P1, WH1)).reserved, (await stock(db, P1, WH2)).onHand], [5, 1, 3]);
  assert.equal(await count(db, 'inv_stock_movements'), 4);                                  // receipt, issue, two transfer legs

  const gone = await receive(sb, [{ product_id: P2, qty_received: 1 }], {}, 'gr-key-0002');
  await docs.deleteGoodsReceipt(sb, session, gone.body.receipt.id);
  const late = await receive(sb, [{ product_id: P2, qty_received: 1 }], {}, 'gr-key-0002');
  assert.equal(late.status, 409);
  assert.match(late.body.error, /posted and has since been deleted/);
  assert.equal(await total(db, P2), 0);
});

/* ── Items 10 and 11: reservations ───────────────────────────────────────── */

test('item 10: a second hold beyond what is available is refused (the hold and the check are one locked statement)', { skip }, async () => {
  const { db, sb } = await setup();
  await adjust(sb, P1, 5);
  assert.equal((await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 3 })).status, 201);
  const second = await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 3 });
  assert.deepEqual([second.status, second.body.error], [409, 'Insufficient available stock for Hinge 4 inch (available: 2). Reserved stock cannot be used.']);
  assert.equal(await count(db, 'inv_stock_reservations'), 1);
  assert.equal((await stock(db, P1)).reserved, 3);
  assert.equal((await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P2, qty: 1 })).status, 409);   // nothing on hand at all
  assert.equal(await stock(db, P2), null);                                                   // and no empty stock row is left behind
});

test('item 11: fulfil moves stock and status together; a failure leaves the reservation active and the stock untouched; a repeat is a replay', { skip }, async () => {
  const { db, sb } = await setup();
  await adjust(sb, P1, 10, { cost: 2 });
  const hold = (await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 4, reference_label: 'SO-7' })).body.reservation;

  await failMovements(db, "new.reference_type = 'reservation_fulfilled'");
  const failed = await silence(() => docs.settleReservation(sb, session, hold.id, 'fulfill'));
  assert.equal(failed.status, 500);
  assert.equal((await rows(db, 'select status from inv_stock_reservations where id = $1', [hold.id]))[0].status, 'active');
  assert.deepEqual(await stock(db, P1), { onHand: 10, reserved: 4, avg: 2, last: 2 });
  await db.exec('drop trigger test_fail_movement on inv_stock_movements');

  const done = await docs.settleReservation(sb, session, hold.id, 'fulfill');
  assert.deepEqual([done.status, done.body.replayed, done.body.reservation.status], [200, false, 'fulfilled']);
  assert.deepEqual(await stock(db, P1), { onHand: 6, reserved: 0, avg: 2, last: 2 });
  assert.equal(await total(db, P1), 6);
  const [m] = await rows(db, "select movement_type, qty::float8 q, reference from inv_stock_movements where reference_type = 'reservation_fulfilled'");
  assert.deepEqual([m.movement_type, m.q, m.reference], ['issue', 4, 'SO-7']);

  const repeat = await docs.settleReservation(sb, session, hold.id, 'fulfill');
  assert.deepEqual([repeat.status, repeat.body.replayed], [200, true]);
  assert.equal((await stock(db, P1)).onHand, 6);
  const release = await docs.settleReservation(sb, session, hold.id, 'release');
  assert.deepEqual([release.status, release.body.error], [409, 'Reservation is not active.']);
  assert.equal((await docs.settleReservation(sb, session, U(404), 'release')).status, 404);
  assert.equal((await docs.settleReservation(sb, session, hold.id, 'steal')).status, 400);
});

/* ── Items 12, 13, 14 and 15: purchase orders ────────────────────────────── */

async function orderedPo(sb, items = [{ product_id: P1, qty_ordered: 10, unit_cost: 2 }, { material_id: M1, qty_ordered: 3, unit_cost: 50 }]) {
  const made = await po.createPurchaseOrder(sb, session, { supplier_id: SUP, items });
  assert.equal(made.status, 201, made.body.error);
  /* lines saved in one statement share created_at; put the product line first, as entered */
  return { ...made.body.order, items: [...made.body.order.items].sort((x, y) => (x.product_id ? 0 : 1) - (y.product_id ? 0 : 1)) };
}
const send = (sb, id) => po.updatePurchaseOrder(sb, session, id, { action: 'send' }, { canApprove: true });

test('items 12 and 13: a receipt against a purchase order must match its status, supplier, lines and items', { skip }, async () => {
  const { db, sb } = await setup();
  const order = await orderedPo(sb);
  const [l1, l2] = order.items;
  const line1 = { product_id: P1, qty_received: 4, unit_cost: 2, po_item_id: l1.id };
  const against = (items, over = {}) => receive(sb, items, { po_id: order.id, ...over });

  let r = await against([line1]);                                                             // still pending
  assert.deepEqual([r.status, r.body.error], [409, 'Goods can be received only against an ordered or partially received purchase order (this one is pending).']);
  await send(sb, order.id);
  r = await against([line1], { supplier_id: SUP2 });
  assert.deepEqual([r.status, r.body.error], [400, 'The supplier must be the supplier of the purchase order.']);
  r = await against([{ product_id: P1, qty_received: 4 }]);
  assert.deepEqual([r.status, r.body.error], [400, 'A receipt against a purchase order must name, on every line, the order line it receives.']);
  r = await against([{ product_id: P2, qty_received: 4, po_item_id: l1.id }]);
  assert.deepEqual([r.status, r.body.error], [400, 'A line\'s item is not the item of the purchase order line it receives.']);
  r = await against([{ material_id: M1, qty_received: 1, po_item_id: l2.id }, { product_id: P1, qty_received: 1, po_item_id: l2.id }]);
  assert.equal(r.status, 400);
  const other = await orderedPo(sb, [{ product_id: P1, qty_ordered: 1 }]);
  r = await against([{ product_id: P1, qty_received: 1, po_item_id: other.items[0].id }]);
  assert.deepEqual([r.status, r.body.error], [400, 'A line refers to a purchase order line that does not belong to this purchase order.']);
  r = await receive(sb, [{ product_id: P1, qty_received: 1, po_item_id: l1.id }]);            // a PO line without the PO
  assert.equal(r.status, 400);
  assert.deepEqual([await count(db, 'inv_goods_receipts'), await total(db, P1)], [0, 0]);

  await po.updatePurchaseOrder(sb, session, other.id, { action: 'cancel' }, { canApprove: true });
  r = await receive(sb, [{ product_id: P1, qty_received: 1, po_item_id: other.items[0].id }], { po_id: other.id });
  assert.deepEqual([r.status, r.body.error], [409, 'Goods can be received only against an ordered or partially received purchase order (this one is cancelled).']);
});

test('item 14: qty_received and the order status change with the receipt, in its transaction; deleting the receipt gives them back', { skip }, async () => {
  const { db, sb } = await setup();
  const order = await orderedPo(sb);
  await send(sb, order.id);
  const [l1, l2] = order.items;
  const poStatus = async () => (await rows(db, 'select status from inv_purchase_orders where id = $1', [order.id]))[0].status;
  const received = async () => (await rows(db, 'select qty_received::float8 q from inv_purchase_order_items where po_id = $1 order by qty_ordered desc', [order.id])).map(r => r.q);

  const part = await receive(sb, [{ product_id: P1, qty_received: 4, unit_cost: 2, po_item_id: l1.id }], { po_id: order.id });
  assert.equal(part.status, 201, part.body.error);
  assert.deepEqual([await poStatus(), await received()], ['partial', [4, 0]]);
  const rest = await receive(sb, [{ product_id: P1, qty_received: 6, unit_cost: 2, po_item_id: l1.id }, { material_id: M1, qty_received: 3, unit_cost: 50, po_item_id: l2.id }], { po_id: order.id });
  assert.equal(rest.status, 201, rest.body.error);
  assert.deepEqual([await poStatus(), await received()], ['received', [10, 3]]);
  const more = await receive(sb, [{ product_id: P1, qty_received: 1, po_item_id: l1.id }], { po_id: order.id });
  assert.equal(more.status, 409);                                                              // a fully received order takes no more

  /* a failure in the middle of the receipt leaves the order lines and status as they were */
  assert.equal((await docs.deleteGoodsReceipt(sb, session, rest.body.receipt.id)).status, 200);
  assert.deepEqual([await poStatus(), await received()], ['partial', [4, 0]]);
  await failMovements(db, 'new.material_id is not null');
  const failed = await silence(() => receive(sb, [{ product_id: P1, qty_received: 6, po_item_id: l1.id }, { material_id: M1, qty_received: 3, po_item_id: l2.id }], { po_id: order.id }));
  assert.equal(failed.status, 500);
  assert.deepEqual([await poStatus(), await received()], ['partial', [4, 0]]);
  await db.exec('drop trigger test_fail_movement on inv_stock_movements');
  assert.equal((await docs.deleteGoodsReceipt(sb, session, part.body.receipt.id)).status, 200);
  assert.deepEqual([await poStatus(), await received()], ['ordered', [0, 0]]);
  assert.equal(await total(db, P1), 0);
  assert.equal((await po.deletePurchaseOrder(sb, order.id)).status, 200);                    // nothing was received any more
});

test('item 15: a purchase order edit replaces header and lines in one transaction, only while pending', { skip }, async () => {
  const { db, sb } = await setup();
  const order = await orderedPo(sb);
  const lines = async () => (await rows(db, 'select qty_ordered::float8 q, description from inv_purchase_order_items where po_id = $1 order by qty_ordered', [order.id])).map(x => [x.q, x.description]);

  const bad = await po.updatePurchaseOrder(sb, session, order.id, { notes: 'new', items: [{ product_id: P1, qty_ordered: 2 }, { product_id: U(404), qty_ordered: 1 }] });
  assert.equal(bad.status, 400);
  assert.deepEqual(await lines(), [[3, null], [10, null]]);
  assert.equal((await rows(db, 'select notes from inv_purchase_orders where id = $1', [order.id]))[0].notes, null);   // the header did not change either

  await db.exec(`create or replace function test_fail_line() returns trigger language plpgsql as $$
                   begin if new.description = 'BOOM' then raise exception 'injected failure'; end if; return new; end $$;
                 create trigger test_fail_line before insert on inv_purchase_order_items for each row execute function test_fail_line();`);
  const failed = await silence(() => po.updatePurchaseOrder(sb, session, order.id, { items: [{ product_id: P1, qty_ordered: 1 }, { description: 'BOOM', qty_ordered: 1 }] }));
  assert.equal(failed.status, 500);
  assert.deepEqual(await lines(), [[3, null], [10, null]]);                                   // the old lines survived the failed replace

  const ok = await po.updatePurchaseOrder(sb, session, order.id, { supplier_id: SUP2, notes: 'changed', items: [{ product_id: P1, qty_ordered: 4, unit_cost: 3 }, { description: 'Delivery', qty_ordered: 1, unit_cost: 8 }] });
  assert.equal(ok.status, 200, ok.body.error);
  assert.deepEqual([Number(ok.body.order.total_amount), ok.body.order.supplier_id, ok.body.order.notes], [20, SUP2, 'changed']);
  assert.deepEqual(await lines(), [[1, 'Delivery'], [4, null]]);
  const partial = await po.updatePurchaseOrder(sb, session, order.id, { notes: 'only notes' });
  assert.deepEqual([partial.status, await lines()], [200, [[1, 'Delivery'], [4, null]]]);       // no "items": the lines stay

  await send(sb, order.id);
  const late = await po.updatePurchaseOrder(sb, session, order.id, { notes: 'x' });
  assert.deepEqual([late.status, late.body.error], [409, 'Cannot edit a processed order.']);
  assert.equal((await send(sb, order.id)).status, 409);
  assert.equal((await po.updatePurchaseOrder(sb, session, U(404), { notes: 'x' })).status, 404);
});

test('item 7: a purchase order created twice with the same key is one order', { skip }, async () => {
  const { db, sb } = await setup();
  const body = { supplier_id: SUP, items: [{ product_id: P1, qty_ordered: 1 }] };
  const a = await po.createPurchaseOrder(sb, session, body, { idempotencyKey: 'po-key-0001' });
  const b = await po.createPurchaseOrder(sb, session, body, { idempotencyKey: 'po-key-0001' });
  assert.deepEqual([a.status, b.status, b.body.order.id, b.body.replayed], [201, 200, a.body.order.id, true]);
  assert.equal(await count(db, 'inv_purchase_orders'), 1);
});

/* ── Invariant ───────────────────────────────────────────────────────────── */

test('after a mixed run: per warehouse, on hand = signed sum of movements; item total = sum of warehouses; reserved = active holds', { skip }, async () => {
  const { db, sb } = await setup();
  const order = await orderedPo(sb);
  await send(sb, order.id);
  await adjust(sb, P1, 20, { cost: 1 });
  await docs.postAdjustment(sb, session, { warehouse_id: WH1, material_id: M1, qty_adjustment: 5, cost: 40 });
  await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2, po_item_id: order.items[0].id }, { material_id: M1, qty_received: 3, unit_cost: 50, po_item_id: order.items[1].id }], { po_id: order.id });
  await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ product_id: P1, qty_issued: 7 }, { material_id: M1, qty_issued: 2 }] });
  await docs.postTransfer(sb, session, { from_warehouse_id: WH1, to_warehouse_id: WH2, items: [{ product_id: P1, qty: 9 }, { material_id: M1, qty: 1 }] });
  await docs.postTransfer(sb, session, { from_warehouse_id: WH2, to_warehouse_id: WH1, items: [{ product_id: P1, qty: 2 }] });
  const h1 = (await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 5 })).body.reservation;
  await docs.createReservation(sb, session, { warehouse_id: WH2, product_id: P1, qty: 3 });
  await docs.settleReservation(sb, session, h1.id, 'fulfill');
  const gr = await receive(sb, [{ product_id: P2, qty_received: 4, unit_cost: 7 }]);
  await docs.deleteGoodsReceipt(sb, session, gr.body.receipt.id);
  await adjust(sb, P1, -1);
  await silence(() => adjust(sb, P1, -500));                                                  // refused: changes nothing

  const ledger = await rows(db, `
    select s.warehouse_id, coalesce(s.product_id, s.material_id) item, s.qty_on_hand::numeric on_hand, s.qty_reserved::numeric reserved,
      (select coalesce(sum(case when m.movement_type in ('receipt','transfer_in','adjustment_in','return_in') then m.qty else -m.qty end), 0)
         from inv_stock_movements m where m.warehouse_id = s.warehouse_id and coalesce(m.product_id, m.material_id) = coalesce(s.product_id, s.material_id)) moved,
      (select coalesce(sum(r.qty), 0) from inv_stock_reservations r where r.status = 'active' and r.warehouse_id = s.warehouse_id
         and coalesce(r.product_id, r.material_id) = coalesce(s.product_id, s.material_id)) held
    from inv_stock s`);
  assert.ok(ledger.length >= 4);
  for (const row of ledger) {
    assert.equal(Number(row.on_hand), Number(row.moved), `on hand vs movements, ${row.item} in ${row.warehouse_id}`);
    assert.equal(Number(row.reserved), Number(row.held), `reserved vs active holds, ${row.item} in ${row.warehouse_id}`);
    assert.ok(Number(row.on_hand) >= Number(row.reserved));
  }
  for (const item of [P1, P2, M1]) {
    const sum = ledger.filter(l => l.item === item).reduce((s, l) => s + Number(l.on_hand), 0);
    assert.equal(await total(db, item), sum, `denormalised total of ${item}`);
  }
  assert.deepEqual([await total(db, P1), await total(db, M1), await total(db, P2)], [17, 6, 0]);    // 20+10-7-5-1 ; 5+3-2 ; received and deleted
});

/* ── Accounting still moves stock through the same tables ────────────────── */

test('acc_stock_move (acc-schema-v27) works on the v13 tables: in, out, refusal below zero, total', { skip }, async () => {
  const { db, sb } = await setup();
  await db.exec(read('acc-schema-v27-stock-move-locks.sql'));
  await db.query("select acc_stock_move($1, $2, null, 10, 3, 'receipt', 'BILL-1', 'acc_bill', null, $3)", [WH1, P1, USER]);
  await db.query("select acc_stock_move($1, $2, null, -4, null, 'issue', 'INV-1', 'acc_invoice', null, $3)", [WH1, P1, USER]);
  assert.deepEqual(await stock(db, P1), { onHand: 6, reserved: 0, avg: 3, last: 3 });
  assert.equal(await total(db, P1), 6);
  await assert.rejects(db.query("select acc_stock_move($1, $2, null, -7, null, 'issue', 'INV-2', 'acc_invoice', null, $3)", [WH1, P1, USER]), /ACC:INSUFFICIENT_STOCK/);
  /* Inventory documents keep working on the rows Accounting wrote */
  assert.equal((await adjust(sb, P1, -6)).status, 200);
  assert.equal(await total(db, P1), 0);
});

/* ── Codex inv-2 (second review) ─────────────────────────────────────────── */

test('inv-2 item 2: Accounting cannot take stock that Inventory reserved; the table rule holds reserved <= on hand', { skip }, async () => {
  const { db, sb } = await setup();
  await db.exec(read('acc-schema-v27-stock-move-locks.sql'));
  await adjust(sb, P1, 10, { cost: 2 });
  assert.equal((await docs.createReservation(sb, session, { warehouse_id: WH1, product_id: P1, qty: 8 })).status, 201);
  await assert.rejects(db.query("select acc_stock_move($1, $2, null, -5, null, 'issue', 'INV-1', 'acc_invoice', null, $3)", [WH1, P1, USER]), /ACC:STOCK_RESERVED/);
  assert.deepEqual([(await stock(db, P1)).onHand, await total(db, P1)], [10, 10]);
  await db.query("select acc_stock_move($1, $2, null, -2, null, 'issue', 'INV-1', 'acc_invoice', null, $3)", [WH1, P1, USER]);   // the free 2
  assert.deepEqual(await stock(db, P1), { onHand: 8, reserved: 8, avg: 2, last: 2 });
  await assert.rejects(db.query('update inv_stock set qty_reserved = qty_on_hand + 1'), /inv_stock_reserved_within_on_hand/);
});

test('inv-2 item 6: the same key with a different payload (or another user) is refused; the same request replays', { skip }, async () => {
  const { db, sb } = await setup();
  const first = await adjust(sb, P1, 10, { cost: 2 }, 'adj-key-0001');
  assert.equal(first.status, 200, first.body.error);
  const again = await adjust(sb, P1, 10, { cost: 2 }, 'adj-key-0001');
  assert.deepEqual([again.status, again.body.replayed], [200, true]);
  const changed = await adjust(sb, P1, 20, { cost: 2 }, 'adj-key-0001');
  assert.deepEqual([changed.status, changed.body.code], [409, 'KEY_REUSED']);
  const other = await docs.postAdjustment(sb, { sub: U(98), role: 'admin' }, { warehouse_id: WH1, product_id: P1, qty_adjustment: 10, cost: 2 }, { idempotencyKey: 'adj-key-0001' });
  assert.deepEqual([other.status, other.body.code], [409, 'KEY_REUSED']);
  assert.deepEqual([(await stock(db, P1)).onHand, await count(db, 'inv_stock_adjustments')], [10, 1]);

  const r1 = await receive(sb, [{ product_id: P1, qty_received: 3, unit_cost: 2 }], {}, 'gr-key-0001');
  const r2 = await receive(sb, [{ product_id: P1, qty_received: 30, unit_cost: 2 }], {}, 'gr-key-0001');
  assert.deepEqual([r1.status, r2.status, r2.body.code], [201, 409, 'KEY_REUSED']);
  assert.equal((await stock(db, P1)).onHand, 13);
});

test('inv-2 item 7: deleting a receipt reverses its cost; a reversal that would leave a negative value is refused', { skip }, async () => {
  const { db, sb } = await setup();
  await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }]);
  const second = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 4 }]);
  assert.deepEqual(await stock(db, P1), { onHand: 20, reserved: 0, avg: 3, last: 4 });
  assert.equal((await docs.deleteGoodsReceipt(sb, session, second.body.receipt.id)).status, 200);
  assert.deepEqual(await stock(db, P1), { onHand: 10, reserved: 0, avg: 2, last: 2 });

  const dear = await receive(sb, [{ product_id: P2, qty_received: 10, unit_cost: 10 }]);
  await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ product_id: P2, qty_issued: 5 }] });
  await receive(sb, [{ product_id: P2, qty_received: 10, unit_cost: 1 }]);                         // 15 at (50 + 10) / 15 = 4
  const refused = await docs.deleteGoodsReceipt(sb, session, dear.body.receipt.id);              // 60 - 100 < 0
  assert.deepEqual([refused.status, refused.body.code], [409, 'VALUATION_REVERSAL']);
  assert.deepEqual(await stock(db, P2), { onHand: 15, reserved: 0, avg: 4, last: 1 });
});

test('inv-3: a reversal leaving no quantity but a negative value is refused; last cost skips receipts deleted earlier', { skip }, async () => {
  const { db, sb } = await setup();
  await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2 }]);
  const b = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 4 }]);                 // average 3
  await docs.postGoodsIssue(sb, session, { warehouse_id: WH1, items: [{ product_id: P1, qty_issued: 10 }] });
  const zero = await docs.deleteGoodsReceipt(sb, session, b.body.receipt.id);                       // 10 x 3 - 10 x 4 < 0
  assert.deepEqual([zero.status, zero.body.code], [409, 'VALUATION_REVERSAL']);

  const a2 = await receive(sb, [{ product_id: P2, qty_received: 10, unit_cost: 2 }]);
  const b2 = await receive(sb, [{ product_id: P2, qty_received: 10, unit_cost: 4 }]);
  const c2 = await receive(sb, [{ product_id: P2, qty_received: 10, unit_cost: 6 }]);
  assert.equal((await docs.deleteGoodsReceipt(sb, session, c2.body.receipt.id)).status, 200);
  assert.equal((await docs.deleteGoodsReceipt(sb, session, b2.body.receipt.id)).status, 200);
  assert.deepEqual(await stock(db, P2), { onHand: 10, reserved: 0, avg: 2, last: 2 });
  assert.ok(a2.body.receipt.id);
});

test('inv-2 items 8 and 9: an order line cannot be over-received; description-only lines do not keep the order partial', { skip }, async () => {
  const { db, sb } = await setup();
  const order = (await po.createPurchaseOrder(sb, session, { supplier_id: SUP, items: [{ product_id: P1, qty_ordered: 10, unit_cost: 2 }, { description: 'Delivery', qty_ordered: 1, unit_cost: 50 }] })).body.order;
  await send(sb, order.id);
  const line = order.items.find(i => i.product_id === P1);
  const over = await receive(sb, [{ product_id: P1, qty_received: 6, po_item_id: line.id }, { product_id: P1, qty_received: 6, po_item_id: line.id }], { po_id: order.id });
  assert.deepEqual([over.status, over.body.code], [409, 'PO_OVER_RECEIPT']);
  assert.deepEqual([await count(db, 'inv_goods_receipts'), await total(db, P1)], [0, 0]);
  const all = await receive(sb, [{ product_id: P1, qty_received: 10, unit_cost: 2, po_item_id: line.id }], { po_id: order.id });
  assert.equal(all.status, 201, all.body.error);
  assert.equal((await rows(db, 'select status from inv_purchase_orders where id = $1', [order.id]))[0].status, 'received');
});

test('inv-2 item 4: a retry after its receipt was deleted is refused, never posted again', { skip }, async () => {
  const { db, sb } = await setup();
  const r = await receive(sb, [{ product_id: P1, qty_received: 3, unit_cost: 2 }], {}, 'gr-key-0002');
  assert.equal((await docs.deleteGoodsReceipt(sb, session, r.body.receipt.id)).status, 200);
  const retry = await receive(sb, [{ product_id: P1, qty_received: 3, unit_cost: 2 }], {}, 'gr-key-0002');
  assert.deepEqual([retry.status, await count(db, 'inv_goods_receipts'), await total(db, P1)], [409, 0, 0]);
  const fns = await rows(db, "select proname from pg_proc where proname in ('inv_key_lock', 'inv_item_lock')");
  assert.equal(fns.length, 2);
});

/* ── Grants ──────────────────────────────────────────────────────────────── */

test('every inv_ function is closed to PUBLIC (the v13 grant sweep ran)', { skip }, async () => {
  const { db } = await setup();
  const fns = await rows(db, "select proname, coalesce(proacl::text, '') acl from pg_proc where proname like 'inv\\_%' and pronamespace = 'public'::regnamespace");
  assert.ok(fns.length >= 15, `found ${fns.length} inv_ functions`);
  for (const f of fns) {
    assert.notEqual(f.acl, '', `${f.proname} still has the default ACL (PUBLIC execute)`);
    assert.doesNotMatch(f.acl, /(^|[{,])=X/, `${f.proname} is executable by PUBLIC`);
  }
});
