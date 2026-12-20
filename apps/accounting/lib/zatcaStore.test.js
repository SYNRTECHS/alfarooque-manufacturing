'use strict';

/* ZATCA store: onboarding, the invoice chain, the sending state machine, back-off, deadlines and the guards.
   Fake gateway (lib/zatcaTestkit.js fakeZatca), fake clock, in-memory storage. No network, synthetic data only.
   Run: node --test lib/zatcaStore.test.js */

const test = require('node:test');
const assert = require('node:assert/strict');

const { INITIAL_PIH } = require('./zatcaPhase2');
const { verifySignedInvoice, invoiceHash } = require('./zatcaSigner');
const { parseCsr, verifyCsr, generateKeyPair, buildSelfSignedTestCertificate } = require('./zatcaCrypto');
const { createZatcaApi, BASE_URLS } = require('./zatcaApi');
const store = require('./zatcaStore');
const { SETTINGS, PLAIN_SETTINGS, DEVICE, fakeZatca, memoryRepository, invoiceRow, noteRow, tokenOf } = require('./zatcaTestkit');

const T0 = Date.parse('2026-12-10T09:00:00Z');
const ACTOR = '00000000-0000-4000-8000-0000000000aa';

function setup({ settings = SETTINGS, tables = {}, label = '', zatca = fakeZatca() } = {}) {
  const clock = { t: T0 };
  const repo = memoryRepository({ settings, tables });
  const s = store.createZatcaStore({ repo, api: createZatcaApi({ fetch: zatca.fetch }), now: () => new Date(clock.t), environmentLabel: label });
  return { s, repo, zatca, clock };
}
const rejectsWith = (promise, code, status) => assert.rejects(promise, error => {
  assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`);
  if (status) assert.equal(error.status, status);
  return true;
});
async function onboard(ctx, environment = 'sandbox') {
  await ctx.s.saveDeviceFields(environment, DEVICE, ACTOR);
  await ctx.s.generateCsr(environment, {}, ACTOR);
  await ctx.s.requestComplianceCsid(environment, '123456', ACTOR);
  const run = await ctx.s.runComplianceChecks(environment, ACTOR);
  assert.equal(run.results.passed, true);
  return ctx.s.requestProductionCsid(environment, ACTOR);
}
function tablesWith(...docs) {
  return { acc_invoices: docs.map(d => d.invoice), acc_invoice_lines: docs.flatMap(d => d.lines), acc_adjustment_notes: docs.flatMap(d => d.notes || []) };
}
const documentCalls = zatca => zatca.calls.filter(c => c.path.startsWith('/invoices/'));

/* ---------- pure helpers ---------- */

test('back-off doubles from one minute and is capped at six hours', () => {
  assert.deepEqual([1, 2, 3, 4, 5].map(store.backoffMs), [60000, 120000, 240000, 480000, 960000]);
  assert.equal(store.backoffMs(20), 6 * 3600 * 1000);
  assert.equal(store.backoffMs(0), 60000);
});

test('deadline is issue time plus 24 hours; time left goes negative when overdue', () => {
  const deadline = store.reportingDeadline('2026-12-10T06:00:00Z');
  assert.equal(deadline.toISOString(), '2026-12-11T06:00:00.000Z');
  const row = { deadline_at: deadline.toISOString() };
  assert.deepEqual(store.deadlineState(row, '2026-12-10T09:00:00Z'), { deadline_at: '2026-12-11T06:00:00.000Z', time_left_ms: 21 * 3600 * 1000, overdue: false });
  assert.equal(store.deadlineState(row, '2026-12-11T06:00:00.001Z').overdue, true);
  assert.equal(store.deadlineState({ deadline_at: null }, T0), null);
});

test('device fields: formats are checked, nothing is defaulted', () => {
  assert.deepEqual(store.validateDeviceFields({ invoice_type: '1111' }).errors, { invoice_type: 'Document types: choose one of the listed options.' });
  assert.ok(store.validateDeviceFields({ common_name: 'A&B unit' }).errors.common_name);
  assert.ok(store.validateDeviceFields({ egs_serial: 'a|b' }).errors.egs_serial);
  assert.deepEqual(store.validateDeviceFields({ common_name: '  Unit 1 ', egs_model: '' }), { patch: { common_name: 'Unit 1', egs_model: null }, errors: {} });
});

test('CSR requirements list every missing Settings and device field', () => {
  const missing = store.csrRequirements({}, {}).map(m => m.field);
  assert.deepEqual(missing, ['company_name', 'vat_number', 'seller_street', 'seller_building_number', 'seller_district', 'seller_city', 'seller_postal_code', ...Object.keys(store.DEVICE_FIELDS)]);
  assert.deepEqual(store.csrRequirements(SETTINGS, DEVICE), []);
  assert.deepEqual(store.csrRequirements({ ...SETTINGS, vat_number: '123' }, DEVICE).map(m => m.field), ['vat_number']);
});

test('production blockers name each reason', () => {
  assert.deepEqual(store.productionBlockers({ production_enabled: false, database_is_test: true }, 'ISOLATED').map(b => b.code), ['PRODUCTION_SWITCH_OFF', 'TEST_DATABASE', 'NON_PRODUCTION_COPY']);
  assert.deepEqual(store.productionBlockers({ production_enabled: true, database_is_test: false }, ''), []);
});

test('compliance samples follow the document types of the CSR', () => {
  const seller = { name: 'S', vatNumber: '300000000000003', address: { street: 'x' } };
  assert.deepEqual(store.complianceSamples(seller, '1100', 'R1', T0).map(s => s.label),
    ['standard_invoice', 'standard_credit_note', 'standard_debit_note', 'simplified_invoice', 'simplified_credit_note', 'simplified_debit_note']);
  assert.deepEqual(store.complianceSamples(seller, '0100', 'R1', T0).map(s => s.label), ['simplified_invoice', 'simplified_credit_note', 'simplified_debit_note']);
  const [invoice, credit] = store.complianceSamples(seller, '1000', 'R1', T0);
  assert.equal(credit.input.original.number, invoice.input.number);
  assert.equal(invoice.input.customerVat, '399999999800003', 'the buyer VAT of a sample is never the seller VAT');
  assert.equal(store.complianceSamples({ ...seller, vatNumber: '399999999800003' }, '1000', 'R1', T0)[0].input.customerVat, '399999999900003');
});

/* ---------- onboarding ---------- */

test('CSR generation refuses with the list of missing fields and saves nothing', async () => {
  const ctx = setup({ settings: { ...SETTINGS, seller_postal_code: null, company_name: '' } });
  await ctx.s.saveDeviceFields('sandbox', { ...DEVICE, egs_serial: '' }, ACTOR);
  await assert.rejects(ctx.s.generateCsr('sandbox', {}, ACTOR), error => {
    assert.equal(error.code, 'MISSING_FIELDS');
    assert.deepEqual(error.missing.map(m => m.field), ['company_name', 'seller_postal_code', 'egs_serial']);
    return true;
  });
  assert.equal(ctx.repo.state.devices.sandbox.csr_pem, undefined);
  assert.equal(ctx.zatca.calls.length, 0);
});

test('CSR carries the Settings identity and the device fields; the key stays in secrets', async () => {
  const ctx = setup();
  await ctx.s.saveDeviceFields('sandbox', DEVICE, ACTOR);
  const view = await ctx.s.generateCsr('sandbox', {}, ACTOR);
  assert.equal(view.status, 'csr_generated');
  assert.equal(verifyCsr(view.csr.pem), true);
  const csr = parseCsr(view.csr.pem);
  const subject = Object.fromEntries(csr.subject.map(a => [a.name, a.value]));
  const san = Object.fromEntries(csr.subjectAltName.map(a => [a.name, a.value]));
  assert.deepEqual([subject.organizationName, subject.commonName, subject.organizationalUnitName, subject.countryName], [SETTINGS.company_name, DEVICE.common_name, DEVICE.organization_unit_name, 'SA']);
  assert.deepEqual([san.userId, san.surname, san.title, san.registeredAddress, san.businessCategory],
    [SETTINGS.vat_number, '1-AFAccounting|2-v1|3-SYNTHETIC-0001', '1100', '1234 SYNTHETIC TEST STREET, SYNTHETIC DISTRICT, Riyadh', 'Manufacturing']);
  assert.equal(csr.templateName, 'TSTZATCA-Code-Signing');
  assert.equal(view.csr.matches_current_fields, true);
  assert.deepEqual(view.secrets, { private_key: true, compliance_secret: false, api_secret: false });
  assert.ok(!JSON.stringify(view).includes('PRIVATE KEY'));
  assert.ok(ctx.repo.state.devices.sandbox.secrets.private_key.includes('PRIVATE KEY'));
  assert.equal(ctx.zatca.calls.length, 0, 'CSR generation is local');
});

test('the OTP goes to ZATCA in a header and is not stored; a malformed OTP is refused locally', async () => {
  const ctx = setup();
  await ctx.s.saveDeviceFields('sandbox', DEVICE, ACTOR);
  await ctx.s.generateCsr('sandbox', {}, ACTOR);
  await rejectsWith(ctx.s.requestComplianceCsid('sandbox', '12ab', ACTOR), 'INVALID_OTP', 400);
  assert.equal(ctx.zatca.calls.length, 0);
  const view = await ctx.s.requestComplianceCsid('sandbox', ' ١٢٣٤٥٦ ', ACTOR); // Arabic-Indic digits are accepted
  assert.equal(view.status, 'compliance_csid');
  const call = ctx.zatca.calls[0];
  assert.equal(call.url, `${BASE_URLS.sandbox}/compliance`);
  assert.deepEqual([call.headers.otp, call.headers['accept-version']], ['123456', 'V2']);
  assert.equal(parseCsr(Buffer.from(call.body.csr, 'base64').toString('utf8')).templateName, 'TSTZATCA-Code-Signing');
  const stored = JSON.stringify(ctx.repo.state);
  assert.ok(!stored.includes('123456'), 'the OTP must not be stored');
  assert.equal(view.compliance_certificate.subject.includes('SYNTHETIC COMPLIANCE CSID'), true);
  assert.equal(view.compliance_request_id, '7788990011223');
  assert.ok(!JSON.stringify(view).includes(ctx.zatca.state.complianceSecret), 'the secret is never returned');
});

test('a wrong OTP or a certificate for another key saves no CSID', async () => {
  const ctx = setup();
  await ctx.s.saveDeviceFields('sandbox', DEVICE, ACTOR);
  await ctx.s.generateCsr('sandbox', {}, ACTOR);
  await rejectsWith(ctx.s.requestComplianceCsid('sandbox', '000000', ACTOR), 'ZATCA_REFUSED', 502);
  assert.equal(ctx.repo.state.devices.sandbox.status, 'csr_generated');
  assert.match(ctx.repo.state.devices.sandbox.last_error, /400.*Invalid-OTP/);
  const other = generateKeyPair();
  ctx.zatca.script('/compliance', { status: 200, body: { requestID: 1, binarySecurityToken: tokenOf(buildSelfSignedTestCertificate({ privateKeyPem: other.privateKeyPem })), secret: 'x-secret' } });
  await rejectsWith(ctx.s.requestComplianceCsid('sandbox', '123456', ACTOR), 'CSID_KEY_MISMATCH', 502);
  assert.equal(ctx.repo.state.devices.sandbox.compliance_certificate, null);
});

test('full onboarding: compliance CSID, six compliance documents, production CSID', async () => {
  const ctx = setup();
  const view = await onboard(ctx);
  assert.deepEqual([view.status, view.can_send], ['onboarded', true]);
  assert.equal(view.certificate.subject.includes('SYNTHETIC PRODUCTION CSID'), true);
  assert.equal(view.certificate.valid_to, '2031-01-01T00:00:00.000Z');
  assert.equal(view.certificate.expired, false);
  const paths = ctx.zatca.calls.map(c => c.path);
  assert.deepEqual(paths, ['/compliance', ...Array(6).fill('/compliance/invoices'), '/production/csids']);
  assert.deepEqual(ctx.zatca.calls[7].body, { compliance_request_id: '7788990011223' });
  // The six samples are signed with the compliance certificate and sit on the chain in order.
  const samples = ctx.repo.state.submissions;
  assert.deepEqual(samples.map(s => [s.mode, s.icv, s.status]), [1, 2, 3, 4, 5, 6].map(i => ['compliance', i, 'accepted']));
  assert.equal(samples[0].previous_hash, INITIAL_PIH);
  for (let i = 1; i < samples.length; i++) assert.equal(samples[i].previous_hash, samples[i - 1].invoice_hash);
  assert.deepEqual(view.compliance_results.documents.map(d => d.status), Array(6).fill('accepted'));
  // What was sent is exactly the stored signed XML with its hash and UUID.
  const sent = ctx.zatca.calls[1].body;
  assert.equal(Buffer.from(sent.invoice, 'base64').toString('utf8'), samples[0].signed_xml);
  assert.deepEqual([sent.invoiceHash, sent.uuid], [samples[0].invoice_hash, samples[0].document_uuid]);
  const secrets = ctx.repo.state.devices.sandbox.secrets;
  assert.deepEqual(Object.keys(secrets).sort(), ['api_secret', 'compliance_secret', 'private_key']);
  const status = JSON.stringify(await ctx.s.status());
  for (const secret of [secrets.api_secret, secrets.compliance_secret, 'PRIVATE KEY']) assert.ok(!status.includes(secret), 'status must not expose a secret');
});

test('a failed compliance document leaves the device short of "passed" and the production CSID is refused', async () => {
  const ctx = setup();
  await ctx.s.saveDeviceFields('sandbox', DEVICE, ACTOR);
  await ctx.s.generateCsr('sandbox', {}, ACTOR);
  await ctx.s.requestComplianceCsid('sandbox', '123456', ACTOR);
  ctx.zatca.script('/compliance/invoices', { status: 200, body: ctx.zatca.pass({ clearanceStatus: 'CLEARED' }) },
    { status: 400, body: { validationResults: { status: 'ERROR', errorMessages: [{ code: 'BR-KSA-17', category: 'KSA', message: 'reason missing' }], warningMessages: [] }, clearanceStatus: 'NOT_CLEARED' } });
  const run = await ctx.s.runComplianceChecks('sandbox', ACTOR);
  assert.equal(run.results.passed, false);
  assert.deepEqual(run.results.documents.slice(0, 2).map(d => [d.status, d.errors.map(e => e.code).join()]), [['accepted', ''], ['rejected', 'BR-KSA-17']]);
  assert.equal(run.device.status, 'compliance_csid');
  await rejectsWith(ctx.s.requestProductionCsid('sandbox', ACTOR), 'COMPLIANCE_NOT_PASSED', 409);
});

test('a device that holds a CSID is not reset by a new CSR without confirmation', async () => {
  const ctx = setup();
  await onboard(ctx);
  await rejectsWith(ctx.s.generateCsr('sandbox', {}, ACTOR), 'CSID_EXISTS', 409);
  assert.equal(ctx.repo.state.devices.sandbox.status, 'onboarded');
  const view = await ctx.s.generateCsr('sandbox', { confirmReset: true }, ACTOR);
  assert.deepEqual([view.status, view.certificate, view.can_send], ['csr_generated', null, false]);
  assert.deepEqual(Object.keys(ctx.repo.state.devices.sandbox.secrets), ['private_key']);
});

/* ---------- preparing documents: chain and eligibility ---------- */

test('prepare signs with the environment certificate; ICV increases and each PIH is the previous hash', async () => {
  const a = invoiceRow(1); const b = invoiceRow(2, { standard: true }); const c = invoiceRow(3, { reversed: true });
  a.notes = [noteRow(1, a.invoice, 'credit'), noteRow(2, a.invoice, 'debit')];
  const ctx = setup({ tables: tablesWith(a, b, c) });
  await onboard(ctx);
  const refs = [{ invoiceId: a.invoice.id }, { invoiceId: a.invoice.id, noteId: a.notes[0].id }, { invoiceId: a.invoice.id, noteId: a.notes[1].id },
    { invoiceId: b.invoice.id }, { invoiceId: c.invoice.id, doc: 'credit_note' }];
  const prepared = [];
  for (const ref of refs) prepared.push((await ctx.s.prepareSubmission(ref, ACTOR)).submission);
  assert.deepEqual(prepared.map(p => [p.document_type, p.mode, p.icv, p.status]), [
    ['invoice', 'reporting', 7, 'queued'], ['credit_note', 'reporting', 8, 'queued'], ['debit_note', 'reporting', 9, 'queued'],
    ['invoice', 'clearance', 10, 'queued'], ['credit_note', 'reporting', 11, 'queued']]);
  const rows = ctx.repo.state.submissions;
  for (let i = 1; i < rows.length; i++) assert.equal(rows[i].previous_hash, rows[i - 1].invoice_hash, `PIH of ICV ${rows[i].icv}`);
  const certificate = Buffer.from(ctx.repo.state.devices.sandbox.certificate, 'base64').toString('utf8');
  for (const row of rows.slice(6)) {
    assert.equal(verifySignedInvoice({ xml: row.signed_xml, certificatePem: certificate }).valid, true);
    assert.equal(invoiceHash(row.signed_xml), row.invoice_hash);
    assert.match(row.signed_xml, new RegExp(`<cbc:ID>ICV</cbc:ID><cbc:UUID>${row.icv}</cbc:UUID>`));
    assert.ok(row.signed_xml.includes(row.previous_hash));
  }
  assert.equal(prepared[0].signed_xml, undefined, 'the XML is not part of the public view');
  assert.equal(prepared[0].deadline.deadline_at, '2026-12-11T06:00:00.000Z'); // posted 06:00Z = 09:00 KSA, + 24 h
  assert.equal(prepared[3].deadline_at, null);
  assert.equal(ctx.repo.state.heads.sandbox.last_icv, 11);
  assert.equal(documentCalls(ctx.zatca).length, 0, 'preparing sends nothing');
});

test('two concurrent prepares of one document give one submission; different documents never share an ICV or PIH', async () => {
  const docs = [1, 2, 3, 4, 5].map(n => invoiceRow(n));
  const ctx = setup({ tables: tablesWith(...docs) });
  await onboard(ctx);
  const same = await Promise.all([ctx.s.prepareSubmission({ invoiceId: docs[0].invoice.id }, ACTOR), ctx.s.prepareSubmission({ invoiceId: docs[0].invoice.id }, ACTOR)]);
  assert.equal(same[0].submission.id, same[1].submission.id);
  assert.deepEqual(same.map(r => r.created).sort(), [false, true]);
  await Promise.all(docs.slice(1).map(d => ctx.s.prepareSubmission({ invoiceId: d.invoice.id }, ACTOR)));
  const rows = ctx.repo.state.submissions.filter(s => s.mode !== 'compliance');
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map(r => r.icv), [7, 8, 9, 10, 11]);
  assert.equal(new Set(rows.map(r => r.previous_hash)).size, 5);
  const all = ctx.repo.state.submissions;
  for (let i = 1; i < all.length; i++) assert.equal(all[i].previous_hash, all[i - 1].invoice_hash);
  const again = await ctx.s.prepareSubmission({ invoiceId: docs[2].invoice.id }, ACTOR);
  assert.equal(again.created, false);
  assert.equal(ctx.repo.state.heads.sandbox.last_icv, 11);
});

test('only posted native documents are eligible; SmartLife imports never', async () => {
  const imported = invoiceRow(1, { source: 'smartlife' }); const draft = invoiceRow(2); draft.invoice.posted_at = null;
  const plain = invoiceRow(3); const other = invoiceRow(4); other.notes = [noteRow(9, other.invoice, 'credit')];
  const ctx = setup({ tables: tablesWith(imported, draft, plain, other) });
  await onboard(ctx);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: imported.invoice.id }, ACTOR), 'NOT_NATIVE', 409);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: draft.invoice.id }, ACTOR), 'NOT_POSTED', 409);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: plain.invoice.id, doc: 'credit_note' }, ACTOR), 'NOT_FOUND', 404);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: plain.invoice.id, noteId: other.notes[0].id }, ACTOR), 'NOT_FOUND', 404);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: '00000000-0000-4000-8000-00000000ffff' }, ACTOR), 'NOT_FOUND', 404);
  assert.equal(ctx.repo.state.submissions.filter(s => s.mode !== 'compliance').length, 0);
  assert.equal(ctx.repo.state.heads.sandbox.last_icv, 6, 'a refused document takes no counter');
});

test('a document that fails the local rules is not signed and takes no counter', async () => {
  const bad = invoiceRow(1, { standard: true }); bad.invoice.customer_postal_code = null; // BR-KSA-63
  const ctx = setup({ tables: tablesWith(bad) });
  await onboard(ctx);
  await assert.rejects(ctx.s.prepareSubmission({ invoiceId: bad.invoice.id }, ACTOR), error => {
    assert.equal(error.code, 'LOCAL_VALIDATION'); assert.deepEqual(error.rules.map(r => r.rule), ['BR-KSA-63']); return true;
  });
  assert.equal(ctx.repo.state.heads.sandbox.last_icv, 6);
});

test('without a certificate nothing is prepared; an expired certificate is refused', async () => {
  const doc = invoiceRow(1);
  const ctx = setup({ tables: tablesWith(doc) });
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: doc.invoice.id }, ACTOR), 'NOT_ONBOARDED', 409);
  const expiring = setup({ tables: tablesWith(doc), zatca: fakeZatca({ notAfter: '2026-12-10T09:30:00Z' }) });
  await onboard(expiring);
  expiring.clock.t = Date.parse('2026-12-10T10:00:00Z');
  await rejectsWith(expiring.s.prepareSubmission({ invoiceId: doc.invoice.id }, ACTOR), 'CERTIFICATE_EXPIRED', 409);
});

/* ---------- sending: state machine ---------- */

async function prepared(options = {}) {
  const doc = invoiceRow(1, { standard: !!options.standard, plain: !!options.plain });
  const ctx = setup({ tables: tablesWith(doc), ...options });
  await onboard(ctx);
  const { submission } = await ctx.s.prepareSubmission({ invoiceId: doc.invoice.id }, ACTOR);
  return { ...ctx, id: submission.id, row: () => ctx.repo.state.submissions.find(s => s.id === submission.id) };
}

test('200 is accepted; the request carries the signed XML, hash, UUID and the production CSID credentials', async () => {
  const ctx = await prepared();
  const result = await ctx.s.submit(ctx.id);
  assert.deepEqual([result.sent, result.submission.status, result.submission.attempt_count, result.submission.http_status], [true, 'accepted', 1, 200]);
  const [call] = documentCalls(ctx.zatca);
  assert.equal(call.url, `${BASE_URLS.sandbox}/invoices/reporting/single`);
  assert.deepEqual([call.headers['accept-version'], call.headers['accept-language'], call.headers['clearance-status']], ['V2', 'en', '0']);
  assert.equal(call.headers.authorization, `Basic ${Buffer.from(`${ctx.zatca.state.productionToken}:${ctx.zatca.state.productionSecret}`).toString('base64')}`);
  assert.deepEqual(Object.keys(call.body), ['invoiceHash', 'uuid', 'invoice']);
  assert.equal(Buffer.from(call.body.invoice, 'base64').toString('utf8'), ctx.row().signed_xml);
  assert.equal(ctx.row().zatca_response.reportingStatus, 'REPORTED');
  assert.equal(ctx.row().completed_at, new Date(T0).toISOString());
  const again = await ctx.s.submit(ctx.id, { manual: true });
  assert.deepEqual([again.sent, again.reason], [false, 'already accepted']);
  assert.equal(documentCalls(ctx.zatca).length, 1, 'an accepted document is not sent twice');
});

test('202 is accepted with warnings', async () => {
  const ctx = await prepared();
  ctx.zatca.script('/invoices/reporting/single', { status: 202, body: { validationResults: { status: 'WARNING', warningMessages: [{ code: 'BR-KSA-98', category: 'KSA', message: 'late' }], errorMessages: [] }, reportingStatus: 'REPORTED' } });
  const result = await ctx.s.submit(ctx.id);
  assert.deepEqual([result.submission.status, result.submission.http_status], ['accepted_with_warnings', 202]);
  assert.equal(ctx.row().zatca_response.validationResults.warningMessages[0].code, 'BR-KSA-98');
});

test('400 is a rejection: stored with its validation results and never sent again', async () => {
  const ctx = await prepared();
  ctx.zatca.script('/invoices/reporting/single', { status: 400, body: { validationResults: { status: 'ERROR', errorMessages: [{ code: 'BR-KSA-37', category: 'KSA', message: 'building number' }], warningMessages: [] }, reportingStatus: 'NOT_REPORTED' } });
  const result = await ctx.s.submit(ctx.id);
  assert.deepEqual([result.submission.status, result.submission.next_attempt_at], ['rejected', null]);
  assert.match(ctx.row().last_error, /BR-KSA-37/);
  assert.equal(ctx.row().zatca_response.validationResults.errorMessages[0].code, 'BR-KSA-37');
  ctx.clock.t += 48 * 3600 * 1000;
  assert.deepEqual((await ctx.s.processDue()).results, []);
  await rejectsWith(ctx.s.submit(ctx.id, { manual: true }), 'REJECTED_FINAL', 409);
  assert.equal(documentCalls(ctx.zatca).length, 1);
});

test('500 then success: failed with back-off, retried only when due, with the same signed XML', async () => {
  const ctx = await prepared();
  ctx.zatca.script('/invoices/reporting/single', { status: 500, body: 'Internal Server Error' });
  const first = await ctx.s.submit(ctx.id);
  assert.deepEqual([first.submission.status, first.submission.attempt_count, first.submission.next_attempt_at], ['failed', 1, new Date(T0 + 60000).toISOString()]);
  assert.match(ctx.row().last_error, /server error \(500\)/);
  ctx.clock.t = T0 + 59000;
  assert.deepEqual((await ctx.s.processDue()).results, [], 'not due yet');
  assert.deepEqual([(await ctx.s.submit(ctx.id)).reason], ['not due']);
  ctx.clock.t = T0 + 60000;
  const due = await ctx.s.processDue();
  assert.deepEqual(due.results.map(r => [r.sent, r.status]), [[true, 'accepted']]);
  const calls = documentCalls(ctx.zatca);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, calls[0].body, 'the retry sends the same XML, UUID and hash');
  assert.equal(ctx.row().attempt_count, 2);
});

test('a timeout and a network fault are retried automatically; 401 is held for a person', async () => {
  const ctx = await prepared();
  const abort = new Error('This operation was aborted'); abort.name = 'AbortError';
  ctx.zatca.script('/invoices/reporting/single', abort, new TypeError('fetch failed'), { status: 401, body: { message: 'Unauthorized' } });
  let r = await ctx.s.submit(ctx.id);
  assert.deepEqual([r.submission.status, r.submission.http_status, r.submission.last_error], ['failed', null, 'No answer from ZATCA before the time limit.']);
  r = await ctx.s.submit(ctx.id, { manual: true }); // a person may retry before the wait is over
  assert.deepEqual([r.submission.status, r.submission.last_error, r.submission.attempt_count], ['failed', 'ZATCA could not be reached.', 2]);
  assert.equal(r.submission.next_attempt_at, new Date(T0 + 120000).toISOString());
  assert.equal(r.submission.failure_kind, 'transport');
  r = await ctx.s.submit(ctx.id, { manual: true });
  assert.deepEqual([r.submission.status, r.submission.http_status, r.submission.failure_kind], ['failed', 401, 'held']);
  assert.equal(r.submission.next_attempt_at, null, 'refused credentials are not a transport failure: no automatic attempt is scheduled');
  ctx.clock.t += 24 * 3600 * 1000;
  assert.deepEqual((await ctx.s.processDue()).results, [], 'the scheduler leaves a held document alone');
  assert.equal(documentCalls(ctx.zatca).length, 3);
  r = await ctx.s.submit(ctx.id, { manual: true }); // a person retries after looking: the same document, accepted
  assert.deepEqual([r.sent, r.submission.status, r.submission.attempt_count, r.submission.failure_kind], [true, 'accepted', 4, null]);
});

test('automatic attempts are capped; afterwards only a person can retry', async () => {
  const ctx = await prepared();
  ctx.zatca.script('/invoices/reporting/single', ...Array(store.MAX_ATTEMPTS).fill({ status: 503, body: { message: 'unavailable' } }));
  for (let i = 0; i < store.MAX_ATTEMPTS; i++) {
    const r = await ctx.s.processDue();
    assert.equal(r.results.length, 1, `attempt ${i + 1}`);
    ctx.clock.t += 6 * 3600 * 1000;
  }
  assert.deepEqual([ctx.row().status, ctx.row().attempt_count, ctx.row().next_attempt_at], ['failed', store.MAX_ATTEMPTS, null]);
  ctx.clock.t += 7 * 24 * 3600 * 1000;
  assert.deepEqual((await ctx.s.processDue()).results, []);
  assert.equal((await ctx.s.submit(ctx.id)).reason, 'attempts exhausted');
  assert.equal(documentCalls(ctx.zatca).length, store.MAX_ATTEMPTS);
  const manual = await ctx.s.submit(ctx.id, { manual: true });
  assert.deepEqual([manual.sent, manual.submission.status], [true, 'accepted']);
});

test('two concurrent sends of one submission reach ZATCA once', async () => {
  const ctx = await prepared();
  const results = await Promise.all([ctx.s.submit(ctx.id, { manual: true }), ctx.s.submit(ctx.id, { manual: true })]);
  assert.deepEqual(results.map(r => r.sent).sort(), [false, true]);
  assert.equal(documentCalls(ctx.zatca).length, 1);
  assert.equal(ctx.row().attempt_count, 1);
});

test('an attempt that never finished can be taken over only after the stale window', async () => {
  const ctx = await prepared();
  await ctx.repo.claimSubmission(ctx.id, new Date(T0).toISOString(), store.STALE_ATTEMPT_SECONDS); // a send that died mid-flight
  ctx.clock.t = T0 + (store.STALE_ATTEMPT_SECONDS - 1) * 1000;
  assert.deepEqual([(await ctx.s.submit(ctx.id, { manual: true })).reason], ['in progress']);
  ctx.clock.t = T0 + (store.STALE_ATTEMPT_SECONDS + 1) * 1000;
  const r = await ctx.s.submit(ctx.id, { manual: true });
  assert.deepEqual([r.sent, r.submission.status, r.submission.attempt_count], [true, 'accepted', 2]);
});

test('a standard document is cleared and the stamped XML is stored', async () => {
  const ctx = await prepared({ standard: true });
  const result = await ctx.s.submit(ctx.id);
  const [call] = documentCalls(ctx.zatca);
  assert.equal(call.url, `${BASE_URLS.sandbox}/invoices/clearance/single`);
  assert.equal(call.headers['clearance-status'], '1');
  assert.deepEqual([result.submission.status, result.submission.mode, result.submission.deadline], ['accepted', 'clearance', null]);
  assert.equal(ctx.row().cleared_xml, ctx.row().signed_xml); // the fake echoes the document as "cleared"
  assert.equal(ctx.row().zatca_response.clearedInvoice, undefined, 'the stamped XML is kept in its own column');
  assert.equal(result.submission.cleared_xml, undefined);
  assert.equal((await ctx.s.xmlOf(ctx.id, 'cleared')).filename, 'INV-SYN-00001-cleared.xml');
  assert.equal((await ctx.s.xmlOf(ctx.id)).xml, ctx.row().signed_xml);
});

/* ---------- guards ---------- */

test('the scheduled job recovers a posted invoice without preparing or sending it twice', async t => {
  const key = 'ZATCA_NATIVE_ACTIVATED_AT';
  const previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  delete process.env[key];
  const doc = invoiceRow(12, { plain: true });
  const ctx = setup({ tables: tablesWith(doc), settings: PLAIN_SETTINGS });
  await onboard(ctx);
  ctx.repo.state.devices.production = structuredClone(ctx.repo.state.devices.sandbox);
  ctx.repo.state.devices.production.secrets.api_secret = ctx.zatca.state.productionSecret;
  let reads = 0;
  ctx.repo.listUnprepared = async (_start, _end, limit) => {
    reads++;
    assert.equal(limit, 5);
    // Return the same candidate to model overlapping requests with a stale recovery read.
    return [{ invoiceId: doc.invoice.id, doc: 'invoice' }];
  };
  Object.assign(ctx.repo.state.config, { active_environment: 'production', production_enabled: true });
  assert.deepEqual((await ctx.s.processDue()).recovery, []);
  assert.equal(reads, 0);

  process.env[key] = '2026-12-10T00:00:00Z';
  const results = await Promise.all([ctx.s.processDue(), ctx.s.processDue()]);
  assert.deepEqual(results.flatMap(result => result.recovery.map(ref => ref.status)).sort(), ['already_prepared', 'prepared']);
  assert.equal(documentCalls(ctx.zatca).length, 1);
  const production = ctx.repo.state.submissions.filter(row => row.environment === 'production');
  assert.equal(production.length, 1);
  assert.equal(production[0].status, 'accepted');
  assert.equal(production[0].attempt_count, 1);
});

test('without a CSID nothing is sent: the submission stays queued with the reason', async () => {
  const ctx = await prepared();
  const device = ctx.repo.state.devices.sandbox;
  delete device.secrets.api_secret; // certificate present, no usable CSID
  const sentBefore = ctx.zatca.calls.length;
  const result = await ctx.s.submit(ctx.id, { manual: true });
  assert.deepEqual([result.sent, result.reason, result.submission.status, result.submission.last_error, result.submission.attempt_count], [false, 'not onboarded', 'queued', 'not onboarded', 0]);
  const due = await ctx.s.processDue();
  assert.deepEqual(due.results.map(r => [r.sent, r.reason]), [[false, 'not onboarded']]);
  assert.equal(ctx.zatca.calls.length, sentBefore, 'no request left the app');
});

test('production is refused unless the switch is on, the database is not a test one, the copy is unlabelled and a production CSID exists', async () => {
  const doc = invoiceRow(1);
  // 1. The switch is off: production cannot be activated, onboarded, prepared for or sent to.
  let ctx = setup({ tables: tablesWith(doc) });
  await rejectsWith(ctx.s.switchEnvironment('production', ACTOR), 'PRODUCTION_DISABLED', 409);
  await ctx.s.saveDeviceFields('production', DEVICE, ACTOR);
  await ctx.s.generateCsr('production', {}, ACTOR); // local, allowed
  await rejectsWith(ctx.s.requestComplianceCsid('production', '123456', ACTOR), 'PRODUCTION_DISABLED', 409);
  assert.equal(ctx.zatca.calls.length, 0);

  // 2. A submission that names production (forced into storage) is not sent while any blocker stands. The fixture
  //    carries no test marker: production refuses the synthetic one outright (see the test-data test below).
  ctx = await prepared({ plain: true, settings: PLAIN_SETTINGS });
  const row = ctx.row();
  row.environment = 'production';
  ctx.repo.state.devices.production = JSON.parse(JSON.stringify(ctx.repo.state.devices.sandbox));
  const before = ctx.zatca.calls.length;
  await rejectsWith(ctx.s.submit(ctx.id, { manual: true }), 'PRODUCTION_DISABLED', 409);
  ctx.repo.state.config.production_enabled = true; ctx.repo.state.config.database_is_test = true;
  await rejectsWith(ctx.s.submit(ctx.id, { manual: true }), 'PRODUCTION_DISABLED', 409);
  ctx.repo.state.config.database_is_test = false;
  const labelled = store.createZatcaStore({ repo: ctx.repo, api: createZatcaApi({ fetch: ctx.zatca.fetch }), now: () => new Date(T0), environmentLabel: 'ISOLATED TEST' });
  await rejectsWith(labelled.submit(ctx.id, { manual: true }), 'PRODUCTION_DISABLED', 409);
  // Opening the API for onboarding alone must never allow fiscal dispatch.
  await rejectsWith(ctx.s.switchEnvironment('production', ACTOR), 'ISSUANCE_DISABLED', 409);
  await rejectsWith(ctx.s.submit(ctx.id, { manual: true }), 'PRODUCTION_INACTIVE', 409);
  assert.equal(ctx.zatca.calls.length, before);
  ctx.repo.state.config.active_environment = 'production';
  // 3. Switch on, real database, unlabelled copy, but no production CSID: nothing is sent.
  delete ctx.repo.state.devices.production.secrets.api_secret;
  assert.equal((await ctx.s.submit(ctx.id, { manual: true })).reason, 'not onboarded');
  assert.equal(ctx.zatca.calls.length, before, 'no request reached any host');
  assert.equal(row.status, 'queued');
  // 4. Every condition met: the production gateway is used.
  ctx.repo.state.devices.production.secrets.api_secret = ctx.zatca.state.productionSecret;
  const sent = await ctx.s.submit(ctx.id, { manual: true });
  assert.deepEqual([sent.sent, sent.submission.status], [true, 'accepted']);
  assert.equal(ctx.zatca.calls[ctx.zatca.calls.length - 1].url, `${BASE_URLS.production}/invoices/reporting/single`);
});

test('preparing for production is refused while production is blocked', async () => {
  const doc = invoiceRow(1);
  const ctx = setup({ tables: tablesWith(doc) });
  await onboard(ctx);
  ctx.repo.state.config.active_environment = 'production'; // forced past the switch
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: doc.invoice.id }, ACTOR), 'PRODUCTION_DISABLED', 409);
  assert.equal(ctx.repo.state.heads.production.last_icv, 0);
});

test('a test database or a labelled copy sends only to a loopback stand-in, never to a ZATCA host', async () => {
  let ctx = await prepared();
  ctx.repo.state.config.database_is_test = true;
  const before = ctx.zatca.calls.length;
  await rejectsWith(ctx.s.submit(ctx.id, { manual: true }), 'TEST_DATABASE_NEEDS_STUB', 409);
  await rejectsWith(ctx.s.requestComplianceCsid('simulation', '123456', ACTOR), 'TEST_DATABASE_NEEDS_STUB', 409);
  await rejectsWith(ctx.s.runComplianceChecks('sandbox', ACTOR), 'TEST_DATABASE_NEEDS_STUB', 409);
  await rejectsWith(ctx.s.requestProductionCsid('sandbox', ACTOR), 'TEST_DATABASE_NEEDS_STUB', 409);
  ctx.repo.state.config.test_api_base_url = 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal';
  await rejectsWith(ctx.s.submit(ctx.id, { manual: true }), 'STUB_NOT_LOOPBACK', 409);
  assert.equal(ctx.zatca.calls.length, before);
  ctx.repo.state.config.test_api_base_url = 'http://127.0.0.1:54398';
  const sent = await ctx.s.submit(ctx.id, { manual: true });
  assert.equal(sent.submission.status, 'accepted');
  assert.equal(ctx.zatca.calls[ctx.zatca.calls.length - 1].url, 'http://127.0.0.1:54398/invoices/reporting/single');

  // A labelled copy whose database is not flagged is treated the same way.
  ctx = await prepared();
  const labelled = store.createZatcaStore({ repo: ctx.repo, api: createZatcaApi({ fetch: ctx.zatca.fetch }), now: () => new Date(T0), environmentLabel: 'ISOLATED TEST (localhost:3150)' });
  const n = ctx.zatca.calls.length;
  await rejectsWith(labelled.submit(ctx.id, { manual: true }), 'TEST_DATABASE_NEEDS_STUB', 409);
  assert.equal(ctx.zatca.calls.length, n);
});

/* ---------- deadlines, listing ---------- */

test('deadline monitoring lists open simplified documents with the time left, overdue first', async () => {
  const early = invoiceRow(1, { postedAt: '2026-12-09T05:00:00Z' }); // deadline 2026-12-10T05:00Z: overdue at T0
  const late = invoiceRow(2, { postedAt: '2026-12-10T06:00:00Z' });
  const standard = invoiceRow(3, { standard: true });
  const done = invoiceRow(4, { postedAt: '2026-12-10T07:00:00Z' });
  const ctx = setup({ tables: tablesWith(early, late, standard, done) });
  await onboard(ctx);
  const ids = [];
  for (const d of [late, early, standard, done]) ids.push((await ctx.s.prepareSubmission({ invoiceId: d.invoice.id }, ACTOR)).submission.id);
  await ctx.s.submit(ids[3]);
  const view = await ctx.s.deadlines();
  assert.deepEqual(view.open.map(o => [o.document_number, o.overdue, o.time_left_ms]), [
    ['INV-SYN-00001', true, -4 * 3600 * 1000], ['INV-SYN-00002', false, 21 * 3600 * 1000]]);
  assert.equal(view.overdue_count, 1);
  const status = await ctx.s.status();
  assert.deepEqual(status.submissions, { queued: 3, submitted: 0, accepted: 1, accepted_with_warnings: 0, rejected: 0, failed: 0 });
  assert.deepEqual([status.active_environment, status.production.issuing, status.chain.last_icv], ['sandbox', false, 10]);
  assert.deepEqual(status.production.reasons.map(r => r.code), ['PRODUCTION_SWITCH_OFF', 'NO_PRODUCTION_CSID', 'NOT_ACTIVE']);
});

test('listing filters by status, mode and number and never returns XML; history is per invoice', async () => {
  const a = invoiceRow(1); const b = invoiceRow(2, { standard: true });
  const ctx = setup({ tables: tablesWith(a, b) });
  await onboard(ctx);
  await ctx.s.prepareSubmission({ invoiceId: a.invoice.id }, ACTOR);
  const second = await ctx.s.prepareSubmission({ invoiceId: b.invoice.id }, ACTOR);
  await ctx.s.submit(second.submission.id);
  assert.equal((await ctx.s.listSubmissions({})).total, 8);
  assert.deepEqual((await ctx.s.listSubmissions({ mode: 'clearance' })).submissions.map(s => s.document_number), ['INV-SYN-00002']);
  assert.deepEqual((await ctx.s.listSubmissions({ status: 'queued', mode: 'reporting' })).submissions.map(s => s.document_number), ['INV-SYN-00001']);
  assert.deepEqual((await ctx.s.listSubmissions({ q: 'syn-00002', status: 'bogus' })).submissions.length, 1);
  const listed = JSON.stringify(await ctx.s.listSubmissions({}));
  assert.ok(!listed.includes('<Invoice') && !listed.includes('signed_xml'));
  assert.deepEqual((await ctx.s.historyForInvoice(a.invoice.id)).map(s => [s.document_number, s.status]), [['INV-SYN-00001', 'queued']]);
  await rejectsWith(ctx.s.xmlOf('00000000-0000-4000-8000-00000000dead'), 'NOT_FOUND', 404);
  await rejectsWith(ctx.s.xmlOf(second.submission.id, 'cleared').then(() => ctx.s.xmlOf((ctx.repo.state.submissions[0]).id, 'cleared')), 'NO_XML', 404);
});
