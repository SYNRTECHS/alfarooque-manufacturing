'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { validateSellerAddress } = require('@/lib/sellerAddress');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const sb = getDb();
  const { data, error } = await sb.from('acc_settings').select('*').maybeSingle();
  if (error) { console.error('[settings] load failed:', error.message); return json({ error: 'Could not load settings.' }, 500); }
  return json({ settings: data || {} });
}

export async function PATCH(req) {
  const { response, session } = await requireAction(req, 'manage');
  if (response) return response;

  const body = await req.json().catch(() => ({}));
  const ALLOWED = ['company_name', 'company_name_ar', 'vat_number', 'cr_number', 'address', 'address_ar', 'phone', 'email', 'default_currency', 'fiscal_year_start', 'vat_rate', 'invoice_prefix', 'bill_prefix', 'journal_prefix'];
  const patch = {};
  ALLOWED.forEach(f => { if (body[f] !== undefined) patch[f] = body[f]; });
  const address = validateSellerAddress(body);
  if (Object.keys(address.errors).length) return json({ error: 'Check the national address fields.', fields: address.errors }, 400);
  Object.assign(patch, address.patch);
  if (Object.keys(patch).length === 0) return json({ error: 'Nothing to update.' }, 400);

  const sb = getDb();
  const { data: existing } = await sb.from('acc_settings').select('*').maybeSingle();
  /* Stamp who changed the national address only when a value actually changed. */
  if (Object.entries(address.patch).some(([k, v]) => (existing?.[k] ?? null) !== v)) {
    patch.seller_address_updated_at = new Date().toISOString(); patch.seller_address_updated_by = session.sub || null;
  }
  let result;
  if (existing) {
    result = await sb.from('acc_settings').update(patch).eq('id', existing.id).select().single();
  } else {
    result = await sb.from('acc_settings').insert(patch).select().single();
  }
  if (result.error) { console.error('[settings] update failed:', result.error.message); return json({ error: 'Could not update settings.' }, 500); }
  return json({ settings: result.data });
}
