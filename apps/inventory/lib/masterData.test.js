'use strict';

/* Categories, subcategories, units, brands, locations and products against the schema-checked stand-in
   (lib/invTestkit.js): list, add, edit, deactivate, reactivate, with only columns the tables have. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { strictDb } = require('./invTestkit');
const md = require('./masterData');

const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const session = { sub: U(99), role: 'admin' };

for (const kind of ['categories', 'units', 'brands']) {
  const { one, many, label } = md.MASTERS[kind];

  test(`${kind}: add, list, edit, deactivate, reactivate`, async () => {
    const sb = strictDb();
    const made = await md.createMaster(sb, kind, { name: '  Hardware  ', description: 'Door hardware', symbol: 'hw', type: 'product' });
    assert.equal(made.status, 201, made.body.error);
    assert.equal(made.body[one].name, 'Hardware');
    const id = made.body[one].id;

    const renamed = await md.updateMaster(sb, kind, { id, name: 'Ironmongery' });
    assert.deepEqual([renamed.status, renamed.body.ok, renamed.body[one].name], [200, true, 'Ironmongery']);

    const off = await md.deactivateMaster(sb, kind, id);
    assert.deepEqual([off.status, off.body.ok], [200, true]);
    assert.equal(sb.tables[md.MASTERS[kind].table].length, 1);                               // deactivated, never deleted
    assert.equal((await md.listMaster(sb, kind, { active: true })).body[many].length, 0);
    assert.equal((await md.listMaster(sb, kind, { active: false })).body[many].length, 1);
    assert.equal((await md.listMaster(sb, kind)).body[many].length, 1);

    const on = await md.updateMaster(sb, kind, { id, is_active: true });
    assert.equal(on.body[one].is_active, true);
    assert.equal(on.body[one].name, 'Ironmongery');                                           // reactivating changes nothing else
  });

  test(`${kind}: name required, duplicate name refused whatever the case, unknown id is 404`, async () => {
    const sb = strictDb();
    assert.deepEqual([(await md.createMaster(sb, kind, { name: '  ' })).status, (await md.createMaster(sb, kind, {})).body.error], [400, `${label} name is required.`]);
    const first = await md.createMaster(sb, kind, { name: 'Steel' });
    const again = await md.createMaster(sb, kind, { name: 'STEEL' });
    assert.deepEqual([again.status, again.body.error], [409, `This ${label.toLowerCase()} already exists.`]);
    const other = await md.createMaster(sb, kind, { name: 'Wood' });
    assert.equal((await md.updateMaster(sb, kind, { id: other.body[one].id, name: 'steel' })).status, 409);
    assert.equal((await md.updateMaster(sb, kind, { id: first.body[one].id, name: 'Steel' })).status, 200);      // its own name is not a duplicate
    assert.equal((await md.updateMaster(sb, kind, { id: U(404), name: 'X' })).status, 404);
    assert.equal((await md.updateMaster(sb, kind, { name: 'X' })).status, 400);
    assert.equal((await md.deactivateMaster(sb, kind, null)).status, 400);
  });
}

test('a unit used by a product is deactivated, where the old hard delete was rejected by the foreign key', async () => {
  const sb = strictDb({ inv_units: [{ id: U(1), name: 'Piece', symbol: 'pcs' }], inv_products: [{ id: U(2), name: 'Hinge', unit_id: U(1) }] });
  assert.equal((await sb.from('inv_units').delete().eq('id', U(1))).error.code, '23503');    // what DELETE did before
  const off = await md.deactivateMaster(sb, 'units', U(1));
  assert.equal(off.status, 200);
  assert.equal(sb.tables.inv_units[0].is_active, false);
  assert.equal(sb.tables.inv_products[0].unit_id, U(1));                                     // the product keeps its unit
});

test('subcategories: need an existing category, list carries the category name, same name allowed under another category', async () => {
  const sb = strictDb({ inv_categories: [{ id: U(1), name: 'Wood' }, { id: U(2), name: 'Steel' }] });
  assert.equal((await md.createMaster(sb, 'subcategories', { name: 'Sheets' })).body.error, 'Category is required.');
  assert.equal((await md.createMaster(sb, 'subcategories', { name: 'Sheets', category_id: U(404) })).body.error, 'Category not found.');
  const a = await md.createMaster(sb, 'subcategories', { name: 'Sheets', category_id: U(1), description: 'Boards' });
  assert.equal(a.status, 201, a.body.error);
  assert.equal((await md.createMaster(sb, 'subcategories', { name: 'sheets', category_id: U(1) })).status, 409);
  assert.equal((await md.createMaster(sb, 'subcategories', { name: 'Sheets', category_id: U(2) })).status, 201);
  const listed = await md.listMaster(sb, 'subcategories', { categoryId: U(1) });
  assert.deepEqual(listed.body.subcategories.map(s => [s.name, s.inv_categories.name]), [['Sheets', 'Wood']]);
  assert.deepEqual((await md.listMaster(sb, 'subcategories', { categoryId: 'abc' })).body.subcategories, []);
});

/* ── Locations ───────────────────────────────────────────────────────────── */

test('locations: the page sends `type`, the row is stored in location_type and comes back under both names', async () => {
  const sb = strictDb({ inv_warehouses: [{ id: U(1), name: 'Main store' }] });
  const made = await md.createLocation(sb, { name: 'Rack A', code: 'RA', warehouse_id: U(1), type: 'rack' });
  assert.equal(made.status, 201, made.body.error);
  assert.deepEqual([made.body.location.location_type, made.body.location.type], ['rack', 'rack']);
  const listed = await md.listLocations(sb, { warehouseId: U(1) });
  assert.deepEqual(listed.body.locations.map(l => [l.name, l.type, l.inv_warehouses.name]), [['Rack A', 'rack', 'Main store']]);

  const edited = await md.updateLocation(sb, { ...listed.body.locations[0], name: 'Rack A1', type: 'shelf' });   // the page sends the whole row back
  assert.equal(edited.status, 200, edited.body.error);
  assert.deepEqual([sb.tables.inv_locations[0].name, sb.tables.inv_locations[0].location_type], ['Rack A1', 'shelf']);

  const off = await md.deactivateLocation(sb, made.body.location.id);
  assert.deepEqual([off.status, sb.tables.inv_locations[0].is_active], [200, false]);
});

test('locations: no type chosen keeps the old default, an unknown type and a foreign warehouse are 400s', async () => {
  const sb = strictDb({ inv_warehouses: [{ id: U(1), name: 'Main store' }] });
  const made = await md.createLocation(sb, { name: 'Floor', warehouse_id: U(1), type: '' });
  assert.equal(made.body.location.location_type, 'zone');
  assert.equal((await md.createLocation(sb, { name: 'X', warehouse_id: U(1), type: 'cupboard' })).status, 400);
  assert.equal((await md.createLocation(sb, { name: 'X', warehouse_id: '2' })).status, 400);                    // a SmartLife warehouse id
  assert.equal((await md.createLocation(sb, { warehouse_id: U(1) })).body.error, 'Location name is required.');
  assert.equal((await md.createLocation(sb, { name: 'X' })).body.error, 'Warehouse is required.');
  assert.equal((await md.updateLocation(sb, { id: U(404), name: 'X' })).status, 404);
});

/* ── Products ────────────────────────────────────────────────────────────── */

function productDb() {
  return strictDb({
    inv_categories: [{ id: U(1), name: 'Hardware' }],
    inv_units: [{ id: U(2), name: 'Piece', symbol: 'pcs' }],
    inv_brands: [{ id: U(3), name: 'Dorma' }],
  });
}

test('products: add with the fields the form sends; a new product has no stock whatever the body says', async () => {
  const sb = productDb();
  const made = await md.createProduct(sb, session, {
    name: ' Door closer ', sku: 'DC-1', barcode: '6281000000012', category_id: U(1), unit_id: U(2), brand_id: U(3), subcategory_id: '',
    cost_price: '120.50', selling_price: '180', min_stock_qty: '5', max_stock_qty: '', description: 'Overhead', qty_on_hand: 999,
  });
  assert.equal(made.status, 201, made.body.error);
  const p = made.body.product;
  assert.deepEqual([p.name, p.sku, p.cost_price, p.selling_price, p.min_stock_qty, p.max_stock_qty, p.qty_on_hand, p.is_active, p.brand_id, p.created_by],
    ['Door closer', 'DC-1', 120.5, 180, 5, null, 0, true, U(3), U(99)]);
});

test('products: name required, SKU unique (409), unknown category refused, negative price refused', async () => {
  const sb = productDb();
  assert.equal((await md.createProduct(sb, session, { sku: 'X' })).body.error, 'Product name is required.');
  await md.createProduct(sb, session, { name: 'A', sku: 'A-1' });
  const dup = await md.createProduct(sb, session, { name: 'B', sku: 'A-1' });
  assert.deepEqual([dup.status, dup.body.error], [409, 'This SKU is already used by another product.']);
  assert.equal((await md.createProduct(sb, session, { name: 'C', category_id: U(404) })).status, 400);
  assert.equal((await md.createProduct(sb, session, { name: 'C', unit_id: '7' })).status, 400);
  assert.equal((await md.createProduct(sb, session, { name: 'C', cost_price: -1 })).status, 400);
  assert.equal(sb.tables.inv_products.length, 1);
});

test('products: edit changes only what is sent; the list row the page sends back (with joined fields) is accepted', async () => {
  const sb = productDb();
  const made = await md.createProduct(sb, session, { name: 'Hinge', sku: 'H-4', cost_price: 3, selling_price: 5, category_id: U(1) });
  const id = made.body.product.id;
  const pageRow = { ...made.body.product, inv_categories: { name: 'Hardware' }, category_name: 'Hardware', unit_name: null, source_table: 'inv_products', read_only: false, business_role: 'local', selling_price: '6', unit_id: '' };
  const edited = await md.updateProduct(sb, id, pageRow);
  assert.equal(edited.status, 200, edited.body.error);
  const row = sb.tables.inv_products[0];
  assert.deepEqual([row.name, row.sku, row.cost_price, row.selling_price, row.category_id, row.unit_id, row.qty_on_hand], ['Hinge', 'H-4', 3, 6, U(1), null, 0]);

  assert.equal((await md.updateProduct(sb, id, { cost_price: 4 })).status, 200);
  assert.deepEqual([sb.tables.inv_products[0].name, sb.tables.inv_products[0].cost_price], ['Hinge', 4]);        // a partial body never blanks the rest
  assert.equal((await md.updateProduct(sb, id, { name: '' })).status, 400);
});

test('products: deactivate and reactivate; a SmartLife-copy id or an unknown id is refused as read-only', async () => {
  const sb = productDb();
  const made = await md.createProduct(sb, session, { name: 'Hinge', sku: 'H-4' });
  const id = made.body.product.id;
  assert.equal((await md.deactivateProduct(sb, id)).status, 200);
  assert.equal(sb.tables.inv_products[0].is_active, false);
  assert.equal((await md.updateProduct(sb, id, { is_active: true })).status, 200);
  assert.equal(sb.tables.inv_products[0].is_active, true);
  assert.equal((await md.updateProduct(sb, '4711', { name: 'X' })).status, 403);
  assert.equal((await md.deactivateProduct(sb, U(404))).status, 403);
});

test('products: editing another product onto an existing SKU is refused; keeping its own SKU is fine', async () => {
  const sb = productDb();
  const a = await md.createProduct(sb, session, { name: 'A', sku: 'A-1' });
  const b = await md.createProduct(sb, session, { name: 'B', sku: 'B-1' });
  assert.equal((await md.updateProduct(sb, b.body.product.id, { sku: 'A-1' })).status, 409);
  assert.equal((await md.updateProduct(sb, a.body.product.id, { sku: 'A-1', name: 'A2' })).status, 200);
});

/* ── Codex review 2026-12-17, item 9: deactivation through an edit needs the delete permission ─────────────────── */

test('item 9: an edit-only user cannot deactivate through PUT (masters, locations, products); with delete permission it works; reactivation stays an edit', async () => {
  const sb = strictDb({ inv_warehouses: [{ id: U(1), name: 'Main' }] });
  for (const kind of ['categories', 'units', 'brands']) {
    const id = (await md.createMaster(sb, kind, { name: `X ${kind}` })).body[md.MASTERS[kind].one].id;
    const refused = await md.updateMaster(sb, kind, { id, is_active: false });                 // the default: no delete permission
    assert.deepEqual([refused.status, refused.body.error], [403, md.DEACTIVATE_NEEDS_DELETE], kind);
    assert.equal(sb.tables[md.MASTERS[kind].table].find(r => r.id === id).is_active, true, kind);
    assert.equal((await md.updateMaster(sb, kind, { id, name: `Y ${kind}`, is_active: true })).status, 200, kind);   // an ordinary edit still works
    assert.equal((await md.updateMaster(sb, kind, { id, is_active: false }, { canDeactivate: true })).status, 200, kind);
    assert.equal((await md.updateMaster(sb, kind, { id, is_active: false })).status, 200, kind);  // already inactive: no change, no permission needed
    assert.equal((await md.updateMaster(sb, kind, { id, is_active: true })).status, 200, kind);   // reactivate
  }
  const loc = (await md.createLocation(sb, { name: 'Bin 1', warehouse_id: U(1) })).body.location.id;
  assert.equal((await md.updateLocation(sb, { id: loc, is_active: false })).status, 403);
  assert.equal(sb.tables.inv_locations[0].is_active, true);
  assert.equal((await md.updateLocation(sb, { id: loc, is_active: false }, { canDeactivate: true })).status, 200);
  const product = (await md.createProduct(sb, session, { name: 'Hinge' })).body.product.id;
  assert.equal((await md.updateProduct(sb, product, { name: 'Hinge 2', is_active: false })).status, 403);
  assert.deepEqual([sb.tables.inv_products[0].name, sb.tables.inv_products[0].is_active], ['Hinge', true]);     // nothing of the edit applied
  assert.equal((await md.updateProduct(sb, product, { is_active: false }, { canDeactivate: true })).status, 200);
});

test('item 19: material fields inv_materials cannot store are refused when filled, accepted when empty', () => {
  assert.equal(md.unsupportedMaterialFields({ name: 'MDF', barcode: '', brand: null, height_unit: '  ' }), null);
  const refused = md.unsupportedMaterialFields({ name: 'MDF', barcode: '123', default_waste_pct: 5 });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /cannot store: barcode, default_waste_pct/);
  for (const column of md.MATERIAL_UNSUPPORTED) assert.equal(require('./invTestkit').tableColumns('inv_materials').includes(column), false, column);
});

test('inv-2 #10: without delete permission is_active=false is never written, even when the row read as inactive', async () => {
  const sb = strictDb({ inv_warehouses: [{ id: U(1), name: 'Main' }] });
  const id = (await md.createMaster(sb, 'units', { name: 'Box' })).body.unit.id;
  await md.updateMaster(sb, 'units', { id, is_active: false }, { canDeactivate: true });
  const before = sb.writes.length;
  const edit = await md.updateMaster(sb, 'units', { id, name: 'Box 2', is_active: false });     // edit-only user, inactive row
  assert.equal(edit.status, 200);
  const written = sb.writes.slice(before).filter(w => w.op === 'update');
  assert.equal(written.length, 1);
  assert.equal('is_active' in written[0].payload, false, 'a concurrent reactivation must not be undone by an edit-only user');
  const product = (await md.createProduct(sb, { sub: U(9) }, { name: 'Hinge' })).body.product.id;
  await md.updateProduct(sb, product, { is_active: false }, { canDeactivate: true });
  const mark = sb.writes.length;
  assert.equal((await md.updateProduct(sb, product, { name: 'Hinge 2', is_active: false })).status, 200);
  assert.equal(sb.writes.slice(mark).some(w => w.op === 'update' && 'is_active' in w.payload), false);
  const loc = (await md.createLocation(sb, { name: 'Bin 1', warehouse_id: U(1) })).body.location.id;
  await md.updateLocation(sb, { id: loc, is_active: false }, { canDeactivate: true });
  const m2 = sb.writes.length;
  assert.equal((await md.updateLocation(sb, { id: loc, name: 'Bin 2', is_active: false })).status, 200);
  assert.equal(sb.writes.slice(m2).some(w => w.op === 'update' && 'is_active' in w.payload), false);
});

test('inv-2 #13: an edit changes only the fields it sends; omitted fields are never reset (materials, warehouses, suppliers)', () => {
  /* a reactivation-only PUT used to reset cost and minimum stock to 0 and clear the code, description, category and unit */
  assert.deepEqual(md.materialPatch({ is_active: true }), { patch: { is_active: true } });
  assert.deepEqual(md.materialPatch({ cost_price: '12.5', min_stock_qty: 0, material_code: '' }), { patch: { cost_price: 12.5, min_stock_qty: 0, material_code: null } });
  assert.equal(md.materialPatch({ name: '  ' }).response.status, 400);
  assert.equal(md.materialPatch({ cost_price: -1 }).response.status, 400);
  assert.equal(md.materialPatch({ cost_price: 'abc' }).response.status, 400);
  assert.equal(md.materialPatch({ unit_id: 'not-a-uuid' }).response.status, 400);
  assert.deepEqual(md.materialPatch({ unit_id: '', category_id: U(3) }), { patch: { unit_id: null, category_id: U(3) } });
  assert.deepEqual(md.warehousePatch({ is_active: false }), { patch: { is_active: false } });
  assert.deepEqual(md.warehousePatch({ city: ' Riyadh ', code: '' }), { patch: { city: 'Riyadh', code: null } });
  assert.equal(md.warehousePatch({ manager_id: 'x' }).response.status, 400);
  assert.deepEqual(md.supplierPatch({ is_active: true }), { patch: { is_active: true } });
  assert.deepEqual(md.supplierPatch({ name: ' ACME ', email: '' }), { patch: { name: 'ACME', email: null } });
  assert.equal(md.supplierPatch({ name: '' }).response.status, 400);
  for (const fn of [md.materialPatch, md.warehousePatch, md.supplierPatch]) assert.deepEqual(fn({ unknown: 1, qty_on_hand: 5 }), { patch: {} });
});
