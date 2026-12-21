'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { reportTable, REPORTS } = require('./bookReportTables');

const row = (code, level, o) => ({ account_code: code, name: code, name_ar: code, level, opening_debit: 0, opening_credit: 0, debit: 0, credit: 0, closing_debit: 0, closing_credit: 0, ...o });
const tb = {
  date_from: '2026-01-01', date_to: '2026-12-19', scope: { basis: 'combined' }, income_result: -100.5,
  rows: [
    row('20102', 2, { opening_credit: 100, debit: 30, credit: 80, closing_credit: 150 }),
    row('20102001', 3, { opening_credit: 100, credit: 80, closing_credit: 180 }),
    row('20102002', 3, { debit: 30, closing_debit: 30 }),
    row('10102', 2, { opening_debit: 1000, debit: 50, closing_debit: 1050 }),
    row('20201', 2, { opening_credit: 400, credit: 60, closing_credit: 460 }),
    row('50301', 2, { debit: 60, closing_debit: 60 }),
  ],
};

test('the three group reports are registered with both bases and a date range', () => {
  for (const k of ['partners-current', 'profit-distribution', 'depreciation']) assert.deepEqual([REPORTS[k].bases, REPORTS[k].range], [['native', 'combined'], true]);
});

test("partners' current: heading row is the total, children listed once, credit positive", () => {
  const t = reportTable('partners-current', tb, 'en');
  const head = t.rows.find(r => r.code === '20102');
  assert.equal(head._kind, 'total');
  assert.equal(head.closing, 150);
  assert.equal(t.rows.find(r => r.code === '20102002').closing, -30);   // a debit balance on a credit-positive account is negative
  assert.equal(t.rows.filter(r => r.code === '20102001').length, 1);
});

test('depreciation: net book value is cost less accumulated depreciation, from the posted balances', () => {
  const t = reportTable('depreciation', tb, 'ar');
  assert.equal(t.rows[t.rows.length - 1].closing, 590);
});

test('profit distribution: the period result leads and a missing group says so instead of inventing a figure', () => {
  const t = reportTable('profit-distribution', tb, 'en');
  assert.equal(t.rows[0].closing, -100.5);
  assert.ok(t.rows.some(r => r._kind === 'note'));
});
