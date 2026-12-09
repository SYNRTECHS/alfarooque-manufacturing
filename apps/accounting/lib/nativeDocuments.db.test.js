'use strict';

/* Runs the native-document migration against a real, disposable, in-process Postgres (PGlite).
   Nothing here touches the shared Supabase project. Skipped when the dev dependency is not installed.
   Concurrency through independent connections is covered separately against a local PostgreSQL server. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { computeLine, computeDocument, formatHalalas } = require('./documentMath');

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

// ------------------------------------------------------------------ engine
test('JS money engine matches the SQL line rule on known cases', () => {
  const a = computeLine({ qty: 2, unit_price: 100, discount_pct: 10, tax_rate: 15 });
  assert.deepEqual([a.grossH, a.netH, a.taxH, a.totalH], [20000n, 18000n, 2700n, 20700n]);
  const b = computeLine({ qty: 3, unit_price: '0.335', tax_rate: 15 });
  assert.deepEqual([b.netH, b.taxH, b.totalH], [101n, 15n, 116n]);
  assert.equal(formatHalalas(-5n), '-0.05');
});

test('JS engine rejects bad numbers', () => {
  for (const bad of [{ qty: 0, unit_price: 1 }, { qty: 1, unit_price: 1.00001 }, { qty: 1, unit_price: 1, discount_pct: 101 }, { qty: 1, unit_price: 1, tax_rate: -1 }, { qty: '1e3', unit_price: 1 }, { qty: 1, unit_price: NaN }]) {
    assert.throws(() => computeLine(bad), /./);
  }
});

test('JS engine and SQL agree on 400 pseudo-random lines', { skip: !PGlite }, async () => {
  const db = await freshDb();
  let seed = 12345;
  const rnd = max => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % max; };
  for (let i = 0; i < 400; i += 1) {
    const qty = `${1 + rnd(200)}.${String(rnd(1000)).padStart(3, '0')}`;
    const price = `${rnd(5000)}.${String(rnd(10000)).padStart(4, '0')}`;
    const pct = `${rnd(100)}.${String(rnd(10000)).padStart(4, '0')}`;
    const rate = [0, 5, 15][rnd(3)];
    const js = computeLine({ qty, unit_price: price, discount_pct: pct, tax_rate: rate });
    const sql = (await db.query('select * from acc_compute_line($1::numeric,$2::numeric,$3::numeric,$4::numeric)', [qty, price, pct, rate])).rows[0];
    assert.deepEqual([formatHalalas(js.grossH), formatHalalas(js.netH), formatHalalas(js.taxH), formatHalalas(js.totalH)],
      [money(sql.gross), money(sql.net), money(sql.tax), money(sql.total)], `case ${qty} ${price} ${pct} ${rate}`);
  }
});

// ------------------------------------------------------------------ drafts
test('draft saves atomically with exact totals, no number, and a tax code overrides the client rate', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const payload = invoicePayload({ lines: [
    { description: 'A', qty: 2, unit_price: 100, discount_pct: 10, tax_rate: 15 },
    { description: 'B', qty: 3, unit_price: '0.335', tax_rate: 15 },
    { description: 'C', qty: 1, unit_price: 50, tax_code_id: TAX_5, tax_rate: 15 },
  ] });
  const saved = await call(db, 'acc_save_invoice', payload, ACTOR);
  const expected = computeDocument(payload.lines.map(l => (l.tax_code_id ? { ...l, tax_rate: 5 } : l)));
  assert.deepEqual([saved.invoice.status, saved.invoice.invoice_number, saved.invoice.source, saved.invoice.version], ['Draft', null, 'native', 1]);
  assert.deepEqual([money(saved.invoice.subtotal), money(saved.invoice.tax_amount), money(saved.invoice.total_amount)],
    [expected.totals.subtotal, expected.totals.tax, expected.totals.total]);
  assert.equal(Number(saved.lines[2].tax_rate), 5);
  assert.equal(saved.lines.reduce((s, l) => s + Math.round(Number(l.line_total) * 100), 0), Math.round(Number(saved.invoice.total_amount) * 100));
});

test('the same idempotency key never creates a second document', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const payload = invoicePayload({ idempotency_key: 'double-click-1' });
  const [a, b] = await Promise.all([call(db, 'acc_save_invoice', payload, ACTOR), call(db, 'acc_save_invoice', payload, ACTOR)]);
  assert.equal(a.invoice.id, b.invoice.id);
  assert.equal(await n(db, 'select count(*) n from acc_invoices'), 1);
  assert.equal(await n(db, 'select count(*) n from acc_invoice_lines'), 1);
});

test('editing needs the current version and only works on drafts; only drafts can be deleted', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const id = (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice.id;
  const edit = { ...invoicePayload(), id, expected_version: 1, customer_name: 'Renamed', lines: [{ description: 'New', qty: 1, unit_price: 10, tax_rate: 15 }] };
  const updated = await call(db, 'acc_save_invoice', edit, ACTOR);
  assert.deepEqual([updated.invoice.customer_name, updated.invoice.version, updated.lines.length], ['Renamed', 2, 1]);
  await rejects(call(db, 'acc_save_invoice', edit, ACTOR), 'STALE_VERSION');
  await call(db, 'acc_post_invoice', id, 2, ACTOR);
  await rejects(call(db, 'acc_save_invoice', { ...edit, expected_version: 3 }, ACTOR), 'NOT_DRAFT');
  await rejects(call(db, 'acc_delete_draft_invoice', id, ACTOR), 'NOT_DRAFT');
  const d = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  assert.equal((await call(db, 'acc_delete_draft_invoice', d.invoice.id, ACTOR)).deleted, true);
});

test('validation and atomic line failure leave nothing behind', { skip: !PGlite }, async () => {
  const db = await freshDb();
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ customer_name: '  ' }), ACTOR), 'CUSTOMER_REQUIRED');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [] }), ACTOR), 'NO_LINES');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 0, unit_price: 1 }] }), ACTOR), 'INVALID_QTY');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 1, unit_price: '1.00001' }] }), ACTOR), 'TOO_MANY_DECIMALS');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 1, unit_price: 1, discount_pct: 101 }] }), ACTOR), 'INVALID_DISCOUNT');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 1, unit_price: 1, tax_code_id: '00000000-0000-4000-8000-0000000000ff' }] }), ACTOR), 'UNKNOWN_TAX_CODE');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'ok', qty: 1, unit_price: 10 }, { description: 'bad', qty: 1, unit_price: -1 }] }), ACTOR), 'INVALID_PRICE');
  await rejects(call(db, 'acc_save_bill', billPayload({ destination_warehouse_id: '' }), ACTOR), 'WAREHOUSE_REQUIRED');
  assert.equal(await n(db, 'select count(*) n from acc_invoices'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_invoice_lines'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_bills'), 0);
});

// ------------------------------------------------------------------ gates
test('draft-only mode: with gates closed nothing posts, and a blocked post consumes no number', { skip: !PGlite }, async () => {
  const db = await freshDb({ gatesClosed: true });
  const inv = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const bill = await call(db, 'acc_save_bill', billPayload(), ACTOR);
  await rejects(call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR), 'ISSUING_DISABLED');
  await rejects(call(db, 'acc_post_bill', bill.bill.id, 1, ACTOR), 'POSTING_DISABLED');
  assert.equal(await n(db, 'select count(*) n from acc_document_sequences'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);
  assert.equal(await n(db, 'select count(*) n from inv_stock_movements'), 0);
});

test('missing posting accounts block posting with no partial effect', { skip: !PGlite }, async () => {
  const db = await freshDb({ noAccounts: true });
  const bill = await call(db, 'acc_save_bill', billPayload(), ACTOR);
  await rejects(call(db, 'acc_post_bill', bill.bill.id, 1, ACTOR), 'POSTING_ACCOUNT_MISSING');
  const row = (await db.query('select status, bill_number, journal_entry_id from acc_bills')).rows[0];
  assert.deepEqual([row.status, row.bill_number, row.journal_entry_id], ['Draft', null, null]);
  for (const t of ['acc_journal_entries', 'acc_journal_lines', 'inv_stock', 'inv_stock_movements', 'acc_document_sequences']) assert.equal(await n(db, `select count(*) n from ${t}`), 0, t);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 0);
});

// ------------------------------------------------------------------ purchase lifecycle
test('posting a bill: number, balanced journal, stock receipt, status Posted; retry adds nothing', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const bill = await call(db, 'acc_save_bill', billPayload(), ACTOR);
  assert.equal(money(bill.bill.total_amount), '143.75'); // 10 x 12.50 = 125.00 + 15% 18.75
  const posted = await call(db, 'acc_post_bill', bill.bill.id, 1, ACTOR);
  assert.deepEqual([posted.bill.status, posted.bill.bill_number], ['Posted', 'BILL-2026-00001']);
  assert.deepEqual(await journalOf(db, posted.bill.journal_entry_id), ['input_vat:18.75/0.00', 'payables:0.00/143.75', 'purchases:125.00/0.00']);
  const stock = (await db.query('select qty_on_hand, avg_cost from inv_stock')).rows[0];
  assert.deepEqual([Number(stock.qty_on_hand), Number(stock.avg_cost)], [10, 12.5]);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 10);
  const again = await call(db, 'acc_post_bill', bill.bill.id, 1, ACTOR);
  assert.equal(again.replayed, true);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 1);
  assert.equal(await n(db, 'select count(*) n from inv_stock_movements'), 1);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 10);
});

test('bill settlement: partial, full, overpayment rejected, payment retry safe, payment reversal', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const id = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', id, 1, ACTOR);
  const p1 = await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: id, amount: '100.00', account_key: 'bank', idempotency_key: 'pay-1' }, ACTOR);
  assert.equal(p1.payment.payment_number, 'PAY-2026-00001');
  assert.equal((await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: id, amount: '100.00', account_key: 'bank', idempotency_key: 'pay-1' }, ACTOR)).replayed, true);
  let b = (await db.query('select status, paid_amount from acc_bills')).rows[0];
  assert.deepEqual([b.status, money(b.paid_amount)], ['Partially Paid', '100.00']);
  assert.deepEqual(await journalOf(db, p1.payment.journal_entry_id), ['bank:0.00/100.00', 'payables:100.00/0.00']);
  await rejects(call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: id, amount: '43.76', account_key: 'cash' }, ACTOR), 'OVERPAYMENT');
  await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: id, amount: '43.75', account_key: 'cash', idempotency_key: 'pay-2' }, ACTOR);
  assert.equal((await db.query('select status from acc_bills')).rows[0].status, 'Paid');
  await rejects(call(db, 'acc_reverse_bill', id, 'wrong', 4, ACTOR), 'HAS_PAYMENTS');
  await call(db, 'acc_reverse_payment', p1.payment.id, 'bank error', ACTOR);
  b = (await db.query('select status, paid_amount from acc_bills')).rows[0];
  assert.deepEqual([b.status, money(b.paid_amount)], ['Partially Paid', '43.75']);
  assert.equal(await n(db, 'select count(*) n from acc_payments where reversed_at is not null'), 1);
});

test('bill reversal keeps the original, posts a linked reversal and returns the stock', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const id = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  const posted = await call(db, 'acc_post_bill', id, 1, ACTOR);
  await rejects(call(db, 'acc_reverse_bill', id, ' ', 2, ACTOR), 'REASON_REQUIRED');
  const rev = await call(db, 'acc_reverse_bill', id, 'duplicate supplier bill', 2, ACTOR);
  assert.equal(rev.bill.status, 'Reversed');
  assert.equal(rev.bill.bill_number, 'BILL-2026-00001');
  assert.deepEqual(await journalOf(db, rev.bill.reversal_entry_id), ['input_vat:0.00/18.75', 'payables:143.75/0.00', 'purchases:0.00/125.00']);
  assert.equal((await db.query('select reverses_entry_id from acc_journal_entries where id=$1', [rev.bill.reversal_entry_id])).rows[0].reverses_entry_id, posted.bill.journal_entry_id);
  assert.equal((await db.query('select status from acc_journal_entries where id=$1', [posted.bill.journal_entry_id])).rows[0].status, 'Posted', 'original entry is preserved');
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 0);
  assert.equal(await n(db, "select count(*) n from inv_stock_movements where movement_type='return_out'"), 1);
  assert.equal((await call(db, 'acc_reverse_bill', id, 'again', 3, ACTOR)).replayed, true);
});

// ------------------------------------------------------------------ sales lifecycle
test('sales: post issues stock, receipt settles, credit note reverses; insufficient stock is atomic', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const billId = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', billId, 1, ACTOR); // 10 in stock
  const tooMuch = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: [{ description: 'Panel', qty: 11, unit_price: 20, tax_rate: 15, inv_product_id: PRODUCT }] }), ACTOR);
  await rejects(call(db, 'acc_post_invoice', tooMuch.invoice.id, 1, ACTOR), 'INSUFFICIENT_STOCK');
  assert.equal((await db.query('select status, invoice_number from acc_invoices where id=$1', [tooMuch.invoice.id])).rows[0].invoice_number, null);
  assert.equal(await n(db, "select count(*) n from acc_journal_entries where source_type='invoice'"), 0);

  const inv = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: [{ description: 'Panel', qty: 4, unit_price: 20, discount_pct: 5, tax_rate: 15, inv_product_id: PRODUCT }] }), ACTOR);
  assert.equal(money(inv.invoice.total_amount), '87.40'); // 80 - 5% = 76.00 + 11.40
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  assert.deepEqual([posted.invoice.status, posted.invoice.invoice_number], ['Posted', 'INV-2026-00001']);
  assert.deepEqual(await journalOf(db, posted.invoice.journal_entry_id), ['output_vat:0.00/11.40', 'receivables:87.40/0.00', 'sales:0.00/76.00']);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 6);

  const r = await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.invoice.id, amount: '87.40', account_key: 'cash', idempotency_key: 'rc-1' }, ACTOR);
  assert.equal(r.payment.payment_number, 'RCPT-2026-00001');
  assert.equal((await db.query('select status from acc_invoices where id=$1', [inv.invoice.id])).rows[0].status, 'Paid');
  await rejects(call(db, 'acc_reverse_invoice', inv.invoice.id, 'return', 2, ACTOR), 'HAS_PAYMENTS');
  await call(db, 'acc_reverse_payment', r.payment.id, 'refund instead', ACTOR);
  const cn = await call(db, 'acc_reverse_invoice', inv.invoice.id, 'goods returned', 2, ACTOR); // payments do not bump the document version
  assert.deepEqual([cn.invoice.status, cn.invoice.credit_note_number, cn.invoice.invoice_number], ['Reversed', 'CN-2026-00001', 'INV-2026-00001']);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 10);
});

test('ledger stays balanced and the trial balance nets to zero after a full cycle', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const billId = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', billId, 1, ACTOR);
  await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: billId, amount: '143.75', account_key: 'bank' }, ACTOR);
  const invId = (await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: [{ description: 'P', qty: 2, unit_price: 30, tax_rate: 15, inv_product_id: PRODUCT }] }), ACTOR)).invoice.id;
  await call(db, 'acc_post_invoice', invId, 1, ACTOR);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries where total_debit <> total_credit'), 0);
  assert.equal(await n(db, `select count(*) n from (select entry_id from acc_journal_lines group by entry_id having sum(debit) <> sum(credit)) x`), 0);
  assert.equal(await n(db, 'select sum(debit) - sum(credit) n from acc_journal_lines'), 0);
  const tb = Object.fromEntries((await db.query(`select c.name, sum(l.debit - l.credit) bal from acc_journal_lines l join acc_chart_of_accounts c on c.id=l.account_id group by c.name`)).rows.map(r => [r.name, money(r.bal)]));
  assert.deepEqual(tb, { purchases: '125.00', input_vat: '18.75', payables: '0.00', bank: '-143.75', receivables: '69.00', sales: '-60.00', output_vat: '-9.00' });
});

test('numbering is per type and year, and every state change is audited with the actor', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const mk = async (date, key) => (await call(db, 'acc_save_invoice', invoicePayload({ invoice_date: date, idempotency_key: key }), ACTOR)).invoice.id;
  const nums = [];
  for (const [d, k] of [['2026-03-01', 'a'], ['2027-01-02', 'b'], ['2026-04-01', 'c']]) nums.push((await call(db, 'acc_post_invoice', await mk(d, k), 1, ACTOR)).invoice.invoice_number);
  assert.deepEqual(nums, ['INV-2026-00001', 'INV-2027-00001', 'INV-2026-00002']);
  const s = await call(db, 'acc_save_bill', billPayload(), ACTOR);
  await call(db, 'acc_save_bill', { ...billPayload(), id: s.bill.id, expected_version: 1 }, ACTOR);
  await call(db, 'acc_post_bill', s.bill.id, 2, ACTOR);
  await call(db, 'acc_reverse_bill', s.bill.id, 'test', 3, ACTOR);
  const rows = (await db.query('select action, actor from acc_document_audit where doc_id=$1 order by id', [s.bill.id])).rows;
  assert.deepEqual(rows.map(r => r.action), ['create', 'update', 'post', 'reverse']);
  assert.ok(rows.every(r => r.actor === ACTOR));
});
