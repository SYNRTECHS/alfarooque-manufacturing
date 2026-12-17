'use strict';

/* Test support: a real, disposable, in-process Postgres (PGlite) with the Inventory migrations applied, and a small
   stand-in for the Supabase client on top of it (rpc + the from() calls lib/ code makes). Never imported by
   application code and never connects to anything.

   PGlite is a dev dependency of apps/accounting only (apps/accounting/lib/nativeDbTestkit.js). It is taken from
   apps/inventory first and from apps/accounting second, so these tests run without changing either package.json;
   when neither has it, PGlite is null and the database tests skip (they say so).

   Which migrations: inv-schema v01, v03, v11, v12 and v13 — every inv-schema file that creates or alters an inv_*
   table the stock documents use. v02, v04 and v06-v10 create or alter tables of other apps only (acc_*, crm_*, qt_*,
   pm_*, car_*, sales orders) and v05 alters acc_bills; they need tables these tests do not have and change no table
   used here. platform_users (owned by the shared platform migrations) and qt_suppliers (owned by QuotePro) are
   minimal stand-ins with the columns the code reads. */

const fs = require('fs');
const path = require('path');

let PGlite = null;
for (const from of [__dirname, path.join(__dirname, '..', '..', 'accounting')]) {
  try { ({ PGlite } = require(require.resolve('@electric-sql/pglite', { paths: [from] }))); break; } catch (_) { /* next */ }
}

const SQL_DIR = path.join(__dirname, '..', '..', '..', 'supabase');
const read = name => fs.readFileSync(path.join(SQL_DIR, name), 'utf8').replace(/\r\n/g, '\n');
const INV_FILES = [
  'inv-schema-v01-initial.sql',
  'inv-schema-v03-issue-transfer-reservation.sql',
  'inv-schema-v11-goods-receipt-items-fix.sql',
  'inv-schema-v12-product-source-reference.sql',
  'inv-schema-v13-stock-transactions.sql',
];

async function freshInvDb({ through = 13 } = {}) {
  if (!PGlite) throw new Error('PGlite is not installed');
  const db = new PGlite();
  await db.exec(`
    create table platform_users (id uuid primary key default gen_random_uuid(), email text, full_name text);
    create table qt_suppliers (id uuid primary key default gen_random_uuid(), name text, name_en text, name_ar text, contact_person text,
      phone text, email text, address text, vat_number text, cr_number text, payment_terms text, country text, notes text,
      status text default 'active', deleted_at timestamptz);`);
  for (const file of INV_FILES) {
    if (Number(/v(\d+)/.exec(file)[1]) > through) continue;
    /* PGlite has gen_random_uuid() built in and does not ship the pgcrypto extension v01 asks for. */
    await db.exec(read(file).replace(/create extension if not exists "pgcrypto";/i, '-- pgcrypto: built in (PGlite)'));
  }
  return db;
}

/* The migrations take ~1.5 s to apply; every test gets its own copy of one migrated data directory instead (~0.2 s). */
let template = null;
const open = new Set();
async function invDb() {
  if (!template) template = freshInvDb().then(async db => { const dump = await db.dumpDataDir('none'); await db.close(); return dump; });
  const db = new PGlite({ loadDataDir: await template });
  open.add(db);
  return db;
}
/* An open PGlite instance keeps the test process alive: the test file closes them all at the end. */
async function closeAll() {
  for (const db of open) { try { await db.close(); } catch (_) { /* already closed */ } }
  open.clear();
}

/* PostgREST-shaped error: code, message, details. */
const pgError = e => ({ code: e.code || 'XX000', message: e.message, details: e.detail || null });
const IDENT = /^[a-z_][a-z0-9_]*$/;
const ident = name => { if (!IDENT.test(name)) throw new Error(`testkit: bad identifier ${name}`); return name; };

/* The Supabase client calls lib/ code makes, translated to SQL. `calls` records every rpc for assertions. */
function pgClient(db) {
  const calls = [];
  async function rpc(fn, args = {}) {
    calls.push({ fn, args });
    const names = Object.keys(args);
    const params = names.map(n => { const v = args[n]; return v !== null && typeof v === 'object' ? JSON.stringify(v) : v; });
    const list = names.map((n, i) => `${ident(n)} => $${i + 1}${args[n] !== null && typeof args[n] === 'object' ? '::jsonb' : ''}`).join(', ');
    try {
      const result = await db.query(`select ${ident(fn)}(${list}) as r`, params);
      return { data: result.rows[0].r, error: null };
    } catch (e) {
      return { data: null, error: pgError(e) };
    }
  }

  function from(table) {
    ident(table);
    const s = { op: 'select', cols: '*', where: [], params: [], order: [], limit: null, payload: null, returning: false };
    const p = v => { s.params.push(v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v); return `$${s.params.length}`; };
    const cols = c => (c === '*' ? '*' : c.split(',').map(x => ident(x.trim())).join(', '));
    async function run() {
      let sql;
      if (s.op === 'select') {
        sql = `select ${cols(s.cols)} from ${table}`;
      } else if (s.op === 'insert') {
        const rows = Array.isArray(s.payload) ? s.payload : [s.payload];
        const keys = [...new Set(rows.flatMap(r => Object.keys(r)))].map(ident);
        sql = `insert into ${table} (${keys.join(', ')}) values ${rows.map(r => `(${keys.map(k => (r[k] === undefined ? 'default' : p(r[k]))).join(', ')})`).join(', ')}`;
      } else if (s.op === 'update') {
        sql = `update ${table} set ${Object.keys(s.payload).map(k => `${ident(k)} = ${p(s.payload[k])}`).join(', ')}`;
      } else {
        sql = `delete from ${table}`;
      }
      if (s.op !== 'insert' && s.where.length) sql += ` where ${s.where.join(' and ')}`;
      if (s.op === 'select') {
        if (s.order.length) sql += ` order by ${s.order.join(', ')}`;
        if (s.limit != null) sql += ` limit ${Number(s.limit)}`;
      } else if (s.returning) sql += ` returning ${cols(s.cols)}`;
      try {
        const result = await db.query(sql, s.params);
        return { data: s.op === 'select' || s.returning ? result.rows : null, error: null };
      } catch (e) {
        return { data: null, error: pgError(e) };
      }
    }
    const b = {
      select(c = '*') { if (s.op === 'select') s.cols = c; else { s.returning = true; s.cols = c; } return b; },
      eq(c, v) { s.where.push(`${ident(c)} = ${p(v)}`); return b; },
      neq(c, v) { s.where.push(`${ident(c)} is distinct from ${p(v)}`); return b; },
      in(c, values) { s.params.push(values.map(String)); s.where.push(`${ident(c)}::text = any($${s.params.length}::text[])`); return b; },
      is(c, v) { s.where.push(`${ident(c)} is ${v === null ? 'null' : v ? 'true' : 'false'}`); return b; },
      order(c, o) { s.order.push(`${ident(c)} ${o && o.ascending === false ? 'desc' : 'asc'}`); return b; },
      limit(n) { s.limit = n; return b; },
      insert(payload) { s.op = 'insert'; s.payload = payload; return b; },
      update(payload) { s.op = 'update'; s.payload = payload; return b; },
      delete() { s.op = 'delete'; return b; },
      async single() { const r = await run(); if (r.error) return r; return r.data && r.data.length === 1 ? { data: r.data[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }; },
      async maybeSingle() { const r = await run(); if (r.error) return r; return { data: (r.data && r.data[0]) || null, error: null }; },
      then(resolve, reject) { return run().then(resolve, reject); },
    };
    return b;
  }
  return { rpc, from, calls, db };
}

module.exports = { PGlite, freshInvDb, invDb, closeAll, pgClient, INV_FILES, read };
