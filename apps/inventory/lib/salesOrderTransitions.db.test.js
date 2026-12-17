'use strict';
/* inv-schema-v14-sales-order-transitions.sql: each sales order step is one transaction under the order's lock.
   Runs the real v13 stock functions on PGlite. sales_orders / sales_order_lines are taken from inv-schema-v08; the
   tables they reference in other apps (qt_quotations, pm_projects, acc_invoices) and acc_save_invoice are minimal
   stand-ins here (the real acc_save_invoice is tested in apps/accounting). Made-up data only. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, invDb, closeAll, read } = require('./invPgTestkit');

const skip = PGlite ? false : 'PGlite is not installed';
const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const WH = U(1), P1 = U(11), P2 = U(12), USER = U(99), SO = U(500);
test.after(closeAll);

async function setup() {
  const db = await invDb();
  const v08 = read('inv-schema-v08-sales-orders.sql');
  const tables = ['sales_orders', 'sales_order_lines'].map(t => new RegExp(`create table if not exists ${t} \\([\\s\\S]*?\\n\\);`).exec(v08)[0]);
  await db.exec(`
    create table qt_quotations (id uuid primary key);
    create table pm_projects (id uuid primary key);
    create table acc_invoices (id uuid primary key default gen_random_uuid(), invoice_number text, status text not null default 'Draft',
      customer_name text, project_id uuid, payload jsonb);
    create function acc_save_invoice(p_payload jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
    declare v acc_invoices%rowtype;
    begin
      if nullif(trim(p_payload->>'customer_name'), '') is null then raise exception 'ACC:CUSTOMER_REQUIRED'; end if;
      insert into acc_invoices (invoice_number, customer_name, project_id, payload)
      values ('INV-T', p_payload->>'customer_name', nullif(p_payload->>'project_id', '')::uuid, p_payload) returning * into v;
      return jsonb_build_object('invoice', to_jsonb(v));
    end $$;
    ${tables.join('\n')}
    insert into platform_users (id, email) values ('${USER}', 'tester@example.invalid');
    insert into inv_warehouses (id, name) values ('${WH}', 'Main store');
    insert into inv_products (id, name, sku) values ('${P1}', 'Hinge', 'H-1'), ('${P2}', 'Closer', 'C-1');`);
  await db.exec(read('inv-schema-v14-sales-order-transitions.sql'));
  await db.query("select inv_post_adjustment($1::jsonb, $2, 'seed-p1-0001')", [JSON.stringify({ warehouse_id: WH, product_id: P1, qty_adjustment: 10, cost: 5 }), USER]);
  await db.query("select inv_post_adjustment($1::jsonb, $2, 'seed-p2-0001')", [JSON.stringify({ warehouse_id: WH, product_id: P2, qty_adjustment: 3, cost: 5 }), USER]);
  await db.exec(`insert into sales_orders (id, so_number, customer_name) values ('${SO}', 'SO-1', 'Test customer');`);
  return db;
}
const step = (db, action, id = SO) => db.query('select so_transition($1, $2, $3) r', [id, action, USER]).then(r => r.rows[0].r);
const fails = (db, action, code) => assert.rejects(step(db, action), e => { assert.match(String(e.message), new RegExp(code)); return true; });
const stock = async (db, p) => (await db.query('select qty_on_hand::float8 h, qty_reserved::float8 r from inv_stock where product_id = $1', [p])).rows[0];
const status = async db => (await db.query('select status from sales_orders where id = $1', [SO])).rows[0].status;

test('reserve is all or nothing: one line short means no line is reserved and the order stays Draft', { skip }, async () => {
  const db = await setup();
  await db.exec(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price) values
    ('${SO}', 'Hinge', '${P1}', '${WH}', 4, 20), ('${SO}', 'Closer', '${P2}', '${WH}', 5, 50);`);
  await fails(db, 'reserve', 'INV:INSUFFICIENT_AVAILABLE');
  assert.deepEqual([await status(db), (await stock(db, P1)).r, Number((await db.query('select count(*) n from inv_stock_reservations')).rows[0].n)], ['Draft', 0, 0]);
  await db.exec(`update sales_order_lines set qty = 3 where inv_product_id = '${P2}'`);
  assert.equal((await step(db, 'reserve')).status, 'Reserved');
  assert.deepEqual([(await stock(db, P1)).r, (await stock(db, P2)).r], [4, 3]);
  await fails(db, 'reserve', 'SO:WRONG_STATUS');                                         // a second click
});

test('deliver issues the reserved stock; invoice creates one Draft through acc_save_invoice; paid only when Accounting says so', { skip }, async () => {
  const db = await setup();
  await db.exec(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price) values ('${SO}', 'Hinge', '${P1}', '${WH}', 4, 20);`);
  await fails(db, 'invoice', 'SO:WRONG_STATUS');                                         // Draft with stock lines
  await step(db, 'reserve');
  assert.equal((await step(db, 'deliver')).status, 'Delivered');
  assert.deepEqual(await stock(db, P1), { h: 6, r: 0 });
  const inv = await step(db, 'invoice');
  assert.equal(inv.status, 'Invoiced');
  const [i] = (await db.query('select status, payload from acc_invoices')).rows;
  assert.equal(i.status, 'Draft');
  assert.equal(i.payload.lines[0].qty, 4);
  assert.equal(i.payload.lines[0].tax_rate, undefined);                                   // VAT by Accounting's own rule
  assert.equal(i.payload.warehouse_id, undefined);                                        // the invoice moves no stock
  await fails(db, 'invoice', 'SO:WRONG_STATUS');
  await fails(db, 'paid', 'SO:INVOICE_NOT_PAID');
  await db.exec("update acc_invoices set status = 'Paid'");
  assert.equal((await step(db, 'paid')).status, 'Paid');
  await fails(db, 'cancel', 'SO:WRONG_STATUS');
});

test('cancel releases reservations, returns delivered stock, and is refused while the invoice is open', { skip }, async () => {
  const db = await setup();
  await db.exec(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price) values ('${SO}', 'Hinge', '${P1}', '${WH}', 4, 20);`);
  await step(db, 'reserve');
  assert.equal((await step(db, 'cancel')).status, 'Cancelled');
  assert.deepEqual(await stock(db, P1), { h: 10, r: 0 });

  const SO2 = U(501);
  await db.exec(`insert into sales_orders (id, so_number, customer_name) values ('${SO2}', 'SO-2', 'Test customer');
                 insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price) values ('${SO2}', 'Hinge', '${P1}', '${WH}', 2, 20);`);
  await step(db, 'reserve', SO2); await step(db, 'deliver', SO2); await step(db, 'invoice', SO2);
  assert.deepEqual(await stock(db, P1), { h: 8, r: 0 });
  await assert.rejects(step(db, 'cancel', SO2), /SO:INVOICE_DRAFT_OPEN/);
  await db.exec("update acc_invoices set status = 'Reversed'");
  assert.equal((await step(db, 'cancel', SO2)).status, 'Cancelled');
  assert.deepEqual(await stock(db, P1), { h: 10, r: 0 });                                  // the delivered 2 came back
  const total = (await db.query('select qty_on_hand::float8 q from inv_products where id = $1', [P1])).rows[0].q;
  assert.equal(total, 10);
});

test('a line linked to a reservation that no longer matches is refused; so_transition is closed to PUBLIC', { skip }, async () => {
  const db = await setup();
  await db.exec(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price) values ('${SO}', 'Hinge', '${P1}', '${WH}', 4, 20);`);
  await step(db, 'reserve');
  await db.exec(`update sales_orders set status = 'Draft'; update sales_order_lines set qty = 5;`);
  await fails(db, 'reserve', 'SO:RESERVATION_MISMATCH');
  const acl = (await db.query("select coalesce(proacl::text, '') a from pg_proc where proname = 'so_transition'")).rows[0].a;
  assert.doesNotMatch(acl, /(^|[{,])=X/);
  assert.notEqual(acl, '');
});

test('so-2: lines are locked once the order leaves Draft; a reservation of another order cannot be used; one line per reservation', { skip }, async () => {
  const db = await setup();
  await db.exec(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price) values ('${SO}', 'Hinge', '${P1}', '${WH}', 4, 20);`);
  await step(db, 'reserve');
  await assert.rejects(db.query(`update sales_order_lines set qty = 9 where sales_order_id = '${SO}'`), /SO:LINES_LOCKED/);
  await assert.rejects(db.query(`delete from sales_order_lines where sales_order_id = '${SO}'`), /SO:LINES_LOCKED/);
  await assert.rejects(db.query(`insert into sales_order_lines (sales_order_id, description, qty) values ('${SO}', 'Extra', 1)`), /SO:LINES_LOCKED/);

  const SO3 = U(502);
  const held = (await db.query('select reservation_id from sales_order_lines where sales_order_id = $1', [SO])).rows[0].reservation_id;
  await db.exec(`insert into sales_orders (id, so_number, customer_name) values ('${SO3}', 'SO-3', 'Other customer');`);
  await assert.rejects(db.query(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price, reservation_id)
                                 values ('${SO3}', 'Hinge', '${P1}', '${WH}', 4, 20, '${held}')`), /idx_sales_order_lines_reservation|duplicate key/);
  const own = (await db.query(`select inv_create_reservation($1::jsonb, $2, null) r`, [JSON.stringify({ warehouse_id: WH, product_id: P1, qty: 1, reference_type: 'other' }), USER])).rows[0].r.reservation.id;
  await db.exec(`insert into sales_order_lines (sales_order_id, description, inv_product_id, warehouse_id, qty, unit_price, reservation_id)
                 values ('${SO3}', 'Hinge', '${P1}', '${WH}', 1, 20, '${own}')`);
  await assert.rejects(step(db, 'reserve', SO3), /SO:RESERVATION_MISMATCH/);
});
