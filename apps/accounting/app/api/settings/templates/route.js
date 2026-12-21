'use strict';

/* Settings -> Print templates. Administrators only.
   GET  the optional print text and switches (empty = print as before)
   PUT  {voucher_footer_en?, voucher_footer_ar?, voucher_show_payment_method?, invoice_terms_en?, invoice_terms_ar?, invoice_footer_en?, invoice_footer_ar?}
   The voucher text is printed on receipt, payment and expense vouchers. The invoice text is stored only: the approved invoice
   layout does not read it. Every answer is JSON; a refusal carries a code and a fixed text. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const t = require('@/lib/templateSettings');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function fail(error) {
  if (error instanceof t.TemplateError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/templates] failed:', error && error.message);
  return json({ error: 'The template request failed.', code: 'TEMPLATE_FAILED' }, 500);
}
async function admin(req, action) {
  const { response, session } = await requireAction(req, action);
  if (response) return { response };
  if (session.role !== 'admin') return { response: json({ error: 'Only an administrator can change print templates.', code: 'ADMIN_ONLY' }, 403) };
  return { session };
}

export async function GET(req) {
  const { response } = await admin(req, 'view');
  if (response) return response;
  try { return json({ settings: await t.load(getDb()) }); } catch (error) { return fail(error); }
}

export async function PUT(req) {
  const { response, session } = await admin(req, 'manage');
  if (response) return response;
  try {
    let body; try { body = await req.json(); } catch (_) { throw new t.TemplateError(400, 'INVALID_JSON', 'The request body is not valid JSON.'); }
    return json({ settings: await t.save(getDb(), body, session.sub || session.id || null) });
  } catch (error) { return fail(error); }
}
