'use strict';

/* ZATCA (Fatoora) gateway client. Every network call of the ZATCA integration goes through the one `fetch` given to
   createZatcaApi(), so tests and the isolated stack run against a fake or a loopback stub and never reach ZATCA.

   Nothing here decides whether a call is allowed: lib/zatcaStore.js applies the guards and passes the base URL that
   resolveBaseUrl() returned. Secrets (the CSID secret, the OTP) go into request headers only; they are never logged
   and never returned in a result. Results are plain data: { status, body } or { status: 0, networkError }.

   Endpoints and headers follow ZATCA's public developer-portal documentation. The SDK bundled for offline checks only
   confirms the invoice request body ({ invoiceHash, uuid, invoice }); the rest could not be verified offline. */

const BASE_URLS = Object.freeze({
  sandbox: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/developer-portal',
  simulation: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/simulation',
  production: 'https://gw-fatoora.zatca.gov.sa/e-invoicing/core',
});
const ENVIRONMENTS = Object.freeze(Object.keys(BASE_URLS));
const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?(\/[A-Za-z0-9._~/-]*)?$/;
const DEFAULT_TIMEOUT_MS = 30000;
const STUB_TIMEOUT_MS = 2500; // a loopback stub answers at once; a short limit keeps the isolated timeout test quick

class ZatcaApiError extends Error {
  constructor(code, message) { super(message); this.name = 'ZatcaApiError'; this.code = code; }
}

/* Which gateway an environment talks to.
     context.databaseIsTest  acc_zatca_config.database_is_test
     context.stubBaseUrl     acc_zatca_config.test_api_base_url (loopback only)
   A test database never reaches a real ZATCA host: it must name a loopback stub, and the stub is never used for the
   production environment or outside a test database. */
function resolveBaseUrl(environment, context = {}) {
  if (!Object.prototype.hasOwnProperty.call(BASE_URLS, environment)) throw new ZatcaApiError('UNKNOWN_ENVIRONMENT', 'Unknown ZATCA environment.');
  const stub = context.stubBaseUrl ? String(context.stubBaseUrl).trim() : '';
  if (environment === 'production') {
    if (context.databaseIsTest || stub) throw new ZatcaApiError('TEST_DATABASE', 'A test database never sends to ZATCA production.');
    return { baseUrl: BASE_URLS.production, stub: false, timeoutMs: DEFAULT_TIMEOUT_MS };
  }
  if (context.databaseIsTest) {
    if (!stub) throw new ZatcaApiError('TEST_DATABASE_NEEDS_STUB', 'This is a test database: it sends only to a local stand-in for ZATCA, and none is configured.');
    if (!LOOPBACK_URL.test(stub)) throw new ZatcaApiError('STUB_NOT_LOOPBACK', 'The test stand-in for ZATCA must be a loopback address.');
    return { baseUrl: stub.replace(/\/+$/, ''), stub: true, timeoutMs: STUB_TIMEOUT_MS };
  }
  if (stub) throw new ZatcaApiError('STUB_OUTSIDE_TEST', 'A local stand-in for ZATCA is allowed only in a test database.');
  return { baseUrl: BASE_URLS[environment], stub: false, timeoutMs: DEFAULT_TIMEOUT_MS };
}

const basicAuth = (token, secret) => `Basic ${Buffer.from(`${token}:${secret}`, 'utf8').toString('base64')}`;

/* The body of the compliance, reporting and clearance calls (the SDK's -invoiceRequest writes the same three fields). */
function invoiceRequestBody({ invoiceHash, uuid, signedXml }) {
  return { invoiceHash, uuid, invoice: Buffer.from(String(signedXml), 'utf8').toString('base64') };
}

function createZatcaApi({ fetch: fetchImpl } = {}) {
  if (typeof fetchImpl !== 'function') throw new ZatcaApiError('NO_FETCH', 'createZatcaApi needs a fetch implementation.');

  async function call(target, path, { headers, body, method = 'POST' }) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), target.timeoutMs || DEFAULT_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${target.baseUrl}${path}`, {
        method, redirect: 'manual', cache: 'no-store', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Version': 'V2', 'Accept-Language': 'en', ...headers },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed = null;
      if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
      return { status: res.status, body: parsed && typeof parsed === 'object' ? parsed : null, nonJson: !!text && parsed === null };
    } catch (error) {
      const timedOut = controller.signal.aborted || (error && (error.name === 'AbortError' || error.name === 'TimeoutError'));
      return { status: 0, body: null, networkError: timedOut ? 'timeout' : 'network' };
    } finally { clearTimeout(timer); }
  }

  return {
    /* CSR + one-time password -> compliance CSID { requestID, binarySecurityToken, secret }. */
    complianceCsid: (target, { csrBase64, otp }) => call(target, '/compliance', { headers: { OTP: String(otp) }, body: { csr: csrBase64 } }),
    /* One signed sample document, authenticated with the compliance CSID. */
    complianceInvoice: (target, { token, secret, ...doc }) => call(target, '/compliance/invoices', { headers: { Authorization: basicAuth(token, secret) }, body: invoiceRequestBody(doc) }),
    /* Compliance request id -> production CSID of this environment. */
    productionCsid: (target, { token, secret, complianceRequestId }) => call(target, '/production/csids', { headers: { Authorization: basicAuth(token, secret) }, body: { compliance_request_id: String(complianceRequestId) } }),
    /* Renewal: a new CSR and a fresh one-time password, authenticated with the CSID that is being replaced -> a new
       production CSID { requestID, binarySecurityToken, secret }. (PATCH, per ZATCA's developer-portal documentation.) */
    renewProductionCsid: (target, { token, secret, csrBase64, otp }) => call(target, '/production/csids', { method: 'PATCH', headers: { Authorization: basicAuth(token, secret), OTP: String(otp) }, body: { csr: csrBase64 } }),
    /* Simplified document, reported within 24 hours of issue. */
    reportInvoice: (target, { token, secret, ...doc }) => call(target, '/invoices/reporting/single', { headers: { Authorization: basicAuth(token, secret), 'Clearance-Status': '0' }, body: invoiceRequestBody(doc) }),
    /* Standard document, cleared before it is shared with the buyer; the answer carries the stamped XML. */
    clearInvoice: (target, { token, secret, ...doc }) => call(target, '/invoices/clearance/single', { headers: { Authorization: basicAuth(token, secret), 'Clearance-Status': '1' }, body: invoiceRequestBody(doc) }),
  };
}

/* ---------- reading answers (pure) ---------- */

const messages = list => (Array.isArray(list) ? list : []).map(m => ({
  code: String(m?.code ?? m?.type ?? '').slice(0, 80), category: String(m?.category ?? '').slice(0, 80), message: String(m?.message ?? '').slice(0, 500),
}));

/* The validation findings of an answer, whatever shape it has. */
function validationSummary(body) {
  const v = body && typeof body === 'object' ? body.validationResults || {} : {};
  const errors = messages(v.errorMessages);
  if (body && Array.isArray(body.errors)) errors.push(...messages(body.errors));
  return { status: v.status ? String(v.status) : null, errors, warnings: messages(v.warningMessages), info: messages(v.infoMessages) };
}

/* What is kept of an answer: everything except the stamped document (stored on its own) and anything secret-like. */
function storableResponse(body) {
  if (!body || typeof body !== 'object') return null;
  const { clearedInvoice, secret, binarySecurityToken, ...rest } = body;
  return rest;
}

/* A failure that says nothing about the document: no answer at all, or the gateway itself being unavailable or busy.
   Only these are sent again automatically. Everything else that is not a verdict (401, 403, 404, 409, 3xx …) needs a
   person to look first. */
const TRANSPORT_STATUSES = Object.freeze([408, 429]);
const isTransportFailure = res => !res || !!res.networkError || !res.status || res.status >= 500 || TRANSPORT_STATUSES.includes(res.status);

/* Maps the answer of a reporting / clearance / compliance call to a submission outcome.
     200 accepted · 202 accepted with warnings · 400 rejected (final, never sent again as it is)
     everything else -> failed. `retry` says the same signed document may be sent again; `automatic` says the
     scheduler may do so by itself (a transport failure: no answer, a timeout, 5xx, 408, 429). 401, other 4xx and 3xx
     are held for a person: automatic is false. */
function classifySubmissionResponse(mode, res) {
  if (!res || res.networkError || !res.status) {
    const timeout = res && res.networkError === 'timeout';
    return { status: 'failed', retry: true, automatic: true, httpStatus: null, error: timeout ? 'No answer from ZATCA before the time limit.' : 'ZATCA could not be reached.', response: null, clearedXml: null };
  }
  const summary = validationSummary(res.body);
  const response = storableResponse(res.body);
  const codes = summary.errors.map(e => e.code).filter(Boolean).slice(0, 8).join(', ');
  if (res.status === 200 || res.status === 202) {
    let clearedXml = null;
    let error = null;
    if (mode === 'clearance') {
      const b64 = res.body && typeof res.body.clearedInvoice === 'string' ? res.body.clearedInvoice : '';
      if (b64) clearedXml = Buffer.from(b64, 'base64').toString('utf8');
      else error = 'ZATCA accepted the document but returned no cleared XML.';
    }
    const warned = res.status === 202 || summary.status === 'WARNING' || summary.warnings.length > 0;
    return { status: warned ? 'accepted_with_warnings' : 'accepted', retry: false, automatic: false, httpStatus: res.status, error, response, clearedXml };
  }
  if (res.status === 400) {
    return { status: 'rejected', retry: false, automatic: false, httpStatus: 400, error: `ZATCA rejected the document${codes ? `: ${codes}` : '.'}`, response, clearedXml: null };
  }
  const reason = res.status === 401 ? 'ZATCA refused the CSID credentials (401).'
    : res.status >= 500 ? `ZATCA answered with a server error (${res.status}).`
      : `ZATCA answered ${res.status}${codes ? `: ${codes}` : '.'}`;
  return { status: 'failed', retry: true, automatic: isTransportFailure(res), httpStatus: res.status, error: reason, response, clearedXml: null };
}

/* What the authority said about the document, exactly as answered: clearanceStatus or reportingStatus. */
function authorityStatus(body) {
  if (!body || typeof body !== 'object') return null;
  const value = body.clearanceStatus ?? body.reportingStatus ?? null;
  return value === null || value === undefined ? null : String(value).slice(0, 40);
}

/* The validation findings as one list for storage and display: [{ type: error|warning|info, code, category, message }]. */
function validationMessages(body) {
  const summary = validationSummary(body);
  return [...summary.errors.map(m => ({ type: 'error', ...m })), ...summary.warnings.map(m => ({ type: 'warning', ...m })), ...summary.info.map(m => ({ type: 'info', ...m }))];
}

/* A short, safe description of a refused onboarding call (never includes a token, secret or the OTP). */
function describeRefusal(res) {
  if (!res || res.networkError || !res.status) return res && res.networkError === 'timeout' ? 'No answer from ZATCA before the time limit.' : 'ZATCA could not be reached.';
  const summary = validationSummary(res.body);
  const first = summary.errors[0];
  const detail = first ? ` ${[first.code, first.message].filter(Boolean).join(': ')}` : (res.body && typeof res.body.message === 'string' ? ` ${res.body.message.slice(0, 300)}` : '');
  return `ZATCA answered ${res.status}.${detail}`.trim();
}

module.exports = {
  BASE_URLS, ENVIRONMENTS, LOOPBACK_URL, DEFAULT_TIMEOUT_MS, STUB_TIMEOUT_MS, ZatcaApiError,
  resolveBaseUrl, createZatcaApi, invoiceRequestBody, basicAuth,
  validationSummary, validationMessages, authorityStatus, storableResponse, classifySubmissionResponse, describeRefusal, isTransportFailure, TRANSPORT_STATUSES,
};
