'use strict';

/* ZATCA lifecycle: ZATCA's messages per attempt, which failures are retried, re-issue after a rejection, certificate
   expiry and renewal, the status of one document, and the refusals that protect production.
   Fake gateway (lib/zatcaTestkit.js fakeZatca), fake clock, in-memory storage. No network, synthetic data only.
   The database side of the same rules is in lib/zatcaLifecycle.db.test.js (PGlite) and, with real concurrent
   connections, lib/zatcaLifecycle.pg.test.js.
   Run: node --test lib/zatcaLifecycle.test.js */

const test = require('node:test');
const assert = require('node:assert/strict');

const { INITIAL_PIH } = require('./zatcaPhase2');
const { verifySignedInvoice, invoiceHash } = require('./zatcaSigner');
const { parseCsr, verifyCsr, generateKeyPair } = require('./zatcaCrypto');
const { createZatcaApi, classifySubmissionResponse, isTransportFailure, basicAuth } = require('./zatcaApi');
const store = require('./zatcaStore');
const life = require('./zatcaLifecycle');
const { SETTINGS, PLAIN_SETTINGS, DEVICE, fakeZatca, memoryRepository, invoiceRow, noteRow, issueCertificate, tokenOf } = require('./zatcaTestkit');

const T0 = Date.parse('2026-12-10T09:00:00Z');
const DAY = 24 * 3600 * 1000;
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const REPORTING = '/invoices/reporting/single';
const OTP = '864209';

function setup({ settings = SETTINGS, tables = {}, label = '', zatca = fakeZatca({ otp: OTP }) } = {}) {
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
  await ctx.s.requestComplianceCsid(environment, OTP, ACTOR);
  assert.equal((await ctx.s.runComplianceChecks(environment, ACTOR)).results.passed, true);
  return ctx.s.requestProductionCsid(environment, ACTOR);
}
const tablesWith = (...docs) => ({ acc_invoices: docs.map(d => d.invoice), acc_invoice_lines: docs.flatMap(d => d.lines), acc_adjustment_notes: docs.flatMap(d => d.notes || []) });
const documentCalls = zatca => zatca.calls.filter(c => c.path.startsWith('/invoices/'));
const rowOf = (ctx, id) => ctx.repo.state.submissions.find(s => s.id === id);
const certOf = ctx => Buffer.from(ctx.repo.state.devices.sandbox.certificate, 'base64').toString('utf8');
const refusal = (...findings) => ({ status: 400, body: { validationResults: { infoMessages: [], warningMessages: [], errorMessages: findings.map(([code, message]) => ({ type: 'ERROR', code, category: 'KSA', message, status: 'ERROR' })), status: 'ERROR' }, reportingStatus: 'NOT_REPORTED' } });
const SELLER_FINDING = ['BR-KSA-37', 'The seller address building number must contain 4 digits.'];
const BUYER_FINDING = ['BR-KSA-42', 'The buyer name (BT-44) must be present in the tax invoice and associated credit notes and debit notes (KSA-2, position 1 and 2 = 01).'];

/* An onboarded sandbox with n posted synthetic invoices; none prepared yet. */
async function onboarded(n = 3, options = {}) {
  const docs = Array.from({ length: n }, (_, i) => invoiceRow(i + 1, options.row || {}));
  const ctx = setup({ tables: tablesWith(...docs), ...options });
  await onboard(ctx);
  const prepare = async i => (await ctx.s.prepareSubmission({ invoiceId: docs[i].invoice.id }, ACTOR)).submission;
  return { ...ctx, docs, prepare };
}
/* The whole chain of an environment must be gapless and linked, whatever happened to the documents on it. */
function assertChain(ctx, environment = 'sandbox') {
  const rows = ctx.repo.state.submissions.filter(s => s.environment === environment).sort((a, b) => a.icv - b.icv);
  assert.deepEqual(rows.map(r => r.icv), rows.map((_, i) => i + 1), 'counters are 1..n without a gap or a repeat');
  rows.forEach((r, i) => assert.equal(r.previous_hash, i === 0 ? INITIAL_PIH : rows[i - 1].invoice_hash, `PIH of counter ${r.icv} is the hash of counter ${r.icv - 1}`));
  assert.equal(new Set(rows.map(r => r.invoice_hash)).size, rows.length);
  assert.deepEqual(ctx.repo.state.heads[environment], { last_icv: rows.length, last_hash: rows[rows.length - 1].invoice_hash });
  return rows;
}

/* ---------- pure rules ---------- */

test('certificate health: valid, notice at 60 days, warning at 30, critical at 7, expired; no certificate is said plainly', () => {
  const at = days => life.certificateHealth({ valid_to: new Date(T0 + days * DAY + 3600 * 1000).toISOString() }, T0);
  assert.deepEqual([at(200).state, at(61).state, at(60).state, at(31).state, at(30).state, at(8).state, at(7).state, at(0).state], ['ok', 'ok', 'notice', 'notice', 'warning', 'warning', 'critical', 'critical']);
  assert.deepEqual([at(45).days_left, at(0).days_left], [45, 0]);
  const expired = life.certificateHealth({ valid_to: new Date(T0 - 2 * DAY).toISOString() }, T0);
  assert.deepEqual([expired.state, expired.days_left < 0], ['expired', true]);
  assert.deepEqual([life.certificateHealth(null, T0).state, life.certificateHealth({ unreadable: true }, T0).state], ['none', 'unreadable']);
  assert.deepEqual(life.CERTIFICATE_THRESHOLDS, { notice: 60, warning: 30, critical: 7 });
  assert.deepEqual(['ok', 'none', 'notice', 'warning', 'critical', 'expired', 'unreadable'].map(state => life.needsAttention({ state })), [false, false, true, true, true, true, true]);
  for (const h of [at(200), at(45), at(20), at(3), expired, life.certificateHealth(null, T0)]) assert.ok(h.en && h.ar, 'English and Arabic text');
});

test('a finding is placed by the rule texts of the SDK: stamp and chain, seller (Settings), or the document itself', () => {
  const about = (code, message) => life.classifyFinding({ code, message });
  // seller details come from Settings
  assert.equal(about(...SELLER_FINDING), 'seller');
  assert.equal(about('BR-KSA-09', 'Seller address must contain street name (BT-35), building number (KSA-17), postal code (BT-38), city (BT-37), district (KSA-3), country code (BT-40).'), 'seller');
  assert.equal(about('BR-KSA-40', 'If it exists in the invoice, the seller VAT registration number (BT-31) must contain 15 digits. The first and the last digits are "3"..'), 'seller');
  assert.equal(about('BR-06', 'An Invoice shall contain the Seller name (BT-27).'), 'seller');
  // the stamp, the chain values, fixed technical fields
  for (const code of ['BR-KSA-26', 'BR-KSA-27', 'BR-KSA-30', 'BR-KSA-33', 'BR-KSA-60', 'BR-KSA-61', 'BR-KSA-03', 'KSA-13', 'XSD_ZATCA_INVALID', 'QRCODE_INVALID', 'invalid-signing-certificate', 'signatureValue', 'X509IssuerName']) {
    assert.equal(about(code, ''), 'technical', code);
  }
  // what the posted document says
  assert.equal(about(...BUYER_FINDING), 'content');
  assert.equal(about('BR-KSA-44', 'If it exists in the invoice,the buyer VAT registration number or buyer group VAT registration number (BT-48) must contain 15 digits.'), 'content');
  assert.equal(about('BR-CUSTOM-VALIDATION-01', 'The Seller VAT registration number or seller group VAT registration number (BT-31) of The invoice must not match the buyer VAT registration number'), 'content');
  assert.equal(about('BR-KSA-17', 'Debit and credit note (invoice type code (BT-3) is equal to 383 or 381) must contain the reason (KSA-10) for this invoice type issuing.'), 'content');
  assert.equal(about('BR-KSA-04', 'The document issue date (BT-2) must be less or equal to the current date.'), 'content');
  assert.equal(about('BR-CO-15', 'Invoice total amount with VAT (BT-112) = Invoice total amount without VAT (BT-109) + Invoice total VAT amount (BT-110).'), 'content');
  assert.equal(about('BR-S-08', ''), 'content');
  // not placeable: left to a person
  assert.equal(about('SOMETHING-NEW', ''), 'unknown');
  assert.equal(about('', ''), 'unknown');
  assert.equal(about('BR-KSA-999', ''), 'unknown');
});

test('the next step is explicit for every state, in English and Arabic', () => {
  const base = { mode: 'reporting', document_type: 'invoice', attempt_count: 1, validation: { errors: [], warnings: [] } };
  const g = (over, options) => life.correctionGuidance({ ...base, ...over }, options);
  const withErrors = (...findings) => ({ status: 'rejected', validation: { errors: findings.map(([code, message]) => ({ code, message })), warnings: [] } });
  assert.deepEqual([life.correctionGuidance(null).code, g({ status: 'queued' }).code, g({ status: 'submitted' }).code, g({ status: 'accepted' }).code, g({ status: 'accepted_with_warnings' }).code],
    ['not_prepared', 'send', 'wait', 'done', 'done_with_warnings']);
  // transport failure: automatic while attempts remain, then a person
  assert.deepEqual([g({ status: 'failed', failure_kind: 'transport', next_attempt_at: '2026-12-10T09:02:00Z' }).code, g({ status: 'failed', failure_kind: 'transport', next_attempt_at: null, attempt_count: 8 }).code], ['automatic_retry', 'manual_retry']);
  // an answer that is not a verdict is held: retry only, never re-issue
  const held = g({ status: 'failed', failure_kind: 'held', http_status: 401 });
  assert.deepEqual([held.code, held.actions], ['held', { retry: true, reissue: false, reissue_needs_confirmation: false }]);
  assert.match(held.steps[0].en, /credentials/);
  assert.match(g({ status: 'failed', failure_kind: 'held', http_status: 409 }).steps[0].en, /conflict/);
  // rejected for the seller details or the stamp: correct and re-issue the same document
  const fix = g(withErrors(SELLER_FINDING, ['BR-KSA-30', '']));
  assert.deepEqual([fix.code, fix.actions], ['correct_and_reissue', { retry: false, reissue: true, reissue_needs_confirmation: false }]);
  assert.ok(fix.steps.some(s => /Settings/.test(s.en)) && fix.steps.some(s => /certificate/.test(s.en)) && fix.steps.some(s => /new counter/.test(s.en)));
  assert.deepEqual(fix.findings.map(f => [f.code, f.about]), [['BR-KSA-37', 'seller'], ['BR-KSA-30', 'technical']]);
  // rejected for its own content: credit note and a new invoice; a re-issue needs an explicit confirmation
  const content = g(withErrors(SELLER_FINDING, BUYER_FINDING));
  assert.deepEqual([content.code, content.actions], ['credit_note_and_new_invoice', { retry: false, reissue: true, reissue_needs_confirmation: true }]);
  assert.ok(content.steps.some(s => /credit note/.test(s.en)) && content.steps.some(s => /new invoice/.test(s.en)));
  assert.ok(g({ ...withErrors(BUYER_FINDING), document_type: 'credit_note' }).steps.some(s => /opposite type/.test(s.en)), 'a note is cancelled by the opposite note');
  assert.ok(g({ ...withErrors(BUYER_FINDING), mode: 'clearance' }).steps.some(s => /not a valid tax invoice/.test(s.en)), 'a rejected standard document must not be handed over');
  // unknown reason, or a rejection without findings: a person decides
  assert.deepEqual([g(withErrors(['SOMETHING-NEW', ''])).code, g({ status: 'rejected' }).code], ['review', 'review']);
  assert.equal(g({ status: 'rejected' }).actions.reissue_needs_confirmation, true);
  // already replaced: nothing left to do on the old one
  const replaced = g(withErrors(SELLER_FINDING), { replacedBy: { revision: 2, icv: 9 } });
  assert.deepEqual([replaced.code, replaced.actions.reissue], ['replaced', false]);
  for (const guidance of [life.correctionGuidance(null), held, fix, content, replaced, g({ status: 'queued' }), g({ status: 'accepted_with_warnings' })]) {
    assert.ok(guidance.title.en && guidance.title.ar);
    for (const s of guidance.steps) assert.ok(s.en && s.ar);
  }
});

test('test data is recognised by its markers; a buyer or product that merely has such a word is not', () => {
  const codes = input => life.syntheticMarkers(input).map(m => m.code);
  assert.deepEqual(codes({ number: 'INV-2026-00012', sellerName: 'Alfarooque Manufacturing', sellerVat: '312345678900003', buyerVat: null }), []);
  assert.deepEqual(codes({ number: 'INV-SYN-00001', sellerName: 'SYNTHETIC TEST SELLER CO', sellerVat: '399999999900003', buyerVat: '311111111111113' }),
    ['TEST_DOCUMENT_NUMBER', 'PLACEHOLDER_SELLER_VAT', 'PLACEHOLDER_BUYER_VAT', 'SYNTHETIC_SELLER_NAME']);
  assert.deepEqual(codes({ number: 'CMP-ABC-SIM-INV' }), ['TEST_DOCUMENT_NUMBER']);
  assert.deepEqual(codes({ number: 'INV-1', sellerName: 'TEST COMPANY (isolated)', sellerVat: '300000000000003' }), ['PLACEHOLDER_SELLER_VAT', 'SYNTHETIC_SELLER_NAME']);
  assert.deepEqual(codes({ number: 'INV-1', sellerVat: '399999999800003' }), ['PLACEHOLDER_SELLER_VAT']);
  const xml = (seller, sellerVat, buyer, buyerVat) => `<Invoice><cac:AccountingSupplierParty><cac:Party><cac:PartyTaxScheme><cbc:CompanyID>${sellerVat}</cbc:CompanyID></cac:PartyTaxScheme><cac:PartyLegalEntity><cbc:RegistrationName>${seller}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty>`
    + `<cac:AccountingCustomerParty><cac:Party>${buyerVat ? `<cac:PartyTaxScheme><cbc:CompanyID>${buyerVat}</cbc:CompanyID></cac:PartyTaxScheme>` : ''}<cac:PartyLegalEntity><cbc:RegistrationName>${buyer}</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingCustomerParty><cbc:Name>SYNTHETIC LEATHER ROLL</cbc:Name></Invoice>`;
  assert.deepEqual(life.syntheticMarkersOfXml('INV-2026-00012', xml('Alfarooque Manufacturing', '312345678900003', 'SYNTHETIC LEATHER TRADING CO', '310000000000003')), [], 'a real buyer or product may carry the word');
  assert.deepEqual(life.syntheticMarkersOfXml('INV-2026-00012', xml('SYNTHETIC TEST SELLER CO', '399999999900003', 'Buyer', '311111111111113')).map(m => m.code), ['PLACEHOLDER_SELLER_VAT', 'PLACEHOLDER_BUYER_VAT', 'SYNTHETIC_SELLER_NAME']);
  for (const m of life.syntheticMarkers({ number: 'INV-SYN-1', sellerName: 'SYNTHETIC', sellerVat: '399999999900003', buyerVat: '311111111111113' })) assert.ok(m.en && m.ar);
});

test('only a failure without a verdict is automatic: no answer, a timeout, 5xx, 408 and 429', () => {
  const auto = status => classifySubmissionResponse('reporting', { status, body: { message: 'x' } }).automatic;
  assert.deepEqual([500, 502, 503, 504, 408, 429].map(auto), Array(6).fill(true));
  assert.deepEqual([401, 403, 404, 409, 413, 303, 418].map(auto), Array(7).fill(false));
  assert.deepEqual([classifySubmissionResponse('reporting', { status: 0, networkError: 'timeout' }).automatic, classifySubmissionResponse('reporting', { status: 0, networkError: 'network' }).automatic, classifySubmissionResponse('reporting', null).automatic], [true, true, true]);
  assert.deepEqual([200, 202, 400].map(auto), [false, false, false], 'a verdict is never retried automatically');
  assert.deepEqual([isTransportFailure({ status: 503 }), isTransportFailure({ status: 401 }), isTransportFailure({ networkError: 'network' })], [true, false, true]);
});

/* ---------- ZATCA's messages per attempt ---------- */

test('a rejection is stored with ZATCA\'s messages; the detail shows them per attempt, the chain position and the next step', async () => {
  const ctx = await onboarded(2);
  const a = await ctx.prepare(0);
  ctx.zatca.script(REPORTING, refusal(SELLER_FINDING));
  const r = await ctx.s.submit(a.id);
  assert.deepEqual([r.submission.status, r.submission.http_status, r.submission.authority_status, r.submission.failure_kind, r.submission.next_attempt_at], ['rejected', 400, 'NOT_REPORTED', null, null]);
  assert.deepEqual(r.submission.validation.errors, [{ code: 'BR-KSA-37', category: 'KSA', message: SELLER_FINDING[1] }]);
  const d = await ctx.s.submissionDetail(a.id);
  assert.deepEqual(d.events.map(e => [e.event, e.attempt, e.outcome, e.http_status, e.authority_status]), [['prepared', null, null, null, null], ['attempt', 1, 'rejected', 400, 'NOT_REPORTED']]);
  assert.deepEqual(d.events[1].messages, [{ type: 'error', code: 'BR-KSA-37', category: 'KSA', message: SELLER_FINDING[1] }]);
  assert.deepEqual([d.guidance.code, d.guidance.actions.reissue, d.guidance.findings[0].about], ['correct_and_reissue', true, 'seller']);
  assert.deepEqual(d.chain, { environment: 'sandbox', icv: 7, head_icv: 7, is_head: true, first: false, previous: { icv: 6, document_number: d.chain.previous.document_number }, linked: true });
  assert.match(d.chain.previous.document_number, /^CMP-/);
  assert.deepEqual(d.revisions.map(x => [x.revision, x.icv, x.status]), [[1, 7, 'rejected']]);
  assert.ok(!/signed_xml|cleared_xml|<Invoice|PRIVATE KEY/.test(JSON.stringify(d)), 'no XML and no key in the detail');
  await rejectsWith(ctx.s.submissionDetail('00000000-0000-4000-8000-00000000dead'), 'NOT_FOUND', 404);
});

test('every attempt leaves one log entry: transport failure, held answer, then accepted with a warning', async () => {
  const ctx = await onboarded(1);
  const a = await ctx.prepare(0);
  const warn = { status: 202, body: { validationResults: { infoMessages: [], warningMessages: [{ type: 'WARNING', code: 'BR-KSA-98', category: 'KSA', message: 'The simplified invoice should be submitted within 24 hours of issuing the invoice.', status: 'WARNING' }], errorMessages: [], status: 'WARNING' }, reportingStatus: 'REPORTED' } };
  ctx.zatca.script(REPORTING, { status: 503, body: 'Service Unavailable' }, { status: 403, body: { message: 'Forbidden' } }, warn);
  let r = await ctx.s.submit(a.id);
  assert.deepEqual([r.submission.status, r.submission.failure_kind, r.submission.next_attempt_at], ['failed', 'transport', new Date(T0 + 60000).toISOString()]);
  r = await ctx.s.submit(a.id, { manual: true });
  assert.deepEqual([r.submission.status, r.submission.failure_kind, r.submission.next_attempt_at, r.submission.http_status], ['failed', 'held', null, 403]);
  r = await ctx.s.submit(a.id, { manual: true });
  assert.deepEqual([r.submission.status, r.submission.failure_kind, r.submission.authority_status], ['accepted_with_warnings', null, 'REPORTED']);
  const d = await ctx.s.submissionDetail(a.id);
  assert.deepEqual(d.events.filter(e => e.event === 'attempt').map(e => [e.attempt, e.outcome, e.failure_kind, e.http_status, e.messages.map(m => `${m.type}:${m.code}`).join()]),
    [[1, 'failed', 'transport', 503, ''], [2, 'failed', 'held', 403, ''], [3, 'accepted_with_warnings', null, 202, 'warning:BR-KSA-98']]);
  assert.deepEqual([d.guidance.code, d.guidance.findings[0].type], ['done_with_warnings', 'warning']);
  const bodies = documentCalls(ctx.zatca).map(c => JSON.stringify(c.body));
  assert.equal(new Set(bodies).size, 1, 'all three attempts sent the same signed document');
});

test('answers that are not a verdict and not a transport failure are held: never scheduled, never sent by the scheduler', async () => {
  for (const status of [401, 403, 404, 409, 413, 303]) {
    const ctx = await onboarded(1);
    const a = await ctx.prepare(0);
    ctx.zatca.script(REPORTING, { status, body: { message: 'no verdict' } });
    const r = await ctx.s.submit(a.id);
    assert.deepEqual([r.submission.status, r.submission.failure_kind, r.submission.next_attempt_at, r.submission.attempt_count], ['failed', 'held', null, 1], `HTTP ${status}`);
    ctx.clock.t += 7 * DAY;
    const due = await ctx.s.processDue();
    assert.deepEqual([due.considered, documentCalls(ctx.zatca).length], [0, 1], `HTTP ${status}: the scheduler leaves it alone`);
    assert.equal((await ctx.s.listSubmissions({ failure_kind: 'held' })).submissions[0].next_step.code, 'held');
  }
});

test('transport failures are retried automatically, with a growing wait, at most MAX_ATTEMPTS times', async () => {
  const ctx = await onboarded(1);
  const a = await ctx.prepare(0);
  const abort = new Error('This operation was aborted'); abort.name = 'AbortError';
  const faults = [{ status: 429, body: { message: 'slow down' } }, { status: 408, body: null }, abort, new TypeError('fetch failed'), { status: 502, body: '<html>bad gateway</html>' }, { status: 500, body: null }, { status: 504, body: null }, { status: 503, body: null }];
  assert.equal(faults.length, store.MAX_ATTEMPTS);
  ctx.zatca.script(REPORTING, ...faults);
  const waits = [];
  for (let i = 0; i < store.MAX_ATTEMPTS; i++) {
    assert.equal((await ctx.s.processDue()).results.length, 1, `attempt ${i + 1} is due`);
    const row = rowOf(ctx, a.id);
    assert.deepEqual([row.status, row.failure_kind, row.attempt_count], ['failed', 'transport', i + 1]);
    waits.push(row.next_attempt_at ? Date.parse(row.next_attempt_at) - ctx.clock.t : null);
    assert.equal((await ctx.s.processDue()).considered, 0, 'not due again before its wait is over');
    if (row.next_attempt_at) ctx.clock.t = Date.parse(row.next_attempt_at);
  }
  assert.deepEqual(waits, [60000, 120000, 240000, 480000, 960000, 1920000, 3840000, null], 'the wait doubles; after the last automatic attempt none is scheduled');
  ctx.clock.t += 30 * DAY;
  assert.equal((await ctx.s.processDue()).considered, 0, 'attempts used up: the scheduler stops');
  assert.equal(documentCalls(ctx.zatca).length, store.MAX_ATTEMPTS);
  assert.equal((await ctx.s.submissionDetail(a.id)).guidance.code, 'manual_retry');
  const manual = await ctx.s.submit(a.id, { manual: true }); // a person can still send the same document
  assert.deepEqual([manual.sent, manual.submission.status, manual.submission.attempt_count], [true, 'accepted', store.MAX_ATTEMPTS + 1]);
});

/* ---------- re-issue after a rejection ---------- */

test('re-issue: the same document is signed again on the current head with a new counter; the rejected one keeps its place', async () => {
  const ctx = await onboarded(3);
  const a = await ctx.prepare(0);
  const b = await ctx.prepare(1);
  ctx.zatca.script(REPORTING, refusal(SELLER_FINDING));
  assert.equal((await ctx.s.submit(a.id)).submission.status, 'rejected');
  const before = JSON.parse(JSON.stringify(rowOf(ctx, a.id)));
  ctx.repo.state.settings = { ...ctx.repo.state.settings, seller_building_number: '5678' }; // the cause is corrected in Settings

  const re = await ctx.s.reissue(a.id, {}, ACTOR);
  assert.deepEqual([re.created, re.submission.revision, re.submission.supersedes_id, re.submission.icv, re.submission.previous_hash, re.submission.status, re.submission.document_number],
    [true, 2, a.id, 9, b.invoice_hash, 'queued', a.document_number]);
  assert.deepEqual([re.submission.root_key, re.submission.document_key, re.submission.invoice_id, re.submission.mode], [a.document_key, `${a.document_key}#r2`, a.invoice_id, 'reporting']);
  assert.notEqual(re.submission.document_uuid, a.document_uuid, 'a new XML document carries its own UUID');
  assert.notEqual(re.submission.invoice_hash, a.invoice_hash);
  assert.deepEqual(rowOf(ctx, a.id), before, 'the rejected row is untouched: same counter, hash, XML and status');
  assertChain(ctx);

  const stored = rowOf(ctx, re.submission.id);
  assert.equal(verifySignedInvoice({ xml: stored.signed_xml, certificatePem: certOf(ctx) }).valid, true);
  assert.equal(invoiceHash(stored.signed_xml), stored.invoice_hash);
  assert.ok(stored.signed_xml.includes('<cbc:BuildingNumber>5678</cbc:BuildingNumber>') && before.signed_xml.includes('<cbc:BuildingNumber>1234</cbc:BuildingNumber>'), 'the re-issue carries the corrected seller detail');
  assert.ok(stored.signed_xml.includes(`<cbc:ID>${a.document_number}</cbc:ID>`) && stored.signed_xml.includes(`<cbc:UUID>${re.submission.document_uuid}</cbc:UUID>`));

  // Idempotent, and the invoice now answers with its newest revision.
  const again = await ctx.s.reissue(a.id, {}, ACTOR);
  assert.deepEqual([again.created, again.submission.id], [false, re.submission.id]);
  const prepare = await ctx.s.prepareSubmission({ invoiceId: ctx.docs[0].invoice.id }, ACTOR);
  assert.deepEqual([prepare.created, prepare.submission.id], [false, re.submission.id]);
  assert.equal(ctx.repo.state.heads.sandbox.last_icv, 9, 'no counter was taken by asking again');

  // The rejected document is never sent again; the replacement is, with its own hash and UUID.
  const n = documentCalls(ctx.zatca).length;
  await rejectsWith(ctx.s.submit(a.id, { manual: true }), 'REJECTED_FINAL', 409);
  const sent = await ctx.s.submit(re.submission.id, { manual: true });
  const call = documentCalls(ctx.zatca).pop();
  assert.deepEqual([sent.submission.status, documentCalls(ctx.zatca).length, call.body.uuid, call.body.invoiceHash], ['accepted', n + 1, re.submission.document_uuid, re.submission.invoice_hash]);
  await rejectsWith(ctx.s.reissue(re.submission.id, {}, ACTOR), 'NOT_REJECTED', 409);

  // The next document chains on the replacement, and the listing shows what replaced what.
  const c = await ctx.prepare(2);
  assert.deepEqual([c.icv, c.previous_hash], [10, re.submission.invoice_hash]);
  assertChain(ctx);
  const list = (await ctx.s.listSubmissions({ status: 'rejected' })).submissions;
  assert.deepEqual([list.length, list[0].replaced_by.id, list[0].replaced_by.revision, list[0].next_step.code, list[0].next_step.actions.reissue], [1, re.submission.id, 2, 'replaced', false]);
  const d = await ctx.s.submissionDetail(a.id);
  assert.deepEqual(d.events.map(e => e.event), ['prepared', 'attempt', 'reissued']);
  assert.deepEqual(d.revisions.map(x => [x.revision, x.icv, x.status]), [[1, 7, 'rejected'], [2, 9, 'accepted']]);
});

test('concurrent re-issues of one rejected document give one replacement, while other documents are being prepared', async () => {
  const ctx = await onboarded(6);
  const a = await ctx.prepare(0);
  ctx.zatca.script(REPORTING, refusal(SELLER_FINDING));
  await ctx.s.submit(a.id);
  const results = await Promise.all([
    ctx.s.reissue(a.id, {}, ACTOR), ctx.prepare(1), ctx.s.reissue(a.id, {}, ACTOR), ctx.prepare(2), ctx.s.reissue(a.id, {}, ACTOR),
    ctx.prepare(3), ctx.s.reissue(a.id, {}, ACTOR), ctx.prepare(4), ctx.s.reissue(a.id, {}, ACTOR), ctx.prepare(5),
  ]);
  const reissues = results.filter(r => r && r.submission);
  assert.deepEqual([reissues.length, reissues.filter(r => r.created).length, new Set(reissues.map(r => r.submission.id)).size], [5, 1, 1]);
  assert.equal(ctx.repo.state.submissions.filter(s => s.supersedes_id === a.id).length, 1);
  const rows = assertChain(ctx);
  assert.equal(rows.length, 6 + 1 + 5 + 1, 'six samples, the rejected document, five other documents and one replacement');
});

test('a rejection for the document\'s own content is not re-issued without confirmation; a second rejection leads to a third revision', async () => {
  const ctx = await onboarded(1);
  const a = await ctx.prepare(0);
  ctx.zatca.script(REPORTING, refusal(BUYER_FINDING), refusal(SELLER_FINDING));
  await ctx.s.submit(a.id);
  const head = { ...ctx.repo.state.heads.sandbox };
  await assert.rejects(ctx.s.reissue(a.id, {}, ACTOR), error => {
    assert.deepEqual([error.code, error.status, error.guidance.code], ['CONFIRM_REISSUE', 409, 'credit_note_and_new_invoice']);
    assert.ok(error.guidance.steps.some(s => /credit note/.test(s.en)));
    return true;
  });
  assert.deepEqual(ctx.repo.state.heads.sandbox, head, 'a refused re-issue takes no counter');
  const second = await ctx.s.reissue(a.id, { confirm: true }, ACTOR);
  assert.deepEqual([second.created, second.submission.revision, second.submission.icv], [true, 2, 8]);
  assert.equal((await ctx.s.submit(second.submission.id)).submission.status, 'rejected');
  const third = await ctx.s.reissue(second.submission.id, {}, ACTOR);
  assert.deepEqual([third.created, third.submission.revision, third.submission.supersedes_id, third.submission.icv, third.submission.document_key], [true, 3, second.submission.id, 9, `${a.document_key}#r3`]);
  assert.deepEqual((await ctx.s.reissue(a.id, { confirm: true }, ACTOR)).submission.id, second.submission.id, 'the first rejected row has its one replacement');
  assert.equal(new Set([a.document_uuid, second.submission.document_uuid, third.submission.document_uuid]).size, 3);
  assertChain(ctx);
  assert.deepEqual((await ctx.s.historyForInvoice(ctx.docs[0].invoice.id)).map(s => [s.revision, s.status]).sort(), [[1, 'rejected'], [2, 'rejected'], [3, 'queued']]);
});

test('only a rejected native document of the active environment can be re-issued', async () => {
  const ctx = await onboarded(4);
  const queued = await ctx.prepare(0);
  await rejectsWith(ctx.s.reissue(queued.id, {}, ACTOR), 'NOT_REJECTED', 409);
  const accepted = await ctx.prepare(1); await ctx.s.submit(accepted.id);
  await rejectsWith(ctx.s.reissue(accepted.id, {}, ACTOR), 'NOT_REJECTED', 409);
  const failed = await ctx.prepare(2); ctx.zatca.script(REPORTING, { status: 500, body: null }); await ctx.s.submit(failed.id);
  await rejectsWith(ctx.s.reissue(failed.id, {}, ACTOR), 'NOT_REJECTED', 409);
  const sample = ctx.repo.state.submissions.find(s => s.mode === 'compliance');
  await rejectsWith(ctx.s.reissue(sample.id, {}, ACTOR), 'COMPLIANCE_SAMPLE', 409);
  await rejectsWith(ctx.s.reissue('00000000-0000-4000-8000-00000000dead', {}, ACTOR), 'NOT_FOUND', 404);

  const rejected = await ctx.prepare(3); ctx.zatca.script(REPORTING, refusal(SELLER_FINDING)); await ctx.s.submit(rejected.id);
  const head = { ...ctx.repo.state.heads.sandbox };
  // an imported document is never eligible, even if a row for it exists
  ctx.docs[3].invoice.source = 'smartlife';
  await rejectsWith(ctx.s.reissue(rejected.id, {}, ACTOR), 'NOT_NATIVE', 409);
  ctx.docs[3].invoice.source = 'native';
  // another environment is active
  ctx.repo.state.config.active_environment = 'simulation';
  await rejectsWith(ctx.s.reissue(rejected.id, {}, ACTOR), 'NOT_ACTIVE_ENVIRONMENT', 409);
  ctx.repo.state.config.active_environment = 'sandbox';
  // no usable certificate
  const device = ctx.repo.state.devices.sandbox; const kept = device.certificate;
  ctx.clock.t = Date.parse('2031-06-01T00:00:00Z');
  await rejectsWith(ctx.s.reissue(rejected.id, {}, ACTOR), 'CERTIFICATE_EXPIRED', 409);
  ctx.clock.t = T0;
  device.certificate = null;
  await rejectsWith(ctx.s.reissue(rejected.id, {}, ACTOR), 'NOT_ONBOARDED', 409);
  device.certificate = kept;
  assert.deepEqual(ctx.repo.state.heads.sandbox, head, 'none of the refusals took a counter');
  assert.equal((await ctx.s.reissue(rejected.id, {}, ACTOR)).created, true);
  assertChain(ctx);
});

test('a rejected credit note and a rejected standard invoice are re-issued as what they are', async () => {
  const inv = invoiceRow(1, { standard: true });
  const note = noteRow(1, inv.invoice, 'credit');
  const ctx = setup({ tables: tablesWith({ ...inv, notes: [note] }) });
  await onboard(ctx);
  const first = (await ctx.s.prepareSubmission({ invoiceId: inv.invoice.id }, ACTOR)).submission;
  const cn = (await ctx.s.prepareSubmission({ invoiceId: inv.invoice.id, noteId: note.id }, ACTOR)).submission;
  const clearanceRefusal = { status: 400, body: { validationResults: { errorMessages: [{ type: 'ERROR', code: 'BR-KSA-37', category: 'KSA', message: SELLER_FINDING[1], status: 'ERROR' }], warningMessages: [], infoMessages: [], status: 'ERROR' }, clearanceStatus: 'NOT_CLEARED' } };
  ctx.zatca.script('/invoices/clearance/single', clearanceRefusal, clearanceRefusal);
  assert.deepEqual([(await ctx.s.submit(first.id)).submission.authority_status, (await ctx.s.submit(cn.id)).submission.status], ['NOT_CLEARED', 'rejected']);
  const reInvoice = await ctx.s.reissue(first.id, {}, ACTOR);
  const reNote = await ctx.s.reissue(cn.id, {}, ACTOR);
  assert.deepEqual([reInvoice.submission.mode, reInvoice.submission.document_type, reInvoice.submission.note_id, reInvoice.submission.deadline], ['clearance', 'invoice', null, null]);
  assert.deepEqual([reNote.submission.mode, reNote.submission.document_type, reNote.submission.note_id, reNote.submission.document_number], ['clearance', 'credit_note', note.id, note.note_number]);
  const cleared = await ctx.s.submit(reNote.submission.id);
  assert.equal(cleared.submission.status, 'accepted');
  assert.ok((await ctx.s.xmlOf(reNote.submission.id, 'cleared')).xml.includes('<Invoice'));
  assertChain(ctx);
});

/* ---------- certificate: expiry monitoring and renewal ---------- */

test('expiry is monitored from the certificate itself: days left and state on the device, in the status and for the scheduler', async () => {
  const ctx = await (async () => { const c = setup({ zatca: fakeZatca({ otp: OTP, notAfter: '2027-02-20T09:00:00Z' }), tables: tablesWith(invoiceRow(1), invoiceRow(2)) }); await onboard(c); return c; })();
  const state = async () => { const s = await ctx.s.status(); return [s.devices.sandbox.certificate_health.state, s.devices.sandbox.certificate_health.days_left, s.certificates.active.state, s.certificates.attention.join()]; };
  assert.deepEqual(await state(), ['ok', 72, 'ok', '']);
  ctx.clock.t = Date.parse('2026-12-25T09:00:00Z');
  assert.deepEqual(await state(), ['notice', 57, 'notice', 'sandbox']);
  ctx.clock.t = Date.parse('2027-01-25T09:00:00Z');
  assert.deepEqual(await state(), ['warning', 26, 'warning', 'sandbox']);
  ctx.clock.t = Date.parse('2027-02-15T09:00:00Z');
  const monitor = await ctx.s.certificateMonitor();
  assert.deepEqual([monitor.active.environment, monitor.active.state, monitor.active.days_left, monitor.active.valid_to, monitor.thresholds_days], ['sandbox', 'critical', 5, '2027-02-20T09:00:00.000Z', { notice: 60, warning: 30, critical: 7 }]);
  assert.equal((await ctx.s.documentStatus({ invoiceId: '00000000-0000-4000-8000-000000000001' })).signing.certificate.state, 'critical');
  // still signs until the last day; after expiry nothing is prepared and the reason is said
  assert.equal((await ctx.s.prepareSubmission({ invoiceId: '00000000-0000-4000-8000-000000000001' }, ACTOR)).created, true);
  ctx.clock.t = Date.parse('2027-02-21T09:00:00Z');
  assert.deepEqual((await state()).slice(0, 3), ['expired', -1, 'expired']);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: '00000000-0000-4000-8000-000000000002' }, ACTOR), 'CERTIFICATE_EXPIRED', 409);
  assert.deepEqual((await ctx.s.documentStatus({ invoiceId: '00000000-0000-4000-8000-000000000002' })).signing, { can_sign: false, can_send: true, certificate: { state: 'expired', days_left: -1, valid_to: '2027-02-20T09:00:00.000Z' } });
  // a device without a certificate is "none", never a made-up date
  const empty = setup();
  const none = await empty.s.certificateMonitor();
  assert.deepEqual([none.items, none.active.state, none.active.days_left, none.attention], [[], 'none', null, []]);
});

test('renewal: a new key and CSR for the same device identity, the OTP from the owner, the new certificate stored and the old one retired; the chain continues', async () => {
  const ctx = await onboarded(4);
  const first = await ctx.prepare(0);
  assert.equal((await ctx.s.submit(first.id)).submission.status, 'accepted');
  const second = await ctx.prepare(1); // signed with the certificate that is about to be replaced, not sent yet
  const device = () => ctx.repo.state.devices.sandbox;
  const oldToken = device().certificate; const oldKey = device().secrets.private_key; const oldCert = certOf(ctx); const oldSecret = ctx.zatca.state.productionSecret;
  const originalCsr = parseCsr(device().csr_pem);
  const head = () => JSON.parse(JSON.stringify(ctx.repo.state.heads.sandbox));
  const headBefore = head();
  const calls = ctx.zatca.calls.length;

  // 1. start: local only; the current certificate keeps signing
  const started = await ctx.s.startRenewal('sandbox', ACTOR);
  assert.deepEqual([started.renewal.started, started.renewal.identity.vat_number, started.renewal.identity.device_name, started.renewal.identity_matches_settings, started.status], [true, SETTINGS.vat_number, DEVICE.common_name, true, 'onboarded']);
  assert.equal(ctx.zatca.calls.length, calls, 'starting a renewal contacts nobody');
  assert.deepEqual([device().certificate, device().secrets.private_key, device().status], [oldToken, oldKey, 'onboarded']);
  const renewalCsr = parseCsr(device().renewal_csr_pem);
  assert.equal(verifyCsr(device().renewal_csr_pem), true);
  assert.deepEqual([renewalCsr.subject, renewalCsr.subjectAltName, renewalCsr.templateName], [originalCsr.subject, originalCsr.subjectAltName, originalCsr.templateName], 'the same device identity');
  assert.ok(!renewalCsr.publicKeyDer.equals(originalCsr.publicKeyDer), 'a new key');
  assert.ok(!JSON.stringify(started).includes('PRIVATE KEY'));
  const during = await ctx.prepare(2);
  assert.equal(verifySignedInvoice({ xml: rowOf(ctx, during.id).signed_xml, certificatePem: oldCert }).valid, true, 'documents are still signed with the current certificate');

  // 2. a wrong OTP changes nothing
  await rejectsWith(ctx.s.completeRenewal('sandbox', '000000', ACTOR), 'ZATCA_REFUSED', 502);
  assert.deepEqual([device().certificate, device().secrets.private_key, device().certificate_generation, !!device().renewal_csr_pem], [oldToken, oldKey, 1, true]);
  assert.match(device().last_error, /^Renewal: /);

  // 3. the owner's OTP: PATCH with the renewal CSR, authenticated with the certificate being replaced
  const headAtRenewal = head();
  const done = await ctx.s.completeRenewal('sandbox', OTP, ACTOR);
  const call = ctx.zatca.calls[ctx.zatca.calls.length - 1];
  assert.deepEqual([call.method, call.path, call.headers.otp, call.headers.authorization, Object.keys(call.body)], ['PATCH', '/production/csids', OTP, basicAuth(oldToken, oldSecret), ['csr']]);
  assert.match(done.certificate.subject, /SYNTHETIC RENEWED CSID 1/);
  assert.deepEqual([done.status, done.can_send, done.renewal.started, done.certificate_generation, done.last_error], ['onboarded', true, false, 2, null]);
  assert.notEqual(device().certificate, oldToken);
  assert.deepEqual([device().secrets.api_secret, device().secrets.renewal_private_key, device().renewal_csr_pem, device().secrets.private_key === oldKey], [ctx.zatca.state.productionSecret, undefined, null, false]);
  assert.ok(!JSON.stringify(ctx.repo.state.devices).includes(OTP), 'the OTP is not stored');
  assert.ok(!JSON.stringify(done).includes('PRIVATE KEY') && !JSON.stringify(done).includes(ctx.zatca.state.productionSecret));

  // 4. the old certificate is retired, the new one active, and the chain was not touched
  assert.deepEqual(head(), headAtRenewal, 'the renewal changed neither the counter nor the previous hash');
  assert.equal(headAtRenewal.last_icv, headBefore.last_icv + 1, '(one document was prepared during the renewal)');
  const history = await ctx.s.certificateHistory('sandbox');
  assert.deepEqual(history.map(h => [h.generation, h.status, h.origin, h.retired_reason, h.first_icv]), [[2, 'active', 'renewal', null, headAtRenewal.last_icv], [1, 'retired', 'onboarding', 'renewed', 6]]);
  assert.match(history[0].facts.subject, /RENEWED/); assert.ok(history[1].retired_at);
  assert.ok(!JSON.stringify(history).includes('PRIVATE KEY'));

  // 5. the next document continues the same chain, signed with the new certificate
  const next = await ctx.prepare(3);
  assert.deepEqual([next.icv, next.previous_hash], [headAtRenewal.last_icv + 1, headAtRenewal.last_hash]);
  const xml = rowOf(ctx, next.id).signed_xml;
  assert.equal(verifySignedInvoice({ xml, certificatePem: certOf(ctx) }).valid, true);
  assert.equal(verifySignedInvoice({ xml, certificatePem: oldCert }).valid, false, 'not the retired certificate');
  assertChain(ctx);
  const sent = await ctx.s.submit(next.id);
  assert.equal(sent.submission.status, 'accepted');
  assert.equal(documentCalls(ctx.zatca).pop().headers.authorization, basicAuth(device().certificate, ctx.zatca.state.productionSecret), 'sent with the new credentials');
  // 6. a document signed before the renewal keeps its bytes and is sent as it is
  const before = rowOf(ctx, second.id).signed_xml;
  assert.equal((await ctx.s.submit(second.id)).submission.status, 'accepted');
  assert.equal(rowOf(ctx, second.id).signed_xml, before);
  assert.equal(verifySignedInvoice({ xml: before, certificatePem: oldCert }).valid, true);
});

test('renewal is refused or undone cleanly: not onboarded, not started, a malformed OTP, a foreign or expired certificate, a certificate that changed meanwhile', async () => {
  const fresh = setup();
  await rejectsWith(fresh.s.startRenewal('sandbox', ACTOR), 'NOT_ONBOARDED', 409);
  await rejectsWith(fresh.s.startRenewal('staging', ACTOR), 'UNKNOWN_ENVIRONMENT', 400);

  const ctx = await onboarded(1);
  const device = () => ctx.repo.state.devices.sandbox;
  const token = device().certificate; const key = device().secrets.private_key;
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'NO_RENEWAL', 409);
  await rejectsWith(ctx.s.cancelRenewal('sandbox', ACTOR), 'NO_RENEWAL', 409);
  await ctx.s.startRenewal('sandbox', ACTOR);
  const calls = ctx.zatca.calls.length;
  for (const bad of ['', '12345', '1234567', 'abcdef']) await rejectsWith(ctx.s.completeRenewal('sandbox', bad, ACTOR), 'INVALID_OTP', 400);
  assert.equal(ctx.zatca.calls.length, calls, 'a malformed OTP never leaves the app');

  // a certificate for another key
  const stranger = generateKeyPair(); const ca = generateKeyPair();
  const { publicKeyDerOf } = require('./zatcaCrypto');
  ctx.zatca.script('/production/csids', { status: 200, body: { requestID: 1, binarySecurityToken: tokenOf(issueCertificate(publicKeyDerOf(stranger.privateKeyPem), ca.privateKeyPem)), secret: 'stranger-secret' } });
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'CSID_KEY_MISMATCH', 502);
  // an already expired certificate for the right key
  const renewalKey = device().secrets.renewal_private_key;
  ctx.zatca.script('/production/csids', { status: 200, body: { requestID: 2, binarySecurityToken: tokenOf(issueCertificate(publicKeyDerOf(renewalKey), ca.privateKeyPem, { notBefore: '2025-01-01T00:00:00Z', notAfter: '2026-01-01T00:00:00Z' })), secret: 'expired-secret' } });
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'INVALID_CSID', 502);
  // an answer without a certificate, and no answer at all
  ctx.zatca.script('/production/csids', { status: 200, body: { requestID: 3 } }, new TypeError('fetch failed'));
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'ZATCA_REFUSED', 502);
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'ZATCA_REFUSED', 502);
  assert.deepEqual([device().certificate, device().secrets.private_key, device().certificate_generation, ctx.repo.state.certificates.length], [token, key, 1, 1], 'after every refusal the current certificate is still the one in use');
  assert.ok(!JSON.stringify(device()).includes('stranger-secret') && !JSON.stringify(device()).includes('expired-secret'));

  // the certificate changed while ZATCA was answering: nothing is overwritten
  const replace = ctx.repo.replaceDeviceCertificate;
  ctx.repo.replaceDeviceCertificate = async (...args) => { device().certificate_generation += 1; return replace(...args); };
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'CERTIFICATE_CHANGED', 409);
  ctx.repo.replaceDeviceCertificate = replace;
  assert.equal(device().certificate, token);

  // cancel drops the pending key and CSR only
  const cancelled = await ctx.s.cancelRenewal('sandbox', ACTOR);
  assert.deepEqual([cancelled.renewal.started, device().renewal_csr_pem, device().secrets.renewal_private_key, device().certificate, cancelled.can_send], [false, null, undefined, token, true]);
  // starting onboarding again (new CSR, confirmed) also ends a renewal, and the chain is kept
  await ctx.s.startRenewal('sandbox', ACTOR);
  const head = { ...ctx.repo.state.heads.sandbox };
  const reset = await ctx.s.generateCsr('sandbox', { confirmReset: true }, ACTOR);
  assert.deepEqual([reset.status, reset.renewal.started, reset.certificate, device().renewal_csr_pem], ['csr_generated', false, null, null]);
  assert.deepEqual(ctx.repo.state.heads.sandbox, head, 'onboarding again does not reset the invoice chain');
  assert.deepEqual(ctx.repo.state.certificates.map(c => [c.status, c.retired_reason]), [['retired', 'removed']]);
});

test('renewal obeys the environment guards: production is refused while it is blocked, a test database never calls a ZATCA host', async () => {
  const ctx = await onboarded(1);
  ctx.repo.state.devices.production = JSON.parse(JSON.stringify(ctx.repo.state.devices.sandbox));
  ctx.repo.state.devices.production.environment = 'production';
  await ctx.s.startRenewal('production', ACTOR); // local, allowed
  const calls = ctx.zatca.calls.length;
  await rejectsWith(ctx.s.completeRenewal('production', OTP, ACTOR), 'PRODUCTION_DISABLED', 409);
  ctx.repo.state.config.production_enabled = true;
  const labelled = store.createZatcaStore({ repo: ctx.repo, api: createZatcaApi({ fetch: ctx.zatca.fetch }), now: () => new Date(T0), environmentLabel: 'ISOLATED TEST' });
  await rejectsWith(labelled.completeRenewal('production', OTP, ACTOR), 'PRODUCTION_DISABLED', 409);
  ctx.repo.state.config.production_enabled = false;
  ctx.repo.state.config.database_is_test = true; // a test database without a local stand-in
  await ctx.s.startRenewal('sandbox', ACTOR);
  await rejectsWith(ctx.s.completeRenewal('sandbox', OTP, ACTOR), 'TEST_DATABASE_NEEDS_STUB', 409);
  assert.equal(ctx.zatca.calls.length, calls, 'no request left the app');
  ctx.repo.state.config.test_api_base_url = 'http://127.0.0.1:54398';
  assert.equal((await ctx.s.completeRenewal('sandbox', OTP, ACTOR)).certificate_generation, 2);
  assert.match(ctx.zatca.calls[ctx.zatca.calls.length - 1].url, /^http:\/\/127\.0\.0\.1:54398\/production\/csids$/);
});

/* ---------- production never takes historical or test documents ---------- */

test('production refuses test data even when every other production condition is met: not prepared, not sent, not re-issued', async () => {
  const docs = [invoiceRow(1), invoiceRow(2), invoiceRow(3, { standard: true, plain: true })];
  const ctx = setup({ tables: tablesWith(...docs) });
  await onboard(ctx);
  const row = rowOf(ctx, (await ctx.s.prepareSubmission({ invoiceId: docs[0].invoice.id }, ACTOR)).submission.id);
  // Force everything open: the switch on, a real database, an unlabelled copy, an onboarded production device, production active.
  ctx.repo.state.devices.production = { ...JSON.parse(JSON.stringify(ctx.repo.state.devices.sandbox)), environment: 'production' };
  Object.assign(ctx.repo.state.config, { production_enabled: true, database_is_test: false, active_environment: 'production' });
  row.environment = 'production';
  assert.equal((await ctx.s.status()).production.issuing, true, 'nothing else blocks production in this test');
  const calls = ctx.zatca.calls.length;

  await assert.rejects(ctx.s.submit(row.id, { manual: true }), error => {
    assert.deepEqual([error.code, error.status, error.reasons.map(r => r.code)], ['TEST_DATA_IN_PRODUCTION', 409, ['TEST_DOCUMENT_NUMBER', 'PLACEHOLDER_SELLER_VAT', 'SYNTHETIC_SELLER_NAME']]);
    return true;
  });
  const due = await ctx.s.processDue();
  assert.deepEqual(due.results.map(r => [r.sent, r.reason]), [[false, 'TEST_DATA_IN_PRODUCTION']]);
  assert.deepEqual([row.status, row.attempt_count, ctx.zatca.calls.length], ['queued', 0, calls], 'nothing was sent and no attempt was counted');
  // the storage refuses on its own as well (the database trigger of v22)
  await rejectsWith(ctx.repo.claimSubmission(row.id, new Date(T0).toISOString(), 300), 'TEST_DATA_IN_PRODUCTION', 409);

  const head = { ...ctx.repo.state.heads.production };
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: docs[1].invoice.id }, ACTOR), 'TEST_DATA_IN_PRODUCTION', 409);
  // a seller without markers but a placeholder buyer VAT number is test data too
  ctx.repo.state.settings = { ...PLAIN_SETTINGS };
  await assert.rejects(ctx.s.prepareSubmission({ invoiceId: docs[2].invoice.id }, ACTOR), error => {
    assert.deepEqual([error.code, error.reasons.map(r => r.code)], ['TEST_DATA_IN_PRODUCTION', ['PLACEHOLDER_BUYER_VAT']]);
    return true;
  });
  assert.deepEqual(ctx.repo.state.heads.production, head, 'no production counter was taken');
  // a rejected production row of test data cannot be re-issued either
  ctx.repo.state.settings = { ...SETTINGS };
  row.status = 'rejected'; row.zatca_response = refusal(SELLER_FINDING).body;
  await rejectsWith(ctx.s.reissue(row.id, {}, ACTOR), 'TEST_DATA_IN_PRODUCTION', 409);
  assert.equal(ctx.zatca.calls.length, calls);
  assert.equal(ctx.repo.state.submissions.filter(s => s.environment === 'production').length, 1);
});

test('historical SmartLife documents are never eligible, in any environment, and compliance samples never go to reporting or clearance', async () => {
  const imported = invoiceRow(1, { source: 'smartlife', plain: true });
  const draft = invoiceRow(2, { plain: true }); draft.invoice.posted_at = null;
  const ctx = setup({ settings: PLAIN_SETTINGS, tables: tablesWith(imported, draft) });
  await onboard(ctx);
  const count = ctx.repo.state.submissions.length; const calls = ctx.zatca.calls.length;
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: imported.invoice.id }, ACTOR), 'NOT_NATIVE', 409);
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: draft.invoice.id }, ACTOR), 'NOT_POSTED', 409);
  const status = await ctx.s.documentStatus({ invoiceId: imported.invoice.id });
  assert.deepEqual([status.eligible, status.reason.code, status.prepared, status.submission], [false, 'NOT_NATIVE', false, null]);
  assert.ok(status.reason.en && status.reason.ar);
  assert.deepEqual([(await ctx.s.documentStatus({ invoiceId: draft.invoice.id })).reason.code], ['NOT_POSTED']);
  await rejectsWith(ctx.s.documentStatus({ invoiceId: '00000000-0000-4000-8000-00000000dead' }), 'NOT_FOUND', 404);
  // with production fully open the answer is the same: the document is refused before anything else is looked at
  ctx.repo.state.devices.production = { ...JSON.parse(JSON.stringify(ctx.repo.state.devices.sandbox)), environment: 'production' };
  Object.assign(ctx.repo.state.config, { production_enabled: true, active_environment: 'production' });
  await rejectsWith(ctx.s.prepareSubmission({ invoiceId: imported.invoice.id }, ACTOR), 'NOT_NATIVE', 409);
  assert.deepEqual([ctx.repo.state.submissions.length, ctx.zatca.calls.length, ctx.repo.state.heads.production.last_icv], [count, calls, 0]);
  // a compliance sample is only ever sent by the compliance check
  const sample = ctx.repo.state.submissions.find(s => s.mode === 'compliance');
  await rejectsWith(ctx.s.submit(sample.id, { manual: true }), 'COMPLIANCE_SAMPLE', 409);
  await rejectsWith(ctx.s.reissue(sample.id, { confirm: true }, ACTOR), 'COMPLIANCE_SAMPLE', 409);
  assert.equal((await ctx.s.submissionDetail(sample.id)).guidance, null);
});

/* ---------- the status of one document, and the history ---------- */

test('document status: not prepared, prepared with its place on the chain, deadline, last answer and next step', async () => {
  const ctx = await onboarded(2);
  const ref = { invoiceId: ctx.docs[0].invoice.id };
  let st = await ctx.s.documentStatus(ref);
  assert.deepEqual([st.environment, st.eligible, st.prepared, st.submission, st.chain, st.guidance.code, st.document.number, st.document.kind, st.document.standard], ['sandbox', true, false, null, null, 'not_prepared', ctx.docs[0].invoice.invoice_number, 'invoice', false]);
  assert.deepEqual([st.signing.can_sign, st.signing.can_send, st.signing.certificate.state], [true, true, 'ok']);

  const a = await ctx.prepare(0);
  st = await ctx.s.documentStatus(ref);
  assert.deepEqual([st.prepared, st.submission.id, st.submission.status, st.submission.icv, st.guidance.code], [true, a.id, 'queued', 7, 'send']);
  assert.deepEqual([st.chain.icv, st.chain.head_icv, st.chain.is_head, st.chain.linked, st.chain.previous.icv], [7, 7, true, true, 6]);
  assert.deepEqual([st.submission.deadline.overdue, st.submission.deadline.deadline_at], [false, '2026-12-11T06:00:00.000Z']);
  await ctx.prepare(1);
  st = await ctx.s.documentStatus(ref);
  assert.deepEqual([st.chain.icv, st.chain.head_icv, st.chain.is_head], [7, 8, false]);

  ctx.zatca.script(REPORTING, refusal(SELLER_FINDING));
  await ctx.s.submit(a.id);
  st = await ctx.s.documentStatus(ref);
  assert.deepEqual([st.submission.status, st.submission.http_status, st.submission.authority_status, st.submission.validation.errors[0].code, st.guidance.code, st.submission.deadline], ['rejected', 400, 'NOT_REPORTED', 'BR-KSA-37', 'correct_and_reissue', null]);
  const re = await ctx.s.reissue(a.id, {}, ACTOR);
  st = await ctx.s.documentStatus(ref);
  assert.deepEqual([st.submission.id, st.submission.revision, st.chain.icv, st.chain.linked, st.guidance.code, st.revisions.map(r => [r.revision, r.status])], [re.submission.id, 2, 9, true, 'send', [[1, 'rejected'], [2, 'queued']]]);
  await ctx.s.submit(re.submission.id);
  st = await ctx.s.documentStatus(ref);
  assert.deepEqual([st.submission.status, st.submission.authority_status, st.guidance.code, st.guidance.tone], ['accepted', 'REPORTED', 'done', 'success']);
  assert.ok(!/signed_xml|<Invoice|PRIVATE KEY|secret/i.test(JSON.stringify(st)), 'no XML, key or secret in the status');
  // a chain row whose previous hash is not its predecessor's hash is reported as not linked (never hidden)
  rowOf(ctx, re.submission.id).previous_hash = 'tampered';
  assert.equal((await ctx.s.documentStatus(ref)).chain.linked, false);
});

test('document status without a usable device says so instead of inventing a state', async () => {
  const doc = invoiceRow(1);
  const ctx = setup({ tables: tablesWith(doc) });
  const st = await ctx.s.documentStatus({ invoiceId: doc.invoice.id });
  assert.deepEqual([st.prepared, st.signing], [false, { can_sign: false, can_send: false, certificate: { state: 'none', days_left: null, valid_to: null } }]);
});

test('the history can be filtered by what needs a person, by kind of failure and by day', async () => {
  const ctx = await onboarded(4);
  const [a, b, c, d] = [await ctx.prepare(0), await ctx.prepare(1), await ctx.prepare(2), await ctx.prepare(3)];
  ctx.zatca.script(REPORTING, { status: 503, body: null }, { status: 401, body: null }, refusal(SELLER_FINDING));
  await ctx.s.submit(a.id); await ctx.s.submit(b.id); await ctx.s.submit(c.id); await ctx.s.submit(d.id);
  const list = async filters => (await ctx.s.listSubmissions({ mode: 'reporting', ...filters })).submissions.map(s => s.document_number).sort();
  assert.deepEqual(await list({ failure_kind: 'transport' }), [a.document_number]);
  assert.deepEqual(await list({ failure_kind: 'held' }), [b.document_number]);
  assert.deepEqual(await list({ failure_kind: 'nonsense' }), [a, b, c, d].map(x => x.document_number).sort());
  assert.deepEqual(await list({ status: 'rejected' }), [c.document_number]);
  assert.deepEqual(await list({ status: 'accepted' }), [d.document_number]);
  const today = new Date().toISOString().slice(0, 10);
  assert.equal((await list({ from: today, to: today })).length, 4);
  assert.deepEqual([await list({ from: '2099-01-01' }), await list({ to: '2000-01-01' })], [[], []]);
  assert.equal((await list({ from: 'not-a-date' })).length, 4);
  const steps = Object.fromEntries((await ctx.s.listSubmissions({ mode: 'reporting' })).submissions.map(s => [s.document_number, [s.next_step.code, s.next_step.actions.retry, s.next_step.actions.reissue]]));
  assert.deepEqual([steps[a.document_number], steps[b.document_number], steps[c.document_number], steps[d.document_number]],
    [['automatic_retry', true, false], ['held', true, false], ['correct_and_reissue', false, true], ['done', false, false]]);
  const samples = (await ctx.s.listSubmissions({ mode: 'compliance' })).submissions;
  assert.ok(samples.length === 6 && samples.every(s => !s.next_step.actions.retry && !s.next_step.actions.reissue), 'compliance samples offer no action');
});
