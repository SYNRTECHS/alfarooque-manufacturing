'use strict';

/* Data export: the catalogue and request rules, the CSV writer, and the store against a real disposable Postgres
   (PGlite) with migration v42: paging that skips and repeats nothing, the row limit that refuses instead of cutting,
   date filters, dropped columns, and one append-only audit row per download. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const e = require('./dataExport');
const store = require('./dataExportStore');
const { pgDb } = require('./pgSupabaseTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const V42 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v42-data-export.sql'), 'utf8');
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const skip = !PGlite;

test('the catalogue lists no table that holds a secret, and every ordering ends in a unique key', () => {
  const tables = Object.values(e.DATASETS).map(d => d.table);
  for (const t of tables) assert.doesNotMatch(t, /zatca|certificate|integration|whatsapp|secret|token|key/i, t);
  assert.ok(tables.includes('acc_chart_of_accounts') && tables.includes('acc_ledger_all_lines'));
  for (const [k, d] of Object.entries(e.DATASETS)) { assert.ok(Array.isArray(d.order) && d.order.length >= 1, k); assert.ok(d.en && d.ar, k); }
  assert.deepEqual(e.DATASETS.source_documents.drop, ['raw_payload']);
});

test('cleanRequest: dataset, format, dates, required range, range length', () => {
  assert.equal(e.cleanRequest({ dataset: 'chart_of_accounts' }).format, 'csv');
  assert.throws(() => e.cleanRequest({ dataset: 'acc_zatca_certificates' }), x => x.code === 'UNKNOWN_DATASET');
  assert.throws(() => e.cleanRequest({ dataset: 'chart_of_accounts', format: 'pdf' }), x => x.code === 'INVALID_FORMAT');
  assert.throws(() => e.cleanRequest({ dataset: 'ledger_lines' }), x => x.code === 'RANGE_REQUIRED');
  assert.throws(() => e.cleanRequest({ dataset: 'ledger_lines', from: '2026-01-01', to: '2027-12-31' }), x => x.code === 'RANGE_TOO_LONG');
  assert.throws(() => e.cleanRequest({ dataset: 'ledger_lines', from: '2026-02-30', to: '2026-03-01' }), x => x.code === 'INVALID_DATE');
  assert.throws(() => e.cleanRequest({ dataset: 'ledger_lines', from: '2026-03-01', to: '2026-01-01' }), x => x.code === 'INVALID_DATE_RANGE');
  assert.throws(() => e.cleanRequest({ dataset: 'chart_of_accounts', from: '2026-01-01' }), x => x.code === 'NO_DATE_FILTER');
  const ok = e.cleanRequest({ dataset: 'invoices', from: '2026-01-01', format: 'xlsx' });
  assert.deepEqual([ok.key, ok.from, ok.to, ok.format], ['invoices', '2026-01-01', null, 'xlsx']);
});

test('toCsv quotes commas, quotes and line breaks, keeps Arabic, starts with a byte-order mark', () => {
  const csv = e.toCsv(['a', 'b', 'c'], [{ a: 'x,y', b: 'say "hi"', c: 'سطر\nثان' }, { a: null, b: 0, c: { k: 1 } }]);
  assert.equal(csv.charCodeAt(0), 0xFEFF);
  assert.equal(csv, '﻿a,b,c\r\n"x,y","say ""hi""","سطر\nثان"\r\n,0,"{""k"":1}"\r\n');
  assert.deepEqual(e.columnsOf([{ a: 1, raw_payload: 2 }, { b: 3 }], ['raw_payload']), ['a', 'b']);
});

async function fresh(n) {
  const db = new PGlite();
  await db.exec('create table acc_demo (id integer primary key, d date, group_key text, raw_payload text)');
  for (let i = 1; i <= n; i++) await db.query('insert into acc_demo values ($1, $2, $3, $4)', [i, `2026-01-${String((i % 28) + 1).padStart(2, '0')}`, `g${i % 3}`, 'secret']);
  await db.exec(V42);
  return { db, sb: pgDb(db) };
}
const req = (extra = {}) => ({ key: 'demo', def: { table: 'acc_demo', order: ['d', 'id'], dateColumn: 'd', drop: ['raw_payload'] }, format: 'csv', from: null, to: null, ...extra });

test('store: paging over 2,500 rows returns each row once, in order; dropped columns are gone', { skip }, async () => {
  const { db, sb } = await fresh(2500);
  const out = await store.readDataset(sb, req());
  assert.equal(out.row_count, 2500);
  assert.equal(new Set(out.rows.map(r => r.id)).size, 2500, 'no row repeated, none skipped across pages');
  const keys = out.rows.map(r => `${r.d}|${String(r.id).padStart(5, '0')}`);
  assert.deepEqual(keys, [...keys].sort());
  assert.deepEqual([...out.columns].sort(), ['d', 'group_key', 'id']);
  await db.close();
});

test('store: date filters are inclusive; more rows than the limit is refused, not cut', { skip }, async () => {
  const { db, sb } = await fresh(300);
  const one = await store.readDataset(sb, req({ from: '2026-01-05', to: '2026-01-05' }));
  assert.ok(one.row_count > 0 && one.rows.every(r => String(r.d).slice(0, 10) === '2026-01-05'));
  const realMax = e.XLSX_MAX_ROWS;
  e.XLSX_MAX_ROWS = 100;   // the limit is read at call time
  await assert.rejects(store.readDataset(sb, req({ format: 'xlsx' })), x => x.code === 'TOO_MANY_ROWS' && x.status === 413);
  e.XLSX_MAX_ROWS = realMax;
  await db.close();
});

test('store: one audit row per download, append-only, newest first; a missing table is an empty log', { skip }, async () => {
  const { db, sb } = await fresh(1);
  await store.writeAudit(sb, req(), 12, ACTOR);
  await store.writeAudit(sb, req({ format: 'xlsx', from: '2026-01-01', to: '2026-02-01' }), 3, ACTOR);
  const log = await store.recent(sb);
  assert.equal(log.length, 2); assert.equal(log[0].row_count, 3); assert.deepEqual(log[0].params, { from: '2026-01-01', to: '2026-02-01' });
  await assert.rejects(db.query("update acc_export_audit set row_count = 0"), /ACC:AUDIT_APPEND_ONLY/);
  await assert.rejects(db.query('delete from acc_export_audit'), /ACC:AUDIT_APPEND_ONLY/);
  await assert.rejects(store.writeAudit(sb, req({ format: 'pdf' }), 1, ACTOR), () => true, 'a format outside the check is refused by the database');
  const bare = new PGlite();
  assert.deepEqual(await store.recent(pgDb(bare)), []);
  await bare.close(); await db.close();
});

test('a database fault never leaks its text', () => {
  assert.equal(store.fromDb({ message: 'relation "acc_x" does not exist', code: '42P01' }).code, 'DATASET_NOT_AVAILABLE');
  const generic = store.fromDb({ message: 'password authentication failed 10.3.3.3' });
  assert.equal(generic.status, 500); assert.doesNotMatch(generic.message, /password|10\.3/);
});
