'use strict';

/* lib/zatcaIssuance.js: the guard that runs before a native sales document is posted, and the step that hands a
   posted document to the ZATCA queue. A refusal must leave the journal untouched; a lost gateway answer must never
   lead to a second posting. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadZatcaDocument } = require('./zatcaDocuments');
const { checkOrigin, postingBlocker, afterPosting, validateInvoiceBeforePosting } = require('./zatcaIssuance');

test('the posting check validates draft amounts, B2B address and currency without signing or posting', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const rows = {
    acc_invoices: { id, source: 'native', status: 'Draft', invoice_date: '2026-12-21', currency: 'SAR',
      subtotal: '100.00', tax_amount: '15.00', total_amount: '115.00' },
    acc_settings: { company_name: 'Synthetic seller', vat_number: '312345678900003', cr_number: '1234567890',
      seller_street: 'Industrial Street', seller_city: 'Jeddah', seller_district: 'Industrial City',
      seller_building_number: '4974', seller_postal_code: '22766' },
    acc_invoice_lines: [{ description: 'Synthetic line', qty: 1, unit_price: '100.00', tax_rate: 15,
      line_gross: '100.00', line_discount: '0.00', line_net: '100.00', line_tax: '15.00' }],
  };
  const sb = { from(table) {
    assert.ok(Object.hasOwn(rows, table));
    const select = { select: () => select, eq: () => select, limit: () => select,
      maybeSingle: async () => ({ data: rows[table] }), order: async () => ({ data: rows[table] }) };
    return select;
  } };
  await assert.rejects(loadZatcaDocument(sb, { invoiceId: id }), { code: 'NOT_POSTED' });
  assert.deepEqual(await validateInvoiceBeforePosting(sb, id), []);

  rows.acc_invoices.customer_vat_number = '312345678910003';
  assert.ok((await validateInvoiceBeforePosting(sb, id)).some(e => e.rule === 'BR-KSA-63'));
  Object.assign(rows.acc_invoices, { customer_street: 'Main Street', customer_city: 'Jeddah',
    customer_district: 'Industrial City', customer_building_number: '1111', customer_postal_code: '22766' });
  assert.deepEqual(await validateInvoiceBeforePosting(sb, id), []);

  rows.acc_invoices.currency = 'USD';
  assert.ok((await validateInvoiceBeforePosting(sb, id)).some(e => e.rule === 'CURRENCY_UNSUPPORTED'));
  rows.acc_invoice_lines[0].line_net = '20.00';
  assert.ok((await validateInvoiceBeforePosting(sb, id)).some(e => e.rule === 'BR-CO-10'));
});

const START = '2026-12-21T00:00:00Z';
const NOW = Date.parse('2026-12-22T09:00:00Z');
const native = (over = {}) => ({ id: 'i1', source: 'native', created_at: '2026-12-21T08:00:00Z', invoice_date: '2026-12-21', invoice_number: 'INV-1', ...over });

test('checkOrigin: only native documents created and dated after activation pass', () => {
  assert.equal(checkOrigin(native(), START, NOW), null);
  assert.equal(checkOrigin(native(), null, NOW), 'ACTIVATION_REQUIRED', 'no activation time');
  assert.equal(checkOrigin(native(), '2026-12-21', NOW), 'ACTIVATION_REQUIRED', 'malformed activation time');
  assert.equal(checkOrigin(native(), '2026-12-23T00:00:00Z', NOW), 'ACTIVATION_REQUIRED', 'activation in the future');
  assert.equal(checkOrigin(null, START, NOW), 'NOT_NATIVE');
  assert.equal(checkOrigin(native({ source: 'smartlife' }), START, NOW), 'NOT_NATIVE', 'an imported SmartLife invoice is never issued again');
  assert.equal(checkOrigin(native({ created_at: '2026-12-20T23:00:00Z' }), START, NOW), 'PRE_CUTOVER', 'created before activation');
  assert.equal(checkOrigin(native({ created_at: '2026-12-23T00:00:00Z' }), START, NOW), 'PRE_CUTOVER', 'created in the future');
  assert.equal(checkOrigin(native({ invoice_date: '2026-12-20' }), START, NOW), 'PRE_CUTOVER', 'back-dated before the activation day');
  assert.equal(checkOrigin(native({ invoice_date: null }), START, NOW), 'PRE_CUTOVER');
  // the activation day is counted in Riyadh time (UTC+3): 21:30 UTC on the 20th is already the 21st there
  assert.equal(checkOrigin(native({ created_at: '2026-12-20T22:00:00Z', invoice_date: '2026-12-21' }), '2026-12-20T21:30:00Z', NOW), null);
  assert.equal(checkOrigin(native({ created_at: '2026-12-20T22:00:00Z', invoice_date: '2026-12-20' }), '2026-12-20T21:30:00Z', NOW), 'PRE_CUTOVER');
});

function fakeDb({ inv = native(), error = null, collisions = false } = {}) {
  const chain = (result) => {
    const q = new Proxy({}, { get: (_, p) => p === 'then' ? (res, rej) => Promise.resolve(result).then(res, rej) : () => q });
    return q;
  };
  return {
    from: table => (table === 'acc_invoices'
      ? { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: inv, error }) }) }) }
      : { select: () => chain({ data: collisions ? [{ external_id: 'x' }] : [], error: null }) }),
  };
}
const READY = () => ({
  active_environment: 'production', production: { issuing: true },
  devices: { production: { can_send: true, csr: { matches_current_fields: true }, certificate: { valid_to: '2027-12-01T00:00:00Z' } } },
});
function fakeService({ state = READY(), original = { environment: 'production', submission: { status: 'accepted' } } } = {}) {
  return { status: async () => state, documentStatus: async () => original };
}

test('postingBlocker refuses every unsafe case before the accounting RPC runs', async t => {
  const previous = process.env.ZATCA_NATIVE_ACTIVATED_AT;
  t.after(() => { if (previous === undefined) delete process.env.ZATCA_NATIVE_ACTIVATED_AT; else process.env.ZATCA_NATIVE_ACTIVATED_AT = previous; });

  delete process.env.ZATCA_NATIVE_ACTIVATED_AT;
  assert.equal(await postingBlocker(fakeDb(), fakeService(), 'i1', 'post'), 'ACTIVATION_REQUIRED', 'no activation configured: nothing native is posted');

  process.env.ZATCA_NATIVE_ACTIVATED_AT = '2026-01-01T00:00:00Z';
  const recent = native({ created_at: new Date(Date.now() - 60000).toISOString(), invoice_date: new Date().toISOString().slice(0, 10) });
  assert.equal(await postingBlocker(fakeDb({ inv: recent }), fakeService(), 'i1', 'post'), null);
  assert.equal(await postingBlocker(fakeDb({ inv: recent, error: { message: 'down' } }), fakeService(), 'i1', 'post'), 'ORIGIN_UNAVAILABLE');

  for (const [why, mutate] of [
    ['simulation environment active', s => { s.active_environment = 'simulation'; }],
    ['issuing switched off', s => { s.production.issuing = false; }],
    ['device cannot send', s => { s.devices.production.can_send = false; }],
    ['CSR no longer matches the company details', s => { s.devices.production.csr.matches_current_fields = false; }],
    ['no certificate', s => { s.devices.production.certificate = null; }],
    ['certificate expired', s => { s.devices.production.certificate.valid_to = '2026-01-02T00:00:00Z'; }],
  ]) {
    const state = READY(); mutate(state);
    assert.equal(await postingBlocker(fakeDb({ inv: recent }), fakeService({ state }), 'i1', 'post'), 'PRODUCTION_NOT_READY', why);
  }

  assert.equal(await postingBlocker(fakeDb({ inv: recent, collisions: true }), fakeService(), 'i1', 'post'), 'LEGACY_REVIEW',
    'a number already used by a SmartLife invoice is held for review');

  // a reversal or a note needs the original invoice accepted in production first
  assert.equal(await postingBlocker(fakeDb({ inv: recent }), fakeService(), 'i1', 'reverse'), null);
  for (const original of [
    { environment: 'production', submission: { status: 'rejected' } },
    { environment: 'production', submission: null },
    { environment: 'simulation', submission: { status: 'accepted' } },
  ]) {
    assert.equal(await postingBlocker(fakeDb({ inv: recent }), fakeService({ original }), 'i1', 'adjustment_note'), 'ORIGINAL_NOT_ACCEPTED');
  }
  assert.equal(await postingBlocker(fakeDb({ inv: recent }), fakeService({ original: { environment: 'production', submission: { status: 'accepted_with_warnings' } } }), 'i1', 'reverse'), null);
});

test('afterPosting queues the posted document once and never throws', async () => {
  const ref = { invoiceId: 'i1', doc: 'invoice' };
  const sub = (over = {}) => ({ id: 's1', environment: 'production', invoice_id: 'i1', note_id: null, mode: 'clearance', status: 'queued', ...over });
  let sent = 0;
  const service = (prepared, sendResult = { submission: sub({ status: 'accepted' }) }) => ({
    prepareSubmission: async () => (prepared instanceof Error ? Promise.reject(prepared) : { submission: prepared }),
    submit: async () => { sent += 1; return sendResult; },
  });

  assert.deepEqual(await afterPosting(service(sub()), ref, 'u1'), { id: 's1', status: 'accepted', mode: 'clearance' });
  assert.equal(sent, 1);
  sent = 0;
  assert.deepEqual(await afterPosting(service(sub({ status: 'accepted', mode: 'reporting' })), ref, 'u1'), { id: 's1', status: 'accepted', mode: 'reporting' });
  assert.equal(sent, 0, 'an already-sent submission is not sent again');

  for (const wrong of [null, sub({ environment: 'simulation' }), sub({ invoice_id: 'other' }), sub({ note_id: 'n9' }), sub({ mode: 'unknown' })]) {
    assert.deepEqual(await afterPosting(service(wrong), ref, 'u1'), { status: 'review', code: 'IDENTITY_MISMATCH' });
  }
  assert.deepEqual(await afterPosting(service(sub({ note_id: 'n1' })), { invoiceId: 'i1', noteId: 'n1' }, 'u1'), { id: 's1', status: 'accepted', mode: 'clearance' });

  const coded = Object.assign(new Error('x'), { code: 'GATEWAY_TIMEOUT' });
  assert.deepEqual(await afterPosting(service(coded), ref, 'u1'), { status: 'review', code: 'GATEWAY_TIMEOUT' });
  const leaky = Object.assign(new Error('x'), { code: 'secret: abc' });
  assert.deepEqual(await afterPosting(service(leaky), ref, 'u1'), { status: 'review', code: 'CHECK_SUBMISSION' }, 'an unexpected code is never passed to the browser');
  const failing = { prepareSubmission: async () => ({ submission: sub() }), submit: async () => { throw new Error('network'); } };
  assert.deepEqual(await afterPosting(failing, ref, 'u1'), { status: 'review', code: 'CHECK_SUBMISSION' }, 'a lost answer is reported for review, not retried by posting again');
});
