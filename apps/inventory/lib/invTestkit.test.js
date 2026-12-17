'use strict';

/* Two things are checked here.
   1. The stand-in database really refuses what PostgREST and Postgres refuse; a stand-in that accepts everything would
      make every other test in this folder worthless.
   2. The writes the routes made before 2026-12-14 are replayed against it, so the audit findings are evidence, not
      opinion: each one is a column or a row the real schema (supabase/inv-schema-v01 … v11) does not have. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { strictDb, tableColumns, INV_FILES, APPLIED_THROUGH } = require('./invTestkit');

const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;

test('the schema is read from the migration files, in order, up to the last applied one', () => {
  assert.equal(INV_FILES[0], 'inv-schema-v01-initial.sql');
  assert.ok(INV_FILES.every(f => Number(/v(\d+)/.exec(f)[1]) <= APPLIED_THROUGH));
  assert.ok(tableColumns('inv_stock_movements').includes('reference_id'));                 // added by v03
  assert.ok(tableColumns('inv_goods_receipt_items').includes('po_item_id'));               // added by v11
  assert.equal(tableColumns('inv_no_such_table'), null);
});

test('unknown table, unknown column (written, selected, filtered, ordered) are refused', async () => {
  const sb = strictDb();
  assert.equal((await sb.from('inv_stock_counts').select('*')).error.code, '42P01');
  assert.match((await sb.from('inv_brands').insert({ name: 'A', logo: 'x' })).error.message, /Could not find the 'logo' column of 'inv_brands'/);
  assert.equal((await sb.from('inv_brands').select('id, logo')).error.code, 'PGRST204');
  assert.equal((await sb.from('inv_brands').select('id').eq('logo', 'x')).error.code, 'PGRST204');
  assert.equal((await sb.from('inv_brands').select('id').order('logo')).error.code, 'PGRST204');
  assert.equal((await sb.from('inv_brands').update({ logo: 'x' }).eq('id', U(1))).error.code, 'PGRST204');
});

test('types, not-null, foreign keys, checks and unique columns behave as in Postgres', async () => {
  const sb = strictDb({ inv_warehouses: [{ id: U(1), name: 'Main' }], inv_products: [{ id: U(2), name: 'A', sku: 'A-1' }] });
  assert.equal((await sb.from('inv_stock').insert({ product_id: '4711', warehouse_id: U(1) })).error.code, '22P02');        // a SmartLife id is not a uuid
  assert.equal((await sb.from('inv_stock').select('id').eq('product_id', '4711')).error.code, '22P02');
  assert.equal((await sb.from('inv_products').insert({ sku: 'X' })).error.code, '23502');                                     // name is NOT NULL
  assert.equal((await sb.from('inv_stock').insert({ product_id: U(404), warehouse_id: U(1) })).error.code, '23503');          // no such product
  assert.equal((await sb.from('inv_stock_movements').insert({ movement_type: 'sale', qty: 1 })).error.code, '23514');         // not in the check list
  assert.equal((await sb.from('inv_products').insert({ name: 'B', sku: 'A-1' })).error.code, '23505');                        // sku is unique
  assert.equal((await sb.from('inv_products').insert({ name: 'C', cost_price: 'abc' })).error.code, '22P02');
  const ok = await sb.from('inv_products').insert({ name: 'D' }).select().single();
  assert.deepEqual([ok.error, ok.data.is_active, ok.data.qty_on_hand, ok.data.cost_price], [null, true, 0, 0]);               // column defaults
});

test('a row another row points at cannot be hard-deleted; children with "on delete cascade" go with their parent', async () => {
  const sb = strictDb({
    inv_units: [{ id: U(1), name: 'Piece' }],
    inv_products: [{ id: U(2), name: 'A', unit_id: U(1) }],
    inv_purchase_orders: [{ id: U(3) }],
    inv_purchase_order_items: [{ id: U(4), po_id: U(3), description: 'x' }],
  });
  assert.equal((await sb.from('inv_units').delete().eq('id', U(1))).error.code, '23503');
  assert.equal((await sb.from('inv_purchase_orders').delete().eq('id', U(3))).error, null);
  assert.equal(sb.tables.inv_purchase_order_items.length, 0);
});

/* ── The writes the routes made before the fix ───────────────────────────── */

test('before: Add Category wrote `type` (categories/route.js) — no such column', async () => {
  const sb = strictDb();
  const r = await sb.from('inv_categories').insert({ name: 'Hardware', type: 'product', description: '' });
  assert.match(r.error.message, /Could not find the 'type' column of 'inv_categories'/);
});

test('before: Add Location wrote `type` (locations/route.js) — the column is location_type', async () => {
  const sb = strictDb({ inv_warehouses: [{ id: U(1), name: 'Main' }] });
  const r = await sb.from('inv_locations').insert({ name: 'A-01', code: null, warehouse_id: U(1), type: 'zone', is_active: true });
  assert.match(r.error.message, /Could not find the 'type' column of 'inv_locations'/);
  assert.ok(tableColumns('inv_locations').includes('location_type'));
});

test('before: Create Purchase Order wrote `delivery_address`, Send wrote `ordered_at` — neither column exists', async () => {
  const sb = strictDb({ inv_suppliers: [{ id: U(1), name: 'S' }], inv_purchase_orders: [{ id: U(2), supplier_id: U(1) }] });
  const created = await sb.from('inv_purchase_orders').insert({ supplier_id: U(1), status: 'pending', total_amount: 0, currency: 'SAR', delivery_address: null });
  assert.match(created.error.message, /'delivery_address' column of 'inv_purchase_orders'/);
  const sent = await sb.from('inv_purchase_orders').update({ status: 'ordered', ordered_at: new Date().toISOString() }).eq('id', U(2));
  assert.match(sent.error.message, /'ordered_at' column of 'inv_purchase_orders'/);
  assert.equal(sb.tables.inv_purchase_orders[0].status, 'pending');                         // the route answered "ok"
});

test('before: Add Material wrote barcode, brand, default_waste_pct and dimensions — columns of qt_materials, not inv_materials', async () => {
  const sb = strictDb();
  for (const column of ['barcode', 'brand', 'default_waste_pct', 'height_value', 'thickness_unit']) {
    assert.equal(tableColumns('inv_materials').includes(column), false, column);
  }
  assert.equal((await sb.from('inv_materials').insert({ name: 'MDF', barcode: null })).error.code, 'PGRST204');
  assert.equal((await sb.from('inv_materials').select('id').or('name.ilike.%mdf%,barcode.ilike.%mdf%')).error.code, 'PGRST204');
});

test('before: a supplier picked from the shared master (qt_suppliers) could not be stored on an order or a receipt', async () => {
  const sb = strictDb({ qt_suppliers: [{ id: U(1), name: 'Shared' }], inv_warehouses: [{ id: U(2), name: 'Main' }] });
  assert.equal((await sb.from('inv_purchase_orders').insert({ supplier_id: U(1) })).error.code, '23503');
  assert.equal((await sb.from('inv_goods_receipts').insert({ supplier_id: U(1), warehouse_id: U(2) })).error.code, '23503');
});

test('what the item master cannot hold today: no tax rate and no reference to the SmartLife item (see inv-schema-v12)', () => {
  const columns = tableColumns('inv_products');
  for (const column of ['tax_rate', 'tax_method', 'source_system', 'source_record_id']) assert.equal(columns.includes(column), false, column);
});
