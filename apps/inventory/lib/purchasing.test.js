'use strict';

/* Purchase orders, the supplier list and low stock against the schema-checked stand-in (lib/invTestkit.js). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { strictDb } = require('./invTestkit');
const { createPurchaseOrder, updatePurchaseOrder, deletePurchaseOrder } = require('./purchasing');
const { mergeSuppliers, listSuppliers, locateSupplier, ensureLocalSupplier } = require('./supplierMaster');
const { pickLowStock, readLowStock } = require('./lowStock');

const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const WH = U(1), P1 = U(11), M1 = U(21), LOCAL = U(31), SHARED = U(32), SHARED_OFF = U(33), SHARED_GONE = U(34);
const session = { sub: U(99), role: 'admin' };
const silence = async fn => { const original = console.error; console.error = () => {}; try { return await fn(); } finally { console.error = original; } };

function db(extra = {}) {
  return strictDb({
    inv_warehouses: [{ id: WH, name: 'Main store' }],
    inv_products: [{ id: P1, name: 'Hinge', sku: 'H-4' }],
    inv_materials: [{ id: M1, name: 'MDF 18mm' }],
    inv_suppliers: [{ id: LOCAL, name: 'Local hardware', phone: '011' }],
    qt_suppliers: [
      { id: SHARED, name: 'Shared supplier Co', email: 'a@shared.test' },
      { id: SHARED_OFF, name: 'Dormant supplier', status: 'inactive' },
      { id: SHARED_GONE, name: 'Removed supplier', deleted_at: '2026-01-01T00:00:00Z' },
    ],
    ...extra,
  });
}

/* ── Purchase orders ─────────────────────────────────────────────────────── */
/* Create and edit run in inv_save_purchase_order (supabase/inv-schema-v13); what that function does (one transaction,
   lines replaced only while pending, idempotent create) is proved in lib/stockTransactions.db.test.js. Here: what is
   refused before the database, what is sent, and the send / cancel / delete rules that stay in this file. */

function poDb() {
  const calls = [];
  const sb = db();
  const save = args => {
    calls.push(args);
    const id = args.p_payload.id || U(80);
    return { id, status: 'pending', supplier_id: args.p_payload.supplier_id, items: args.p_payload.items || [], replayed: false };
  };
  sb.rpc = async (name, args) => (name === 'inv_save_purchase_order' ? { data: save(args), error: null } : { data: null, error: { code: 'PGRST202', message: 'no such function' } });
  sb.calls = calls;
  return sb;
}

test('purchase order: shape is checked before the database; a shared-master supplier gets its reference row; the payload is normalised', async () => {
  const sb = poDb();
  const line = [{ product_id: P1, qty_ordered: 1 }];
  assert.equal((await createPurchaseOrder(sb, session, { items: line })).body.error, 'Supplier is required.');
  assert.equal((await createPurchaseOrder(sb, session, { supplier_id: LOCAL, items: [] })).body.error, 'At least one item is required.');
  assert.equal((await createPurchaseOrder(sb, session, { supplier_id: LOCAL, items: [{ qty_ordered: 1 }] })).body.error, 'Each line needs an item or a description.');
  assert.equal((await createPurchaseOrder(sb, session, { supplier_id: LOCAL, items: [{ product_id: '4711', qty_ordered: 1 }] })).status, 400);
  assert.equal((await createPurchaseOrder(sb, session, { supplier_id: LOCAL, items: [{ product_id: P1, qty_ordered: 0 }] })).status, 400);
  assert.equal((await createPurchaseOrder(sb, session, { supplier_id: SHARED_OFF, items: line })).body.error, 'This supplier is inactive in the supplier master.');
  assert.equal((await createPurchaseOrder(sb, session, { supplier_id: SHARED_GONE, items: line })).body.error, 'This supplier was removed from the shared supplier master and cannot be used.');
  assert.equal(sb.writes.length, 0);
  assert.equal(sb.calls.length, 0);

  const r = await createPurchaseOrder(sb, session, {
    supplier_id: SHARED, currency: '', expected_delivery: '2026-12-20', notes: ' urgent ', delivery_address: '  ',
    items: [{ product_id: P1, material_id: '', description: '', qty_ordered: '10', unit_cost: 2.5 }, { material_id: M1, qty_ordered: 3, unit_cost: '' }, { description: 'Delivery charge', qty_ordered: 1, unit_cost: 50 }],
  }, { idempotencyKey: 'po-00000001' });
  assert.equal(r.status, 201, r.body.error);
  assert.equal(sb.tables.inv_suppliers.find(s => s.id === SHARED).name, 'Shared supplier Co');
  assert.deepEqual(sb.calls[0], {
    p_payload: { supplier_id: SHARED, po_number: null, pr_id: null, currency: 'SAR', expected_delivery: '2026-12-20', notes: 'urgent', items: [
      { product_id: P1, material_id: null, description: null, qty_ordered: 10, unit_cost: 2.5 },
      { product_id: null, material_id: M1, description: null, qty_ordered: 3, unit_cost: 0 },
      { product_id: null, material_id: null, description: 'Delivery charge', qty_ordered: 1, unit_cost: 50 }] },
    p_actor: U(99), p_idempotency_key: 'po-00000001',
  });
});

test('item 19: a delivery address cannot be stored (inv_purchase_orders has no such column): refused when filled, never dropped silently', async () => {
  const sb = poDb();
  const r = await createPurchaseOrder(sb, session, { supplier_id: LOCAL, delivery_address: 'Site 4, Riyadh', items: [{ product_id: P1, qty_ordered: 1 }] });
  assert.deepEqual([r.status, r.body.error], [400, 'A delivery address cannot be stored on a purchase order (there is no such field). Put it in the notes.']);
  const e = await updatePurchaseOrder(sb, session, U(80), { delivery_address: 'Site 4' });
  assert.equal(e.status, 400);
  assert.equal(sb.calls.length, 0);
  assert.equal(require('./invTestkit').tableColumns('inv_purchase_orders').includes('delivery_address'), false);
});

test('purchase order edit: only the keys sent go to the database; "items" present replaces the lines', async () => {
  const sb = poDb();
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { notes: 'x' })).status, 200);
  assert.deepEqual(sb.calls[0].p_payload, { id: U(80), notes: 'x' });
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { supplier_id: SHARED, items: [{ product_id: P1, qty_ordered: 2 }] })).status, 200);
  assert.deepEqual(sb.calls[1].p_payload, { id: U(80), supplier_id: SHARED, items: [{ product_id: P1, material_id: null, description: null, qty_ordered: 2, unit_cost: 0 }] });
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { items: [{ product_id: P1, qty_ordered: -1 }] })).status, 400);
  assert.equal((await updatePurchaseOrder(sb, session, 'x', {})).status, 404);
  assert.equal(sb.calls.length, 2);
});

test('purchase order send / cancel: approve permission; one conditional update, so an order that moved on is refused (409), not overwritten', async () => {
  const sb = db({ inv_purchase_orders: [{ id: U(80), supplier_id: LOCAL, status: 'pending' }, { id: U(81), supplier_id: LOCAL, status: 'partial' }] });
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { action: 'send' }, { canApprove: false })).status, 403);
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { action: 'send' }, { canApprove: true })).status, 200);
  assert.equal(sb.tables.inv_purchase_orders[0].status, 'ordered');
  assert.deepEqual(await updatePurchaseOrder(sb, session, U(80), { action: 'send' }, { canApprove: true }), { status: 409, body: { error: 'Only a pending order can be sent.' } });
  const late = await updatePurchaseOrder(sb, session, U(81), { action: 'cancel' }, { canApprove: true });
  assert.deepEqual([late.status, sb.tables.inv_purchase_orders[1].status], [409, 'partial']);
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { action: 'cancel' }, { canApprove: true })).status, 200);
  assert.equal((await updatePurchaseOrder(sb, session, U(80), { action: 'cancel' }, { canApprove: true })).body.error, 'This order is already cancelled.');
  assert.equal((await updatePurchaseOrder(sb, session, U(404), { action: 'send' }, { canApprove: true })).status, 404);
});

test('purchase order delete: only without receipts; the lines go with it; unknown id is 404', async () => {
  const sb = db({
    inv_purchase_orders: [{ id: U(80), supplier_id: LOCAL, status: 'cancelled' }, { id: U(81), supplier_id: LOCAL, status: 'ordered' }],
    inv_purchase_order_items: [{ po_id: U(80), product_id: P1, qty_ordered: 1 }],
    inv_goods_receipts: [{ supplier_id: LOCAL, warehouse_id: WH, po_id: U(81) }],
  });
  assert.equal((await deletePurchaseOrder(sb, U(81))).status, 409);
  assert.equal((await deletePurchaseOrder(sb, U(80))).status, 200);
  assert.deepEqual([sb.tables.inv_purchase_orders.length, sb.tables.inv_purchase_order_items.length], [1, 0]);
  assert.equal((await deletePurchaseOrder(sb, U(404))).status, 404);
});

/* ── Suppliers ───────────────────────────────────────────────────────────── */

test('supplier list: shared master plus Inventory-only suppliers, each once, removed ones left out', async () => {
  const sb = db();
  await ensureLocalSupplier(sb, SHARED);                                                     // the reference row must not show twice
  const all = await listSuppliers(sb, { limit: 500 });
  assert.deepEqual(all.suppliers.map(s => [s.name, s.source_table, s.read_only, s.is_active]), [
    ['Dormant supplier', 'qt_suppliers', true, false],
    ['Local hardware', 'inv_suppliers', false, true],
    ['Shared supplier Co', 'qt_suppliers', true, true],
  ]);
  assert.equal(all.total, 3);
  assert.deepEqual((await listSuppliers(sb, { active: true })).suppliers.map(s => s.name), ['Local hardware', 'Shared supplier Co']);
  assert.deepEqual((await listSuppliers(sb, { search: 'SHARED.test' })).suppliers.map(s => s.name), ['Shared supplier Co']);
  const paged = await listSuppliers(sb, { page: 2, limit: 2 });
  assert.deepEqual([paged.suppliers.length, paged.total], [1, 3]);
});

test('supplier list: when the shared master cannot be read the caller is told, and Inventory-only suppliers still show', async () => {
  const sb = db();
  sb.failNext('qt_suppliers', 'select');
  const r = await listSuppliers(sb, {});
  assert.deepEqual([r.suppliers.map(s => s.name), r.master_unavailable], [['Local hardware'], true]);
});

test('mergeSuppliers is pure: a shared row wins over its reference row', () => {
  const rows = mergeSuppliers([{ id: 'a', name_en: 'Alpha', status: 'active' }], [{ id: 'a', name: 'old copy', is_active: true }, { id: 'b', name: 'Beta', is_active: false }]);
  assert.deepEqual(rows.map(r => [r.id, r.name, r.read_only, r.is_active]), [['a', 'Alpha', true, true], ['b', 'Beta', false, false]]);
});

test('ensureLocalSupplier: refreshes the reference row from the master on each use and never writes the master', async () => {
  const sb = db();
  assert.deepEqual(await ensureLocalSupplier(sb, SHARED), { supplierId: SHARED });
  sb.tables.qt_suppliers.find(s => s.id === SHARED).name = 'Shared supplier Company Ltd';   // renamed in QuotePro
  assert.deepEqual(await ensureLocalSupplier(sb, SHARED), { supplierId: SHARED });
  assert.equal(sb.tables.inv_suppliers.filter(s => s.id === SHARED).length, 1);
  assert.equal(sb.tables.inv_suppliers.find(s => s.id === SHARED).name, 'Shared supplier Company Ltd');
  assert.deepEqual(await ensureLocalSupplier(sb, LOCAL), { supplierId: LOCAL });
  assert.equal((await ensureLocalSupplier(sb, '')).problem, 'Supplier is required.');
  assert.equal((await ensureLocalSupplier(sb, '17')).problem, 'Supplier not found.');
  assert.equal(sb.writes.some(w => w.table === 'qt_suppliers'), false);
});

test('locateSupplier: shared, Inventory-only, removed from the master, missing', async () => {
  const sb = db();
  assert.equal((await locateSupplier(sb, SHARED)).shared.id, SHARED);
  assert.equal((await locateSupplier(sb, LOCAL)).local.id, LOCAL);
  assert.equal((await locateSupplier(sb, LOCAL)).shared, undefined);
  assert.equal((await locateSupplier(sb, SHARED_GONE)).removed, true);                     // item 18: not "missing", not usable
  assert.equal((await locateSupplier(sb, U(404))).missing, true);
});

/* ── Low stock ───────────────────────────────────────────────────────────── */

test('low stock: at or below a configured minimum; no minimum configured is not "low"; inactive items are left out', async () => {
  const sb = strictDb({
    inv_products: [
      { id: U(1), name: 'Below', sku: 'B', qty_on_hand: 2, min_stock_qty: 5 },
      { id: U(2), name: 'Exactly', sku: 'E', qty_on_hand: 5, min_stock_qty: 5 },
      { id: U(3), name: 'Fine', sku: 'F', qty_on_hand: 9, min_stock_qty: 5 },
      { id: U(4), name: 'No minimum', sku: 'N', qty_on_hand: 0, min_stock_qty: 0 },
      { id: U(5), name: 'Inactive', sku: 'I', qty_on_hand: 0, min_stock_qty: 5, is_active: false },
    ],
  });
  const r = await readLowStock(sb, 'inv_products', 'sku', 10);
  assert.deepEqual([r.items.map(i => i.name), r.total], [['Below', 'Exactly'], 2]);
  assert.deepEqual((await readLowStock(sb, 'inv_products', 'sku', 1)).items.map(i => i.name), ['Below']);
  assert.deepEqual(await readLowStock(sb, 'inv_materials', 'material_code', 10), { items: [], total: 0 });
  assert.deepEqual(pickLowStock([{ qty_on_hand: null, min_stock_qty: 1 }, { qty_on_hand: 3, min_stock_qty: null }]).length, 1);
});

test('low stock: a database error is returned, not read as "nothing is low"', async () => {
  const sb = strictDb();
  sb.failNext('inv_products', 'select');
  assert.ok((await readLowStock(sb, 'inv_products', 'sku')).error);
});

test('inv-2 #11: a supplier removed from the shared master never shows as an editable Inventory supplier', async () => {
  const sb = db();
  await ensureLocalSupplier(sb, SHARED);                                                     // the reference row exists
  sb.tables.qt_suppliers.find(s => s.id === SHARED).deleted_at = '2026-12-17T08:00:00+00:00'; // removed in QuotePro
  const all = await listSuppliers(sb, { limit: 500 });
  assert.equal(all.suppliers.some(s => s.id === SHARED), false);
  assert.deepEqual(mergeSuppliers([{ id: 'a', name: 'Gone', deleted_at: '2026-12-01' }], [{ id: 'a', name: 'Gone (reference)', is_active: true }]), []);

  /* master unreadable: a reference row is shown read-only, never as a supplier of Inventory's own */
  const sb2 = db();
  await ensureLocalSupplier(sb2, SHARED);
  sb2.failNext('qt_suppliers', 'select');
  const outage = await listSuppliers(sb2, { limit: 500 });
  assert.equal(outage.master_unavailable, true);
  const ref = outage.suppliers.find(s => s.id === SHARED);
  assert.ok(ref, 'the reference row is still listed during an outage');
  assert.equal(ref.read_only, true);
  assert.equal(outage.suppliers.find(s => s.name === 'Local hardware').read_only, false);
});
