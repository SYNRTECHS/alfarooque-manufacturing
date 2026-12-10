'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { financialStatements } = require('./nativeStatements');

const row = (code, type, opening, debit, credit, extra = {}) => ({ account_id: code, account_code: code, name: code, account_type: type,
  own_opening: opening, own_debit: debit, own_credit: credit, own_closing: opening + debit - credit, ...extra });
const tb = rows => ({ date_from: '2027-01-01', date_to: '2027-01-31', balanced: true, rows });

test('income statement uses the period movement; position uses closing balances; the check holds', () => {
  const s = financialStatements(tb([
    row('1010', 'Asset', 1000, 345, 100),            // bank: 1,245
    row('1020', 'Asset', 0, 115, 115),               // receivable settled: 0, left out
    row('2010', 'Liability', -200, 100, 15),         // 115 owed
    row('3010', 'Equity', -700, 0, 0),
    row('4010', 'Revenue', -300, 0, 400),            // 300 brought forward, 400 in the period
    row('5010', 'Expense', 200, 70, 0),              // 200 brought forward, 70 in the period
    row('1', null, 1000, 345, 100, { own_opening: 0, own_debit: 0, own_credit: 0, own_closing: 0 }),   // heading: rolled-up only
  ]));
  assert.deepEqual([s.income.total_revenue, s.income.total_expenses, s.income.result], [400, 70, 330]);
  assert.deepEqual([s.position.total_assets, s.position.total_liabilities, s.position.total_equity], [1245, 115, 700]);
  assert.deepEqual([s.position.result_brought_forward, s.position.period_result, s.position.result_not_closed], [100, 330, 430]);
  assert.equal(s.position.total_liabilities_and_equity, 1245);
  assert.deepEqual([s.difference, s.complete, s.accounts_with_figures], [0, true, 6]);
  assert.deepEqual(s.position.assets.map(l => l.account_code), ['1010']);
});

test('an account without a type is listed, not guessed, and the statements are marked incomplete', () => {
  const s = financialStatements(tb([row('1010', 'Asset', 0, 500, 0), row('9999', null, 0, 0, 500)]));
  assert.equal(s.complete, false);
  assert.deepEqual(s.untyped.accounts.map(l => [l.account_code, l.amount]), [['9999', -500]]);
  assert.deepEqual([s.position.total_assets, s.position.total_liabilities_and_equity, s.difference], [500, 0, 0]);
});

test('a contra balance keeps its sign and four decimals are kept', () => {
  const s = financialStatements(tb([row('4010', 'Revenue', 0, 10.0001, 0), row('1010', 'Asset', 0, 0, 10.0001)]));
  assert.deepEqual([s.income.total_revenue, s.income.result, s.position.total_assets, s.difference], [-10.0001, -10.0001, -10.0001, 0]);
});

test('an empty ledger gives empty statements', () => {
  const s = financialStatements(tb([]));
  assert.deepEqual([s.income.result, s.position.total_assets, s.complete, s.accounts_with_figures], [0, 0, true, 0]);
});
