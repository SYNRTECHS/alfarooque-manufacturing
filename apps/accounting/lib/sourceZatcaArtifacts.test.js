'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTlv, checkPayloadAgainstInvoice, decideHistoricalQr, ZATCA_LINK_DATE } = require('./sourceZatcaArtifacts');
const { buildSalesInvoiceZatcaData } = require('./zatca');
const fx = require('./sourceZatcaArtifacts.fixture.json');

/* Sales invoice 0517 of 25 November 2026, SAR 299.30 with SAR 39.04 VAT: the document in the owner's report of
   2026-12-14. SmartLife's QR read "compatible with Phase 2"; the copy from this application did not. */

test('the QR SmartLife printed on invoice 0517 is kept byte for byte', () => {
  const decision = decideHistoricalQr({ artifact: { display_qr_payload: fx.display_qr_payload, qr_payload: fx.xml_qr_payload, exception: null }, invoiceDate: '2026-11-25 08:00:00' });
  assert.equal(decision.use, 'original');
  assert.equal(decision.origin, 'invoice-document');
  assert.equal(decision.payload, fx.display_qr_payload);
  assert.ok(Buffer.from(decision.payload, 'base64').equals(Buffer.from(fx.display_qr_payload, 'base64')));
  assert.equal(decision.phase, 2);
});

test('its fields are the original ones: time written with Z, total as 299.3', () => {
  const f = parseTlv(fx.display_qr_payload);
  assert.equal(f.vatNumber, '312048700900003');
  assert.equal(f.timestamp, '2026-11-25T08:00:00Z');
  assert.equal(f.total, '299.3');
  assert.equal(f.vatTotal, '39.04');
  assert.equal(f.tagCount, 9);
  assert.deepEqual(checkPayloadAgainstInvoice(f, { vatNumber: fx.vat_number, total: fx.total, vatTotal: fx.vat, date: fx.date }), []);
});

test('a code rebuilt from the figures is a different document: five fields, +03:00, 299.30', () => {
  const rebuilt = buildSalesInvoiceZatcaData({ date: '2026-11-25 08:00:00', grand_total: '299.30', total_tax: '39.04' }, { sellerName: parseTlv(fx.display_qr_payload).sellerName, vatNumber: fx.vat_number });
  const f = parseTlv(rebuilt.payload);
  assert.equal(f.phase, 1);
  assert.equal(f.timestamp, '2026-11-25T08:00:00+03:00');
  assert.equal(f.total, '299.30');
  assert.notEqual(rebuilt.payload, fx.display_qr_payload);
});

test('the signed XML of invoice 0517 carries a real stamp and its own hash', () => {
  const f = parseTlv(fx.xml_qr_payload);
  assert.equal(f.phase, 2);
  assert.equal(f.invoiceHash, fx.xml_digest);
  assert.equal(Buffer.from(f.invoiceHash, 'base64').length, 32);
  assert.equal(f.timestamp, '2026-11-25T08:00:00');
  assert.deepEqual(checkPayloadAgainstInvoice(f, { vatNumber: fx.vat_number, total: fx.total, vatTotal: fx.vat, date: fx.date }), []);
});

test('without the printed code the QR of the signed XML is used, never a rebuilt one', () => {
  const decision = decideHistoricalQr({ artifact: { display_qr_payload: null, qr_payload: fx.xml_qr_payload, exception: null }, invoiceDate: '2026-11-25' });
  assert.deepEqual([decision.use, decision.origin, decision.payload], ['original', 'signed-xml', fx.xml_qr_payload]);
});

test('a document issued through ZATCA with no original on file gets no QR', () => {
  for (const artifact of [null, undefined, { qr_payload: null, display_qr_payload: null }]) {
    const decision = decideHistoricalQr({ artifact, invoiceDate: '2026-11-25 08:00:00' });
    assert.equal(decision.use, 'none');
    assert.match(decision.reason, /not on file/);
  }
  assert.equal(decideHistoricalQr({ artifact: null, invoiceDate: ZATCA_LINK_DATE }).use, 'none');
  assert.equal(decideHistoricalQr({ artifact: null, invoiceDate: null }).use, 'none');
});

test('an original that failed its checks is never printed', () => {
  const decision = decideHistoricalQr({ artifact: { display_qr_payload: fx.display_qr_payload, exception: 'Total in the QR differs.' }, invoiceDate: '2026-11-25' });
  assert.equal(decision.use, 'none');
  assert.match(decision.reason, /did not pass/);
});

test('even pre-link documents never get a rebuilt QR', () => {
  assert.equal(decideHistoricalQr({ artifact: null, invoiceDate: '2025-05-12 23:59:00' }).use, 'none');
  assert.equal(decideHistoricalQr({ artifact: null, invoiceDate: '2025-01-02' }).use, 'none');
});

test('a payload filed under the wrong invoice is caught', () => {
  const f = parseTlv(fx.display_qr_payload);
  assert.equal(checkPayloadAgainstInvoice(f, { vatNumber: '300000000000003' }).length, 1);
  assert.equal(checkPayloadAgainstInvoice(f, { total: 300.3, vatTotal: fx.vat, date: fx.date }).length, 1);
  assert.equal(checkPayloadAgainstInvoice(f, { total: fx.total, vatTotal: fx.vat, date: '2026-11-26' }).length, 1);
  assert.deepEqual(checkPayloadAgainstInvoice(null, {}), ['The captured QR is not a ZATCA TLV payload.']);
});

test('text that is not a ZATCA payload is rejected', () => {
  for (const bad of ['', 'not base64 !!', 'aGVsbG8=', null]) assert.equal(parseTlv(bad), null);
});

test('SmartLife is always legacy and uncertain status always requires review', () => {
  const { legacyStatus } = require('./sourceZatcaArtifacts');
  for (const status of [null, 'NOT_CLEARE', 'REPORTED_S', 'CLEARED', 'REPORTED']) {
    const artifact = { zatca_mode: 'production', zatca_status: status, zatca_uuid: 'original' };
    const result = legacyStatus(artifact);
    assert.equal(result.legacy, true);
    assert.equal(result.submission_allowed, false);
    assert.equal(result.manual_review, !['CLEARED', 'REPORTED'].includes(status));
    assert.equal(legacyStatus({ ...artifact, exception: 'mismatch' }).manual_review, true);
  }
  assert.equal(legacyStatus(null).manual_review, true);
});
