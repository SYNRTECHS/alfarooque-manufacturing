'use strict';

/* Receivables / payables ageing against a real, disposable, in-process Postgres (PGlite) with the migrations v05, v12,
   v13, v14, v16, v18, v19 and v23 applied: the ageing must report what the statements and the register report.
   A made-up company; every figure asserted is worked out by hand beside the fixture. Nothing here touches the shared
   Supabase project. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, invoicePayload, billPayload, ACTOR } = require('./nativeDbTestkit');
const { pgSb } = require('./sourceSettlementsTestkit');
const store = require('./ageingStore');
const { toHalalas } = require('./ageing');
const { balanceBreakdown } = require('./balanceBreakdown');
const { today } = require('./bookReportsStore');

const skip = PGlite ? false : 'PGlite is not installed';
const CUTOVER = '2026-12-01';
const AS_OF = '2026-12-14';
const m = v => Number(v).toFixed(2);

/* The imported tables with the columns the migrations read (made-up stand-ins, as in bookReports.db.test.js). */
const DDL = `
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
    source_system text not null default 'smartlife', entry_id text not null, entry_number text, entry_date date, entry_type text, description text,
    reference_number text, fiscal_year text, related_id text, posting_status text, last_synced_at timestamptz not null default now(),
    entry_seq bigint generated always as ((nullif(regexp_replace(entry_id, '\\D', '', 'g'), ''))::bigint) stored);
  create table erp_smartlife_journal_lines (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, line_index integer not null, side text not null,
    value numeric not null default 0, account_id text, account_number text, account_name text, cost_center_id text, cost_center_name text,
    cost_center_number text, statement text);`;

let seq = 0;
const key = () => `k-${++seq}`;
const source = (db, type, ext, party, date, due, total, paid, balance) => db.query(
  `insert into erp_financial_source_records (record_type, external_id, source_reference, party_name, record_date, due_date, total_amount, paid_amount, balance_amount)
   values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [type, ext, `REF-${ext}`, party, date, due, total, paid, balance]);
const pay = (db, type, id, amount, date) => call(db, 'acc_record_payment', { doc_type: type, doc_id: id, amount, account_key: 'bank', payment_date: date, idempotency_key: key() }, ACTOR);
async function invoice(db, date, due, party = 'Acme Trading') {
  const saved = await call(db, 'acc_save_invoice', invoicePayload({ customer_name: party, invoice_date: date, due_date: due, idempotency_key: key() }), ACTOR);   // 2 x 100 - 10% + 15% = 207.00
  return call(db, 'acc_post_invoice', saved.invoice.id, saved.invoice.version, ACTOR);
}

/* Cutover 2026-12-01, as of 2026-12-14.
   Customers
     imported 101  '  ACME trading '  2026-10-05, no due date   1,000.00, SmartLife balance 499.99, 99.99 settled here on 12-10
                                                                 -> owed 400.00, aged from its date: 70 days            (61–90)
     imported 102  Acme Trading       a return, refunded: balance 0.00                                                   (not open)
     imported 104  Acme Trading       2026-12-05, after the cutover                                                      (not counted)
     imported 105  Other Co           2026-10-01, due 2026-11-30   50.00 -> 14 days overdue                              (1–30)
     imported 106  Beta Stores        2026-05-20  a return not yet refunded: -40.00                                      (credit)
     imported 107  (no party name)    2026-08-01, no due date      20.00 -> 135 days                                     (over 90)
     native N0     Acme Trading       2026-11-15, before the cutover                                                     (not counted)
     native N1     Acme Trading       2026-12-02, due 2026-12-20  207.00, receipt 100.00 on 12-03 -> 107.00              (not due)
     native N2     Acme Trading       2026-12-03, due 2026-12-10  207.00 -> 4 days overdue                               (1–30)
     native N4     Acme Trading       2026-12-05, reversed                                                               (not owed)
     native draft  Acme Trading       never posted                                                                       (not counted)
     Owed: not due 107.00 · 1–30 257.00 · 61–90 400.00 · over 90 20.00 = 784.00; credits -40.00; balance 744.00
     Acme Trading 714.00 · Other Co 50.00 · (no name) 20.00 · Beta Stores -40.00
   Suppliers
     imported 101  Wood Supplier      2026-09-01, no due date     400.00, paid 100.00 -> 300.00, 104 days                (over 90)
                   (the same SmartLife id as the sale 101: the two sides must not mix)
     native bill   Wood Supplier      2026-12-09                  143.75, paid 43.75 on 12-10 -> 100.00
     Owed 400.00 */
async function books() {
  const db = await freshDb();
  await db.exec(DDL);
  await withAdjustmentNotes(db);
  await db.exec(read('acc-schema-v13-source-payment-history.sql'));
  await db.exec(read('acc-schema-v14-credits-refunds.sql'));          // the kit applies v19 after this
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));
  await db.exec(read('acc-schema-v18-accounting-setup.sql'));
  await db.exec(read('acc-schema-v19-source-settlements.sql'));
  await db.exec(read('acc-schema-v23-native-reports.sql'));
  await db.query('update acc_settings set cutover_date = $1', [CUTOVER]);

  await source(db, 'sales_invoice', '101', '  ACME trading ', '2026-10-05', null, 1000, 500.01, 499.99);
  await source(db, 'sales_invoice', '102', 'Acme Trading', '2026-11-10', null, -115, -115, 0);
  await source(db, 'sales_invoice', '104', 'Acme Trading', '2026-12-05', null, 999, 0, 999);
  await source(db, 'sales_invoice', '105', 'Other Co', '2026-10-01', '2026-11-30', 50, 0, 50);
  await source(db, 'sales_invoice', '106', 'Beta Stores', '2026-05-20', null, -40, 0, -40);
  await source(db, 'sales_invoice', '107', null, '2026-08-01', null, 20, 0, 20);
  await source(db, 'purchase_invoice', '101', 'Wood Supplier', '2026-09-01', null, 400, 100, 300);

  await invoice(db, '2026-11-15', null);
  const n1 = await invoice(db, '2026-12-02', '2026-12-20');
  await pay(db, 'invoice', n1.invoice.id, '100.00', '2026-12-03');
  const n2 = await invoice(db, '2026-12-03', '2026-12-10');
  const n4 = await invoice(db, '2026-12-05', '2026-12-06');
  await call(db, 'acc_reverse_invoice', n4.invoice.id, 'raised in error', n4.invoice.version, ACTOR);
  await call(db, 'acc_save_invoice', invoicePayload({ customer_name: 'Acme Trading', invoice_date: '2026-12-06', idempotency_key: key() }), ACTOR);
  await call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '101', amount: '99.99', date: '2026-12-10', account_key: 'cash', idempotency_key: key() }, ACTOR);

  const saved = await call(db, 'acc_save_bill', billPayload({ vendor_name: 'Wood Supplier', bill_date: '2026-12-09', idempotency_key: key() }), ACTOR);
  const bill = await call(db, 'acc_post_bill', saved.bill.id, saved.bill.version, ACTOR);
  await pay(db, 'bill', bill.bill.id, '43.75', '2026-12-10');
  return { db, n1, n2, bill };
}
let shared = null;
const fixture = () => (shared = shared || books());

const statement = async (db, side, party, to = null) => (await db.query('select acc_party_statement($1, $2, null::date, $3::date) as r', [side, party, to])).rows[0].r;
const partyList = async (db, side) => (await db.query('select acc_statement_parties($1, null, 200, 0) as r', [side])).rows[0].r;
const registerRows = async (db, docType) => (await db.query(
  'select balance_amount from acc_document_register where in_totals and doc_type = $1', [docType])).rows.map(r => ({ balance_amount: Number(r.balance_amount) }));

test('receivables: each open document stands in the right column, and the documents not owed are not there', { skip }, async () => {
  const { db, n1, n2 } = await fixture();
  const report = await store.ageing(pgSb(db), 'customer', { as_of: AS_OF });
  assert.deepEqual([report.side, report.as_of, report.cutover_date, report.has_credits, report.buckets], ['customer', AS_OF, CUTOVER, true, ['not_due', 'd1_30', 'd31_60', 'd61_90', 'd90_plus']]);
  assert.deepEqual(report.parties.map(p => [p.party, p.documents, p.credit_documents, p.not_due, p.d1_30, p.d31_60, p.d61_90, p.d90_plus, p.owed, p.credits, p.balance]), [
    ['Acme Trading', 3, 0, 107, 207, 0, 400, 0, 714, 0, 714],
    ['Other Co', 1, 0, 0, 50, 0, 0, 0, 50, 0, 50],
    ['', 1, 0, 0, 0, 0, 0, 20, 20, 0, 20],
    ['Beta Stores', 0, 1, 0, 0, 0, 0, 0, 0, -40, -40],
  ]);
  assert.deepEqual(report.totals, {
    parties: 4, documents: 5, credit_documents: 1, aged_from_document: 2, undated_documents: 0, unnamed_documents: 1,
    not_due: 107, d1_30: 257, d31_60: 0, d61_90: 400, d90_plus: 20, undated: 0, overdue: 677, owed: 784, credits: -40, balance: 744,
  });
  assert.deepEqual(report.parties[0].docs.map(d => [d.number, d.source, d.doc_date, d.due_date, d.aged_from, d.days_overdue, d.bucket, d.total, d.paid, d.owed, d.href]), [
    ['REF-101', 'smartlife', '2026-10-05', null, 'document', 70, 'd61_90', 1000, 600, 400, '/smartlife/sales-invoices/101/print'],
    [n1.invoice.invoice_number, 'native', '2026-12-02', '2026-12-20', 'due', 0, 'not_due', 207, 100, 107, `/invoices/${n1.invoice.id}`],
    [n2.invoice.invoice_number, 'native', '2026-12-03', '2026-12-10', 'due', 4, 'd1_30', 207, 0, 207, `/invoices/${n2.invoice.id}`],
  ]);
  const numbers = report.parties.flatMap(p => p.docs.map(d => d.number));
  assert.deepEqual(numbers.filter(n => ['REF-102', 'REF-104'].includes(n)), [], 'a settled return and an imported document after the cutover are not open documents');
  assert.equal(numbers.length, 6, 'the reversed invoice, the draft and the invoice dated before the cutover are not there either');
});

test('the grand total is the register\'s and the statements\' total, and every party\'s balance is its statement balance', { skip }, async () => {
  const { db } = await fixture();
  for (const [side, docType, expected] of [['customer', 'sale', '744.00'], ['supplier', 'purchase', '400.00']]) {
    const report = await store.ageing(pgSb(db), side, { as_of: AS_OF });
    const register = balanceBreakdown(await registerRows(db, docType));
    const parties = await partyList(db, side);
    assert.equal(m(report.totals.balance), expected, side);
    assert.equal(m(report.totals.balance), m(parties.side_balance), `${side}: the statements' total of the side`);
    assert.deepEqual([m(report.totals.owed), m(report.totals.credits), m(report.totals.balance), report.totals.documents, report.totals.credit_documents],
      [m(register.gross), m(register.credits), m(register.net), register.openCount, register.creditCount], `${side}: the register`);
    assert.equal(report.totals.unnamed_documents, parties.unnamed_documents);
    /* every party the statements list is in the ageing with the same balance, unless nothing of it is open */
    for (const row of parties.rows) {
      const mine = report.parties.find(p => p.party_key === row.party_key);
      assert.equal(m(mine ? mine.balance : 0), m(row.balance), `${side} ${row.party_key}: the party list`);
      assert.equal(m(mine ? mine.balance : 0), m((await statement(db, side, row.party)).closing_balance), `${side} ${row.party_key}: the statement`);
      if (mine) assert.equal(mine.party, row.party, 'the same name as the statements show');
    }
    /* and the ageing has no party the statements do not know, except the documents without a name */
    assert.deepEqual(report.parties.filter(p => p.party_key && !parties.rows.some(r => r.party_key === p.party_key)), []);
    /* the documents behind the rows add up to the same balance */
    assert.equal(report.parties.reduce((t, p) => t + p.docs.reduce((s, d) => s + toHalalas(d.owed), 0), 0), toHalalas(report.totals.balance));
  }
});

test('payables: the purchase that shares SmartLife id 101 with a sale stays on its own side', { skip }, async () => {
  const { db, bill } = await fixture();
  const report = await store.ageing(pgSb(db), 'supplier', { as_of: AS_OF });
  assert.deepEqual(report.parties.map(p => [p.party, p.documents, p.owed, p.balance]), [['Wood Supplier', 2, 400, 400]]);
  assert.deepEqual(report.parties[0].docs.map(d => [d.number, d.source, d.total, d.paid, d.owed, d.href]), [
    ['REF-101', 'smartlife', 400, 100, 300, '/smartlife/purchases/101/print'],
    [bill.bill.bill_number, 'native', 143.75, 43.75, 100, `/bills/${bill.bill.id}`],
  ]);
  const imported = report.parties[0].docs[0];
  assert.deepEqual([imported.aged_from, imported.days_overdue, imported.bucket], ['document', 104, 'd90_plus']);
  assert.equal(report.totals.d90_plus, 300);
  assert.equal(report.has_credits, false);
});

test('the as-of date moves the ages and leaves out later documents; it does not undo later payments (the stated limit)', { skip }, async () => {
  const { db } = await fixture();
  const early = await store.ageing(pgSb(db), 'customer', { as_of: '2026-12-02' });
  /* 101 400.00 (58 days: 31–60) · N1 107.00 (not due) · 105 50.00 (2 days: 1–30) · 107 20.00 (123 days) · 106 -40.00. N2 is dated 12-03. */
  assert.deepEqual([early.totals.not_due, early.totals.d1_30, early.totals.d31_60, early.totals.d61_90, early.totals.d90_plus, early.totals.owed, early.totals.credits, early.totals.balance],
    [107, 50, 400, 0, 20, 577, -40, 537]);
  const acme = early.parties.find(p => p.party_key === 'acme trading');
  assert.equal(acme.balance, 507);
  /* The statement up to the same day still has the 100.00 received on 12-03 and the 99.99 settled on 12-10 as owed. */
  const then = await statement(db, 'customer', 'Acme Trading', '2026-12-02');
  assert.equal(m(then.closing_balance), '706.99');
  assert.equal(m(Number(then.closing_balance) - acme.balance), '199.99', 'the difference is exactly the payments recorded after the as-of date');
  /* For today and later the two agree. Not a fixed date: the reversal of an invoice is dated the day the test runs
     (current_date), so a statement to a fixed past date leaves it out while the ageing (no history) does not. */
  for (const asOf of [today(), '2099-12-31']) {
    const now = await store.ageing(pgSb(db), 'customer', { as_of: asOf });
    assert.equal(m(now.parties.find(p => p.party_key === 'acme trading').balance), m((await statement(db, 'customer', 'Acme Trading', asOf)).closing_balance), asOf);
    assert.equal(m(now.totals.balance), '744.00', asOf);
  }
  assert.equal((await store.ageing(pgSb(db), 'customer', { as_of: '2027-06-30' })).totals.d90_plus, 784, 'everything owed is over 90 days by then');
});

test('the store: search, the default date, and refusals without database wording', { skip }, async t => {
  const { db } = await fixture();
  const sb = pgSb(db);
  const found = await store.ageing(sb, 'customer', { as_of: AS_OF, q: ' acme ' });
  assert.deepEqual([found.q, found.parties.map(p => p.party), found.totals.balance, found.all.balance], ['acme', ['Acme Trading'], 714, 744]);
  assert.equal((await store.ageing(sb, 'customer', {})).as_of, today(), 'no date: today in the company\'s time zone');
  assert.equal((await store.ageing(sb, 'supplier')).as_of, today());
  await assert.rejects(store.ageing(sb, 'payroll', { as_of: AS_OF }), e => e instanceof store.ReportError && e.status === 400 && e.code === 'INVALID_SIDE');
  t.mock.method(console, 'error', () => {});
  await assert.rejects(store.ageing(sb, 'customer', { as_of: 'not-a-date' }), e => e instanceof store.ReportError && e.status === 500 && !/date|syntax|acc_/i.test(e.message));
  /* Read-only: the report wrote nothing. */
  const before = (await db.query('select count(*)::int as n from acc_document_audit')).rows[0].n;
  await store.ageing(sb, 'customer', { as_of: AS_OF });
  assert.equal((await db.query('select count(*)::int as n from acc_document_audit')).rows[0].n, before);
});
