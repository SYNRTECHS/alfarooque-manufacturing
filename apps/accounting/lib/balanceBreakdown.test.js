'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { balanceBreakdown } = require('./balanceBreakdown');

test('gross, credits and net are separate and reconcile: gross + credits = net', () => {
  const rows = [{ balance_amount: '100.005' }, { balance_amount: '50' }, { balance_amount: '-6900' }, { balance_amount: '0' }, { balance_amount: null }];
  const b = balanceBreakdown(rows);
  assert.deepEqual(b, { gross: 150.01, credits: -6900, net: -6749.99, openCount: 2, creditCount: 1 });
  assert.equal(Math.round((b.gross + b.credits) * 100) / 100, b.net);
});

test('empty input gives zeros', () => {
  assert.deepEqual(balanceBreakdown([]), { gross: 0, credits: 0, net: 0, openCount: 0, creditCount: 0 });
});
