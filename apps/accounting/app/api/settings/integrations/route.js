'use strict';

/* Settings → Integrations overview. Each entry separates "configured", "connection verified" and "delivery
   verified"; a fact the app cannot observe is reported as not tracked, never as true. Administrators only. */
const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');
const { loadRow, publicView } = require('@/lib/whatsapp');
const email = require('@/lib/email');
const { sellerAddressFromSettings } = require('@/lib/sellerAddress');

export async function GET(req) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const sb = getDb();
  const [wa, { data: settings }, { data: smartlife }] = await Promise.all([
    loadRow(sb).then(r => ({ view: publicView(r) }), e => ({ error: e.message })),
    sb.from('acc_settings').select('*').limit(1).maybeSingle(),
    sb.from('crm_integrations').select('status,last_sync_at,last_error').eq('tenant_id', 'alfarooque').eq('integration_key', 'smartlife').maybeSingle(),
  ]);
  const address = sellerAddressFromSettings(settings);
  const addressComplete = !!(address && address.street && address.district && address.city && /^\d{4}$/.test(address.buildingNumber || '') && /^\d{5}$/.test(address.postalCode || ''));
  const integrations = [
    { key: 'whatsapp', name: 'WhatsApp (Meta Cloud API)', href: '/settings/integrations#whatsapp',
      purpose: 'Send a posted invoice notice to the customer’s WhatsApp.',
      configured: !!wa.view?.status.configured, connection_verified_at: wa.view?.status.connection_verified_at || null,
      delivery_verified_at: wa.view?.status.delivery_verified_at || null, error: wa.error || wa.view?.status.last_error || null, mode: wa.view?.mode || null },
    { key: 'zatca', name: 'ZATCA e-invoicing (Fatoora)',
      purpose: 'Clearance (B2B) and reporting (B2C) of tax invoices. Production issuance in this app is switched off; SmartLife currently submits Alfarooque’s invoices.',
      configured: false, connection_verified_at: null, delivery_verified_at: null,
      detail: { simulation_xml: true, seller_address_complete: addressComplete, native_issuing_enabled: !!settings?.native_invoice_issuing_enabled, production_issuance: false },
      error: addressComplete ? null : 'Seller national address is incomplete (Settings → National address).' },
    { key: 'email', name: 'E-mail (Resend)', purpose: 'Sign-in codes.',
      configured: email.isConfigured(), connection_verified_at: null, delivery_verified_at: null, not_tracked: ['connection', 'delivery'], error: null },
    { key: 'smartlife', name: 'SmartLife / SmartERP (read-only)', purpose: 'Imports historical and current SmartLife records. Never writes to SmartLife.',
      configured: !!smartlife, connection_verified_at: smartlife?.status === 'connected' || smartlife?.status === 'synced' ? smartlife?.last_sync_at : null,
      last_sync_at: smartlife?.last_sync_at || null, delivery_verified_at: null, error: smartlife?.last_error || null },
    { key: 'zid', name: 'Zid / Salla stores', purpose: 'Online-store order sync in SmartLife. Disconnected there; not used by Accounting.',
      configured: false, connection_verified_at: null, delivery_verified_at: null, not_applicable: true, error: null },
  ];
  return json({ integrations });
}
