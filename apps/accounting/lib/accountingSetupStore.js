'use strict';

/* Database side of Accounting setup (supabase/acc-schema-v18-accounting-setup.sql). Server-only: takes the
   service-role client. Every change goes through a database function that validates, posts and audits; this module
   only calls them and shapes what the screens read. The rules it shares with the screens live in lib/accountingSetup.js. */

const setup = require('./accountingSetup');
const advice = require('./accountingSetupAdvice');

const PAGE = 1000;

function fromDb(error) {
  const mapped = setup.mapDbError(error);
  if (mapped) return mapped;
  console.error('[accounting/setup]', error && error.message);
  return new setup.SetupError(500, 'SETUP_FAILED', 'The request could not be completed. Nothing was changed.');
}

async function rpc(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args || {});
  if (error) throw fromDb(error);
  return data;
}

async function readAll(sb, table, columns, order) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb.from(table).select(columns).order(order, { ascending: true }).range(from, from + PAGE - 1);
    if (error) throw fromDb(error);
    out.push(...data);
    if (data.length < PAGE) return out;
  }
}

/* Today in the company's timezone (Riyadh unless configured), as YYYY-MM-DD. */
function today() {
  const offset = Number(process.env.NEXT_PUBLIC_COMPANY_TIMEZONE_OFFSET);
  return new Date(Date.now() + (Number.isFinite(offset) ? offset : 3) * 3600 * 1000).toISOString().slice(0, 10);
}

/* The overview, with the open decisions folded in. Where migration v21 is not applied yet the decisions cannot be
   read; the overview then says so (decisions_unavailable) instead of failing or showing them as settled. */
async function status(sb) {
  const base = await rpc(sb, 'acc_setup_status');
  const { data, error } = await sb.rpc('acc_setup_decisions', {});
  if (error) {
    if (!/PGRST202|42883|could not find the function|does not exist/i.test(`${error.code || ''} ${error.message || ''}`)) throw fromDb(error);
    return { ...setup.buildOverview(base, setup.NATIVE_REQUIRED_KEYS), decisions_unavailable: true };
  }
  return { ...setup.buildOverview(base, setup.NATIVE_REQUIRED_KEYS, advice.buildDecisions(data)), decisions_unavailable: false };
}

/* ---- native posting switches (supabase/acc-schema-v28-posting-switches.sql) ---- */
const SWITCHES = ['native_invoice_issuing_enabled', 'native_bill_posting_enabled', 'native_voucher_posting_enabled'];
async function switches(sb) {
  return { switches: (await rpc(sb, 'acc_posting_switches')) || [] };
}
async function setSwitch(sb, body, actor) {
  if (!body || !SWITCHES.includes(body.switch)) throw new setup.SetupError(400, 'UNKNOWN_SWITCH', setup.ERRORS.UNKNOWN_SWITCH[1]);
  if (typeof body.enabled !== 'boolean') throw new setup.SetupError(400, 'INVALID_PATCH', setup.ERRORS.INVALID_PATCH[1]);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 5 || reason.length > 500) throw new setup.SetupError(400, 'REASON_REQUIRED', setup.ERRORS.REASON_REQUIRED[1]);
  return rpc(sb, 'acc_set_posting_switch', { p_switch: body.switch, p_enabled: body.enabled, p_reason: reason, p_actor: actor });
}

/* ---- chart of accounts ---- */
const ACCOUNT_COLUMNS = 'id,account_code,name,name_ar,account_type,parent_id,is_postable,is_active,source_system,source_account_number,source_name,local_edits,imported_at,updated_at';

async function chart(sb) {
  const [rows, { data: mapped, error }] = await Promise.all([
    readAll(sb, 'acc_chart_of_accounts', ACCOUNT_COLUMNS, 'account_code'),
    sb.from('acc_posting_accounts').select('key,account_id'),
  ]);
  if (error) throw fromDb(error);
  const keysOf = new Map();
  for (const row of mapped || []) keysOf.set(row.account_id, [...(keysOf.get(row.account_id) || []), row.key]);
  const byId = new Map(rows.map(row => [row.id, row]));
  const levelOf = row => { let level = 0; for (let p = row.parent_id, guard = 0; p && byId.has(p) && guard < 30; p = byId.get(p).parent_id, guard++) level++; return level; };
  const accounts = rows
    .sort((a, b) => (a.account_code < b.account_code ? -1 : a.account_code > b.account_code ? 1 : 0))   // code-point order = the tree, depth first
    .map(row => ({ ...row, level: levelOf(row), posting_keys: keysOf.get(row.id) || [] }));
  return {
    accounts,
    summary: {
      total: accounts.length, imported: accounts.filter(a => a.source_system).length, without_type: accounts.filter(a => !a.account_type).length,
      headings: accounts.filter(a => !a.is_postable).length, inactive: accounts.filter(a => !a.is_active).length,
    },
    account_types: setup.ACCOUNT_TYPES,
  };
}

const importChart = (sb, actor) => rpc(sb, 'acc_import_chart_from_source', { p_actor: actor });
const updateAccount = (sb, id, body, actor) => rpc(sb, 'acc_update_account', { p_id: id, p_patch: setup.cleanAccountPatch(body), p_actor: actor });

/* ---- posting accounts ---- */
async function postingAccounts(sb) {
  const { data, error } = await sb.from('acc_posting_accounts').select('key,account_id,updated_at');
  if (error) throw fromDb(error);
  const ids = (data || []).map(row => row.account_id);
  let accounts = [];
  if (ids.length) {
    const found = await sb.from('acc_chart_of_accounts').select('id,account_code,name,name_ar,account_type,is_postable,is_active').in('id', ids);
    if (found.error) throw fromDb(found.error);
    accounts = found.data;
  }
  const byId = new Map(accounts.map(a => [a.id, a]));
  const byKey = new Map((data || []).map(row => [row.key, row]));
  return {
    keys: setup.POSTING_KEYS.map(def => {
      const row = byKey.get(def.key);
      const account = row ? byId.get(row.account_id) || null : null;
      return { ...def, required_for_posting: setup.NATIVE_REQUIRED_KEYS.includes(def.key), account, updated_at: row ? row.updated_at : null,
        fits: account ? setup.postingTypeOk(def.key, account.account_type) && account.is_active && account.is_postable : null };
    }),
    mapped: (data || []).length, total: setup.POSTING_KEY_NAMES.length,
  };
}

function setPostingAccount(sb, body, actor) {
  if (!body || !setup.POSTING_KEY_NAMES.includes(body.key)) throw new setup.SetupError(400, 'INVALID_POSTING_KEY', setup.ERRORS.INVALID_POSTING_KEY[1]);
  if (!setup.isUuid(body.account_id)) throw new setup.SetupError(400, 'ACCOUNT_NOT_FOUND', 'Choose an account.');
  return rpc(sb, 'acc_set_posting_account', { p_key: body.key, p_account: body.account_id, p_actor: actor });
}

/* ---- tax codes ---- */
const taxCodes = async sb => ({ tax_codes: await rpc(sb, 'acc_tax_codes_list'), tax_types: setup.TAX_TYPES });
const saveTaxCode = (sb, body, actor, editing) => rpc(sb, 'acc_save_tax_code', { p_payload: setup.cleanTaxCode(body, { editing }), p_actor: actor });

/* ---- fiscal periods ---- */
async function periods(sb) {
  const { data, error } = await sb.from('acc_periods')
    .select('id,name,start_date,end_date,is_closed,fiscal_year,closed_at,close_reason,reopened_at,reopen_reason').order('start_date', { ascending: true }).limit(600);
  if (error) throw fromDb(error);
  const { data: settings, error: settingsError } = await sb.from('acc_settings').select('fiscal_year_start,cutover_date').limit(1).maybeSingle();
  if (settingsError) throw fromDb(settingsError);
  return { periods: data || [], fiscal_year_start: (settings && settings.fiscal_year_start) || '01-01', cutover_date: (settings && settings.cutover_date) || null, today: today() };
}

function createYear(sb, body, actor) {
  const year = Number(body && body.year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw new setup.SetupError(400, 'INVALID_YEAR', setup.ERRORS.INVALID_YEAR[1]);
  return rpc(sb, 'acc_create_fiscal_year_periods', { p_year: year, p_actor: actor });
}

function reasonOf(body) {
  const reason = body && typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  if (!reason) throw new setup.SetupError(400, 'REASON_REQUIRED', setup.ERRORS.REASON_REQUIRED[1]);
  return reason;
}

function setPeriodClosed(sb, body, actor, closed) {
  if (!body || !setup.isUuid(body.id)) throw new setup.SetupError(404, 'PERIOD_NOT_FOUND', setup.ERRORS.PERIOD_NOT_FOUND[1]);
  return rpc(sb, closed ? 'acc_close_period' : 'acc_reopen_period', { p_id: body.id, p_reason: reasonOf(body), p_actor: actor });
}

/* ---- cutover ---- */
async function cutover(sb) {
  const s = await rpc(sb, 'acc_setup_status');
  /* The rounding account the accountant recorded (v21). Where that column does not exist yet nothing is recorded. */
  const recorded = await sb.from('acc_settings').select('opening_rounding_account_id').limit(1).maybeSingle();
  return { cutover_date: s.cutover_date || null, fiscal_year_start: s.fiscal_year_start || '01-01', opening_balance: s.opening_balance || null,
    native: s.native, source: s.source, today: today(),
    opening_rounding_account_id: (!recorded.error && recorded.data && recorded.data.opening_rounding_account_id) || null };
}

function setCutover(sb, body, actor) {
  if (!body || !setup.isIsoDate(body.cutover_date)) throw new setup.SetupError(400, 'CUTOVER_DATE_REQUIRED', setup.ERRORS.CUTOVER_DATE_REQUIRED[1]);
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  return rpc(sb, 'acc_set_cutover_date', { p_date: body.cutover_date, p_reason: reason || null, p_actor: actor });
}

/* ---- opening balances ---- */
async function openingPreview(sb, date) {
  let cutoverDate = date;
  if (cutoverDate !== undefined && cutoverDate !== null && !setup.isIsoDate(cutoverDate)) throw new setup.SetupError(400, 'INVALID_DATE', setup.ERRORS.INVALID_DATE[1]);
  if (!cutoverDate) {
    const { data, error } = await sb.from('acc_settings').select('cutover_date').limit(1).maybeSingle();
    if (error) throw fromDb(error);
    cutoverDate = data && data.cutover_date;
  }
  if (!cutoverDate) return { cutover_date: null, rows: [], blockers: ['CUTOVER_NOT_SET'], can_post: false, posted: null };
  return rpc(sb, 'acc_opening_balance_preview', { p_cutover: cutoverDate });
}

/* The exact sentence the administrator must type before an opening balance is posted. */
const confirmationText = cutoverDate => `POST OPENING ${cutoverDate}`;

function postOpening(sb, body, actor) {
  if (!body || !setup.isIsoDate(body.cutover_date)) throw new setup.SetupError(400, 'CUTOVER_DATE_REQUIRED', setup.ERRORS.CUTOVER_DATE_REQUIRED[1]);
  if (!setup.isDecimalText(body.expected_total)) throw new setup.SetupError(400, 'STALE_PREVIEW', 'Open the preview again and confirm the total shown there.');
  if (String(body.confirm || '').trim() !== confirmationText(body.cutover_date)) {
    throw new setup.SetupError(400, 'CONFIRMATION_REQUIRED', `Type "${confirmationText(body.cutover_date)}" to confirm.`);
  }
  if (body.rounding_account_id !== undefined && body.rounding_account_id !== null && body.rounding_account_id !== '' && !setup.isUuid(body.rounding_account_id)) {
    throw new setup.SetupError(400, 'ACCOUNT_NOT_FOUND', 'Choose an account.');
  }
  return rpc(sb, 'acc_post_opening_balance', { p_cutover: body.cutover_date, p_expected_total: body.expected_total, p_actor: actor,
    p_rounding_account: body.rounding_account_id || null });
}

const reverseOpening = (sb, body, actor) => rpc(sb, 'acc_reverse_opening_balance', { p_reason: reasonOf(body), p_actor: actor });

/* ---- native trial balance ---- */
async function trialBalance(sb, from, to) {
  let dateFrom = from, dateTo = to;
  if (!dateFrom || !dateTo) {
    const { data, error } = await sb.from('acc_settings').select('cutover_date').limit(1).maybeSingle();
    if (error) throw fromDb(error);
    dateTo = dateTo || today();
    dateFrom = dateFrom || (data && data.cutover_date && data.cutover_date <= dateTo ? data.cutover_date : `${dateTo.slice(0, 4)}-01-01`);
  }
  if (!setup.isIsoDate(dateFrom) || !setup.isIsoDate(dateTo) || dateFrom > dateTo) throw new setup.SetupError(400, 'INVALID_DATE_RANGE', setup.ERRORS.INVALID_DATE_RANGE[1]);
  return rpc(sb, 'acc_native_trial_balance', { p_from: dateFrom, p_to: dateTo });
}

/* ---- account-type suggestions (v21). Reading never changes anything; a type is written only by the two calls a
   person makes: applyTypes (the accounts and types they confirmed) and acceptCertain (one heading). ---- */
async function typeSuggestions(sb) {
  const data = await rpc(sb, 'acc_account_type_suggestions');
  return { ...data, rows: advice.annotateTreatments(data.rows), progress: advice.typeProgress(data.summary), account_types: setup.ACCOUNT_TYPES };
}

const applyTypes = (sb, body, actor) => rpc(sb, 'acc_apply_account_types', { p_items: advice.cleanTypeItems(body && body.items), p_actor: actor, p_batch: advice.cleanBatchLabel(body && body.batch) });

function acceptCertain(sb, body, actor) {
  if (!body || !setup.isUuid(body.heading_id)) throw new setup.SetupError(404, 'ACCOUNT_NOT_FOUND', setup.ERRORS.ACCOUNT_NOT_FOUND[1]);
  return rpc(sb, 'acc_accept_certain_types', { p_heading: body.heading_id, p_actor: actor });
}

const loadSourceMeta = (sb, body, actor) => rpc(sb, 'acc_load_source_chart_meta', { p_rows: advice.cleanSourceMetaRows(body && body.rows), p_actor: actor });

/* ---- posting-account evidence (v21) ---- */
async function postingRecommendations(sb) {
  const data = await rpc(sb, 'acc_posting_account_recommendations');
  const defs = new Map(setup.POSTING_KEYS.map(def => [def.key, def]));
  return { ...data, keys: (data.keys || []).map(row => ({ ...row, types: (defs.get(row.key) || {}).types || [], required_for_posting: setup.NATIVE_REQUIRED_KEYS.includes(row.key) })) };
}

function headingAccounts(sb, headingId) {
  if (!setup.isUuid(headingId)) throw new setup.SetupError(404, 'ACCOUNT_NOT_FOUND', setup.ERRORS.ACCOUNT_NOT_FOUND[1]);
  return rpc(sb, 'acc_posting_heading_accounts', { p_heading: headingId });
}

const createAccount = (sb, body, actor) => rpc(sb, 'acc_create_account', { p_payload: advice.cleanNewAccount(body), p_actor: actor });

/* ---- open decisions (v21) ---- */
async function decisions(sb, date) {
  const cutoverDate = advice.cleanCutoverQuery(date);
  return advice.buildDecisions(await rpc(sb, 'acc_setup_decisions', { p_cutover: cutoverDate }));
}

function setRoundingAccount(sb, body, actor) {
  const id = body ? body.account_id : undefined;
  if (id !== null && !setup.isUuid(id)) throw new setup.SetupError(400, 'ACCOUNT_NOT_FOUND', 'Choose an account.');
  return rpc(sb, 'acc_set_opening_rounding_account', { p_account: id, p_actor: actor });
}

module.exports = {
  switches, setSwitch, SWITCHES,
  SetupError: setup.SetupError, status, chart, importChart, updateAccount, postingAccounts, setPostingAccount, taxCodes, saveTaxCode,
  periods, createYear, setPeriodClosed, cutover, setCutover, openingPreview, postOpening, reverseOpening, confirmationText, trialBalance, today,
  typeSuggestions, applyTypes, acceptCertain, loadSourceMeta, postingRecommendations, headingAccounts, createAccount, decisions, setRoundingAccount,
};
