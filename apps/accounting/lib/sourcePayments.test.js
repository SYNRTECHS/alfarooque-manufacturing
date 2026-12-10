'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { amount4, sourceTimestamp, readableNote, normalizePayment, normalizeVoucher, parseCsv, readExport, validateExport,
  linkPaymentHistory, reconcileDocuments } = require('./sourcePayments');

const pay = (over = {}) => ({ id: '10', date: '2026-01-05 10:30:00', bond_number: '7', payment_ref: '0007', sale_ref: '0100', purchase_ref: null,
  customer: 'Customer A', supplier: null, biller: 'Cashier', paid_by: 'Cash box 1', amount: 115, type: 'received', note: '', operation_type: 'automatic', created_by: 'user', ...over });
const voucher = (over = {}) => ({ bond_id: 50, bond_number: '7', reference: '900', date: '2026-01-05 10:30:00', from_account_id: 213, from_account: 'Customer A',
  to_account_id: 44, to_account: 'Cash box', amount: 115, currency: 'SAR', payment_method_id: 2, payment_method: 'Cash box 1', operation_type: 'sales',
  journal_id: 700, cost_center: null, notes: 'n', created_by: 'user', ...over });

test('amounts keep four decimals and drop float noise', () => {
  assert.equal(amount4(453.00999999999999), '453.0100');
  assert.equal(amount4('1,234.5'), '1234.5000');
  assert.equal(amount4(-0.00001), '0.0000');
  assert.equal(amount4('abc'), null);
  assert.equal(amount4(''), null);
});

test('timestamps are taken as printed and impossible dates refused', () => {
  assert.equal(sourceTimestamp('2026-01-05 10:30:00'), '2026-01-05T10:30:00');
  assert.equal(sourceTimestamp('2026-01-05'), '2026-01-05T00:00:00');
  assert.equal(sourceTimestamp('2026-02-30 10:00:00'), null);
  assert.equal(sourceTimestamp('31/12/2025'), null);
});

test('escaped HTML notes become readable text', () => {
  assert.equal(readableNote('&lt;p&gt;paid &amp; closed&lt;&sol;p&gt;'), 'paid & closed');
  assert.equal(readableNote(''), null);
});

test('a payment row is normalised with direction from its type and side', () => {
  const sale = normalizePayment(pay()).row;
  assert.deepEqual([sale.doc_type, sale.direction, sale.document_reference, sale.amount, sale.party_name], ['invoice', 'in', '0100', '115.0000', 'Customer A']);
  assert.equal(normalizePayment(pay({ type: 'returned', amount: -20 })).row.direction, 'out');
  const purchase = normalizePayment(pay({ sale_ref: null, purchase_ref: '55', customer: null, supplier: 'Supplier B', type: 'sent' })).row;
  assert.deepEqual([purchase.doc_type, purchase.direction, purchase.party_name], ['bill', 'out', 'Supplier B']);
  assert.equal(normalizePayment(pay({ sale_ref: null, purchase_ref: '55', type: 'returned', amount: -5 })).row.direction, 'in');
});

test('bad payment rows are refused with the field at fault, never repaired', () => {
  assert.equal(normalizePayment(pay({ id: 'x1' })).error, 'INVALID_ID');
  assert.equal(normalizePayment(pay({ type: 'refund' })).error, 'INVALID_TYPE');
  assert.equal(normalizePayment(pay({ date: '05-01-2026' })).error, 'INVALID_DATE');
  assert.equal(normalizePayment(pay({ amount: null })).error, 'INVALID_AMOUNT');
  assert.equal(normalizePayment(pay({ purchase_ref: '9' })).error, 'TWO_DOCUMENT_REFERENCES');
  assert.equal(normalizePayment(pay({ sale_ref: null })).error, 'NO_DOCUMENT_REFERENCE');
  assert.deepEqual(normalizePayment(pay({ type: 'returned', amount: 20 })).warnings, ['SIGN_DOES_NOT_MATCH_TYPE']);
});

test('the row hash ignores float noise and changes with a real change', () => {
  const a = normalizePayment(pay({ amount: 453.01 })).row.row_hash;
  assert.equal(normalizePayment(pay({ amount: 453.00999999999999 })).row.row_hash, a);
  assert.notEqual(normalizePayment(pay({ amount: 453.02 })).row.row_hash, a);
  assert.notEqual(normalizePayment(pay({ amount: 453.01, note: 'edited' })).row.row_hash, a);
});

test('a voucher puts the party and the cash account on the right sides', () => {
  const receipt = normalizeVoucher(voucher(), 'receipt').row;
  assert.deepEqual([receipt.party_account_name, receipt.cash_account_name, receipt.cash_account_id, receipt.journal_entry_id], ['Customer A', 'Cash box', '44', '700']);
  const payment = normalizeVoucher(voucher({ from_account_id: 110, from_account: 'Bank', to_account_id: 854, to_account: 'Supplier B' }), 'payment').row;
  assert.deepEqual([payment.party_account_name, payment.cash_account_name], ['Supplier B', 'Bank']);
  assert.equal(normalizeVoucher(voucher(), null).error, 'VOUCHER_KIND_REQUIRED');
});

test('CSV with quotes, commas and CRLF is read', () => {
  const rows = parseCsv('﻿id,date,amount,type,sale_ref,customer\r\n1,2026-01-05 10:00:00,"1,150.50",received,0100,"A ""B"", C"\r\n');
  assert.deepEqual(rows, [{ id: '1', date: '2026-01-05 10:00:00', amount: '1,150.50', type: 'received', sale_ref: '0100', customer: 'A "B", C' }]);
  assert.equal(normalizePayment(rows[0]).row.amount, '1150.5000');
});

test('the export kind is detected; unknown or incomplete files are refused', () => {
  assert.equal(readExport(JSON.stringify({ rows: [pay()] })).kind, 'payments');
  assert.deepEqual([readExport(JSON.stringify({ source: 'x list_catch_receipts_bonds', rows: [voucher()] })).voucherKind,
    readExport(JSON.stringify({ source: 'x list_receipts_bonds', rows: [voucher()] })).voucherKind, readExport(JSON.stringify([voucher()])).voucherKind], ['receipt', 'payment', null]);
  assert.equal(readExport('').error, 'EMPTY_FILE');
  assert.equal(readExport('{"rows":').error, 'INVALID_JSON');
  assert.equal(readExport('{"data":[]}').error, 'NO_ROWS_ARRAY');
  assert.equal(readExport('a,b\n1,2').error, 'UNKNOWN_COLUMNS');
  assert.deepEqual(readExport(JSON.stringify([{ id: 1, type: 'received', sale_ref: '1' }])).missing, ['date', 'amount']);
});

test('validation keeps good rows, rejects bad ones and duplicates, and totals exactly', () => {
  const out = validateExport([pay({ id: '1', amount: 0.1 }), pay({ id: '2', amount: 0.2 }), pay({ id: '1' }), pay({ id: '3', date: 'x' })], 'payments');
  assert.equal(out.valid.length, 2);
  assert.equal(out.amount_sum, '0.3000');
  assert.deepEqual(out.rejected.map(r => [r.row_index, r.error]), [[2, 'DUPLICATE_IN_FILE'], [3, 'INVALID_DATE']]);
});

const doc = (type, id, ref, total, paid, status) => ({ record_type: type, external_id: id, source_reference: ref, total_amount: total, paid_amount: paid, source_status: status || '' });
const stored = rows => validateExport(rows, 'payments').valid;
const storedVouchers = (rows, kind) => validateExport(rows, 'vouchers', kind).valid;
const link = input => {
  const out = linkPaymentHistory(input);
  return { p: Object.fromEntries(out.payments.map(x => [x.external_id, x])), v: Object.fromEntries(out.vouchers.map(x => [x.external_id, x])) };
};

test('links: a row finds its voucher by number and its document by reference', () => {
  const { p, v } = link({ documents: [doc('sales_invoice', '900', '0100', 115, 115)], payments: stored([pay()]), vouchers: storedVouchers([voucher()], 'receipt') });
  assert.deepEqual([p['10'].document_external_id, p['10'].link_method, p['10'].voucher_external_id, p['10'].voucher_link_method], ['900', 'reference', '50', 'voucher-number']);
  assert.deepEqual([v['50'].doc_type, v['50'].document_external_id, v['50'].allocates_document], ['invoice', '900', false]);
});

test('links: one hand-keyed voucher can pay several invoices, but not more than its amount', () => {
  const documents = [doc('sales_invoice', '1', 'A', 100, 100), doc('sales_invoice', '2', 'B', 50, 50), doc('sales_invoice', '3', 'C', 30, 30)];
  const payments = stored([pay({ id: '1', sale_ref: 'A', amount: 100 }), pay({ id: '2', sale_ref: 'B', amount: 50 }), pay({ id: '3', sale_ref: 'C', amount: 30 })]);
  const vouchers = storedVouchers([voucher({ bond_id: 5, amount: 150, operation_type: 'manual', reference: '' })], 'receipt');
  const { p } = link({ documents, payments, vouchers });
  assert.deepEqual([p['1'].voucher_external_id, p['2'].voucher_external_id, p['3'].voucher_external_id], ['5', '5', null]);
});

test('links: a sale and its return share a reference; the refund goes to the return', () => {
  const documents = [doc('sales_invoice', '81', '0077', 500, 500), doc('sales_invoice', '102', '0077', -200, -200, 'مرتجع')];
  const { p } = link({ documents, vouchers: [], payments: stored([pay({ id: '1', sale_ref: '0077', amount: 500 }), pay({ id: '2', sale_ref: '0077', amount: -200, type: 'returned' })]) });
  assert.deepEqual([p['1'].document_external_id, p['2'].document_external_id, p['2'].link_method], ['81', '102', 'reference+return']);
});

test('links: a voucher of the wrong day or direction is not used; an unknown reference stays unlinked', () => {
  const documents = [doc('sales_invoice', '900', '0100', 115, 115)];
  const late = link({ documents, payments: stored([pay()]), vouchers: storedVouchers([voucher({ date: '2026-01-09 10:30:00', operation_type: 'manual' })], 'receipt') });
  assert.equal(late.p['10'].voucher_external_id, null);
  const wrongSide = link({ documents, payments: stored([pay()]), vouchers: storedVouchers([voucher({ operation_type: 'manual' })], 'payment') });
  assert.equal(wrongSide.p['10'].voucher_external_id, null);
  const unknown = link({ documents, payments: stored([pay({ sale_ref: '9999' })]), vouchers: [] });
  assert.deepEqual([unknown.p['10'].document_external_id, unknown.p['10'].link_method], [null, null]);
});

test('links: a voucher is the allocation only when its document has no payment rows at all', () => {
  const documents = [doc('purchase_invoice', '258', '252', 73.6, 73.6), doc('purchase_invoice', '300', '290', 100, 100)];
  const vouchers = storedVouchers([
    voucher({ bond_id: 399, bond_number: '251', reference: '258', amount: 73.6, operation_type: 'purchases' }),
    voucher({ bond_id: 400, bond_number: '260', reference: '300', amount: 100, operation_type: 'purchases', date: '2026-03-01 10:00:00' }),
  ], 'payment');
  const payments = stored([pay({ id: '7', sale_ref: null, purchase_ref: '290', type: 'sent', amount: 100, bond_number: '999', date: '2026-06-01 10:00:00' })]);
  const { p, v } = link({ documents, payments, vouchers });
  assert.equal(v['399'].allocates_document, true);            // no payment row for document 258
  assert.equal(v['400'].allocates_document, false);           // document 300 has a row, so the voucher is not counted again
  assert.deepEqual([p['7'].voucher_external_id, p['7'].voucher_link_method], ['400', 'document']);
});

test('links are the same whatever order the rows arrive in', () => {
  const documents = [doc('sales_invoice', '1', 'A', 100, 100), doc('sales_invoice', '2', 'B', 100, 100)];
  const payments = stored([pay({ id: '1', sale_ref: 'A', amount: 100 }), pay({ id: '2', sale_ref: 'B', amount: 100 })]);
  const vouchers = storedVouchers([voucher({ bond_id: 5, amount: 100, operation_type: 'manual' }), voucher({ bond_id: 6, amount: 100, operation_type: 'manual' })], 'receipt');
  const a = linkPaymentHistory({ documents, payments, vouchers });
  const b = linkPaymentHistory({ documents: [...documents].reverse(), payments: [...payments].reverse(), vouchers: [...vouchers].reverse() });
  const key = out => JSON.stringify(out.payments.map(x => [x.external_id, x.voucher_external_id]).sort());
  assert.equal(key(a), key(b));
});

test('reconciliation compares to the halala and lists every difference', () => {
  const documents = [{ ...doc('sales_invoice', '1', 'A', 100, 100), record_date: '2026-01-01' }, doc('sales_invoice', '2', 'B', 50, 50), doc('purchase_invoice', '9', 'P', 10, 10)];
  const out = reconcileDocuments(documents, [
    { doc_type: 'invoice', document_external_id: '1', amount: '60.0049' }, { doc_type: 'invoice', document_external_id: '1', amount: '39.9950' },
    { doc_type: 'invoice', document_external_id: '2', amount: '49.0000' }, { doc_type: 'bill', document_external_id: null, amount: '10.0000' },
  ]);
  assert.deepEqual([out.invoice.agree, out.invoice.differ, out.invoice.exceptions[0].external_id, out.invoice.exceptions[0].difference], [1, 1, '2', 1]);
  assert.deepEqual([out.bill.agree, out.bill.differ, out.bill.exceptions[0].history], [0, 1, 0]);
});
