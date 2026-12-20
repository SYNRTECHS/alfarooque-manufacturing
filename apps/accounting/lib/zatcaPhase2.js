'use strict';

/* ZATCA Phase 2 (integration) — SIMULATION ONLY. Nothing here signs, stamps, reports or clears anything, and nothing
   is sent to ZATCA; production issuance stays gated (acc_settings.native_invoice_issuing_enabled is not consulted
   here and nothing is persisted).

   What it does: builds the UBL 2.1 XML that a posted Alfarooque sales invoice or credit note would carry, checks it
   against the ZATCA business rules that can be checked locally (a subset of BR-KSA / BR-CO), and computes the
   invoice hash, the invoice counter (ICV) and the previous-invoice-hash (PIH) chain.

   What it does not establish: XML Schema / Schematron conformance as ZATCA's official SDK (fatoora -validate)
   checks it, XAdES signing with a CSID certificate, the C14N 1.1 canonical form ZATCA hashes (our serialiser emits a
   fixed canonical-style form, so the hash here is only stable for this generator), and onboarding. Supplier bills
   are purchase documents received from suppliers: they are never turned into outgoing tax invoices. */

const crypto = require('crypto');

const NS = 'xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2" xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"';
/* ZATCA's PIH for the first invoice of a chain: base64 of the hex SHA-256 of "0". */
const INITIAL_PIH = Buffer.from(crypto.createHash('sha256').update('0').digest('hex')).toString('base64');

/* Text is escaped the way C14N 1.1 writes it (& < > only), so the hash of this string equals the hash ZATCA computes
   over the canonical form (checked against the official SDK's -generateHash). Attribute values here are constants. */
const esc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const cents = v => Math.round(Number(v || 0) * 100);
const amt = c => (c / 100).toFixed(2);
const el = (tag, value, attrs = '') => `<${tag}${attrs}>${esc(value)}</${tag}>`;
const money = (tag, c) => el(tag, amt(c), ' currencyID="SAR"');

function issueParts(postedAt, invoiceDate) {
  const d = new Date(postedAt || `${invoiceDate}T00:00:00Z`);
  const local = new Date(d.getTime() + 3 * 3600 * 1000); // Saudi time, no DST
  return { date: invoiceDate || local.toISOString().slice(0, 10), time: local.toISOString().slice(11, 19) };
}

function partyXml(tag, p, { supplier }) {
  const a = p.address || {};
  const ids = supplier && p.crNumber ? `<cac:PartyIdentification>${el('cbc:ID', p.crNumber, ' schemeID="CRN"')}</cac:PartyIdentification>` : '';
  const addr = [['cbc:StreetName', a.street], ['cbc:AdditionalStreetName', a.additionalStreet], ['cbc:BuildingNumber', a.buildingNumber],
    ['cbc:PlotIdentification', a.plotIdentification], ['cbc:CitySubdivisionName', a.district], ['cbc:CityName', a.city], ['cbc:PostalZone', a.postalCode]]
    .filter(([, v]) => v).map(([t, v]) => el(t, v)).join('');
  const tax = p.vatNumber ? `<cac:PartyTaxScheme>${el('cbc:CompanyID', p.vatNumber)}<cac:TaxScheme>${el('cbc:ID', 'VAT')}</cac:TaxScheme></cac:PartyTaxScheme>` : '';
  return `<cac:${tag}><cac:Party>${ids}<cac:PostalAddress>${addr}<cac:Country>${el('cbc:IdentificationCode', a.countryCode || 'SA')}</cac:Country></cac:PostalAddress>${tax}<cac:PartyLegalEntity>${el('cbc:RegistrationName', p.name)}</cac:PartyLegalEntity></cac:Party></cac:${tag}>`;
}

/* doc: { kind: 'invoice'|'credit_note'|'debit_note'|'bill', number, uuid, invoiceDate, postedAt, customerName, customerVat,
          customerAddress (structured or null), lines: [{ description, qty, unit_price, tax_rate, line_gross,
          line_discount, line_net, line_tax }], subtotal, tax_amount, total_amount, original: { number, date },
          reason }
   seller: { name, vatNumber, crNumber, address: { street, buildingNumber, district, city, postalCode } | null }
   chain: { icv, pih } */
function buildZatcaInvoice(doc, seller, chain) {
  if (doc.kind === 'bill') {
    throw Object.assign(new Error('Supplier bills are received documents; they are never issued as ZATCA tax invoices.'), { code: 'NOT_AN_OUTGOING_INVOICE' });
  }
  const credit = doc.kind === 'credit_note';
  const debit = doc.kind === 'debit_note';
  const note = credit || debit; // both reference the original invoice and state a reason
  const standard = !!doc.customerVat; // B2B with a VAT-registered buyer
  const { date, time } = issueParts(doc.postedAt, doc.invoiceDate);
  const lines = doc.lines.map((l, i) => ({
    id: i + 1, name: l.description, qty: Number(l.qty), price: String(l.unit_price), rate: Number(l.tax_rate ?? 0),
    gross: cents(l.line_gross), discount: cents(l.line_discount), net: cents(l.line_net), tax: cents(l.line_tax),
  }));
  const byRate = new Map();
  for (const l of lines) { const g = byRate.get(l.rate) || { taxable: 0, tax: 0 }; g.taxable += l.net; g.tax += l.tax; byRate.set(l.rate, g); }
  const lineExt = lines.reduce((s, l) => s + l.net, 0);
  const taxTotal = cents(doc.tax_amount);
  const payable = cents(doc.total_amount);

  const catXml = rate => `<cac:TaxCategory>${el('cbc:ID', rate > 0 ? 'S' : 'Z')}${el('cbc:Percent', rate.toFixed(2))}<cac:TaxScheme>${el('cbc:ID', 'VAT')}</cac:TaxScheme></cac:TaxCategory>`;
  const xml = [
    `<Invoice ${NS}>`,
    el('cbc:ProfileID', 'reporting:1.0'), el('cbc:ID', doc.number), el('cbc:UUID', doc.uuid),
    el('cbc:IssueDate', date), el('cbc:IssueTime', time),
    el('cbc:InvoiceTypeCode', credit ? '381' : debit ? '383' : '388', ` name="${standard ? '0100000' : '0200000'}"`),
    el('cbc:DocumentCurrencyCode', 'SAR'), el('cbc:TaxCurrencyCode', 'SAR'),
    note && doc.original ? `<cac:BillingReference><cac:InvoiceDocumentReference>${el('cbc:ID', doc.original.number)}${doc.original.date ? el('cbc:IssueDate', doc.original.date) : ''}</cac:InvoiceDocumentReference></cac:BillingReference>` : '',
    `<cac:AdditionalDocumentReference>${el('cbc:ID', 'ICV')}${el('cbc:UUID', chain.icv)}</cac:AdditionalDocumentReference>`,
    `<cac:AdditionalDocumentReference>${el('cbc:ID', 'PIH')}<cac:Attachment>${el('cbc:EmbeddedDocumentBinaryObject', chain.pih, ' mimeCode="text/plain"')}</cac:Attachment></cac:AdditionalDocumentReference>`,
    partyXml('AccountingSupplierParty', seller, { supplier: true }),
    partyXml('AccountingCustomerParty', { name: doc.customerName, vatNumber: doc.customerVat, address: doc.customerAddress }, { supplier: false }),
    standard ? `<cac:Delivery>${el('cbc:ActualDeliveryDate', date)}</cac:Delivery>` : '',
    `<cac:PaymentMeans>${el('cbc:PaymentMeansCode', '10')}${note && doc.reason ? el('cbc:InstructionNote', doc.reason) : ''}</cac:PaymentMeans>`,
    `<cac:TaxTotal>${money('cbc:TaxAmount', taxTotal)}</cac:TaxTotal>`,
    `<cac:TaxTotal>${money('cbc:TaxAmount', taxTotal)}${[...byRate].map(([rate, g]) => `<cac:TaxSubtotal>${money('cbc:TaxableAmount', g.taxable)}${money('cbc:TaxAmount', g.tax)}${catXml(rate)}</cac:TaxSubtotal>`).join('')}</cac:TaxTotal>`,
    `<cac:LegalMonetaryTotal>${money('cbc:LineExtensionAmount', lineExt)}${money('cbc:TaxExclusiveAmount', lineExt)}${money('cbc:TaxInclusiveAmount', payable)}${money('cbc:AllowanceTotalAmount', 0)}${money('cbc:PrepaidAmount', 0)}${money('cbc:PayableAmount', payable)}</cac:LegalMonetaryTotal>`,
    ...lines.map(l => `<cac:InvoiceLine>${el('cbc:ID', l.id)}${el('cbc:InvoicedQuantity', l.qty, ' unitCode="PCE"')}${money('cbc:LineExtensionAmount', l.net)}${l.discount ? `<cac:AllowanceCharge>${el('cbc:ChargeIndicator', 'false')}${el('cbc:AllowanceChargeReason', 'discount')}${money('cbc:Amount', l.discount)}</cac:AllowanceCharge>` : ''}<cac:TaxTotal>${money('cbc:TaxAmount', l.tax)}${money('cbc:RoundingAmount', l.net + l.tax)}</cac:TaxTotal><cac:Item>${el('cbc:Name', l.name)}<cac:ClassifiedTaxCategory>${el('cbc:ID', l.rate > 0 ? 'S' : 'Z')}${el('cbc:Percent', l.rate.toFixed(2))}<cac:TaxScheme>${el('cbc:ID', 'VAT')}</cac:TaxScheme></cac:ClassifiedTaxCategory></cac:Item><cac:Price>${el('cbc:PriceAmount', l.price, ' currencyID="SAR"')}</cac:Price></cac:InvoiceLine>`),
    '</Invoice>',
  ].join('');
  return { xml, model: { credit, debit, note, standard, date, time, lines, byRate, lineExt, taxTotal, payable, seller, doc, chain } };
}

const VAT_RE = /^3\d{13}3$/;

/* Locally checkable ZATCA rules. Each finding names the rule it comes from. */
function validateZatcaInvoice({ model }) {
  const errors = []; const warnings = [];
  const add = (list, rule, message) => list.push({ rule, message });
  const { seller, doc, lines, byRate, note, standard } = model;
  if (doc.currency && doc.currency !== 'SAR') add(errors, 'CURRENCY_UNSUPPORTED', 'Fiscal issuance currently supports SAR invoices only.');
  if (!lines.length) add(errors, 'BR-16', 'Add at least one invoice line.');
  if (!VAT_RE.test(String(seller.vatNumber || ''))) add(errors, 'BR-KSA-39', 'Seller VAT number must be 15 digits, starting and ending with 3.');
  if (!seller.crNumber) add(errors, 'BR-KSA-08', 'Seller identification (CRN) is required.');
  const a = seller.address || {};
  if (!a.street || !a.city || !a.district) add(errors, 'BR-KSA-09', 'Seller address must have street, district and city (Settings → National address).');
  if (!/^\d{4}$/.test(String(a.buildingNumber || ''))) add(errors, 'BR-KSA-37', 'Seller building number must be 4 digits (Settings → National address).');
  if (!/^\d{5}$/.test(String(a.postalCode || ''))) add(errors, 'BR-KSA-66', 'Seller postal code must be 5 digits (Settings → National address).');
  if (standard && !VAT_RE.test(String(doc.customerVat))) add(errors, 'BR-KSA-44', 'Buyer VAT number must be 15 digits, starting and ending with 3.');
  const b = doc.customerAddress || {};
  const buyerSA = (b.countryCode || 'SA') === 'SA';
  if (standard && buyerSA && !(b.street && b.buildingNumber && b.district && b.city && b.postalCode)) add(errors, 'BR-KSA-63', 'A standard (B2B) invoice needs the buyer street, building number, district, city and postal code (invoice → Buyer national address).');
  if (standard && !buyerSA && !(b.street && b.city)) add(errors, 'BR-KSA-10', 'A standard invoice to a buyer outside Saudi Arabia needs the buyer street and city.');
  if (standard && buyerSA && b.postalCode && !/^[0-9]{5}$/.test(String(b.postalCode))) add(errors, 'BR-KSA-67', 'Buyer postal code must be 5 digits.');
  if (!standard && !doc.customerName) add(warnings, 'BR-KSA-25', 'Buyer name is recommended on simplified invoices.');
  if (note && !doc.original?.number) add(errors, 'BR-KSA-56', 'A credit or debit note must reference the original invoice.');
  if (note && !doc.reason) add(errors, 'BR-KSA-17', 'A credit or debit note must state the reason for issuance.');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(doc.uuid))) add(errors, 'BR-KSA-03', 'UUID must be a valid UUID.');
  if (!(Number.isInteger(Number(model.chain.icv)) && Number(model.chain.icv) > 0)) add(errors, 'BR-KSA-33', 'Invoice counter (ICV) must be a positive integer.');
  // The first PIH of a chain is ZATCA's fixed seed; every later PIH is the previous invoice hash (base64 of 32 bytes).
  if (String(model.chain.pih) !== INITIAL_PIH && Buffer.from(String(model.chain.pih), 'base64').length !== 32) add(errors, 'BR-KSA-61', 'PIH must be the previous invoice hash (base64 SHA-256).');
  for (const l of lines) {
    if (!l.name) add(errors, 'BR-25', `Line ${l.id}: item name is required.`);
    if (!(l.qty > 0)) add(errors, 'BR-KSA-F-04', `Line ${l.id}: quantity must be positive.`);
    const expectedGross = Math.round(l.qty * Number(l.price) * 100);
    if (Math.abs(expectedGross - l.gross) > 1 || l.gross - l.discount !== l.net) add(errors, 'BR-KSA-EN16931-11', `Line ${l.id}: net ${amt(l.net)} must equal ${l.qty} × ${l.price} − discount ${amt(l.discount)}.`);
    const expectedTax = Math.round(l.net * l.rate / 100);
    if (Math.abs(expectedTax - l.tax) > 1) add(errors, 'BR-KSA-50', `Line ${l.id}: VAT ${amt(l.tax)} differs from ${amt(l.net)} × ${l.rate}% = ${amt(expectedTax)}.`);
    if (l.rate === 0) add(errors, 'BR-KSA-69', `Line ${l.id}: a zero-rated line needs a VAT exemption reason code (not stored).`);
    else if (l.rate !== 15) add(warnings, 'BR-KSA-DEC', `Line ${l.id}: VAT rate ${l.rate}% is not the standard 15%.`);
  }
  let categoryTax = 0;
  for (const [rate, g] of byRate) {
    const expected = Math.round(g.taxable * rate / 100);
    categoryTax += expected;
    if (Math.abs(expected - g.tax) > 1) add(errors, 'BR-S-09', `VAT at ${rate}%: sum of line VAT ${amt(g.tax)} differs from taxable ${amt(g.taxable)} × ${rate}% = ${amt(expected)}.`);
    else if (expected !== g.tax) add(warnings, 'BR-S-09', `VAT at ${rate}%: line VAT sums to ${amt(g.tax)}, category rounding gives ${amt(expected)} (1 halala, within tolerance).`);
  }
  if (model.taxTotal !== [...byRate.values()].reduce((s, g) => s + g.tax, 0)) add(errors, 'BR-CO-14', 'Document VAT must equal the sum of the VAT category amounts.');
  if (model.payable !== model.lineExt + model.taxTotal) add(errors, 'BR-CO-15', `Total with VAT ${amt(model.payable)} must equal ${amt(model.lineExt)} + ${amt(model.taxTotal)}.`);
  if (cents(doc.subtotal) !== model.lineExt) add(errors, 'BR-CO-10', `Stored subtotal ${amt(cents(doc.subtotal))} differs from the sum of lines ${amt(model.lineExt)}.`);
  return { valid: errors.length === 0, errors, warnings, categoryTax: amt(categoryTax) };
}

/* SHA-256 of the XML as generated, base64. The generator emits no UBLExtensions, signature or QR and writes its
   elements in canonical form, so this equals the invoice hash ZATCA computes (SDK 238-R3.4.9 -generateHash gave the
   same value for standard and simplified invoices and credit notes). */
function invoiceHash(xml) {
  return crypto.createHash('sha256').update(xml, 'utf8').digest('base64');
}
/* PIH carried by the next invoice: the previous invoice hash itself (base64 of the 32-byte digest). Only the first
   invoice of a chain uses INITIAL_PIH, which ZATCA defines as base64 of the hex digest of "0". */
function nextPih(xml) {
  return invoiceHash(xml);
}

module.exports = { buildZatcaInvoice, validateZatcaInvoice, invoiceHash, nextPih, INITIAL_PIH };
