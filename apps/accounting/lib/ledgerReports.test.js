'use strict';

/* Pure shaping of the financial reports (lib/ledgerReports.js): level selection, collapse, parents hidden, totals that
   never double count, links, and missing values kept missing. Made-up rows. */

const test = require('node:test');
const assert = require('node:assert/strict');
const r = require('./ledgerReports');

const row = (code, parent, level, matched, own = [0, 0, 0], extra = {}) => ({ account_code: code, parent_code: parent, level, matched,
  has_children: false, own_opening: own[0], own_debit: own[1], own_credit: own[2], ...extra });
const ROWS = [
  { ...row('1', null, 1, false), has_children: true }, { ...row('11', '1', 2, false), has_children: true },
  row('1101', '11', 3, true, [100, 50, 20]), row('1102', '11', 3, true, [-30, 0, 10]), row('12', '1', 2, true, [0, 5, 0]),
];

test('levels, collapse and hidden parents change what is shown, never the totals', () => {
  assert.deepEqual(r.visibleRows(ROWS, { maxLevel: 2 }).map(x => x.account_code), ['1', '11', '12']);
  assert.equal(r.visibleRows(ROWS, { maxLevel: 2 }).find(x => x.account_code === '11')._leafAtLevel, true);
  assert.deepEqual(r.visibleRows(ROWS, { collapsed: new Set(['11']) }).map(x => x.account_code), ['1', '11', '12']);
  assert.deepEqual(r.visibleRows(ROWS, { collapsed: new Set(['1']) }).map(x => x.account_code), ['1']);
  assert.deepEqual(r.visibleRows(ROWS, { showParents: false }).map(x => x.account_code), ['1101', '1102', '12']);
  const t = r.totalsOfOwn(ROWS);
  assert.deepEqual(t, { accounts: 3, opening_debit: 100, opening_credit: 30, debit: 55, credit: 30, closing_debit: 135, closing_credit: 40, net: 95 });
});

test('signs, rounding to four decimals, no negative zero', () => {
  assert.equal(r.signed('sales', -200.123456), 200.1235);
  assert.equal(r.signed('cost_of_sales', 12), 12);
  assert.ok(Object.is(r.signed('purchase_returns', 0), 0));
  assert.equal(r.round4(null), null);
});

test('links: account statement by chart id with the number as fallback; stock documents', () => {
  assert.equal(r.statementHref({ account_id: 'abc', account_code: '1101' }, '2026-01-01', '2026-12-31'), '/accounts/abc/statement?from=2026-01-01&to=2026-12-31&code=1101');
  assert.equal(r.statementHref({ account_id: null, account_code: '9999' }, 'a', 'b'), '/accounts/9999/statement?from=a&to=b&code=9999');
  assert.equal(r.movementHref({ src: 'smartlife_document', doc_kind: 'sales_invoice', doc_id: '5' }), '/smartlife/sales-invoices/5/print');
  assert.equal(r.movementHref({ src: 'smartlife_log', doc_kind: 'stock_exchange', doc_id: null }), null);
});

test('products: a missing cost or price stays missing and is named in the warnings', () => {
  const t = r.productBalancesTable({ date_from: '2026-01-01', date_to: '2026-12-31', rows: [{ code: 'A', name: 'x', current_qty: 2, selling_value: null }],
    totals: { products: 1, selling_value_missing: 1, stock_value_missing: 0, negative_products: 0 }, sources: { log_missing: true } }, 'en');
  assert.equal(t.rows[0].selling_value, null);
  assert.equal(t.warnings.length, 2);
  assert.match(t.warnings[0], /not completely imported/);
  assert.equal(r.productBalancesTable({ rows: [], totals: {}, sources: {} }, 'ar').title, 'أرصدة المنتجات');
});

test('flat mode shows own figures only, so the rows add up to the footer', () => {
  const rows = [{ ...row('4', null, 1, true, [0, 100, 0]), has_children: true, debit: 300 }, row('41', '4', 2, true, [0, 200, 0], { debit: 200 })];
  const flat = r.visibleRows(rows, { showParents: false });
  assert.deepEqual(flat.map(x => x.debit), [100, 200]);
  assert.equal(flat.reduce((s, x) => s + x.debit, 0), r.totalsOfOwn(rows).debit);
});

test('exact four-decimal sums: a billion plus ten thousand times 0.0001 is a billion and one', () => {
  const rows = [row('1', null, 1, true, [0, 1000000000, 0]), ...Array.from({ length: 10000 }, (_, i) => row(`x${i}`, null, 1, true, [0, 0.0001, 0]))];
  assert.equal(r.totalsOfOwn(rows).debit, 1000000001);
});

test('statement sections roll up only their own accounts, and keep accounts present in one period only', () => {
  const tb = { date_from: '2026-01-01', date_to: '2026-12-31', rows: [
    { ...row('401', null, 1, false), section: 'sales', has_children: true },
    { ...row('40101', '401', 2, true, [0, 0, 1000]), section: 'sales' },
    { ...row('40199', '401', 2, true, [0, 100, 0]), section: 'sales_returns' },
  ] };
  const prev = { date_from: '2025-01-01', date_to: '2025-12-31', rows: [
    { ...row('401', null, 1, false), section: 'sales', has_children: true },
    { ...row('40102', '401', 2, true, [0, 0, 800]), section: 'sales' },
  ] };
  const is = r.incomeStatement(tb, prev);
  const sales = is.sections.find(s => s.key === 'sales');
  assert.equal(sales.amount, 1000);
  assert.deepEqual(sales.accounts.map(a => [a.account_code, a.amount, a.previous]), [['401', 1000, 800], ['40101', 1000, 0], ['40102', 0, 800]]);
  assert.equal(is.sections.find(s => s.key === 'sales_returns').amount, 100);
  assert.equal(is.totals.net_sales, 900);
  /* Changed in round 3: 'complete' now also needs the ledger checks (this fixture has none); classification is 'classified'.
     Changed in round 4: there is no 'complete' verdict any more; it is asserted absent. */
  assert.equal(is.totals.classified, true);
  assert.equal('complete' in is.totals, false, 'no completeness verdict is given');
});

test('income statement: movement of accounts without a section is disclosed and marks the statement incomplete', () => {
  const tb = { date_from: 'a', date_to: 'b', rows: [{ ...row('9', null, 1, true, [0, 0, 5000]), section: 'unclassified' }, { ...row('50101', null, 1, true, [0, 1000, 0]), section: 'ga_expenses' }] };
  const is = r.incomeStatement(tb);
  /* Changed in round 4: was totals.complete false; now totals.classified false (no completeness verdict exists). */
  assert.deepEqual([is.totals.net_result, is.totals.classified, is.totals.unclassified_movement], [-1000, false, -5000]);
  const t = r.incomeStatementTable(is, 'en');
  assert.equal(t.checks.find(c => c.key === 'classified').ok, false);
  assert.ok(t.rows.some(x => x.account_code === '9'));
});

test('financial position: the earlier-years row shows when either period has it', () => {
  const mk = (open) => ({ date_from: 'a', date_to: 'b', rows: [{ ...row('4', null, 1, true, [open, 0, 0]), section: 'sales' }, { ...row('1', null, 1, true, [-open, 0, 0]), section: 'assets' }] });
  const fp = r.financialPosition(mk(0), mk(-12000));
  const t = r.financialPositionTable(fp, 'en');
  const line = t.rows.find(x => x.label === 'Results of earlier years not closed');
  assert.deepEqual([line.amount, line.previous], [0, 12000]);
});

const okLedger = { balanced: true, all_lines_represented: true, posting_verified: true };

test('round 3: a sales account below a returns account below a sales heading is shown once, under the sales heading', () => {
  const tb = { date_from: 'a', date_to: 'b', ledger_check: okLedger, rows: [
    { ...row('401', null, 1, false), section: 'sales', has_children: true },
    { ...row('40199', '401', 2, false), section: 'sales_returns', has_children: true },
    { ...row('4019901', '40199', 3, true, [0, 0, 700]), section: 'sales' },
  ] };
  const sales = r.incomeStatement(tb).sections.find(s => s.key === 'sales');
  assert.deepEqual(sales.accounts.map(a => [a.account_code, a.parent_code, a.amount]), [['401', null, 700], ['4019901', '401', 700]]);
  assert.equal(sales.accounts.filter(a => a.parent_code === null).length, 1, 'one root: the amount cannot be added twice');
});

/* Changed in round 4: 'reconciles' and 'complete' (verdicts) were removed. The replacement assertions: the unbalanced
   ledger is a finding with its difference in the checks panel, and the figures are still shown. */
test('round 3: the income statement carries the ledger checks; an incomplete ledger is never certified', () => {
  const rows = [{ ...row('40101', null, 1, true, [0, 0, 100000]), section: 'sales' }, { ...row('10101', null, 1, true, [0, 70000, 0]), section: 'assets' }];
  const bad = r.incomeStatement({ date_from: 'a', date_to: 'b', rows, ledger_check: { balanced: false, all_lines_represented: true, difference: 30000, total_debit: 70000, total_credit: 100000 } });
  assert.deepEqual([bad.totals.net_result, bad.totals.classified, 'complete' in bad.totals, 'reconciles' in bad.totals], [100000, true, false, false]);
  const t = r.incomeStatementTable(bad, 'en');
  const bal = t.checks.find(c => c.key === 'balanced');
  assert.deepEqual([bal.ok, bal.value], [false, 30000]);
  assert.ok(!t.checks.some(c => /complete\b/i.test(c.label) && c.ok === true), 'no check claims the statement is complete');
});

test('round 3: unclassified activity is disclosed even when it nets to zero, and for the comparative year', () => {
  const cur = { date_from: 'a', date_to: 'b', ledger_check: okLedger, rows: [{ ...row('9', null, 1, true, [0, 500, 500]), section: 'unclassified' }] };
  const prev = { date_from: 'c', date_to: 'd', ledger_check: okLedger, rows: [{ ...row('8', null, 1, true, [0, 0, 40]), section: 'unclassified' }] };
  const is = r.incomeStatement(cur, prev);
  assert.equal(is.totals.classified, false);
  const t = r.incomeStatementTable(is, 'en');
  assert.deepEqual(t.rows.filter(x => ['8', '9'].includes(x.account_code)).map(x => [x.account_code, x.amount, x.previous]), [['8', 0, -40], ['9', 0, 0]]);
});

test('round 3: drill-down carries every filter that shapes the figure, and the section', () => {
  const href = r.statementHref({ account_id: 'id1', account_code: '401', has_children: true, section: 'sales' }, '2026-01-01', '2026-12-31',
    { branch: '2', cost_center: 'CC1', account_type: 'Revenue', party: 'customer', search: 'x', exclude_unconfirmed: true }, { section: true });
  const q = new URL(href, 'http://h').searchParams;
  /* Changed in round 4: the flag is now exclude_unconfirmed, and 'section' is sent only for statement rows. */
  assert.equal(new URL(r.statementHref({ account_id: 'id1', account_code: '401', has_children: true, section: 'sales' }, 'a', 'b', {}), 'http://h').searchParams.get('section'), null,
    'a trial balance heading sends no section');
  assert.deepEqual(['branch', 'cost_center', 'account_type', 'party', 'search', 'exclude_unconfirmed', 'descendants', 'section'].map(k => q.get(k)),
    ['2', 'CC1', 'Revenue', 'customer', 'x', '1', '1', 'sales']);
});

test('round 3: exact four-decimal conversion up to the range a double can hold', () => {
  assert.equal(r.fromUnits(1234567890123n), 123456789.0123);
  assert.equal(r.fromUnits(-5n), -0.0005);
  assert.equal(r.fromUnits(5499999999999999n), 549999999999.9999);
});
