'use strict';

/* The SmartLife item import: mapping, plan, CSV and the write, against the stand-in database. The write needs the
   pending migration inv-schema-v12 (source reference and tax columns), so those tests ask the stand-in for it; one
   test shows what happens when it has not been applied. No test connects to anything. All records are synthetic. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { strictDb } = require('./invTestkit');
const imp = require('./smartlifeProductImport');
const script = require('../scripts/import-smartlife-products');

const U = n => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;
const rec = (id, over = {}) => ({
  id, code: `C-${id}`, name: `Item ${id}`, type: 'standard', unit: 'Piece', price: '100.0000', cost: '60.0000', category: 'Hardware',
  category_id: 3, subcategory_id: null, brand_id: 0, quantity: '25.0000', alert_quantity: '5.0000', tax_rate: '15%', tax_method: 'exclusive',
  sale_unit: 'Piece', purchase_unit: 'Piece', warehouse: 'Main', ...over,
});
const existingOf = sb => imp.readExisting(sb);

test('mapProduct: the columns of inv_products, the source reference, and never a quantity', () => {
  const { product, names, notes } = imp.mapProduct(rec(41, { name: '  Door   closer ', code: ' DC-1 ' }));
  assert.deepEqual(product, {
    source_system: 'smartlife', source_record_id: '41', name: 'Door closer', sku: 'DC-1',
    cost_price: 60, selling_price: 100, tax_rate: 15, tax_method: 'exclusive', min_stock_qty: 5,
  });
  assert.deepEqual(names, { unit: 'Piece', category: 'Hardware', brand: null });
  assert.deepEqual(notes, []);
  assert.equal('qty_on_hand' in product, false);
  assert.equal(JSON.stringify(product).includes('25'), false);                               // the SmartLife quantity is nowhere
});

test('mapProduct: values that cannot be read skip the item with the reason; empty values are left empty and noted', () => {
  assert.deepEqual(imp.mapProduct(rec(1, { name: '   ' })), { skip: 'no_name' });
  assert.deepEqual(imp.mapProduct(rec(null)), { skip: 'no_source_id' });
  assert.deepEqual(imp.mapProduct(rec(1, { price: 'call us' })), { skip: 'unreadable_price' });
  assert.deepEqual(imp.mapProduct(rec(1, { cost: -3 })), { skip: 'negative_price' });
  assert.deepEqual(imp.mapProduct(rec(1, { tax_rate: 'Exempt' })), { skip: 'unreadable_tax_rate' });
  assert.deepEqual(imp.mapProduct('x'), { skip: 'not_a_record' });
  const gaps = imp.mapProduct(rec(2, { price: '', cost: null, tax_rate: null, unit: 7, sale_unit: null, category: null, brand_id: 12, tax_method: '' }));
  assert.deepEqual([gaps.product.selling_price, gaps.product.cost_price, gaps.product.tax_rate, gaps.product.tax_method], [0, 0, null, null]);
  assert.deepEqual(gaps.notes, ['price_empty', 'cost_empty', 'tax_rate_empty', 'unit_unresolved', 'category_unresolved', 'brand_unresolved']);
});

test('amounts and tax rates as SmartLife writes them', () => {
  assert.deepEqual([imp.amount('1,250.5000').value, imp.amount(0).value, imp.amount(' ').empty, imp.amount('abc').invalid], [1250.5, 0, true, true]);
  assert.deepEqual([imp.taxRate(15).value, imp.taxRate('15').value, imp.taxRate('15.00 %').value, imp.taxRate('VAT 15%').value, imp.taxRate({ rate: 5 }).value, imp.taxRate('0').value], [15, 15, 15, 15, 5, 0]);
  assert.deepEqual([imp.taxRate('').empty, imp.taxRate('none').invalid, imp.taxRate(150).invalid], [true, true, true]);
  assert.deepEqual([imp.nameOf('Piece'), imp.nameOf({ name: 'Box' }), imp.nameOf(7), imp.nameOf('7'), imp.nameOf('')], ['Piece', 'Box', null, null, null]);
});

test('extractRecords: an array, one API answer, or pages of answers', () => {
  assert.equal(imp.extractRecords([rec(1), rec(2)]).length, 2);
  assert.equal(imp.extractRecords({ records: [rec(1)], total: 1 }).length, 1);
  assert.equal(imp.extractRecords([{ records: [rec(1), rec(2)] }, { records: [rec(3)] }]).length, 3);
  assert.throws(() => imp.extractRecords({ total: 3 }), /not a list of product records/);
});

test('lookups resolve SmartLife ids to names when the record carries only the id', () => {
  const lookups = { brands: new Map([['12', 'Dorma']]), categories: new Map([['3', 'Hardware']]), units: new Map([['7', 'Box']]) };
  const mapped = imp.mapProduct(rec(5, { brand_id: 12, category: null, unit: 7, sale_unit: null }), lookups);
  assert.deepEqual([mapped.names, mapped.notes], [{ unit: 'Box', category: 'Hardware', brand: 'Dorma' }, []]);
});

test('plan against an empty item master: everything valid is new, duplicates and bad rows are skipped with reasons', () => {
  const plan = imp.planImport([rec(1), rec(2), rec(2), rec(3, { code: 'C-1' }), rec(4, { name: '' }), rec(5, { price: 'x' }), rec(6, { code: null })]);
  assert.deepEqual(plan.counts, { records: 7, new: 3, changed: 0, unchanged: 0, skipped: 4, conflicts: 0 });
  assert.deepEqual(plan.skipped, { duplicate_source_id_in_file: 1, duplicate_code_in_file: 1, no_name: 1, unreadable_price: 1 });
  assert.deepEqual(plan.masters, { units: ['Piece'], categories: ['Hardware'], brands: [] });
  assert.deepEqual(plan.entries.filter(e => e.action === 'insert').map(e => e.source_record_id), ['1', '2', '6']);
});

test('apply, then run again: the second run changes nothing; a changed price becomes one update; nothing is ever deleted', async () => {
  const sb = strictDb({ inv_units: [{ id: U(1), name: 'piece' }] }, { pending: true });
  const records = [rec(1), rec(2, { unit: 'Box', category: 'Timber', brand_id: 12 }), rec(3, { code: null })];
  const lookups = { brands: new Map([['12', 'Dorma']]) };

  const first = imp.planImport(records, await existingOf(sb), { lookups });
  assert.deepEqual(first.counts, { records: 3, new: 3, changed: 0, unchanged: 0, skipped: 0, conflicts: 0 });
  const done = await imp.applyPlan(sb, first, { batchSize: 2, now: () => '2026-12-14T10:00:00+00:00' });
  assert.deepEqual(done, { units: 1, categories: 2, brands: 1, inserted: 3, updated: 0, changed_since_read: [] });     // 'Piece' matched the existing 'piece'

  const rows = sb.tables.inv_products;
  assert.equal(rows.length, 3);
  const two = rows.find(r => r.source_record_id === '2');
  assert.deepEqual([two.source_system, two.name, two.sku, two.cost_price, two.selling_price, two.tax_rate, two.tax_method, two.min_stock_qty, two.is_active, two.source_synced_at],
    ['smartlife', 'Item 2', 'C-2', 60, 100, 15, 'exclusive', 5, true, '2026-12-14T10:00:00+00:00']);
  assert.equal(sb.tables.inv_units.find(u => u.id === two.unit_id).name, 'Box');
  assert.equal(sb.tables.inv_categories.find(c => c.id === two.category_id).name, 'Timber');
  assert.equal(sb.tables.inv_brands.find(b => b.id === two.brand_id).name, 'Dorma');
  assert.ok(rows.every(r => r.qty_on_hand === 0), 'no quantity is imported: SmartLife said 25, the product has 0');
  assert.equal(sb.tables.inv_stock.length + sb.tables.inv_stock_movements.length, 0);

  const second = imp.planImport(records, await existingOf(sb), { lookups });
  assert.deepEqual(second.counts, { records: 3, new: 0, changed: 0, unchanged: 3, skipped: 0, conflicts: 0 });
  assert.deepEqual(second.masters, { units: [], categories: [], brands: [] });
  const writesBefore = sb.writes.length;
  assert.deepEqual(await imp.applyPlan(sb, second), { units: 0, categories: 0, brands: 0, inserted: 0, updated: 0, changed_since_read: [] });
  assert.equal(sb.writes.length, writesBefore);

  records[0] = rec(1, { price: '120', name: 'Item 1 (new name)' });
  const third = imp.planImport(records, await existingOf(sb), { lookups });
  assert.deepEqual(third.counts, { records: 3, new: 0, changed: 1, unchanged: 2, skipped: 0, conflicts: 0 });
  assert.deepEqual(third.entries.find(e => e.action === 'update').changes, ['name', 'selling_price']);
  assert.deepEqual(await imp.applyPlan(sb, third), { units: 0, categories: 0, brands: 0, inserted: 0, updated: 1, changed_since_read: [] });
  const one = sb.tables.inv_products.find(r => r.source_record_id === '1');
  assert.deepEqual([one.name, one.selling_price, one.cost_price], ['Item 1 (new name)', 120, 60]);
  assert.equal(sb.tables.inv_products.length, 3);
  assert.equal(sb.writes.some(w => w.op === 'delete'), false);
});

test('a product removed from the file stays; --no-update leaves imported products untouched', async () => {
  const sb = strictDb({}, { pending: true });
  await imp.applyPlan(sb, imp.planImport([rec(1), rec(2)], await existingOf(sb)));
  const plan = imp.planImport([rec(1, { cost: 70 })], await existingOf(sb), { update: false });
  assert.deepEqual([plan.counts, plan.skipped], [{ records: 1, new: 0, changed: 0, unchanged: 0, skipped: 1, conflicts: 0 }, { changed_but_update_disabled: 1 }]);
  await imp.applyPlan(sb, plan);
  assert.deepEqual(sb.tables.inv_products.map(p => [p.source_record_id, p.cost_price]), [['1', 60], ['2', 60]]);
});

test('a product created by hand in Inventory is never overwritten, even with the same code', async () => {
  const sb = strictDb({ inv_products: [{ id: U(50), name: 'Hand made', sku: 'c-1', cost_price: 9 }] }, { pending: true });
  const plan = imp.planImport([rec(1), rec(2)], await existingOf(sb));
  assert.deepEqual(plan.counts, { records: 2, new: 1, changed: 0, unchanged: 0, skipped: 1, conflicts: 0 });
  assert.deepEqual(plan.skipped, { code_used_by_a_product_created_in_inventory: 1 });
  await imp.applyPlan(sb, plan);
  assert.deepEqual(sb.tables.inv_products.map(p => [p.name, p.source_system, p.cost_price]), [['Hand made', null, 9], ['Item 2', 'smartlife', 60]]);
});

test('a unit, category or brand set in Inventory is kept when the file names none', async () => {
  const sb = strictDb({ inv_brands: [{ id: U(7), name: 'Hafele' }] }, { pending: true });
  await imp.applyPlan(sb, imp.planImport([rec(1)], await existingOf(sb)));
  sb.tables.inv_products[0].brand_id = U(7);                                                 // set by a user afterwards
  const plan = imp.planImport([rec(1)], await existingOf(sb));
  assert.equal(plan.counts.unchanged, 1);
});

test('batches are limited, and a failed batch says how far it got; the rerun continues without duplicates', async () => {
  const sb = strictDb({}, { pending: true });
  const records = Array.from({ length: 7 }, (_, i) => rec(i + 1));
  const plan = imp.planImport(records, await existingOf(sb));
  const logs = [];
  await imp.applyPlan(sb, { ...plan, entries: plan.entries.slice(0, 5) }, { batchSize: 2, log: line => logs.push(line) });
  assert.deepEqual(logs, ['inserted 2 of 5', 'inserted 4 of 5', 'inserted 5 of 5']);
  const inserts = sb.writes.filter(w => w.table === 'inv_products' && w.op === 'insert');
  assert.equal(inserts.length, 5);

  sb.failNext('inv_products', 'insert');
  const resumed = imp.planImport(records, await existingOf(sb));
  assert.deepEqual(resumed.counts, { records: 7, new: 2, changed: 0, unchanged: 5, skipped: 0, conflicts: 0 });
  await assert.rejects(() => imp.applyPlan(sb, resumed), error => /Could not insert products 1 to 2/.test(error.message) && error.done.inserted === 0);
  await imp.applyPlan(sb, imp.planImport(records, await existingOf(sb)));
  assert.equal(sb.tables.inv_products.length, 7);
  assert.equal(new Set(sb.tables.inv_products.map(p => p.source_record_id)).size, 7);
});

test('without the migration the import stops before reading or writing a row', async () => {
  const sb = strictDb();                                                                     // schema v01..v11: what production has
  await assert.rejects(() => imp.readExisting(sb), /Apply supabase\/inv-schema-v12-product-source-reference\.sql first/);
  assert.equal(sb.writes.length, 0);
});

test('the CSV lists every record with its action, has no quantity column, and survives commas and quotes', () => {
  const plan = imp.planImport([rec(1, { name: 'Hinge, 4" brass' }), rec(2, { name: '' })]);
  const csv = imp.planToCsv(plan);
  const lines = csv.replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 3);
  assert.equal(lines[0], 'action,reason_or_changes,source_system,source_record_id,sku,name,unit,category,brand,cost_price,selling_price,tax_rate,tax_method,min_stock_qty,inv_product_id');
  assert.equal(/quantity|qty_on_hand/.test(lines[0]), false);
  assert.equal(lines[1], 'insert,,smartlife,1,C-1,"Hinge, 4"" brass",Piece,Hardware,,60,100,15,exclusive,5,');
  assert.equal(lines[2].startsWith('skip,no_name,smartlife,2,C-2,'), true);
});

/* ── The command line ────────────────────────────────────────────────────── */

function withFile(records, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inv-import-test-'));
  const file = path.join(dir, 'products.json');
  fs.writeFileSync(file, JSON.stringify({ records }));
  return Promise.resolve(fn(file, dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('command line: a dry run needs no connection, writes only the CSV and says quantities are not imported', async () => {
  await withFile([rec(1), rec(2), rec(3, { name: '' })], async (file, dir) => {
    const out = [];
    const result = await script.main([file], { SUPABASE_URL: 'https://ignored.example', SUPABASE_SERVICE_ROLE_KEY: 'ignored' }, line => out.push(line));
    assert.equal(result.applied, null);
    assert.equal(out[0], 'DRY RUN: nothing is written to any database.');
    assert.ok(out.some(l => /new\s+2$/.test(l)) && out.some(l => /skipped\s+1$/.test(l)) && out.some(l => /no_name\s+1$/.test(l)));
    assert.ok(out.some(l => l.includes('QUANTITIES ARE NOT IMPORTED')));
    assert.deepEqual(fs.readdirSync(dir).sort(), ['products.json', 'smartlife-products-plan.csv']);
  });
});

test('command line: --apply is refused without the dedicated variables and without the project ref typed again', async () => {
  await withFile([rec(1)], async file => {
    const app = { SUPABASE_URL: 'https://prod.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'k' };          // the application's own variables do not count
    await assert.rejects(() => script.main([file, '--apply'], app, () => {}), /needs INV_IMPORT_SUPABASE_URL and INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY\. Nothing was written/);
    const dedicated = { INV_IMPORT_SUPABASE_URL: 'https://yvzczhyluzkuhsnfckob.supabase.co', INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY: 'k' };
    await assert.rejects(() => script.main([file, '--apply'], dedicated, () => {}), /--confirm-project yvzczhyluzkuhsnfckob/);
    await assert.rejects(() => script.main([file, '--apply', '--confirm-project', 'other'], dedicated, () => {}), /--confirm-project yvzczhyluzkuhsnfckob/);
    await assert.rejects(() => script.main([file, '--compare'], app, () => {}), /--compare needs INV_IMPORT_SUPABASE_URL/);
  });
});

test('command line: arguments', () => {
  assert.deepEqual(script.parseArgs(['p.json']), { file: 'p.json', csv: null, brands: null, categories: null, units: null, compare: false, update: true, apply: false, batch: 200, confirmProject: null });
  const o = script.parseArgs(['p.json', '--csv', 'out.csv', '--batch', '50', '--no-update', '--apply', '--confirm-project', 'abcd']);
  assert.deepEqual([o.csv, o.batch, o.update, o.apply, o.confirmProject], ['out.csv', 50, false, true, 'abcd']);
  assert.throws(() => script.parseArgs([]), /Give the path/);
  assert.throws(() => script.parseArgs(['p.json', '--batch', '5000']), /1 to 500/);
  assert.throws(() => script.parseArgs(['p.json', '--force']), /Unknown option/);
  assert.throws(() => script.parseArgs(['p.json', '--csv']), /needs a value/);
  assert.equal(script.target({}), null);
  assert.equal(script.target({ INV_IMPORT_SUPABASE_URL: 'https://yvzczhyluzkuhsnfckob.supabase.co', INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY: 'k' }).ref, 'yvzczhyluzkuhsnfckob');
  assert.equal(script.target({ INV_IMPORT_SUPABASE_URL: 'https://yvzczhyluzkuhsnfckob.supabase.co/', INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY: 'k' }).url, 'https://yvzczhyluzkuhsnfckob.supabase.co');
});

/* ── Codex review 2026-12-17, items 8, 16, 17, 20 ──────────────────────────── */

test('item 16: only the exact approved https origin is accepted as the target; look-alikes and other projects are refused', () => {
  for (const url of [
    'https://abcd1234.supabase.co',                                   // another project: used to pass with --confirm-project abcd1234
    'https://yvzczhyluzkuhsnfckob.supabase.co.evil.example',          // first label matches, host does not
    'https://yvzczhyluzkuhsnfckob.evil.example',
    'http://yvzczhyluzkuhsnfckob.supabase.co',
    'https://yvzczhyluzkuhsnfckob.supabase.co:8443',
    'https://yvzczhyluzkuhsnfckob.supabase.co/rest/v1',
    'https://user@yvzczhyluzkuhsnfckob.supabase.co',
  ]) {
    assert.throws(() => script.target({ INV_IMPORT_SUPABASE_URL: url, INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY: 'k' }), /must be exactly https:\/\/yvzczhyluzkuhsnfckob\.supabase\.co/, url);
  }
});

test('item 20: a negative or embedded tax rate is unreadable, never read as 15', () => {
  for (const value of ['-15%', '-15', ' -0.5 %', '15-20%', 'VAT -15%', '1.5.0', 'up to 15%', -15]) assert.equal(imp.taxRate(value).invalid, true, String(value));
  assert.deepEqual(imp.mapProduct(rec(1, { tax_rate: '-15%' })), { skip: 'unreadable_tax_rate' });
  assert.deepEqual([imp.taxRate('+15%').value, imp.taxRate(' 5 % ').value, imp.taxRate('vat15').value], [15, 5, 15]);
});

test('item 17: the preflight must confirm every v12 column and the unique index before anything is read or written', async () => {
  const complete = { columns: imp.V12_COLUMNS, source_unique_index: true };
  /* a database with the columns but one missing, or without the index, or without the function: nothing happens */
  for (const [answer, pattern] of [
    [{ ...complete, columns: imp.V12_COLUMNS.filter(c => c !== 'source_snapshot') }, /missing source_snapshot/],
    [{ ...complete, columns: imp.V12_COLUMNS.filter(c => c !== 'source_synced_at') }, /missing source_synced_at/],
    [{ ...complete, source_unique_index: false }, /missing unique index idx_inv_products_source/],
  ]) {
    const sb = strictDb({}, { pending: true, rpc: { inv_import_preflight: () => answer } });
    await assert.rejects(() => imp.readExisting(sb), pattern);
    await assert.rejects(() => imp.applyPlan(sb, imp.planImport([rec(1)])), pattern);
    assert.equal(sb.writes.length, 0);
  }
  const sb = strictDb();                                                                    // v01..v11: no function at all
  await assert.rejects(() => imp.applyPlan(sb, imp.planImport([rec(1)])), /inv_import_preflight is missing/);
  assert.equal(sb.writes.length, 0);
  assert.equal(await imp.preflight(strictDb({}, { pending: true })), true);                 // the parsed v12 file passes
});

test('item 8: a field edited in Inventory after the import is kept and reported as a conflict; the rest still updates', async () => {
  const sb = strictDb({}, { pending: true });
  await imp.applyPlan(sb, imp.planImport([rec(1), rec(2)], await existingOf(sb)));
  const one = sb.tables.inv_products.find(r => r.source_record_id === '1');
  assert.deepEqual([one.source_snapshot.selling_price, one.source_snapshot.cost_price, one.source_snapshot.name], [100, 60, 'Item 1']);

  one.selling_price = 95;                                                                   // a user changes the price in Inventory
  const plan = imp.planImport([rec(1, { price: '120', cost: '70' }), rec(2)], await existingOf(sb));
  assert.deepEqual(plan.counts, { records: 2, new: 0, changed: 1, unchanged: 1, skipped: 0, conflicts: 1 });
  const entry = plan.entries.find(e => e.source_record_id === '1');
  assert.deepEqual([entry.action, entry.changes, entry.conflicts], ['update', ['cost_price'], ['selling_price']]);
  assert.deepEqual(plan.conflicts, [{ source_record_id: '1', id: one.id, columns: ['selling_price'] }]);
  assert.match(imp.planToCsv(plan), /cost_price; edited_in_inventory_kept: selling_price/);

  await imp.applyPlan(sb, plan);
  assert.deepEqual([one.selling_price, one.cost_price], [95, 70]);                          // the edit survived, the cost followed the file
  assert.deepEqual([one.source_snapshot.selling_price, one.source_snapshot.cost_price], [100, 70]);

  /* run again with the same file: still a conflict (nothing resolved it), nothing written */
  const again = imp.planImport([rec(1, { price: '120', cost: '70' }), rec(2)], await existingOf(sb));
  assert.deepEqual([again.entries[0].action, again.entries[0].conflicts], ['conflict', ['selling_price']]);
  const before = sb.writes.length;
  assert.deepEqual(await imp.applyPlan(sb, again), { units: 0, categories: 0, brands: 0, inserted: 0, updated: 0, changed_since_read: [] });
  assert.equal(sb.writes.length, before);

  /* a row with no snapshot (it cannot tell what was imported) is never overwritten either */
  one.source_snapshot = null;
  const noSnapshot = imp.planImport([rec(1, { cost: '80' })], await existingOf(sb));
  assert.deepEqual([noSnapshot.entries[0].action, noSnapshot.entries[0].conflicts], ['conflict', ['cost_price', 'selling_price']]);
});

test('inv-2 #5: a field edited between the plan and the write is never overwritten; the row is reported, not updated', async () => {
  const sb = strictDb({}, { pending: true });
  await imp.applyPlan(sb, imp.planImport([rec(1), rec(2, { tax_method: null })], await existingOf(sb)));
  const one = sb.tables.inv_products.find(r => r.source_record_id === '1');
  const two = sb.tables.inv_products.find(r => r.source_record_id === '2');
  assert.equal(two.tax_method, null);

  const plan = imp.planImport([rec(1, { price: '120' }), rec(2, { tax_method: 'inclusive' })], await existingOf(sb));
  assert.deepEqual(plan.entries.map(e => [e.action, e.changes]), [['update', ['selling_price']], ['update', ['tax_method']]]);
  one.selling_price = 95;                                   // a user saves a price after the plan was read
  const done = await imp.applyPlan(sb, plan);
  assert.deepEqual(done, { units: 0, categories: 0, brands: 0, inserted: 0, updated: 1, changed_since_read: ['1'] });
  assert.equal(one.selling_price, 95);                      // the user's edit survived
  assert.equal(one.source_snapshot.selling_price, 100);     // the snapshot still says what the import last wrote
  assert.equal(two.tax_method, 'inclusive');                // a column that was null (matched with is null) updates
});
