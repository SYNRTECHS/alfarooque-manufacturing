'use strict';

/* Master data of the Inventory app: categories, subcategories, units, brands, warehouse locations and products.
   Each function takes the Supabase client and returns { status, body } for its route, so the column names are
   checked by lib/masterData.test.js against the tables in supabase/inv-schema-*.sql.

   What was wrong before (all read from the code against the schema):
     - categories were written with a column `type`; inv_categories has no such column, so Add Category always failed;
     - locations were written with `type`; the column is `location_type`, so Add Location always failed;
     - Delete on a category, unit or brand was a hard delete that the foreign key from inv_products rejects as soon as
       the row is used. Master rows are now deactivated (is_active = false) and can be reactivated, the same rule
       products, suppliers and warehouses already follow. */

const { isUuid, findWarehouse } = require('./stockLedger');

/* Deactivation (is_active true -> false) is what DELETE does, so through an edit it needs the same permission. The
   route decides canDeactivate (lib/http.js deactivationAllowed); the default is no. Reactivation stays an edit. */
const DEACTIVATE_NEEDS_DELETE = 'Deactivating needs the delete permission.';
/* Writing is_active = false needs the delete permission, whatever the row read as: the row may have been reactivated
   by someone else between this read and the write (Codex inv-2 #10). Without the permission an is_active: false on a row
   that read as inactive is a no-op the form sent back, so it is dropped from the patch instead of being written; on a
   row that read as active it is refused. Returns a refusal, or null after cleaning the patch. */
function deactivationRefused(current, patch, canDeactivate) {
  if (patch.is_active !== false || canDeactivate) return null;
  if (current && current.is_active === false) { delete patch.is_active; return null; }
  return reply(403, { error: DEACTIVATE_NEEDS_DELETE });
}

const reply = (status, body) => ({ status, body });
const bad = error => reply(400, { error });
function failed(scope, error, message) {
  console.error(`[${scope}]`, error && error.message);
  return reply(500, { error: message });
}
const clean = value => { const s = String(value == null ? '' : value).trim(); return s || null; };
const LOCATION_TYPES = ['zone', 'rack', 'shelf', 'bin', 'floor'];

/* kind -> table, the keys of the JSON answer, the text columns a user may set, whether the table has updated_at. */
const MASTERS = {
  categories:    { table: 'inv_categories',    many: 'categories',    one: 'category',    label: 'Category',    text: ['name_ar', 'description', 'color'], touch: true },
  subcategories: { table: 'inv_subcategories', many: 'subcategories', one: 'subcategory', label: 'Subcategory', text: ['name_ar', 'description'], touch: true, parent: 'category_id' },
  units:         { table: 'inv_units',         many: 'units',         one: 'unit',        label: 'Unit',        text: ['symbol'], touch: false },
  brands:        { table: 'inv_brands',        many: 'brands',        one: 'brand',       label: 'Brand',       text: ['description'], touch: false },
};

/* Same name, ignoring case, on another row (for a subcategory: within the same category). */
async function nameTaken(sb, m, name, parentId, exceptId) {
  let query = sb.from(m.table).select('id, name');
  if (m.parent && parentId) query = query.eq(m.parent, parentId);
  const { data, error } = await query;
  if (error) return { error };
  const wanted = name.toLowerCase();
  return { taken: (data || []).some(row => String(row.id) !== String(exceptId || '') && String(row.name || '').trim().toLowerCase() === wanted) };
}

async function listMaster(sb, kind, { active = null, categoryId = null } = {}) {
  const m = MASTERS[kind];
  let query = sb.from(m.table).select('*');
  if (active !== null) query = query.eq('is_active', active);
  if (m.parent && categoryId) {
    if (!isUuid(String(categoryId))) return reply(200, { [m.many]: [] });
    query = query.eq(m.parent, categoryId);
  }
  const { data, error } = await query.order('name', { ascending: true });
  if (error) return failed(kind, error, `Could not load ${m.many}.`);
  let rows = data || [];
  if (m.parent) {
    const parents = await sb.from('inv_categories').select('id, name');
    if (parents.error) return failed(kind, parents.error, `Could not load ${m.many}.`);
    const names = new Map((parents.data || []).map(c => [String(c.id), c.name]));
    rows = rows.map(row => ({ ...row, inv_categories: { name: names.get(String(row.category_id)) || null } }));
  }
  return reply(200, { [m.many]: rows });
}

async function createMaster(sb, kind, body) {
  const m = MASTERS[kind];
  const b = body || {};
  const name = clean(b.name);
  if (!name) return bad(`${m.label} name is required.`);
  const row = { name };
  if (m.parent) {
    if (!b[m.parent]) return bad('Category is required.');
    if (!isUuid(String(b[m.parent]))) return bad('Category not found.');
    const parent = await sb.from('inv_categories').select('id').eq('id', b[m.parent]).maybeSingle();
    if (parent.error) return failed(kind, parent.error, `Could not add ${m.label.toLowerCase()}.`);
    if (!parent.data) return bad('Category not found.');
    row[m.parent] = b[m.parent];
  }
  const dup = await nameTaken(sb, m, name, row[m.parent]);
  if (dup.error) return failed(kind, dup.error, `Could not add ${m.label.toLowerCase()}.`);
  if (dup.taken) return reply(409, { error: `This ${m.label.toLowerCase()} already exists.` });
  for (const key of m.text) if (b[key] !== undefined) row[key] = clean(b[key]);
  const { data, error } = await sb.from(m.table).insert(row).select().single();
  if (error) return failed(kind, error, `Could not add ${m.label.toLowerCase()}.`);
  return reply(201, { [m.one]: data });
}

/* Only the keys present in the body change. is_active: true reactivates a deactivated row. */
async function updateMaster(sb, kind, body, { canDeactivate = false } = {}) {
  const m = MASTERS[kind];
  const b = body || {};
  if (!b.id) return bad(`${m.label} id is required.`);
  if (!isUuid(String(b.id))) return reply(404, { error: `${m.label} not found.` });
  const existing = await sb.from(m.table).select('*').eq('id', b.id).maybeSingle();
  if (existing.error) return failed(kind, existing.error, `Could not update ${m.label.toLowerCase()}.`);
  if (!existing.data) return reply(404, { error: `${m.label} not found.` });

  const patch = {};
  if (b.name !== undefined) {
    const name = clean(b.name);
    if (!name) return bad(`${m.label} name is required.`);
    patch.name = name;
  }
  if (m.parent && b[m.parent] !== undefined) {
    if (!isUuid(String(b[m.parent] || ''))) return bad('Category not found.');
    const parent = await sb.from('inv_categories').select('id').eq('id', b[m.parent]).maybeSingle();
    if (parent.error) return failed(kind, parent.error, `Could not update ${m.label.toLowerCase()}.`);
    if (!parent.data) return bad('Category not found.');
    patch[m.parent] = b[m.parent];
  }
  if (patch.name !== undefined || patch[m.parent] !== undefined) {
    const dup = await nameTaken(sb, m, patch.name || existing.data.name, m.parent ? (patch[m.parent] || existing.data[m.parent]) : null, b.id);
    if (dup.error) return failed(kind, dup.error, `Could not update ${m.label.toLowerCase()}.`);
    if (dup.taken) return reply(409, { error: `This ${m.label.toLowerCase()} already exists.` });
  }
  for (const key of m.text) if (b[key] !== undefined) patch[key] = clean(b[key]);
  if (typeof b.is_active === 'boolean') patch.is_active = b.is_active;
  const refusedDeactivation = deactivationRefused(existing.data, patch, canDeactivate);
  if (refusedDeactivation) return refusedDeactivation;
  if (Object.keys(patch).length === 0) return reply(200, { ok: true, [m.one]: existing.data });
  if (m.touch) patch.updated_at = new Date().toISOString();
  const { data, error } = await sb.from(m.table).update(patch).eq('id', b.id).select().single();
  if (error) return failed(kind, error, `Could not update ${m.label.toLowerCase()}.`);
  return reply(200, { ok: true, [m.one]: data });
}

async function deactivateMaster(sb, kind, id) {
  const m = MASTERS[kind];
  if (!id) return bad(`${m.label} id is required.`);
  const result = await updateMaster(sb, kind, { id, is_active: false }, { canDeactivate: true });   // the DELETE route checked it
  if (result.status !== 200) return result;
  return reply(200, { ok: true, deactivated: true });
}

/* ── Warehouse locations ──────────────────────────────────────────────────── */
/* The page reads and sends `type`; the column is location_type. Rows go out with both. */
const withType = row => ({ ...row, type: row.location_type || null });

async function listLocations(sb, { warehouseId = null } = {}) {
  let query = sb.from('inv_locations').select('*');
  if (warehouseId) {
    if (!isUuid(String(warehouseId))) return reply(200, { locations: [] });
    query = query.eq('warehouse_id', warehouseId);
  }
  const { data, error } = await query.order('name', { ascending: true });
  if (error) return failed('locations', error, 'Could not load locations.');
  const warehouses = await sb.from('inv_warehouses').select('id, name');
  if (warehouses.error) return failed('locations', warehouses.error, 'Could not load locations.');
  const names = new Map((warehouses.data || []).map(w => [String(w.id), w.name]));
  return reply(200, { locations: (data || []).map(row => ({ ...withType(row), inv_warehouses: { name: names.get(String(row.warehouse_id)) || null } })) });
}

function locationType(body) {
  /* The page edits `type` and sends the whole row back, so `type` wins over the location_type it was loaded with. */
  const value = body.type !== undefined ? body.type : body.location_type;
  if (value === undefined) return { absent: true };
  if (value === null || value === '') return { value: null };
  return LOCATION_TYPES.includes(value) ? { value } : { problem: `Location type must be one of: ${LOCATION_TYPES.join(', ')}.` };
}

async function createLocation(sb, body) {
  const b = body || {};
  const name = clean(b.name);
  if (!name) return bad('Location name is required.');
  if (!b.warehouse_id) return bad('Warehouse is required.');
  const wh = await findWarehouse(sb, b.warehouse_id);
  if (wh.failure) return failed('locations', wh.failure, 'Could not add location.');
  if (wh.problem) return bad(wh.problem);
  const type = locationType(b);
  if (type.problem) return bad(type.problem);
  const row = { name, code: clean(b.code), warehouse_id: wh.warehouse.id, notes: clean(b.notes), is_active: true };
  row.location_type = (!type.absent && type.value) || 'zone';              // the old route's default when none is chosen
  const { data, error } = await sb.from('inv_locations').insert(row).select().single();
  if (error) return failed('locations', error, 'Could not add location.');
  return reply(201, { location: withType(data) });
}

async function updateLocation(sb, body, { canDeactivate = false } = {}) {
  const b = body || {};
  if (!b.id) return bad('Location id is required.');
  if (!isUuid(String(b.id))) return reply(404, { error: 'Location not found.' });
  const existing = await sb.from('inv_locations').select('id, is_active').eq('id', b.id).maybeSingle();
  if (existing.error) return failed('locations', existing.error, 'Could not update location.');
  if (!existing.data) return reply(404, { error: 'Location not found.' });
  const patch = { updated_at: new Date().toISOString() };
  if (b.name !== undefined) { const name = clean(b.name); if (!name) return bad('Location name is required.'); patch.name = name; }
  if (b.code !== undefined) patch.code = clean(b.code);
  if (b.notes !== undefined) patch.notes = clean(b.notes);
  if (b.warehouse_id !== undefined) {
    const wh = await findWarehouse(sb, b.warehouse_id);
    if (wh.failure) return failed('locations', wh.failure, 'Could not update location.');
    if (wh.problem) return bad(wh.problem);
    patch.warehouse_id = wh.warehouse.id;
  }
  const type = locationType(b);
  if (type.problem) return bad(type.problem);
  if (!type.absent) patch.location_type = type.value;
  if (typeof b.is_active === 'boolean') patch.is_active = b.is_active;
  const refusedDeactivation = deactivationRefused(existing.data, patch, canDeactivate);
  if (refusedDeactivation) return refusedDeactivation;
  const { data, error } = await sb.from('inv_locations').update(patch).eq('id', b.id).select().single();
  if (error) return failed('locations', error, 'Could not update location.');
  return reply(200, { ok: true, location: withType(data) });
}

async function deactivateLocation(sb, id) {
  if (!id) return bad('Location id is required.');
  const result = await updateLocation(sb, { id, is_active: false }, { canDeactivate: true });
  return result.status === 200 ? reply(200, { ok: true }) : result;
}

/* ── Products ─────────────────────────────────────────────────────────────── */
const PRODUCT_TEXT = ['name_ar', 'sku', 'barcode', 'description', 'notes'];
const PRODUCT_LINKS = { category_id: 'inv_categories', subcategory_id: 'inv_subcategories', unit_id: 'inv_units', brand_id: 'inv_brands' };
const PRODUCT_AMOUNTS = { cost_price: false, selling_price: false, min_stock_qty: false, max_stock_qty: true, reorder_point: true };   // true: may be empty (null)

/* The columns a product form may set, validated. `partial`: only keys present in the body are returned. */
async function productFields(sb, body, partial) {
  const b = body || {};
  const row = {};
  if (!partial || b.name !== undefined) {
    const name = clean(b.name);
    if (!name) return { response: bad('Product name is required.') };
    row.name = name;
  }
  for (const key of PRODUCT_TEXT) if (b[key] !== undefined) row[key] = clean(b[key]);
  for (const [key, table] of Object.entries(PRODUCT_LINKS)) {
    if (b[key] === undefined) continue;
    if (b[key] === null || b[key] === '') { row[key] = null; continue; }
    if (!isUuid(String(b[key]))) return { response: bad(`Unknown ${key.replace('_id', '')}.`) };
    const found = await sb.from(table).select('id').eq('id', b[key]).maybeSingle();
    if (found.error) return { response: failed('products', found.error, 'Could not save product.') };
    if (!found.data) return { response: bad(`Unknown ${key.replace('_id', '')}.`) };
    row[key] = b[key];
  }
  for (const [key, nullable] of Object.entries(PRODUCT_AMOUNTS)) {
    if (b[key] === undefined) continue;
    if (b[key] === null || b[key] === '') { row[key] = nullable ? null : 0; continue; }
    const n = Number(b[key]);
    if (!Number.isFinite(n) || n < 0) return { response: bad(`${key.replace(/_/g, ' ')} must be a number that is not negative.`) };
    row[key] = n;
  }
  if (typeof b.is_active === 'boolean') row.is_active = b.is_active;
  return { row };
}

async function skuTaken(sb, sku, exceptId) {
  if (!sku) return { taken: false };
  const { data, error } = await sb.from('inv_products').select('id').eq('sku', sku);
  if (error) return { error };
  return { taken: (data || []).some(r => String(r.id) !== String(exceptId || '')) };
}

/* A new product starts with no stock. Quantity only ever changes through a stock document. */
async function createProduct(sb, session, body) {
  const fields = await productFields(sb, body, false);
  if (fields.response) return fields.response;
  const dup = await skuTaken(sb, fields.row.sku);
  if (dup.error) return failed('products', dup.error, 'Could not add product.');
  if (dup.taken) return reply(409, { error: 'This SKU is already used by another product.' });
  const { data, error } = await sb.from('inv_products').insert({ ...fields.row, qty_on_hand: 0, is_active: true, created_by: session && isUuid(String(session.sub || '')) ? session.sub : null }).select().single();
  if (error) return failed('products', error, 'Could not add product.');
  return reply(201, { product: data });
}

async function updateProduct(sb, id, body, { canDeactivate = false } = {}) {
  if (!isUuid(String(id || ''))) return reply(403, { error: 'This product is not in the local catalog (likely SmartLife-sourced) and cannot be edited here.' });
  const existing = await sb.from('inv_products').select('id, is_active').eq('id', id).maybeSingle();
  if (existing.error) return failed('products', existing.error, 'Could not update product.');
  if (!existing.data) return reply(403, { error: 'This product is not in the local catalog (likely SmartLife-sourced) and cannot be edited here.' });
  const fields = await productFields(sb, body, true);
  if (fields.response) return fields.response;
  const refusedDeactivation = deactivationRefused(existing.data, fields.row, canDeactivate);
  if (refusedDeactivation) return refusedDeactivation;
  if (fields.row.sku) {
    const dup = await skuTaken(sb, fields.row.sku, id);
    if (dup.error) return failed('products', dup.error, 'Could not update product.');
    if (dup.taken) return reply(409, { error: 'This SKU is already used by another product.' });
  }
  if (Object.keys(fields.row).length === 0) return reply(200, { ok: true });
  const { error } = await sb.from('inv_products').update({ ...fields.row, updated_at: new Date().toISOString() }).eq('id', id);
  if (error) return failed('products', error, 'Could not update product.');
  return reply(200, { ok: true });
}

/* ── Materials ────────────────────────────────────────────────────────────── */
/* Fields of QuotePro's qt_materials that inv_materials does not have (supabase/inv-schema-v01-initial.sql). The old
   routes wrote them and every insert failed; the first fix dropped them without a word. A non-empty value is now
   refused, so nobody believes a barcode or a dimension was saved when it was not. */
const MATERIAL_UNSUPPORTED = ['barcode', 'brand', 'default_waste_pct', 'height_value', 'height_unit', 'width_value', 'width_unit',
  'length_value', 'length_unit', 'thickness_value', 'thickness_unit'];
function unsupportedMaterialFields(body) {
  const b = body || {};
  const sent = MATERIAL_UNSUPPORTED.filter(key => b[key] !== undefined && b[key] !== null && String(b[key]).trim() !== '');
  return sent.length ? bad(`Inventory materials cannot store: ${sent.join(', ')}. Leave these empty (they are kept in QuotePro materials).`) : null;
}

async function deactivateProduct(sb, id) {
  return updateProduct(sb, id, { is_active: false }, { canDeactivate: true });
}

/* Update patches of the materials, warehouses and suppliers PUT routes (Codex inv-2 #13): only the keys present in the
   body change, each validated; an omitted field keeps its stored value. Before, every PUT wrote every column, so a
   reactivation-only request reset cost and minimum stock to 0 and cleared the code, description, category and unit.
   Returns { patch } or { response } (400). An empty text clears the field (null); the name cannot be cleared. */
function buildPatch(body, spec, label) {
  const b = body && typeof body === 'object' ? body : {};
  const patch = {};
  for (const [key, kind] of Object.entries(spec)) {
    if (b[key] === undefined) continue;
    const value = b[key];
    if (kind === 'name') {
      const name = clean(value);
      if (!name) return { response: bad(`${label} name is required.`) };
      patch[key] = name;
    } else if (kind === 'text') {
      patch[key] = clean(value);
    } else if (kind === 'uuid') {
      if (value === null || value === '') patch[key] = null;
      else if (isUuid(String(value))) patch[key] = String(value);
      else return { response: bad(`${key} is not valid.`) };
    } else if (kind === 'amount') {
      const n = value === '' || value === null ? 0 : Number(value);
      if (!Number.isFinite(n) || n < 0) return { response: bad(`${key} must be a number of 0 or more.`) };
      patch[key] = n;
    } else if (kind === 'boolean') {
      if (typeof value === 'boolean') patch[key] = value;
    }
  }
  return { patch };
}
const MATERIAL_FIELDS = { name: 'name', name_ar: 'text', material_code: 'text', description: 'text', category_id: 'uuid', unit_id: 'uuid', cost_price: 'amount', min_stock_qty: 'amount', is_active: 'boolean' };
const WAREHOUSE_FIELDS = { name: 'name', code: 'text', address: 'text', city: 'text', manager_id: 'uuid', is_active: 'boolean' };
const SUPPLIER_FIELDS = { name: 'name', email: 'text', phone: 'text', address: 'text', city: 'text', country: 'text', vat_number: 'text', contact_person: 'text', notes: 'text', is_active: 'boolean' };
const materialPatch = body => buildPatch(body, MATERIAL_FIELDS, 'Material');
const warehousePatch = body => buildPatch(body, WAREHOUSE_FIELDS, 'Warehouse');
const supplierPatch = body => buildPatch(body, SUPPLIER_FIELDS, 'Supplier');

module.exports = {
  materialPatch, warehousePatch, supplierPatch, deactivationRefused,
  MASTERS, LOCATION_TYPES, DEACTIVATE_NEEDS_DELETE,
  listMaster, createMaster, updateMaster, deactivateMaster,
  listLocations, createLocation, updateLocation, deactivateLocation,
  createProduct, updateProduct, deactivateProduct,
  MATERIAL_UNSUPPORTED, unsupportedMaterialFields,
};
