'use strict';

/* Test doubles for the ZATCA store tests (lib/zatcaStore.test.js). Nothing here is used by the app.
     memoryRepository  the storage interface of lib/zatcaStore.js held in memory; commit, claim, finish, re-issue and
                       the certificate history follow the same rules as the SQL of migrations v15 and v22 (those
                       are tested on a real Postgres in lib/zatca.db.test.js and lib/zatcaLifecycle.db.test.js)
     fakeZatca         a fetch that plays ZATCA's gateway: issues certificates for the CSR's key from a throwaway CA,
                       checks the Basic credentials, and answers document calls from a script
     fakeSb            the few Supabase query shapes lib/zatcaDocuments.js uses, over plain arrays
   Synthetic data only; no network. */

const crypto = require('crypto');
const { INITIAL_PIH } = require('./zatcaPhase2');
const { der, OID, derToPem, parseCsr, generateKeyPair, loadPrivateKey } = require('./zatcaCrypto');
const { loadZatcaDocument, ZatcaDocumentError } = require('./zatcaDocuments');
const { ZatcaStoreError } = require('./zatcaStore');
const { syntheticMarkersOfXml } = require('./zatcaLifecycle');

const SETTINGS = Object.freeze({
  company_name: 'SYNTHETIC TEST SELLER CO', vat_number: '399999999900003', cr_number: '1010010000',
  seller_street: 'SYNTHETIC TEST STREET', seller_building_number: '1234', seller_district: 'SYNTHETIC DISTRICT', seller_city: 'Riyadh',
  seller_postal_code: '12345', seller_country_code: 'SA',
});
/* A seller without any of the markers production refuses as test data (lib/zatcaLifecycle.js). Still invented: it
   exists so that the unit tests can show what happens when every production condition is met, against the fake
   gateway only. */
const PLAIN_SETTINGS = Object.freeze({ ...SETTINGS, company_name: 'Unit Fixture Trading Co', vat_number: '312345678900003', seller_street: 'Fixture Street', seller_district: 'Fixture District' });
const DEVICE = Object.freeze({
  common_name: 'TST-SYNTHETIC-UNIT-1', egs_solution_name: 'AFAccounting', egs_model: 'v1', egs_serial: 'SYNTHETIC-0001',
  organization_unit_name: 'Synthetic Branch', invoice_type: '1100', industry_business_category: 'Manufacturing',
});

/* ---------- a throwaway certificate authority ---------- */

const rdn = (oid, value) => der.set(der.seq(der.oid(oid), value));
/* X.509 certificate for a SubjectPublicKeyInfo, signed by caKeyPem. Not a ZATCA certificate. */
function issueCertificate(publicKeyDer, caKeyPem, { commonName = 'SYNTHETIC TEST DEVICE', serial = 4242n, notBefore = '2026-01-01T00:00:00Z', notAfter = '2031-01-01T00:00:00Z' } = {}) {
  const name = cn => der.seq(rdn(OID.countryName, der.printable('SA')), rdn(OID.organizationName, der.utf8('SYNTHETIC TEST ONLY')), rdn(OID.commonName, der.utf8(cn)));
  const algorithm = der.seq(der.oid(OID.ecdsaWithSha256));
  const tbs = der.seq(der.context(0, der.int(2)), der.int(serial), algorithm, name('SYNTHETIC TEST CA'), der.seq(der.utcTime(notBefore), der.utcTime(notAfter)), name(commonName), publicKeyDer);
  const cert = der.seq(tbs, algorithm, der.bitString(crypto.sign('sha256', tbs, loadPrivateKey(caKeyPem))));
  return derToPem(cert, 'CERTIFICATE');
}
/* ZATCA's binarySecurityToken: base64 of the certificate's base64 body. */
const tokenOf = pem => Buffer.from(pem.replace(/-----(BEGIN|END)[^-]*-----/g, '').replace(/\s+/g, ''), 'utf8').toString('base64');

/* ---------- fake ZATCA gateway ---------- */

function fakeZatca({ otp = '123456', notAfter } = {}) {
  const ca = generateKeyPair();
  const calls = [];
  const scripts = {}; // path -> queue of answers or functions
  const state = { complianceToken: null, productionToken: null, complianceSecret: 'synthetic-compliance-secret-1', productionSecret: 'synthetic-production-secret-2', csrKey: null, renewals: 0, renewalNotAfter: null };
  const answer = (status, body) => ({ status, text: async () => (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)) });
  const basic = (token, secret) => `Basic ${Buffer.from(`${token}:${secret}`).toString('base64')}`;
  const pass = extra => ({ validationResults: { infoMessages: [{ type: 'INFO', code: 'XSD_ZATCA_VALID', category: 'XSD validation', message: 'Complied with UBL 2.1 standards', status: 'PASS' }], warningMessages: [], errorMessages: [], status: 'PASS' }, ...extra });

  async function fetchImpl(url, init) {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/e-invoicing\/(developer-portal|simulation|core)/, '');
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), path, method: init.method || 'GET', headers, body });
    const queue = scripts[path];
    if (queue && queue.length) {
      const next = queue.shift();
      const result = typeof next === 'function' ? next({ headers, body }) : next;
      if (result instanceof Error) throw result;
      return answer(result.status, result.body);
    }
    if (path === '/compliance') {
      if (headers.otp !== otp) return answer(400, { errors: [{ code: 'Invalid-OTP', message: 'Provided OTP is invalid' }] });
      const csr = parseCsr(Buffer.from(body.csr, 'base64').toString('utf8'));
      state.csrKey = csr.publicKeyDer;
      state.complianceToken = tokenOf(issueCertificate(csr.publicKeyDer, ca.privateKeyPem, { commonName: 'SYNTHETIC COMPLIANCE CSID', serial: 1001n, notAfter }));
      return answer(200, { requestID: 7788990011223, dispositionMessage: 'ISSUED', binarySecurityToken: state.complianceToken, secret: state.complianceSecret });
    }
    if (path === '/compliance/invoices') {
      if (headers.authorization !== basic(state.complianceToken, state.complianceSecret)) return answer(401, { message: 'Unauthorized' });
      const standard = Buffer.from(body.invoice, 'base64').toString('utf8').includes('name="0100000"');
      return answer(200, pass(standard ? { clearanceStatus: 'CLEARED' } : { reportingStatus: 'REPORTED' }));
    }
    if (path === '/production/csids' && init.method === 'PATCH') { // renewal: a new CSR + OTP, authenticated with the certificate being replaced
      if (headers.authorization !== basic(state.productionToken, state.productionSecret)) return answer(401, { message: 'Unauthorized' });
      if (headers.otp !== otp) return answer(400, { errors: [{ code: 'Invalid-OTP', message: 'Provided OTP is invalid' }] });
      const csr = parseCsr(Buffer.from(body.csr, 'base64').toString('utf8'));
      state.renewals += 1;
      state.csrKey = csr.publicKeyDer;
      state.productionToken = tokenOf(issueCertificate(csr.publicKeyDer, ca.privateKeyPem, { commonName: `SYNTHETIC RENEWED CSID ${state.renewals}`, serial: BigInt(3003 + state.renewals), notAfter: state.renewalNotAfter || notAfter }));
      state.productionSecret = `synthetic-production-secret-renewed-${state.renewals}`;
      return answer(200, { requestID: 5550000 + state.renewals, dispositionMessage: 'ISSUED', binarySecurityToken: state.productionToken, secret: state.productionSecret });
    }
    if (path === '/production/csids') {
      if (headers.authorization !== basic(state.complianceToken, state.complianceSecret)) return answer(401, { message: 'Unauthorized' });
      state.productionToken = tokenOf(issueCertificate(state.csrKey, ca.privateKeyPem, { commonName: 'SYNTHETIC PRODUCTION CSID', serial: 2002n, notAfter }));
      return answer(200, { requestID: 9876543210, dispositionMessage: 'ISSUED', binarySecurityToken: state.productionToken, secret: state.productionSecret });
    }
    if (path === '/invoices/reporting/single' || path === '/invoices/clearance/single') {
      if (headers.authorization !== basic(state.productionToken, state.productionSecret)) return answer(401, { message: 'Unauthorized' });
      return path.includes('clearance')
        ? answer(200, pass({ clearanceStatus: 'CLEARED', clearedInvoice: body.invoice }))
        : answer(200, pass({ reportingStatus: 'REPORTED' }));
    }
    return answer(404, { message: 'not found' });
  }
  return { fetch: fetchImpl, calls, state, script: (path, ...answers) => { (scripts[path] = scripts[path] || []).push(...answers); }, pass };
}

/* ---------- fake Supabase reads for lib/zatcaDocuments.js ---------- */

function fakeSb(tables) {
  return {
    from(name) {
      const filters = [];
      const builder = {
        select() { return builder; },
        eq(column, value) { filters.push(row => String(row[column]) === String(value)); return builder; },
        order() { return builder; },
        limit() { return builder; },
        rows() { return (tables[name] || []).filter(row => filters.every(f => f(row))); },
        maybeSingle() { return Promise.resolve({ data: builder.rows()[0] || null, error: null }); },
        then(resolve, reject) { return Promise.resolve({ data: builder.rows(), error: null }).then(resolve, reject); },
      };
      return builder;
    },
  };
}

/* ---------- in-memory storage ---------- */

function memoryRepository({ settings = SETTINGS, tables = {} } = {}) {
  const state = {
    config: { active_environment: 'sandbox', production_enabled: false, database_is_test: false, test_api_base_url: null },
    devices: {}, submissions: [], events: [], certificates: [], settings,
    heads: Object.fromEntries(['sandbox', 'simulation', 'production'].map(e => [e, { last_icv: 0, last_hash: INITIAL_PIH }])),
  };
  const clone = v => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)));
  const tick = () => new Promise(resolve => setImmediate(resolve)); // every call is asynchronous, like a database round trip
  const productionOpen = () => state.config.production_enabled && !state.config.database_is_test;
  // acc_settings is read from the state on every query, so a test can change Settings after the storage was made.
  const sb = fakeSb(Object.defineProperty({ ...tables }, 'acc_settings', { get: () => [state.settings], enumerable: true }));
  const revisionsOf = (environment, rootKey) => state.submissions.filter(s => s.environment === environment && s.root_key === rootKey).sort((a, b) => a.revision - b.revision);
  /* One stored row plus its "prepared" log entry (the after-insert trigger of v22). */
  function insertRow(fields) {
    const row = { id: crypto.randomUUID(), ...fields, status: 'queued', failure_kind: null, attempt_count: 0, next_attempt_at: null, last_attempt_at: null, last_error: null,
      http_status: null, zatca_response: null, cleared_xml: null, created_at: new Date().toISOString(), completed_at: null };
    state.submissions.push(row);
    state.events.push({ id: state.events.length + 1, submission_id: row.id, event: 'prepared', detail: `Counter ${row.icv}.`, created_at: row.created_at });
    return row;
  }
  /* The certificate trigger of v22: a changed certificate retires the old one, records the new one with the chain
     position it starts at, and ends any renewal in progress. The chain head is only read. */
  function certificateChanged(environment, before, after) {
    if ((before.certificate || null) === (after.certificate || null)) { after.certificate_generation = before.certificate_generation || 0; return; }
    after.certificate_generation = (before.certificate_generation || 0) + 1;
    for (const c of state.certificates) if (c.environment === environment && c.status === 'active') Object.assign(c, { status: 'retired', retired_at: new Date().toISOString(), retired_reason: after.certificate ? 'renewed' : 'removed' });
    if (after.certificate) {
      state.certificates.push({ id: crypto.randomUUID(), environment, generation: after.certificate_generation, certificate: after.certificate, request_id: after.certificate_request_id || null,
        valid_to: after.certificate_expires_at || null, status: 'active', origin: before.certificate ? 'renewal' : 'onboarding', first_icv: state.heads[environment].last_icv, activated_at: new Date().toISOString(), retired_at: null, retired_reason: null });
      Object.assign(after, { renewal_csr_pem: null, renewal_requested_at: null, renewal_requested_by: null });
    }
  }
  const repo = {
    state,
    async checkSale() { return null; },
    async getConfig() { await tick(); return clone(state.config); },
    async setActiveEnvironment(environment) {
      await tick();
      if (environment === 'production' && !state.config.production_enabled) throw new ZatcaStoreError(503, 'STORAGE_UNAVAILABLE', 'check constraint');
      state.config.active_environment = environment;
    },
    async getSettings() { await tick(); return clone(state.settings); },
    async getDevice(environment) { await tick(); return clone(state.devices[environment]) || null; },
    async saveDevice(environment, patch, secrets) {
      await tick();
      const current = state.devices[environment] || { environment, status: 'not_configured', device_fields: {}, secrets: {}, certificate_generation: 0 };
      const next = { ...current, ...clone(patch), secrets: secrets === undefined ? current.secrets : clone(secrets), updated_at: new Date().toISOString() };
      certificateChanged(environment, current, next);
      state.devices[environment] = next;
    },
    async replaceDeviceCertificate(environment, generation, patch, secrets) {
      await tick();
      const current = state.devices[environment];
      if (!current || Number(current.certificate_generation || 0) !== Number(generation)) return false;
      const next = { ...current, ...clone(patch), secrets: clone(secrets), updated_at: new Date().toISOString() };
      certificateChanged(environment, current, next);
      state.devices[environment] = next;
      return true;
    },
    async listCertificates(environment) { await tick(); return clone(state.certificates.filter(c => c.environment === environment).sort((a, b) => b.generation - a.generation)); },
    async loadDocument(ref) {
      try { return await loadZatcaDocument(sb, ref); }
      catch (error) { if (error instanceof ZatcaDocumentError) throw new ZatcaStoreError(error.status, error.code, error.message); throw error; }
    },
    async getChainHead(environment) { await tick(); return clone(state.heads[environment]); },
    async findSubmission(environment, key) { await tick(); return clone(state.submissions.find(s => s.environment === environment && s.document_key === key)) || null; },
    async findLatestSubmission(environment, rootKey) { await tick(); return clone(revisionsOf(environment, rootKey).pop()) || null; },
    async listRevisions(environment, rootKey) { await tick(); return clone(revisionsOf(environment, rootKey)); },
    async listSuccessors(ids) { await tick(); return clone(state.submissions.filter(s => s.supersedes_id && ids.includes(s.supersedes_id))); },
    async getByIcv(environment, icv) { await tick(); return clone(state.submissions.find(s => s.environment === environment && Number(s.icv) === Number(icv))) || null; },
    async listEvents(submissionId) { await tick(); return clone(state.events.filter(e => e.submission_id === submissionId)); },
    async reissueSubmission(p) {
      await tick();
      // No await from here to the return: this block is the locked section of acc_zatca_reissue_submission.
      const old = state.submissions.find(s => s.id === p.supersedes_id);
      if (!old) throw new ZatcaStoreError(409, 'NOT_REISSUABLE', 'This document cannot be re-issued.');
      if (old.environment === 'production' && !productionOpen()) throw new ZatcaStoreError(409, 'PRODUCTION_DISABLED', 'ZATCA production is off in the database. Nothing was sent.');
      if (old.mode === 'compliance') throw new ZatcaStoreError(409, 'NOT_REISSUABLE', 'This document cannot be re-issued.');
      const head = state.heads[old.environment];
      const existing = state.submissions.find(s => s.supersedes_id === old.id);
      if (existing) return { outcome: 'exists', submission: clone(existing) };
      if (old.status !== 'rejected') return { outcome: 'not_rejected', status: old.status };
      if (p.icv !== head.last_icv + 1 || p.previous_hash !== head.last_hash) return { outcome: 'chain_moved', last_icv: head.last_icv, last_hash: head.last_hash };
      const revision = (old.revision || 1) + 1;
      const row = insertRow({ ...clone(p), environment: old.environment, document_type: old.document_type, document_key: `${old.root_key}#r${revision}`, root_key: old.root_key, revision,
        supersedes_id: old.id, invoice_id: old.invoice_id, note_id: old.note_id, document_number: old.document_number });
      head.last_icv = row.icv; head.last_hash = row.invoice_hash;
      state.events.push({ id: state.events.length + 1, submission_id: old.id, event: 'reissued', detail: `Replaced by revision ${revision} with counter ${row.icv}.`, created_at: new Date().toISOString() });
      return { outcome: 'created', submission: clone(row) };
    },
    async commitSubmission(p) {
      await tick();
      // From here to the return nothing awaits: this block is the row-locked section of acc_zatca_commit_submission.
      if (p.environment === 'production' && !productionOpen()) throw new ZatcaStoreError(409, 'PRODUCTION_DISABLED', 'ZATCA production is off in the database. Nothing was sent.');
      const head = state.heads[p.environment];
      const existing = state.submissions.find(s => s.environment === p.environment && s.document_key === p.document_key);
      if (existing) return { outcome: 'exists', submission: clone(existing) };
      if (p.icv !== head.last_icv + 1 || p.previous_hash !== head.last_hash) return { outcome: 'chain_moved', last_icv: head.last_icv, last_hash: head.last_hash };
      const row = insertRow({ ...clone(p), root_key: p.document_key, revision: 1, supersedes_id: null });
      head.last_icv = row.icv; head.last_hash = row.invoice_hash;
      return { outcome: 'created', submission: clone(row) };
    },
    async getSubmission(id) { await tick(); return clone(state.submissions.find(s => s.id === id)) || null; },
    async claimSubmission(id, at, staleSeconds) {
      await tick();
      const row = state.submissions.find(s => s.id === id);
      if (!row) return null;
      if (row.environment === 'production' && !productionOpen()) throw new ZatcaStoreError(409, 'PRODUCTION_DISABLED', 'ZATCA production is off in the database. Nothing was sent.');
      const stale = row.status === 'submitted' && row.last_attempt_at && Date.parse(row.last_attempt_at) < Date.parse(at) - staleSeconds * 1000;
      if (row.status === 'queued' || row.status === 'failed' || stale) {
        // v22: a production document that carries a test marker can never be taken for sending
        if (row.environment === 'production' && row.mode !== 'compliance' && syntheticMarkersOfXml(row.document_number, row.signed_xml).length) {
          throw new ZatcaStoreError(409, 'TEST_DATA_IN_PRODUCTION', 'The database refused this document for ZATCA production: it carries a test marker. Nothing was sent.');
        }
        Object.assign(row, { status: 'submitted', failure_kind: null, attempt_count: row.attempt_count + 1, last_attempt_at: at, next_attempt_at: null });
        return { claimed: true, submission: clone(row) };
      }
      return { claimed: false, status: row.status };
    },
    async finishSubmission(id, attemptCount, patch, log = {}) {
      await tick();
      const row = state.submissions.find(s => s.id === id && s.status === 'submitted' && s.attempt_count === attemptCount);
      if (!row) return null;
      const failed = patch.status === 'failed';
      const kind = failed ? patch.failure_kind || null : null;
      Object.assign(row, clone(patch), { failure_kind: kind, next_attempt_at: failed && kind === 'transport' ? patch.next_attempt_at || null : null });
      state.events.push({ id: state.events.length + 1, submission_id: row.id, event: 'attempt', attempt: row.attempt_count, outcome: row.status, failure_kind: kind, http_status: row.http_status ?? null,
        authority_status: log.authority_status || null, messages: clone(log.messages || []), detail: row.last_error || null, created_at: new Date().toISOString() });
      const { signed_xml, cleared_xml, ...rest } = row;
      return clone(rest);
    },
    async noteSubmission(id, patch) {
      await tick();
      const row = state.submissions.find(s => s.id === id && ['queued', 'failed'].includes(s.status));
      if (!row) return null;
      Object.assign(row, clone(patch));
      return clone(row);
    },
    async listDue(environment, at, maxAttempts, limit) {
      await tick();
      return clone(state.submissions.filter(s => s.environment === environment && s.mode !== 'compliance' && s.attempt_count < maxAttempts
        && (s.status === 'queued' || (s.status === 'failed' && s.next_attempt_at && Date.parse(s.next_attempt_at) <= Date.parse(at)))).slice(0, limit));
    },
    async listOpenReporting(environment) {
      await tick();
      return clone(state.submissions.filter(s => s.environment === environment && s.mode === 'reporting' && ['queued', 'failed', 'submitted'].includes(s.status)));
    },
    async listSubmissions(f) {
      await tick();
      const rows = state.submissions.filter(s => ['environment', 'status', 'mode', 'document_type', 'failure_kind'].every(k => !f[k] || s[k] === f[k]) && (!f.q || s.document_number.toLowerCase().includes(f.q.toLowerCase()))
        && (!f.from || s.created_at >= `${f.from}T00:00:00Z`) && (!f.to || s.created_at <= `${f.to}T23:59:59.999Z`));
      return { rows: clone(rows.slice().reverse().slice(f.offset, f.offset + f.limit)), total: rows.length };
    },
    async listForInvoice(invoiceId) { await tick(); return clone(state.submissions.filter(s => s.invoice_id === invoiceId)); },
    async countByStatus(environment) {
      await tick();
      const counts = { queued: 0, submitted: 0, accepted: 0, accepted_with_warnings: 0, rejected: 0, failed: 0 };
      for (const s of state.submissions) if (s.environment === environment && s.mode !== 'compliance') counts[s.status]++;
      return counts;
    },
  };
  return repo;
}

/* ---------- synthetic native documents ---------- */

const money = c => (c / 100).toFixed(2);
function invoiceRow(n, { standard = false, postedAt = '2026-12-10T06:00:00Z', source = 'native', reversed = false, plain = false } = {}) {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    invoice: {
      id, invoice_number: plain ? `INV-2026-${String(n).padStart(5, '0')}` : `INV-SYN-${String(n).padStart(5, '0')}`, invoice_date: postedAt.slice(0, 10), posted_at: postedAt, source, status: reversed ? 'Reversed' : 'Posted',
      reversed_at: reversed ? '2026-12-10T07:00:00Z' : null, reversal_reason: reversed ? 'SYNTHETIC: returned in full' : null, credit_note_number: reversed ? `CN-SYN-${String(n).padStart(5, '0')}` : null,
      customer_name: standard ? 'SYNTHETIC BUYER TRADING CO' : 'SYNTHETIC WALK-IN CUSTOMER', customer_vat_number: standard ? '311111111111113' : null,
      customer_street: standard ? 'SYNTHETIC BUYER ROAD' : null, customer_building_number: standard ? '4321' : null, customer_district: standard ? 'SYNTHETIC BUYER DISTRICT' : null,
      customer_city: standard ? 'Jeddah' : null, customer_postal_code: standard ? '21451' : null, customer_country_code: 'SA',
      customer_additional_street: null, customer_plot_identification: null, subtotal: '200.00', tax_amount: '30.00', total_amount: '230.00',
    },
    lines: [{ invoice_id: id, description: 'SYNTHETIC panel', qty: '2', unit_price: '100.00', tax_rate: '15', line_gross: money(20000), line_discount: money(0), line_net: money(20000), line_tax: money(3000), sort_order: 1 }],
  };
}
function noteRow(n, invoice, type) {
  return {
    id: `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`, doc_type: 'invoice', invoice_id: invoice.id, note_type: type,
    note_number: `${type === 'debit' ? 'DN' : 'CN'}-SYN-${String(n).padStart(5, '0')}`, note_date: '2026-12-10', reason: 'SYNTHETIC: adjustment', created_at: '2026-12-10T08:00:00Z',
    subtotal: '50.00', tax_amount: '7.50', total_amount: '57.50',
    acc_adjustment_note_lines: [{ description: 'SYNTHETIC adjustment line', qty: '1', unit_price: '50.00', tax_rate: '15', line_gross: '50.00', line_discount: '0.00', line_net: '50.00', line_tax: '7.50', sort_order: 1 }],
  };
}

module.exports = { SETTINGS, PLAIN_SETTINGS, DEVICE, issueCertificate, tokenOf, fakeZatca, fakeSb, memoryRepository, invoiceRow, noteRow };
