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
  /* Documents come from the invoice/bill table; credit and debit notes (v12) from acc_adjustment_notes. */
  const fakeSb = (rows, notes = []) => ({ from: table => (table === 'acc_adjustment_notes'
    ? { select: () => ({ eq: async () => ({ data: notes, error: null }) }) }
    : { select: () => ({ in: () => ({ not: () => ({ gte: async () => ({ data: rows, error: null }) }) }) }) }) });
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

  test('credit and debit notes count on their own dates; notes on a reversed or uncounted document do not', async () => {
    const adjusted = { ...posted, adjusted_total: -23 };
    const notes = [
      { id: 'n1', invoice_id: 'a', note_type: 'credit', note_number: 'CN-2027-00002', note_date: '2027-01-10', subtotal: 40, tax_amount: 6, total_amount: 46 },
      { id: 'n2', invoice_id: 'a', note_type: 'debit', note_number: 'DN-2027-00001', note_date: '2027-01-11', subtotal: 20, tax_amount: 3, total_amount: 23 },
      { id: 'n3', invoice_id: 'b', note_type: 'credit', note_number: 'CN-2027-00003', note_date: '2027-01-12', subtotal: 1, tax_amount: 0.15, total_amount: 1.15 },
      { id: 'n4', invoice_id: 'elsewhere', note_type: 'credit', note_number: 'CN-2026-00009', note_date: '2026-11-01', subtotal: 9, tax_amount: 1.35, total_amount: 10.35 },
    ];
    const docs = await readNativeFinancialDocuments(fakeSb([adjusted, reversed], notes), 'invoice', '2026-12-01');
    assert.deepEqual(docs.filter(d => d.note_type).map(d => [d.reference_no, d.date, d.grand_total, d.total_tax]),
      [['CN-2027-00002', '2027-01-10', -46, -6], ['DN-2027-00001', '2027-01-11', 23, 3]]);
    assert.equal(docs.find(d => d.id === 'a').balance_amount, 77, 'amount owed 115 - 23 net notes, less 15 paid');
    const jan = vat(docs, [], 'all', '2027', '', '');
    assert.deepEqual([jan.summary.sales, jan.summary.salesVat], [-253, -33], 'January 2027 (VAT-inclusive sales): the full reversal -230/-30 and the two notes -46/-6 and +23/+3');
  });

  test('native rows map onto the dashboard source-row shape', async () => {
    const rows = nativeAsSourceRows(await readNativeFinancialDocuments(fakeSb([posted]), 'invoice', '2026-12-01'), 'sales_invoice');
    assert.deepEqual(rows[0], { record_type: 'sales_invoice', party_name: 'C', record_date: '2026-12-05', total_amount: 115, paid_amount: 15, balance_amount: 100, source_reference: 'INV-2026-00001', currency: 'SAR', source: 'native' });
  });
}
