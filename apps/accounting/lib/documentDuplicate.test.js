'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { duplicatePayload } = require('./nativeDocuments');

test('a duplicated invoice is a fresh draft dated today with the same terms and lines', () => {
  const doc = { id: 'x', invoice_number: 'INV-2026-00007', status: 'Paid', invoice_date: '2026-11-01', due_date: '2026-12-01',
    customer_name: 'Customer A', customer_vat_number: null, notes: 'Site 4', currency: 'SAR', paid_amount: 100, journal_entry_id: 'j' };
  const lines = [{ description: 'Cabinet', qty: '3', unit_price: '199.99', discount_pct: '2.5', tax_rate: '15', inv_product_id: 'p1', line_total: '672.72' }];
  const p = duplicatePayload('invoice', doc, lines, '2026-12-10');
  assert.equal(p.invoice_date, '2026-12-10');
  assert.equal(p.due_date, '2027-01-09');           // 30-day terms kept
  assert.equal(p.customer_name, 'Customer A');
  assert.equal(p.notes, 'Site 4');
  for (const key of ['invoice_number', 'status', 'paid_amount', 'journal_entry_id', 'id', 'customer_vat_number']) assert.ok(!(key in p), key);
  assert.deepEqual(p.lines, [{ description: 'Cabinet', qty: '3', unit_price: '199.99', discount_pct: '2.5', tax_rate: '15', tax_code_id: undefined, inv_product_id: 'p1', inv_material_id: undefined }]);
});

test('a duplicated bill keeps the supplier and destination; no due date when the original had none', () => {
  const doc = { bill_date: '2026-11-01', due_date: null, vendor_name: 'Supplier B', destination_type: 'warehouse', destination_warehouse_id: 'w1' };
  const p = duplicatePayload('bill', doc, [{ description: 'Board', qty: '2', unit_price: '50', tax_rate: '15' }], '2026-12-10');
  assert.equal(p.bill_date, '2026-12-10');
  assert.equal(p.due_date, undefined);
  assert.equal(p.destination_warehouse_id, 'w1');
  assert.equal(p.lines[0].unit_price, '50');
});
