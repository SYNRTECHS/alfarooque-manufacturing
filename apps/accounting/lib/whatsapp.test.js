'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { normalizePhone, maskPhone, verifySignature, nextStatus, invoiceTemplateParams, templatePayload, publicView } = require('./whatsapp');

test('phone numbers normalise to digits with country code; junk is refused', () => {
  assert.equal(normalizePhone('+966 50 123 4567'), '966501234567');
  assert.equal(normalizePhone('00966501234567'), '966501234567');
  assert.equal(normalizePhone('0501234567'), '966501234567');
  assert.equal(normalizePhone('+٩٦٦٥٠١٢٣٤٥٦٧'), '966501234567');
  assert.equal(normalizePhone('12345'), null);
  assert.equal(normalizePhone('abc'), null);
  assert.equal(maskPhone('966501234567'), '+966••••4567');
});

test('webhook signature: exact HMAC accepted; tampered body, wrong secret or missing header refused', () => {
  const body = '{"entry":[]}'; const secret = 'test-app-secret';
  const sig = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.equal(verifySignature(body, sig, secret), true);
  assert.equal(verifySignature(body + ' ', sig, secret), false);
  assert.equal(verifySignature(body, sig, 'other'), false);
  assert.equal(verifySignature(body, null, secret), false);
  assert.equal(verifySignature(body, sig, ''), false);
});

test('status only moves forward; failed does not undo a delivery', () => {
  assert.equal(nextStatus('accepted', 'sent'), 'sent');
  assert.equal(nextStatus('delivered', 'sent'), 'delivered');
  assert.equal(nextStatus('sent', 'read'), 'read');
  assert.equal(nextStatus('sent', 'failed'), 'failed');
  assert.equal(nextStatus('delivered', 'failed'), 'delivered');
  assert.equal(nextStatus('failed', 'delivered'), 'failed');
  assert.equal(nextStatus('accepted', 'unknown'), 'accepted');
});

test('template carries customer, number and amount in that order', () => {
  const params = invoiceTemplateParams({ customer_name: 'Test Customer', invoice_number: 'INV-2026-00001', total_amount: '1150', currency: 'SAR' });
  assert.deepEqual(params, ['Test Customer', 'INV-2026-00001', 'SAR 1,150.00']);
  const p = templatePayload('966500000000', 'invoice_notice', 'ar', params);
  assert.equal(p.type, 'template');
  assert.equal(p.template.components[0].parameters.length, 3);
});

test('public view masks identifiers and never includes secret values', () => {
  const view = publicView({ config: { phone_number_id: '123456789012345', template_name: 'invoice_notice', test_recipients: ['966500000000'] },
    secret_fields: ['access_token'], secrets: { access_token: 'EAAsecret' } });
  const text = JSON.stringify(view);
  assert.ok(!text.includes('EAAsecret'));
  assert.ok(!text.includes('123456789012345'));
  assert.equal(view.phone_number_id, '••••2345');
  assert.equal(view.status.configured, true);
  assert.equal(view.status.connection_verified_at, null);
  assert.equal(view.mode, 'test');
});
