'use strict';
/* acc-schema-v27-stock-move-locks.sql: acc_stock_move takes the item lock first (inv_item_lock of inv-schema-v13) and
   refuses stock that Inventory has reserved. Posting a sales invoice that would take reserved stock is refused as a
   whole (no journal, no movement, status unchanged), and the user is told why. PGlite is one connection: the lock
   order itself is proven on the isolated PostgreSQL server (two connections), not here. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, call, rejects, n, invoicePayload, billPayload, ACTOR, WH, PRODUCT } = require('./nativeDbTestkit');
const { mapDatabaseError } = require('./nativeDocuments');

async function withV27(db) {
  /* inv_item_lock exactly as inv-schema-v13 defines it (the only v13 object v27 uses). */
  const fn = /create or replace function inv_item_lock[\s\S]*?\nend \$\$;/.exec(read('inv-schema-v13-stock-transactions.sql'));
  assert.ok(fn, 'inv_item_lock found in inv-schema-v13-stock-transactions.sql');
  await db.exec(fn[0]);
  await db.exec(read('acc-schema-v27-stock-move-locks.sql'));
  return db;
}

test('v27: a sales invoice cannot take stock that Inventory reserved; the free quantity still posts', { skip: !PGlite }, async () => {
  const db = await withV27(await freshDb());
  const billId = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', billId, 1, ACTOR);                                     // 10 in stock
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 10);
  await db.query('update inv_stock set qty_reserved = 8 where product_id = $1 and warehouse_id = $2', [PRODUCT, WH]);

  const taking = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: [{ description: 'Panel', qty: 5, unit_price: 20, tax_rate: 15, inv_product_id: PRODUCT }] }), ACTOR);
  await rejects(call(db, 'acc_post_invoice', taking.invoice.id, 1, ACTOR), 'STOCK_RESERVED');
  assert.equal(await n(db, 'select qty_on_hand n from inv_stock'), 10);
  assert.equal(await n(db, "select count(*) n from inv_stock_movements where movement_type = 'issue'"), 0);
  assert.equal((await db.query('select status from acc_invoices where id = $1', [taking.invoice.id])).rows[0].status, 'Draft');

  const free = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: [{ description: 'Panel', qty: 2, unit_price: 20, tax_rate: 15, inv_product_id: PRODUCT }] }), ACTOR);
  await call(db, 'acc_post_invoice', free.invoice.id, 1, ACTOR);
  assert.deepEqual([await n(db, 'select qty_on_hand n from inv_stock'), await n(db, 'select qty_on_hand n from inv_products')], [8, 8]);
  await assert.rejects(db.query('update inv_stock set qty_reserved = 9'), /inv_stock_reserved_within_on_hand/);
});

test('v27: ACC:STOCK_RESERVED reaches the user as a 409 with our own text', () => {
  const mapped = mapDatabaseError({ code: 'P0001', message: 'ACC:STOCK_RESERVED' });
  assert.equal(mapped.status, 409);
  assert.match(mapped.message, /reserved in Inventory/);
});
