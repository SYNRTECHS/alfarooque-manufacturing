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
  assert.equal(is.totals.complete, true);
});

test('income statement: movement of accounts without a section is disclosed and marks the statement incomplete', () => {
  const tb = { date_from: 'a', date_to: 'b', rows: [{ ...row('9', null, 1, true, [0, 0, 5000]), section: 'unclassified' }, { ...row('50101', null, 1, true, [0, 1000, 0]), section: 'ga_expenses' }] };
  const is = r.incomeStatement(tb);
  assert.deepEqual([is.totals.net_result, is.totals.complete, is.totals.unclassified_movement], [-1000, false, -5000]);
  const t = r.incomeStatementTable(is, 'en');
  assert.equal(t.checks[1].ok, false);
  assert.ok(t.rows.some(x => x.account_code === '9'));
});

test('financial position: the earlier-years row shows when either period has it', () => {
  const mk = (open) => ({ date_from: 'a', date_to: 'b', rows: [{ ...row('4', null, 1, true, [open, 0, 0]), section: 'sales' }, { ...row('1', null, 1, true, [-open, 0, 0]), section: 'assets' }] });
  const fp = r.financialPosition(mk(0), mk(-12000));
  const t = r.financialPositionTable(fp, 'en');
  const line = t.rows.find(x => x.label === 'Results of earlier years not closed');
  assert.deepEqual([line.amount, line.previous], [0, 12000]);
});
