'use strict';

/* Test-only helpers for settlements of imported documents (migration v19): a disposable in-process Postgres (PGlite)
   with v05, v12, v13, v14, v16, v18 and v19 applied, a made-up imported-document table, and a small stand-in for the
   Supabase client so the server modules run unchanged against that database. Every figure used with it is made up. */

const { PGlite, read, freshDb, withAdjustmentNotes, ACTOR } = require('./nativeDbTestkit');

const V19 = 'acc-schema-v19-source-settlements.sql';
const CUTOVER = '2026-12-01';

/* The imported-document table as the register, the statement and the settlement functions read it. Amounts are plain
   numeric here so a four-decimal SmartLife balance can be stored. The ledger copy has the columns v13 and v18 read. */
const SOURCE_DDL = `
  create table erp_financial_source_records (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', record_type text not null, external_id text not null, source_reference text, party_name text,
    record_date date, due_date date, currency text default 'SAR', subtotal numeric default 0, vat_amount numeric default 0,
    total_amount numeric not null default 0, paid_amount numeric not null default 0, balance_amount numeric not null default 0,
    source_status text, raw_payload jsonb not null default '{}'::jsonb, created_at timestamptz default now(),
    unique (tenant_id, source_system, record_type, external_id));
  create table erp_smartlife_account_balances (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', external_id text not null, account_number text, account_name text, balance numeric,
    raw_payload jsonb, last_synced_at timestamptz);
  create table erp_smartlife_journal_entries (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, entry_date date, entry_type text, fiscal_year text,
    posting_status text, last_synced_at timestamptz not null default now());
  create table erp_smartlife_journal_lines (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, line_index integer not null, side text not null,
    value numeric not null default 0, account_id text, account_number text, account_name text);`;

async function settlementDb({ cutover = CUTOVER } = {}) {
  const db = await freshDb();
  await db.exec(SOURCE_DDL);
  await withAdjustmentNotes(db);
  await db.exec(read('acc-schema-v13-source-payment-history.sql'));
  /* The deployed table was created by inv-schema-v02-cross-app.sql and carries this check; v05 alone does not. */
  await db.exec(`alter table acc_payment_allocations add constraint acc_pa_one_target check (
    (invoice_id is not null and bill_id is null) or (invoice_id is null and bill_id is not null))`);
  await db.exec(read('acc-schema-v14-credits-refunds.sql'));          // the kit applies v19 after this
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));   // and again after this
  await db.exec(read('acc-schema-v18-accounting-setup.sql'));
  await db.exec(read(V19));                                           // re-runnable on top of everything
  if (cutover) await db.query('update acc_settings set cutover_date = $1', [cutover]);
  return db;
}

/* One imported document. kind: 'sale' | 'purchase'. The raw payload has the keys SmartLife's own records carry. */
async function sourceDoc(db, kind, externalId, { party = 'Acme Trading', date = '2026-10-05', total = 0, paid = 0, balance = 0, vat = 0, status = null } = {}) {
  const sale = kind === 'sale';
  const raw = { id: externalId, date, reference_no: `REF-${externalId}`, [sale ? 'customer' : 'supplier']: party,
    grand_total: String(total), total_tax: String(vat), paid: String(paid), balance: String(balance) };
  await db.query(
    `insert into erp_financial_source_records (record_type, external_id, source_reference, party_name, record_date, subtotal, vat_amount,
       total_amount, paid_amount, balance_amount, source_status, raw_payload)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)`,
    [sale ? 'sales_invoice' : 'purchase_invoice', String(externalId), `REF-${externalId}`, party, date, Number(total) - Number(vat), vat, total, paid, balance, status, JSON.stringify(raw)]);
}

/* What SmartLife's read-only synchronisation does to a row: only the tests' made-up table is ever written. */
const sourceRewrite = (db, kind, externalId, { paid, balance }) => db.query(
  `update erp_financial_source_records set paid_amount = $3::numeric, balance_amount = $4::numeric,
          raw_payload = raw_payload || jsonb_build_object('paid', ($3::numeric)::text, 'balance', ($4::numeric)::text)
    where record_type = $1 and external_id = $2`, [kind === 'sale' ? 'sales_invoice' : 'purchase_invoice', String(externalId), paid, balance]);

/* A stand-in for the Supabase client over PGlite: the few query-builder calls the server modules use, answered as
   PostgREST answers them (numeric as numbers, dates as text). */
function pgSb(db) {
  const from = table => {
    const st = { cols: '*', where: [], params: [], order: [], range: null };
    const cond = (sql, value) => { st.params.push(value); st.where.push(sql.replace('?', `$${st.params.length}`)); return api; };
    const run = async () => {
      try {
        const sql = `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as rows from (select ${st.cols} from ${table}`
          + (st.where.length ? ` where ${st.where.join(' and ')}` : '')
          + (st.order.length ? ` order by ${st.order.join(', ')}` : '')
          + (st.range ? ` limit ${st.range[1] - st.range[0] + 1} offset ${st.range[0]}` : '') + ') t';
        return { data: (await db.query(sql, st.params)).rows[0].rows, error: null };
      } catch (error) { return { data: null, error }; }
    };
    const api = {
      select(cols) { st.cols = cols || '*'; return api; },
      eq: (c, v) => cond(`${c} = ?`, v), neq: (c, v) => cond(`${c} <> ?`, v), gte: (c, v) => cond(`${c} >= ?`, v),
      lte: (c, v) => cond(`${c} <= ?`, v), lt: (c, v) => cond(`${c} < ?`, v),
      in(c, list) { st.where.push(`${c} in (${list.map(v => { st.params.push(v); return `$${st.params.length}`; }).join(', ') || 'null'})`); return api; },
      not(c, op, v) { if (op !== 'is' || v !== null) throw new Error('unsupported'); st.where.push(`${c} is not null`); return api; },
      is(c, v) { if (v !== null) throw new Error('unsupported'); st.where.push(`${c} is null`); return api; },
      order(c, o = {}) { st.order.push(`${c} ${o.ascending === false ? 'desc' : 'asc'}`); return api; },
      range(a, b) { st.range = [a, b]; return api; },
      limit(n) { st.range = [0, n - 1]; return api; },
      maybeSingle: () => run().then(r => ({ data: r.data ? r.data[0] || null : null, error: r.error })),
      then: (resolve, reject) => run().then(resolve, reject),
    };
    return api;
  };
  const rpc = async (fn, args = {}) => {
    try {
      const names = Object.keys(args);
      const sql = `select ${fn}(${names.map((k, i) => `${k} => $${i + 1}${args[k] !== null && typeof args[k] === 'object' ? '::jsonb' : ''}`).join(', ')}) as r`;
      const values = names.map(k => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]));
      return { data: (await db.query(sql, values)).rows[0].r, error: null };
    } catch (error) { return { data: null, error }; }
  };
  return { from, rpc };
}

module.exports = { PGlite, read, V19, CUTOVER, ACTOR, SOURCE_DDL, settlementDb, sourceDoc, sourceRewrite, pgSb };
