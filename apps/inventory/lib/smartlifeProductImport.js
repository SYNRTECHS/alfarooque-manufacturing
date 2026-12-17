'use strict';

/* SmartLife item catalogue -> inv_products. Mapping and planning are pure; applyPlan() is the only function that
   writes, and scripts/import-smartlife-products.js calls it only with --apply.

   Input: the stored SmartLife product records, as GET /api/smartlife/products of the Accounting app returns them
   (id, code, name, type, unit, price, cost, category, category_id, subcategory_id, brand_id, quantity,
   alert_quantity, tax_rate, tax_method, sale_unit, purchase_unit, warehouse).

   Rules
     - QUANTITIES ARE NEVER IMPORTED. `quantity` and `warehouse` are ignored: opening stock is an accounting decision
       (date, valuation, the opening entry) and is entered afterwards as a stock document. A product is created with
       the column default, 0 on hand.
     - Every row carries its source: source_system = 'smartlife', source_record_id = the SmartLife id. A second run
       finds the row by that pair and updates it; it never creates a second one.
     - Nothing is deleted. A product that is no longer in the file is left alone.
     - A product somebody created by hand in Inventory (no source reference) is never overwritten, even when its SKU
       equals a SmartLife code: the SmartLife item is skipped and reported.
     - No value is made up. An unreadable price or tax rate skips the item with the reason; an empty one is stored as
       the column allows (0 for the two prices, which are NOT NULL; nothing for the tax rate) and counted. A negative
       tax rate ("-15%") is unreadable, not 15.
     - An edit made in Inventory wins over a later import. Every write stores the values it wrote in source_snapshot.
       On the next run a field whose current value differs from that snapshot was changed by a user: it is not
       overwritten, it is reported as a conflict (CSV and summary) and the rest of the row is still updated.
     - Before the first read or write, inv_import_preflight() must confirm every v12 column (including
       source_synced_at and source_snapshot) and the unique index on (source_system, source_record_id).

   Needs supabase/inv-schema-v12-product-source-reference.sql (tax_rate, tax_method, source_system, source_record_id,
   source_synced_at, source_snapshot on inv_products, the unique index idx_inv_products_source and the function
   inv_import_preflight). inv_products has none of these columns today. */

const SOURCE_SYSTEM = 'smartlife';
const MAX_BATCH = 500;
const DEFAULT_BATCH = 200;
const PAGE = 1000;
/* What a second run compares and, when different, updates. */
const COMPARED = ['name', 'sku', 'cost_price', 'selling_price', 'tax_rate', 'tax_method', 'min_stock_qty', 'unit_id', 'category_id', 'brand_id'];
const LINK_COLUMNS = ['unit_id', 'category_id', 'brand_id'];
/* What inv_import_preflight() must report before anything is read or written. */
const V12_COLUMNS = ['source_record_id', 'source_snapshot', 'source_synced_at', 'source_system', 'tax_method', 'tax_rate'];

const text = value => { const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim(); return s || null; };
const key = value => String(value == null ? '' : value).trim().toLowerCase();

/* '' / null -> { empty }, a number or numeric text -> { value }, anything else -> { invalid }. */
function amount(value) {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return { empty: true };
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, '').trim());
  if (!Number.isFinite(n)) return { invalid: true };
  return { value: Math.round(n * 10000) / 10000 };
}

/* 15, '15', '15%', '15.00 %', 'VAT 15%', { rate: 15 } -> 15.  null / '' -> empty.
   'Exempt', '-15%', '15-20%', '1.5.0' -> invalid: the whole text must be one non-negative number (optionally after a
   word such as VAT, optionally followed by %); a number found somewhere inside other text is not taken. */
function taxRate(value) {
  if (value && typeof value === 'object') return taxRate(value.rate !== undefined ? value.rate : value.value);
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) return { empty: true };
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= 100 ? { value } : { invalid: true };
  const m = /^\s*(?:[a-z]+\s*)?([+-]?\d+(?:\.\d+)?)\s*%?\s*$/i.exec(String(value));
  if (!m) return { invalid: true };
  const n = Number(m[1]);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? { value: n } : { invalid: true };
}

/* A name as SmartLife sends it: a string, or an object with a name. A bare number is an id, not a name. */
function nameOf(value) {
  if (value && typeof value === 'object') return text(value.name);
  if (typeof value === 'number') return null;
  const s = text(value);
  return s && !/^\d+$/.test(s) ? s : null;
}

/* The export may be one array of records, one { records: [...] } answer, or an array of such pages. */
function extractRecords(json) {
  if (Array.isArray(json)) return json.flatMap(entry => (entry && Array.isArray(entry.records) ? entry.records : [entry]));
  if (json && Array.isArray(json.records)) return json.records;
  throw new Error('The file is not a list of product records (expected an array, or an object with a "records" array).');
}

/* One SmartLife record -> { product, names, notes } or { skip: reason }.
   `lookups` (optional) resolve SmartLife ids to names: { brands: Map(id -> name), categories: Map, units: Map }. */
function mapProduct(record, lookups = {}) {
  if (!record || typeof record !== 'object') return { skip: 'not_a_record' };
  const sourceId = text(record.id);
  if (!sourceId) return { skip: 'no_source_id' };
  const name = text(record.name);
  if (!name) return { skip: 'no_name' };

  const price = amount(record.price);
  const cost = amount(record.cost);
  if (price.invalid || cost.invalid) return { skip: 'unreadable_price' };
  if ((price.value || 0) < 0 || (cost.value || 0) < 0) return { skip: 'negative_price' };
  const tax = taxRate(record.tax_rate);
  if (tax.invalid) return { skip: 'unreadable_tax_rate' };
  const alert = amount(record.alert_quantity);
  if (alert.invalid || (alert.value || 0) < 0) return { skip: 'unreadable_alert_quantity' };

  const fromLookup = (map, id) => (map && id !== null && id !== undefined && map.get(String(id))) || null;
  const unit = nameOf(record.unit) || fromLookup(lookups.units, record.unit) || nameOf(record.sale_unit);
  const category = nameOf(record.category) || fromLookup(lookups.categories, record.category_id);
  const brand = nameOf(record.brand) || fromLookup(lookups.brands, record.brand_id);

  const notes = [];
  if (price.empty) notes.push('price_empty');
  if (cost.empty) notes.push('cost_empty');
  if (tax.empty) notes.push('tax_rate_empty');
  if (!unit) notes.push('unit_unresolved');
  if (!category) notes.push('category_unresolved');
  if (!brand && record.brand_id !== null && record.brand_id !== undefined && String(record.brand_id).trim() !== '' && String(record.brand_id) !== '0') notes.push('brand_unresolved');

  return {
    product: {
      source_system: SOURCE_SYSTEM,
      source_record_id: sourceId,
      name,
      sku: text(record.code),
      cost_price: cost.empty ? 0 : cost.value,
      selling_price: price.empty ? 0 : price.value,
      tax_rate: tax.empty ? null : tax.value,
      tax_method: text(record.tax_method),
      min_stock_qty: alert.empty ? 0 : alert.value,
    },
    names: { unit, category, brand },
    notes,
  };
}

const same = (a, b) => {
  if (a === null || a === undefined || b === null || b === undefined) return (a === null || a === undefined) && (b === null || b === undefined);
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b);
  return String(a) === String(b);
};

/* records   SmartLife product records
   existing  { products: [...inv_products rows], units: [{id,name}], categories: [{id,name}], brands: [{id,name}] }
   Returns the plan: one entry per record with action insert | update | unchanged | skip, the masters that would be
   created, and the counts. Pure: nothing is read or written. */
function planImport(records, existing = {}, { lookups = {}, update = true } = {}) {
  const products = existing.products || [];
  const bySource = new Map(products.filter(p => p.source_system === SOURCE_SYSTEM && p.source_record_id != null).map(p => [String(p.source_record_id), p]));
  const bySku = new Map(products.filter(p => p.sku).map(p => [key(p.sku), p]));
  const masterIds = {
    unit: new Map((existing.units || []).map(r => [key(r.name), r.id])),
    category: new Map((existing.categories || []).map(r => [key(r.name), r.id])),
    brand: new Map((existing.brands || []).map(r => [key(r.name), r.id])),
  };
  const toCreate = { unit: new Map(), category: new Map(), brand: new Map() };
  const seenSource = new Set();
  const seenSku = new Map();
  const entries = [];
  const skipped = {};
  const notes = {};
  const skip = (record, reason, detail) => {
    skipped[reason] = (skipped[reason] || 0) + 1;
    entries.push({ action: 'skip', reason, detail: detail || null, source_record_id: record && record.id != null ? String(record.id) : null, name: record && record.name != null ? String(record.name) : null, sku: record && record.code != null ? String(record.code) : null });
  };

  for (const record of records) {
    const mapped = mapProduct(record, lookups);
    if (mapped.skip) { skip(record, mapped.skip); continue; }
    const { product, names } = mapped;
    if (seenSource.has(product.source_record_id)) { skip(record, 'duplicate_source_id_in_file'); continue; }
    seenSource.add(product.source_record_id);

    const current = bySource.get(product.source_record_id) || null;
    if (product.sku) {
      const firstInFile = seenSku.get(key(product.sku));
      if (firstInFile) { skip(record, 'duplicate_code_in_file', `same code as SmartLife item ${firstInFile}`); continue; }
      const holder = bySku.get(key(product.sku));
      if (holder && (!current || String(holder.id) !== String(current.id))) {
        skip(record, holder.source_system === SOURCE_SYSTEM ? 'code_used_by_another_imported_item' : 'code_used_by_a_product_created_in_inventory', `inv_products.id ${holder.id}`);
        continue;
      }
      seenSku.set(key(product.sku), product.source_record_id);
    }

    for (const note of mapped.notes) notes[note] = (notes[note] || 0) + 1;
    /* Names resolve to an existing master row, or to one that will be created (id filled in by applyPlan). */
    const links = {};
    for (const kind of ['unit', 'category', 'brand']) {
      const name = names[kind];
      if (!name) { links[kind] = { id: null, name: null }; continue; }
      const id = masterIds[kind].get(key(name)) || null;
      if (!id && !toCreate[kind].has(key(name))) toCreate[kind].set(key(name), name);
      links[kind] = { id, name };
    }

    if (!current) { entries.push({ action: 'insert', source_record_id: product.source_record_id, product, links, changes: [], conflicts: [] }); continue; }
    const wanted = { ...product, unit_id: links.unit.id, category_id: links.category.id, brand_id: links.brand.id };
    const differing = COMPARED.filter(column => {
      if (LINK_COLUMNS.includes(column)) {
        const link = links[column.replace('_id', '')];
        if (!link.name) return false;                      // the file names none: what is set in Inventory stays
        return link.id === null || !same(current[column], link.id);
      }
      return !same(current[column], wanted[column]);
    });
    /* A differing field the import may change is one that still holds what the import last wrote. Anything else was
       edited in Inventory since (or the row has no snapshot to tell): kept, and reported as a conflict. */
    const snapshot = current.source_snapshot && typeof current.source_snapshot === 'object' ? current.source_snapshot : null;
    const conflicts = differing.filter(column => !snapshot || !Object.prototype.hasOwnProperty.call(snapshot, column) || !same(current[column], snapshot[column]));
    const changes = differing.filter(column => !conflicts.includes(column));
    const base = { source_record_id: product.source_record_id, id: current.id, product, links, changes, conflicts, current: { ...current } };
    if (differing.length === 0) entries.push({ action: 'unchanged', ...base });
    else if (!update) { skipped.changed_but_update_disabled = (skipped.changed_but_update_disabled || 0) + 1; entries.push({ action: 'skip', reason: 'changed_but_update_disabled', detail: differing.join(' '), source_record_id: product.source_record_id, name: product.name, sku: product.sku }); }
    else if (changes.length === 0) entries.push({ action: 'conflict', ...base });
    else entries.push({ action: 'update', ...base });
  }

  const count = action => entries.filter(e => e.action === action).length;
  return {
    entries,
    masters: { units: [...toCreate.unit.values()], categories: [...toCreate.category.values()], brands: [...toCreate.brand.values()] },
    counts: { records: records.length, new: count('insert'), changed: count('update'), unchanged: count('unchanged'), skipped: count('skip'), conflicts: entries.filter(e => e.conflicts && e.conflicts.length).length },
    skipped,
    notes,
    conflicts: entries.filter(e => e.conflicts && e.conflicts.length).map(e => ({ source_record_id: e.source_record_id, id: e.id, columns: e.conflicts })),
  };
}

const csvCell = value => {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/* The planned rows, one line per SmartLife record. There is no quantity column: none is imported. */
function planToCsv(plan) {
  const header = ['action', 'reason_or_changes', 'source_system', 'source_record_id', 'sku', 'name', 'unit', 'category', 'brand', 'cost_price', 'selling_price', 'tax_rate', 'tax_method', 'min_stock_qty', 'inv_product_id'];
  const lines = [header.join(',')];
  for (const e of plan.entries) {
    const p = e.product || {};
    const kept = e.conflicts && e.conflicts.length ? `edited_in_inventory_kept: ${e.conflicts.join(' ')}` : '';
    const why = e.action === 'skip' ? [e.reason, e.detail].filter(Boolean).join(': ') : [(e.changes || []).join(' '), kept].filter(Boolean).join('; ');
    lines.push([e.action, why, SOURCE_SYSTEM, e.source_record_id, p.sku !== undefined ? p.sku : e.sku, p.name !== undefined ? p.name : e.name,
      e.links ? e.links.unit.name : '', e.links ? e.links.category.name : '', e.links ? e.links.brand.name : '',
      p.cost_price, p.selling_price, p.tax_rate, p.tax_method, p.min_stock_qty, e.id || ''].map(csvCell).join(','));
  }
  return '﻿' + lines.join('\r\n') + '\r\n';          // BOM: Excel opens Arabic names correctly
}

async function readAll(sb, table, columns) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await sb.from(table).select(columns).order('id', { ascending: true }).range(offset, offset + PAGE - 1);
    if (error) {
      if (offset > 0 && error.code === 'PGRST103') break;
      const wrapped = new Error(`Could not read ${table}: ${error.message}`);
      wrapped.code = error.code;
      throw wrapped;
    }
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

const NOT_APPLIED = 'Apply supabase/inv-schema-v12-product-source-reference.sql first; nothing was read or written.';

/* Read-only check of the target before the first read or write: every v12 column and the unique index that makes a
   second run update instead of duplicate. Throws with what is missing. */
async function preflight(sb) {
  let result;
  try { result = await sb.rpc('inv_import_preflight', {}); } catch (error) { result = { error }; }
  if (result.error || !result.data) {
    throw new Error(`The target database cannot confirm the import columns (inv_import_preflight is missing or failed). ${NOT_APPLIED}`);
  }
  const present = new Set(Array.isArray(result.data.columns) ? result.data.columns.map(String) : []);
  const missing = V12_COLUMNS.filter(column => !present.has(column));
  if (!result.data.source_unique_index) missing.push('unique index idx_inv_products_source');
  if (missing.length) throw new Error(`inv_products is missing ${missing.join(', ')}. ${NOT_APPLIED}`);
  return true;
}

/* Reads only. Fails with a clear message when the source-reference migration has not been applied. */
async function readExisting(sb) {
  await preflight(sb);
  let products;
  try {
    products = await readAll(sb, 'inv_products', 'id, sku, name, cost_price, selling_price, tax_rate, tax_method, min_stock_qty, unit_id, category_id, brand_id, source_system, source_record_id, source_snapshot');
  } catch (error) {
    if (error.code === 'PGRST204' || error.code === '42703') {
      throw new Error(`inv_products has no source reference columns. ${NOT_APPLIED}`);
    }
    throw error;
  }
  return {
    products,
    units: await readAll(sb, 'inv_units', 'id, name'),
    categories: await readAll(sb, 'inv_categories', 'id, name'),
    brands: await readAll(sb, 'inv_brands', 'id, name'),
  };
}

/* Writes the plan: missing units, categories and brands first, then new products in batches, then the changed ones.
   No delete anywhere. Stops at the first error and says how far it got; a rerun continues, because every row that
   was written is found again by its source reference. */
async function applyPlan(sb, plan, { batchSize = DEFAULT_BATCH, now = () => new Date().toISOString(), log = () => {} } = {}) {
  await preflight(sb);                                   // before ANY write, whoever calls this
  const size = Math.max(1, Math.min(MAX_BATCH, Math.floor(Number(batchSize)) || DEFAULT_BATCH));
  const done = { units: 0, categories: 0, brands: 0, inserted: 0, updated: 0, changed_since_read: [] };
  const ids = { unit: new Map(), category: new Map(), brand: new Map() };
  const tables = { unit: ['inv_units', 'units'], category: ['inv_categories', 'categories'], brand: ['inv_brands', 'brands'] };

  for (const [kind, [table, plural]] of Object.entries(tables)) {
    for (const row of await readAll(sb, table, 'id, name')) ids[kind].set(key(row.name), row.id);
    const missing = plan.masters[plural].filter(name => !ids[kind].has(key(name)));
    for (let i = 0; i < missing.length; i += size) {
      /* inv_categories and inv_brands have a description to say where the row came from; inv_units has no such column. */
      const tag = kind === 'unit' ? {} : { description: 'Created by the SmartLife item import' };
      const { data, error } = await sb.from(table).insert(missing.slice(i, i + size).map(name => ({ name, ...tag }))).select('id, name');
      if (error) throw Object.assign(new Error(`Could not create ${plural}: ${error.message}`), { done });
      for (const row of data || []) ids[kind].set(key(row.name), row.id);
      done[plural] += (data || []).length;
    }
  }
  const link = (entry, kind) => (entry.links[kind].name ? ids[kind].get(key(entry.links[kind].name)) || null : null);
  const stamp = now();

  const inserts = plan.entries.filter(e => e.action === 'insert');
  for (let i = 0; i < inserts.length; i += size) {
    const rows = inserts.slice(i, i + size).map(e => {
      const row = { ...e.product, unit_id: link(e, 'unit'), category_id: link(e, 'category'), brand_id: link(e, 'brand'), is_active: true, source_synced_at: stamp };
      return { ...row, source_snapshot: Object.fromEntries(COMPARED.map(column => [column, row[column] === undefined ? null : row[column]])) };
    });
    const { error } = await sb.from('inv_products').insert(rows);
    if (error) throw Object.assign(new Error(`Could not insert products ${i + 1} to ${i + rows.length}: ${error.message}`), { done });
    done.inserted += rows.length;
    log(`inserted ${done.inserted} of ${inserts.length}`);
  }

  for (const e of plan.entries.filter(entry => entry.action === 'update')) {
    const patch = { source_synced_at: stamp, updated_at: stamp };
    const wanted = column => (LINK_COLUMNS.includes(column) ? link(e, column.replace('_id', '')) : e.product[column]);
    for (const column of e.changes) patch[column] = wanted(column);
    /* The snapshot follows what the import wrote now; a conflicting field keeps its old snapshot value, so it stays a
       conflict until someone resolves it in Inventory. A field that already equals the file is recorded as imported. */
    const before = (e.current && e.current.source_snapshot && typeof e.current.source_snapshot === 'object') ? e.current.source_snapshot : {};
    const snapshot = { ...before };
    for (const column of COMPARED) {
      if (e.changes.includes(column)) snapshot[column] = patch[column];
      else if ((e.conflicts || []).includes(column)) continue;
      else if (LINK_COLUMNS.includes(column) && !e.links[column.replace('_id', '')].name) continue;
      else if (e.current && same(e.current[column], wanted(column))) snapshot[column] = wanted(column);
    }
    patch.source_snapshot = snapshot;
    /* Optimistic concurrency: the row is written only while every column this update changes still holds the value the
       plan read. A user who saved the product after the plan was read wins: nothing is written for that row and it is
       reported (changed_since_read); the next run sees the edit and keeps it as a conflict. */
    let query = sb.from('inv_products').update(patch).eq('id', e.id).eq('source_system', SOURCE_SYSTEM).eq('source_record_id', e.source_record_id);
    for (const column of e.changes) {
      const read = e.current ? e.current[column] : undefined;
      query = read === null || read === undefined ? query.is(column, null) : query.eq(column, read);
    }
    const { data, error } = await query.select('id');
    if (error) throw Object.assign(new Error(`Could not update the product of SmartLife item ${e.source_record_id}: ${error.message}`), { done });
    if (!data || data.length === 0) { done.changed_since_read.push(e.source_record_id); log(`SmartLife item ${e.source_record_id}: changed in Inventory since the plan was read; kept, not updated`); continue; }
    done.updated += 1;
  }
  return done;
}

module.exports = { SOURCE_SYSTEM, MAX_BATCH, DEFAULT_BATCH, COMPARED, V12_COLUMNS, preflight, amount, taxRate, nameOf, extractRecords, mapProduct, planImport, planToCsv, readExisting, applyPlan };
