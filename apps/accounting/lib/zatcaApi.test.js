'use strict';

/* ZATCA gateway client: which host an environment may reach, the request each call makes, and how answers are read.
   Fake fetch only. Run: node --test lib/zatcaApi.test.js */

const test = require('node:test');
const assert = require('node:assert/strict');

const api = require('./zatcaApi');
const { supabaseRepository } = require('./zatcaStore');

const answer = (status, body) => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const code = (fn, expected) => assert.throws(fn, error => { assert.equal(error.code, expected); return true; });

test('each environment has its own gateway; production is never the stub', () => {
  assert.equal(api.resolveBaseUrl('sandbox').baseUrl, 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal');
  assert.equal(api.resolveBaseUrl('simulation').baseUrl, 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation');
  assert.equal(api.resolveBaseUrl('production').baseUrl, 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core');
  code(() => api.resolveBaseUrl('live'), 'UNKNOWN_ENVIRONMENT');
  code(() => api.resolveBaseUrl('production', { databaseIsTest: true }), 'TEST_DATABASE');
  code(() => api.resolveBaseUrl('production', { stubBaseUrl: 'http://127.0.0.1:1' }), 'TEST_DATABASE');
});

test('a test database reaches only a loopback stand-in; a stand-in is refused elsewhere', () => {
  code(() => api.resolveBaseUrl('sandbox', { databaseIsTest: true }), 'TEST_DATABASE_NEEDS_STUB');
  for (const url of ['https://127.0.0.1:9', 'http://127.0.0.1.example.com', 'http://example.com', 'http://127.0.0.1:9@gw-fatoora.zatca.gov.sa', 'http://10.0.0.5:8080', 'http://localhost.example.com/x']) {
    code(() => api.resolveBaseUrl('sandbox', { databaseIsTest: true, stubBaseUrl: url }), 'STUB_NOT_LOOPBACK');
  }
  assert.deepEqual(api.resolveBaseUrl('simulation', { databaseIsTest: true, stubBaseUrl: 'http://127.0.0.1:54398/zatca/' }),
    { baseUrl: 'http://127.0.0.1:54398/zatca', stub: true, timeoutMs: api.STUB_TIMEOUT_MS });
  assert.equal(api.resolveBaseUrl('sandbox', { databaseIsTest: true, stubBaseUrl: 'http://localhost:8080' }).stub, true);
  assert.equal(api.resolveBaseUrl('sandbox', { databaseIsTest: true, stubBaseUrl: 'http://[::1]:8080' }).stub, true);
  code(() => api.resolveBaseUrl('sandbox', { databaseIsTest: false, stubBaseUrl: 'http://127.0.0.1:54398' }), 'STUB_OUTSIDE_TEST');
});

test('every call is a JSON POST with the version headers; credentials and the OTP travel in headers only', async () => {
  const calls = [];
  const client = api.createZatcaApi({ fetch: async (url, init) => { calls.push({ url, init }); return answer(200, { ok: true }); } });
  const target = { baseUrl: 'http://127.0.0.1:1/base', timeoutMs: 1000 };
  const doc = { invoiceHash: 'HASH=', uuid: '00000000-0000-4000-8000-000000000001', signedXml: '<Invoice>ع</Invoice>' };
  await client.complianceCsid(target, { csrBase64: 'Q1NS', otp: '123456' });
  await client.complianceInvoice(target, { token: 'TOKEN', secret: 'SECRET', ...doc });
  await client.productionCsid(target, { token: 'TOKEN', secret: 'SECRET', complianceRequestId: 42 });
  await client.reportInvoice(target, { token: 'TOKEN', secret: 'SECRET', ...doc });
  await client.clearInvoice(target, { token: 'TOKEN', secret: 'SECRET', ...doc });
  assert.deepEqual(calls.map(c => c.url.replace(target.baseUrl, '')), ['/compliance', '/compliance/invoices', '/production/csids', '/invoices/reporting/single', '/invoices/clearance/single']);
  for (const c of calls) {
    assert.equal(c.init.method, 'POST');
    assert.deepEqual([c.init.headers['Accept-Version'], c.init.headers['Accept-Language'], c.init.headers['Content-Type']], ['V2', 'en', 'application/json']);
    assert.equal(c.init.redirect, 'manual');
  }
  assert.deepEqual([calls[0].init.headers.OTP, calls[0].init.headers.Authorization, calls[0].init.body], ['123456', undefined, '{"csr":"Q1NS"}']);
  const basic = `Basic ${Buffer.from('TOKEN:SECRET').toString('base64')}`;
  for (const c of calls.slice(1)) { assert.equal(c.init.headers.Authorization, basic); assert.ok(!c.init.body.includes('SECRET')); }
  assert.equal(calls[2].init.body, '{"compliance_request_id":"42"}');
  assert.deepEqual(JSON.parse(calls[3].init.body), { invoiceHash: 'HASH=', uuid: doc.uuid, invoice: Buffer.from(doc.signedXml, 'utf8').toString('base64') });
  assert.deepEqual([calls[1].init.headers['Clearance-Status'], calls[3].init.headers['Clearance-Status'], calls[4].init.headers['Clearance-Status']], [undefined, '0', '1']);
});

test('answers come back as data: JSON, non-JSON, a network fault and a timeout', async () => {
  const target = { baseUrl: 'http://127.0.0.1:1', timeoutMs: 40 };
  const doc = { token: 't', secret: 's', invoiceHash: 'h', uuid: 'u', signedXml: '<x/>' };
  let client = api.createZatcaApi({ fetch: async () => answer(500, '<html>Bad gateway</html>') });
  assert.deepEqual(await client.reportInvoice(target, doc), { status: 500, body: null, nonJson: true });
  client = api.createZatcaApi({ fetch: async () => { throw new TypeError('fetch failed'); } });
  assert.deepEqual(await client.reportInvoice(target, doc), { status: 0, body: null, networkError: 'network' });
  client = api.createZatcaApi({ fetch: (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))) });
  const started = Date.now();
  assert.deepEqual(await client.reportInvoice(target, doc), { status: 0, body: null, networkError: 'timeout' });
  assert.ok(Date.now() - started < 2000, 'the time limit aborts the call');
  assert.throws(() => api.createZatcaApi({}), error => error.code === 'NO_FETCH');
});

test('answers are classified: 200, 202, 400, 401, 5xx, redirects and silence', () => {
  const pass = { validationResults: { status: 'PASS', errorMessages: [], warningMessages: [] }, reportingStatus: 'REPORTED' };
  const c = (mode, res) => api.classifySubmissionResponse(mode, res);
  assert.deepEqual([c('reporting', { status: 200, body: pass }).status, c('reporting', { status: 200, body: pass }).retry], ['accepted', false]);
  assert.equal(c('reporting', { status: 202, body: pass }).status, 'accepted_with_warnings');
  assert.equal(c('reporting', { status: 200, body: { validationResults: { status: 'WARNING', warningMessages: [{ code: 'W1' }] } } }).status, 'accepted_with_warnings');
  const rejected = c('reporting', { status: 400, body: { validationResults: { status: 'ERROR', errorMessages: [{ code: 'BR-KSA-37', message: 'm' }] } } });
  assert.deepEqual([rejected.status, rejected.retry, rejected.error], ['rejected', false, 'ZATCA rejected the document: BR-KSA-37']);
  for (const status of [401, 403, 404, 409, 413, 429, 303, 500, 502, 503]) {
    const r = c('clearance', { status, body: null });
    assert.deepEqual([r.status, r.retry, r.httpStatus], ['failed', true, status], `HTTP ${status}`);
  }
  assert.deepEqual([c('reporting', { status: 0, networkError: 'timeout' }).error, c('reporting', { status: 0, networkError: 'network' }).error, c('reporting', null).status],
    ['No answer from ZATCA before the time limit.', 'ZATCA could not be reached.', 'failed']);
});

test('a cleared document is taken out of the stored answer; secrets never are stored', () => {
  const xml = '<Invoice>cleared</Invoice>';
  const cleared = api.classifySubmissionResponse('clearance', { status: 200, body: { clearanceStatus: 'CLEARED', clearedInvoice: Buffer.from(xml).toString('base64'), validationResults: { status: 'PASS' } } });
  assert.deepEqual([cleared.status, cleared.clearedXml, cleared.response.clearedInvoice, cleared.error], ['accepted', xml, undefined, null]);
  const missing = api.classifySubmissionResponse('clearance', { status: 200, body: { clearanceStatus: 'CLEARED' } });
  assert.deepEqual([missing.status, missing.clearedXml, missing.error], ['accepted', null, 'ZATCA accepted the document but returned no cleared XML.']);
  assert.deepEqual(api.storableResponse({ requestID: 1, secret: 'S', binarySecurityToken: 'T', clearedInvoice: 'X' }), { requestID: 1 });
  assert.equal(api.storableResponse('text'), null);
});

test('a refusal is described without echoing credentials', () => {
  assert.equal(api.describeRefusal({ status: 400, body: { errors: [{ code: 'Invalid-OTP', message: 'Provided OTP is invalid' }] } }), 'ZATCA answered 400. Invalid-OTP: Provided OTP is invalid');
  assert.equal(api.describeRefusal({ status: 500, body: null }), 'ZATCA answered 500.');
  assert.equal(api.describeRefusal({ status: 0, networkError: 'timeout' }), 'No answer from ZATCA before the time limit.');
  assert.deepEqual(api.validationSummary({ validationResults: { status: 'ERROR', errorMessages: [{ code: 'A', category: 'c', message: 'm' }], warningMessages: [{ code: 'W' }] } }),
    { status: 'ERROR', errors: [{ code: 'A', category: 'c', message: 'm' }], warnings: [{ code: 'W', category: '', message: '' }], info: [] });
});

test('device secrets are written to storage only as ciphertext and read back decrypted', async t => {
  // Local runs and CI use an ephemeral key, even if the parent has a key configured.
  const previous = process.env.ZATCA_ENCRYPTION_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.ZATCA_ENCRYPTION_KEY;
    else process.env.ZATCA_ENCRYPTION_KEY = previous;
  });
  process.env.ZATCA_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('hex');
  const written = [];
  let stored = null;
  const sb = { from: table => {
    const builder = {
      select: () => builder, eq: () => builder,
      maybeSingle: async () => ({ data: stored, error: null }),
      insert: async row => { written.push({ table, row }); stored = row; return { error: null }; },
      update: row => ({ eq: async () => { written.push({ table, row }); stored = { ...stored, ...row }; return { error: null }; } }),
    };
    return builder;
  } };
  const repo = supabaseRepository(sb);
  const secrets = { private_key: '-----BEGIN PRIVATE KEY-----\nSYNTHETICKEYBODY\n-----END PRIVATE KEY-----\n', api_secret: 'synthetic-api-secret' };
  await repo.saveDevice('sandbox', { status: 'csr_generated' }, secrets, null);
  await repo.saveDevice('sandbox', { last_error: 'x' }, undefined, null); // keeps the stored secrets
  const text = JSON.stringify(written);
  assert.ok(!text.includes('SYNTHETICKEYBODY') && !text.includes('synthetic-api-secret'), 'no plaintext secret reaches storage');
  assert.deepEqual(Object.keys(written[0].row).filter(k => k.startsWith('secret_')).sort(), ['secret_ciphertext', 'secret_iv', 'secret_tag']);
  assert.equal(Object.keys(written[1].row).some(k => k.startsWith('secret_')), false);
  const device = await repo.getDevice('sandbox');
  assert.deepEqual(device.secrets, secrets);
  assert.equal(device.secret_ciphertext, undefined);
  assert.ok(written[0].row.secret_ciphertext.startsWith('v1.'));
  assert.equal(Buffer.from(written[0].row.secret_iv, 'base64').length, 12);
  assert.equal(Buffer.from(written[0].row.secret_tag, 'base64').length, 16);
});

test('missing production EGS key blocks both secret storage and decryption', async t => {
  const previous = process.env.ZATCA_ENCRYPTION_KEY;
  t.after(() => {
    if (previous === undefined) delete process.env.ZATCA_ENCRYPTION_KEY;
    else process.env.ZATCA_ENCRYPTION_KEY = previous;
  });
  delete process.env.ZATCA_ENCRYPTION_KEY;
  let writes = 0;
  const query = {
    select: () => query, eq: () => query,
    maybeSingle: async () => ({ data: { environment: 'production', secret_ciphertext: 'fixture' } }),
    insert: () => { writes++; }, update: () => { writes++; },
  };
  const repo = supabaseRepository({ from: () => query });
  await assert.rejects(repo.saveDevice('production', {}, { api_secret: 'fixture' }, null), /encryption configuration unavailable/);
  assert.equal(writes, 0);
  await assert.rejects(repo.getDevice('production'), /encryption configuration unavailable/);
});
