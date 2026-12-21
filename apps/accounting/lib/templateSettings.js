'use strict';

/* Print template settings: validation and the database calls (supabase/acc-schema-v50-template-settings.sql). One row of
   optional text and switches. Empty means "print as before". Server-only store functions take the service-role client. */

class TemplateError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new TemplateError(status, code, message);

const TEXT = { voucher_footer_en: 300, voucher_footer_ar: 300, invoice_terms_en: 2000, invoice_terms_ar: 2000, invoice_footer_en: 300, invoice_footer_ar: 300 };
const FLAGS = ['voucher_show_payment_method'];
const DEFAULTS = Object.freeze({ voucher_footer_en: null, voucher_footer_ar: null, voucher_show_payment_method: true, invoice_terms_en: null, invoice_terms_ar: null, invoice_footer_en: null, invoice_footer_ar: null });

/* Plain text only: no markup is ever printed from these fields. */
const clean = v => String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/<[^>]*>/g, '').trim();

function cleanSettings(body) {
  const out = {};
  for (const [k, max] of Object.entries(TEXT)) {
    if (body && body[k] === undefined) continue;
    const v = body[k] === null ? '' : clean(body[k]);
    if (v.length > max) throw bad('TEXT_TOO_LONG', `That text is too long (${max} characters at most).`);
    out[k] = v || null;
  }
  for (const k of FLAGS) if (body && body[k] !== undefined) out[k] = !!body[k];
  if (!Object.keys(out).length) throw bad('NOTHING_TO_CHANGE', 'Nothing to change.');
  return out;
}

function fromDb(error) {
  const text = String((error && error.message) || '');
  if (error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(text))) return new TemplateError(503, 'TEMPLATES_NOT_INSTALLED', 'Print template settings are not installed in the database yet (migration v50).');
  if (error && error.code === 'NO_CONFIG') return new TemplateError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/template-settings] database error:', text);
  return new TemplateError(500, 'TEMPLATE_FAILED', 'The template settings could not be saved or loaded.');
}

async function load(sb) {
  const { data, error } = await sb.from('acc_template_settings').select('*').maybeSingle();
  if (error) throw fromDb(error);
  return { ...DEFAULTS, ...(data || {}) };
}

/* For the print pages: never fails a print; a database without v50 prints as before. */
async function loadForPrint(sb) {
  try { return await load(sb); } catch (_) { return { ...DEFAULTS }; }
}

async function save(sb, body, actor) {
  const patch = cleanSettings(body);
  const before = await load(sb);
  const { data, error } = await sb.from('acc_template_settings').update({ ...patch, updated_by: actor || null, updated_at: new Date().toISOString() }).eq('id', true).select('*').maybeSingle();
  if (error) throw fromDb(error);
  const audit = await sb.from('acc_template_settings_audit').insert({ actor: actor || null, before, after: { ...before, ...patch } });
  if (audit.error) throw fromDb(audit.error);
  return { ...DEFAULTS, ...(data || {}) };
}

module.exports = { TemplateError, DEFAULTS, cleanSettings, load, loadForPrint, save, fromDb };
