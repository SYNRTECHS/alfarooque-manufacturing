'use strict';

/* Runs the native-document migration against a real, disposable, in-process Postgres (PGlite).
   Nothing here touches the shared Supabase project. Skipped when the dev dependency is not installed. */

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

async function freshDb(options = {}) {
  const db = new PGlite();
  await db.exec(`
    create table platform_users (id uuid primary key default gen_random_uuid(), email text);
    create table inv_products (id uuid primary key default gen_random_uuid());
    create table inv_materials (id uuid primary key default gen_random_uuid());`);
  await db.exec(read('inv-schema-v04-accounting-schema-fix-v2.sql'));
  await db.query('insert into platform_users (id, email) values ($1, $2)', [ACTOR, 'tester@example.invalid']);
  await db.exec(`create table acc_tax_codes (id uuid primary key default gen_random_uuid(), code text, name text, name_ar text,
                   rate_pct numeric not null, tax_type text, is_active boolean not null default true, created_at timestamptz default now());
                 insert into acc_tax_codes (id, code, name, rate_pct) values ('${TAX_5}', 'V5', 'VAT 5', 5), ('${TAX_15}', 'V15', 'VAT 15', 15);`);
  await db.exec(read('acc-schema-v05-native-documents.sql'));
  if (!options.gateClosed) await db.exec('insert into acc_settings (native_invoice_issuing_enabled) values (true)');
  return db;
}

const call = async (db, fn, ...args) => {
  const placeholders = args.map((_, i) => `$${i + 1}`).join(', ');
  const types = args.map(a => (a !== null && typeof a === 'object' ? '::jsonb' : ''));
  const sql = `select ${fn}(${args.map((_, i) => `$${i + 1}${types[i]}`).join(', ')}) as r`;
  void placeholders;
  const res = await db.query(sql, args.map(a => (a !== null && typeof a === 'object' ? JSON.stringify(a) : a)));
  return res.rows[0].r;
};
const rejects = (promise, code) => assert.rejects(promise, error => { assert.match(String(error.message), new RegExp(`ACC:${code}`)); return true; });

const invoicePayload = (over = {}) => ({
  customer_name: 'Test Customer', invoice_date: '2026-12-09', idempotency_key: `k-${Math.random()}`,
  lines: [{ description: 'Panel', qty: 2, unit_price: 100, discount_pct: 10, tax_rate: 15 }],
  ...over,
});

test('JS money engine matches the SQL line rule on known cases', () => {
  const a = computeLine({ qty: 2, unit_price: 100, discount_pct: 10, tax_rate: 15 });
  assert.deepEqual([a.grossH, a.netH, a.taxH, a.totalH], [20000n, 18000n, 2700n, 20700n]);
  const b = computeLine({ qty: 3, unit_price: '0.335', tax_rate: 15 }); // 1.005 -> 1.01 half-up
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
      [Number(sql.gross).toFixed(2), Number(sql.net).toFixed(2), Number(sql.tax).toFixed(2), Number(sql.total).toFixed(2)], `case ${qty} ${price} ${pct} ${rate}`);
  }
});

test('draft saves atomically with exact totals and no number; reopen returns the same data', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const payload = invoicePayload({ lines: [
    { description: 'A', qty: 2, unit_price: 100, discount_pct: 10, tax_rate: 15 },
    { description: 'B', qty: 3, unit_price: '0.335', tax_rate: 15 },
    { description: 'C', qty: 1, unit_price: 50, tax_code_id: TAX_5, tax_rate: 15 },
  ] });
  const saved = await call(db, 'acc_save_invoice', payload, ACTOR);
  const expected = computeDocument(payload.lines.map(l => (l.tax_code_id ? { ...l, tax_rate: 5 } : l)));
  assert.equal(saved.invoice.status, 'Draft');
  assert.equal(saved.invoice.invoice_number, null);
  assert.equal(saved.invoice.source, 'native');
  assert.equal(saved.invoice.version, 1);
  assert.equal(Number(saved.invoice.subtotal).toFixed(2), expected.totals.subtotal);
  assert.equal(Number(saved.invoice.tax_amount).toFixed(2), expected.totals.tax);
  assert.equal(Number(saved.invoice.total_amount).toFixed(2), expected.totals.total);
  assert.equal(saved.lines.length, 3);
  assert.equal(Number(saved.lines[2].tax_rate), 5, 'a configured tax code, not the client rate, reaches the line');
  assert.equal(Number(saved.lines[2].line_tax).toFixed(2), '2.50');
  const sumLines = saved.lines.reduce((s, l) => s + Math.round(Number(l.line_total) * 100), 0);
  assert.equal(sumLines, Math.round(Number(saved.invoice.total_amount) * 100), 'header total equals the sum of its lines');
});

test('the same idempotency key never creates a second document', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const payload = invoicePayload({ idempotency_key: 'double-click-1' });
  const [a, b] = await Promise.all([call(db, 'acc_save_invoice', payload, ACTOR), call(db, 'acc_save_invoice', payload, ACTOR)]);
  assert.equal(a.invoice.id, b.invoice.id);
  assert.equal((await db.query('select count(*)::int n from acc_invoices')).rows[0].n, 1);
  assert.equal((await db.query('select count(*)::int n from acc_invoice_lines')).rows[0].n, 1);
});

test('editing needs the current version and only works on drafts', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const saved = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const id = saved.invoice.id;
  const edit = { ...invoicePayload(), id, expected_version: 1, customer_name: 'Renamed', lines: [{ description: 'New', qty: 1, unit_price: 10, tax_rate: 15 }] };
  const updated = await call(db, 'acc_save_invoice', edit, ACTOR);
  assert.equal(updated.invoice.customer_name, 'Renamed');
  assert.equal(updated.invoice.version, 2);
  assert.equal(updated.lines.length, 1);
  await rejects(call(db, 'acc_save_invoice', edit, ACTOR), 'STALE_VERSION');
  const issued = await call(db, 'acc_issue_invoice', id, 2, ACTOR);
  assert.equal(issued.invoice.status, 'Sent');
  await rejects(call(db, 'acc_save_invoice', { ...edit, expected_version: 3 }, ACTOR), 'NOT_DRAFT');
});

test('issuing assigns gap-free numbers once, replays safely, and rolls the number back on failure', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const a = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const b = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const issuedA = await call(db, 'acc_issue_invoice', a.invoice.id, 1, ACTOR);
  assert.equal(issuedA.invoice.invoice_number, 'INV-2026-00001');
  const replay = await call(db, 'acc_issue_invoice', a.invoice.id, 1, ACTOR);
  assert.equal(replay.replayed, true);
  assert.equal(replay.invoice.invoice_number, 'INV-2026-00001');
  // a failed issue inside a transaction must not burn a number
  await assert.rejects(db.transaction(async tx => {
    await tx.query('select acc_issue_invoice($1, 1, $2)', [b.invoice.id, ACTOR]);
    throw new Error('simulated failure after numbering');
  }), /simulated failure/);
  assert.equal((await db.query('select status, invoice_number from acc_invoices where id=$1', [b.invoice.id])).rows[0].invoice_number, null);
  const issuedB = await call(db, 'acc_issue_invoice', b.invoice.id, 1, ACTOR);
  assert.equal(issuedB.invoice.invoice_number, 'INV-2026-00002');
  assert.equal((await db.query('select count(distinct invoice_number)::int n from acc_invoices where invoice_number is not null')).rows[0].n, 2);
});

test('cancel needs a reason, only works once on an issued document without payments', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const draft = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  await rejects(call(db, 'acc_cancel_invoice', draft.invoice.id, 'x', 1, ACTOR), 'NOT_CANCELLABLE');
  const issued = await call(db, 'acc_issue_invoice', draft.invoice.id, 1, ACTOR);
  await rejects(call(db, 'acc_cancel_invoice', issued.invoice.id, '  ', 2, ACTOR), 'REASON_REQUIRED');
  await rejects(call(db, 'acc_cancel_invoice', issued.invoice.id, 'dup', 99, ACTOR), 'STALE_VERSION');
  const cancelled = await call(db, 'acc_cancel_invoice', issued.invoice.id, 'entered twice', 2, ACTOR);
  assert.equal(cancelled.invoice.status, 'Cancelled');
  assert.equal(cancelled.invoice.invoice_number, 'INV-2026-00001', 'the number is kept, never reused');
  assert.equal((await call(db, 'acc_cancel_invoice', issued.invoice.id, 'again', 3, ACTOR)).replayed, true);

  const paid = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const paidIssued = await call(db, 'acc_issue_invoice', paid.invoice.id, 1, ACTOR);
  await db.query(`insert into acc_payments (payment_number, payment_type, payment_date, amount, bank_account_id, invoice_id)
                  select 'R-1', 'receipt', current_date, 10, id, $1 from (select gen_random_uuid() id) s`, [paidIssued.invoice.id]).catch(() => {});
  const withAlloc = await db.query('insert into acc_payment_allocations (invoice_id, amount) values ($1, 10) returning id', [paidIssued.invoice.id]);
  assert.ok(withAlloc.rows[0].id);
  await rejects(call(db, 'acc_cancel_invoice', paidIssued.invoice.id, 'oops', 2, ACTOR), 'HAS_PAYMENTS');
});

test('only drafts can be deleted', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const d = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  assert.equal((await call(db, 'acc_delete_draft_invoice', d.invoice.id, ACTOR)).deleted, true);
  assert.equal((await db.query('select count(*)::int n from acc_invoices')).rows[0].n, 0);
  assert.equal((await db.query('select count(*)::int n from acc_invoice_lines')).rows[0].n, 0);
  const i = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  await call(db, 'acc_issue_invoice', i.invoice.id, 1, ACTOR);
  await rejects(call(db, 'acc_delete_draft_invoice', i.invoice.id, ACTOR), 'NOT_DRAFT');
});

test('validation: missing customer, no lines, bad quantities, decimals, discount, unknown tax code', { skip: !PGlite }, async () => {
  const db = await freshDb();
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ customer_name: '  ' }), ACTOR), 'CUSTOMER_REQUIRED');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [] }), ACTOR), 'NO_LINES');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 0, unit_price: 1 }] }), ACTOR), 'INVALID_QTY');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 1, unit_price: '1.00001' }] }), ACTOR), 'TOO_MANY_DECIMALS');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 1, unit_price: 1, discount_pct: 101 }] }), ACTOR), 'INVALID_DISCOUNT');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: ' ', qty: 1, unit_price: 1 }] }), ACTOR), 'LINE_DESCRIPTION_REQUIRED');
  await rejects(call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'x', qty: 1, unit_price: 1, tax_code_id: '00000000-0000-4000-8000-0000000000ff' }] }), ACTOR), 'UNKNOWN_TAX_CODE');
  assert.equal((await db.query('select count(*)::int n from acc_invoices')).rows[0].n, 0, 'a rejected save leaves nothing behind');
});

test('a failure while saving lines leaves no half-written document', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const bad = invoicePayload({ lines: [{ description: 'ok', qty: 1, unit_price: 10, tax_rate: 15 }, { description: 'bad', qty: 1, unit_price: -1 }] });
  await rejects(call(db, 'acc_save_invoice', bad, ACTOR), 'INVALID_PRICE');
  assert.equal((await db.query('select count(*)::int n from acc_invoices')).rows[0].n, 0);
  assert.equal((await db.query('select count(*)::int n from acc_invoice_lines')).rows[0].n, 0);
});

test('purchase bills follow the same rules (BILL- numbering, Unpaid on issue)', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const payload = { vendor_name: 'Test Supplier', bill_date: '2026-12-09', idempotency_key: 'bill-1',
    lines: [{ description: 'Timber', qty: 10, unit_price: '12.5', tax_code_id: TAX_15 }] };
  const saved = await call(db, 'acc_save_bill', payload, ACTOR);
  assert.equal(saved.bill.status, 'Draft');
  assert.equal(Number(saved.bill.total_amount).toFixed(2), '143.75');
  assert.equal((await call(db, 'acc_save_bill', payload, ACTOR)).replayed, true);
  const issued = await call(db, 'acc_issue_bill', saved.bill.id, 1, ACTOR);
  assert.equal(issued.bill.bill_number, 'BILL-2026-00001');
  assert.equal(issued.bill.status, 'Unpaid');
  assert.equal((await call(db, 'acc_issue_bill', saved.bill.id, 1, ACTOR)).replayed, true);
  const cancelled = await call(db, 'acc_cancel_bill', saved.bill.id, 'wrong supplier', 2, ACTOR);
  assert.equal(cancelled.bill.status, 'Cancelled');
  await rejects(call(db, 'acc_save_bill', { ...payload, id: saved.bill.id, expected_version: 3, idempotency_key: 'x' }, ACTOR), 'NOT_DRAFT');
  const d = await call(db, 'acc_save_bill', { ...payload, idempotency_key: 'bill-2' }, ACTOR);
  assert.equal((await call(db, 'acc_delete_draft_bill', d.bill.id, ACTOR)).deleted, true);
});

test('invoice and bill numbering sequences are independent and per year', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const mk = async (date, key) => (await call(db, 'acc_save_invoice', invoicePayload({ invoice_date: date, idempotency_key: key }), ACTOR)).invoice.id;
  const n1 = await call(db, 'acc_issue_invoice', await mk('2026-03-01', 'a'), 1, ACTOR);
  const n2 = await call(db, 'acc_issue_invoice', await mk('2027-01-02', 'b'), 1, ACTOR);
  const n3 = await call(db, 'acc_issue_invoice', await mk('2026-04-01', 'c'), 1, ACTOR);
  assert.deepEqual([n1, n2, n3].map(x => x.invoice.invoice_number), ['INV-2026-00001', 'INV-2027-00001', 'INV-2026-00002']);
});

test('sales-invoice issuing is closed by default (ZATCA Phase 2 gate); drafts and bills are not', { skip: !PGlite }, async () => {
  const db = await freshDb({ gateClosed: true });
  const draft = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  assert.equal(draft.invoice.status, 'Draft');
  await rejects(call(db, 'acc_issue_invoice', draft.invoice.id, 1, ACTOR), 'ISSUING_DISABLED');
  assert.equal((await db.query('select invoice_number, status from acc_invoices')).rows[0].invoice_number, null);
  assert.equal((await db.query('select count(*)::int n from acc_document_sequences')).rows[0].n, 0, 'a blocked issue consumes no number');
  const bill = await call(db, 'acc_save_bill', { vendor_name: 'V', lines: [{ description: 'x', qty: 1, unit_price: 10, tax_rate: 15 }] }, ACTOR);
  assert.equal((await call(db, 'acc_issue_bill', bill.bill.id, 1, ACTOR)).bill.status, 'Unpaid');
  await db.exec('insert into acc_settings (native_invoice_issuing_enabled) values (true)');
  assert.equal((await call(db, 'acc_issue_invoice', draft.invoice.id, 1, ACTOR)).invoice.invoice_number, 'INV-' + new Date('2026-12-09').getFullYear() + '-00001');
});

test('every state change is audited with the actor', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const s = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  await call(db, 'acc_save_invoice', { ...invoicePayload(), id: s.invoice.id, expected_version: 1 }, ACTOR);
  const i = await call(db, 'acc_issue_invoice', s.invoice.id, 2, ACTOR);
  await call(db, 'acc_cancel_invoice', i.invoice.id, 'test', 3, ACTOR);
  const rows = (await db.query('select action, actor from acc_document_audit where doc_id=$1 order by id', [s.invoice.id])).rows;
  assert.deepEqual(rows.map(r => r.action), ['create', 'update', 'issue', 'cancel']);
  assert.ok(rows.every(r => r.actor === ACTOR));
});
