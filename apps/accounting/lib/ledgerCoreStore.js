'use strict';

/* Database side of the ledger core (supabase/acc-schema-v32-ledger-core.sql). Server-only: takes the service-role
   client. Every read and every change is one database function; this module calls it and maps its refusals to
   LedgerError (lib/ledgerCore.js). It never writes a table directly. */

const core = require('./ledgerCore');

async function rpc(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args || {});
  if (error) {
    const mapped = core.mapDbError(error);
    if (mapped) throw mapped;
    if (/PGRST202|42883|could not find the function|does not exist/i.test(`${error.code || ''} ${error.message || ''}`)) {
      console.error('[accounting/ledger] function missing (migration v32 not applied?):', fn);
      throw new core.LedgerError(503, 'NOT_INSTALLED', 'This part of the ledger is not installed on the database yet (migration v32).',
        { error_ar: 'هذا الجزء غير مثبت على قاعدة البيانات بعد (الترحيل v32).' });
    }
    console.error('[accounting/ledger]', fn, error.message);
    throw new core.LedgerError(500, 'LEDGER_FAILED', 'The request could not be completed. Nothing was changed.', { error_ar: 'تعذر إكمال الطلب. لم يتغير شيء.' });
  }
  return data;
}

const PAGE = 1000;
async function readAll(sb, table, columns, order) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    let q = sb.from(table).select(columns);
    for (const [column, ascending] of order) q = q.order(column, { ascending });
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw core.mapDbError(error) || new core.LedgerError(500, 'LEDGER_FAILED', 'Could not load the templates.', { error_ar: 'تعذر تحميل القوالب.' });
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

module.exports = {
  rpc, readAll, PAGE,
  chart: (sb, asOf, branch) => rpc(sb, 'acc_ledger_chart', { p_as_of: asOf, p_branch: branch || null }),
  integrity: sb => rpc(sb, 'acc_chart_integrity'),
  usage: (sb, id) => rpc(sb, 'acc_ledger_account_usage', { p_id: id }),
  nextNumber: (sb, parent) => rpc(sb, 'acc_ledger_next_account_number', { p_parent: parent || null }),
  saveAccount: (sb, payload, actor) => rpc(sb, 'acc_ledger_save_account', { p_payload: payload, p_actor: actor }),
  setActive: (sb, id, active, reason, actor) => rpc(sb, 'acc_ledger_set_account_active', { p_id: id, p_active: active, p_reason: reason, p_actor: actor }),
  deleteAccount: (sb, id, reason, actor) => rpc(sb, 'acc_ledger_delete_account', { p_id: id, p_reason: reason, p_actor: actor }),
  statement: (sb, { account, from, to, branch, children }) => rpc(sb, 'acc_ledger_account_statement',
    { p_account_code: account, p_from: from, p_to: to, p_branch: branch || null, p_include_children: typeof children === 'boolean' ? children : null }),
  entry: (sb, src, key) => rpc(sb, 'acc_ledger_entry', { p_src: src, p_key: key }),
  entryList: (sb, { from, to, q, src, limit, offset }) => rpc(sb, 'acc_ledger_entry_list',
    { p_from: from, p_to: to, p_search: q || null, p_src: src || null, p_limit: limit, p_offset: offset }),
  copyEntry: (sb, src, key, idem, actor) => rpc(sb, 'acc_ledger_copy_entry', { p_src: src, p_key: key, p_idempotency_key: idem, p_actor: actor }),
  approve: (sb, voucher, version, note, actor) => rpc(sb, 'acc_ledger_approve_journal', { p_voucher: voucher, p_expected_version: version, p_note: note || null, p_actor: actor }),
  correct: (sb, voucher, reason, version, date, idem, actor) => rpc(sb, 'acc_ledger_correct_journal',
    { p_voucher: voucher, p_reason: reason, p_expected_version: version, p_date: date || null, p_idempotency_key: idem, p_actor: actor }),
  /* The approval with its validity for the version that is (or was) posted (acc_ledger_journal_approval). */
  approvalOf: (sb, voucherId) => rpc(sb, 'acc_ledger_journal_approval', { p_voucher: voucherId }),
  /* Every template and every run, read page by page in a fixed order: PostgREST answers at most 1,000 rows a
     request, so a single read would silently drop the rest. */
  async recurringList(sb) {
    const templates = await readAll(sb, 'acc_recurring_journals', '*', [['created_at', false], ['id', true]]);
    const runs = await readAll(sb, 'acc_recurring_journal_runs', 'id,template_id,occurrence,run_date,voucher_id,generated_at', [['run_date', false], ['id', true]]);
    return { templates, runs };
  },
  recurringSave: (sb, payload, actor) => rpc(sb, 'acc_recurring_save', { p_payload: payload, p_actor: actor }),
  recurringStatus: (sb, id, status, actor) => rpc(sb, 'acc_recurring_set_status', { p_id: id, p_status: status, p_actor: actor }),
  recurringGenerate: (sb, id, asOf, actor) => rpc(sb, 'acc_recurring_generate', { p_id: id, p_as_of: asOf, p_actor: actor }),
  costCenters: (sb, from, to, branch) => rpc(sb, 'acc_cost_center_list', { p_from: from, p_to: to, p_branch: branch || null }),
  costCenterSave: (sb, payload, actor) => rpc(sb, 'acc_cost_center_save', { p_payload: payload, p_actor: actor }),
  costCenterArchive: (sb, id, archive, reason, actor) => rpc(sb, 'acc_cost_center_archive', { p_id: id, p_archive: archive, p_reason: reason, p_actor: actor }),
  costCenterImport: (sb, actor) => rpc(sb, 'acc_import_cost_centers_from_source', { p_actor: actor }),
  costCenterStatement: (sb, { code, from, to, branch, children }) => rpc(sb, 'acc_cost_center_statement',
    { p_code: code, p_from: from, p_to: to, p_branch: branch || null, p_include_children: children !== false }),
};
