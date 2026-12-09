'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseRegisterQuery, applyFilters, withLinks } = require('./documentRegister');

const qs = s => new URLSearchParams(s);

test('defaults: newest first, page 1 of 25, no filters', () => {
  const q = parseRegisterQuery(qs(''));
  assert.deepEqual(q, { page: 1, pageSize: 25, sort: 'date', dir: 'desc', search: '', source: '', status: '', dateFrom: '', dateTo: '', inTotals: null });
});

test('unknown sort, status, source and malformed dates are dropped, page size is capped', () => {
  const q = parseRegisterQuery(qs('sort=drop&status=Hacked&source=other&dateFrom=2026-13&dateTo=x&pageSize=9999&page=-3&inTotals=maybe'));
  assert.equal(q.sort, 'date'); assert.equal(q.status, ''); assert.equal(q.source, '');
  assert.equal(q.dateFrom, ''); assert.equal(q.dateTo, ''); assert.equal(q.pageSize, 500); assert.equal(q.page, 1); assert.equal(q.inTotals, null);
});

test('search cannot inject PostgREST filter syntax or wildcards', () => {
  const q = parseRegisterQuery(qs('search=' + encodeURIComponent('INV%,status.eq.Paid)(*\\')));
  assert.equal(/[%,()*\\]/.test(q.search), false);
  assert.equal(q.search, 'INV status.eq.Paid');
});

test('filters are applied to the right columns, search is case-folded', () => {
  const calls = [];
  const fake = new Proxy({}, { get: (_, m) => (...a) => { calls.push([m, ...a]); return fake; } });
  applyFilters(fake, 'sale', parseRegisterQuery(qs('source=smartlife&status=Paid&dateFrom=2026-01-01&dateTo=2026-12-31&inTotals=no&search=TS-0001')));
  assert.deepEqual(calls, [
    ['eq', 'doc_type', 'sale'], ['eq', 'source', 'smartlife'], ['eq', 'status', 'Paid'],
    ['gte', 'doc_date', '2026-01-01'], ['lte', 'doc_date', '2026-12-31'], ['eq', 'in_totals', false],
    ['ilike', 'search_text', '%ts-0001%'],
  ]);
});

test('rows link by id, so a native and an imported document with the same number open different records', () => {
  const native = withLinks({ doc_type: 'sale', source: 'native', native_id: 'u-1', number: 'INV-1' });
  const imported = withLinks({ doc_type: 'sale', source: 'smartlife', external_id: 'S 9', number: 'INV-1' });
  const bill = withLinks({ doc_type: 'purchase', source: 'smartlife', external_id: '42', number: 'P-1' });
  assert.equal(native.href, '/invoices/u-1');
  assert.equal(imported.href, '/smartlife/sales-invoices/S%209/print');
  assert.equal(bill.href, '/smartlife/purchases/42/print');
  assert.notEqual(native.href, imported.href);
});
