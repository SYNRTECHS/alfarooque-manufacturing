'use strict';

/* Shared setup for the PGlite database tests: a real, disposable, in-process Postgres with the native-document
   migrations applied. Nothing here touches the shared Supabase project. PGlite is null when the dev dependency is
   not installed; tests then skip. */

const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const SUPABASE_DIR = path.join(__dirname, '..', '..', '..', 'supabase');
const read = name => fs.readFileSync(path.join(SUPABASE_DIR, name), 'utf8');

const TAX_5 = '00000000-0000-4000-8000-000000000005';
const TAX_15 = '00000000-0000-4000-8000-000000000015';
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const WH = '00000000-0000-4000-8000-0000000000b1';
const PRODUCT = '00000000-0000-4000-8000-0000000000c1';
const KEYS = ['sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'inventory', 'cash', 'bank'];

async function freshDb(options = {}) {
  const db = new PGlite();
  await db.exec(`
    create table platform_users (id uuid primary key default gen_random_uuid(), email text);
    create table inv_products (id uuid primary key default gen_random_uuid(), name text, qty_on_hand numeric not null default 0, updated_at timestamptz);
    create table inv_materials (id uuid primary key default gen_random_uuid(), name text, qty_on_hand numeric not null default 0, updated_at timestamptz);
    create table inv_warehouses (id uuid primary key default gen_random_uuid(), name text);
    create table inv_stock (id uuid primary key default gen_random_uuid(), product_id uuid, material_id uuid, warehouse_id uuid not null,
      location_id uuid, qty_on_hand numeric(14,4) not null default 0, qty_reserved numeric(14,4) not null default 0,
      avg_cost numeric(14,4) not null default 0, last_cost numeric(14,4), updated_at timestamptz not null default now(),
      unique (product_id, warehouse_id), unique (material_id, warehouse_id),
      check ((product_id is not null and material_id is null) or (product_id is null and material_id is not null)));
    create table inv_stock_movements (id uuid primary key default gen_random_uuid(), product_id uuid, material_id uuid, warehouse_id uuid,
      location_id uuid, movement_type text not null check (movement_type in ('receipt','issue','transfer_in','transfer_out','adjustment_in','adjustment_out','return_in','return_out')),
      qty numeric(14,4) not null, unit_cost numeric(14,4), reference text, notes text, created_by uuid, created_at timestamptz not null default now(),
      reference_type text, reference_id uuid);`);
  await db.exec(read('inv-schema-v04-accounting-schema-fix-v2.sql'));
  await db.query('insert into platform_users (id, email) values ($1, $2)', [ACTOR, 'tester@example.invalid']);
  await db.query('insert into inv_warehouses (id, name) values ($1, $2)', [WH, 'Test warehouse']);
  await db.query('insert into inv_products (id, name) values ($1, $2)', [PRODUCT, 'Test panel']);
  await db.exec(`create table acc_tax_codes (id uuid primary key default gen_random_uuid(), code text, name text, name_ar text,
                   rate_pct numeric not null, tax_type text, is_active boolean not null default true, created_at timestamptz default now());
                 insert into acc_tax_codes (id, code, name, rate_pct) values ('${TAX_5}', 'V5', 'VAT 5', 5), ('${TAX_15}', 'V15', 'VAT 15', 15);`);
  await db.exec(read('acc-schema-v05-native-documents.sql'));
  if (!options.gatesClosed) await db.exec('insert into acc_settings (native_invoice_issuing_enabled, native_bill_posting_enabled) values (true, true)');
  if (!options.noAccounts) {
    for (const [i, key] of KEYS.entries()) {
      const type = { sales: 'Revenue', output_vat: 'Liability', receivables: 'Asset', purchases: 'Expense', input_vat: 'Asset', payables: 'Liability', inventory: 'Asset', cash: 'Asset', bank: 'Asset' }[key];
      const id = (await db.query('insert into acc_chart_of_accounts (account_code, name, account_type) values ($1, $2, $3) returning id', [`T${i}`, key, type])).rows[0].id;
      await db.query('insert into acc_posting_accounts (key, account_id) values ($1, $2)', [key, id]);
    }
  }
  return db;
}

const call = async (db, fn, ...args) => {
  const sql = `select ${fn}(${args.map((a, i) => `$${i + 1}${a !== null && typeof a === 'object' ? '::jsonb' : ''}`).join(', ')}) as r`;
  return (await db.query(sql, args.map(a => (a !== null && typeof a === 'object' ? JSON.stringify(a) : a)))).rows[0].r;
};
const rejects = (promise, code) => assert.rejects(promise, error => { assert.match(String(error.message), new RegExp(`ACC:${code}`)); return true; });
const n = async (db, sql, params) => Number((await db.query(sql, params)).rows[0].n);
const money = v => Number(v).toFixed(2);

const invoicePayload = (over = {}) => ({
  customer_name: 'Test Customer', invoice_date: '2026-12-09', idempotency_key: `k-${Math.random()}`,
  lines: [{ description: 'Panel', qty: 2, unit_price: 100, discount_pct: 10, tax_rate: 15 }], ...over,
});
const billPayload = (over = {}) => ({
  vendor_name: 'Test Supplier', bill_date: '2026-12-09', idempotency_key: `b-${Math.random()}`,
  destination_type: 'warehouse', destination_warehouse_id: WH,
  lines: [{ description: 'Panel stock', qty: 10, unit_price: '12.5', tax_code_id: TAX_15, inv_product_id: PRODUCT }], ...over,
});
async function journalOf(db, entryId) {
  return (await db.query(`select c.name k, l.debit::numeric d, l.credit::numeric c from acc_journal_lines l
                           join acc_chart_of_accounts c on c.id = l.account_id where l.entry_id = $1 order by c.name`, [entryId])).rows
    .map(r => `${r.k}:${money(r.d)}/${money(r.c)}`);
}

/* v12 (adjustment notes) re-creates the v08 register view, which reads two tables owned by other migrations; minimal
   stand-ins with the columns the view uses let it apply here. */
async function withAdjustmentNotes(db) {
  await db.exec(`
    create table if not exists erp_financial_source_records (id uuid primary key default gen_random_uuid(), tenant_id text, source_system text,
      record_type text, external_id text, source_reference text, party_name text, record_date date, due_date date, currency text,
      subtotal numeric, vat_amount numeric, total_amount numeric, paid_amount numeric, balance_amount numeric, source_status text,
      created_at timestamptz default now());
    create table if not exists acc_source_corrections (id uuid primary key default gen_random_uuid(), tenant_id text, status text,
      record_type text, external_id text, field text, local_value text, source_value text);`);
  await db.exec(read('acc-schema-v12-adjustment-notes.sql'));
  return db;
}

module.exports = { PGlite, read, freshDb, withAdjustmentNotes, call, rejects, n, money, invoicePayload, billPayload, journalOf,
  TAX_5, TAX_15, ACTOR, WH, PRODUCT, KEYS };
