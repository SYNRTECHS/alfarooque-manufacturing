'use strict';

const { getDb } = require('@/lib/db');
const { json, requireSession , requireAction } = require('@/lib/http');
const { parseCookies, COOKIE_NAME } = require('@/lib/auth');
const { SSO_COOKIE_NAME } = require('@/lib/sso');
const { forwardedCookieHeader } = require('@/lib/smartlife');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { data, error } = await sb.from('crm_integrations').select('id,status,last_sync_at,last_error').eq('tenant_id','alfarooque').eq('integration_key','smartlife').maybeSingle();
  if (error) return json({ error: 'Could not load SmartERP synchronization status.' }, 500);
  /* last_sync_at is the last time data was actually fetched; the latest run
     is reported separately so a failed attempt is never shown as a sync. */
  let latestRun = null;
  if (data?.id) {
    const run = await sb.from('crm_sync_runs').select('status,trigger_type,records_total,error_summary,started_at,completed_at').eq('integration_id', data.id).order('started_at', { ascending: false }).limit(1).maybeSingle();
    if (!run.error) latestRun = run.data || null;
  }
  /* Derived from run history, so it stays correct even where an older run
     stamped last_sync_at on a failed attempt (that defect is fixed in the
     central sync route, but historical rows may still carry such a stamp). */
  let lastSuccessfulAt = data?.last_sync_at || null;
  if (data?.id) {
    const ok = await sb.from('crm_sync_runs').select('status,error_summary,completed_at').eq('integration_id', data.id).in('status', ['success', 'partial']).order('completed_at', { ascending: false }).limit(20);
    if (!ok.error) {
      /* 'partial' only counts when every flagged module is a pure permission
         denial (no incomplete/failed fetch). */
      const clean = (ok.data || []).find(r => r.status === 'success' || (r.error_summary || '').split('; ').every(part => /: permission_required$/.test(part)));
      lastSuccessfulAt = clean?.completed_at || null;
    }
  }
  /* Per-module outcome of the central sync, plus the locally synchronized
     invoice counts, so the UI can show "source read vs stored" per module
     and flag modules that did not complete. records_read is what SmartERP
     returned on that module's last attempt. */
  let modules = [];
  if (data?.id) {
    const mod = await sb.from('crm_integration_module_status').select('module_key,status,records_read,source_total,source_latest_id,stored_count,last_synced_at,last_attempted_at,last_error').eq('integration_id', data.id).order('module_key', { ascending: true });
    if (!mod.error) modules = mod.data || [];
  }
  const localCounts = {};
  for (const [resource, recordType] of [['sales-invoices', 'sales_invoice'], ['purchases', 'purchase_invoice']]) {
    const c = await sb.from('erp_financial_source_records').select('external_id', { count: 'exact', head: true }).eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType);
    if (!c.error) localCounts[resource] = c.count || 0;
  }
  const { id: _omit, ...integration } = data || {};
  return json({ integration: data ? { ...integration, last_sync_at: lastSuccessfulAt } : null, latest_run: latestRun, modules, local_counts: localCounts });
}

export async function POST(req) {
  const { response } = await requireAction(req, 'add');
  if (response) return response;
  /* Same credential rule as the resource read route: forward the app cookie
     and/or the parent-domain SSO cookie, since requireSession accepts either.
     Forwarding only the app cookie broke Refresh/Sync for an admin signed in
     through a sibling app. */
  const cookies = parseCookies(req.headers.get('cookie'));
  const cookieHeader = forwardedCookieHeader({
    appToken: cookies[COOKIE_NAME],
    ssoToken: cookies[SSO_COOKIE_NAME],
  });
  if (!cookieHeader) return json({ error: 'Authenticated ERP session is required.' }, 401);
  /* `trigger` distinguishes an explicit user click (the existing "Refresh /
     Sync" button — always runs, matching prior behavior exactly) from the
     new automatic background trigger fired once per tab on login (see
     components/Shell.js) — the central route below only applies its
     recent-sync skip to the 'background' trigger, never to a manual click. */
  const body = await req.json().catch(() => ({}));
  const trigger = body?.trigger === 'background' ? 'background' : 'manual';
  const base = centralBase();
  if (!base) return json({ error: 'SMARTERP_CENTRAL_API_URL is not configured for this deployment.' }, 503);
  let upstream;
  try {
    upstream = await fetch(new URL('/api/integrations/smartlife/sync', base), {
      method:'POST', headers:{ Accept:'application/json', 'Content-Type':'application/json', Cookie: cookieHeader }, cache:'no-store',
      body: JSON.stringify({ trigger }),
    });
  } catch (error) {
    console.error('[smartlife/sync] central service unreachable:', error && error.message);
    return json({ error: 'Could not reach the central SmartERP service.' }, 502);
  }
  const payload = await upstream.json().catch(() => ({}));
  if (!upstream.ok && !payload.error) payload.error = `Central SmartERP service returned HTTP ${upstream.status}.`;
  return json(payload, upstream.status);
}

// The localhost fallback is for local dev only; a Vercel deployment must fail loudly instead.
function centralBase() {
  const configured = (process.env.SMARTERP_CENTRAL_API_URL || '').trim();
  if (configured) return configured;
  return process.env.VERCEL ? null : 'http://localhost:3060';
}
