'use strict';

/* ZATCA Phase 2 (Fatoora) for Accounting: device onboarding, signing a native document into the invoice chain, and
   sending it for reporting (simplified) or clearance (standard). Storage is migration v15 (acc_zatca_*) and, for the
   attempt log, re-issue after a rejection and the certificate history / renewal, migration v22.

   This module adds plumbing only. It does not post or issue anything: a document is prepared when someone asks for
   it, and nothing is sent until a device is onboarded. Posting stays gated by acc_settings exactly as before.

   Guards, enforced here (and again in the database for production):
     - production: the environment must be production AND acc_zatca_config.production_enabled must be true AND the
       database must not be flagged as test AND the deployment must not carry NEXT_PUBLIC_ENVIRONMENT_LABEL (the
       marker of a non-production copy) AND, to send a document, a production CSID must exist;
     - a test database or a labelled non-production copy sends only to a loopback stand-in, never to a ZATCA host;
     - only native documents (acc_invoices.source = 'native' and their notes) are eligible; SmartLife imports never;
     - without a CSID nothing is sent: the submission stays queued with the reason "not onboarded";
     - a rejected document is final: it is never sent again; a retry of a failed one sends the same signed XML;
     - only a transport failure (no answer, a timeout, 5xx, 408, 429) is retried automatically, at most MAX_ATTEMPTS
       times with a growing wait; any other answer that is not a verdict is held until a person retries it;
     - after a rejection the document can be re-issued: built and signed again on the CURRENT chain head with a new
       counter. The rejected row keeps its counter and hash, so no counter is used twice and the chain never forks;
     - in production a document that carries a test marker (placeholder VAT number, synthetic seller, test number)
       is neither prepared nor sent (lib/zatcaLifecycle.js syntheticMarkers; again in the database, migration v22).

   Secrets (private key, CSID secrets) are stored only encrypted and never leave this module; the one-time password
   is handed to ZATCA and neither stored nor logged. Every network call goes through the injected `api`
   (lib/zatcaApi.js), which uses one injected fetch. */

const crypto = require('crypto');
const { cutoverTime } = require('./zatcaCutover');
const { buildZatcaInvoice, validateZatcaInvoice, INITIAL_PIH } = require('./zatcaPhase2');
const { generateKeyPair, buildCsr, verifyCsr, csrToBase64, parseCertificate, publicKeyDerOf, ZatcaCryptoError } = require('./zatcaCrypto');
const { signInvoice, verifySignedInvoice, invoiceHash } = require('./zatcaSigner');
const { resolveBaseUrl, classifySubmissionResponse, describeRefusal, validationSummary, validationMessages, authorityStatus, ENVIRONMENTS, ZatcaApiError } = require('./zatcaApi');
const { sellerFromSettings, derivedUuid } = require('./zatcaDocuments');
const { certificateHealth, needsAttention, syntheticMarkers, syntheticMarkersOfXml, correctionGuidance } = require('./zatcaLifecycle');

const MAX_ATTEMPTS = 8;                      // automatic sends per document; after that a person must press Retry
const BACKOFF_BASE_MS = 60 * 1000;           // 1 min, 2, 4, 8 … capped
const BACKOFF_CAP_MS = 6 * 3600 * 1000;
const STALE_ATTEMPT_SECONDS = 300;           // an attempt that never finished may be taken over after this long
const REPORTING_WINDOW_MS = 24 * 3600 * 1000;
const MAX_CHAIN_RETRIES = 6;
const DEVICE_STATUSES = ['not_configured', 'csr_generated', 'compliance_csid', 'compliance_passed', 'onboarded'];
const SUBMISSION_STATUSES = ['queued', 'submitted', 'accepted', 'accepted_with_warnings', 'rejected', 'failed'];
const SUBMISSION_COLUMNS = 'id,environment,mode,document_type,document_key,root_key,revision,supersedes_id,invoice_id,note_id,document_number,document_uuid,icv,previous_hash,invoice_hash,qr,status,failure_kind,attempt_count,next_attempt_at,last_attempt_at,last_error,http_status,zatca_response,issued_at,deadline_at,prepared_by,created_at,updated_at,completed_at';
const FAILURE_KINDS = ['transport', 'held'];

class ZatcaStoreError extends Error {
  constructor(status, code, message, extra) { super(message); this.name = 'ZatcaStoreError'; this.status = status; this.code = code; if (extra) Object.assign(this, extra); }
}

/* ---------- pure helpers (unit-tested) ---------- */

const asciiDigits = s => String(s ?? '').replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0));

/* Wait before automatic attempt n+1, after n attempts have failed. */
function backoffMs(attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  return Math.min(BACKOFF_BASE_MS * 2 ** (n - 1), BACKOFF_CAP_MS);
}

/* Simplified documents must reach ZATCA within 24 hours of their issue time. */
function reportingDeadline(issuedAt) {
  return new Date(new Date(issuedAt).getTime() + REPORTING_WINDOW_MS);
}

/* Time left for one open simplified submission. */
function deadlineState(submission, now) {
  if (!submission.deadline_at) return null;
  const left = new Date(submission.deadline_at).getTime() - new Date(now).getTime();
  return { deadline_at: new Date(submission.deadline_at).toISOString(), time_left_ms: left, overdue: left < 0 };
}

/* The fields an administrator types for a device (branch / unit). Seller name, VAT number and the national address
   come from Settings and are never typed here. */
const DEVICE_FIELDS = {
  common_name: { en: 'Device name', ar: 'اسم الجهاز', max: 64 },
  egs_solution_name: { en: 'Solution name', ar: 'اسم الحل', max: 40, serial: true },
  egs_model: { en: 'Model or version', ar: 'الطراز أو الإصدار', max: 40, serial: true },
  egs_serial: { en: 'Device serial number', ar: 'الرقم التسلسلي للجهاز', max: 64, serial: true },
  organization_unit_name: { en: 'Branch name', ar: 'اسم الفرع', max: 64 },
  invoice_type: { en: 'Document types', ar: 'أنواع المستندات', pattern: /^(1100|1000|0100)$/ },
  industry_business_category: { en: 'Business category', ar: 'نشاط المنشأة', max: 64 },
};
const CSR_FORBIDDEN = /[!@#$%&*_<]/;

/* Returns { patch, errors }. Only keys present in body are touched; '' clears a field. */
function validateDeviceFields(body) {
  const patch = {}; const errors = {};
  for (const [key, rule] of Object.entries(DEVICE_FIELDS)) {
    if (body?.[key] === undefined) continue;
    const value = String(body[key] ?? '').trim();
    if (!value) { patch[key] = null; continue; }
    if (rule.pattern && !rule.pattern.test(value)) { errors[key] = `${rule.en}: choose one of the listed options.`; continue; }
    if (rule.max && value.length > rule.max) { errors[key] = `${rule.en}: at most ${rule.max} characters.`; continue; }
    if (!rule.pattern && CSR_FORBIDDEN.test(value)) { errors[key] = `${rule.en}: must not contain any of ! @ # $ % & * _ <`; continue; }
    if (rule.serial && /[|=]/.test(value)) { errors[key] = `${rule.en}: must not contain | or =`; continue; }
    patch[key] = value;
  }
  return { patch, errors };
}

/* What is still missing before a CSR can be built: [{ field, where, en, ar }]. Nothing is defaulted. */
function csrRequirements(settings, deviceFields) {
  const missing = [];
  const need = (ok, field, where, en, ar) => { if (!ok) missing.push({ field, where, en, ar }); };
  const s = settings || {}; const d = deviceFields || {};
  need(String(s.company_name || '').trim(), 'company_name', 'settings', 'Company name', 'اسم الشركة');
  need(/^3\d{13}3$/.test(String(s.vat_number || '').trim()), 'vat_number', 'settings', 'VAT number (15 digits, starting and ending with 3)', 'الرقم الضريبي (15 رقماً يبدأ وينتهي بالرقم 3)');
  need(String(s.seller_street || '').trim(), 'seller_street', 'settings', 'National address: street', 'العنوان الوطني: الشارع');
  need(/^\d{4}$/.test(String(s.seller_building_number || '')), 'seller_building_number', 'settings', 'National address: building number', 'العنوان الوطني: رقم المبنى');
  need(String(s.seller_district || '').trim(), 'seller_district', 'settings', 'National address: district', 'العنوان الوطني: الحي');
  need(String(s.seller_city || '').trim(), 'seller_city', 'settings', 'National address: city', 'العنوان الوطني: المدينة');
  need(/^\d{5}$/.test(String(s.seller_postal_code || '')), 'seller_postal_code', 'settings', 'National address: postal code', 'العنوان الوطني: الرمز البريدي');
  for (const [key, rule] of Object.entries(DEVICE_FIELDS)) need(String(d[key] || '').trim(), key, 'device', rule.en, rule.ar);
  return missing;
}

/* The CSR fields lib/zatcaCrypto.js buildCsr() takes, from Settings and the device fields. */
function csrFieldsFrom(settings, deviceFields, environment) {
  const clean = v => String(v ?? '').trim().replace(new RegExp(CSR_FORBIDDEN.source, 'g'), ' ').replace(/\s+/g, ' ').trim();
  return {
    environment,
    commonName: deviceFields.common_name,
    serialNumber: `1-${deviceFields.egs_solution_name}|2-${deviceFields.egs_model}|3-${deviceFields.egs_serial}`,
    organizationIdentifier: String(settings.vat_number).trim(),
    organizationUnitName: deviceFields.organization_unit_name,
    organizationName: String(settings.company_name).trim(),
    countryName: settings.seller_country_code || 'SA',
    invoiceType: deviceFields.invoice_type,
    locationAddress: clean(`${settings.seller_building_number} ${settings.seller_street}, ${settings.seller_district}, ${settings.seller_city}`),
    industryBusinessCategory: deviceFields.industry_business_category,
  };
}

/* Field-by-field comparison (a jsonb column does not keep key order). */
function sameFields(a, b) {
  const keys = new Set([...Object.keys(a || {}), ...Object.keys(b || {})]);
  return [...keys].every(k => String(a?.[k] ?? '') === String(b?.[k] ?? ''));
}

/* ZATCA returns the certificate as binarySecurityToken: base64 of the certificate's own base64 text. */
function certificateFromToken(token) {
  const text = Buffer.from(String(token || ''), 'base64').toString('utf8').replace(/\s+/g, '');
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new ZatcaStoreError(502, 'INVALID_CSID', 'ZATCA returned a certificate that cannot be read.');
  return text;
}

/* Public facts of a stored CSID certificate; null when there is none or it cannot be read. */
function certificateFacts(token, now) {
  if (!token) return null;
  try {
    const x = new crypto.X509Certificate(Buffer.from(certificateFromToken(token), 'base64'));
    const validTo = new Date(x.validTo);
    return { subject: x.subject.replace(/\n/g, ', '), issuer: x.issuer.replace(/\n/g, ', '), serial_number: x.serialNumber,
      valid_from: new Date(x.validFrom).toISOString(), valid_to: validTo.toISOString(), expired: validTo.getTime() < new Date(now).getTime() };
  } catch { return { unreadable: true }; }
}

function keyMatchesCertificate(privateKeyPem, certificateBase64) {
  try { return publicKeyDerOf(privateKeyPem).equals(parseCertificate(certificateBase64).publicKeyDer); } catch { return false; }
}

/* Why production cannot be used right now; empty when nothing blocks it. */
function productionBlockers(config, environmentLabel) {
  const reasons = [];
  if (!config?.production_enabled) reasons.push({ code: 'PRODUCTION_SWITCH_OFF', en: 'The production switch (production_enabled) is off.', ar: 'مفتاح الإنتاج (production_enabled) متوقف.' });
  if (config?.database_is_test) reasons.push({ code: 'TEST_DATABASE', en: 'This database is flagged as a test database.', ar: 'قاعدة البيانات هذه مُعلَّمة كقاعدة اختبار.' });
  if (environmentLabel) reasons.push({ code: 'NON_PRODUCTION_COPY', en: 'This is a labelled non-production copy of the app.', ar: 'هذه نسخة غير إنتاجية من التطبيق.' });
  return reasons;
}

/* The buyer VAT number of a standard compliance sample. ZATCA refuses a document whose buyer VAT equals the seller's
   (BR-CUSTOM-VALIDATION-01, seen with the official SDK), so the samples carry the placeholder numbers ZATCA's own SDK
   sample invoices use; they belong to no taxpayer. */
const SAMPLE_BUYER_VAT_NUMBERS = ['399999999800003', '399999999900003'];

/* The six (or three) sample documents of the onboarding compliance check. They are samples, not sales: one line of
   100.00 + 15% VAT, addressed to a placeholder buyer at the seller's own address, numbered CMP-…; they exist only in
   acc_zatca_submissions with mode 'compliance' and never enter the books. */
function complianceSamples(seller, invoiceType, runId, now) {
  const buyerVat = SAMPLE_BUYER_VAT_NUMBERS.find(v => v !== String(seller.vatNumber));
  const at = new Date(now);
  const date = new Date(at.getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  const line = { description: 'ZATCA compliance check sample (not a sale)', qty: '1', unit_price: '100.00', tax_rate: '15',
    line_gross: '100.00', line_discount: '0.00', line_net: '100.00', line_tax: '15.00' };
  const variants = [];
  if (String(invoiceType)[0] === '1') variants.push('standard');
  if (String(invoiceType)[1] === '1') variants.push('simplified');
  const out = [];
  for (const variant of variants) {
    const tag = variant === 'standard' ? 'STD' : 'SIM';
    const invoiceNumber = `CMP-${runId}-${tag}-INV`;
    for (const [kind, suffix] of [['invoice', 'INV'], ['credit_note', 'CN'], ['debit_note', 'DN']]) {
      out.push({
        label: `${variant}_${kind}`, kind, key: `compliance:${runId}:${variant}_${kind}`,
        input: {
          kind, number: `CMP-${runId}-${tag}-${suffix}`, uuid: crypto.randomUUID(), invoiceDate: date, postedAt: at.toISOString(),
          customerName: 'ZATCA compliance check sample buyer', customerVat: variant === 'standard' ? buyerVat : null, customerAddress: variant === 'standard' ? seller.address : null,
          lines: [line], subtotal: '100.00', tax_amount: '15.00', total_amount: '115.00',
          original: kind === 'invoice' ? null : { number: invoiceNumber, date }, reason: kind === 'invoice' ? null : 'ZATCA compliance check sample',
        },
      });
    }
  }
  return out;
}

/* What a browser may see of a submission: never the XML itself (downloaded separately by an administrator).
   validation is ZATCA's own findings from the last answer; authority_status is its clearance / reporting word. */
function publicSubmission(row, now) {
  if (!row) return null;
  const { signed_xml, cleared_xml, ...rest } = row;
  const open = ['queued', 'failed', 'submitted'].includes(row.status);
  const summary = validationSummary(row.zatca_response);
  return { ...rest, revision: row.revision || 1, supersedes_id: row.supersedes_id || null, failure_kind: row.status === 'failed' ? row.failure_kind || null : null,
    authority_status: authorityStatus(row.zatca_response), validation: { status: summary.status, errors: summary.errors, warnings: summary.warnings },
    deadline: row.mode === 'reporting' && open ? deadlineState(row, now) : null };
}

/* Why production refuses a document as test data; empty for an ordinary document. */
function productionDocumentBlockers(document) {
  return syntheticMarkers({ number: document?.input?.number, sellerName: document?.seller?.name, sellerVat: document?.seller?.vatNumber, buyerVat: document?.input?.customerVat });
}

/* ---------- the store ---------- */

function createZatcaStore({ repo, api, now = () => new Date(), environmentLabel = process.env.NEXT_PUBLIC_ENVIRONMENT_LABEL || '' }) {
  const fail = (status, code, message, extra) => { throw new ZatcaStoreError(status, code, message, extra); };
  const environmentOf = value => (ENVIRONMENTS.includes(value) ? value : fail(400, 'UNKNOWN_ENVIRONMENT', 'Environment must be sandbox, simulation or production.'));

  async function checkSale(environment, document, row, uuid) {
    if (!repo.checkSale) fail(503, 'GUARD_UNAVAILABLE', 'Fiscal checks are unavailable.');
    const reason = await repo.checkSale(environment, document, row, uuid, now().getTime());
    if (reason) fail(409, reason, 'Fiscal action blocked. Verify activation, native origin and legacy records before proceeding.');
  }

  /* The gateway a call may use, or a refusal. purpose: 'onboarding' | 'submit'. */
  function targetFor(environment, config) {
    if (environment === 'production') {
      const blockers = productionBlockers(config, environmentLabel);
      if (blockers.length) fail(409, 'PRODUCTION_DISABLED', `ZATCA production is off: ${blockers.map(b => b.en).join(' ')} Nothing was sent.`, { reasons: blockers });
    }
    try { return resolveBaseUrl(environment, { databaseIsTest: !!config.database_is_test || !!environmentLabel, stubBaseUrl: config.test_api_base_url }); }
    catch (error) { if (error instanceof ZatcaApiError) fail(409, error.code, `${error.message} Nothing was sent.`); throw error; }
  }

  async function deviceOf(environment) {
    return (await repo.getDevice(environment)) || { environment, status: 'not_configured', device_fields: {}, secrets: {} };
  }
  /* Production never takes test data, whatever else is switched on. */
  function refuseTestDataInProduction(environment, markers, verb) {
    if (environment !== 'production' || !markers.length) return;
    fail(409, 'TEST_DATA_IN_PRODUCTION', `This document is test data and is never ${verb} for ZATCA production: ${markers.map(m => m.en).join(' ')}`, { reasons: markers });
  }
  const hasCsid = device => !!(device && device.status === 'onboarded' && device.certificate && device.secrets?.api_secret && device.secrets?.private_key);

  function deviceView(device, settings) {
    const secrets = device.secrets || {};
    const missing = csrRequirements(settings, device.device_fields);
    const subject = device.csr_subject || null;
    const current = subject && !missing.length ? csrFieldsFrom(settings, device.device_fields, device.environment) : null;
    return {
      environment: device.environment, status: device.status, step: DEVICE_STATUSES.indexOf(device.status),
      device_fields: Object.fromEntries(Object.keys(DEVICE_FIELDS).map(k => [k, device.device_fields?.[k] || ''])),
      missing_for_csr: missing,
      csr: device.csr_pem ? { pem: device.csr_pem, subject, matches_current_fields: !!current && sameFields(current, subject) } : null,
      compliance_certificate: certificateFacts(device.compliance_certificate, now()),
      compliance_request_id: device.compliance_request_id || null,
      compliance_results: device.compliance_results || null,
      certificate: certificateFacts(device.certificate, now()),
      certificate_request_id: device.certificate_request_id || null,
      certificate_health: certificateHealth(certificateFacts(device.certificate, now()), now()),
      certificate_generation: Number(device.certificate_generation || 0),
      /* A renewal that was started and not finished. The identity is the one the current certificate was issued for. */
      renewal: {
        started: !!(device.renewal_csr_pem && secrets.renewal_private_key), requested_at: device.renewal_requested_at || null,
        identity: subject ? { organization_name: subject.organizationName, vat_number: subject.organizationIdentifier, device_name: subject.commonName, serial: subject.serialNumber, branch: subject.organizationUnitName } : null,
        identity_matches_settings: !!current && sameFields(current, subject),
      },
      secrets: { private_key: !!secrets.private_key, compliance_secret: !!secrets.compliance_secret, api_secret: !!secrets.api_secret },
      can_send: hasCsid(device),
      last_error: device.last_error || null, updated_at: device.updated_at || null,
    };
  }

  /* Everything the settings page shows. Real state only. */
  async function status() {
    const [config, settings] = await Promise.all([repo.getConfig(), repo.getSettings()]);
    const devices = {};
    for (const environment of ENVIRONMENTS) devices[environment] = { ...deviceView(await deviceOf(environment), settings), certificate_history: await certificateHistory(environment) };
    const seller = sellerFromSettings(settings);
    const blockers = productionBlockers(config, environmentLabel);
    if (!devices.production.can_send) blockers.push({ code: 'NO_PRODUCTION_CSID', en: 'No production CSID: the production device is not onboarded.', ar: 'لا توجد شهادة إنتاج: جهاز الإنتاج غير مسجَّل.' });
    if (config.active_environment !== 'production') blockers.push({ code: 'NOT_ACTIVE', en: `The active environment is ${config.active_environment}.`, ar: 'البيئة النشطة ليست بيئة الإنتاج.' });
    const [counts, head] = await Promise.all([repo.countByStatus(config.active_environment), repo.getChainHead(config.active_environment)]);
    return {
      active_environment: config.active_environment,
      production: { issuing: blockers.length === 0, enabled: !!config.production_enabled, reasons: blockers },
      test: { database_is_test: !!config.database_is_test, labelled_copy: !!environmentLabel, uses_local_stand_in: !!config.test_api_base_url },
      seller: { name: String(settings?.company_name || '').trim() || null, vat_number: String(settings?.vat_number || '').trim() || null, cr_number: settings?.cr_number || null,
        address_complete: !!(seller.address && seller.address.street && seller.address.district && seller.address.city && /^\d{4}$/.test(seller.address.buildingNumber || '') && /^\d{5}$/.test(seller.address.postalCode || '')) },
      devices,
      chain: { environment: config.active_environment, last_icv: Number(head?.last_icv || 0) },
      submissions: counts,
      deadlines: await deadlines(),
      certificates: await certificateMonitor(),
    };
  }

  /* Expiry of every certificate that exists, for the settings page and the scheduler's answer. Real dates only. */
  async function certificateMonitor() {
    const config = await repo.getConfig();
    const at = now();
    const items = [];
    for (const environment of ENVIRONMENTS) {
      const device = await repo.getDevice(environment);
      if (!device || !device.certificate) continue;
      const health = certificateHealth(certificateFacts(device.certificate, at), at);
      items.push({ environment, active: environment === config.active_environment, state: health.state, days_left: health.days_left, valid_to: health.valid_to,
        renewal_started: !!device.renewal_csr_pem, en: health.en, ar: health.ar });
    }
    const active = items.find(i => i.active) || null;
    return { as_of: at.toISOString(), thresholds_days: certificateHealth(null, at).thresholds, active_environment: config.active_environment,
      active: active || { environment: config.active_environment, active: true, state: 'none', days_left: null, valid_to: null, renewal_started: false, en: 'No certificate.', ar: 'لا توجد شهادة.' },
      items, attention: items.filter(i => needsAttention(i)).map(i => i.environment) };
  }

  /* The certificates a device has held: the active one and the retired ones, with the chain position at which each
     became active. Public facts only. */
  async function certificateHistory(environment) {
    environmentOf(environment);
    const rows = await repo.listCertificates(environment);
    return rows.map(r => ({ id: r.id, generation: r.generation, status: r.status, origin: r.origin, first_icv: Number(r.first_icv || 0), activated_at: r.activated_at,
      retired_at: r.retired_at || null, retired_reason: r.retired_reason || null, request_id: r.request_id || null, facts: certificateFacts(r.certificate, now()) }));
  }

  /* Renewal, step 1: a new key and a new CSR for the SAME device identity (the fields the current certificate was
     issued for). No network. The current key and certificate keep signing until step 2 succeeds. */
  async function startRenewal(environment, actor) {
    environmentOf(environment);
    const [device, settings] = await Promise.all([deviceOf(environment), repo.getSettings()]);
    if (!hasCsid(device)) fail(409, 'NOT_ONBOARDED', 'Only an onboarded device has a certificate to renew. Finish onboarding first.');
    if (!device.csr_subject) fail(409, 'NO_DEVICE_IDENTITY', 'The fields the current certificate was issued for are not on record. Onboard the device again instead.');
    let pair; let csrPem;
    try { pair = generateKeyPair(); csrPem = buildCsr({ ...device.csr_subject, environment }, pair.privateKeyPem); }
    catch (error) {
      if (error instanceof ZatcaCryptoError) fail(422, 'INVALID_CSR_FIELD', error.message, { field: error.field || null });
      throw error;
    }
    if (!verifyCsr(csrPem)) fail(500, 'CSR_CHECK_FAILED', 'The generated CSR did not verify; nothing was saved.');
    await repo.saveDevice(environment, { status: device.status, renewal_csr_pem: csrPem, renewal_requested_at: now().toISOString(), renewal_requested_by: actor || null },
      { ...device.secrets, renewal_private_key: pair.privateKeyPem }, actor);
    return deviceView(await deviceOf(environment), settings);
  }

  /* Renewal, step 2: the renewal CSR + a fresh one-time password, authenticated with the certificate being replaced.
     On success the new certificate, key and secret replace the old ones in one statement and the old certificate is
     retired (migration v22 keeps the history). The invoice chain is not touched: the next document continues the same
     counter and previous hash. On any refusal the old certificate stays in use. */
  async function completeRenewal(environment, otp, actor) {
    environmentOf(environment);
    const code = asciiDigits(otp).trim();
    if (!/^\d{6}$/.test(code)) fail(400, 'INVALID_OTP', 'Enter the 6-digit one-time password from the Fatoora portal.');
    const [config, device] = await Promise.all([repo.getConfig(), deviceOf(environment)]);
    const target = targetFor(environment, config); // guards first
    if (!hasCsid(device)) fail(409, 'NOT_ONBOARDED', 'Only an onboarded device has a certificate to renew.');
    if (!device.renewal_csr_pem || !device.secrets?.renewal_private_key) fail(409, 'NO_RENEWAL', 'Start the renewal first: it creates the new CSR.');
    const res = await api.renewProductionCsid(target, { token: device.certificate, secret: device.secrets.api_secret, csrBase64: csrToBase64(device.renewal_csr_pem), otp: code });
    if (res.status !== 200 || !res.body?.binarySecurityToken || !res.body?.secret) {
      const message = describeRefusal(res.status === 200 ? { status: 200, body: { message: 'The answer carried no CSID.' } } : res);
      await repo.saveDevice(environment, { status: device.status, last_error: `Renewal: ${message}` }, undefined, actor);
      fail(502, 'ZATCA_REFUSED', `The certificate was not renewed; the current one stays in use. ${message}`);
    }
    const token = String(res.body.binarySecurityToken);
    if (!keyMatchesCertificate(device.secrets.renewal_private_key, certificateFromToken(token))) {
      await repo.saveDevice(environment, { status: device.status, last_error: 'Renewal: the certificate ZATCA returned does not belong to the renewal key.' }, undefined, actor);
      fail(502, 'CSID_KEY_MISMATCH', 'The certificate ZATCA returned does not belong to the renewal key; nothing was replaced.');
    }
    const facts = certificateFacts(token, now());
    if (!facts || facts.unreadable || facts.expired) {
      await repo.saveDevice(environment, { status: device.status, last_error: 'Renewal: the certificate ZATCA returned is not valid.' }, undefined, actor);
      fail(502, 'INVALID_CSID', 'The certificate ZATCA returned is not valid; nothing was replaced.');
    }
    const { renewal_private_key: renewalKey, ...kept } = device.secrets;
    const replaced = await repo.replaceDeviceCertificate(environment, Number(device.certificate_generation || 0), {
      status: 'onboarded', certificate: token, certificate_request_id: String(res.body.requestID ?? ''), certificate_expires_at: facts.valid_to,
      csr_pem: device.renewal_csr_pem, last_error: null,
    }, { ...kept, private_key: renewalKey, api_secret: String(res.body.secret) }, actor);
    if (!replaced) fail(409, 'CERTIFICATE_CHANGED', 'The certificate of this device changed while the renewal was running. Nothing was replaced here; check the device before trying again.');
    return deviceView(await deviceOf(environment), await repo.getSettings());
  }

  /* Drops a renewal that was started and not finished. The current certificate is unaffected. */
  async function cancelRenewal(environment, actor) {
    environmentOf(environment);
    const device = await deviceOf(environment);
    if (!device.renewal_csr_pem && !device.secrets?.renewal_private_key) fail(409, 'NO_RENEWAL', 'No renewal is in progress.');
    const { renewal_private_key: dropped, ...kept } = device.secrets || {};
    await repo.saveDevice(environment, { status: device.status, renewal_csr_pem: null, renewal_requested_at: null, renewal_requested_by: null }, kept, actor);
    return deviceView(await deviceOf(environment), await repo.getSettings());
  }

  async function saveDeviceFields(environment, body, actor) {
    environmentOf(environment);
    const { patch, errors } = validateDeviceFields(body || {});
    if (Object.keys(errors).length) fail(400, 'INVALID_DEVICE_FIELDS', 'Check the highlighted device fields.', { fields: errors });
    const device = await deviceOf(environment);
    const fields = { ...(device.device_fields || {}) };
    for (const [key, value] of Object.entries(patch)) { if (value === null) delete fields[key]; else fields[key] = value; }
    await repo.saveDevice(environment, { device_fields: fields, status: device.status }, undefined, actor);
    return deviceView(await deviceOf(environment), await repo.getSettings());
  }

  /* New key pair and CSR for one environment. No network. A device that already holds a CSID keeps it unless
     confirmReset is true: a new key makes the old certificates useless, so they are removed with it. */
  async function generateCsr(environment, { confirmReset } = {}, actor) {
    environmentOf(environment);
    const [device, settings] = await Promise.all([deviceOf(environment), repo.getSettings()]);
    const missing = csrRequirements(settings, device.device_fields);
    if (missing.length) fail(422, 'MISSING_FIELDS', `Complete these fields first: ${missing.map(m => m.en).join('; ')}.`, { missing });
    if (DEVICE_STATUSES.indexOf(device.status) > 1 && !confirmReset) {
      fail(409, 'CSID_EXISTS', 'This device already has a CSID. Generating a new CSR discards its key and certificates; confirm to start onboarding again.');
    }
    const fields = csrFieldsFrom(settings, device.device_fields, environment);
    let pair; let csrPem;
    try { pair = generateKeyPair(); csrPem = buildCsr(fields, pair.privateKeyPem); }
    catch (error) {
      if (error instanceof ZatcaCryptoError) fail(422, 'INVALID_CSR_FIELD', error.message, { field: error.field || null });
      throw error;
    }
    if (!verifyCsr(csrPem)) fail(500, 'CSR_CHECK_FAILED', 'The generated CSR did not verify; nothing was saved.');
    await repo.saveDevice(environment, {
      status: 'csr_generated', csr_pem: csrPem, csr_subject: fields, compliance_certificate: null, compliance_request_id: null, compliance_results: null,
      certificate: null, certificate_request_id: null, certificate_expires_at: null, last_error: null,
      renewal_csr_pem: null, renewal_requested_at: null, renewal_requested_by: null,
    }, { private_key: pair.privateKeyPem }, actor);
    return deviceView(await deviceOf(environment), settings);
  }

  /* CSR + the one-time password from the Fatoora portal -> compliance CSID. The OTP is used for this one call. */
  async function requestComplianceCsid(environment, otp, actor) {
    environmentOf(environment);
    const code = asciiDigits(otp).trim();
    if (!/^\d{6}$/.test(code)) fail(400, 'INVALID_OTP', 'Enter the 6-digit one-time password from the Fatoora portal.');
    const [config, device] = await Promise.all([repo.getConfig(), deviceOf(environment)]);
    const target = targetFor(environment, config); // guards first: a refused environment never gets as far as a precondition
    if (!device.csr_pem || !device.secrets?.private_key) fail(409, 'NO_CSR', 'Generate the CSR first.');
    const res = await api.complianceCsid(target, { csrBase64: csrToBase64(device.csr_pem), otp: code });
    if (res.status !== 200 || !res.body?.binarySecurityToken || !res.body?.secret) {
      const message = describeRefusal(res.status === 200 ? { status: 200, body: { message: 'The answer carried no CSID.' } } : res);
      await repo.saveDevice(environment, { status: device.status, last_error: message }, undefined, actor);
      fail(502, 'ZATCA_REFUSED', `The compliance CSID was not issued. ${message}`);
    }
    const token = String(res.body.binarySecurityToken);
    if (!keyMatchesCertificate(device.secrets.private_key, certificateFromToken(token))) {
      await repo.saveDevice(environment, { status: device.status, last_error: 'The certificate ZATCA returned does not belong to this device key.' }, undefined, actor);
      fail(502, 'CSID_KEY_MISMATCH', 'The certificate ZATCA returned does not belong to this device key; nothing was saved.');
    }
    await repo.saveDevice(environment, {
      status: 'compliance_csid', compliance_certificate: token, compliance_request_id: String(res.body.requestID ?? ''), compliance_results: null,
      certificate: null, certificate_request_id: null, certificate_expires_at: null, last_error: null,
    }, { private_key: device.secrets.private_key, compliance_secret: String(res.body.secret) }, actor);
    return deviceView(await deviceOf(environment), await repo.getSettings());
  }

  /* Signs one document on the environment's chain head and stores it. Retries when another document took the head. */
  async function signAndCommit({ environment, mode, documentType, key, invoiceId, noteId, input, seller, certificate, privateKey, actor, commit = payload => repo.commitSubmission(payload) }) {
    for (let attempt = 0; attempt < MAX_CHAIN_RETRIES; attempt++) {
      const head = await repo.getChainHead(environment);
      if (!head) fail(503, 'STORAGE_UNAVAILABLE', 'The invoice chain is not available (migration v15 not applied?).');
      const built = buildZatcaInvoice(input, seller, { icv: Number(head.last_icv) + 1, pih: head.last_hash });
      const validation = validateZatcaInvoice(built);
      if (!validation.valid) fail(422, 'LOCAL_VALIDATION', 'The document does not pass the ZATCA rules that are checked locally. Nothing was signed.', { rules: validation.errors });
      const signed = signInvoice({ xml: built.xml, privateKeyPem: privateKey, certificatePem: certificate, signingTime: now() });
      if (!verifySignedInvoice({ xml: signed.xml, certificatePem: certificate }).valid) fail(500, 'SIGNATURE_CHECK_FAILED', 'The signed document did not verify. Nothing was stored.');
      const issuedAt = new Date(`${built.model.date}T${built.model.time}+03:00`);
      const resolvedMode = mode || (built.model.standard ? 'clearance' : 'reporting');
      const result = await commit({
        environment, mode: resolvedMode, document_type: documentType, document_key: key, invoice_id: invoiceId || null, note_id: noteId || null,
        document_number: String(input.number), document_uuid: input.uuid, icv: Number(head.last_icv) + 1, previous_hash: head.last_hash,
        invoice_hash: signed.invoiceHash, qr: signed.qr, signed_xml: signed.xml, issued_at: issuedAt.toISOString(),
        deadline_at: resolvedMode === 'reporting' ? reportingDeadline(issuedAt).toISOString() : null, prepared_by: actor || null,
      });
      if (result.outcome === 'created') return { created: true, submission: result.submission };
      if (result.outcome === 'exists') return { created: false, submission: result.submission };
      if (result.outcome === 'not_rejected') fail(409, 'NOT_REJECTED', `Only a document ZATCA rejected can be re-issued; this one is ${result.status}.`);
    }
    return fail(503, 'CHAIN_BUSY', 'Other documents were being signed at the same moment. Try again.');
  }

  /* Sends one claimed submission and records the answer. */
  async function sendClaimed(submission, target, send) {
    const res = await send(target, { invoiceHash: submission.invoice_hash, uuid: submission.document_uuid, signedXml: submission.signed_xml });
    const outcome = classifySubmissionResponse(submission.mode, res);
    const at = now();
    let error = outcome.error;
    if (outcome.clearedXml) {
      let same = false;
      try { same = invoiceHash(outcome.clearedXml) === submission.invoice_hash; } catch { same = false; }
      if (!same) error = 'The cleared XML returned by ZATCA does not hash to the submitted invoice hash; check it before sharing.';
    }
    // Only a transport failure (no verdict from ZATCA) is ever sent again by itself; anything else waits for a person.
    const failureKind = outcome.status === 'failed' ? (outcome.automatic ? 'transport' : 'held') : null;
    const retryable = submission.environment !== 'production' && failureKind === 'transport' && submission.mode !== 'compliance' && submission.attempt_count < MAX_ATTEMPTS;
    const final = outcome.status !== 'failed';
    const saved = await repo.finishSubmission(submission.id, submission.attempt_count, {
      status: outcome.status, failure_kind: failureKind, http_status: outcome.httpStatus, zatca_response: outcome.response, last_error: error || null,
      ...(outcome.clearedXml ? { cleared_xml: outcome.clearedXml } : {}),
      next_attempt_at: retryable ? new Date(at.getTime() + backoffMs(submission.attempt_count)).toISOString() : null,
      completed_at: final ? at.toISOString() : null,
    }, { authority_status: authorityStatus(res && res.body), messages: validationMessages(res && res.body) });
    return saved || { ...submission, status: outcome.status };
  }

  /* The onboarding compliance check: signs and sends the sample documents with the compliance CSID. */
  async function runComplianceChecks(environment, actor) {
    environmentOf(environment);
    const [config, device, settings] = await Promise.all([repo.getConfig(), deviceOf(environment), repo.getSettings()]);
    const target = targetFor(environment, config);
    if (DEVICE_STATUSES.indexOf(device.status) < 2 || !device.compliance_certificate || !device.secrets?.compliance_secret || !device.secrets?.private_key) {
      fail(409, 'NO_COMPLIANCE_CSID', 'Request the compliance CSID first.');
    }
    const seller = sellerFromSettings(settings);
    const certificate = certificateFromToken(device.compliance_certificate);
    const runId = `${now().getTime().toString(36)}${crypto.randomBytes(2).toString('hex')}`.toUpperCase();
    const samples = complianceSamples(seller, device.csr_subject?.invoiceType || device.device_fields?.invoice_type, runId, now());
    if (!samples.length) fail(409, 'NO_DOCUMENT_TYPES', 'The device CSR names no document type.');
    const documents = [];
    for (const sample of samples) {
      const { submission } = await signAndCommit({ environment, mode: 'compliance', documentType: sample.kind, key: sample.key, input: sample.input, seller,
        certificate, privateKey: device.secrets.private_key, actor });
      const claim = await repo.claimSubmission(submission.id, now().toISOString(), STALE_ATTEMPT_SECONDS);
      if (!claim?.claimed) fail(409, 'IN_PROGRESS', 'The compliance check is already running.');
      const saved = await sendClaimed(claim.submission, target, (t, doc) => api.complianceInvoice(t, { token: device.compliance_certificate, secret: device.secrets.compliance_secret, ...doc }));
      const summary = validationSummary(saved.zatca_response);
      documents.push({ label: sample.label, number: sample.input.number, submission_id: saved.id, status: saved.status, http_status: saved.http_status ?? null,
        errors: summary.errors, warnings: summary.warnings, error: saved.last_error || null });
      if (saved.status === 'failed') break; // no answer: stop instead of sending the rest into the same fault
    }
    const passed = documents.length === samples.length && documents.every(d => d.status === 'accepted' || d.status === 'accepted_with_warnings');
    const results = { run_id: runId, at: now().toISOString(), expected: samples.length, passed, documents };
    const keepStatus = DEVICE_STATUSES.indexOf(device.status) > 3 ? device.status : passed ? 'compliance_passed' : 'compliance_csid';
    await repo.saveDevice(environment, { status: keepStatus, compliance_results: results, last_error: passed ? null : 'The compliance check did not pass; see the results.' }, undefined, actor);
    return { results, device: deviceView(await deviceOf(environment), settings) };
  }

  /* Compliance request id -> the production CSID of this environment (the certificate documents are signed with). */
  async function requestProductionCsid(environment, actor) {
    environmentOf(environment);
    const [config, device] = await Promise.all([repo.getConfig(), deviceOf(environment)]);
    const target = targetFor(environment, config);
    if (device.status !== 'compliance_passed' && device.status !== 'onboarded') fail(409, 'COMPLIANCE_NOT_PASSED', 'Run the compliance check and pass it first.');
    if (!device.compliance_certificate || !device.compliance_request_id || !device.secrets?.compliance_secret) fail(409, 'NO_COMPLIANCE_CSID', 'Request the compliance CSID first.');
    const res = await api.productionCsid(target, { token: device.compliance_certificate, secret: device.secrets.compliance_secret, complianceRequestId: device.compliance_request_id });
    if (res.status !== 200 || !res.body?.binarySecurityToken || !res.body?.secret) {
      const message = describeRefusal(res.status === 200 ? { status: 200, body: { message: 'The answer carried no CSID.' } } : res);
      await repo.saveDevice(environment, { status: device.status, last_error: message }, undefined, actor);
      fail(502, 'ZATCA_REFUSED', `The production CSID was not issued. ${message}`);
    }
    const token = String(res.body.binarySecurityToken);
    if (!keyMatchesCertificate(device.secrets.private_key, certificateFromToken(token))) {
      await repo.saveDevice(environment, { status: device.status, last_error: 'The certificate ZATCA returned does not belong to this device key.' }, undefined, actor);
      fail(502, 'CSID_KEY_MISMATCH', 'The certificate ZATCA returned does not belong to this device key; nothing was saved.');
    }
    const facts = certificateFacts(token, now());
    await repo.saveDevice(environment, {
      status: 'onboarded', certificate: token, certificate_request_id: String(res.body.requestID ?? ''), certificate_expires_at: facts?.valid_to || null, last_error: null,
    }, { ...device.secrets, api_secret: String(res.body.secret) }, actor);
    return deviceView(await deviceOf(environment), await repo.getSettings());
  }

  async function switchEnvironment(environment, actor) {
    environmentOf(environment);
    const config = await repo.getConfig();
    if (environment === 'production') {
      const blockers = productionBlockers(config, environmentLabel);
      if (blockers.length) fail(409, 'PRODUCTION_DISABLED', `Production cannot be made active: ${blockers.map(b => b.en).join(' ')}`, { reasons: blockers });
      if ((await repo.getSettings())?.native_invoice_issuing_enabled !== true) {
        fail(409, 'ISSUANCE_DISABLED', 'Native invoice issuance is off. Production onboarding does not authorize cutover.');
      }
      const device = await deviceOf(environment);
      if (!hasCsid(device) || ['expired', 'unreadable', 'none'].includes(certificateHealth(certificateFacts(device.certificate, now()), now()).state)) {
        fail(409, 'NOT_ONBOARDED', 'A valid production signing certificate is required before activation.');
      }
    }
    await repo.setActiveEnvironment(environment, actor);
    return { active_environment: environment };
  }

  /* Builds, chains and signs one native document for the active environment. ref: { invoiceId, doc, noteId }.
     Idempotent: a document already prepared for this environment is returned as it is. */
  async function prepareSubmission(ref, actor, { expectedEnvironment } = {}) {
    const config = await repo.getConfig();
    const environment = config.active_environment;
    if (expectedEnvironment && environment !== expectedEnvironment) {
      fail(409, 'ENVIRONMENT_CHANGED', 'The active ZATCA environment changed. Nothing was prepared.');
    }
    if (environment === 'production') {
      const blockers = productionBlockers(config, environmentLabel);
      if (blockers.length) fail(409, 'PRODUCTION_DISABLED', `ZATCA production is off: ${blockers.map(b => b.en).join(' ')} Nothing was prepared.`, { reasons: blockers });
    }
    const document = await repo.loadDocument(ref); // refuses anything that is not a posted native document
    await checkSale(environment, document);
    const existing = await repo.findLatestSubmission(environment, document.key);
    if (existing) return { created: false, submission: publicSubmission(existing, now()) };
    refuseTestDataInProduction(environment, productionDocumentBlockers(document), 'prepared');
    const device = await deviceOf(environment);
    if (!device.certificate || !device.secrets?.private_key) fail(409, 'NOT_ONBOARDED', `The ${environment} device has no CSID certificate to sign with. Nothing was prepared.`);
    const facts = certificateFacts(device.certificate, now());
    if (!facts || facts.unreadable) fail(409, 'NOT_ONBOARDED', 'The stored CSID certificate cannot be read. Nothing was prepared.');
    if (facts.expired) fail(409, 'CERTIFICATE_EXPIRED', `The ${environment} CSID certificate expired on ${facts.valid_to.slice(0, 10)}. Nothing was prepared.`);
    const result = await signAndCommit({
      environment, documentType: document.kind, key: document.key, invoiceId: document.inv.id, noteId: document.note ? document.note.id : null,
      input: document.input, seller: document.seller, certificate: certificateFromToken(device.certificate), privateKey: device.secrets.private_key, actor,
    });
    return { created: result.created, submission: publicSubmission(result.submission, now()) };
  }

  /* Sends one prepared submission. manual: a person pressed Send / Retry (skips the back-off wait, not the guards).
     Returns { sent, reason?, submission }. */
  async function submit(id, { manual = false } = {}) {
    const submission = await repo.getSubmission(id);
    if (!submission) fail(404, 'NOT_FOUND', 'Submission not found.');
    const view = row => publicSubmission(row, now());
    if (submission.mode === 'compliance') fail(409, 'COMPLIANCE_SAMPLE', 'Compliance samples are sent by the compliance check, not one by one.');
    if (submission.status === 'accepted' || submission.status === 'accepted_with_warnings') return { sent: false, reason: 'already accepted', submission: view(submission) };
    if (submission.status === 'rejected') fail(409, 'REJECTED_FINAL', 'ZATCA rejected this document. It is never sent again as it is.');
    const config = await repo.getConfig();
    const target = targetFor(submission.environment, config); // production and test-database guards
    if (submission.environment === 'production' && config.active_environment !== 'production') {
      fail(409, 'PRODUCTION_INACTIVE', 'Production is not active. Nothing was sent.');
    }
    refuseTestDataInProduction(submission.environment, syntheticMarkersOfXml(submission.document_number, submission.signed_xml), 'sent');
    const device = await deviceOf(submission.environment);
    if (!hasCsid(device)) {
      const noted = await repo.noteSubmission(submission.id, { last_error: 'not onboarded' });
      return { sent: false, reason: 'not onboarded', submission: view(noted || { ...submission, last_error: 'not onboarded' }) };
    }
    if (!manual) {
      if (submission.attempt_count >= MAX_ATTEMPTS) return { sent: false, reason: 'attempts exhausted', submission: view(submission) };
      if (submission.next_attempt_at && new Date(submission.next_attempt_at).getTime() > now().getTime()) return { sent: false, reason: 'not due', submission: view(submission) };
    }
    {
      const document = await repo.loadDocument({ invoiceId: submission.invoice_id, noteId: submission.note_id,
        doc: submission.document_type === 'credit_note' && !submission.note_id ? 'credit_note' : 'invoice' });
      await checkSale(submission.environment, document, submission);
      if (submission.environment === 'production' && (submission.status === 'submitted' || submission.status === 'failed')) {
        fail(409, 'REVIEW_REQUIRED', 'An earlier attempt has an uncertain outcome. Reconcile it before sending.');
      }
    }
    const claim = await repo.claimSubmission(submission.id, now().toISOString(), STALE_ATTEMPT_SECONDS);
    if (!claim) fail(404, 'NOT_FOUND', 'Submission not found.');
    if (!claim.claimed) return { sent: false, reason: claim.status === 'submitted' ? 'in progress' : `already ${claim.status}`, submission: view({ ...submission, status: claim.status }) };
    const credentials = { token: device.certificate, secret: device.secrets.api_secret };
    const send = claim.submission.mode === 'clearance' ? (t, doc) => api.clearInvoice(t, { ...credentials, ...doc }) : (t, doc) => api.reportInvoice(t, { ...credentials, ...doc });
    const saved = await sendClaimed(claim.submission, target, send);
    return { sent: true, submission: view(saved) };
  }

  /* Sends what is due: queued documents and failed ones whose wait is over. Stops at the first guard refusal. */
  async function processDue({ limit = 20 } = {}) {
    const config = await repo.getConfig();
    const at = now();
    const batchSize = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const recovery = [];
    const start = cutoverTime(process.env.ZATCA_NATIVE_ACTIVATED_AT);
    if (config.active_environment === 'production' && !productionBlockers(config, environmentLabel).length &&
        Number.isFinite(start) && start <= at.getTime()) {
      let candidates = [];
      try {
        candidates = await repo.listUnprepared(new Date(start).toISOString(), at.toISOString(), Math.min(batchSize, 5));
      } catch (error) {
        if (!(error instanceof ZatcaStoreError)) throw error;
        recovery.push({ status: 'review', reason: error.code });
      }
      for (const ref of candidates) {
        try {
          const result = await prepareSubmission(ref, null, { expectedEnvironment: 'production' });
          recovery.push({ ...ref, status: result.created ? 'prepared' : 'already_prepared' });
        } catch (error) {
          if (!(error instanceof ZatcaStoreError)) throw error;
          recovery.push({ ...ref, status: 'review', reason: error.code });
        }
      }
    }
    const due = await repo.listDue(config.active_environment, at.toISOString(), MAX_ATTEMPTS, batchSize);
    const results = [];
    for (const row of due) {
      try {
        const r = await submit(row.id);
        results.push({ id: row.id, document_number: row.document_number, sent: r.sent, status: r.submission.status, reason: r.reason || null });
        if (!r.sent && r.reason === 'not onboarded') break;
      } catch (error) {
        if (!(error instanceof ZatcaStoreError)) throw error;
        results.push({ id: row.id, document_number: row.document_number, sent: false, status: row.status, reason: error.code });
        break;
      }
    }
    return { environment: config.active_environment, considered: due.length, results, recovery };
  }

  /* Open simplified documents and the time left to the 24-hour limit; overdue ones first. */
  async function deadlines() {
    const config = await repo.getConfig();
    const at = now();
    const open = (await repo.listOpenReporting(config.active_environment)).map(row => ({
      id: row.id, document_number: row.document_number, document_type: row.document_type, status: row.status, attempt_count: row.attempt_count, ...deadlineState(row, at),
    })).sort((a, b) => a.time_left_ms - b.time_left_ms);
    return { environment: config.active_environment, as_of: at.toISOString(), open, overdue_count: open.filter(o => o.overdue).length };
  }

  async function listSubmissions(filters = {}) {
    const clean = {
      environment: ENVIRONMENTS.includes(filters.environment) ? filters.environment : null,
      status: SUBMISSION_STATUSES.includes(filters.status) ? filters.status : null,
      mode: ['reporting', 'clearance', 'compliance'].includes(filters.mode) ? filters.mode : null,
      document_type: ['invoice', 'credit_note', 'debit_note'].includes(filters.document_type) ? filters.document_type : null,
      q: String(filters.q || '').replace(/[%_,()\\*]/g, '').trim().slice(0, 60) || null,
      limit: Math.min(Math.max(Number(filters.limit) || 25, 1), 100), offset: Math.max(Number(filters.offset) || 0, 0),
    };
    const day = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
    clean.failure_kind = FAILURE_KINDS.includes(filters.failure_kind) ? filters.failure_kind : null;
    clean.from = day(filters.from); clean.to = day(filters.to);
    const { rows, total } = await repo.listSubmissions(clean);
    return { submissions: await withNextStep(rows), total, limit: clean.limit, offset: clean.offset };
  }

  /* Public rows with what replaced each rejected one and the next step for each. */
  async function withNextStep(rows) {
    const rejected = rows.filter(r => r.status === 'rejected').map(r => r.id);
    const successors = rejected.length ? await repo.listSuccessors(rejected) : [];
    const byOld = new Map(successors.map(s => [s.supersedes_id, s]));
    return rows.map(r => {
      const view = publicSubmission(r, now());
      const next = byOld.get(r.id) || null;
      const guidance = correctionGuidance(view, { replacedBy: next, maxAttempts: MAX_ATTEMPTS });
      return { ...view, replaced_by: next ? { id: next.id, revision: next.revision, icv: next.icv, status: next.status } : null,
        next_step: { code: guidance.code, tone: guidance.tone, title: guidance.title, actions: view.mode === 'compliance' ? { retry: false, reissue: false, reissue_needs_confirmation: false } : guidance.actions } };
    });
  }

  async function historyForInvoice(invoiceId) {
    return withNextStep(await repo.listForInvoice(String(invoiceId)));
  }

  /* Where a stored document sits on the chain: its counter, the head, and whether its previous hash really is the
     hash of the document before it. */
  async function chainPosition(row) {
    const head = await repo.getChainHead(row.environment);
    const icv = Number(row.icv);
    const before = icv > 1 ? await repo.getByIcv(row.environment, icv - 1) : null;
    const linked = icv === 1 ? row.previous_hash === INITIAL_PIH : !!before && before.invoice_hash === row.previous_hash;
    return { environment: row.environment, icv, head_icv: Number(head?.last_icv || 0), is_head: Number(head?.last_icv || 0) === icv, first: icv === 1,
      previous: before ? { icv: icv - 1, document_number: before.document_number } : null, linked };
  }

  /* One submission with everything a person needs to act on it: ZATCA's messages per attempt, its revisions, its
     place on the chain and the next step. Never the XML. */
  async function submissionDetail(id) {
    const row = await repo.getSubmission(id);
    if (!row) fail(404, 'NOT_FOUND', 'Submission not found.');
    const [events, revisions, chain] = await Promise.all([repo.listEvents(row.id), repo.listRevisions(row.environment, row.root_key || row.document_key), chainPosition(row)]);
    const [view] = await withNextStep([row]);
    const next = revisions.find(r => r.supersedes_id === row.id) || null;
    const guidance = row.mode === 'compliance' ? null : correctionGuidance(view, { replacedBy: next, maxAttempts: MAX_ATTEMPTS });
    return { submission: view, chain, guidance,
      events: events.map(e => ({ id: e.id, event: e.event, attempt: e.attempt ?? null, outcome: e.outcome || null, failure_kind: e.failure_kind || null, http_status: e.http_status ?? null,
        authority_status: e.authority_status || null, messages: Array.isArray(e.messages) ? e.messages : [], detail: e.detail || null, at: e.created_at })),
      revisions: revisions.map(r => ({ id: r.id, revision: r.revision || 1, icv: Number(r.icv), status: r.status, created_at: r.created_at, supersedes_id: r.supersedes_id || null })) };
  }

  /* What the invoice screen shows for one document (the invoice, its full credit note, or one of its notes) in the
     active environment. Read-only; ref as for prepareSubmission. */
  async function documentStatus(ref) {
    const config = await repo.getConfig();
    const environment = config.active_environment;
    const base = { environment, eligible: true, reason: null, document: null, prepared: false, submission: null, chain: null, guidance: null, revisions: [], signing: null };
    let document;
    try { document = await repo.loadDocument(ref); }
    catch (error) {
      if (error instanceof ZatcaStoreError && (error.code === 'NOT_NATIVE' || error.code === 'NOT_POSTED')) {
        const ar = error.code === 'NOT_NATIVE' ? 'المستندات المستوردة من SmartLife لا تُرسل إلى هيئة الزكاة من هذا التطبيق.' : 'يُجهَّز المستند لهيئة الزكاة بعد ترحيله فقط.';
        return { ...base, eligible: false, reason: { code: error.code, en: error.message, ar } };
      }
      throw error;
    }
    const device = await deviceOf(environment);
    const health = certificateHealth(certificateFacts(device.certificate, now()), now());
    const signing = { can_sign: !!(device.certificate && device.secrets?.private_key) && !['expired', 'unreadable', 'none'].includes(health.state), can_send: hasCsid(device), certificate: { state: health.state, days_left: health.days_left, valid_to: health.valid_to } };
    const info = { kind: document.kind, number: String(document.input.number), key: document.key, standard: !!document.input.customerVat };
    const revisions = await repo.listRevisions(environment, document.key);
    const latest = revisions.length ? revisions[revisions.length - 1] : null;
    if (!latest) return { ...base, document: info, signing, guidance: correctionGuidance(null) };
    const [view] = await withNextStep([latest]);
    return { ...base, document: info, prepared: true, submission: view, chain: await chainPosition(latest), signing,
      guidance: correctionGuidance(view, { replacedBy: null, maxAttempts: MAX_ATTEMPTS }),
      revisions: revisions.map(r => ({ id: r.id, revision: r.revision || 1, icv: Number(r.icv), status: r.status, created_at: r.created_at })) };
  }

  /* After a rejection: builds and signs the same native document again on the current chain head and stores it as
     the next revision. Idempotent: a rejected document that already has its replacement returns that replacement.
     confirm: required when ZATCA's findings point at the document's own content (a re-issue would repeat it). */
  async function reissue(id, { confirm = false } = {}, actor) {
    const old = await repo.getSubmission(id);
    if (!old) fail(404, 'NOT_FOUND', 'Submission not found.');
    if (old.mode === 'compliance') fail(409, 'COMPLIANCE_SAMPLE', 'Compliance samples are not re-issued; run the compliance check again.');
    const config = await repo.getConfig();
    const environment = old.environment;
    if (environment !== config.active_environment) fail(409, 'NOT_ACTIVE_ENVIRONMENT', `This document belongs to ${environment}; the active environment is ${config.active_environment}. Nothing was prepared.`);
    if (environment === 'production') {
      const blockers = productionBlockers(config, environmentLabel);
      if (blockers.length) fail(409, 'PRODUCTION_DISABLED', `ZATCA production is off: ${blockers.map(b => b.en).join(' ')} Nothing was prepared.`, { reasons: blockers });
    }
    const [successor] = await repo.listSuccessors([old.id]);
    if (successor) return { created: false, submission: (await withNextStep([successor]))[0] };
    if (old.status !== 'rejected') fail(409, 'NOT_REJECTED', `Only a document ZATCA rejected can be re-issued; this one is ${old.status}.`);
    const guidance = correctionGuidance(publicSubmission(old, now()), { maxAttempts: MAX_ATTEMPTS });
    if (guidance.actions.reissue_needs_confirmation && !confirm) {
      fail(409, 'CONFIRM_REISSUE', `${guidance.title.en} Re-issuing signs the same content again with a new counter. Confirm to do it anyway.`, { guidance: { code: guidance.code, title: guidance.title, steps: guidance.steps } });
    }
    const ref = { invoiceId: old.invoice_id, noteId: old.note_id || null, doc: old.document_type === 'credit_note' && !old.note_id ? 'credit_note' : 'invoice' };
    const document = await repo.loadDocument(ref); // the posted document as it is, with the seller details of Settings as they are now
    await checkSale(environment, document, old, derivedUuid(`${document.key}:revision:${Number(old.revision || 1) + 1}`));
    const rootKey = old.root_key || old.document_key;
    if (document.key !== rootKey) fail(409, 'DOCUMENT_MISMATCH', 'The stored submission does not belong to this document. Nothing was prepared.');
    refuseTestDataInProduction(environment, productionDocumentBlockers(document), 'prepared');
    const device = await deviceOf(environment);
    if (!device.certificate || !device.secrets?.private_key) fail(409, 'NOT_ONBOARDED', `The ${environment} device has no CSID certificate to sign with. Nothing was prepared.`);
    const facts = certificateFacts(device.certificate, now());
    if (!facts || facts.unreadable) fail(409, 'NOT_ONBOARDED', 'The stored CSID certificate cannot be read. Nothing was prepared.');
    if (facts.expired) fail(409, 'CERTIFICATE_EXPIRED', `The ${environment} CSID certificate expired on ${facts.valid_to.slice(0, 10)}. Nothing was prepared.`);
    const revision = Number(old.revision || 1) + 1;
    const result = await signAndCommit({
      environment, documentType: document.kind, key: `${rootKey}#r${revision}`, invoiceId: document.inv.id, noteId: document.note ? document.note.id : null,
      // A new XML document is a new instance: it carries its own UUID, derived from the document and the revision.
      input: { ...document.input, uuid: derivedUuid(`${rootKey}:revision:${revision}`) }, seller: document.seller,
      certificate: certificateFromToken(device.certificate), privateKey: device.secrets.private_key, actor,
      commit: payload => repo.reissueSubmission({ ...payload, supersedes_id: old.id }),
    });
    return { created: result.created, submission: (await withNextStep([result.submission]))[0] };
  }

  /* kind: 'signed' (what was sent) or 'cleared' (what ZATCA returned for a standard document). */
  async function xmlOf(id, kind = 'signed') {
    const row = await repo.getSubmission(id);
    if (!row) fail(404, 'NOT_FOUND', 'Submission not found.');
    const xml = kind === 'cleared' ? row.cleared_xml : row.signed_xml;
    if (!xml) fail(404, 'NO_XML', kind === 'cleared' ? 'ZATCA has not returned a cleared XML for this document.' : 'No signed XML is stored.');
    return { xml, filename: `${String(row.document_number).replace(/[^A-Za-z0-9._-]/g, '_')}-${kind}.xml` };
  }

  return { status, saveDeviceFields, generateCsr, requestComplianceCsid, runComplianceChecks, requestProductionCsid, switchEnvironment,
    prepareSubmission, submit, processDue, deadlines, listSubmissions, historyForInvoice, xmlOf,
    certificateMonitor, certificateHistory, startRenewal, completeRenewal, cancelRenewal, submissionDetail, documentStatus, reissue };
}

/* ---------- Supabase storage ---------- */

function supabaseRepository(sb) {
  const { encryptSecrets, decryptSecrets } = require('./zatcaSecrets');
  const { loadZatcaDocument, ZatcaDocumentError } = require('./zatcaDocuments');
  const check = (error, what) => {
    if (!error) return;
    const message = String(error.message || '');
    console.error('[zatca store]', what, message.slice(0, 300));
    if (/ACC:ZATCA_PRODUCTION_DISABLED/.test(message)) throw new ZatcaStoreError(409, 'PRODUCTION_DISABLED', 'ZATCA production is off in the database. Nothing was sent.');
    if (/ACC:ZATCA_SYNTHETIC_DOCUMENT/.test(message)) throw new ZatcaStoreError(409, 'TEST_DATA_IN_PRODUCTION', 'The database refused this document for ZATCA production: it carries a test marker. Nothing was sent.');
    if (/ACC:ZATCA_NOT_NATIVE/.test(message)) throw new ZatcaStoreError(409, 'NOT_NATIVE', 'The database refused this document: only posted documents created in this app are submitted to ZATCA.');
    if (/ACC:ZATCA_NOT_REISSUABLE|ACC:ZATCA_SUBMISSION_NOT_FOUND/.test(message)) throw new ZatcaStoreError(409, 'NOT_REISSUABLE', 'This document cannot be re-issued.');
    throw new ZatcaStoreError(503, 'STORAGE_UNAVAILABLE', 'ZATCA storage is not available (are migrations v15 and v22 applied?).');
  };
  return {
    async checkSale(environment, document, row, uuid, time) {
      const { eligibility, legacyCollision } = require('./zatcaCutover');
      if (environment !== 'production') return 'PRODUCTION_INACTIVE';
      const reason = eligibility(document, process.env.ZATCA_NATIVE_ACTIVATED_AT, time, row);
      if (reason) return reason;
      if (await legacyCollision(sb, document, uuid || row?.document_uuid || document.input.uuid, row?.invoice_hash)) return 'LEGACY_REVIEW';
      return null;
    },
    async getConfig() {
      const { data, error } = await sb.from('acc_zatca_config').select('*').eq('id', true).maybeSingle();
      check(error, 'config');
      if (!data) throw new ZatcaStoreError(503, 'STORAGE_UNAVAILABLE', 'ZATCA storage is not available (is migration v15 applied?).');
      return data;
    },
    async setActiveEnvironment(environment, actor) {
      const { error } = await sb.from('acc_zatca_config').update({ active_environment: environment, updated_by: actor || null, updated_at: new Date().toISOString() }).eq('id', true);
      check(error, 'set environment');
    },
    async getSettings() {
      const { data, error } = await sb.from('acc_settings').select('*').limit(1).maybeSingle();
      check(error, 'settings');
      return data || null;
    },
    async getDevice(environment) {
      const { data, error } = await sb.from('acc_zatca_devices').select('*').eq('environment', environment).maybeSingle();
      check(error, 'device');
      if (!data) return null;
      const { secret_ciphertext, secret_iv, secret_tag, ...row } = data;
      return { ...row, secrets: secret_ciphertext ? decryptSecrets(data) : {} };
    },
    /* secrets: undefined keeps the stored secrets; an object replaces them (encrypted). */
    async saveDevice(environment, patch, secrets, actor) {
      const row = { ...patch, updated_by: actor || null, updated_at: new Date().toISOString(), ...(secrets === undefined ? {} : encryptSecrets(secrets, environment)) };
      const { data: existing, error: e1 } = await sb.from('acc_zatca_devices').select('environment').eq('environment', environment).maybeSingle();
      check(e1, 'device');
      const { error } = existing
        ? await sb.from('acc_zatca_devices').update(row).eq('environment', environment)
        : await sb.from('acc_zatca_devices').insert({ environment, ...row });
      check(error, 'save device');
    },
    async loadDocument(ref) {
      try { return await loadZatcaDocument(sb, ref); }
      catch (error) { if (error instanceof ZatcaDocumentError) throw new ZatcaStoreError(error.status, error.code, error.message); throw error; }
    },
    async getChainHead(environment) {
      const { data, error } = await sb.from('acc_zatca_chain_heads').select('last_icv,last_hash').eq('environment', environment).maybeSingle();
      check(error, 'chain head');
      return data || null;
    },
    async findSubmission(environment, documentKey) {
      const { data, error } = await sb.from('acc_zatca_submissions').select(SUBMISSION_COLUMNS).eq('environment', environment).eq('document_key', documentKey).maybeSingle();
      check(error, 'find submission');
      return data || null;
    },
    /* The newest revision of a document (the first one, or the replacement of a rejected one). */
    async findLatestSubmission(environment, rootKey) {
      const { data, error } = await sb.from('acc_zatca_submissions').select(SUBMISSION_COLUMNS).eq('environment', environment).eq('root_key', rootKey).order('revision', { ascending: false }).limit(1);
      check(error, 'find latest submission');
      return (data && data[0]) || null;
    },
    async listRevisions(environment, rootKey) {
      const { data, error } = await sb.from('acc_zatca_submissions').select(SUBMISSION_COLUMNS).eq('environment', environment).eq('root_key', rootKey).order('revision', { ascending: true }).limit(100);
      check(error, 'revisions');
      return data || [];
    },
    async listSuccessors(ids) {
      const clean = (ids || []).filter(id => /^[0-9a-f-]{36}$/i.test(String(id)));
      if (!clean.length) return [];
      const { data, error } = await sb.from('acc_zatca_submissions').select(SUBMISSION_COLUMNS).in('supersedes_id', clean);
      check(error, 'successors');
      return data || [];
    },
    async getByIcv(environment, icv) {
      const { data, error } = await sb.from('acc_zatca_submissions').select('id,icv,invoice_hash,document_number').eq('environment', environment).eq('icv', icv).maybeSingle();
      check(error, 'chain neighbour');
      return data || null;
    },
    async reissueSubmission(payload) {
      const { data, error } = await sb.rpc('acc_zatca_reissue_submission', { p: payload });
      check(error, 'reissue submission');
      return data;
    },
    async listEvents(submissionId) {
      const { data, error } = await sb.from('acc_zatca_submission_events').select('id,event,attempt,outcome,failure_kind,http_status,authority_status,messages,detail,created_at')
        .eq('submission_id', submissionId).order('id', { ascending: true }).limit(200);
      check(error, 'submission events');
      return data || [];
    },
    async listCertificates(environment) {
      const { data, error } = await sb.from('acc_zatca_certificates').select('id,generation,certificate,request_id,valid_to,status,origin,first_icv,activated_at,retired_at,retired_reason')
        .eq('environment', environment).order('generation', { ascending: false }).limit(50);
      check(error, 'certificates');
      return data || [];
    },
    /* Replaces the certificate only if it is still the one the caller saw (generation). Returns false otherwise. */
    async replaceDeviceCertificate(environment, generation, patch, secrets, actor) {
      const row = { ...patch, updated_by: actor || null, updated_at: new Date().toISOString(), ...encryptSecrets(secrets, environment) };
      const { data, error } = await sb.from('acc_zatca_devices').update(row).eq('environment', environment).eq('certificate_generation', generation).select('environment');
      check(error, 'replace certificate');
      return !!(data && data.length);
    },
    async commitSubmission(payload) {
      const { data, error } = await sb.rpc('acc_zatca_commit_submission', { p: payload });
      check(error, 'commit submission');
      return data;
    },
    async getSubmission(id) {
      if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
      const { data, error } = await sb.from('acc_zatca_submissions').select('*').eq('id', id).maybeSingle();
      check(error, 'submission');
      return data || null;
    },
    async claimSubmission(id, at, staleSeconds) {
      const { data, error } = await sb.rpc('acc_zatca_claim_submission', { p_id: id, p_now: at, p_stale_seconds: staleSeconds });
      check(error, 'claim submission');
      return data;
    },
    /* The outcome of one attempt and its log row, in one transaction (acc_zatca_finish_submission, migration v22). */
    async finishSubmission(id, attemptCount, patch, log = {}) {
      const { data, error } = await sb.rpc('acc_zatca_finish_submission', { p_id: id, p_attempt: attemptCount, p: { ...patch, authority_status: log.authority_status || null, messages: log.messages || [] } });
      check(error, 'finish submission');
      return data || null;
    },
    async noteSubmission(id, patch) {
      const { data, error } = await sb.from('acc_zatca_submissions').update({ ...patch, updated_at: new Date().toISOString() })
        .eq('id', id).in('status', ['queued', 'failed']).select(SUBMISSION_COLUMNS).maybeSingle();
      check(error, 'note submission');
      return data || null;
    },
    async listUnprepared(start, end, limit) {
      const { data: settings, error } = await sb.from('acc_settings')
        .select('native_invoice_issuing_enabled').limit(1).maybeSingle();
      check(error, 'recovery settings');
      if (settings?.native_invoice_issuing_enabled !== true) return [];
      // Filter out every existing submission, including rejected and uncertain attempts.
      const invoice = type => sb.from('acc_invoices')
        .select('id,posted_at,reversed_at,existing:acc_zatca_submissions!acc_zatca_submissions_invoice_id_fkey()')
        .eq('source', 'native').gt('created_at', start).gt('posted_at', start).lte('posted_at', end)
        .eq('existing.environment', 'production').eq('existing.document_type', type)
        .is('existing.note_id', null).is('existing', null);
      const results = await Promise.all([
        invoice('invoice').order('posted_at').order('id').limit(limit),
        invoice('credit_note').gt('reversed_at', start).lte('reversed_at', end).not('credit_note_number', 'is', null)
          .order('reversed_at').order('id').limit(limit),
        sb.from('acc_adjustment_notes')
          .select('id,invoice_id,created_at,original:acc_invoices!acc_adjustment_notes_invoice_id_fkey!inner(),existing:acc_zatca_submissions!acc_zatca_submissions_note_id_fkey()')
          .eq('doc_type', 'invoice').not('note_number', 'is', null).not('journal_entry_id', 'is', null)
          .gt('created_at', start).lte('created_at', end)
          .eq('original.source', 'native').gt('original.created_at', start).gt('original.posted_at', start)
          .eq('existing.environment', 'production').is('existing', null)
          .order('created_at').order('id').limit(limit),
      ]);
      for (const result of results) check(result.error, 'unprepared production documents');
      const [invoices, reversals, notes] = results.map(result => result.data || []);
      return [
        ...invoices.map(row => ({ invoiceId: row.id, doc: 'invoice', issued: row.posted_at })),
        ...reversals.map(row => ({ invoiceId: row.id, doc: 'credit_note', issued: row.reversed_at })),
        ...notes.map(row => ({ invoiceId: row.invoice_id, noteId: row.id, issued: row.created_at })),
      ].sort((a, b) => Date.parse(a.issued) - Date.parse(b.issued)).slice(0, limit)
        .map(({ issued, ...ref }) => ref);
    },
    async listDue(environment, at, maxAttempts, limit) {
      const queue = sb.from('acc_zatca_submissions').select('id,document_number,status,attempt_count,next_attempt_at')
        .eq('environment', environment).in('mode', ['reporting', 'clearance']);
      const due = environment === 'production' ? queue.eq('status', 'queued').eq('attempt_count', 0)
        : queue.in('status', ['queued', 'failed']).lt('attempt_count', maxAttempts).or(`status.eq.queued,next_attempt_at.lte.${at}`);
      const { data, error } = await due.order('deadline_at', { ascending: true, nullsFirst: false }).order('created_at', { ascending: true }).limit(limit);
      check(error, 'due submissions');
      return (data || []).filter(r => r.status === 'queued' || r.next_attempt_at);
    },
    async listOpenReporting(environment) {
      const { data, error } = await sb.from('acc_zatca_submissions').select('id,document_number,document_type,status,attempt_count,deadline_at')
        .eq('environment', environment).eq('mode', 'reporting').in('status', ['queued', 'failed', 'submitted']).order('deadline_at', { ascending: true }).limit(500);
      check(error, 'open reporting');
      return data || [];
    },
    async listSubmissions(f) {
      let query = sb.from('acc_zatca_submissions').select(SUBMISSION_COLUMNS, { count: 'exact' });
      for (const key of ['environment', 'status', 'mode', 'document_type', 'failure_kind']) if (f[key]) query = query.eq(key, f[key]);
      if (f.q) query = query.ilike('document_number', `%${f.q}%`);
      if (f.from) query = query.gte('created_at', `${f.from}T00:00:00Z`);
      if (f.to) query = query.lte('created_at', `${f.to}T23:59:59.999Z`);
      const { data, error, count } = await query.order('created_at', { ascending: false }).range(f.offset, f.offset + f.limit - 1);
      check(error, 'list submissions');
      return { rows: data || [], total: count ?? (data || []).length };
    },
    async listForInvoice(invoiceId) {
      if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) return [];
      const { data, error } = await sb.from('acc_zatca_submissions').select(SUBMISSION_COLUMNS).eq('invoice_id', invoiceId).order('created_at', { ascending: false }).limit(200);
      check(error, 'invoice submissions');
      return data || [];
    },
    async countByStatus(environment) {
      const { data, error } = await sb.from('acc_zatca_submissions').select('status').eq('environment', environment).in('mode', ['reporting', 'clearance']).limit(10000);
      check(error, 'count submissions');
      const counts = Object.fromEntries(SUBMISSION_STATUSES.map(s => [s, 0]));
      for (const row of data || []) counts[row.status] = (counts[row.status] || 0) + 1;
      return counts;
    },
  };
}

/* The store as the routes use it: Supabase storage and the platform fetch. */
function zatcaStoreFor(sb) {
  const { createZatcaApi } = require('./zatcaApi');
  return createZatcaStore({ repo: supabaseRepository(sb), api: createZatcaApi({ fetch: (input, init) => fetch(input, init) }) });
}

module.exports = {
  ZatcaStoreError, createZatcaStore, supabaseRepository, zatcaStoreFor,
  MAX_ATTEMPTS, BACKOFF_BASE_MS, BACKOFF_CAP_MS, STALE_ATTEMPT_SECONDS, REPORTING_WINDOW_MS, DEVICE_STATUSES, SUBMISSION_STATUSES, SUBMISSION_COLUMNS, DEVICE_FIELDS, FAILURE_KINDS,
  productionDocumentBlockers,
  backoffMs, reportingDeadline, deadlineState, validateDeviceFields, csrRequirements, csrFieldsFrom, certificateFromToken, certificateFacts,
  keyMatchesCertificate, productionBlockers, complianceSamples, publicSubmission,
};
