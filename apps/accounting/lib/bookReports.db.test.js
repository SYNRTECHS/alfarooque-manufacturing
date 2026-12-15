'use strict';

/* Financial reports of the books (migration v23) against a real, disposable, in-process Postgres (PGlite) with the
   migrations v05, v12, v13, v14, v16, v18, v19 and v23 applied. A made-up company: two fiscal years in the imported
   ledger, a cutover on 2026-07-01, the opening balance posted through acc_post_opening_balance, then native documents
   posted through the real posting functions. Every figure is made up and worked out by hand beside the fixture.

   Proves: balanced books; period boundaries; the opening treatment of each fiscal year; no double counting across the
   cutover (combined closing = native closing, account by account); result not closed vs retained earnings;
   opening cash + movement = closing cash; aging total = the register's open total; VAT of the documents = movement of
   the VAT accounts. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, n, invoicePayload, billPayload, ACTOR } = require('./nativeDbTestkit');
const { pgSb } = require('./sourceSettlementsTestkit');
const reports = require('./bookReports');
const store = require('./bookReportsStore');
const { reportTable } = require('./bookReportTables');
const { balanceBreakdown } = require('./balanceBreakdown');

const skip = !PGlite;
const V23 = 'acc-schema-v23-native-reports.sql';
const CUTOVER = '2026-07-01';

/* The imported tables with the columns the reports read (the ledger copy as production has it). */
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

const ACCOUNTS = [
  ['1', 'Assets'], ['11', 'Cash and banks'], ['1101', 'Cash'], ['1102', 'Bank'], ['1103', 'Petty cash'], ['12', 'Receivables'], ['13', 'Stock'],
  ['14', 'Input VAT'], ['15', 'Equipment'],
  ['2', 'Liabilities'], ['21', 'Current liabilities'], ['2101', 'Payables'], ['2102', 'Output VAT'], ['2103', 'Loan'],
  ['22', 'Owners'], ['2201', 'Capital'], ['2202', 'Retained earnings'],
  ['3', 'Cost of goods'], ['3101', 'Purchases'], ['4', 'Sales'], ['4101', 'Sales revenue'], ['5', 'Expenses'], ['5101', 'Rent'],
];
/* [entry id, date, type, posting status, lines [account, side, value, cost centre?], related id?, reference?]
   2025 ends with a profit of 60 that SmartLife's own 2026 opening entry carries into 2202. */
const ENTRIES = [
  ['1001', '2025-01-01', 'open_dailymove', 'posted', [['1101', 'debit', 1000], ['2201', 'credit', 1000]]],
  ['1002', '2025-03-01', 'sales', 'posted', [['12', 'debit', 115], ['4101', 'credit', 100], ['2102', 'credit', 15]], '500', 'REF-500'],
  ['1003', '2025-06-01', 'manual', 'posted', [['5101', 'debit', 40], ['1101', 'credit', 40]]],
  ['1004', '2025-07-01', 'manual', 'unposted', [['1101', 'debit', 999], ['4101', 'credit', 999]]],
  ['2001', '2026-01-01', 'open_dailymove', 'posted', [['1101', 'debit', 960], ['12', 'debit', 115], ['2102', 'credit', 15], ['2201', 'credit', 1000], ['2202', 'credit', 60]]],
  ['2002', '2026-02-10', 'sales', null, [['12', 'debit', 230], ['4101', 'credit', 200], ['2102', 'credit', 30]], '501', 'REF-501'],
  ['2003', '2026-03-05', 'catch_receipt', 'posted', [['1102', 'debit', 115], ['12', 'credit', 115]]],
  ['2004', '2026-03-10', 'manual', 'unposted', [['5101', 'debit', 500], ['1101', 'credit', 500]]],
  ['2005', '2026-04-01', 'purchases', 'posted', [['3101', 'debit', 300], ['14', 'debit', 45], ['2101', 'credit', 345]], '601', 'REF-601'],
  ['2006', '2026-04-20', 'receipt', 'posted', [['2101', 'debit', 100], ['1101', 'credit', 100]]],
  ['2007', '2026-05-02', 'manual', 'posted', [['5101', 'debit', '70.5', 'CC1'], ['1101', 'credit', '70.5']]],
  ['2008', '2026-05-15', 'manual', 'posted', [['1102', 'debit', 500], ['2103', 'credit', 500]]],
  ['2009', '2026-06-01', 'manual', 'posted', [['15', 'debit', 200], ['1102', 'credit', 200]]],
  ['2010', '2026-06-10', 'manual', 'posted', [['2201', 'debit', 50], ['1101', 'credit', 50]]],
  ['2011', '2026-06-12', 'transfers', 'posted', [['1102', 'debit', 20], ['1101', 'credit', 20]]],
  ['2012', '2026-08-01', 'manual', 'posted', [['5101', 'debit', 999, 'CC1'], ['1101', 'credit', 999]]],   // after the cutover: never counted
];
/* Balances on 2026-06-30 = the 2026 opening entry + the 2026 movement before the cutover (debit positive). */
const AT_CUTOVER = { 1101: 719.5, 1102: 435, 12: 230, 14: 45, 15: 200, 2101: -245, 2102: -45, 2103: -500, 2201: -950, 2202: -60, 3101: 300, 4101: -200, 5101: 70.5 };
/* Balances on 2026-07-31, after the native postings of July (see books()). */
const AT_JULY_END = { 1101: 745.75, 1102: 535, 12: 103.5, 14: 63.75, 15: 200, 2101: -345, 2102: -58.5, 2103: -500, 2201: -950, 2202: -60, 3101: 425, 4101: -290, 5101: 130.5 };
const TYPES = [['22', 'Equity'], ['1', 'Asset'], ['2', 'Liability'], ['3', 'Expense'], ['4', 'Revenue'], ['5', 'Expense']];
const MAP = { sales: '4101', output_vat: '2102', receivables: '12', purchases: '3101', input_vat: '14', payables: '2101', inventory: '13', cash: '1101', bank: '1102' };

const rpc = async (db, sql, params) => (await db.query(`select ${sql} as r`, params)).rows[0].r;
const account = async (db, code) => (await db.query('select * from acc_chart_of_accounts where account_code = $1', [code])).rows[0];
const iso = d => (d instanceof Date ? new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10) : d);
/* The Supabase stand-in answers a date as PostgREST does: text. */
function sbOf(db) {
  const sb = pgSb(db);
  const base = sb.rpc;
  sb.rpc = async (fn, args) => { const r = await base(fn, args); if (r.data instanceof Date) r.data = iso(r.data); return r; };
  return sb;
}
const tbRaw = (db, from, to, basis) => rpc(db, 'acc_report_trial_balance($1::date, $2::date, $3)', [from, to, basis]);
const tb = async (db, from, to, basis) => reports.buildTrialBalance(await tbRaw(db, from, to, basis));
const figures = (t, key) => Object.fromEntries(t.rows.filter(r => r[key] !== 0).map(r => [r.account_code, r[key]]));
const windowOf = (db, from, to, basis) => rpc(db, 'acc_report_window($1::date, $2::date, $3)', [from, to, basis]);
const refuses = (promise, code) => assert.rejects(promise, error => { assert.match(String(error.message), new RegExp(`ACC:${code}`)); return true; });

async function baseDb() {
  const db = await freshDb({ noAccounts: true });
  await db.exec(DDL);
  await withAdjustmentNotes(db);
  await db.exec(read('acc-schema-v13-source-payment-history.sql'));
  await db.exec(read('acc-schema-v14-credits-refunds.sql'));          // the kit applies v19 after this
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));
  await db.exec(read('acc-schema-v18-accounting-setup.sql'));
  await db.exec(read('acc-schema-v19-source-settlements.sql'));
  await db.exec(read(V23));
  for (const [i, [number, name]] of ACCOUNTS.entries()) {
    await db.query('insert into erp_smartlife_account_balances (external_id, account_number, account_name, raw_payload) values ($1, $2, $3, $4)',
      [String(900 + i), number, name, JSON.stringify({ id: String(900 + i), account_number: number, account_name: name })]);
  }
  for (const [id, date, type, status, lines, related, reference] of ENTRIES) {
    await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, description, reference_number, fiscal_year, related_id, posting_status)
                    values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, `SL-${id}`, date, type, `${type} ${id}`, reference || null, date.slice(0, 4), related || null, status]);
    for (const [i, [number, side, value, cc]] of lines.entries()) {
      await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name, cost_center_number, cost_center_name, statement)
                      values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, i, side, value, number, `SmartLife ${number}`, cc || null, cc ? 'Factory' : null, `line ${i}`]);
    }
  }
  const doc = (type, ext, party, date, total, paid, balance) => db.query(
    `insert into erp_financial_source_records (record_type, external_id, source_reference, party_name, record_date, subtotal, vat_amount, total_amount, paid_amount, balance_amount)
     values ($1, $2, $3, $4, $5, $6, 0, $6, $7, $8)`, [type, ext, `REF-${ext}`, party, date, total, paid, balance]);
  await doc('sales_invoice', '500', 'Acme Trading', '2025-03-01', 115, 115, 0);
  await doc('sales_invoice', '501', 'Acme Trading', '2026-02-10', 230, 0, 230);
  await doc('sales_invoice', '502', 'Beta Stores', '2026-05-20', -40, 0, -40);        // a return not yet refunded: a credit
  await doc('purchase_invoice', '601', 'Wood Supplier', '2026-04-01', 345, 100, 245);
  await call(db, 'acc_import_chart_from_source', ACTOR);
  for (const [code, type] of TYPES) await call(db, 'acc_update_account', (await account(db, code)).id, { account_type: type, apply_type_to_untyped_descendants: true }, ACTOR);
  for (const [key, code] of Object.entries(MAP)) await call(db, 'acc_set_posting_account', key, (await account(db, code)).id, ACTOR);
  return db;
}

/* The books after July 2026.
     opening balance  2026-07-01  one entry, 2000.00 each side
     N1 sale          2026-07-05  net 180 + VAT 27 = 207, due 2026-07-20          Dr 12 207 / Cr 4101 180, 2102 27
     N2 purchase      2026-07-06  net 125 + VAT 18.75 = 143.75                    Dr 3101 125, 14 18.75 / Cr 2101 143.75
     receipt on N1    2026-07-10  bank 100                                        Dr 1102 100 / Cr 12 100
     payment on N2    2026-07-12  cash 43.75                                      Dr 2101 43.75 / Cr 1101 43.75
     credit note N1   2026-07-15  one unit: net 90 + VAT 13.50 = 103.50           Dr 4101 90, 2102 13.5 / Cr 12 103.5
     settlement       2026-07-20  cash 130 for imported sale 501                  Dr 1101 130 / Cr 12 130
     rent             2026-07-25  cash 60                                         Dr 5101 60 / Cr 1101 60                       */
async function books() {
  const db = await baseDb();
  await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', [CUTOVER, null, ACTOR]);
  await rpc(db, 'acc_post_opening_balance($1::date, $2::numeric, $3)', [CUTOVER, 2000, ACTOR]);
  const sale = (await call(db, 'acc_save_invoice', invoicePayload({ invoice_date: '2026-07-05', due_date: '2026-07-20', customer_name: 'Acme Trading' }), ACTOR)).invoice;
  await call(db, 'acc_post_invoice', sale.id, sale.version, ACTOR);
  const bill = (await call(db, 'acc_save_bill', billPayload({ bill_date: '2026-07-06', vendor_name: 'Wood Supplier' }), ACTOR)).bill;
  await call(db, 'acc_post_bill', bill.id, bill.version, ACTOR);
  const receipt = (await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: sale.id, amount: 100, payment_date: '2026-07-10', account_key: 'bank', idempotency_key: 'r1' }, ACTOR)).payment;
  const payment = (await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: bill.id, amount: '43.75', payment_date: '2026-07-12', account_key: 'cash', idempotency_key: 'p1' }, ACTOR)).payment;
  const line = (await db.query('select id from acc_invoice_lines where invoice_id = $1', [sale.id])).rows[0].id;
  const version = (await db.query('select version from acc_invoices where id = $1', [sale.id])).rows[0].version;
  const note = (await call(db, 'acc_issue_adjustment_note', { doc_type: 'invoice', doc_id: sale.id, note_type: 'credit', reason: 'one unit returned', note_date: '2026-07-15',
    expected_version: version, idempotency_key: 'cn1', lines: [{ source_line_id: line, qty: 1 }] }, ACTOR)).note;
  const settlement = (await call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '501', amount: 130, date: '2026-07-20', account_key: 'cash', idempotency_key: 's1' }, ACTOR)).payment;
  const rent = await rpc(db, `acc_post_journal_by_account($1::date, 'Rent July', 'RENT-07', 'manual', null, $2::jsonb, $3)`, ['2026-07-25',
    JSON.stringify([{ account_id: (await account(db, '5101')).id, debit: 60, credit: 0, description: 'Rent' }, { account_id: (await account(db, '1101')).id, debit: 0, credit: 60, description: 'Cash' }]), ACTOR]);
  return { db, sale, bill, receipt, payment, note, settlement, rent };
}
let sharedBooks = null;
const shared = () => (sharedBooks = sharedBooks || books());

test('v23 applies twice, adds only a view and read-only functions, none SECURITY DEFINER', { skip }, async () => {
  const { db } = await shared();
  await db.exec(read(V23));
  const fns = (await db.query("select proname, prosecdef, provolatile from pg_proc where proname like 'acc_report_%' order by proname")).rows;
  assert.equal(fns.length, 14);
  assert.ok(fns.every(f => f.prosecdef === false && f.provolatile === 's'), 'every report function is SECURITY INVOKER and STABLE (cannot write)');
  assert.match((await db.query("select reloptions::text o from pg_class where relname = 'acc_report_ledger_lines'")).rows[0].o, /security_invoker=true/);
  const sql = read(V23).replace(/--.*$/gm, '');
  assert.doesNotMatch(sql, /\b(insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+table|alter\s+table|drop\s+table|truncate)\b/i, 'the migration writes nothing and changes no table');
  assert.equal((sql.match(/^begin;$/gm) || []).length, 1); assert.equal((sql.match(/^commit;$/gm) || []).length, 1);
});

test('the window is one rule: each basis names its parts and their dates; a range that would add two imported years is refused', { skip }, async () => {
  const { db } = await shared();
  const nat = await windowOf(db, '2026-07-10', '2026-07-31', 'native');
  assert.deepEqual([nat.mode, nat.nat_split, nat.nat_to, nat.imp_from, nat.imp_to], ['native', '2026-07-10', '2026-08-01', '2026-07-10', '2026-07-10']);
  const cross = await windowOf(db, '2026-02-01', '2026-07-31', 'combined');
  assert.deepEqual([cross.mode, cross.fiscal_year_start, cross.imp_open_from, cross.imp_open_to, cross.imp_from, cross.imp_split, cross.imp_to, cross.nat_from, cross.nat_to],
    ['crossing', '2026-01-01', '2026-01-01', '2027-01-01', '2026-01-01', '2026-02-01', CUTOVER, CUTOVER, '2026-08-01']);
  const after = await windowOf(db, '2026-07-10', '2026-07-31', 'combined');
  assert.deepEqual([after.mode, after.imp_from, after.imp_split, after.imp_to, after.nat_from, after.nat_split, after.nat_to],
    ['after_cutover', '2026-01-01', CUTOVER, CUTOVER, CUTOVER, '2026-07-10', '2026-08-01']);
  const before = await windowOf(db, '2025-02-01', '2025-12-31', 'combined');
  assert.deepEqual([before.mode, before.imp_open_from, before.imp_to, before.nat_from, before.nat_to], ['before_cutover', '2025-01-01', '2026-01-01', '2025-02-01', '2025-02-01']);
  await refuses(windowOf(db, '2025-06-01', '2026-03-01', 'combined'), 'RANGE_SPANS_FISCAL_YEARS');   // two imported years
  await refuses(windowOf(db, '2025-06-01', '2026-07-31', 'combined'), 'RANGE_SPANS_FISCAL_YEARS');   // and across the cutover
  await refuses(windowOf(db, '2026-07-31', '2026-07-01', 'native'), 'INVALID_DATE_RANGE');
  await refuses(windowOf(db, '2026-07-01', '2026-07-31', 'both'), 'INVALID_BASIS');
  /* The native books run on past a year end: no closing entry exists, so a native or after-cutover range may cross it. */
  assert.equal((await windowOf(db, '2026-07-01', '2027-03-31', 'combined')).mode, 'after_cutover');
});

test('native trial balance: account by account the figures of acc_native_trial_balance, and it balances', { skip }, async () => {
  const { db } = await shared();
  for (const [from, to] of [[CUTOVER, '2026-07-31'], ['2026-07-10', '2026-07-31'], ['2026-01-01', '2026-07-31'], ['2026-07-06', '2026-07-06']]) {
    const mine = await tb(db, from, to, 'native');
    const v18 = await rpc(db, 'acc_native_trial_balance($1::date, $2::date)', [from, to]);
    const pick = rows => Object.fromEntries(rows.filter(r => Number(r.own_opening) || Number(r.own_debit) || Number(r.own_credit))
      .map(r => [r.account_code, [Number(r.own_opening), Number(r.own_debit), Number(r.own_credit), Number(r.opening_debit), Number(r.opening_credit), Number(r.debit), Number(r.credit), Number(r.closing_debit), Number(r.closing_credit)]]));
    assert.deepEqual(pick(mine.rows), pick(v18.rows), `${from}..${to}`);
    for (const key of ['opening_debit', 'opening_credit', 'debit', 'credit', 'closing_debit', 'closing_credit', 'accounts_with_figures']) assert.equal(mine.totals[key], Number(v18.totals[key]), `${key} ${from}..${to}`);
    assert.equal(mine.balanced, true); assert.equal(v18.balanced, true);
    /* headings total the accounts below them */
    const heading = Object.fromEntries(mine.rows.map(r => [r.account_code, r]));
    assert.equal(heading['11'].closing_debit, reports.r4(heading['1101'].own_closing + heading['1102'].own_closing));
  }
  const july = await tb(db, CUTOVER, '2026-07-31', 'native');
  assert.deepEqual(figures(july, 'own_opening'), AT_CUTOVER, 'the opening-balance entry is the opening of a period that starts on the cutover date');
  assert.deepEqual(figures(july, 'own_closing'), AT_JULY_END);
});

test('combined across the cutover: imported year opening + imported movement + native movement, and never the opening-balance entry', { skip }, async () => {
  const { db } = await shared();
  const year = await tb(db, '2026-01-01', '2026-07-31', 'combined');
  assert.deepEqual(figures(year, 'own_opening'), { 1101: 960, 12: 115, 2102: -15, 2201: -1000, 2202: -60 }, 'opening = SmartLife\'s own 2026 opening entry, nothing of 2025');
  assert.deepEqual(figures(year, 'own_closing'), AT_JULY_END);
  assert.equal(year.balanced, true);
  assert.deepEqual(year.differences, { opening: 0, movement: 0, closing: 0 });

  /* No double counting: for every last date on or after the cutover the combined closing IS the native closing. */
  for (const to of [CUTOVER, '2026-07-06', '2026-07-15', '2026-07-31', '2026-12-31']) {
    const combined = await tb(db, '2026-01-01', to, 'combined');
    const native = await tb(db, CUTOVER, to, 'native');
    assert.deepEqual(figures(combined, 'own_closing'), figures(native, 'own_closing'), `closing on ${to}`);
    const afterCutover = await tb(db, CUTOVER, to, 'combined');
    assert.deepEqual(figures(afterCutover, 'own_closing'), figures(native, 'own_closing'), `closing on ${to}, period from the cutover`);
    assert.deepEqual(figures(afterCutover, 'own_opening'), AT_CUTOVER, 'opening on the cutover date = the imported balances of the day before');
  }
  /* Had the opening-balance entry been added to the imported entries, cash would be 719.50 higher. */
  const naive = await n(db, `select sum(debit - credit) n from acc_report_ledger_lines where account_code = '1101' and entry_date <= '2026-07-31'
                              and (src = 'native' or (src = 'imported' and entry_date >= '2026-01-01' and entry_date < '2026-07-01'))`);
  assert.equal(naive, 745.75 + 719.5);

  /* A period that starts after the cutover: opening = imported balances + the native movement before the period. */
  const late = await tb(db, '2026-07-10', '2026-07-31', 'combined');
  assert.equal(figures(late, 'own_opening')['12'], 230 + 207);
  assert.equal(figures(late, 'own_opening')['3101'], 300 + 125);
  assert.deepEqual(figures(late, 'own_closing'), AT_JULY_END);
  assert.deepEqual(figures(late, 'own_closing'), figures(await tb(db, '2026-07-10', '2026-07-31', 'native'), 'own_closing'));

  /* The imported entry dated after the cutover (999.00 of rent) and the two drafts are in no figure. */
  assert.equal(figures(await tb(db, '2026-01-01', '2026-12-31', 'combined'), 'own_closing')['5101'], 130.5);
});

test('imported ledger alone: one fiscal year at a time, its own opening entry, posted entries only', { skip }, async () => {
  const { db } = await shared();
  const y25 = await tb(db, '2025-01-01', '2025-12-31', 'combined');
  assert.deepEqual(figures(y25, 'own_opening'), { 1101: 1000, 2201: -1000 });
  assert.deepEqual(figures(y25, 'own_closing'), { 1101: 960, 12: 115, 2102: -15, 2201: -1000, 4101: -100, 5101: 40 }, 'the draft of 999 is left out');
  const mid = await tb(db, '2026-02-01', '2026-05-31', 'combined');
  assert.equal(mid.scope.mode, 'before_cutover');
  assert.deepEqual(figures(mid, 'own_opening'), { 1101: 960, 12: 115, 2102: -15, 2201: -1000, 2202: -60 }, 'opening on 1 February = the 2026 opening entry; 2025 is not added on top');
  assert.deepEqual(figures(mid, 'own_debit'), { 12: 230, 14: 45, 1102: 615, 2101: 100, 3101: 300, 5101: 70.5 });
  assert.equal(figures(mid, 'own_closing')['1101'], 960 - 100 - 70.5);
  assert.equal(mid.balanced, true);
  /* the year's result is in the revenue and expense accounts until SmartLife's next opening entry carries it to 2202 */
  const s25 = reports.buildStatements(y25, y25);
  assert.equal(s25.income.result, 60);
  assert.equal(figures(await tb(db, '2026-01-01', '2026-01-01', 'combined'), 'own_closing')['2202'], -60);
});

test('a cutover on the first day of a fiscal year, and no cutover at all', { skip }, async () => {
  const db = await baseDb();
  /* no cutover date: combined = SmartLife only; the books kept here are empty */
  const none = await tb(db, '2026-01-01', '2026-07-31', 'combined');
  assert.equal(none.scope.mode, 'imported_only');
  assert.deepEqual(figures(none, 'own_closing'), { ...AT_CUTOVER, 1101: 719.5 }, 'the entry of 1 August is outside the period');
  assert.equal((await tb(db, '2026-01-01', '2026-07-31', 'native')).totals.accounts_with_figures, 0);
  assert.equal(figures(await tb(db, '2026-01-01', '2026-12-31', 'combined'), 'own_closing')['5101'], 70.5 + 999, 'without a cutover date every imported entry of the year counts');

  await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-01-01', null, ACTOR]);
  const first = await tb(db, '2026-01-01', '2026-03-31', 'combined');
  assert.equal(first.scope.mode, 'after_cutover');
  assert.deepEqual(figures(first, 'own_opening'), { 1101: 960, 12: 115, 2102: -15, 2201: -1000, 2202: -60 }, 'the year-opening entry dated on the cutover day is the opening');
  assert.deepEqual(figures(first, 'own_closing'), figures(first, 'own_opening'), 'imported movement on or after the cutover is never counted');
  await refuses(tbRaw(db, '2025-06-01', '2026-02-01', 'combined'), 'RANGE_SPANS_FISCAL_YEARS');
  assert.equal((await tb(db, '2025-01-01', '2025-12-31', 'combined')).scope.mode, 'before_cutover');
});

test('statements: assets = liabilities + equity + result not closed; retained earnings stay in equity, the year\'s result beside it', { skip }, async () => {
  const { db } = await shared();
  const sb = sbOf(db);
  const combined = await store.statements(sb, { from: '2026-01-01', to: '2026-07-31', basis: 'combined' });
  assert.deepEqual([combined.income.total_revenue, combined.income.total_expenses, combined.income.result], [290, 555.5, -265.5]);
  assert.deepEqual([combined.position.total_assets, combined.position.total_liabilities, combined.position.total_equity], [1648, 903.5, 1010]);
  assert.deepEqual(combined.position.equity.map(l => [l.account_code, l.amount]), [['2201', 950], ['2202', 60]], 'retained earnings as carried, not re-derived');
  assert.deepEqual([combined.position.result_brought_forward, combined.position.period_result, combined.position.result_not_closed], [0, -265.5, -265.5]);
  assert.equal(combined.position.total_liabilities_and_equity, 1648);
  assert.deepEqual([combined.difference, combined.balanced, combined.complete, combined.trial_balance_balanced], [0, true, true, true]);
  assert.deepEqual(combined.treatment, { fiscal_year_start: '2026-01-01', prior_years_result_not_closed: 0, current_year_result: -265.5, total: -265.5, difference: 0, agrees: true });

  /* The native books of July: the result up to the cutover came in with the opening balance (brought forward). */
  const native = await store.statements(sb, { from: CUTOVER, to: '2026-07-31', basis: 'native' });
  assert.deepEqual([native.income.total_revenue, native.income.total_expenses, native.income.result], [90, 185, -95]);
  assert.deepEqual([native.position.result_brought_forward, native.position.period_result, native.position.result_not_closed], [-170.5, -95, -265.5]);
  assert.deepEqual(native.treatment, { fiscal_year_start: '2026-01-01', prior_years_result_not_closed: 0, current_year_result: -265.5, total: -265.5, difference: 0, agrees: true });
  assert.deepEqual([native.position.total_assets, native.difference, native.balanced], [1648, 0, true]);
  /* same position either way */
  for (const key of ['total_assets', 'total_liabilities', 'total_equity', 'result_not_closed', 'total_liabilities_and_equity']) assert.equal(native.position[key], combined.position[key], key);

  /* Past a year end without a closing entry: last year's result is shown as such, never folded into equity. */
  const next = await store.statements(sb, { from: '2027-01-01', to: '2027-01-31', basis: 'native' });
  assert.deepEqual([next.treatment.fiscal_year_start, next.treatment.prior_years_result_not_closed, next.treatment.current_year_result, next.treatment.agrees], ['2027-01-01', -265.5, 0, true]);
  assert.equal(next.position.total_equity, 1010);

  const table = reportTable('statements', combined, 'ar');
  assert.ok(table.rows.some(r => r._kind === 'check' && r.amount === 0));
  assert.equal(table.warnings.length, 0);
});

test('statements with an account that has no type are incomplete and say how many; nothing is guessed', { skip }, async () => {
  const { db } = await books();
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type, is_postable) values ('9', 'Suspense', null, true)");
  await rpc(db, `acc_post_journal_by_account('2026-07-26'::date, 'Unidentified deposit', 'X-1', 'manual', null, $1::jsonb, $2)`, [
    JSON.stringify([{ account_id: (await account(db, '1102')).id, debit: 75, credit: 0, description: 'Bank' }, { account_id: (await account(db, '9')).id, debit: 0, credit: 75, description: 'Unknown' }]), ACTOR]);
  for (const basis of ['native', 'combined']) {
    const s = await store.statements(sbOf(db), { from: basis === 'native' ? CUTOVER : '2026-01-01', to: '2026-07-31', basis });
    assert.deepEqual([s.complete, s.untyped_count, s.untyped.net_balance], [false, 1, -75]);
    assert.equal(s.position.total_assets, 1723);
    assert.equal(s.position.total_liabilities_and_equity, 1648, 'the untyped account is on neither side');
    assert.equal(s.difference, 0, 'the check holds only together with the untyped balance, which is shown');
    const table = reportTable('statements', s, 'en');
    assert.match(table.warnings[0], /incomplete: 1 account\(s\) with figures have no type/);
    assert.ok(table.checks[0].ok === false, 'an incomplete statement is never reported as proven');
  }
  /* an imported account number that is not in the chart is listed, untyped, with the imported name */
  await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, fiscal_year, posting_status) values ('2020', 'SL-2020', '2026-03-01', 'manual', '2026', 'posted')`);
  await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name) values ('2020', 0, 'debit', 5, '7777', 'Not in chart'), ('2020', 1, 'credit', 5, '1101', 'Cash')`);
  const mid = await tb(db, '2026-02-01', '2026-05-31', 'combined');
  const stray = mid.rows.find(r => r.account_code === '7777');
  assert.deepEqual([stray.in_chart, stray.name, stray.account_type, stray.own_closing], [false, 'Not in chart', null, 5]);
  assert.equal(mid.not_in_chart, 1);
});

test('general ledger of one account: opening, every line with its entry, running balance; the cutover is crossed once', { skip }, async () => {
  const { db, sale } = await shared();
  const sb = sbOf(db);
  const combined = await store.accountLedger(sb, { account: '12', from: '2026-01-01', to: '2026-07-31', basis: 'combined' });
  assert.equal(combined.opening, 115);
  assert.deepEqual(combined.lines.map(l => [l.entry_date, l.src, l.entry_kind, l.debit, l.credit, l.balance]), [
    ['2026-02-10', 'imported', 'sales', 230, 0, 345], ['2026-03-05', 'imported', 'catch_receipt', 0, 115, 230],
    ['2026-07-05', 'native', 'invoice', 207, 0, 437], ['2026-07-10', 'native', 'payment', 0, 100, 337],
    ['2026-07-15', 'native', 'invoice_credit_note', 0, 103.5, 233.5], ['2026-07-20', 'native', 'payment', 0, 130, 103.5]]);
  assert.deepEqual(combined.totals, { lines: 6, debit: 437, credit: 448.5, closing: 103.5 });
  assert.ok(!combined.lines.some(l => l.entry_kind === 'opening_balance'), 'the opening-balance entry is not a line of the combined ledger');

  const native = await store.accountLedger(sb, { account: '12', from: CUTOVER, to: '2026-07-31', basis: 'native' });
  assert.equal(native.opening, 230, 'the opening-balance entry is the opening balance');
  assert.deepEqual(native.lines.map(l => l.balance), [437, 337, 233.5, 103.5]);
  assert.equal(native.totals.closing, combined.totals.closing);
  /* before the cutover day the native ledger shows the opening-balance entry as a line */
  const whole = await store.accountLedger(sb, { account: '12', from: '2026-01-01', to: '2026-07-31', basis: 'native' });
  assert.deepEqual([whole.opening, whole.lines[0].entry_kind, whole.lines[0].debit, whole.totals.closing], [0, 'opening_balance', 230, 103.5]);

  /* every line opens its entry, and the entry names the document behind it */
  const entry = await store.entry(sb, { src: 'native', key: combined.lines[2].entry_key });
  assert.deepEqual([entry.entry.entry_kind, entry.document.kind, entry.document.id, entry.document.href], ['invoice', 'invoice', sale.id, `/invoices/${sale.id}`]);
  assert.deepEqual(entry.lines.map(l => [l.account_code, Number(l.debit), Number(l.credit)]), [['12', 207, 0], ['2102', 0, 27], ['4101', 0, 180]]);
  const settled = await store.entry(sb, { src: 'native', key: combined.lines[5].entry_key });
  assert.deepEqual([settled.document.kind, settled.document.documents[0].kind, settled.document.documents[0].external_id, settled.document.documents[0].href],
    ['payment', 'imported', '501', '/smartlife/sales-invoices/501/print']);
  const imported = await store.entry(sb, { src: 'imported', key: '2002' });
  assert.deepEqual([imported.entry.entry_no, imported.document.kind, imported.document.external_id, imported.document.href], ['SL-2002', 'imported', '501', '/smartlife/sales-invoices/501/print']);
  assert.equal((await store.entry(sb, { src: 'imported', key: '2003' })).document.href, '/smartlife/receipt/2003/print');
  for (const bad of [{ src: 'imported', key: '2004' }, { src: 'native', key: 'not-a-uuid' }, { src: 'imported', key: '999999' }]) {
    await assert.rejects(store.entry(sb, bad), e => e instanceof store.ReportError && e.code === 'ENTRY_NOT_FOUND' && e.status === 404);
  }
  await assert.rejects(store.accountLedger(sb, { account: '99999', from: CUTOVER, to: '2026-07-31', basis: 'native' }), e => e.code === 'ACCOUNT_NOT_FOUND');
  await assert.rejects(store.accountLedger(sb, { account: '12', from: '2025-06-01', to: '2026-07-31', basis: 'combined' }),
    e => e instanceof store.ReportError && e.code === 'RANGE_SPANS_FISCAL_YEARS' && e.status === 400 && !/ACC:|acc_/.test(e.message));
});

test('daily move of the native entries: every posted entry of the period, debit = credit', { skip }, async () => {
  const { db } = await shared();
  const sb = sbOf(db);
  const journal = await store.journal(sb, { from: CUTOVER, to: '2026-07-31' });
  assert.equal(journal.totals.entries, 8, 'the opening balance and the seven postings of July');
  assert.equal(journal.totals.debit, journal.totals.credit);
  assert.equal(journal.totals.debit, 2000 + 207 + 143.75 + 100 + 43.75 + 103.5 + 130 + 60);
  assert.equal(journal.totals.net, 0);
  assert.equal(journal.records[journal.records.length - 1].balance, 0);
  assert.equal(journal.records.filter(r => r.entry_kind === 'opening_balance').length, 13);
  assert.ok(journal.records.every(r => r.document_number && r.account_number && r.transaction_id));
  const dbTotals = (await db.query("select sum(total_debit) d from acc_journal_entries where status = 'Posted' and entry_date between '2026-07-01' and '2026-07-31'")).rows[0];
  assert.equal(journal.totals.debit, Number(dbTotals.d));
  /* period boundaries are inclusive on both ends */
  const day = await store.journal(sb, { from: '2026-07-06', to: '2026-07-10' });
  assert.deepEqual([...new Set(day.records.map(r => r.date))], ['2026-07-06', '2026-07-10']);
  const sorted = await store.journal(sb, { from: CUTOVER, to: '2026-07-31' }, { sort: 'debit', direction: 'desc' });
  assert.equal(sorted.records[0].debit, 719.5);
});

test('cash flow, direct method: opening cash + net movement = closing cash on both bases; no flow is forced into a category', { skip }, async () => {
  const { db } = await shared();
  const sb = sbOf(db);
  const byKey = cf => Object.fromEntries(cf.categories.map(c => [c.key, c.total]));

  const july = await store.cashFlow(sb, { from: CUTOVER, to: '2026-07-31', basis: 'native' });
  assert.deepEqual([july.opening_cash, july.net_movement, july.closing_cash, july.difference, july.identity_holds], [1154.5, 126.25, 1280.75, 0, true]);
  assert.deepEqual(byKey(july), { customers: 230, suppliers: -43.75, expenses: -60 });
  assert.deepEqual(july.sections, { operating: 126.25, financing: 0, unclassified: 0, opening_journal: 0 });
  assert.deepEqual(july.cash_accounts.map(a => [a.account_code, a.roles, a.opening, a.closing]), [['1101', 'cash', 719.5, 745.75], ['1102', 'bank', 435, 535]]);

  /* A native period that starts before the cutover day: the cash the opening-balance entry brought in is its own line. */
  const whole = await store.cashFlow(sb, { from: '2026-01-01', to: '2026-07-31', basis: 'native' });
  assert.deepEqual([whole.opening_cash, whole.sections.opening_journal, whole.sections.operating, whole.closing_cash, whole.difference], [0, 1154.5, 126.25, 1280.75, 0]);

  const year = await store.cashFlow(sb, { from: '2026-01-01', to: '2026-07-31', basis: 'combined' });
  assert.deepEqual([year.opening_cash, year.net_movement, year.closing_cash, year.difference, year.identity_holds], [960, 320.75, 1280.75, 0, true]);
  assert.deepEqual(byKey(year), { customers: 115 + 230, suppliers: -100 - 43.75, expenses: -70.5 - 60, owners: -50, unclassified: 300 });
  assert.deepEqual(year.sections, { operating: 70.75, financing: -50, unclassified: 300, opening_journal: 0 });
  const unclassified = year.categories.find(c => c.key === 'unclassified').lines;
  assert.deepEqual(unclassified.map(f => [f.account_code, f.amount, f.reason, f.evidence]), [['15', -200, 'asset_or_liability_without_role', null], ['2103', 500, 'asset_or_liability_without_role', null]]);
  assert.deepEqual(year.cash_only_entries, { entries: 1, turnover: 20, net: 0 }, 'the transfer between cash and bank changes no total');
  assert.equal(year.unclassified_count, 2);
  /* every classified line states its evidence */
  assert.ok(year.categories.filter(c => c.key !== 'unclassified').every(c => c.lines.every(f => /^(posting_role|account_type):/.test(f.evidence))));
  /* closing cash is the trial balance's cash */
  const t = figures(await tb(db, '2026-01-01', '2026-07-31', 'combined'), 'own_closing');
  assert.equal(year.closing_cash, t['1101'] + t['1102']);

  /* the entries behind one line */
  const lines = await store.cashFlowLines(sb, { from: '2026-01-01', to: '2026-07-31', basis: 'combined', account: '12' });
  assert.deepEqual(lines.lines.map(l => [l.entry_date, l.src, Number(l.amount)]), [['2026-03-05', 'imported', 115], ['2026-07-10', 'native', 100], ['2026-07-20', 'native', 130]]);

  /* a heading above the mapped accounts may be named; anything else is refused */
  const under11 = await store.cashFlow(sb, { from: '2026-01-01', to: '2026-07-31', basis: 'combined', cash_root: '11' });
  assert.deepEqual([under11.cash_accounts.map(a => a.account_code), under11.closing_cash, under11.difference], [['1101', '1102', '1103'], 1280.75, 0]);
  assert.deepEqual(under11.cash_headings.map(h => h.account_code), ['1', '11']);
  await assert.rejects(store.cashFlow(sb, { from: CUTOVER, to: '2026-07-31', basis: 'native', cash_root: '2' }), e => e.code === 'INVALID_CASH_HEADING');

  const table = reportTable('cash-flow', year, 'en');
  assert.ok(table.rows.some(r => r._kind === 'check' && r.amount === 0));
  assert.match(table.warnings[0], /2 line\(s\) are not classified/);
});

test('cash flow without a mapped cash or bank account is not available, with the reason', { skip }, async () => {
  const { db } = await books();
  await db.query("delete from acc_posting_accounts where key in ('cash', 'bank')");
  const cf = await store.cashFlow(sbOf(db), { from: CUTOVER, to: '2026-07-31', basis: 'native' });
  assert.deepEqual([cf.available, cf.reason, cf.cash_accounts.length], [false, 'NO_CASH_ACCOUNTS_MAPPED', 0]);
  assert.match(reportTable('cash-flow', cf, 'en').unavailable, /Not available: no account is mapped/);
});

test('receipt and payment vouchers of the native books, with the documents they settle, imported ones included', { skip }, async () => {
  const { db, sale, bill, payment } = await books();
  const sb = sbOf(db);
  const received = await store.payments(sb, { from: CUTOVER, to: '2026-07-31' }, 'in');
  assert.deepEqual(received.records.map(r => [r.receipt_number, r.date, r.amount, r.method, r.debit_account_number, r.credit_account_number, r.status]),
    [['RCPT-2026-00001', '2026-07-10', 100, 'bank', '1102', '12', 'Posted'], ['RCPT-2026-00002', '2026-07-20', 130, 'cash', '1101', '12', 'Posted']]);
  assert.deepEqual(received.records[0].documents.map(d => [d.kind, d.id, d.amount, d.href]), [['invoice', sale.id, 100, `/invoices/${sale.id}`]]);
  assert.deepEqual(received.records[1].documents.map(d => [d.kind, d.external_id, d.number, d.amount, d.href]), [['imported', '501', 'REF-501', 130, '/smartlife/sales-invoices/501/print']]);
  assert.deepEqual(received.totals, { rows: 2, amount: 230, reversed_rows: 0, reversed_amount: 0 });
  const paid = await store.payments(sb, { from: CUTOVER, to: '2026-07-31' }, 'out');
  assert.deepEqual(paid.records.map(r => [r.receipt_number, r.amount, r.debit_account_number, r.credit_account_number, r.documents[0].id]), [['PAY-2026-00001', 43.75, '2101', '1101', bill.id]]);
  /* the vouchers are the ledger: money received = debits of the cash accounts by vouchers */
  assert.equal(received.totals.amount, await n(db, `select sum(l.debit) n from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
     join acc_posting_accounts p on p.account_id = l.account_id where p.key in ('cash', 'bank') and e.source_type = 'payment'`));
  /* period boundaries */
  assert.equal((await store.payments(sb, { from: '2026-07-11', to: '2026-07-19' }, 'in')).records.length, 0);
  /* a reversed voucher stays listed, marked, and out of the total */
  await call(db, 'acc_reverse_payment', payment.id, 'wrong supplier', ACTOR);
  const after = await store.payments(sb, { from: CUTOVER, to: '2026-07-31' }, 'out');
  assert.deepEqual([after.records[0].status, after.records[0].reversal_reason, after.totals], ['Reversed', 'wrong supplier', { rows: 0, amount: 0, reversed_rows: 1, reversed_amount: 43.75 }]);
});

test('aging: the total is the register\'s open total for the same documents; credits are never netted into a bucket', { skip }, async () => {
  const { db } = await shared();
  const sb = sbOf(db);
  const registerOpen = async (side, asOf) => balanceBreakdown((await db.query(
    'select balance_amount from acc_document_register where doc_type = $1 and in_totals and (doc_date is null or doc_date <= $2)', [side, asOf])).rows.map(r => ({ balance_amount: Number(r.balance_amount) })));

  const ar = await store.aging(sb, 'sale', { as_of: '2026-09-01' });
  assert.deepEqual(ar.totals, { not_due: 0, d1_30: 0, d31_60: 3.5, d61_90: 0, d90_plus: 0, no_date: 100, gross: 103.5, credits: -40, net: 63.5, open_count: 2, credit_count: 1 });
  const reg = await registerOpen('sale', '2026-09-01');
  assert.deepEqual([ar.totals.gross, ar.totals.credits, ar.totals.net, ar.totals.open_count, ar.totals.credit_count], [reg.gross, reg.credits, reg.net, reg.openCount, reg.creditCount]);
  assert.deepEqual(ar.parties.map(p => [p.party, p.gross, p.credits, p.net]), [['Acme Trading', 103.5, 0, 103.5], ['Beta Stores', 0, -40, -40]]);
  assert.deepEqual(ar.documents.map(d => [d.number, d.source, d.balance, d.bucket, d.days]),
    [['REF-501', 'smartlife', 100, 'no_date', null], ['INV-2026-00001', 'native', 3.5, 'd31_60', 43], ['REF-502', 'smartlife', -40, 'credit', null]]);
  assert.equal(ar.documents_without_due_date, 1);
  assert.equal(ar.documents[0].settled_here, 130, 'the imported sale is net of the settlement recorded here');
  /* each bucket adds up to the gross; the credit is beside it */
  assert.equal(reports.r2(ar.buckets.reduce((s, b) => s + ar.totals[b], 0)), ar.totals.gross);

  /* age from the document date instead */
  const byDate = await store.aging(sb, 'sale', { as_of: '2026-09-01', age_by: 'document' });
  assert.deepEqual([byDate.totals.d31_60, byDate.totals.d90_plus, byDate.totals.no_date, byDate.totals.gross, byDate.totals.net], [3.5, 100, 0, 103.5, 63.5]);

  /* the as-of date leaves out later documents and moves the age; the total still equals the register's for that date */
  for (const asOf of ['2026-07-01', '2026-07-19', '2026-07-21', '2026-12-31']) {
    for (const side of ['sale', 'purchase']) {
      const a = await store.aging(sb, side, { as_of: asOf });
      const r = await registerOpen(side, asOf);
      assert.deepEqual([a.totals.gross, a.totals.credits, a.totals.net], [r.gross, r.credits, r.net], `${side} ${asOf}`);
    }
  }
  assert.equal((await store.aging(sb, 'sale', { as_of: '2026-07-01' })).documents.length, 2, 'the native invoice of 5 July is not yet there');
  assert.equal((await store.aging(sb, 'sale', { as_of: '2026-07-19' })).totals.not_due, 3.5);
  assert.equal((await store.aging(sb, 'sale', { as_of: '2026-07-21' })).totals.d1_30, 3.5);

  const ap = await store.aging(sb, 'purchase', { as_of: '2026-09-01' });
  assert.deepEqual([ap.totals.gross, ap.totals.credits, ap.totals.net, ap.documents.map(d => d.balance)], [345, 0, 345, [245, 100]]);
  /* the open receivables and payables are what the control accounts hold */
  const t = figures(await tb(db, CUTOVER, '2026-07-31', 'native'), 'own_closing');
  assert.equal(ap.totals.net, -t['2101']);
  const table = reportTable('aging-receivables', ar, 'en');
  assert.match(table.warnings[0], /1 open document\(s\) have no due date/);
  assert.equal(table.rows[table.rows.length - 1].net, 63.5);
});

test('VAT: output and input VAT of the native documents equal the movement of the VAT accounts, reversals and notes included', { skip }, async () => {
  const { db } = await books();
  const sb = sbOf(db);
  const july = await store.vatCheck(sb, { from: CUTOVER, to: '2026-07-31' });
  assert.deepEqual([july.output.documents, july.output.ledger, july.output.difference], [13.5, 13.5, 0], '27.00 on the invoice less 13.50 on its credit note');
  assert.deepEqual([july.input.documents, july.input.ledger, july.input.difference], [18.75, 18.75, 0]);
  assert.deepEqual([july.net.documents, july.net.ledger, july.net.difference, july.agrees, july.other_entries.count], [-5.25, -5.25, 0, true, 0]);
  /* This database has no v25: the expense part is explicitly "not installed" (checked on acc_vouchers), not a zero. */
  assert.deepEqual([july.expenses.available, july.expenses.installed, july.expenses.reason], [false, false, 'VOUCHERS_NOT_INSTALLED']);
  assert.deepEqual([july.output_account.account_code, july.input_account.account_code, july.same_account, july.counted_from], ['2102', '14', false, CUTOVER]);
  /* the same figures straight from the ledger; the opening balance of the VAT accounts is not a movement */
  assert.equal(await n(db, `select sum(l.credit - l.debit) n from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id join acc_posting_accounts p on p.account_id = l.account_id
     where p.key = 'output_vat' and e.source_type not like 'opening%'`), 13.5);
  /* period boundaries: only the invoice */
  const early = await store.vatCheck(sb, { from: '2026-07-05', to: '2026-07-05' });
  assert.deepEqual([early.output.documents, early.output.ledger, early.input.documents, early.agrees], [27, 27, 0, true]);
  /* a period that starts before the cutover counts from the cutover */
  assert.equal((await store.vatCheck(sb, { from: '2026-01-01', to: '2026-07-31' })).counted_from, CUTOVER);

  /* a second invoice, then reversed in full: plus on its date, minus on the reversal date; documents = ledger throughout */
  const inv = (await call(db, 'acc_save_invoice', invoicePayload({ invoice_date: '2026-07-28', customer_name: 'Gamma' }), ACTOR)).invoice;
  await call(db, 'acc_post_invoice', inv.id, inv.version, ACTOR);
  const withIt = await store.vatCheck(sb, { from: CUTOVER, to: '2026-07-31' });
  assert.deepEqual([withIt.output.documents, withIt.output.ledger, withIt.agrees], [40.5, 40.5, true]);
  await call(db, 'acc_reverse_invoice', inv.id, 'issued in error', 2, ACTOR);
  const all = await store.vatCheck(sb, { from: CUTOVER, to: '2199-12-31' });
  assert.deepEqual([all.output.documents, all.output.ledger, all.output.difference, all.agrees], [13.5, 13.5, 0, true]);
  assert.deepEqual([(await store.vatCheck(sb, { from: CUTOVER, to: '2026-07-31' })).output.documents, (await store.vatCheck(sb, { from: CUTOVER, to: '2026-07-31' })).agrees], [40.5, true]);

  /* an entry that no document posted moves the VAT account: the check fails and says why, it is not hidden */
  await rpc(db, `acc_post_journal_by_account('2026-07-30'::date, 'VAT correction', 'ADJ-1', 'manual', null, $1::jsonb, $2)`, [
    JSON.stringify([{ account_id: (await account(db, '5101')).id, debit: 5, credit: 0, description: 'x' }, { account_id: (await account(db, '2102')).id, debit: 0, credit: 5, description: 'x' }]), ACTOR]);
  const off = await store.vatCheck(sb, { from: CUTOVER, to: '2026-07-31' });
  assert.deepEqual([off.output.documents, off.output.ledger, off.output.difference, off.agrees, off.other_entries.count, off.other_entries.net_credit], [40.5, 45.5, -5, false, 1, 5]);
  assert.match(reportTable('vat-check', off, 'en').warnings[0], /1 other entry\(ies\)/);

  /* without a cutover date native documents count nowhere: not available, with the reason */
  await db.query('update acc_settings set cutover_date = null');
  const none = await store.vatCheck(sb, { from: CUTOVER, to: '2026-07-31' });
  assert.deepEqual([none.available, none.reason], [false, 'NO_CUTOVER_DATE']);
});

test('cost centres: the imported lines by centre up to the cutover; native lines say why they cannot be reported', { skip }, async () => {
  const { db } = await shared();
  const sb = sbOf(db);
  const cc = await store.costCenters(sb, { from: '2026-01-01', to: '2026-12-31' });
  assert.equal(cc.imported_to, '2026-06-30');
  assert.deepEqual(cc.assigned.map(r => [r.number, r.name, r.debit, r.credit, r.lines]), [['CC1', 'Factory', 70.5, 0, 1]], 'the 999.00 line of August is after the cutover');
  assert.deepEqual([cc.unassigned.lines, cc.totals.debit, cc.totals.credit], [19, 1630.5, 1630.5], 'with the lines that carry no centre the report is the whole movement');
  assert.deepEqual([cc.native.available, cc.native.reason, cc.native.lines_in_period], [false, 'NATIVE_LINES_HAVE_NO_COST_CENTRE', 17]);
  const lines = await store.costCenterLines(sb, { number: 'CC1', from: '2026-01-01', to: '2026-12-31' });
  assert.deepEqual(lines.lines.map(l => [l.entry_key, l.account_code, Number(l.debit)]), [['2007', '5101', 70.5]]);
  assert.equal((await store.costCenters(sb, { from: CUTOVER, to: '2026-07-31' })).rows.length, 0);
  assert.match(reportTable('cost-centers', cc, 'en').warnings[0], /Native entries: not available by cost centre/);
});

test('inventory: the figures the database holds, each with its source; a valuation is never claimed', { skip }, async () => {
  const { db } = await shared();
  const inv = await store.inventory(sbOf(db), { as_of: '2026-07-31' });
  assert.deepEqual([inv.account.account_code, inv.ledger_native.own, inv.ledger_combined.own, inv.ledger_before_cutover.date, inv.ledger_before_cutover.own], ['13', 0, 0, '2026-06-30', 0]);
  /* the purchase of 10 units at 12.50 reached the stock table; the inventory account did not move */
  assert.deepEqual([inv.stock_now.rows_with_stock, inv.stock_now.rows_without_cost, inv.stock_now.value, inv.stock_now.reliable], [1, 0, 125, true]);
  assert.equal(inv.valuation_available, false);
  assert.deepEqual(inv.missing, ['SOURCE_PRODUCT_BALANCES_NOT_CAPTURED', 'NO_PERPETUAL_INVENTORY_POSTING', 'STOCK_IS_CURRENT_ONLY']);
  const table = reportTable('inventory', inv, 'en');
  assert.match(table.unavailableNote, /not available from the data present/);
  assert.ok(table.rows.some(r => /Not available/.test(r.status)));
  /* a stock row with a quantity and no cost is reported, not valued around */
  await db.query('update inv_stock set avg_cost = 0');
  const bad = await store.inventory(sbOf(db), { as_of: '2026-07-31' });
  assert.deepEqual([bad.stock_now.rows_without_cost, bad.stock_now.reliable, bad.missing.includes('STOCK_ROWS_WITHOUT_COST')], [1, false, true]);
  await db.query('update inv_stock set avg_cost = 12.5');
});

test('the store validates before it asks the database and never passes a database message on', { skip }, async () => {
  const { db } = await shared();
  const sb = sbOf(db);
  for (const bad of [{ from: '2026-07-31', to: '2026-07-01' }, { from: '2026-02-30', to: '2026-07-01' }, { from: 'x', to: '2026-07-01' }]) {
    await assert.rejects(store.trialBalance(sb, { ...bad, basis: 'native' }), e => e instanceof store.ReportError && e.code === 'INVALID_DATE_RANGE' && e.status === 400);
  }
  await assert.rejects(store.trialBalance(sb, { from: CUTOVER, to: '2026-07-31', basis: 'smartlife' }), e => e.code === 'INVALID_BASIS');
  await assert.rejects(store.aging(sb, 'sale', { as_of: '31/07/2026' }), e => e.code === 'INVALID_DATE');
  const broken = { rpc: async () => ({ data: null, error: { message: 'relation "acc_secret_table" does not exist', code: '42P01' } }), from: sb.from };
  await assert.rejects(store.trialBalance(broken, { from: CUTOVER, to: '2026-07-31' }), e => e instanceof store.ReportError && e.status === 500 && !/acc_secret|relation/.test(e.message));
  const missing = { rpc: async () => ({ data: null, error: { message: 'Could not find the function public.acc_report_trial_balance', code: 'PGRST202' } }), from: sb.from };
  await assert.rejects(store.trialBalance(missing, { from: CUTOVER, to: '2026-07-31' }), e => e.code === 'REPORTS_NOT_INSTALLED' && e.status === 503);
  /* defaults: from the cutover date to today */
  const def = await store.trialBalance(sb, {});
  assert.deepEqual([def.date_from, def.date_to, def.basis], [CUTOVER, store.today(), 'native']);
});
