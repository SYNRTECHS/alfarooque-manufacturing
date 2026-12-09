'use strict';

/* WhatsApp Cloud API (Meta) for Accounting: settings with server-side encrypted secrets, Test connection, sending a
   posted invoice notice with an approved template, and delivery status from Meta's webhook.

   Three separate facts, never merged:
     configured          — phone number ID, access token and template are saved;
     connection verified — Meta answered a phone-number lookup with this token (Test connection);
     delivery verified   — Meta's webhook reported a message from this app as delivered or read.
   A send is "accepted" when Meta returns a message id; that is not delivery.

   Safety: in test mode (the default) messages go only to the designated test recipients. Secrets are never returned
   to the browser or logged. Graph base URL can be pointed at a local stub for isolated tests (WHATSAPP_GRAPH_BASE_URL). */

const crypto = require('crypto');
const { encryptSecrets, decryptSecrets } = require('../../shared/integrationPlatform');

const KEY = 'whatsapp_cloud';
const SECRET_FIELDS = ['access_token', 'app_secret', 'webhook_verify_token'];
const STATUS_RANK = { sending: 0, accepted: 1, sent: 2, delivered: 3, read: 4 };
const ISSUABLE = ['Posted', 'Partially Paid', 'Paid'];

class WhatsAppError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/* ---------- pure helpers (unit-tested) ---------- */

const asciiDigits = s => String(s ?? '').replace(/[٠-٩]/g, d => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, d => String(d.charCodeAt(0) - 0x06F0));

/* "+966 50 123 4567", "00966501234567", "0501234567" -> "966501234567". Returns null when not a plausible number. */
function normalizePhone(input) {
  let d = asciiDigits(input).replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1); else if (d.startsWith('00')) d = d.slice(2); else if (/^05\d{8}$/.test(d)) d = '966' + d.slice(1);
  return /^[1-9][0-9]{7,14}$/.test(d) ? d : null;
}

const maskPhone = d => (d ? `+${String(d).slice(0, 3)}••••${String(d).slice(-4)}` : null);
const maskId = v => (v ? `••••${String(v).slice(-4)}` : null);

/* Meta signs webhook bodies with the app secret: X-Hub-Signature-256: sha256=<hex HMAC of the raw body>. */
function verifySignature(rawBody, header, appSecret) {
  if (!appSecret || !header || !String(header).startsWith('sha256=')) return false;
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex'));
  const given = Buffer.from(String(header));
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

/* Status only moves forward; webhooks can arrive out of order. "failed" replaces any status short of delivered. */
function nextStatus(current, incoming) {
  if (incoming === 'failed') return (STATUS_RANK[current] ?? 0) < STATUS_RANK.delivered ? 'failed' : current;
  if (!(incoming in STATUS_RANK) || current === 'failed') return current;
  return STATUS_RANK[incoming] > (STATUS_RANK[current] ?? 0) ? incoming : current;
}

/* The approved template must have three body variables, in this order: customer name, invoice number, amount due. */
function invoiceTemplateParams(invoice) {
  const amount = `${invoice.currency || 'SAR'} ${Number(invoice.total_amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return [invoice.customer_name || 'Customer', invoice.invoice_number, amount];
}

function templatePayload(to, templateName, language, params) {
  return {
    messaging_product: 'whatsapp', to, type: 'template',
    template: { name: templateName, language: { code: language }, components: [{ type: 'body', parameters: params.map(text => ({ type: 'text', text: String(text) })) }] },
  };
}

/* What the browser may see: identifiers masked, secrets reduced to "saved / not saved". */
function publicView(row) {
  const c = row?.config || {}; const saved = row?.secret_fields || [];
  const configured = !!(c.phone_number_id && saved.includes('access_token') && c.template_name);
  return {
    provider: 'Meta WhatsApp Cloud API',
    phone_number_id: maskId(c.phone_number_id), waba_id: maskId(c.waba_id), app_id: maskId(c.app_id),
    graph_version: c.graph_version || 'v23.0', template_name: c.template_name || '', template_language: c.template_language || 'ar',
    mode: c.mode === 'live' ? 'live' : 'test', test_recipients: (c.test_recipients || []).map(maskPhone),
    secrets: Object.fromEntries(SECRET_FIELDS.map(f => [f, saved.includes(f)])),
    status: {
      configured,
      connection_verified_at: c.connection_verified_at || null, business_phone: c.display_phone_number || null, verified_name: c.verified_name || null,
      delivery_verified_at: c.delivery_verified_at || null, webhook_verified_at: c.webhook_verified_at || null,
      last_error: row?.last_error || null,
    },
    updated_at: row?.updated_at || null,
  };
}

/* ---------- storage ---------- */

async function loadRow(sb) {
  const { data, error } = await sb.from('acc_integrations').select('*').eq('integration_key', KEY).maybeSingle();
  if (error) throw new WhatsAppError(503, 'STORAGE_UNAVAILABLE', 'WhatsApp settings are not available (migration v10 not applied?).');
  if (!data) return null;
  const secrets = data.secret_ciphertext ? decryptSecrets(data) : {};
  return { ...data, secrets, secret_fields: SECRET_FIELDS.filter(f => secrets[f]) };
}

async function writeRow(sb, existing, config, secrets, actor, extra = {}) {
  const row = { integration_key: KEY, provider: 'meta_whatsapp_cloud', config, updated_by: actor || null, updated_at: new Date().toISOString(), ...encryptSecrets(secrets), ...extra };
  const { error } = existing
    ? await sb.from('acc_integrations').update(row).eq('integration_key', KEY)
    : await sb.from('acc_integrations').insert(row);
  if (error) throw new WhatsAppError(500, 'SAVE_FAILED', 'Could not save WhatsApp settings.');
}

/* Admin save. Secret fields are replaced only when a new value is typed; an empty box keeps the saved one. */
async function saveSettings(sb, body, actor) {
  const existing = await loadRow(sb);
  const config = { ...(existing?.config || {}) };
  const secrets = { ...(existing?.secrets || {}) };
  const errors = {};
  for (const key of ['phone_number_id', 'waba_id', 'app_id']) {
    if (body[key] === undefined || String(body[key]).includes('•')) continue;
    const v = asciiDigits(body[key]).trim();
    if (v && !/^[0-9]{5,25}$/.test(v)) errors[key] = 'Digits only, as shown in Meta Business Manager.'; else config[key] = v || null;
  }
  if (body.graph_version !== undefined) { if (/^v\d{2}\.\d$/.test(body.graph_version)) config.graph_version = body.graph_version; else errors.graph_version = 'Format vNN.N, for example v23.0.'; }
  if (body.template_name !== undefined) { const v = String(body.template_name).trim(); if (v && !/^[a-z0-9_]{1,512}$/.test(v)) errors.template_name = 'Lower-case letters, digits and underscores, exactly as approved in Meta.'; else config.template_name = v || null; }
  if (body.template_language !== undefined) { if (/^[a-z]{2}(_[A-Z]{2})?$/.test(body.template_language)) config.template_language = body.template_language; else errors.template_language = 'Language code such as ar or en_US.'; }
  if (body.mode !== undefined) config.mode = body.mode === 'live' ? 'live' : 'test';
  if (body.test_recipients !== undefined) {
    const list = String(body.test_recipients).split(/[,\n]/).map(s => s.trim()).filter(Boolean);
    /* The form shows saved numbers masked: keep a saved number whose masked form is listed, normalise the rest. */
    const saved = config.test_recipients || [];
    const kept = list.filter(s => s.includes('•')).map(m => saved.find(n => maskPhone(n) === m)).filter(Boolean);
    const typed = list.filter(s => !s.includes('•')).map(normalizePhone);
    if (typed.some(n => !n)) errors.test_recipients = 'Each test recipient must be a full phone number with country code.'; else config.test_recipients = [...new Set([...kept, ...typed])];
  }
  for (const f of SECRET_FIELDS) { const v = typeof body[f] === 'string' ? body[f].trim() : ''; if (v) secrets[f] = v; }
  if (Object.keys(errors).length) { const e = new WhatsAppError(400, 'INVALID_SETTINGS', 'Check the highlighted WhatsApp fields.'); e.fields = errors; throw e; }
  /* A different number or token has not been verified yet. */
  if (existing && (existing.config?.phone_number_id !== config.phone_number_id || existing.secrets?.access_token !== secrets.access_token)) {
    delete config.connection_verified_at; delete config.display_phone_number; delete config.verified_name; delete config.delivery_verified_at;
  }
  await writeRow(sb, existing, config, secrets, actor);
  return publicView(await loadRow(sb));
}

/* ---------- Graph API ---------- */

async function graph(config, path, { token, method = 'GET', body } = {}) {
  const base = (process.env.WHATSAPP_GRAPH_BASE_URL || 'https://graph.facebook.com').replace(/\/+$/, '');
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(`${base}/${config.graph_version || 'v23.0'}/${path}`, {
      method, signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: { error: { message: e.name === 'AbortError' ? 'No reply from Meta within 10 seconds.' : 'Could not reach Meta.' } } };
  } finally { clearTimeout(timer); }
}

/* Meta's own error text, without anything that could echo a token. */
const providerError = r => {
  const e = r.data?.error || {};
  return { code: String(e.code || r.status || 'NETWORK'), message: String(e.error_user_msg || e.message || `HTTP ${r.status}`).replace(/EAA[A-Za-z0-9]+/g, '[token]').slice(0, 300) };
};

async function testConnection(sb, actor) {
  const row = await loadRow(sb);
  const c = row?.config || {};
  if (!c.phone_number_id || !row?.secrets?.access_token) throw new WhatsAppError(400, 'NOT_CONFIGURED', 'Save the phone number ID and access token first.');
  const r = await graph(c, `${c.phone_number_id}?fields=display_phone_number,verified_name,quality_rating`, { token: row.secrets.access_token });
  const config = { ...c };
  if (r.ok && r.data?.id) {
    Object.assign(config, { connection_verified_at: new Date().toISOString(), display_phone_number: r.data.display_phone_number || null, verified_name: r.data.verified_name || null });
    await writeRow(sb, row, config, row.secrets, actor, { last_error: null, enabled: true });
  } else {
    const e = providerError(r);
    delete config.connection_verified_at;
    await writeRow(sb, row, config, row.secrets, actor, { last_error: `Test connection failed (${e.code}): ${e.message}` });
  }
  return publicView(await loadRow(sb));
}

/* ---------- sending ---------- */

async function sendInvoice(sb, { invoiceId, recipient, idempotencyKey, actor }) {
  const key = String(idempotencyKey || '').trim().slice(0, 120);
  if (!key) throw new WhatsAppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Sending needs an Idempotency-Key so a double click sends once.');
  const { data: prior } = await sb.from('acc_whatsapp_messages').select('*').eq('idempotency_key', key).maybeSingle();
  if (prior && prior.doc_id !== invoiceId) throw new WhatsAppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This request key belongs to another document. Reload the page and try again.');
  if (prior) return { message: prior, replayed: true };

  const row = await loadRow(sb);
  const c = row?.config || {};
  if (!c.phone_number_id || !row?.secrets?.access_token || !c.template_name) throw new WhatsAppError(409, 'NOT_CONFIGURED', 'WhatsApp is not configured. An administrator must complete Settings → Integrations → WhatsApp.');
  if (!c.connection_verified_at) throw new WhatsAppError(409, 'CONNECTION_NOT_VERIFIED', 'Run Test connection in Settings → Integrations → WhatsApp first.');
  const to = normalizePhone(recipient);
  if (!to) throw new WhatsAppError(400, 'INVALID_RECIPIENT', 'Enter the full mobile number with country code, for example +9665XXXXXXXX.');
  if (c.mode !== 'live' && !(c.test_recipients || []).includes(to)) throw new WhatsAppError(403, 'TEST_MODE_RECIPIENT', 'WhatsApp is in test mode: only the designated test recipients can receive messages.');

  const { data: invoice, error } = await sb.from('acc_invoices').select('id,invoice_number,status,customer_name,total_amount,currency').eq('id', invoiceId).maybeSingle();
  if (error) throw new WhatsAppError(500, 'SERVER_ERROR', 'Could not load the invoice.');
  if (!invoice) throw new WhatsAppError(404, 'NOT_FOUND', 'Invoice not found.');
  if (!ISSUABLE.includes(invoice.status) || !invoice.invoice_number) throw new WhatsAppError(409, 'NOT_ISSUED', 'Only a posted invoice with a number can be sent.');

  const { data: created, error: insertError } = await sb.from('acc_whatsapp_messages').insert({
    doc_type: 'invoice', doc_id: invoice.id, recipient: to, template_name: c.template_name, template_language: c.template_language || 'ar',
    idempotency_key: key, status: 'sending', actor: actor || null,
  }).select().single();
  if (insertError) {
    /* A concurrent click with the same key won the insert: return that one. */
    const { data: other } = await sb.from('acc_whatsapp_messages').select('*').eq('idempotency_key', key).maybeSingle();
    if (other && other.doc_id === invoice.id) return { message: other, replayed: true };
    throw new WhatsAppError(500, 'SERVER_ERROR', 'Could not record the message.');
  }

  const r = await graph(c, `${c.phone_number_id}/messages`, {
    token: row.secrets.access_token, method: 'POST',
    body: templatePayload(to, c.template_name, c.template_language || 'ar', invoiceTemplateParams(invoice)),
  });
  const now = new Date().toISOString();
  const providerId = r.ok ? r.data?.messages?.[0]?.id : null;
  const update = providerId
    ? { status: 'accepted', provider_message_id: providerId, accepted_at: now, updated_at: now }
    : { status: 'failed', failed_at: now, updated_at: now, ...(r.status === 0
      ? { error_code: 'UNKNOWN_OUTCOME', error_message: 'Meta did not reply. The message may or may not have been sent; check the recipient before sending again.' }
      : (e => ({ error_code: e.code, error_message: e.message }))(providerError(r))) };
  const { data: final } = await sb.from('acc_whatsapp_messages').update(update).eq('id', created.id).select().single();
  return { message: final || { ...created, ...update }, replayed: false };
}

/* ---------- webhook ---------- */

async function verifyWebhookChallenge(sb, query) {
  const row = await loadRow(sb);
  const expected = row?.secrets?.webhook_verify_token;
  if (query.get('hub.mode') !== 'subscribe' || !expected || query.get('hub.verify_token') !== expected) return null;
  await writeRow(sb, row, { ...row.config, webhook_verified_at: new Date().toISOString() }, row.secrets, null);
  return query.get('hub.challenge') || '';
}

async function applyStatusWebhook(sb, rawBody, signature) {
  const row = await loadRow(sb);
  if (!verifySignature(rawBody, signature, row?.secrets?.app_secret)) throw new WhatsAppError(401, 'BAD_SIGNATURE', 'Invalid signature.');
  let payload; try { payload = JSON.parse(rawBody); } catch { throw new WhatsAppError(400, 'BAD_JSON', 'Invalid JSON.'); }
  const statuses = (payload.entry || []).flatMap(e => (e.changes || []).flatMap(ch => ch.value?.statuses || []));
  let updated = 0; let delivered = false;
  for (const s of statuses) {
    /* Meta can report a status before our send has stored its message id: wait briefly for it. */
    let msg = null;
    for (let attempt = 0; attempt < 4 && !msg; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 750));
      ({ data: msg } = await sb.from('acc_whatsapp_messages').select('id,status').eq('provider_message_id', String(s.id || '')).maybeSingle());
    }
    if (!msg) continue;
    const next = nextStatus(msg.status, s.status);
    if (next === msg.status) continue;
    const at = s.timestamp ? new Date(Number(s.timestamp) * 1000).toISOString() : new Date().toISOString();
    const patch = { status: next, updated_at: new Date().toISOString(), [`${next}_at`]: at };
    if (next === 'failed') { const e = (s.errors || [])[0] || {}; patch.error_code = String(e.code || 'FAILED'); patch.error_message = String(e.title || e.message || 'Delivery failed').slice(0, 300); }
    await sb.from('acc_whatsapp_messages').update(patch).eq('id', msg.id);
    updated++; if (next === 'delivered' || next === 'read') delivered = true;
  }
  if (delivered && !row.config?.delivery_verified_at) await writeRow(sb, row, { ...row.config, delivery_verified_at: new Date().toISOString() }, row.secrets, null);
  return { received: statuses.length, updated };
}

module.exports = {
  KEY, WhatsAppError, normalizePhone, maskPhone, maskId, verifySignature, nextStatus, invoiceTemplateParams, templatePayload, publicView,
  loadRow, saveSettings, testConnection, sendInvoice, verifyWebhookChallenge, applyStatusWebhook,
};
