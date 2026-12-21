'use strict';

/* The ONE central SmartLife synchronization, shared by every trigger. An OPTIONAL background integration
   (owner instruction 2026-12-20): it copies SmartLife into our own tables while SmartLife is available, and no page,
   report or transaction of the ERP waits for it or fails without it. It writes only the imported-copy tables
   (erp_financial_source_records, crm_record_mappings, erp_smartlife_*), never a native accounting record.
   Triggers:
     - POST /api/integrations/[key]/sync   — Refresh / Sync button (manual) and the once-per-tab login trigger (background);
     - GET  /api/cron/smartlife-sync       — the server-side schedule (scheduled), which needs no open browser.
   Moved here unchanged from the sync route so both entry points share the same lease lock, freshness window,
   authentication cooldown, per-module status and last-successful timestamp. Read-only towards SmartLife. */

const { SMARTLIFE_RESOURCES, hasSmartErpEnvironment, getIntegration, readAllSmartLife, readAccountBalances, readProductBalances, readInventoryMovements, totalFrom, upsertSmartErpSourceMappings, auditIntegration, classifySmartErpError, authCooldownRemainingMs } = require('../../shared/integrationPlatform');
const { upsertSmartErpFinancialRecords } = require('../../shared/financialRecords');
const { upsertSmartErpAccountBalances } = require('../../shared/accountBalanceSnapshot');
const { recordDailySnapshot } = require('../../shared/accountBalanceHistory');
const { syncJournalEntries } = require('../../shared/journalEntries');

/* account-balances is a SMARTLIFE_MISC_READ endpoint, not one of the
   generic list resources in SMARTLIFE_RESOURCES, so readAllSmartLife
   (which only knows that map) can't walk it directly — this mirrors its
   own page-walking logic (short-page-or-reported-total stop condition)
   for this one endpoint using the existing readAccountBalances/totalFrom
   helpers. Not a second connector: same auth, same rate limits, same
   underlying readSmartLifePath() call. */
async function readAllAccountBalances(sb, { maxPages = 100 } = {}) {
  const limit = 100;
  let offset = 0; let total = null; const records = []; const seen = new Set();
  for (let page = 0; page < maxPages; page += 1) {
    const result = await readAccountBalances(sb, { offset: String(offset), limit: String(limit) });
    const batch = result.records || [];
    const reported = totalFrom(result.providerPayload);
    if (reported !== null && reported > 0) total = reported;
    for (const record of batch) {
      const key = String(record?.id ?? '');
      if (!key || seen.has(key)) continue;
      seen.add(key); records.push(record);
    }
    if (!batch.length || batch.length < limit) break;
    if (total !== null && records.length >= total) break;
    offset += limit;
  }
  return { records, total: total ?? records.length };
}

async function upsertModuleStatus(sb, integrationId, moduleKey, patch) {
  await sb.from('crm_integration_module_status').upsert({
    tenant_id: 'alfarooque', integration_id: integrationId, module_key: moduleKey,
    last_attempted_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...patch,
  }, { onConflict: 'tenant_id,integration_id,module_key' });
}

/* Central lock + freshness window — this route is the ONE place every app's
   sync proxy ultimately calls (Accounting today; any sibling app's own
   proxy would land here too), so guarding here protects against duplicate
   concurrent full syncs regardless of which app/tab/browser triggered it,
   with no per-app coordination needed.
     - Freshness: a 'background' trigger (the automatic once-per-tab login
       trigger — see components/Shell.js) is skipped if the integration
       synced successfully within SMARTLIFE_SYNC_FRESH_MS. An explicit
       'manual' trigger (the existing Refresh/Sync button) always runs,
       matching prior behavior exactly — a user who explicitly asks for a
       refresh should get one.
     - Lock: acquired via a single atomic conditional UPDATE ... WHERE ...
       RETURNING on crm_integrations.sync_lock_at (added by migration
       add_sync_lock_to_crm_integrations — the one schema change this
       required; extends the existing integration row rather than adding a
       new table). A plain SELECT-then-INSERT check was tried first and
       proven racy under real concurrent requests (verified live: two
       concurrent manual triggers both read "no running row" and both
       started a full sync) — Postgres serializes concurrent UPDATEs on the
       same row, so the second request's WHERE clause is re-evaluated
       against the first's committed write and correctly returns zero rows.
       A lease (SMARTLIFE_SYNC_LOCK_MS), not a permanent lock — a crashed
       process's stale lock is superseded once the lease expires. */
const SMARTLIFE_SYNC_FRESH_MS = Number(process.env.SMARTLIFE_SYNC_FRESH_MS) || 5 * 60 * 1000;
const SMARTLIFE_SYNC_LOCK_MS = Number(process.env.SMARTLIFE_SYNC_LOCK_MS) || 10 * 60 * 1000;
/* After SmartERP rejects the login, automatic (background) syncs pause for this long so
   page loads cannot keep hammering a rejecting account into a lockout. A manual Refresh
   still runs: a person explicitly asked, and may just have fixed the credentials. */
const SMARTLIFE_AUTH_COOLDOWN_MS = Number(process.env.SMARTLIFE_AUTH_COOLDOWN_MS) || 30 * 60 * 1000;

function maxNumericId(records) {
  let max = null;
  for (const record of records || []) {
    const n = Number(record?.id);
    if (Number.isFinite(n) && (max === null || n > max)) max = n;
  }
  return max;
}

async function storedMappingCount(sb, resource) {
  const { count, error } = await sb.from('crm_record_mappings')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('entity_type', resource);
  return error ? null : (count ?? 0);
}

/* SmartERP's two summary endpoints return aggregates, not id-keyed lists, so they are stored
   whole (replaced in place) rather than as mapped records. */
async function syncSummary(sb, key, reader) {
  const result = await reader(sb, { offset: '0', limit: '100' });
  const records = result.records || [];
  const reportedTotal = totalFrom(result.providerPayload);
  const { error } = await sb.from('erp_smartlife_summaries').upsert({
    tenant_id: 'alfarooque', summary_key: key,
    payload: { records, reported_total: reportedTotal ?? records.length }, synced_at: new Date().toISOString(),
  }, { onConflict: 'tenant_id,summary_key' });
  if (error) throw error;
  return { count: records.length, reportedTotal: reportedTotal ?? records.length };
}

async function runCentralSync(sb, key, { triggerType = 'manual', actor = null } = {}) {
  const params = { key };
  const session = { sub: actor };
  const json = (body, status = 200) => ({ body, status });
  const integration = await getIntegration(sb, params.key);
  if (!integration) return json({ error: 'Integration not found.' }, 404);
  /* 'manual' (a person clicked Refresh / Sync) always runs. 'background' (login, once per tab) and 'scheduled'
     (the server-side schedule, no browser involved) skip a recent successful sync and respect the auth cooldown. */
  const automatic = triggerType === 'background' || triggerType === 'scheduled';
  /* External SmartLife-to-CRM synchronization is switched off for EVERY trigger (login, schedule and the manual
     Refresh / Sync button; owner instruction 2026-12-21). Native CRM data is untouched. Set CRM_SMARTLIFE_SYNC=on in the
     project's environment to turn it back on. */
  if (process.env.CRM_SMARTLIFE_SYNC !== 'on') return json({ skipped: true, reason: 'smartlife_sync_disabled', message: 'SmartLife synchronization is switched off for the CRM.' });
  if (automatic && integration.last_sync_at) {
    const age = Date.now() - new Date(integration.last_sync_at).getTime();
    if (age >= 0 && age < SMARTLIFE_SYNC_FRESH_MS) {
      return json({ skipped: true, reason: 'recent_sync', last_sync_at: integration.last_sync_at });
    }
  }
  if (automatic) {
    const { data: lastRun } = await sb.from('crm_sync_runs').select('status,error_summary,completed_at')
      .eq('integration_id', integration.id).order('started_at', { ascending: false }).limit(1).maybeSingle();
    const cooldownMs = authCooldownRemainingMs(lastRun, SMARTLIFE_AUTH_COOLDOWN_MS);
    if (cooldownMs > 0) return json({ skipped: true, reason: 'auth_cooldown', retry_after_ms: cooldownMs });
  }
  const leaseExpiredBefore = new Date(Date.now() - SMARTLIFE_SYNC_LOCK_MS).toISOString();
  const nowIso = new Date().toISOString();
  const { data: lockedRows, error: lockError } = await sb.from('crm_integrations')
    .update({ sync_lock_at: nowIso })
    .eq('id', integration.id)
    .or(`sync_lock_at.is.null,sync_lock_at.lt.${leaseExpiredBefore}`)
    .select('id');
  if (lockError) return json({ error: 'Could not acquire synchronization lock.' }, 500);
  if (!lockedRows || !lockedRows.length) return json({ skipped: true, reason: 'already_running' });
  /* Holding the lock proves no live run exists (a live one would have held a fresh lease),
     so any run still marked 'running' from before the lease window was abandoned by a
     crashed or timed-out process. Close it as failed so it cannot show as running forever. */
  await sb.from('crm_sync_runs').update({
    status: 'failed', completed_at: nowIso,
    error_summary: 'abandoned: the process ended before completing (closed by a later synchronization)',
  }).eq('integration_id', integration.id).eq('status', 'running').lt('started_at', leaseExpiredBefore);
  /* crm_sync_runs.trigger_type is constrained to manual/scheduled/webhook/
     system (see crm_sync_runs_trigger_type_check) — the new automatic
     login-triggered sync is recorded as 'system' (closest real fit: not a
     user click, not a cron schedule, not a webhook), while `triggerType`
     itself stays 'background' for the freshness-skip logic above. */
  const { data: run, error } = await sb.from('crm_sync_runs').insert({ integration_id: integration.id, trigger_type: triggerType === 'background' ? 'system' : triggerType === 'scheduled' ? 'scheduled' : 'manual', direction: integration.sync_direction, status: 'running', started_at: new Date().toISOString(), requested_by: session.sub }).select().single();
  if (error) { await sb.from('crm_integrations').update({ sync_lock_at: null }).eq('id', integration.id); return json({ error: 'Could not start synchronization.' }, 500); }
  /* Fail fast and name the real cause. Without this, a deployment missing the
     SMARTLIFE_* variables ran all 17 modules, each failing identically, and
     then still stamped last_sync_at — so the UI showed "Last synced <now>"
     for a run that fetched nothing (this is what left Accounting 11 sales /
     105 purchases behind from 2026-09-29 onward). */
  if (params.key === 'smartlife' && !hasSmartErpEnvironment()) {
    const message = 'SmartERP credentials are not configured on this deployment (SMARTLIFE_API_BASE_URL, SMARTLIFE_COMPANY, SMARTLIFE_USERNAME, SMARTLIFE_PASSWORD). No data was fetched.';
    await sb.from('crm_sync_runs').update({ status: 'failed', error_summary: message, completed_at: new Date().toISOString() }).eq('id', run.id);
    await sb.from('crm_integrations').update({ status: 'error', last_error: message, sync_lock_at: null }).eq('id', integration.id);
    await auditIntegration(sb, integration.id, session.sub, 'integration.sync_failed', { syncRunId: run.id, error: message });
    return json({ syncRunId: run.id, status: 'failed', config_missing: true, error: message }, 503);
  }
  try {
    let total = 0;
    const moduleErrors = [];
    let anyModuleConnected = false;
    let authFailed = false;
    if (params.key === 'smartlife') {
      /* Each resource is synchronized independently — a module the account has
         no permission for (or one that fails outright) must never abort the
         resources that DO work. */
      for (const resource of Object.keys(SMARTLIFE_RESOURCES)) {
        try {
          const result = await readAllSmartLife(sb, resource);
          total += result.records.length;
          await upsertSmartErpFinancialRecords(sb, resource, result.records);
          /* The existing mapping table is the cross-app source identity store.
             Persist the current read-only payload there so Accounting, CRM,
             Inventory, Projects and QuotePro can all resolve the same stable
             SmartERP record without creating parallel customer/product tables. */
          await upsertSmartErpSourceMappings(sb, resource, result.records);
          /* No row per record is written to crm_sync_records: nothing read that log, and at one row for every record
             of every run it filled the database (3.7 million rows by 2026-12-20). The run keeps its totals in
             crm_sync_runs and each module keeps its counts in crm_integration_module_status. */
          anyModuleConnected = true;
          /* Additive upserts above are safe even if the walk was cut short, but
             the run must not claim success: report the shortfall explicitly. */
          if (result.complete === false) {
            const shortfall = `fetched ${result.records.length} of ${result.reportedTotal} reported by SmartERP after ${result.pages} page(s)`;
            moduleErrors.push({ resource, status: 'incomplete', message: shortfall });
            await upsertModuleStatus(sb, integration.id, resource, {
              status: 'error', records_read: result.records.length, records_inserted: result.records.length,
              source_total: result.reportedTotal ?? null, source_latest_id: maxNumericId(result.records),
              stored_count: await storedMappingCount(sb, resource),
              last_error: `[incomplete] ${shortfall}`,
            });
            continue;
          }
          await upsertModuleStatus(sb, integration.id, resource, {
            status: 'connected', records_read: result.records.length, records_inserted: result.records.length,
            source_total: result.reportedTotal ?? result.records.length, source_latest_id: maxNumericId(result.records),
            stored_count: await storedMappingCount(sb, resource),
            last_synced_at: new Date().toISOString(), last_error: null,
          });
        } catch (moduleError) {
          const message = moduleError?.message || 'Synchronization failed.';
          /* Fine-grained classification (permission_required / endpoint_or_version_mismatch /
             connection_error / other_error) travels in the response and audit log; the
             module_status table's `status` column only distinguishes connected/permission_required/
             error, so anything else is stored as 'error' with the real classification prefixed
             onto last_error rather than widening the schema for a distinction only the live
             classifier needs moment-to-moment. */
          const classification = classifySmartErpError(moduleError);
          const dbStatus = classification === 'permission_required' ? 'permission_required' : 'error';
          moduleErrors.push({ resource, status: classification, message });
          await upsertModuleStatus(sb, integration.id, resource, { status: dbStatus, last_error: classification === 'other_error' ? message : `[${classification}] ${message}` });
          /* SmartERP refused the login itself. Every remaining module would repeat the same
             failing login, which can lock the account, so stop here and say so. */
          if (classification === 'authentication_failed') {
            authFailed = true;
            moduleErrors.push({ resource: '(remaining modules)', status: 'skipped', message: 'not attempted because SmartERP rejected the login' });
            break;
          }
        }
      }
      if (!authFailed) {
      /* Account Balances (Trial Balance's data source) — same isolated
         try/catch-per-resource pattern as the loop above, tracked under
         its own module-status row. */
      try {
        const result = await readAllAccountBalances(sb);
        total += result.records.length;
        await upsertSmartErpAccountBalances(sb, result.records);
        /* Real, additive: records today's real balance per account into the
           append-only history table so Cash Flow (etc.) can compute actual
           period-over-period changes once enough days accumulate — never
           blocks/fails the sync itself if this secondary write has an issue. */
        await recordDailySnapshot(sb, result.records).catch(() => {});
        anyModuleConnected = true;
        const { count: storedBalances } = await sb.from('erp_smartlife_account_balances')
          .select('id', { count: 'exact', head: true }).eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife');
        await upsertModuleStatus(sb, integration.id, 'account-balances', {
          status: 'connected', records_read: result.records.length, records_inserted: result.records.length,
          source_total: result.total, source_latest_id: maxNumericId(result.records), stored_count: storedBalances ?? null,
          last_synced_at: new Date().toISOString(), last_error: null,
        });
      } catch (moduleError) {
        const message = moduleError?.message || 'Synchronization failed.';
        const classification = classifySmartErpError(moduleError);
        const dbStatus = classification === 'permission_required' ? 'permission_required' : 'error';
        moduleErrors.push({ resource: 'account-balances', status: classification, message });
        await upsertModuleStatus(sb, integration.id, 'account-balances', { status: dbStatus, last_error: classification === 'other_error' ? message : `[${classification}] ${message}` });
      }
      /* Product balances and inventory movements: aggregate endpoints, stored whole so the
         Accounting pages read the same synchronized dataset instead of querying SmartERP. */
      for (const [key, reader] of [['product-balances', readProductBalances], ['inventory-movements', readInventoryMovements]]) {
        try {
          const summary = await syncSummary(sb, key, reader);
          total += summary.count;
          anyModuleConnected = true;
          await upsertModuleStatus(sb, integration.id, key, {
            status: 'connected', records_read: summary.count, records_inserted: summary.count,
            source_total: summary.reportedTotal, stored_count: summary.count,
            last_synced_at: new Date().toISOString(), last_error: null,
          });
        } catch (moduleError) {
          const message = moduleError?.message || 'Synchronization failed.';
          const classification = classifySmartErpError(moduleError);
          const dbStatus = classification === 'permission_required' ? 'permission_required' : 'error';
          moduleErrors.push({ resource: key, status: classification, message });
          await upsertModuleStatus(sb, integration.id, key, { status: dbStatus, last_error: classification === 'other_error' ? message : `[${classification}] ${message}` });
          if (classification === 'authentication_failed') { authFailed = true; break; }
        }
      }
      if (!authFailed) {
      /* General ledger / journal entries — the real source behind Daily
         Move, Receipts and Cash Receipts. Incremental by design: walks
         forward from the highest entry id already stored (plus a short
         re-check window for edited entries), bounded per run so a sync
         never turns into an unbounded crawl of the vendor's API. Same
         isolated try/catch-per-module contract as every resource above. */
      try {
        const result = await syncJournalEntries(sb);
        total += result.written;
        anyModuleConnected = true;
        if (result.removalsSkipped) {
          /* Stored entries SmartERP no longer returned were deliberately left in place
             (see confirmAndRemove in shared/journalEntries.js). Everything read was
             written, but the copy still holds entries the source does not, so the
             module must not report a clean sync. */
          const leftover = `${result.removalsSkipped} stored journal entr${result.removalsSkipped === 1 ? 'y' : 'ies'} no longer returned by SmartERP ${result.removalsSkipped === 1 ? 'was' : 'were'} not removed (${result.removalSkipReason})`;
          moduleErrors.push({ resource: 'journal-entries', status: 'incomplete', message: leftover });
          await upsertModuleStatus(sb, integration.id, 'journal-entries', {
            status: 'error', records_read: result.written, records_inserted: result.written,
            last_error: `[incomplete] ${leftover}`,
          });
        } else {
          await upsertModuleStatus(sb, integration.id, 'journal-entries', {
            status: 'connected', records_read: result.written, records_inserted: result.written,
            last_synced_at: new Date().toISOString(), last_error: null,
          });
        }
      } catch (moduleError) {
        const message = moduleError?.message || 'Synchronization failed.';
        const classification = classifySmartErpError(moduleError);
        const dbStatus = classification === 'permission_required' ? 'permission_required' : 'error';
        moduleErrors.push({ resource: 'journal-entries', status: classification, message });
        await upsertModuleStatus(sb, integration.id, 'journal-entries', { status: dbStatus, last_error: classification === 'other_error' ? message : `[${classification}] ${message}` });
      }
      }
      }
    }
    const completedAt = new Date().toISOString();
    const hardFailures = moduleErrors.filter(m => m.status !== 'permission_required');
    const runStatus = hardFailures.length && !anyModuleConnected ? 'failed' : (moduleErrors.length ? 'partial' : 'success');
    await sb.from('crm_sync_runs').update({
      status: runStatus, records_total: total, records_succeeded: total, records_failed: moduleErrors.length,
      error_summary: moduleErrors.length ? moduleErrors.map(m => `${m.resource}: ${m.status}`).join('; ') : null,
      completed_at: completedAt,
    }).eq('id', run.id);
    await sb.from('crm_integrations').update({
      status: anyModuleConnected ? 'connected' : (hardFailures.length ? 'error' : 'warning'),
      /* last_sync_at means "last time ALL readable data was fully fetched" — a
         failed, incomplete or errored run must not advance it. Modules the
         account has no permission for are a source-side restriction, not an
         incomplete fetch, so they do not block it. */
      ...(anyModuleConnected && hardFailures.length === 0 ? { last_sync_at: completedAt } : {}), sync_lock_at: null,
      last_error: moduleErrors.length ? `${moduleErrors.length} module(s) need attention: ${moduleErrors.map(m => m.resource).join(', ')}` : null,
    }).eq('id', integration.id);
    await auditIntegration(sb, integration.id, session.sub, 'integration.sync_completed', { syncRunId: run.id, records: total, moduleErrors });
    if (runStatus === 'failed') {
      return json({ syncRunId: run.id, status: 'failed', records: total, moduleErrors, error: `Synchronization failed: no SmartERP module could be read (${moduleErrors[0]?.message || 'unknown error'}).` }, 502);
    }
    return json({ syncRunId: run.id, status: runStatus, records: total, moduleErrors });
  } catch (syncError) {
    const message = syncError?.message || 'Synchronization failed.';
    await sb.from('crm_sync_runs').update({ status: 'failed', error_summary: message, completed_at: new Date().toISOString() }).eq('id', run.id);
    await sb.from('crm_integrations').update({ status: 'error', last_error: message, sync_lock_at: null }).eq('id', integration.id);
    await auditIntegration(sb, integration.id, session.sub, 'integration.sync_failed', { syncRunId: run.id, error: message });
    return json({ syncRunId: run.id, status: 'failed', error: message }, 502);
  }
}

module.exports = { runCentralSync, SMARTLIFE_SYNC_FRESH_MS, SMARTLIFE_SYNC_LOCK_MS, SMARTLIFE_AUTH_COOLDOWN_MS };
