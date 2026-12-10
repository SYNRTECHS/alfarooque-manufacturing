'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { buildZatcaInvoice, validateZatcaInvoice, invoiceHash, nextPih, INITIAL_PIH } = require('./zatcaPhase2');

const seller = { name: 'ALFAROOQUE WOOD WORKS FACTORY', vatNumber: '312048700900003', crNumber: '4031098279',
  address: { street: 'King Abdulaziz Road', buildingNumber: '1234', district: 'Bahara', city: 'Jeddah', postalCode: '21451' } };
// 3 × 199.99 less 2.5% = 584.97; VAT 15% = 87.75; total 672.72 (the reconciliation invoice).
const line = { description: 'Cabinet', qty: '3', unit_price: '199.99', tax_rate: '15', line_gross: '599.97', line_discount: '15.00', line_net: '584.97', line_tax: '87.75' };
const doc = (over = {}) => ({ kind: 'invoice', number: 'INV-2026-00007', uuid: '14d63001-4761-4534-908f-9707e03fbbf4', invoiceDate: '2026-12-10',
  postedAt: '2026-12-10T09:15:00Z', customerName: 'Reconciliation Customer', customerVat: null, customerAddress: null,
  lines: [line], subtotal: '584.97', tax_amount: '87.75', total_amount: '672.72', ...over });

test('the first PIH is ZATCA\'s fixed initial value', () => {
  assert.equal(INITIAL_PIH, 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==');
});

test('a consistent simplified invoice passes with a complete seller address', () => {
  const built = buildZatcaInvoice(doc(), seller, { icv: 1, pih: INITIAL_PIH });
  const v = validateZatcaInvoice(built);
  assert.deepEqual(v.errors, []);
  assert.match(built.xml, /<cbc:InvoiceTypeCode name="0200000">388<\/cbc:InvoiceTypeCode>/);
  assert.match(built.xml, /<cbc:PayableAmount currencyID="SAR">672\.72<\/cbc:PayableAmount>/);
  assert.match(built.xml, /<cbc:RoundingAmount currencyID="SAR">672\.72<\/cbc:RoundingAmount>/);
  assert.match(built.xml, /<cbc:Amount currencyID="SAR">15\.00<\/cbc:Amount>/);
  assert.equal(invoiceHash(built.xml), crypto.createHash('sha256').update(built.xml).digest('base64'));
});

test('the stored free-text seller address is reported, not invented', () => {
  const v = validateZatcaInvoice(buildZatcaInvoice(doc(), { ...seller, address: null }, { icv: 1, pih: INITIAL_PIH }));
  assert.deepEqual(v.errors.map(e => e.rule).sort(), ['BR-KSA-09', 'BR-KSA-37', 'BR-KSA-66']);
});

test('inconsistent line arithmetic and totals are caught', () => {
  const v = validateZatcaInvoice(buildZatcaInvoice(doc({ lines: [{ ...line, line_tax: '88.00' }], total_amount: '673.00' }), seller, { icv: 1, pih: INITIAL_PIH }));
  const rules = v.errors.map(e => e.rule);
  assert.ok(rules.includes('BR-KSA-50'));
  assert.ok(rules.includes('BR-CO-14'));
});

test('a standard invoice needs a valid buyer VAT number and address; a credit note needs its reference and reason', () => {
  const std = validateZatcaInvoice(buildZatcaInvoice(doc({ customerVat: '300000000000004' }), seller, { icv: 2, pih: INITIAL_PIH }));
  assert.ok(std.errors.some(e => e.rule === 'BR-KSA-44'));
  assert.ok(std.errors.some(e => e.rule === 'BR-KSA-63'));
  const cn = buildZatcaInvoice(doc({ kind: 'credit_note', number: 'CN-2026-00002' }), seller, { icv: 3, pih: INITIAL_PIH });
  assert.match(cn.xml, />381<\/cbc:InvoiceTypeCode>/);
  assert.deepEqual(validateZatcaInvoice(cn).errors.map(e => e.rule).sort(), ['BR-KSA-17', 'BR-KSA-56']);
});

test('supplier bills are never built as outgoing tax invoices', () => {
  assert.throws(() => buildZatcaInvoice(doc({ kind: 'bill' }), seller, { icv: 1, pih: INITIAL_PIH }), /never issued as ZATCA tax invoices/);
});

test('the PIH chain links each document to the previous one', () => {
  const a = buildZatcaInvoice(doc(), seller, { icv: 1, pih: INITIAL_PIH });
  const b = buildZatcaInvoice(doc({ number: 'INV-2026-00008', uuid: '24d63001-4761-4534-908f-9707e03fbbf4' }), seller, { icv: 2, pih: nextPih(a.xml) });
  assert.ok(b.xml.includes(nextPih(a.xml)));
  // ZATCA's PIH is the previous invoice hash (base64 of the 32-byte SHA-256), not base64 of its hex form (SDK KSA-13).
  assert.equal(nextPih(a.xml), invoiceHash(a.xml));
  assert.equal(Buffer.from(nextPih(a.xml), 'base64').length, 32);
  assert.ok(!validateZatcaInvoice(b).errors.some(e => e.rule === 'BR-KSA-61'));
});

test('a standard invoice with a full buyer national address passes BR-KSA-63 and carries each field', () => {
  const customerAddress = { street: 'King Fahd Road', buildingNumber: '1234', district: 'Al Olaya', city: 'Riyadh', postalCode: '12211', countryCode: 'SA' };
  const built = buildZatcaInvoice(doc({ customerVat: '311111111111113', customerAddress }), seller, { icv: 2, pih: INITIAL_PIH });
  const rules = validateZatcaInvoice(built).errors.map(e => e.rule);
  assert.ok(!rules.includes('BR-KSA-63') && !rules.includes('BR-KSA-67'), rules.join());
  assert.match(built.xml, /<cac:AccountingCustomerParty>.*<cbc:BuildingNumber>1234<\/cbc:BuildingNumber>.*<cbc:CitySubdivisionName>Al Olaya<\/cbc:CitySubdivisionName>.*<cbc:PostalZone>12211<\/cbc:PostalZone>/);
  const bad = validateZatcaInvoice(buildZatcaInvoice(doc({ customerVat: '311111111111113', customerAddress: { ...customerAddress, postalCode: '1221' } }), seller, { icv: 2, pih: INITIAL_PIH }));
  assert.ok(bad.errors.some(e => e.rule === 'BR-KSA-67'));
});

test('text is escaped as C14N writes it: a double quote stays literal so the hash matches ZATCA', () => {
  const built = buildZatcaInvoice(doc({ customerName: 'Buyer "Quoted" & Co' }), seller, { icv: 1, pih: INITIAL_PIH });
  assert.ok(built.xml.includes('Buyer "Quoted" &amp; Co'));
});
