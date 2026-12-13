'use strict';

/* Accounting setup, the advisory side: account-type suggestions, posting-account evidence and the list of business
   decisions that are still open (supabase/acc-schema-v21-setup-suggestions.sql holds the database side and is the
   single place where a suggestion is derived or a decision is written). Pure: no database, no network.
   Nothing in this module decides anything: it validates what a person sends and shapes what a person reads. */

const { ACCOUNT_TYPES, POSTING_KEY_NAMES, NATIVE_REQUIRED_KEYS, SetupError, isUuid, isIsoDate } = require('./accountingSetup');

/* The last day SmartLife can be read or changed (the subscription ends). A business fact given by the company, not
   derived from data; shown next to the cutover options so the choice is made knowing it. */
const SOURCE_ACCESS_ENDS = '2026-12-19';

/* SmartLife's six sections, as its chart states them (compared without case). */
const SOURCE_SECTIONS = ['assets', 'liabilities', 'cost of goods sold', 'net sales', 'expenses', 'income'];
const MAX_META_ROWS = 5000;

const text = value => (value === null || value === undefined ? '' : String(value).trim());
const bad = (code, message, status = 400) => new SetupError(status, code, message);

/* SmartLife's chart as its own chart endpoint returns it (rows of id, account_num, parent_id, account_type_name,
   account_type) or already in our field names → the five fields the database stores. Names and anything else in the
   rows are dropped here and never stored. */
function cleanSourceMetaRows(input) {
  const rows = Array.isArray(input) ? input : input && Array.isArray(input.rows) ? input.rows : null;
  if (!rows || rows.length === 0) throw bad('SOURCE_META_INVALID', 'The file holds no account rows.');
  if (rows.length > MAX_META_ROWS) throw bad('SOURCE_META_INVALID', `The file holds more than ${MAX_META_ROWS} rows.`);
  const seen = new Set();
  return rows.map((row, index) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw bad('SOURCE_META_INVALID', `Row ${index + 1} is not an account.`);
    const number = text(row.account_number !== undefined ? row.account_number : row.account_num);
    if (!number || number.length > 40) throw bad('SOURCE_META_INVALID', `Row ${index + 1} has no account number.`);
    if (seen.has(number)) throw bad('SOURCE_META_DUPLICATE', `Account number ${number} appears more than once.`);
    seen.add(number);
    const section = text(row.source_type_name !== undefined ? row.source_type_name : row.account_type_name);
    if (section && !SOURCE_SECTIONS.includes(section.toLowerCase())) throw bad('SOURCE_META_INVALID', `Row ${index + 1} has a section that is not one of SmartLife's six.`);
    const side = row.source_nature !== undefined ? text(row.source_nature) : { 1: 'debit', 2: 'credit' }[text(row.account_type)] || '';
    if (side && side !== 'debit' && side !== 'credit') throw bad('SOURCE_META_INVALID', `Row ${index + 1} has a side that is neither debit nor credit.`);
    const parent = text(row.source_parent_id !== undefined ? row.source_parent_id : row.parent_id);
    const id = text(row.source_account_id !== undefined ? row.source_account_id : row.id);
    return { account_number: number, source_account_id: id || null, source_parent_id: parent && parent !== '0' ? parent : null,
      source_type_name: section || null, source_nature: side || null };
  });
}

/* [{account_id, account_type}] the accountant confirmed. */
function cleanTypeItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw bad('INVALID_PATCH', 'Choose at least one account.');
  if (items.length > MAX_META_ROWS) throw bad('INVALID_PATCH', 'Too many accounts in one request.');
  const seen = new Set();
  return items.map(item => {
    if (!item || typeof item !== 'object' || !isUuid(item.account_id)) throw bad('ACCOUNT_NOT_FOUND', 'That account no longer exists.', 404);
    if (!ACCOUNT_TYPES.includes(item.account_type)) throw bad('INVALID_ACCOUNT_TYPE', 'Choose one of the five account types.');
    if (seen.has(item.account_id)) throw bad('INVALID_PATCH', 'An account appears twice in the request.');
    seen.add(item.account_id);
    return { account_id: item.account_id, account_type: item.account_type };
  });
}

/* A new account a person asked for: number, name, optional Arabic name, parent and type. */
function cleanNewAccount(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('INVALID_PATCH', 'The request is not valid.');
  const code = text(body.account_code);
  if (!/^[0-9A-Za-z][0-9A-Za-z.-]{0,39}$/.test(code)) throw bad('ACCOUNT_CODE_INVALID', 'Enter an account number: letters, digits, dots and dashes, 40 characters at most.');
  const name = text(body.name);
  if (!name) throw bad('ACCOUNT_NAME_REQUIRED', 'Enter a name for the account.');
  if (name.length > 200 || text(body.name_ar).length > 200) throw bad('ACCOUNT_NAME_TOO_LONG', 'The account name is too long (200 characters at most).');
  const out = { account_code: code, name };
  if (text(body.name_ar)) out.name_ar = text(body.name_ar);
  if (body.parent_id !== undefined && body.parent_id !== null && body.parent_id !== '') {
    if (!isUuid(body.parent_id)) throw bad('PARENT_NOT_FOUND', 'The heading no longer exists.', 404);
    out.parent_id = body.parent_id;
  }
  if (body.account_type !== undefined && body.account_type !== null && body.account_type !== '') {
    if (!ACCOUNT_TYPES.includes(body.account_type)) throw bad('INVALID_ACCOUNT_TYPE', 'Choose one of the five account types.');
    out.account_type = body.account_type;
  }
  return out;
}

const addDays = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
const isZero = value => value === null || value === undefined || Number(value) === 0;

/* The two ways the books can start here, with what each needs, carries and leaves out. Facts only; the page words them.
   `cutover` is acc_setup_decisions().cutover. */
function cutoverOptions(cutover, accessEnds = SOURCE_ACCESS_ENDS) {
  const c = cutover || {};
  if (!c.last_entry_date || !c.ledger_fiscal_year_start || !c.ledger_next_fiscal_year_start) return [];
  const nextStart = c.ledger_next_fiscal_year_start;
  const yearEnd = addDays(nextStart, -1);
  const opened = Number(c.ledger_next_year_opening_entries) > 0;
  return [
    { code: 'next_year_start', date: nextStart, needs_source_year_close: true, source_year_end: yearEnd, source_year_opened: opened,
      source_access_ends: accessEnds || null,
      /* The old ERP can only close a year after its last day. When access ends on or before that day, the year-opening
         entry this option needs will never exist. */
      obtainable: opened || !accessEnds || accessEnds > yearEnd,
      carries: 'closed_balances', leaves_out: 'nothing_of_the_year' },
    { code: 'inside_synchronized_year', earliest_date: c.ledger_fiscal_year_start, latest_date: addDays(c.last_entry_date, 1), last_entry_date: c.last_entry_date,
      needs_source_year_close: false, obtainable: Number(c.ledger_year_opening_entries) > 0,
      carries: 'year_opening_plus_movement_with_profit_and_loss', leaves_out: 'source_entries_on_or_after_cutover_and_drafts' },
  ];
}

/* acc_setup_decisions() → the decisions that are still open, each with the figures it needs. A decision is open until
   the data shows it was taken; nothing here takes one. Order: what must be settled first comes first. */
function buildDecisions(raw, { accessEnds = SOURCE_ACCESS_ENDS } = {}) {
  const r = raw || {};
  const types = r.account_types || {}, posting = r.posting_accounts || {}, cutover = r.cutover || {}, rounding = r.rounding || {}, drafts = r.drafts || {};
  const posted = !!r.opening_posted;
  const mapped = new Set(Array.isArray(posting.mapped) ? posting.mapped : []);
  const missing = POSTING_KEY_NAMES.filter(key => !mapped.has(key));
  const unfit = Array.isArray(posting.unfit) ? posting.unfit : [];
  const blockers = Array.isArray(cutover.blockers) ? cutover.blockers : [];
  const open = [];

  if (Number(types.untyped) > 0) {
    open.push({ key: 'account_types', untyped: Number(types.untyped), certain: Number(types.certain) || 0, review: Number(types.review) || 0,
      no_evidence: Number(types.no_evidence) || 0, typed: Number(types.typed) || 0, accounts: Number(types.accounts) || 0,
      source_metadata_rows: Number(types.source_metadata_rows) || 0 });
  }
  if (missing.length || unfit.length) {
    open.push({ key: 'posting_accounts', missing, missing_required: missing.filter(key => NATIVE_REQUIRED_KEYS.includes(key)), unfit, mapped: mapped.size, total: POSTING_KEY_NAMES.length });
  }

  /* The cutover date is a decision until an opening balance stands on it. A date that is set but cannot be used is
     still open, and says why. Judged for the configured date only (a what-if date never closes or opens it). */
  const judged = cutover.evaluated_because !== 'requested';
  let cutoverState = null;
  if (!posted) {
    if (!cutover.configured_date) cutoverState = 'not_set';
    else if (judged && blockers.includes('SOURCE_YEAR_NOT_OPENED')) cutoverState = 'source_year_not_opened';
    else if (judged && cutover.after_last_entry) cutoverState = 'after_last_entry';
  }
  if (cutoverState) {
    open.push({ key: 'cutover', state: cutoverState, configured_date: cutover.configured_date || null, evaluated_date: cutover.evaluated_date || null,
      last_entry_date: cutover.last_entry_date || null, last_synced_at: cutover.last_synced_at || null, days_after_last_entry: cutover.days_after_last_entry ?? null,
      source_access_ends: accessEnds || null, options: cutoverOptions(cutover, accessEnds) });
  }

  /* The residual exists only for a date. Without any date there is nothing to compute, and the cutover decision above
     already says so. */
  const chosen = rounding.chosen_account || null;
  const chosenUsable = !!chosen && chosen.is_active !== false && chosen.is_postable !== false;
  const residual = !isZero(rounding.difference_as_stored) || !isZero(rounding.residual_rounded);
  if (!posted && rounding.evaluated_date && residual && !chosenUsable) {
    open.push({ key: 'rounding', evaluated_date: rounding.evaluated_date, provisional_date: cutover.evaluated_because !== 'configured',
      difference_as_stored: rounding.difference_as_stored_text ?? String(rounding.difference_as_stored),
      residual_rounded: rounding.residual_rounded_text ?? String(rounding.residual_rounded),
      accounts_with_fraction_below_halala: Number(rounding.accounts_with_fraction_below_halala) || 0,
      largest_decimal_places: Number(rounding.largest_decimal_places) || 0, chosen_account: chosen, chosen_unusable: !!chosen && !chosenUsable });
  }
  if (!posted && Number(drafts.count) > 0) {
    open.push({ key: 'drafts', count: Number(drafts.count), entries: Array.isArray(drafts.entries) ? drafts.entries : [] });
  }

  return { open, open_keys: open.map(d => d.key), opening_posted: posted, source_access_ends: accessEnds || null,
    account_types: types, posting_accounts: { missing, unfit, mapped: mapped.size, total: POSTING_KEY_NAMES.length },
    cutover: { ...cutover, options: cutoverOptions(cutover, accessEnds) }, rounding, drafts: { count: Number(drafts.count) || 0, entries: Array.isArray(drafts.entries) ? drafts.entries : [] } };
}

/* Progress of account classification for the chart tab: typed / suggested / no evidence, each a real count. */
function typeProgress(summary) {
  const s = summary || {};
  const accounts = Number(s.accounts) || 0, typed = Number(s.typed) || 0;
  return { accounts, typed, untyped: Number(s.untyped) || 0, certain: Number(s.certain) || 0, review: Number(s.review) || 0, no_evidence: Number(s.no_evidence) || 0,
    typed_pct: accounts ? Math.floor((typed / accounts) * 100) : 0 };
}

/* Special account treatments. SmartLife files every account under one of six sections and has no equity or contra
   section, so its section alone cannot tell the accountant that an accumulated-depreciation account sits against fixed
   assets or that a provision for doubtful debts reduces receivables. These rules read the account's own name, then
   the names of the headings above it (nearest first, only for the rules marked inherit), in Arabic or English as
   SmartLife holds them, and name the treatment an accountant usually gives such an account.
   A hint is advice for the person deciding. It never sets a type. Where the right type depends on facts the chart
   cannot show (owner and partner accounts, related parties, temporary accounts, a heading that mixes provisions),
   it suggests no type at all. */
const TREATMENTS = [
  { code: 'accumulated_depreciation', suggest: 'Asset', contra: true, inherit: true, re: /(مجمع|مخصص)\s*(ال)?(اهلاك|إهلاك|استهلاك)|accumulated\s+depreciation/i },
  { code: 'doubtful_debts', suggest: 'Asset', contra: true, re: /مشكوك|doubtful|bad\s+debt/i },
  { code: 'slow_moving_stock', suggest: 'Asset', contra: true, re: /(بضاعة|بضاعه|مخزون)\s*راكد|slow[\s-]*moving|obsolete/i },
  { code: 'vat_payable', suggest: 'Liability', inherit: true, re: /القيمة\s*المضافة|\bvat\b/i },
  { code: 'zakat_payable', suggest: 'Liability', re: /زكاة|الزكاة|zakat/i },
  { code: 'end_of_service', suggest: 'Liability', re: /نهاية\s*الخدمة|end\s+of\s+service/i },
  { code: 'mixed_provisions', suggest: null, headingOnly: true, re: /مخصصات|provisions/i },
  { code: 'loans', suggest: 'Liability', re: /قروض|قرض|\bloans?\b/i },
  { code: 'accrued_expenses', suggest: 'Liability', inherit: true, re: /مستحق|accrued/i },
  { code: 'cancelled', suggest: null, postableOnly: true, re: /^\s*(ملغي|ملغى|cancell?ed)\s*$/i },
  { code: 'trade_payables', suggest: 'Liability', inherit: true, re: /الدائنون|دائنون|creditors|موردين|suppliers/i },
  { code: 'other_credit_balances', suggest: 'Liability', re: /ارصدة\s*دائنة|أرصدة\s*دائنة|other\s+credit\s+balances/i },
  { code: 'related_parties', suggest: null, inherit: true, re: /ذو[يى]?\s*علاقة|ذات\s*علاقة|related\s+part|شقيقة|sister\s+compan/i },
  { code: 'temporary_accounts', suggest: null, re: /مؤقت|temporary|suspense|clearing/i },
  { code: 'capital', suggest: 'Equity', re: /رأس\s*المال|راس\s*المال|\bcapital\b/i },
  { code: 'reserves_and_earnings', suggest: 'Equity', re: /احتياط|ارباح|أرباح|خسائر|retained|reserve|earnings/i },
  { code: 'owner_accounts', suggest: null, postableOnly: true, inherit: true, re: /حقوق\s*الملكية|حسابات\s*الادارة|حسابات\s*الإدارة|owner'?s?\s+equity|partners?'?\s+current/i },
  { code: 'equity_heading', suggest: 'Equity', headingOnly: true, re: /حقوق\s*الملكية|owner'?s?\s+equity/i },
];

const namesOf = row => [row && row.name, row && row.name_ar].map(text).filter(Boolean);
const ruleFits = (rule, row, own) => (own ? !(rule.headingOnly && row.is_postable) && !(rule.postableOnly && !row.is_postable) : rule.inherit && !(rule.postableOnly && !row.is_postable));

/* The treatment for one account, from its own name or (inherit rules only) a heading above it. rowsById holds the
   other rows of the same answer (headings without a type are among them); a heading that already has a type is
   not, which is right: its type already speaks for it. */
function treatmentFor(row, rowsById) {
  const chain = [];
  const seen = new Set();
  for (let at = row; at && !seen.has(at.account_id); at = rowsById.get(at.parent_id)) { seen.add(at.account_id); chain.push(at); }
  for (let i = 0; i < chain.length; i++) {
    const own = i === 0;
    for (const rule of TREATMENTS) {
      if (!ruleFits(rule, row, own)) continue;
      if (namesOf(chain[i]).some(n => rule.re.test(n))) return { code: rule.code, suggest: rule.suggest, contra: !!rule.contra, from: chain[i].account_code, inherited: !own };
    }
  }
  return null;
}

/* Every row of an account-type answer with its treatment hint (null when no rule applies). */
function annotateTreatments(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const byId = new Map(list.map(r => [r.account_id, r]));
  return list.map(r => ({ ...r, treatment: treatmentFor(r, byId) }));
}

/* A label the accountant's group decision is filed under in the audit ('heading:20201'), or none. */
const cleanBatchLabel = value => {
  const v = text(value);
  if (!v) return null;
  if (!/^heading:[0-9A-Za-z.-]{1,40}$/.test(v)) throw bad('INVALID_PATCH', 'That group label is not valid.');
  return v;
};

const cleanCutoverQuery = value => {
  if (value === undefined || value === null || value === '') return null;
  if (!isIsoDate(value)) throw bad('INVALID_DATE', 'That date is not valid.');
  return value;
};

module.exports = { SOURCE_ACCESS_ENDS, SOURCE_SECTIONS, cleanSourceMetaRows, cleanTypeItems, cleanNewAccount, cutoverOptions, buildDecisions, typeProgress, cleanCutoverQuery,
  TREATMENTS, treatmentFor, annotateTreatments, cleanBatchLabel };
