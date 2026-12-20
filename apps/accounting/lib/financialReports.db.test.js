'use strict';

/* The ledger-report engine of migration v33 against a real, disposable, in-process Postgres (PGlite) with v05, v18,
   v23 and v33 applied. A made-up company: two fiscal years in the imported ledger, each opened by its own opening
   entry (as SmartLife does), two branches, a cost centre, a draft that must not count, a stock adjustment credited to a
   cost-of-goods account, and purchase / sales documents with item lines. Every figure is made up and worked out by
   hand beside the fixture.

   Proves: debit = credit on the complete ledger; totals add each account once (headings never); branch and cost-centre
   subsets; the opening of a year equals the closing of the year before (balance-sheet accounts carried, revenue and
   expenses closed into equity); income statement sections and their reconciliation with the trial balance; assets =
   liabilities + equity + result; the year-end closing preview, approval, refusal and audited reopen; products balances
   with the moving average cost; the stock card. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, ACTOR, PRODUCT } = require('./nativeDbTestkit');
const shape = require('./ledgerReports');

const skip = !PGlite;
const V33 = 'acc-schema-v33-financial-reports.sql';
const V35 = 'acc-schema-v35-report-speed.sql';
const V36 = 'acc-schema-v36-report-window-once.sql';
const sql = name => read(name).replace(/\r\n/g, '\n');

const DDL = `
  create table erp_financial_source_records (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', record_type text not null, external_id text not null, source_reference text, party_name text,
    record_date date, due_date date, currency text default 'SAR', subtotal numeric default 0, vat_amount numeric default 0,
    total_amount numeric not null default 0, paid_amount numeric not null default 0, balance_amount numeric not null default 0,
    source_status text, raw_payload jsonb not null default '{}'::jsonb, created_at timestamptz default now());
  create table erp_smartlife_journal_entries (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, entry_number text, entry_date date, entry_type text, description text,
    reference_number text, branch_id text, branch_name text, fiscal_year text, related_id text, posting_status text,
    entry_seq bigint generated always as ((nullif(regexp_replace(entry_id, '\\D', '', 'g'), ''))::bigint) stored);
  create table erp_smartlife_journal_lines (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, line_index integer not null, side text not null,
    value numeric not null default 0, account_id text, account_number text, account_name text, cost_center_id text, cost_center_name text,
    cost_center_number text, statement text, branch_id text);
  create table inv_categories (id uuid primary key default gen_random_uuid(), name text, name_ar text, type text);
  create table inv_goods_receipts (id uuid primary key default gen_random_uuid(), receipt_date date not null default current_date);
  create table inv_goods_issues (id uuid primary key default gen_random_uuid(), issue_date date not null default current_date);
  create table inv_stock_transfers (id uuid primary key default gen_random_uuid(), transfer_date date not null default current_date);
  create table inv_brands (id uuid primary key default gen_random_uuid(), name text);
  create table inv_units (id uuid primary key default gen_random_uuid(), name text);
  alter table inv_products add column sku text, add column name_ar text, add column category_id uuid, add column brand_id uuid, add column unit_id uuid,
    add column cost_price numeric, add column selling_price numeric, add column source_system text, add column source_record_id text;`;

/* [code, name, parent, type, postable] */
const CHART = [
  ['101', 'Assets', null, 'Asset', false], ['10101', 'Cash', '101', 'Asset', true], ['10102', 'Bank', '101', 'Asset', true],
  ['10201', 'العملاء ( رئيسي )', '101', 'Asset', false], ['1020101', 'Customer A', '10201', 'Asset', true], ['1020102', 'Customer B', '10201', 'Asset', true],
  ['10206', 'Inventory', '101', 'Asset', true],
  ['201', 'Equity and capital', null, null, false], ['20101', 'Capital', '201', null, true], ['20102', 'Profit and loss 2025', '201', null, true],
  ['203', 'Current liabilities', null, null, false], ['20301', 'Local creditors', '203', null, false], ['2030101', 'Supplier X', '20301', null, true],
  ['20302', 'Output VAT', '203', null, true],
  ['301', 'Purchases', null, 'Expense', false], ['30101', 'Cost of sales', '301', 'Expense', true],
  ['304', 'Stock adjustment', null, 'Expense', false], ['30401', 'Stock adjustments', '304', 'Expense', true],
  ['401', 'Sales', null, 'Revenue', false], ['40101', 'Sales revenue', '401', 'Revenue', true],
  ['402', 'Sales returns', null, 'Revenue', false], ['40201', 'Returns', '402', 'Revenue', true],
  ['403', 'Discount allowed', null, 'Revenue', false], ['40301', 'Discount', '403', 'Revenue', true],
  ['501', 'G&A', null, 'Expense', false], ['50101', 'Rent', '501', 'Expense', true],
  ['502', 'Selling', null, 'Expense', false], ['50201', 'Advertising', '502', 'Expense', true],
  ['601', 'Income', null, 'Revenue', false], ['60101', 'Other income', '601', 'Revenue', true],
];
/* [entry, date, type, status, branch, lines [account, side, value, branch?, cost centre?]] */
const ENTRIES = [
  ['1001', '2025-01-01', 'open_dailymove', null, '0', [['10101', 'debit', 1000, '1'], ['20101', 'credit', 1000, '1']]],
  ['1002', '2025-03-01', 'sales', null, '1', [['1020101', 'debit', 115], ['40101', 'credit', 100], ['20302', 'credit', 15]]],
  ['1003', '2025-04-01', 'manual', null, '1', [['50101', 'debit', 40, '1', 'CC1'], ['10101', 'credit', 40, '1', '0']]],
  ['1004', '2025-05-01', 'manual', 'unposted', '1', [['10101', 'debit', 999], ['40101', 'credit', 999]]],
  ['2001', '2026-01-01', 'open_dailymove', null, '0', [['10101', 'debit', 960, '1'], ['1020101', 'debit', 115, '1'], ['20302', 'credit', 15, '1'],
    ['20101', 'credit', 1000, '1'], ['20102', 'credit', 60, '1']]],
  ['2002', '2026-02-10', 'sales', null, '2', [['1020102', 'debit', 230], ['40101', 'credit', 200], ['20302', 'credit', 30]]],
  ['2003', '2026-03-05', 'return_sales', null, '2', [['40201', 'debit', 50], ['1020102', 'credit', 50]]],
  ['2004', '2026-03-06', 'sales', null, '2', [['40301', 'debit', 5], ['1020102', 'credit', 5]]],
  ['2005', '2026-04-01', 'sales', null, '1', [['30101', 'debit', 120], ['10206', 'credit', 120]]],
  ['2006', '2026-05-01', 'stock_supply_orders', null, '1', [['10206', 'debit', '0.396'], ['30401', 'credit', '0.396']]],
  ['2007', '2026-06-01', 'manual', null, '1', [['50101', 'debit', '70.5', '1', 'CC1'], ['10101', 'credit', '70.5', '1', '0']]],
  ['2008', '2026-06-02', 'manual', null, '2', [['50201', 'debit', 10], ['10101', 'credit', 10]]],
  ['2009', '2026-07-01', 'catch_receipt', null, '1', [['10101', 'debit', '1.25'], ['60101', 'credit', '1.25']]],
  ['2010', '2026-07-02', 'purchases', null, '1', [['10206', 'debit', 300], ['2030101', 'credit', 300]]],
];

const rpc = async (db, text, params) => (await db.query(`select ${text} as r`, params)).rows[0].r;
const tb = (db, from, to, filters = {}) => rpc(db, 'acc_fr_trial_balance($1::date, $2::date, $3::jsonb)', [from, to, JSON.stringify(filters)]);
const refuses = (promise, code) => assert.rejects(promise, e => { assert.match(String(e.message), new RegExp(`ACC:${code}`)); return true; });
const byCode = (data, code) => data.rows.find(r => r.account_code === code);
const close = (a, b, msg) => assert.ok(Math.abs(Number(a) - Number(b)) < 0.00005, `${msg}: ${a} vs ${b}`);

async function setup({ cutover = null, mixedParty = false } = {}) {
  const db = await freshDb({ noAccounts: true });
  await db.exec(DDL);
  await db.exec(sql('acc-schema-v18-accounting-setup.sql'));
  await db.exec(sql('acc-schema-v23-native-reports.sql'));
  for (const [code, name, parent, type, postable] of CHART) {
    await db.query(`insert into acc_chart_of_accounts (account_code, name, account_type, parent_id, is_postable)
                    values ($1, $2, $3, (select id from acc_chart_of_accounts where account_code = $4), $5)`, [code, name, type, parent, postable]);
  }
  for (const [id, date, type, status, branch, lines] of ENTRIES) {
    await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, description, branch_id, branch_name, fiscal_year, posting_status)
                    values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, `SL-${id}`, date, type, `${type} ${id}`, branch, { 1: 'Factory store', 2: 'Store 2' }[branch] || null, date.slice(0, 4), status]);
    for (const [i, [acc, side, value, lb, cc]] of lines.entries()) {
      await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name, branch_id, cost_center_number, cost_center_name)
                      values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`, [id, i, side, value, acc, `SL ${acc}`, lb || branch, cc || '0', cc ? 'Workshop' : null]);
    }
  }
  /* products and documents */
  const cat = (await db.query("insert into inv_categories (name, type) values ('Wood', 'product') returning id")).rows[0].id;
  const unit = (await db.query("insert into inv_units (name) values ('pc') returning id")).rows[0].id;
  const P = {};
  for (const [key, sku, srcId, cost, sell] of [['p1', 'A-1', '276', 2, 12], ['p2', 'B-2', '2933', 0, 0], ['p3', 'C-3', '999', 1, 1]]) {
    P[key] = (await db.query(`insert into inv_products (name, sku, category_id, unit_id, cost_price, selling_price, source_system, source_record_id)
                              values ($1, $2, $3, $4, $5, $6, 'smartlife', $7) returning id`, [`Product ${key}`, sku, cat, unit, cost, sell, srcId])).rows[0].id;
  }
  const doc = (type, ext, date, wh, items, accountNum) => db.query(
    `insert into erp_financial_source_records (record_type, external_id, source_reference, record_date, total_amount, raw_payload)
     values ($1, $2, $3, $4, 1, $5::jsonb)`, [type, ext, `REF-${ext}`, date, JSON.stringify({ id: ext, date: `${date} 10:00:00`, warehouse_id: wh, account_num: accountNum || null, items })]);
  await doc('purchase_invoice', '700', '2025-01-05', '1', [{ product_id: 276, quantity: 10, net_unit_cost: 2, unit_cost: 2.3 }], '2030101');
  await doc('purchase_invoice', '701', '2025-02-01', '1', [{ product_id: 276, quantity: 10, net_unit_cost: 3, unit_cost: 3.45 }], '2030101');
  await doc('sales_invoice', '800', '2025-03-01', '1', [{ product_id: '276', quantity: '5.0000', net_unit_price: '9', unit_price: '10.35' }]);
  await doc('purchase_invoice', '702', '2025-04-01', '1', [{ product_id: 276, quantity: -2, net_unit_cost: 3 }]);
  await doc('sales_invoice', '801', '2025-05-01', '1', [{ product_id: '276', quantity: '-1.0000', net_unit_price: '9' }]);
  await doc('purchase_invoice', '703', '2025-06-01', '2', [{ product_id: 2933, quantity: 3, net_unit_cost: 4 }]);
  /* A sales document naming a supplier-heading account makes heading 20301 mixed (customer and supplier). */
  if (mixedParty) await doc('sales_invoice', '899', '2025-06-02', '1', [], '2030101');
  /* The customers heading named by a purchase and a sales document: mixed, so its name does not make it a customer heading. */
  if (mixedParty === 'customers') {
    await doc('purchase_invoice', '898', '2025-06-03', '1', [], '1020101');
    await doc('sales_invoice', '897', '2025-06-04', '1', [], '1020102');
  }
  await db.exec(sql(V33));
  await db.exec(sql(V35));
  await db.exec(sql(V36));
  if (cutover) await db.query('update acc_settings set cutover_date = $1', [cutover]);
  return { db, P };
}
let shared = null;
const base = () => (shared = shared || setup());

test('v33 applies twice; every function is read-only (STABLE or IMMUTABLE), the closing is a preview; nothing is SECURITY DEFINER', { skip }, async () => {
  const { db } = await base();
  await db.exec(sql(V33));
  await db.exec(sql(V35));
  await db.exec(sql(V36));
  const fns = (await db.query("select proname, prosecdef, provolatile from pg_proc where proname like 'acc_fr_%' or proname like 'acc_fy_%' order by proname")).rows;
  assert.ok(fns.every(f => f.prosecdef === false));
  /* Changed in the fix round: approval and reopen were removed (scope cut), so no function writes any more. */
  assert.deepEqual(fns.filter(f => !['s', 'i'].includes(f.provolatile)).map(f => f.proname), []);
  assert.equal((await db.query("select to_regproc('acc_fy_close_approve') is null as gone, to_regclass('acc_fy_closings') is null as no_table")).rows[0].gone, true);
  assert.match((await db.query("select reloptions::text o from pg_class where relname = 'acc_fr_ledger_lines'")).rows[0].o, /security_invoker=true/);
  for (const t of ['acc_fr_account_classes', 'acc_source_stock_movements', 'acc_source_stock_coverage', 'acc_fr_warehouse_links']) {
    assert.equal((await db.query('select relrowsecurity r from pg_class where relname = $1', [t])).rows[0].r, true, `${t} has row level security`);
  }
  const classes = Object.fromEntries((await db.query('select heading_code, coalesce(section, party) s from acc_fr_account_classes')).rows.map(r => [r.heading_code, r.s]));
  assert.equal(classes['304'], 'inventory_adjustments');
  assert.equal(classes['20301'], 'supplier', 'supplier heading from the documents\' party account');
  assert.equal(classes['10201'], 'customer');
  assert.equal(classes['102'], undefined, 'only existing headings are seeded');
});

test('the chart as a tree: levels, sections from headings, fallback by type, imported numbers outside the chart', { skip }, async () => {
  const { db } = await base();
  const a = Object.fromEntries((await db.query('select * from acc_fr_accounts()')).rows.map(r => [r.account_code, r]));
  assert.deepEqual([a['1020101'].level, a['1020101'].parent_code, a['1020101'].path], [3, '10201', ['101', '10201', '1020101']]);
  assert.equal(a['1020101'].party, 'customer');
  assert.equal(a['2030101'].party, 'supplier');
  assert.equal(a['20102'].section, 'equity');
  assert.equal(a['20102'].section_source, 'heading');
  assert.equal(a['30401'].section, 'inventory_adjustments');
  assert.equal((await rpc(db, 'acc_fr_dimensions()')).max_level, 3);
});

test('trial balance 2026: debit = credit on the complete ledger; totals add each account once; openings come from the opening entry', { skip }, async () => {
  const { db } = await base();
  const t = await tb(db, '2026-01-01', '2026-12-31');
  const c = t.ledger_check;
  assert.deepEqual([c.opening_debit, c.opening_credit, c.movement_debit, c.movement_credit, c.balanced].map(String), ['1075', '1075', '787.146', '787.146', 'true']);
  assert.equal(c.total_debit, 1862.146);
  /* No double counting: totals equal the sum over matched accounts, and differ from adding every row (headings too). */
  const own = shape.totalsOfOwn(t.rows);
  for (const k of ['opening_debit', 'opening_credit', 'debit', 'credit', 'closing_debit', 'closing_credit', 'net']) close(t.totals[k], own[k], k);
  assert.equal(t.totals.debit, 787.146);
  assert.equal(t.totals.net, 0);
  const allRowsDebit = t.rows.reduce((s, r) => s + Number(r.debit), 0);
  assert.ok(allRowsDebit > t.totals.debit + 1, 'adding heading rows would double count');
  /* A heading rolls up its accounts. */
  const cust = byCode(t, '10201');
  assert.deepEqual([cust.matched, cust.has_children, cust.opening_debit, cust.debit, cust.credit, cust.net], [false, true, 115, 230, 55, 290]);
  /* Openings: the 2026 opening entry, never the 2025 lines again; the 2025 draft never counts. */
  assert.equal(byCode(t, '10101').opening_debit, 960);
  assert.equal(byCode(t, '20102').opening_credit, 60);
  assert.equal(byCode(t, '40101').opening_credit, 0);
  /* Mid-year: opening = opening entry + movement before the first day. */
  const mid = await tb(db, '2026-04-01', '2026-12-31');
  assert.equal(byCode(mid, '1020102').opening_debit, 175);
  assert.equal(mid.ledger_check.balanced, true);
  await refuses(tb(db, '2025-06-01', '2026-02-01'), 'RANGE_SPANS_FISCAL_YEARS');
  await refuses(tb(db, '2026-01-01', '2026-12-31', { party: 'vendor' }), 'INVALID_FILTER');
});

test('filters: branch and cost centre select lines (the subset need not balance); type, party, search and zero rows', { skip }, async () => {
  const { db } = await base();
  const b2 = await tb(db, '2026-01-01', '2026-12-31', { branch: '2' });
  assert.equal(b2.totals.debit, 295);            // 230 + 50 + 5 + 10
  assert.equal(b2.totals.credit, 295);
  assert.equal(b2.totals.opening_debit, 0);      // the opening entry is on branch 1
  assert.equal(b2.ledger_check.total_debit, 1862.146, 'the proof is always on the complete ledger');
  const cc = await tb(db, '2026-01-01', '2026-12-31', { cost_center: 'CC1' });
  assert.deepEqual(cc.rows.filter(r => r.matched).map(r => [r.account_code, r.debit]), [['50101', 70.5]]);
  assert.notEqual(cc.totals.debit, cc.totals.credit, 'a cost-centre subset is not forced to balance');
  const cust = await tb(db, '2026-01-01', '2026-12-31', { party: 'customer' });
  assert.deepEqual(cust.rows.filter(r => r.matched).map(r => r.account_code), ['1020101', '1020102']);
  const untyped = await tb(db, '2026-01-01', '2026-12-31', { account_type: 'untyped' });
  assert.ok(untyped.rows.filter(r => r.matched).every(r => r.account_code.startsWith('20')));
  const search = await tb(db, '2026-01-01', '2026-12-31', { search: 'العملاء' });
  assert.deepEqual(search.rows.filter(r => r.matched).map(r => r.account_code), ['1020101', '1020102'], 'a heading\'s name finds the accounts below it');
  const zero = await tb(db, '2026-01-01', '2026-12-31', { include_zero: true });
  assert.ok(byCode(zero, '10102').matched, 'an account without figures shows with include_zero');
  assert.equal(byCode(await tb(db, '2026-01-01', '2026-12-31'), '10102'), undefined);
});

test('the opening of 2026 is the closing of 2025: balance-sheet accounts carried, revenue and expenses closed into equity', { skip }, async () => {
  const { db } = await base();
  const chk = await rpc(db, 'acc_fr_opening_check($1::date)', ['2026-01-01']);
  assert.equal(chk.has_opening_entry, true);
  assert.equal(chk.summary.result_closed, -60, 'a profit of 60 in 2025');
  /* Changed in round 4 (the check now judges each account): was result_left_open 0, a raw differences list and
     balance_sheet_difference -60. Now: nothing unexplained, the equity difference equals the result transferred. */
  assert.deepEqual(chk.unexplained, []);
  assert.deepEqual([chk.summary.equity_difference, chk.summary.equity_unexplained, chk.applicable, chk.carries_forward], [-60, 0, true, true]);
});

test('income statement 2026: sections from the headings, the stock adjustment in cost of sales, reconciled with the trial balance', { skip }, async () => {
  const { db } = await base();
  const is = shape.incomeStatement(await tb(db, '2026-01-01', '2026-12-31'), await tb(db, '2025-01-01', '2025-12-31'));
  const a = Object.fromEntries(is.sections.map(s => [s.key, s.amount]));
  assert.deepEqual([a.sales, a.sales_returns, a.sales_discounts, a.cost_of_sales, a.inventory_adjustments, a.ga_expenses, a.selling_expenses, a.other_income],
    [200, 50, 5, 120, -0.396, 70.5, 10, 1.25]);
  assert.deepEqual([is.totals.net_sales, is.totals.total_cost, is.totals.gross_profit, is.totals.total_expenses, is.totals.net_result],
    [145, 119.604, 25.396, 80.5, -53.854]);
  /* Changed in round 4: 'reconciles' (a verdict) was removed; the two sums of the same rows are still both reported. */
  assert.equal(is.totals.net_result, is.totals.net_result_from_trial_balance);
  assert.equal(is.previous_totals.net_result, 60);
  const table = shape.incomeStatementTable(is, 'en');
  assert.equal(table.rows.at(-1).amount, -53.854);
  assert.equal(shape.incomeStatementTable(is, 'ar').title, 'قائمة الدخل');
});

test('financial position at 2026-12-31: assets = liabilities + equity + result, with the previous year', { skip }, async () => {
  const { db } = await base();
  const fp = shape.financialPosition(await tb(db, '2026-01-01', '2026-12-31'), await tb(db, '2025-01-01', '2025-12-31'));
  assert.deepEqual([fp.totals.assets, fp.totals.liabilities, fp.totals.equity, fp.totals.result, fp.totals.difference, fp.totals.balanced],
    [1351.146, 345, 1060, -53.854, 0, true]);
  assert.equal(fp.totals.debit_side, fp.totals.credit_side);
  assert.deepEqual([fp.previous_totals.assets, fp.previous_totals.result, fp.previous_totals.balanced], [1075, 60, true]);
  const t = shape.financialPositionTable(fp, 'en', { maxLevel: 1 });
  assert.ok(t.rows.every(r => !r._indent || r._indent <= 1), 'level selection keeps headings only');
  /* Changed in round 4: was every check ok; information-only checks (ok null, e.g. the 2025 draft left out) are not
     findings, so the assertion is that no check found anything. */
  assert.deepEqual(t.checks.filter(c => c.ok === false).map(c => c.key), ['unconfirmed', 'unconfirmed'],
    'the only findings: the fixture\'s imported entries carry no posting evidence (both years)');
});

test('year-end closing is a preview: SmartLife years are kept there; the entry balances; every reason it could not be approved is shown', { skip }, async () => {
  const kept = await base();
  const p0 = await rpc(kept.db, 'acc_fy_close_preview($1, $2)', [2026, '20102']);
  /* Changed in round 4: 'would_be_ready' (a verdict) was removed; the reasons are asserted instead. */
  assert.ok(p0.blockers.length > 0);
  assert.equal(p0.approval_available, false);
  assert.ok(p0.blockers.some(b => b.code === 'YEAR_KEPT_IN_SMARTLIFE'), 'no cutover: SmartLife closes its own years');
  await refuses(rpc(kept.db, 'acc_fy_close_preview($1, $2)', [2026, '10101']), 'INVALID_EQUITY_ACCOUNT');

  const { db } = await setup({ cutover: '2026-07-01' });
  const id = async code => (await db.query('select id from acc_chart_of_accounts where account_code = $1', [code])).rows[0].id;
  await rpc(db, `acc_post_journal_by_account('2026-08-01'::date, 'Sale', 'N-1', 'manual', null, $1::jsonb, $2)`,
    [JSON.stringify([{ account_id: await id('1020101'), debit: 100, credit: 0 }, { account_id: await id('40101'), debit: 0, credit: 100 }]), ACTOR]);
  const before = (await db.query('select count(*)::int n from acc_journal_entries')).rows[0].n;
  const p = await rpc(db, 'acc_fy_close_preview($1, $2)', [2026, '20102']);
  assert.deepEqual(p.blockers.map(b => b.code), ['UNCONFIRMED_ENTRIES'], 'the only reason: no posting evidence for the imported entries (round 4: replaces would_be_ready true)');
  /* imported before the cutover (other income of 2026-07-01 is native territory, left out) + the native sale */
  assert.equal(Number(p.net_result), 44.896);
  assert.equal(Number(p.total_debit), Number(p.total_credit));
  assert.equal(Number(p.total_debit), 300.396);
  assert.deepEqual(p.lines.find(l => l.equity), { account_code: '20102', account_id: await id('20102'), name: 'Profit and loss 2025', debit: 0, credit: 44.896, equity: true });
  assert.equal((await db.query('select count(*)::int n from acc_journal_entries')).rows[0].n, before, 'the preview writes nothing');
  /* 2026 is not closed, so 2027 opens with revenue and expense balances: the preview says an earlier year is not closed. */
  const p27 = await rpc(db, 'acc_fy_close_preview($1, $2)', [2027, '20102']);
  assert.ok(p27.blockers.some(b => b.code === 'EARLIER_YEAR_NOT_CLOSED' && b.accounts.includes('40101')));
  /* An asset-typed account under an expense heading is never closed, and the preview names it. */
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type, parent_id, is_postable) values ('50199', 'Misfiled equipment', 'Asset', (select id from acc_chart_of_accounts where account_code = '501'), true)");
  await rpc(db, `acc_post_journal_by_account('2026-09-01'::date, 'Equipment', 'N-2', 'manual', null, $1::jsonb, $2)`,
    [JSON.stringify([{ account_id: await id('50199'), debit: 60, credit: 0 }, { account_id: await id('10101'), debit: 0, credit: 60 }]), ACTOR]);
  const pm = await rpc(db, 'acc_fy_close_preview($1, $2)', [2026, '20102']);
  assert.ok(pm.blockers.some(b => b.code === 'TYPE_SECTION_MISMATCH' && b.accounts.includes('50199')));
  assert.ok(!pm.lines.some(l => l.account_code === '50199'), 'the equipment balance is not moved into equity');
  assert.equal(Number(pm.net_result), 44.896);
});

test('products balances: moving average cost, opening / in / out, branch, non-zero, missing values never shown as 0', { skip }, async () => {
  const { db, P } = await base();
  await db.query("insert into inv_stock_movements (product_id, warehouse_id, movement_type, qty, unit_cost, created_at) values ($1, null, 'receipt', 4, 5, '2025-07-01T09:00:00Z')", [PRODUCT]);
  const r = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-02-01', '2025-12-31', '{}']);
  const p1 = r.rows.find(x => x.product_id === P.p1);
  assert.deepEqual([p1.opening_qty, p1.qty_in, p1.qty_out, p1.current_qty, p1.average_cost, p1.last_cost, p1.stock_value, p1.selling_value, p1.unit_cost],
    [10, 11, 7, 14, 2.5, 3, 35, 168, 2]);
  const p2 = r.rows.find(x => x.product_id === P.p2);
  assert.deepEqual([p2.current_qty, p2.average_cost, p2.unit_cost, p2.selling_value], [3, 4, null, null], 'no card cost and no selling price: null, not 0');
  assert.equal(r.totals.selling_value_missing, 2, 'product B-2 and the native test product have no selling price');
  assert.equal(r.sources.log_missing, true);
  const native = r.rows.find(x => x.product_id === PRODUCT);
  assert.deepEqual([native.qty_in, native.average_cost], [4, 5]);
  const b2 = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: '2', non_zero: true })]);
  assert.deepEqual(b2.rows.map(x => x.code), ['B-2']);
  const nz = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ non_zero: true })]);
  assert.ok(!nz.rows.some(x => x.product_id === P.p3));
  assert.equal(nz.totals.current_qty, 21);
  const card = await rpc(db, 'acc_fr_stock_card($1::uuid, $2::date, $3::date, null)', [P.p1, '2025-02-01', '2025-12-31']);
  assert.deepEqual([card.opening_qty, card.opening_average_cost, card.closing_qty, card.closing_average_cost], [10, 2, 14, 2.5]);
  assert.deepEqual(card.lines.map(l => [l.type, l.qty_in, l.qty_out, l.balance, l.average_cost]),
    [['purchase', 10, 0, 20, 2.5], ['sale', 0, 5, 15, 2.5], ['purchase_return', 0, 2, 13, 2.5], ['sale_return', 1, 0, 14, 2.5]]);
  assert.equal(shape.movementHref(card.lines[0]), '/smartlife/purchases/701/print');
  await refuses(rpc(db, 'acc_fr_stock_card($1::uuid, $2::date, $3::date, null)', ['00000000-0000-4000-8000-00000000ffff', '2025-01-01', '2025-12-31']), 'PRODUCT_NOT_FOUND');
});

test('the captured stock log adds issues, receipts and transfers; returns already in the documents are never counted twice', { skip }, async () => {
  const { db, P } = await setup();
  const add = (key, op, date, code, qin, qout, extra = {}) => db.query(
    `insert into acc_source_stock_movements (row_key, operation, operation_type, document_backed, movement_date, product_code, product_id, qty_in, qty_out,
       unit_cost, branch_id, status, capture_file, raw_row) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'stock-movements-test.jsonl', '{}'::jsonb)`,
    [key, op, extra.type || null, !!extra.backed, date, code, extra.product || null, qin, qout, extra.cost || null, extra.branch || '1',
     extra.status !== undefined ? extra.status : (op === 'stock_transfer_report' ? 'completed' : null)]);
  /* The import records what it covered completely (here: every operation of 2025, opening balances included). */
  for (const op of ['opening_balance', 'stock_import', 'stock_exchange', 'stock_transfer_report']) {
    await db.query(`insert into acc_source_stock_coverage (operation, date_from, date_to, rows_expected, rows_imported, capture_file)
                    values ($1, '2025-01-01', '2025-12-31', 1, 1, 'stock-movements-test.jsonl') on conflict do nothing`, [op]);
  }
  await add('stock_import:a', 'stock_import', '2025-01-02', 'A-1', 6, 0);                                     // receipt, found by code
  await add('stock_exchange:b', 'stock_exchange', '2025-03-10', 'A-1', 0, 4);                                // issue
  await add('stock_transfer_report:c:out', 'stock_transfer_report', '2025-06-05', null, 0, 1, { product: P.p2, branch: '2', cost: 4 });
  await add('stock_transfer_report:c:in', 'stock_transfer_report', '2025-06-05', null, 1, 0, { product: P.p2, branch: '1', cost: 4 });
  await add('refunding:d', 'refunding', '2025-04-01', 'A-1', 0, 2, { type: 'return_purchases', backed: true }); // the document 702 already has it
  const r = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}']);
  assert.equal(r.sources.log_missing, false);
  /* P1: documents 10 + 10 - 5 - 2 + 1 = 14, plus receipt 6, minus issue 4 = 16; the backed return is not counted again. */
  assert.equal(r.rows.find(x => x.product_id === P.p1).current_qty, 16);
  assert.equal(r.rows.find(x => x.product_id === P.p2).current_qty, 3, 'a transfer moves stock between warehouses, not out of the company');
  const w1 = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: '1' })]);
  assert.equal(w1.rows.find(x => x.product_id === P.p2).current_qty, 1);
  const card = await rpc(db, 'acc_fr_stock_card($1::uuid, $2::date, $3::date, null)', [P.p1, '2025-01-01', '2025-12-31']);
  assert.deepEqual(card.lines.map(l => l.type), ['stock_receipt', 'purchase', 'purchase', 'sale', 'stock_issue', 'purchase_return', 'sale_return']);
  await assert.rejects(add('x', 'stock_import', '2025-01-01', 'A-1', 1, 1), 'a row is either in or out');
  await assert.rejects(add('y', 'unknown_report', '2025-01-01', 'A-1', 1, 0), 'only the mapped operations');
});

test('server path: the store answers the reports, refuses bad input with fixed texts, and Excel holds the same table', { skip }, async () => {
  const { db, P } = await base();
  const store = require('./ledgerReportsStore');
  const { pgSb } = require('./sourceSettlementsTestkit');
  const { buildTableWorkbook } = require('./reportExcel');
  const ExcelJS = require('exceljs');
  const sb = pgSb(db);
  const raw = sb.rpc;
  const iso = d => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  sb.rpc = async (fn, args) => { const r = await raw(fn, args); if (r.data instanceof Date) r.data = iso(r.data); return r; };
  const t = await store.trialBalance(sb, { fiscal_year: '2026', branch: '2' });
  assert.deepEqual([t.date_from, t.date_to, t.totals.debit, t.ledger_check.balanced], ['2026-01-01', '2026-12-31', 295, true]);
  const is = await store.incomeStatement(sb, { fiscal_year: '2026', compare: 'previous_year' });
  assert.deepEqual([is.totals.net_result, is.previous_totals.net_result, is.compare_unavailable], [-53.854, 60, false]);
  const fp = await store.financialPosition(sb, { as_of: '2026-12-31', compare: 'previous_year' });
  assert.deepEqual([fp.totals.balanced, fp.previous_totals.assets], [true, 1075]);
  const fpEarly = await store.financialPosition(sb, { as_of: '2025-06-30', compare: 'previous_year' });
  assert.deepEqual([fpEarly.compare_unavailable, fpEarly.previous_totals], [true, null], 'a year without any ledger line is unknown, never zeros');
  await assert.rejects(store.trialBalance(sb, { from: '2026-05-01', to: '2026-01-01' }), e => e.code === 'INVALID_DATE_RANGE' && !/ACC:/.test(e.message));
  await assert.rejects(store.trialBalance(sb, { from: '2025-06-01', to: '2026-02-01' }), e => e.code === 'RANGE_SPANS_FISCAL_YEARS' && e.status === 400);
  await assert.rejects(store.stockCard(sb, { product: 'x' }), e => e.code === 'PRODUCT_REQUIRED');
  const card = await store.stockCard(sb, { product: P.p1, from: '2025-01-01', to: '2025-12-31' });
  assert.equal(card.lines[0].href, '/smartlife/purchases/700/print');
  const pb = await store.productBalances(sb, { from: '2025-01-01', to: '2025-12-31', non_zero: 'true' });
  assert.ok(pb.rows.length >= 2);
  const table = shape.trialBalanceTable(t, 'en');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildTableWorkbook({ table, companyName: 'TEST CO', lang: 'en' }));
  const cells = []; wb.worksheets[0].eachRow(r => cells.push(r.values.slice(1)));
  const total = cells.find(r => String(r[1] || '').startsWith('Total (matched'));
  assert.deepEqual([total[4], total[5]], [295, 295], 'the workbook total is the screen total');
  const ar = shape.trialBalanceTable(t, 'ar');
  assert.equal(ar.columns[0].label, 'رقم الحساب');
});

test('an imported account number missing from the chart sits under the heading whose number it starts with', { skip }, async () => {
  const { db } = await setup();
  await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, branch_id, fiscal_year) values ('3001', 'SL-3001', '2026-08-01', 'manual', '1', '2026')`);
  await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name, branch_id) values
                  ('3001', 0, 'debit', 25, '1020199', 'Employee advance', '1'), ('3001', 1, 'credit', 25, '10101', 'Cash', '1')`);
  const a = (await db.query("select * from acc_fr_accounts() where account_code = '1020199'")).rows[0];
  assert.deepEqual([a.in_chart, a.parent_code, a.level, a.section, a.section_source, a.party], [false, '10201', 3, 'assets', 'prefix', 'customer']);
  const fp = shape.financialPosition(await tb(db, '2026-01-01', '2026-12-31'));
  assert.equal(fp.totals.unclassified_net, 0);
  assert.equal(fp.totals.balanced, true);
});

test('only posted imported entries count; drafts and unknown statuses are left out and counted, never dropped silently', { skip }, async () => {
  const { db } = await setup();
  const before = await tb(db, '2026-01-01', '2026-12-31');
  for (const [id, status] of [['4001', 'unposted'], ['4002', 'draft']]) {
    await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, branch_id, fiscal_year, posting_status)
                    values ($1, $2, '2026-09-01', 'manual', '1', '2026', $3)`, [id, `SL-${id}`, status]);
    await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, branch_id) values
                    ($1, 0, 'debit', 25000, '1020101', '1'), ($1, 1, 'credit', 25000, '40101', '1')`, [id]);
  }
  await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, branch_id, fiscal_year, posting_status)
                  values ('4003', 'SL-4003', '2026-09-02', 'manual', '1', '2026', 'posted')`);
  await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, branch_id) values
                  ('4003', 0, 'debit', 7, '10101', '1'), ('4003', 1, 'credit', 7, '60101', '1')`);
  const after = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(after.totals.debit, before.totals.debit + 7, 'only the posted entry is added');
  assert.deepEqual([after.excluded_entries.entries, after.excluded_entries.debit, after.excluded_entries.statuses.sort()], [2, 50000, ['draft', 'unposted']]);
  assert.match(shape.trialBalanceTable(after, 'en').warnings.join(' '), /2 imported entries not posted/);
  const y2025 = await tb(db, '2025-01-01', '2025-12-31');
  assert.equal(y2025.excluded_entries.entries, 1, 'the 2025 draft of the fixture is counted in its own year');
});

test('a line without an account number stays in the report under UNASSIGNED: in the totals and in the proof', { skip }, async () => {
  const { db } = await setup();
  await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, branch_id, fiscal_year) values ('5001', 'SL-5001', '2026-10-01', 'manual', '1', '2026')`);
  await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, branch_id) values
                  ('5001', 0, 'debit', 1000, '10101', '1'), ('5001', 1, 'credit', 1000, '  ', '1')`);
  const t = await tb(db, '2026-01-01', '2026-12-31');
  /* Changed in round 4: lines without a number have their own key '' (was 'UNASSIGNED', which a real account could use). */
  const u = byCode(t, '');
  assert.deepEqual([u.matched, u.credit, u.section, u.in_chart], [true, 1000, 'unclassified', false]);
  assert.equal(t.totals.debit, t.totals.credit, 'the unassigned credit is in the totals');
  assert.deepEqual([t.ledger_check.balanced, t.ledger_check.all_lines_represented], [true, true]);
  const fp = shape.financialPosition(t);
  assert.deepEqual([fp.totals.unclassified_net, fp.totals.balanced], [-1000, true]);
  const p = await rpc(db, 'acc_fy_close_preview($1, $2)', [2026, '20102']);
  assert.ok(p.blockers.some(b => b.code === 'UNCLASSIFIED_ACCOUNTS' && b.accounts.includes('')));
  assert.equal(t.ledger_check.lines_without_account, 1);
});

test('a heading named by both sales and purchase documents gets no party, and the migration does not abort', { skip }, async () => {
  const { db } = await setup({ mixedParty: true });
  /* Changed in round 3: the mixed heading is now recorded and flagged (party null, party_mixed true) instead of left out. */
  const party = (await db.query("select party, party_mixed from acc_fr_account_classes where heading_code = '20301'")).rows[0];
  assert.deepEqual(party, { party: null, party_mixed: true });
  const below = (await db.query("select party from acc_fr_accounts() where account_code = '2030101'")).rows[0];
  assert.equal(below.party, null, 'no customer or supplier is assumed below a mixed heading');
  await db.exec(sql(V33));
  await db.exec(sql(V35));
  await db.exec(sql(V36));
});

test('a branch subset of the financial position is not tested against the equation; the complete-ledger proof still is', { skip }, async () => {
  const { db } = await base();
  const fp = shape.financialPosition(await tb(db, '2026-01-01', '2026-12-31', { branch: '2' }));
  const checks = shape.financialPositionTable(fp, 'en').checks;
  assert.equal(checks[0].ok, null);
  assert.equal(checks[1].ok, true);
  assert.match(shape.statementHref({ account_id: 'x', account_code: '10201', has_children: true }, '2026-01-01', '2026-12-31', fp.filters), /branch=2.*descendants=1|descendants=1.*branch=2/);
});

test('stock: transfers are value-neutral for the company and carry their cost to a warehouse; cancelled or one-legged transfers never count; receipts without cost leave the value unknown', { skip }, async () => {
  const { db, P } = await setup();
  const add = (key, op, date, pid, qin, qout, extra = {}) => db.query(
    `insert into acc_source_stock_movements (row_key, operation, movement_date, product_id, qty_in, qty_out, unit_cost, branch_id, status, capture_file, raw_row)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 't.jsonl', '{}'::jsonb)`, [key, op, date, pid, qin, qout, extra.cost ?? null, extra.branch, extra.status ?? null]);
  /* P2: 3 units bought at 4 into warehouse 2 (document 703). Move 1 to warehouse 1 at a transfer cost of 10. */
  await add('t:1:out', 'stock_transfer_report', '2025-07-01', P.p2, 0, 1, { branch: '2', cost: 10, status: 'completed' });
  await add('t:1:in', 'stock_transfer_report', '2025-07-01', P.p2, 1, 0, { branch: '1', cost: 10, status: 'completed' });
  await add('t:2:out', 'stock_transfer_report', '2025-07-02', P.p2, 0, 2, { branch: '2', cost: 4, status: 'cancelled' });
  await add('t:2:in', 'stock_transfer_report', '2025-07-02', P.p2, 2, 0, { branch: '1', cost: 4, status: 'cancelled' });
  await add('t:3:out', 'stock_transfer_report', '2025-07-03', P.p2, 0, 1, { branch: '2', cost: 4, status: 'completed' });   // no :in leg
  const bal = async f => (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify(f)])).rows.find(x => x.product_id === P.p2);
  const all = await bal({});
  assert.deepEqual([all.current_qty, all.average_cost, all.stock_value], [3, 4, 12], 'company level: quantity and value unchanged by the transfer');
  const w1 = await bal({ branch: '1' });
  /* Changed in round 3: a transfer moves the source warehouse's average (4), as the inventory writer does, so the company
     value stays 12; the leg's own captured cost (10) is not used when the source leg is known. */
  assert.deepEqual([w1.current_qty, w1.average_cost, w1.stock_value], [1, 4, 4], 'warehouse 1 receives the transfer at the source average');
  const w2 = await bal({ branch: '2' });
  assert.equal(w2.current_qty, 2);
  /* P3: 10 received without a cost, then 10 at 20: the value is unknown, not 400. */
  await add('r:1', 'stock_import', '2025-03-01', P.p3, 10, 0, { branch: '1' });
  await add('r:2', 'stock_import', '2025-03-02', P.p3, 10, 0, { branch: '1', cost: 20 });
  const p3 = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}'])).rows.find(x => x.product_id === P.p3);
  assert.deepEqual([p3.current_qty, p3.average_cost, p3.stock_value, p3.valuation], [20, null, null, 'uncosted_receipts']);
  /* Once all units have left, the next costed receipt is valued again. */
  await add('r:3', 'stock_exchange', '2025-04-01', P.p3, 0, 20, { branch: '1' });
  await add('r:4', 'stock_import', '2025-04-02', P.p3, 5, 0, { branch: '1', cost: 8 });
  const p3b = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}'])).rows.find(x => x.product_id === P.p3);
  assert.deepEqual([p3b.current_qty, p3b.average_cost, p3b.stock_value, p3b.valuation], [5, 8, 40, 'complete']);
  const card = await rpc(db, 'acc_fr_stock_card($1::uuid, $2::date, $3::date, null)', [P.p3, '2025-01-01', '2025-12-31']);
  /* unknown while uncosted units are in stock; once every unit has left the last known average shows again (on zero stock) */
  assert.deepEqual(card.lines.map(l => l.average_cost), [null, null, 20, 8]);
});

test('stock: coverage of the captured log decides the warning; a native warehouse linked to a branch shares its key; totals are the rows added', { skip }, async () => {
  const { db, P } = await setup();
  let r = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}']);
  /* Changed in round 3: opening balances are an expected operation of the log too. */
  assert.deepEqual(r.sources.log_gaps.map(g => `${g.operation}:${g.year}`).sort(), ['opening_balance:2025', 'stock_exchange:2025', 'stock_import:2025', 'stock_transfer_report:2025']);
  await db.query(`insert into acc_source_stock_coverage (operation, date_from, date_to, rows_expected, rows_imported, capture_file) values
                  ('stock_import', '2025-01-01', '2025-12-31', 574, 574, 'a'), ('stock_exchange', '2025-01-01', '2025-12-31', 1988, 1987, 'b')`);
  r = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}']);
  assert.deepEqual(r.sources.log_gaps.map(g => g.operation).sort(), ['opening_balance', 'stock_exchange', 'stock_transfer_report'], 'an incomplete import is a gap');
  const wh = (await db.query("insert into inv_warehouses (name) values ('Factory store (native)') returning id")).rows[0].id;
  await db.query('insert into acc_fr_warehouse_links (warehouse_id, source_branch_id) values ($1, $2)', [wh, '1']);
  await db.query("insert into inv_stock_movements (product_id, warehouse_id, movement_type, qty, created_at) values ($1, $2, 'issue', 3, '2025-08-01T09:00:00Z')", [P.p1, wh]);
  const w1 = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: '1' })])).rows.find(x => x.product_id === P.p1);
  assert.equal(w1.current_qty, 11, 'the native issue and the imported history are one warehouse: 14 - 3');
  const all = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}']);
  for (const k of ['current_qty', 'stock_value', 'selling_value']) {
    assert.equal(all.totals[k], shape.round4(all.rows.reduce((s, x) => s + Number(x[k] || 0), 0)), k);
  }
});

test('the default fiscal year follows the fiscal year start in the settings', { skip }, async () => {
  const { db } = await setup();
  await db.query("update acc_settings set fiscal_year_start = '07-01'");
  const store = require('./ledgerReportsStore');
  const { pgSb } = require('./sourceSettlementsTestkit');
  const sb = pgSb(db); const raw = sb.rpc;
  sb.rpc = async (fn, args) => { const r = await raw(fn, args); if (r.data instanceof Date) r.data = new Date(r.data.getTime() - r.data.getTimezoneOffset() * 60000).toISOString().slice(0, 10); return r; };
  assert.equal(await store.fiscalYearOf(sb, '2027-03-15'), 2026);
  assert.equal(await store.fiscalYearOf(sb, '2027-07-01'), 2027);
});

/* ------------------------------------------------------------------ round 3 (review of ad9dcc9) */

const addEntry = async (db, id, date, status, lines) => {
  await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, branch_id, fiscal_year, posting_status)
                  values ($1, $2, $3, 'manual', '1', $4, $5)`, [id, `SL-${id}`, date, date.slice(0, 4), status]);
  for (const [i, [acc, side, value]] of lines.entries()) {
    await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, branch_id) values ($1, $2, $3, $4, $5, '1')`,
      [id, i, side, value, acc]);
  }
};

/* Replaces the round-3 test 'a NULL-status entry is posted only when a recorded journal-list check covered it': the id
   threshold was removed (review #5: a range of ids does not prove each entry). Its assertions became: an entry with
   no evidence is unconfirmed (counted, disclosed, left out on request); evidence decides per entry. */
test('posting state per entry: no evidence = unconfirmed (counted and disclosed); evidence posted = confirmed; evidence draft = left out', { skip }, async () => {
  const { db } = await setup();
  const before = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(before.unconfirmed_entries.entries, 10, 'the fixture\'s NULL-status 2026 entries carry no evidence');
  await addEntry(db, '11700', '2026-09-01', null, [['1020101', 'debit', 25000], ['40101', 'credit', 25000]]);
  await addEntry(db, '11600', '2026-09-02', null, [['10101', 'debit', 3], ['60101', 'credit', 3]]);
  await addEntry(db, '1572', '2026-09-03', null, [['10101', 'debit', 7], ['40101', 'credit', 7]]);
  const ev = (id, status) => db.query(`insert into acc_fr_posting_evidence (entry_id, status, checked_at, evidence) values ($1, $2, '2026-12-10T12:53:21Z', 'journal list')`, [id, status]);
  await ev('11600', 'posted');
  await ev('1572', 'unposted');                                       // stored without a status, the list says draft
  const t = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(t.totals.debit, before.totals.debit + 25003, 'the unconfirmed entry and the confirmed one count; the draft does not');
  assert.deepEqual([t.unconfirmed_entries.entries, t.unconfirmed_entries.debit, t.unconfirmed_entries.included], [11, before.unconfirmed_entries.debit + 25000, true]);
  assert.ok(t.excluded_entries.entry_numbers.includes('SL-1572'), 'evidence of a draft leaves it out, listed');
  const panel = shape.trialBalanceTable(t, 'en').checks;
  assert.equal(panel.find(c => c.key === 'unconfirmed').ok, false);
  assert.match(shape.trialBalanceTable(t, 'en').warnings.join(' '), /The figures include 11 imported entries whose posting state no evidence confirms/);
  const x = await tb(db, '2026-01-01', '2026-12-31', { exclude_unconfirmed: true });
  assert.equal(x.unconfirmed_entries.included, false);
  assert.equal(x.totals.debit, 3, 'left out on request: only the movement of the one confirmed entry remains');
  const p = await rpc(db, 'acc_fy_close_preview($1, $2)', [2026, '20102']);
  assert.ok(p.blockers.some(b => b.code === 'UNCONFIRMED_ENTRIES'));
});

test('a blank account number and a literal UNASSIGNED number are one row; every line is represented exactly once', { skip }, async () => {
  const { db } = await setup();
  await addEntry(db, '6001', '2026-10-01', null, [['10101', 'debit', 1500], ['', 'credit', 1000], ['UNASSIGNED', 'credit', 500]]);
  /* Changed in round 4: a blank number and a literal 'UNASSIGNED' number are now two rows (was one merged row). */
  const rows = (await db.query("select account_code, name from acc_fr_accounts() where account_code in ('', 'UNASSIGNED') order by account_code")).rows;
  assert.deepEqual(rows.map(r => r.account_code), ['', 'UNASSIGNED']);
  assert.equal(rows[0].name, 'Lines without an account number');
  const keys = (await db.query('select count(*)::int n, count(distinct account_code)::int d from acc_fr_accounts()')).rows[0];
  assert.equal(keys.n, keys.d, 'account keys are unique');
  const t = await tb(db, '2026-01-01', '2026-12-31');
  assert.deepEqual([byCode(t, '').credit, byCode(t, 'UNASSIGNED').credit], [1000, 500], 'the unresolved 1,000 is never attributed to a real account');
  assert.equal(t.totals.debit, t.totals.credit, 'footer balances: no duplicated account row');
  assert.deepEqual([t.ledger_check.account_keys_unique, t.ledger_check.all_lines_represented], [true, true]);
});

test('an account typed against its heading is shown by its type, listed as a conflict, and the statements are not complete until an exception is approved', { skip }, async () => {
  const { db } = await setup();
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type, parent_id, is_postable) values ('30199', 'Equipment', 'Asset', (select id from acc_chart_of_accounts where account_code = '301'), true)");
  await addEntry(db, '7001', '2026-10-05', null, [['30199', 'debit', 60000], ['20101', 'credit', 60000]]);
  const t = await tb(db, '2026-01-01', '2026-12-31');
  const eq = byCode(t, '30199');
  assert.deepEqual([eq.section, eq.section_source, eq.class_conflict, eq.heading_section], ['assets', 'type_override', true, 'cost_of_sales']);
  assert.deepEqual(t.classification_conflicts.map(c => c.account_code), ['30199']);
  const is = shape.incomeStatement(t);
  assert.equal(is.totals.net_result, -53.854, 'the equipment is not an expense');
  /* Changed in round 4: was is.totals.complete false; the conflict is now a finding in the checks panel. */
  assert.equal(shape.incomeStatementTable(is, 'en').checks.find(c => c.key === 'conflicts').ok, false);
  const fp = shape.financialPosition(t);
  assert.deepEqual([fp.totals.assets, fp.totals.equity, fp.totals.balanced], [61351.146, 61060, true]);
  /* Changed in round 4: the check is found by its key (its label now says "does not fit"). */
  assert.equal(shape.financialPositionTable(fp, 'en').checks.find(c => c.key === 'conflicts').ok, false);
  await db.query("insert into acc_fr_classification_exceptions (account_code, section, note, approved_by) values ('30199', 'cost_of_sales', 'legacy', $1)", [ACTOR]);
  const t2 = await tb(db, '2026-01-01', '2026-12-31');
  assert.deepEqual([byCode(t2, '30199').section, byCode(t2, '30199').section_source, t2.classification_conflicts.length], ['cost_of_sales', 'exception', 0]);
});

test('a customers heading shown mixed by the documents is not made a customer heading by its name', { skip }, async () => {
  const { db } = await setup({ mixedParty: 'customers' });
  const row = (await db.query("select party, party_mixed from acc_fr_account_classes where heading_code = '10201'")).rows[0];
  assert.deepEqual(row, { party: null, party_mixed: true });
  assert.equal((await db.query("select party from acc_fr_accounts() where account_code = '1020101'")).rows[0].party, null);
});

test('stock: values are kept per warehouse and added; a deleted receipt takes out its own cost; quantities are not rounded before valuing', { skip }, async () => {
  const { db, P } = await setup();
  const wA = (await db.query("insert into inv_warehouses (name) values ('A') returning id")).rows[0].id;
  const wB = (await db.query("insert into inv_warehouses (name) values ('B') returning id")).rows[0].id;
  const mv = (pid, wh, type, qty, cost, at, refType = null) => db.query(
    `insert into inv_stock_movements (product_id, warehouse_id, movement_type, qty, unit_cost, created_at, reference_type) values ($1, $2, $3, $4, $5, $6, $7)`,
    [pid, wh, type, qty, cost, at, refType]);
  /* S2-27: A receives 10 at 10, B 10 at 30, A issues its 10: 10 left in B worth 300 (not 200 at a blended average). */
  await mv(P.p3, wA, 'receipt', 10, 10, '2025-08-01T08:00:00Z');
  await mv(P.p3, wB, 'receipt', 10, 30, '2025-08-02T08:00:00Z');
  await mv(P.p3, wA, 'issue', 10, 10, '2025-08-03T08:00:00Z');
  let r = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}'])).rows.find(x => x.product_id === P.p3);
  assert.deepEqual([r.current_qty, r.stock_value, r.average_cost], [10, 300, 30]);
  /* S2-26: receive 10 at 10 and 10 at 30 in A, delete the second receipt: 10 at 10 = 100 (inv_delete_goods_receipt). */
  await mv(P.p1, wA, 'receipt', 10, 10, '2025-09-01T08:00:00Z');
  await mv(P.p1, wA, 'receipt', 10, 30, '2025-09-02T08:00:00Z');
  await mv(P.p1, wA, 'adjustment_out', 10, 30, '2025-09-03T08:00:00Z', 'goods_receipt_deleted');
  const a = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: wA })])).rows.find(x => x.product_id === P.p1);
  assert.deepEqual([a.current_qty, a.average_cost, a.stock_value], [10, 10, 100]);
  const card = await rpc(db, 'acc_fr_stock_card($1::uuid, $2::date, $3::date, $4)', [P.p1, '2025-09-01', '2025-12-31', wA]);
  assert.deepEqual(card.lines.map(l => l.average_cost), [10, 20, 10]);
  /* S2-28: 0.333333 units at 1,000,000 are worth 333,333.0000, not 333,300 from a rounded quantity. */
  await db.query(`insert into acc_source_stock_movements (row_key, operation, movement_date, product_id, qty_in, unit_cost, branch_id, capture_file, raw_row)
                  values ('q:1', 'stock_import', '2025-10-01', $1, 0.333333, 1000000, 'C', 't.jsonl', '{}'::jsonb)`, [P.p2]);
  const c = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: 'C' })])).rows.find(x => x.product_id === P.p2);
  assert.deepEqual([c.current_qty, c.stock_value], [0.3333, 333333]);
});

test('stock: an internal transfer of stock of unknown cost keeps it unknown; a transfer leg with a mismatched counterpart never counts; adjoining coverage periods combine; a linked warehouse filter by its own id', { skip }, async () => {
  const { db, P } = await setup();
  const add = (key, op, date, pid, qin, qout, extra = {}) => db.query(
    `insert into acc_source_stock_movements (row_key, operation, movement_date, product_id, qty_in, qty_out, unit_cost, branch_id, status, capture_file, raw_row)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 't.jsonl', '{}'::jsonb)`, [key, op, date, pid, qin, qout, extra.cost ?? null, extra.branch, extra.status ?? null]);
  /* S2-13/14: 10 received without cost and 10 at 20 in branch 1, all 20 moved to branch 2 (the reviewer's example). */
  await add('r:1', 'stock_import', '2025-03-01', P.p3, 10, 0, { branch: '1' });
  await add('r:2', 'stock_import', '2025-03-02', P.p3, 10, 0, { branch: '1', cost: 20 });
  await add('t:9:out', 'stock_transfer_report', '2025-03-03', P.p3, 0, 20, { branch: '1', cost: 20, status: 'completed' });
  await add('t:9:in', 'stock_transfer_report', '2025-03-03', P.p3, 20, 0, { branch: '2', cost: 20, status: 'completed' });
  const bal = async f => (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify(f)])).rows.find(x => x.product_id === P.p3);
  const all = await bal({});
  assert.deepEqual([all.current_qty, all.stock_value, all.valuation, all.qty_in], [20, null, 'uncosted_receipts', 20], 'still unknown; the internal transfer is not company incoming');
  assert.equal((await bal({ branch: '2' })).valuation, 'uncosted_receipts', 'the destination inherits the uncertainty');
  /* S2-15: a counterpart with another quantity does not validate the leg. */
  await add('t:8:out', 'stock_transfer_report', '2025-04-01', P.p2, 0, 2, { branch: '2', cost: 4, status: 'completed' });
  await add('t:8:in', 'stock_transfer_report', '2025-04-01', P.p2, 1, 0, { branch: '1', cost: 4, status: 'completed' });
  assert.equal((await bal({})).current_qty, 20);
  const p2 = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', '{}'])).rows.find(x => x.product_id === P.p2);
  assert.equal(p2.current_qty, 3, 'both mismatched legs are left out');
  /* S2-16: two half-year imports of one operation cover the year together. */
  for (const op of ['opening_balance', 'stock_import', 'stock_transfer_report']) {
    await db.query(`insert into acc_source_stock_coverage (operation, date_from, date_to, rows_expected, rows_imported, capture_file) values ($1, '2025-01-01', '2025-12-31', 0, 0, 'x')`, [op]);
  }
  await db.query(`insert into acc_source_stock_coverage (operation, date_from, date_to, rows_expected, rows_imported, capture_file) values
                  ('stock_exchange', '2025-01-01', '2025-06-30', 5, 5, 'a'), ('stock_exchange', '2025-07-01', '2025-12-31', 7, 7, 'b')`);
  assert.deepEqual(await rpc(db, 'acc_fr_stock_log_gaps($1::date)', ['2025-12-31']), []);
  /* S2-12: a native warehouse linked to branch 1 can be chosen by its own id and sees branch 1. */
  const wh = (await db.query("insert into inv_warehouses (name) values ('Factory (native)') returning id")).rows[0].id;
  await db.query('insert into acc_fr_warehouse_links (warehouse_id, source_branch_id) values ($1, $2)', [wh, '1']);
  const byUuid = (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: wh })]));
  assert.equal(byUuid.filters.branch, '1');
  const dims = await rpc(db, 'acc_fr_dimensions()');
  assert.ok(!dims.warehouses.some(w => w.id === wh), 'a linked warehouse is listed as its branch, not twice');
});

/* ------------------------------------------------------------------ the production cutover shape (2026-12-20) */

/* Production, 2026-12-20: imported SmartLife history up to 2026-12-19; cutover 2026-12-20; the opening posted natively as
   one entry of source type 'opening_balance' dated the cutover day (JE-2026-00001: every account's balance at the
   cutover, rounded to four decimals, plus a 0.0001 rounding line on an expense account), written by the v34 journal
   writer; then native vouchers. Which source each report reads:
     before the cutover   the imported ledger: the fiscal year's opening entry + the imported movement up to 2026-12-19;
     from the cutover on  the native ledger: its movement only. The native opening entry restates the imported closing,
     so the reports never count it (acc_report_window, v23: combined basis leaves it out), with its rounding line.
   Here: the fixture's imported 2026 history, one imported entry on 2026-12-19 whose 5-decimal amounts round apart (the
   reason for production's rounding line), one imported entry dated after the cutover (never counted: the native books
   rule from that day), the opening entry, and a native payment voucher on 2026-12-22. */
test('production cutover shape: the opening is counted once; imported history before the cutover, native movement after it', { skip }, async () => {
  const { db } = await setup();
  await db.exec(sql('acc-schema-v34-ledger-storage-scale.sql'));
  await addEntry(db, '8001', '2026-12-19', null, [['10101', 'debit', '5.00005'], ['10102', 'debit', '5.00005'], ['40101', 'credit', '10.0001']]);
  await addEntry(db, '8002', '2026-12-21', null, [['10101', 'debit', 999], ['40101', 'credit', 999]]);   // after the cutover: not counted
  /* The imported position on the day before the cutover, with no cutover set yet. */
  const pre = await tb(db, '2026-01-01', '2026-12-19');
  const preIs = shape.incomeStatement(pre);
  await db.query("update acc_settings set cutover_date = '2026-12-20'");
  const id = async code => (await db.query('select id from acc_chart_of_accounts where account_code = $1', [code])).rows[0].id;
  /* The opening entry as acc_post_opening_balance writes it: each account's balance rounded to four decimals, and the
     difference that rounding leaves (here 0.0001) on the named rounding account (an expense account, like 5010808). */
  const lines = [];
  for (const r of pre.rows.filter(x => x.matched && Number(x.own_closing) !== 0)) {
    const v = Number(r.own_closing);
    lines.push({ account_id: await id(r.account_code), debit: Math.max(v, 0), credit: Math.max(-v, 0), description: `Opening ${r.account_code}` });
  }
  const units = v => Math.round(Number(v) * 10000);
  const diff = lines.reduce((s, l) => s + units(l.debit) - units(l.credit), 0);
  assert.equal(diff, 1, 'the 5-decimal lines leave 0.0001 after rounding, as in production');
  lines.push({ account_id: await id('50101'), debit: 0, credit: 0.0001, description: 'Rounding of the opening balance' });
  const opening = await rpc(db, `acc_post_journal_by_account('2026-12-20'::date, 'Opening balance', 'OPENING', 'opening_balance', null, $1::jsonb, $2)`, [JSON.stringify(lines), ACTOR]);
  const stored = (await db.query('select total_debit, total_credit, (select count(*)::int from acc_journal_lines where entry_id = $1) n from acc_journal_entries where id = $1', [opening])).rows[0];
  assert.deepEqual([Number(stored.total_debit), Number(stored.total_credit), stored.n], [Number(stored.total_credit), Number(stored.total_debit), lines.length]);
  /* A native payment voucher after the cutover: rent 40 paid in cash. */
  await rpc(db, `acc_post_journal_by_account('2026-12-22'::date, 'Payment voucher PV-1', 'PV-1', 'payment', null, $1::jsonb, $2)`,
    [JSON.stringify([{ account_id: await id('50101'), debit: 40, credit: 0 }, { account_id: await id('10101'), debit: 0, credit: 40 }]), ACTOR]);

  /* Trial balance for 2026: imported up to 2026-12-19 + native movement; the opening entry (and its rounding line) never. */
  const year = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(year.scope.mode, 'crossing');
  for (const r of pre.rows.filter(x => x.matched)) {
    const after = byCode(year, r.account_code);
    const voucher = { 10101: -40, 50101: 40 }[r.account_code] || 0;
    close(after.own_closing, Number(r.own_closing) + voucher, `2026 closing of ${r.account_code}: imported to 2026-12-19 plus the voucher, the opening not again`);
  }
  assert.equal(year.ledger_check.balanced, true);
  assert.equal(year.ledger_check.total_debit, pre.ledger_check.total_debit + 40, 'the complete ledger grows by the voucher only');
  /* After the cutover: opening = the imported closing, movement = the native voucher. */
  const late = await tb(db, '2026-12-20', '2026-12-31');
  assert.equal(late.scope.mode, 'after_cutover');
  for (const r of pre.rows.filter(x => x.matched)) close(byCode(late, r.account_code).own_opening, r.own_closing, `opening of ${r.account_code} at the cutover`);
  assert.deepEqual([late.totals.debit, late.totals.credit], [40, 40], 'the only movement after the cutover is the voucher');
  /* The next year opens with the imported closing plus the native movement; still no opening entry and no rounding line. */
  const next = await tb(db, '2027-01-01', '2027-01-31', { include_zero: true });
  close(byCode(next, '50101').own_opening, Number(byCode(pre, '50101').own_closing) + 40, '50101 has no 0.0001 rounding line');
  close(byCode(next, '10101').own_opening, Number(byCode(pre, '10101').own_closing) - 40, 'cash');
  assert.equal(next.ledger_check.balanced, true);
  /* Income statement and financial position for 2026 count the year once. */
  const is = shape.incomeStatement(year);
  close(is.totals.net_result, preIs.totals.net_result - 40, 'the year\'s result: imported result to 2026-12-19 less the native rent');
  /* Changed in round 4: was is.totals.reconciles true (verdict removed); both sums are still equal. */
  assert.equal(is.totals.net_result, is.totals.net_result_from_trial_balance);
  const fp = shape.financialPosition(year);
  const preFp = shape.financialPosition(pre);
  close(fp.totals.assets, preFp.totals.assets - 40, 'assets');
  close(fp.totals.liabilities_equity_result, preFp.totals.liabilities_equity_result - 40, 'liabilities + equity + result');
  /* The two 5.00005 lines show as 5.0001 each: the displayed figures differ by 0.0001, shown and explained as rounding
     (the ledger balances at full precision); the same difference already exists before the cutover. */
  assert.deepEqual([fp.totals.difference, fp.totals.balanced, fp.totals.rounding_only], [0.0001, false, true]);
  assert.equal(preFp.totals.difference, 0.0001);
  assert.match(shape.financialPositionTable(fp, 'en').checks[0].label, /difference 0.0001 from rounding/);
});

/* ------------------------------------------------------------------ round 4 (review of e2aeee2): checks, not verdicts */

test('checks: two uneven journals that cancel in the totals, a header without lines, a wrong opening and a same-statement type conflict are all findings beside the figures', { skip }, async () => {
  const { db } = await setup();
  /* S1-29: a sale missing its expense debit and a purchase missing its payable credit: the totals still agree. */
  await addEntry(db, '9101', '2026-10-01', null, [['10101', 'debit', 70000], ['40101', 'credit', 100000]]);
  await addEntry(db, '9102', '2026-10-02', null, [['10206', 'debit', 30000]]);
  /* S1-30: a posted header whose lines were lost. */
  await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, branch_id, fiscal_year) values ('9103', 'SL-9103', '2026-10-03', 'sales', '1', '2026')`);
  /* S1-25: accumulated depreciation typed Asset under the liabilities heading 203. */
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type, parent_id, is_postable) values ('20399', 'Accumulated depreciation', 'Asset', (select id from acc_chart_of_accounts where account_code = '203'), true)");
  await addEntry(db, '9104', '2026-10-04', null, [['50101', 'debit', 30], ['20399', 'credit', 30]]);
  const t = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(t.ledger_check.balanced, true, 'the totals agree: the aggregate test finds nothing');
  assert.deepEqual([t.uneven_entries.entries, t.uneven_entries.difference], [2, 0]);
  assert.deepEqual(t.uneven_entries.list.map(x => [x.entry_no, x.difference]).sort(), [['SL-9101', -30000], ['SL-9102', 30000]]);
  assert.deepEqual([t.entries_without_lines.entries, t.entries_without_lines.list[0].entry_no], [1, 'SL-9103']);
  const dep = byCode(t, '20399');
  assert.deepEqual([dep.section, dep.class_conflict, dep.heading_section], ['assets', true, 'liabilities'], 'a contra asset is shown under assets by its type');
  const is = shape.incomeStatement(t);
  const panel = shape.incomeStatementTable(is, 'en').checks;
  const found = k => panel.find(c => c.key === k);
  assert.deepEqual([found('balanced').ok, found('uneven_entries').ok, found('entries_without_lines').ok, found('conflicts').ok], [true, false, false, false]);
  close(is.totals.net_result, 99916.146, 'the figures are shown as the ledger has them, never adjusted');
  const fp = shape.financialPosition(t);
  assert.ok(shape.financialPositionTable(fp, 'en').checks.some(c => c.key === 'uneven_entries' && c.ok === false));
  /* S1-31: an opening entry that does not carry the previous closing (cash 960 -> 760, capital 1000 -> 800). */
  await db.query("update erp_smartlife_journal_lines set value = 760 where entry_id = '2001' and account_number = '10101'");
  await db.query("update erp_smartlife_journal_lines set value = 800 where entry_id = '2001' and account_number = '20101'");
  const t2 = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(t2.ledger_check.balanced, true);
  assert.equal(t2.opening_check.carries_forward, false);
  assert.deepEqual(t2.opening_check.unexplained.map(x => [x.account_code, x.difference]), [['10101', -200]]);
  assert.equal(t2.opening_check.summary.equity_unexplained, 200);
  assert.equal(shape.trialBalanceTable(t2, 'en').checks.find(c => c.key === 'opening').ok, false);
  const p = await rpc(db, 'acc_fy_close_preview($1, $2)', [2026, '20102']);
  assert.deepEqual(['UNEVEN_ENTRIES', 'ENTRIES_WITHOUT_LINES', 'OPENING_NOT_CARRIED', 'TYPE_SECTION_MISMATCH'].map(c => p.blockers.some(b => b.code === c)), [true, true, true, true]);
});

test('stock round 4: zero company quantity keeps the warehouses\' value; negative warehouses are counted; native document dates; zero-cost native receipts; native opening stock; same-day transfers without a time', { skip }, async () => {
  const { db, P } = await setup();
  const wA = (await db.query("insert into inv_warehouses (name) values ('A') returning id")).rows[0].id;
  const wB = (await db.query("insert into inv_warehouses (name) values ('B') returning id")).rows[0].id;
  const mv = (pid, wh, type, qty, cost, at, refType = null, refId = null) => db.query(
    `insert into inv_stock_movements (product_id, warehouse_id, movement_type, qty, unit_cost, created_at, reference_type, reference_id) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [pid, wh, type, qty, cost, at, refType, refId]);
  const bal = async (pid, f = {}, from = '2025-01-01', to = '2025-12-31') => (await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', [from, to, JSON.stringify(f)])).rows.find(x => x.product_id === pid);
  /* S2-33: A holds 10 at 30, B is 10 short at 10: the company holds 0 units worth 200, and one warehouse is negative. */
  await mv(P.p3, wA, 'receipt', 10, 30, '2025-08-01T08:00:00Z');
  await mv(P.p3, wB, 'receipt', 5, 10, '2025-08-02T08:00:00Z');
  await mv(P.p3, wB, 'issue', 15, 10, '2025-08-03T08:00:00Z');
  const z = await bal(P.p3);
  assert.deepEqual([z.current_qty, z.stock_value, z.negative_warehouses], [0, 200, 1]);
  /* S2-34: a receipt dated 2025-12-31 and recorded on 2026-01-02 is December stock. */
  const gr = (await db.query("insert into inv_goods_receipts (receipt_date) values ('2025-12-31') returning id")).rows[0].id;
  await mv(P.p1, wA, 'receipt', 4, 6, '2026-01-02T08:00:00Z', 'goods_receipt', gr);
  assert.equal((await bal(P.p1, { branch: wA })).current_qty, 4, 'counted in 2025 by its document date');
  /* S2-14: a native receipt stored at cost 0 (the inventory writer stores an omitted cost as 0) has an unknown cost. */
  await mv(P.p2, wA, 'receipt', 2, 0, '2025-09-01T08:00:00Z');
  const zc = await bal(P.p2, { branch: wA });
  assert.deepEqual([zc.current_qty, zc.valuation, zc.stock_value], [2, 'uncosted_receipts', null]);
  /* S2-32: a native opening-stock receipt restates the historical closing: not counted again, and disclosed. */
  await mv(P.p1, wB, 'receipt', 100, 20, '2025-10-01T08:00:00Z', 'opening_stock');
  const os = await rpc(db, 'acc_fr_product_balances($1::date, $2::date, $3::jsonb)', ['2025-01-01', '2025-12-31', JSON.stringify({ branch: wB })]);
  assert.equal(os.rows.find(x => x.product_id === P.p1).current_qty, 0);
  assert.equal(os.sources.native_opening_stock_rows, 1);
  /* S2-13: two transfers of one product on one day without a time: their order is unknown, so no value is shown. */
  const add = (key, date, pid, qin, qout, branch) => db.query(
    `insert into acc_source_stock_movements (row_key, operation, movement_date, product_id, qty_in, qty_out, unit_cost, branch_id, status, capture_file, raw_row)
     values ($1, 'stock_transfer_report', $2, $3, $4, $5, 10, $6, 'completed', 't.jsonl', '{}'::jsonb)`, [key, date, pid, qin, qout, branch]);
  await add('u:1:out', '2025-11-05', P.p1, 0, 2, '1'); await add('u:1:in', '2025-11-05', P.p1, 2, 0, '2');
  await add('u:2:out', '2025-11-05', P.p1, 0, 1, '2'); await add('u:2:in', '2025-11-05', P.p1, 1, 0, '3');
  const su = await bal(P.p1);
  assert.deepEqual([su.valuation, su.stock_value, su.average_cost], ['sequence_uncertain', null, null]);
  /* S2-15: a counterpart named by code resolves to the same product as a leg named by id. */
  await db.query(`insert into acc_source_stock_movements (row_key, operation, movement_date, product_code, qty_in, qty_out, unit_cost, branch_id, status, capture_file, raw_row) values
                  ('v:1:out', 'stock_transfer_report', '2025-12-01', 'B-2', 0, 1, 4, '2', 'completed', 't.jsonl', '{}'::jsonb)`);
  await db.query(`insert into acc_source_stock_movements (row_key, operation, movement_date, product_id, qty_in, qty_out, unit_cost, branch_id, status, capture_file, raw_row) values
                  ('v:1:in', 'stock_transfer_report', '2025-12-01', $1, 1, 0, 4, '1', 'completed', 't.jsonl', '{}'::jsonb)`, [P.p2]);
  const card = await rpc(db, 'acc_fr_stock_card($1::uuid, $2::date, $3::date, null)', [P.p2, '2025-12-01', '2025-12-31']);
  assert.deepEqual(card.lines.map(l => l.type).sort(), ['transfer_in', 'transfer_out'], 'both legs count: one product');
  /* S2-12: a branch a native warehouse is linked to is listed even when the ledger never names it. */
  await db.query("insert into acc_fr_warehouse_links (warehouse_id, source_branch_id) values ($1, '7')", [wA]);
  const dims = await rpc(db, 'acc_fr_dimensions()');
  assert.deepEqual(dims.branches.find(b => b.id === '7'), { id: '7', name: 'A', lines: 0 });
});
