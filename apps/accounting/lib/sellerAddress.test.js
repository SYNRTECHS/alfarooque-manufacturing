'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { validateSellerAddress, sellerAddressFromSettings } = require('./sellerAddress');
const { buildZatcaInvoice, validateZatcaInvoice } = require('./zatcaPhase2');

test('national address validation: 4-digit building, 5-digit postal, Arabic digits accepted, blank clears', () => {
  const ok = validateSellerAddress({ seller_building_number: '١٢٣٤', seller_postal_code: '23838', seller_city: ' Test City ', seller_street: '' });
  assert.deepEqual(ok.errors, {});
  assert.deepEqual(ok.patch, { seller_building_number: '1234', seller_postal_code: '23838', seller_city: 'Test City', seller_street: null });
  const bad = validateSellerAddress({ seller_building_number: '123', seller_postal_code: '2383A' });
  assert.deepEqual(Object.keys(bad.errors).sort(), ['seller_building_number', 'seller_postal_code']);
  assert.deepEqual(bad.patch, {});
});

test('nothing stored gives no address; the three address checks then fail, and pass with a complete synthetic address', () => {
  assert.equal(sellerAddressFromSettings({ seller_country_code: 'SA' }), null);
  const synthetic = sellerAddressFromSettings({ seller_street: 'Synthetic Test Street', seller_building_number: '0000', seller_district: 'Test District',
    seller_city: 'Test City', seller_postal_code: '00000' });
  const doc = { kind: 'invoice', number: 'T-1', uuid: '3cf5ee18-ee25-44ea-a444-2c37ba7f28be', invoiceDate: '2026-12-10', customerName: 'Walk-in',
    lines: [{ description: 'x', qty: 1, unit_price: 100, tax_rate: 15, line_gross: 100, line_discount: 0, line_net: 100, line_tax: 15 }],
    subtotal: 100, tax_amount: 15, total_amount: 115 };
  const chain = { icv: 1, pih: Buffer.from('0'.repeat(64)).toString('base64') };
  const codes = seller => validateZatcaInvoice(buildZatcaInvoice(doc, seller, chain)).errors.map(e => e.rule);
  const base = { name: 'Test Seller', vatNumber: '300000000000003', crNumber: '1010000000' };
  for (const c of ['BR-KSA-09', 'BR-KSA-37', 'BR-KSA-66']) assert.ok(codes({ ...base, address: null }).includes(c), c);
  for (const c of ['BR-KSA-09', 'BR-KSA-37', 'BR-KSA-66']) assert.ok(!codes({ ...base, address: synthetic }).includes(c), c);
});

test('buyer address: Arabic digits normalised, Saudi formats enforced only for SA, plot must be 4 digits', () => {
  const { normalizeBuyerAddress } = require('./sellerAddress');
  const ok = { customer_building_number: '١٢٣٤', customer_postal_code: ' 12211 ', customer_country_code: 'sa' };
  assert.deepEqual(normalizeBuyerAddress(ok), {});
  assert.equal(ok.customer_building_number, '1234');
  assert.equal(ok.customer_country_code, 'SA');
  assert.deepEqual(Object.keys(normalizeBuyerAddress({ customer_building_number: '12', customer_postal_code: '1221' })).sort(), ['customer_building_number', 'customer_postal_code']);
  assert.deepEqual(normalizeBuyerAddress({ customer_building_number: 'B-12', customer_postal_code: 'SW1A 1AA', customer_country_code: 'GB' }), {});
  assert.ok(normalizeBuyerAddress({ customer_plot_identification: '12a' }).customer_plot_identification);
  assert.ok(normalizeBuyerAddress({ customer_country_code: 'SAU' }).customer_country_code);
});
