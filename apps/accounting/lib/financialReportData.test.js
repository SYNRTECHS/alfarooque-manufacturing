'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildVatReport, matchesPeriod, normalizeFinancialDocument } = require('./financialReportData');

test('normalizes verified SmartLife money and date fields without floating-point artifacts', () => {
  const row = normalizeFinancialDocument('sales-invoices', {
    id: 12, date: '2026-08-13T22:10:00+03:00', customer: 'Customer', total: 172.5, total_tax: 22.499999999,
  });
  assert.equal(row.date, '2026-08-13');
  assert.equal(row.total, 172.5);
  assert.equal(row.vat, 22.5);
});

test('period filtering uses stored local date text and does not shift UTC+3 dates', () => {
  assert.equal(matchesPeriod('2026-08-13T00:10:00+03:00', '8', '2026'), true);
  assert.equal(matchesPeriod('2026-07-31T23:10:00Z', '8', '2026'), false);
});

test('VAT report keeps sales and purchase tax separate and calculates net VAT', () => {
  const report = buildVatReport(
    [{ id: 1, date: '2026-08-13', reference_no: 'S-1', customer: 'A', grand_total: 115, total_tax: 15 }],
    [{ id: 2, date: '2026-08-12', reference_no: 'P-1', supplier: 'B', grand_total: 57.5, tax: 7.5 }],
    '8', '2026',
  );
  assert.deepEqual(report.summary, { sales: 115, salesVat: 15, purchases: 57.5, purchaseVat: 7.5, netVat: 7.5, salesCount: 1, purchaseCount: 1 });
  assert.deepEqual(report.rows.map(r => r.type), ['Sale', 'Purchase']);
});

/* ---- cutover rule: imported before the cutover, native posted documents on/after it ---- */
{
  const { readNativeFinancialDocuments, beforeCutover, nativeAsSourceRows, buildVatReport: vat } = require('./financialReportData');
  const fakeSb = rows => ({ from: () => ({ select: () => ({ in: () => ({ not: () => ({ gte: async () => ({ data: rows, error: null }) }) }) }) }) });
  const posted = { id: 'a', invoice_number: 'INV-2026-00001', invoice_date: '2026-12-05', customer_name: 'C', subtotal: 100, tax_amount: 15, total_amount: 115, paid_amount: 15, status: 'Partially Paid', currency: 'SAR' };
  const reversed = { id: 'b', invoice_number: 'INV-2026-00002', invoice_date: '2026-12-06', customer_name: 'D', subtotal: 200, tax_amount: 30, total_amount: 230, paid_amount: 0, status: 'Reversed', reversed_at: '2027-01-03T10:00:00Z', credit_note_number: 'CN-2027-00001', currency: 'SAR' };

  test('no cutover date means no native document is counted anywhere', async () => {
    assert.deepEqual(await readNativeFinancialDocuments(fakeSb([posted]), 'invoice', null), []);
    assert.equal(beforeCutover([{ date: '2027-01-01' }], null, r => r.date).length, 1);
  });

  test('imported rows dated on/after the cutover are excluded; undated rows are kept', () => {
    const rows = [{ date: '2026-11-30 10:00:00' }, { date: '2026-12-01 00:00:01' }, { date: null }];
    assert.deepEqual(beforeCutover(rows, '2026-12-01', r => r.date).map(r => r.date), ['2026-11-30 10:00:00', null]);
  });

  test('a reversed native document adds its original and a negative credit note on the reversal date', async () => {
    const docs = await readNativeFinancialDocuments(fakeSb([posted, reversed]), 'invoice', '2026-12-01');
    assert.equal(docs.length, 3);
    const cn = docs.find(d => d.reference_no === 'CN-2027-00001');
    assert.deepEqual([cn.date, cn.grand_total, cn.total_tax], ['2027-01-03', -230, -30]);
    assert.equal(docs.find(d => d.id === 'a').balance_amount, 100);
    const report = vat(docs, [], 'all', '2026', '', '');
    assert.deepEqual([report.summary.sales, report.summary.salesVat], [345, 45], 'Dec 2026 shows both originals; the credit note falls in 2027');
    const all = vat(docs, [], 'all', 'all', '', '');
    assert.deepEqual([all.summary.sales, all.summary.salesVat], [115, 15], 'across all periods the reversal nets to zero');
  });

  test('native rows map onto the dashboard source-row shape', async () => {
    const rows = nativeAsSourceRows(await readNativeFinancialDocuments(fakeSb([posted]), 'invoice', '2026-12-01'), 'sales_invoice');
    assert.deepEqual(rows[0], { record_type: 'sales_invoice', party_name: 'C', record_date: '2026-12-05', total_amount: 115, paid_amount: 15, balance_amount: 100, source_reference: 'INV-2026-00001', currency: 'SAR', source: 'native' });
  });
}
