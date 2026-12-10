'use strict';

/* Account statements: request parsing, line labels and links, and the Excel workbook (no database). */

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { SIDES, kindLabel, documentHref, attachmentsApi, parseStatementQuery, parsePartiesQuery, periodLabel, money, LIMITATION } = require('./partyStatement');
const { buildStatementWorkbook } = require('./partyStatementExcel');

const q = o => new URLSearchParams(o);

test('statement query: a party is required and dates must be real calendar dates in order', () => {
  assert.deepEqual(parseStatementQuery(q({ party: '  Acme  ' })), { party: 'Acme', from: null, to: null });
  assert.deepEqual(parseStatementQuery(q({ party: 'شركة', from: '2026-01-01', to: '2026-01-31' })), { party: 'شركة', from: '2026-01-01', to: '2026-01-31' });
  assert.ok(parseStatementQuery(q({})).error);
  assert.ok(parseStatementQuery(q({ party: '   ' })).error);
  assert.ok(parseStatementQuery(q({ party: 'A', from: '01/02/2026' })).error);
  assert.ok(parseStatementQuery(q({ party: 'A', from: '2026-02-30' })).error, '30 February is not a date');
  assert.ok(parseStatementQuery(q({ party: 'A', to: "2026-01-01'; drop table x" })).error);
  assert.ok(parseStatementQuery(q({ party: 'A', from: '2026-02-01', to: '2026-01-01' })).error);
  assert.ok(parseStatementQuery(q({ party: 'x'.repeat(301) })).error);
});

test('party list query: page and page size are bounded', () => {
  assert.deepEqual(parsePartiesQuery(q({})), { q: '', page: 1, size: 20 });
  assert.deepEqual(parsePartiesQuery(q({ q: ' acme ', page: '3', page_size: '50' })), { q: 'acme', page: 3, size: 50 });
  assert.deepEqual(parsePartiesQuery(q({ page: '-4', page_size: '100000' })), { q: '', page: 1, size: 100 });
  assert.equal(parsePartiesQuery(q({ q: 'x'.repeat(500) })).q.length, 120);
});

test('line labels and links follow the side and the source of the document', () => {
  assert.deepEqual(kindLabel('customer', { kind: 'invoice', debit: 10, credit: 0 }), ['Sales invoice', 'فاتورة مبيعات']);
  assert.deepEqual(kindLabel('supplier', { kind: 'bill', debit: 0, credit: 10 }), ['Purchase invoice', 'فاتورة مشتريات']);
  assert.equal(kindLabel('customer', { kind: 'payment' })[0], 'Receipt');
  assert.equal(kindLabel('supplier', { kind: 'payment' })[0], 'Payment');
  /* A credit application has two lines: the document that gives the credit and the one that takes it. */
  assert.equal(kindLabel('customer', { kind: 'credit_applied', debit: 5, credit: 0 })[0], 'Credit moved to another document');
  assert.equal(kindLabel('customer', { kind: 'credit_applied', debit: 0, credit: 5 })[0], 'Credit applied from another document');
  assert.equal(kindLabel('supplier', { kind: 'credit_applied', debit: 0, credit: 5 })[0], 'Credit moved to another document');
  assert.equal(kindLabel('customer', { kind: 'difference', debit: 0, credit: 5 })[0], 'Settled on the document, not in the payment history');
  assert.equal(kindLabel('customer', { kind: 'difference', debit: 5, credit: 0 })[0], 'Payment history exceeds the amount settled on the document');
  assert.deepEqual(kindLabel('customer', { kind: 'something_new' }), ['something_new', 'something_new'], 'an unknown kind is shown as it is, never blank');

  assert.equal(documentHref('customer', 'native:11111111-1111-4111-8111-111111111111'), '/invoices/11111111-1111-4111-8111-111111111111');
  assert.equal(documentHref('supplier', 'native:11111111-1111-4111-8111-111111111111'), '/bills/11111111-1111-4111-8111-111111111111');
  assert.equal(documentHref('customer', 'smartlife:2036'), '/smartlife/sales-invoices/2036/print');
  assert.equal(documentHref('supplier', 'smartlife:2036'), '/smartlife/purchases/2036/print');
  assert.equal(documentHref('customer', 'smartlife:a/b'), '/smartlife/sales-invoices/a%2Fb/print');
  assert.equal(documentHref('customer', 'other:1'), null);
  assert.equal(documentHref('customer', ''), null);
  assert.equal(attachmentsApi('customer', 'smartlife:2036'), '/api/smartlife/sales-invoices/2036/attachments');
  assert.equal(attachmentsApi('supplier', 'native:abc'), '/api/bills/abc/attachments');
  assert.equal(attachmentsApi('supplier', 'native:'), null);
  assert.equal(periodLabel('2026-01-01', null, 'en'), 'From 2026-01-01');
  assert.equal(periodLabel(null, null, 'ar'), 'كل التواريخ');
  assert.equal(money(1234.5), '1,234.50');
  assert.equal(SIDES.customer.module, 'customers');
  assert.equal(SIDES.supplier.module, 'suppliers');
});

const STATEMENT = {
  side: 'customer', party: 'شركة الاختبار', from: '2026-12-01', to: '2026-12-31', opening_balance: 499.99, total_debit: 207, total_credit: 100, closing_balance: 606.99,
  lines: [
    { n: 1, date: '2026-12-02', kind: 'invoice', source: 'native', doc_key: 'native:x', doc_number: 'INV-2026-0001', reference: 'INV-2026-0001', description: null, debit: 207, credit: 0, balance: 706.99, method: null },
    { n: 2, date: '2026-12-03', kind: 'payment', source: 'native', doc_key: 'native:x', doc_number: 'INV-2026-0001', reference: 'RCPT-1', description: 'transfer', debit: 0, credit: 100, balance: 606.99, method: 'bank' },
  ],
};

test('Excel: one row per line between the opening and totals rows, numbers as numbers, Arabic headers and party intact', async () => {
  for (const lang of ['en', 'ar']) {
    const { buffer, layout } = await buildStatementWorkbook({ statement: STATEMENT, side: 'customer', lang, company: { name_en: 'Test Co', name_ar: 'شركة' } });
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);
    const sheet = workbook.worksheets[0];
    assert.equal(layout.line_rows, 2);
    assert.equal(layout.totals_row - layout.opening_row - 1, 2, 'line rows sit between the opening row and the totals row');
    assert.equal(sheet.rowCount, layout.closing_row);
    const header = sheet.getRow(layout.header_row).values.slice(1);
    assert.deepEqual(header.slice(7, 9), lang === 'ar' ? ['مدين', 'دائن'] : ['Debit', 'Credit']);
    assert.equal(sheet.getRow(3).getCell(2).value, 'شركة الاختبار', 'the party name is written as Unicode text');
    assert.equal(sheet.getRow(layout.opening_row).getCell(10).value, 499.99);
    const first = sheet.getRow(layout.opening_row + 1);
    assert.deepEqual([first.getCell(1).value, first.getCell(2).value, first.getCell(8).value, first.getCell(9).value, first.getCell(10).value], [1, '2026-12-02', 207, null, 706.99]);
    assert.equal(typeof first.getCell(8).value, 'number');
    assert.equal(first.getCell(3).value, lang === 'ar' ? 'فاتورة مبيعات' : 'Sales invoice');
    assert.deepEqual([sheet.getRow(layout.totals_row).getCell(8).value, sheet.getRow(layout.totals_row).getCell(9).value], [207, 100]);
    assert.equal(sheet.getRow(layout.closing_row).getCell(10).value, 606.99);
    assert.equal(!!sheet.views[0].rightToLeft, lang === 'ar');
    assert.equal(sheet.getRow(7).getCell(2).value, LIMITATION[lang === 'ar' ? 1 : 0], 'the workbook says what the statement leaves out');
  }
});
