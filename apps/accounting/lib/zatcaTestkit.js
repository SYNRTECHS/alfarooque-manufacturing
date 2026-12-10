'use strict';

/* Test doubles for the ZATCA store tests (lib/zatcaStore.test.js). Nothing here is used by the app.
     memoryRepository  the storage interface of lib/zatcaStore.js held in memory; commit and claim follow the same
                       rules as the SQL functions of migration v15 (those are tested on a real Postgres in
                       lib/zatca.db.test.js)
     fakeZatca         a fetch that plays ZATCA's gateway: issues certificates for the CSR's key from a throwaway CA,
                       checks the Basic credentials, and answers document calls from a script
     fakeSb            the few Supabase query shapes lib/zatcaDocuments.js uses, over plain arrays
   Synthetic data only; no network. */

const crypto = require('crypto');
const { INITIAL_PIH } = require('./zatcaPhase2');
const { der, OID, derToPem, parseCsr, generateKeyPair, loadPrivateKey } = require('./zatcaCrypto');
const { loadZatcaDocument, ZatcaDocumentError } = require('./zatcaDocuments');
const { ZatcaStoreError } = require('./zatcaStore');

const SETTINGS = Object.freeze({
  company_name: 'SYNTHETIC TEST SELLER CO', vat_number: '399999999900003', cr_number: '1010010000',
  seller_street: 'SYNTHETIC TEST STREET', seller_building_number: '1234', seller_district: 'SYNTHETIC DISTRICT', seller_city: 'Riyadh',
  seller_postal_code: '12345', seller_country_code: 'SA',
});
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
  const state = { complianceToken: null, productionToken: null, complianceSecret: 'synthetic-compliance-secret-1', productionSecret: 'synthetic-production-secret-2', csrKey: null };
  const answer = (status, body) => ({ status, text: async () => (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)) });
  const basic = (token, secret) => `Basic ${Buffer.from(`${token}:${secret}`).toString('base64')}`;
  const pass = extra => ({ validationResults: { infoMessages: [{ type: 'INFO', code: 'XSD_ZATCA_VALID', category: 'XSD validation', message: 'Complied with UBL 2.1 standards', status: 'PASS' }], warningMessages: [], errorMessages: [], status: 'PASS' }, ...extra });

  async function fetchImpl(url, init) {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').replace(/^\/e-invoicing\/(developer-portal|simulation|core)/, '');
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), path, headers, body });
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
    devices: {}, submissions: [], settings,
    heads: Object.fromEntries(['sandbox', 'simulation', 'production'].map(e => [e, { last_icv: 0, last_hash: INITIAL_PIH }])),
  };
  const clone = v => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)));
  const tick = () => new Promise(resolve => setImmediate(resolve)); // every call is asynchronous, like a database round trip
  const productionOpen = () => state.config.production_enabled && !state.config.database_is_test;
  const sb = fakeSb({ ...tables, acc_settings: [settings] });
  const repo = {
    state,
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
      const current = state.devices[environment] || { environment, status: 'not_configured', device_fields: {}, secrets: {} };
      state.devices[environment] = { ...current, ...clone(patch), secrets: secrets === undefined ? current.secrets : clone(secrets), updated_at: new Date().toISOString() };
    },
    async loadDocument(ref) {
      try { return await loadZatcaDocument(sb, ref); }
      catch (error) { if (error instanceof ZatcaDocumentError) throw new ZatcaStoreError(error.status, error.code, error.message); throw error; }
    },
    async getChainHead(environment) { await tick(); return clone(state.heads[environment]); },
    async findSubmission(environment, key) { await tick(); return clone(state.submissions.find(s => s.environment === environment && s.document_key === key)) || null; },
    async commitSubmission(p) {
      await tick();
      // From here to the return nothing awaits: this block is the row-locked section of acc_zatca_commit_submission.
      if (p.environment === 'production' && !productionOpen()) throw new ZatcaStoreError(409, 'PRODUCTION_DISABLED', 'ZATCA production is off in the database. Nothing was sent.');
      const head = state.heads[p.environment];
      const existing = state.submissions.find(s => s.environment === p.environment && s.document_key === p.document_key);
      if (existing) return { outcome: 'exists', submission: clone(existing) };
      if (p.icv !== head.last_icv + 1 || p.previous_hash !== head.last_hash) return { outcome: 'chain_moved', last_icv: head.last_icv, last_hash: head.last_hash };
      const row = { id: crypto.randomUUID(), ...clone(p), status: 'queued', attempt_count: 0, next_attempt_at: null, last_attempt_at: null, last_error: null,
        http_status: null, zatca_response: null, cleared_xml: null, created_at: new Date().toISOString(), completed_at: null };
      state.submissions.push(row);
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
        Object.assign(row, { status: 'submitted', attempt_count: row.attempt_count + 1, last_attempt_at: at, next_attempt_at: null });
        return { claimed: true, submission: clone(row) };
      }
      return { claimed: false, status: row.status };
    },
    async finishSubmission(id, attemptCount, patch) {
      await tick();
      const row = state.submissions.find(s => s.id === id && s.status === 'submitted' && s.attempt_count === attemptCount);
      if (!row) return null;
      Object.assign(row, clone(patch));
      return clone(row);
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
      const rows = state.submissions.filter(s => ['environment', 'status', 'mode', 'document_type'].every(k => !f[k] || s[k] === f[k]) && (!f.q || s.document_number.toLowerCase().includes(f.q.toLowerCase())));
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
function invoiceRow(n, { standard = false, postedAt = '2026-12-10T06:00:00Z', source = 'native', reversed = false } = {}) {
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  return {
    invoice: {
      id, invoice_number: `INV-SYN-${String(n).padStart(5, '0')}`, invoice_date: postedAt.slice(0, 10), posted_at: postedAt, source, status: reversed ? 'Reversed' : 'Posted',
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

module.exports = { SETTINGS, DEVICE, issueCertificate, tokenOf, fakeZatca, fakeSb, memoryRepository, invoiceRow, noteRow };
