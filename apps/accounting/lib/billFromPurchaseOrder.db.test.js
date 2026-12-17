'use strict';

/* Purchase invoice from an Inventory purchase order (supabase/acc-schema-v26-bill-from-purchase-order.sql), through the
   real server path (lib/billFromPurchaseOrder.js) into a disposable in-process Postgres (PGlite). Nothing touches Supabase.
   Two-connection races (two people converting the same order at once) are not shown here: PGlite has one connection.
   The order row lock (select ... for update) and the partial unique index carry that case. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fromPo = require('./billFromPurchaseOrder');
const { saveDraft, post, reverse, removeDraft } = require('./nativeDocuments');
const { PGlite, freshDb, read, call, rejects, n, ACTOR, WH, PRODUCT } = require('./nativeDbTestkit');

const SUPPLIER = '00000000-0000-4000-8000-0000000000d1';
const PO = '00000000-0000-4000-8000-0000000000e1';
const PO_LINE = '00000000-0000-4000-8000-0000000000e2';

/* Stand-in Supabase client: rpc() runs the database function; from() answers the few reads read() makes. */
function client(db) {
  const select = (table, filters, cols) => {
    const where = filters.map((f, i) => (f.op === 'in' ? `${f.col} = any($${i + 1})` : `${f.col} = $${i + 1}`)).join(' and ');
    return db.query(`select ${cols} from ${table}${where ? ` where ${where}` : ''}`, filters.map(f => f.val)).then(r => r.rows);
  };
  return {
    rpc: async (fn, args) => {
      try { return { data: await call(db, fn, ...Object.values(args)), error: null }; } catch (error) { return { data: null, error }; }
    },
    from: table => {
      const filters = []; let cols = '*';
      const q = {
        select: c => { cols = c; return q; },
        eq: (col, val) => { filters.push({ col, val }); return q; },
        in: (col, val) => { filters.push({ col, val, op: 'in' }); return q; },
        order: () => q, limit: () => q,
        maybeSingle: () => select(table, filters, cols).then(rows => ({ data: rows[0] || null, error: null }), error => ({ data: null, error })),
        then: (ok, ko) => select(table, filters, cols).then(rows => ({ data: rows, error: null }), error => ({ data: null, error })).then(ok, ko),
      };
      return q;
    },
  };
}

async function dbWithOrder(status = 'ordered') {
  const db = await freshDb();
  await db.exec(`
    create table inv_suppliers (id uuid primary key, name text not null, email text, address text, city text, country text, vat_number text);
    create table inv_purchase_orders (id uuid primary key default gen_random_uuid(), po_number text unique, supplier_id uuid references inv_suppliers(id),
      status text not null default 'pending' check (status in ('pending','ordered','partial','received','cancelled')),
      currency text not null default 'SAR', total_amount numeric(14,2) not null default 0, expected_delivery date, notes text,
      created_at timestamptz not null default now(), updated_at timestamptz not null default now());
    create table inv_purchase_order_items (id uuid primary key default gen_random_uuid(), po_id uuid not null references inv_purchase_orders(id),
      product_id uuid, material_id uuid, description text, qty_ordered numeric(14,4) not null default 1,
      qty_received numeric(14,4) not null default 0, unit_cost numeric(14,4) not null default 0, created_at timestamptz not null default now());
`);
  await db.exec(read('acc-schema-v26-bill-from-purchase-order.sql').replace(/\r\n/g, '\n'));
  await db.query(`insert into inv_suppliers (id, name, email, address, city, country, vat_number) values ($1, 'مصنع الألمنيوم', 'ap@supplier.invalid', 'Street 1', 'Riyadh', 'Saudi Arabia', '300000000000003')`, [SUPPLIER]);
  await db.query(`insert into inv_purchase_orders (id, po_number, supplier_id, status) values ($1, 'PO-2026-0007', $2, $3)`, [PO, SUPPLIER, status]);
  await db.query(`insert into inv_purchase_order_items (id, po_id, product_id, qty_ordered, qty_received, unit_cost) values ($1, $2, $3, 10, 4, 12.5)`, [PO_LINE, PO, PRODUCT]);
  return db;
}

async function formFor(db) {
  const prefill = await fromPo.read(client(db), PO);
  return { ...prefill.form, bill_date: '2026-12-17', purchase_order_id: PO, lines: prefill.lines };
}

test('read(): supplier, lines, received quantities and no bill yet', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  const r = await fromPo.read(client(db), PO);
  assert.deepEqual([r.purchase_order.po_number, r.purchase_order.convertible, r.existing_bill], ['PO-2026-0007', true, null]);
  assert.deepEqual([r.form.vendor_name, r.form.vendor_vat_number, r.form.vendor_address], ['مصنع الألمنيوم', '300000000000003', 'Street 1, Riyadh, Saudi Arabia']);
  assert.equal(r.lines.length, 1);
  assert.deepEqual([r.lines[0].description, r.lines[0].qty, r.lines[0].qty_received, r.lines[0].unit_price, r.lines[0].inv_product_id], ['Test panel', '10', 4, '12.5', PRODUCT]);
  await assert.rejects(fromPo.read(client(db), 'not-a-uuid'), e => e.code === 'PO_NOT_FOUND');
});

test('save(): one linked draft; double click replays; a second conversion is refused', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  const form = await formFor(db);
  const first = await fromPo.save(client(db), PO, form, ACTOR, 'po-key-1');
  assert.deepEqual([first.bill.status, first.bill.purchase_order_id, first.bill.destination_type], ['Draft', PO, null]);
  assert.equal(Number(first.bill.total_amount), 143.75);                 // 10 x 12.5 = 125 + 15% VAT
  const again = await fromPo.save(client(db), PO, form, ACTOR, 'po-key-1');
  assert.deepEqual([again.replayed, again.bill.id], [true, first.bill.id]);
  await assert.rejects(fromPo.save(client(db), PO, form, ACTOR, 'po-key-2'), e => e.code === 'PO_ALREADY_INVOICED');
  assert.equal(await n(db, 'select count(*) n from acc_bills where purchase_order_id = $1', [PO]), 1);
  assert.equal((await fromPo.read(client(db), PO)).existing_bill.id, first.bill.id);
});

test('the bill never moves stock: warehouse destination refused on create, on edit, and posting moves nothing', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  const form = await formFor(db);
  await assert.rejects(fromPo.save(client(db), PO, { ...form, destination_type: 'warehouse', destination_warehouse_id: WH }, ACTOR, 'k'), e => e.code === 'PO_STOCK_VIA_RECEIPT');
  await rejects(call(db, 'acc_bill_from_purchase_order', PO, { ...form, destination_type: 'warehouse', destination_warehouse_id: WH, idempotency_key: 'raw' }, ACTOR), 'PO_STOCK_VIA_RECEIPT');
  const made = await fromPo.save(client(db), PO, form, ACTOR, 'k2');
  await assert.rejects(saveDraft(client(db), 'bill', { ...form, destination_type: 'warehouse', destination_warehouse_id: WH, expected_version: made.bill.version }, ACTOR, { id: made.bill.id }),
    e => e.code === 'PO_STOCK_VIA_RECEIPT');
  await rejects(db.query('update acc_bills set purchase_order_id = null where id = $1', [made.bill.id]), 'PO_LINK_FIXED');
  const posted = await post(client(db), 'bill', made.bill.id, made.bill.version, ACTOR);
  assert.equal(posted.bill.status, 'Posted');
  assert.equal(await n(db, 'select count(*) n from inv_stock_movements'), 0);
  assert.equal(await n(db, 'select coalesce(sum(qty_on_hand), 0) n from inv_stock'), 0);
});

test('order state: pending and cancelled refused; deleting the draft or reversing the bill frees the order', { skip: !PGlite }, async () => {
  for (const [status, code] of [['pending', 'PO_NOT_ORDERED'], ['cancelled', 'PO_CANCELLED']]) {
    const db = await dbWithOrder(status);
    await assert.rejects(fromPo.save(client(db), PO, await formFor(db), ACTOR, 'k'), e => e.code === code);
  }
  const db = await dbWithOrder('received');
  const form = await formFor(db);
  const draft = await fromPo.save(client(db), PO, form, ACTOR, 'a');
  await removeDraft(client(db), 'bill', draft.bill.id, ACTOR);
  const second = await fromPo.save(client(db), PO, form, ACTOR, 'b');
  const posted = await post(client(db), 'bill', second.bill.id, second.bill.version, ACTOR);
  await reverse(client(db), 'bill', second.bill.id, 'Wrong supplier price', posted.bill.version, ACTOR);
  const third = await fromPo.save(client(db), PO, form, ACTOR, 'c');
  assert.equal(third.bill.purchase_order_id, PO);
  await assert.rejects(fromPo.save(client(db), '00000000-0000-4000-8000-0000000000ff', form, ACTOR, 'd'), e => e.code === 'PO_NOT_FOUND');
});

test('a key already used for an unlinked bill is never attached to the order', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  const form = await formFor(db);
  const { purchase_order_id: _ignored, ...plain } = form;
  await saveDraft(client(db), 'bill', plain, ACTOR, { headerKey: 'shared-key' });
  await assert.rejects(fromPo.save(client(db), PO, form, ACTOR, 'shared-key'), e => e.code === 'IDEMPOTENCY_KEY_REUSED');
  assert.equal(await n(db, 'select count(*) n from acc_bills where purchase_order_id is not null'), 0);
});

/* Codex review po-1 (2026-12-17). */
test('replay is answered before order checks: the original key returns its bill after a replacement and after cancellation', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  const form = await formFor(db);
  const a = await fromPo.save(client(db), PO, form, ACTOR, 'K1');
  const posted = await post(client(db), 'bill', a.bill.id, a.bill.version, ACTOR);
  await reverse(client(db), 'bill', a.bill.id, 'Price corrected', posted.bill.version, ACTOR);
  const b = await fromPo.save(client(db), PO, form, ACTOR, 'K2');
  const replayA = await fromPo.save(client(db), PO, form, ACTOR, 'K1');
  assert.deepEqual([replayA.replayed, replayA.bill.id], [true, a.bill.id]);
  await db.query(`update inv_purchase_orders set status = 'cancelled' where id = $1`, [PO]);
  const replayB = await fromPo.save(client(db), PO, form, ACTOR, 'K2');
  assert.deepEqual([replayB.replayed, replayB.bill.id], [true, b.bill.id]);
});

test('an item that is not on the order is refused; a line without an item (freight) is allowed', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  const form = await formFor(db);
  const other = (await db.query(`insert into inv_products (name) values ('Other item') returning id`)).rows[0].id;
  await assert.rejects(fromPo.save(client(db), PO, { ...form, lines: [...form.lines, { description: 'Other', qty: 1, unit_price: 5, tax_rate: 15, inv_product_id: other }] }, ACTOR, 'x'),
    e => e.code === 'PO_ITEM_NOT_ON_ORDER');
  const ok = await fromPo.save(client(db), PO, { ...form, lines: [...form.lines, { description: 'Freight', qty: 1, unit_price: 50, tax_rate: 15 }] }, ACTOR, 'y');
  assert.equal(Number(ok.bill.total_amount), 201.25);                       // (125 + 50) x 1.15
});

test('VAT prefill: 15 when the company rate is not set, a configured rate otherwise; overlong key refused', { skip: !PGlite }, async () => {
  const db = await dbWithOrder();
  await db.query('delete from acc_settings');                            // no settings row at all (disposable test database)
  assert.equal((await fromPo.read(client(db), PO)).lines[0].tax_rate, 15);
  await db.query('insert into acc_settings (native_bill_posting_enabled, vat_rate) values (true, 0)');
  assert.equal((await fromPo.read(client(db), PO)).lines[0].tax_rate, 0);
  await assert.rejects(fromPo.save(client(db), PO, await formFor(db), ACTOR, 'k'.repeat(121)), e => e.code === 'INVALID_IDEMPOTENCY_KEY');
});

test('an error that quotes client input is never read as an application code', () => {
  const { mapDatabaseError } = require('./nativeDocuments');
  const spoof = mapDatabaseError({ code: '22007', message: 'invalid input syntax for type date: "ACC:PO_CANCELLED"' });
  assert.notEqual(spoof && spoof.code, 'PO_CANCELLED');
  assert.equal(mapDatabaseError({ code: 'P0001', message: 'ACC:PO_CANCELLED' }).code, 'PO_CANCELLED');
});
