'use strict';

/* Accounting setup: the rules the screens and the API share (supabase/acc-schema-v18-accounting-setup.sql holds the
   database side and is the single place where anything is decided or posted). Pure: no database, no network.
   Used by lib/accountingSetupStore.js, the routes under app/api/settings/accounting and the setup page. */

const ACCOUNT_TYPES = ['Asset', 'Liability', 'Equity', 'Revenue', 'Expense'];
const TAX_TYPES = ['vat', 'zero_rated', 'exempt', 'out_of_scope'];

/* The nine posting keys and the account types each accepts. Mirrors acc_posting_type_ok() in v18 (tested against it). */
const POSTING_KEYS = [
  { key: 'sales', types: ['Revenue'], en: 'Sales', ar: 'المبيعات', use_en: 'Net amount of every sales invoice', use_ar: 'صافي كل فاتورة مبيعات' },
  { key: 'output_vat', types: ['Liability'], en: 'Output VAT', ar: 'ضريبة المخرجات', use_en: 'VAT charged to customers', use_ar: 'الضريبة المحصلة من العملاء' },
  { key: 'receivables', types: ['Asset'], en: 'Receivables', ar: 'الذمم المدينة', use_en: 'What customers owe', use_ar: 'ما على العملاء' },
  { key: 'purchases', types: ['Expense', 'Asset'], en: 'Purchases', ar: 'المشتريات', use_en: 'Net amount of every purchase bill', use_ar: 'صافي كل فاتورة مشتريات' },
  { key: 'input_vat', types: ['Asset', 'Liability'], en: 'Input VAT', ar: 'ضريبة المدخلات', use_en: 'VAT paid to suppliers', use_ar: 'الضريبة المدفوعة للموردين' },
  { key: 'payables', types: ['Liability'], en: 'Payables', ar: 'الذمم الدائنة', use_en: 'What is owed to suppliers', use_ar: 'ما للموردين' },
  { key: 'inventory', types: ['Asset'], en: 'Inventory', ar: 'المخزون', use_en: 'Stock held in warehouses', use_ar: 'المخزون في المستودعات' },
  { key: 'cash', types: ['Asset'], en: 'Cash', ar: 'الصندوق', use_en: 'Receipts and payments in cash', use_ar: 'المقبوضات والمدفوعات النقدية' },
  { key: 'bank', types: ['Asset'], en: 'Bank', ar: 'البنك', use_en: 'Receipts and payments through the bank', use_ar: 'المقبوضات والمدفوعات البنكية' },
];
const POSTING_KEY_NAMES = POSTING_KEYS.map(k => k.key);
/* The keys native posting needs today: the same list as REQUIRED_POSTING_KEYS in lib/nativeDocuments.js, which does not
   export it (a test reads that file and fails if the two lists drift). Inventory is mapped for stock but not required. */
const NATIVE_REQUIRED_KEYS = ['sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'cash', 'bank'];
const postingTypeOk = (key, type) => { const def = POSTING_KEYS.find(k => k.key === key); return !!def && def.types.includes(type); };

/* ACC:* codes raised by v18 → HTTP status and a message a person can act on. */
const ERRORS = {
  SOURCE_CHART_EMPTY: [409, 'The old ERP\'s account list has not been synced yet, so there is nothing to import.'],
  ACCOUNT_NOT_FOUND: [404, 'That account no longer exists.'],
  ACCOUNT_NAME_REQUIRED: [400, 'Enter a name for the account.'],
  ACCOUNT_NAME_TOO_LONG: [400, 'The account name is too long (200 characters at most).'],
  INVALID_ACCOUNT_TYPE: [400, 'Choose one of the five account types.'],
  INVALID_PATCH: [400, 'The request is not valid.'],
  ACCOUNT_IS_MAPPED: [409, 'This account is a posting account. Map that posting key to another account first.'],
  ACCOUNT_TYPE_NOT_PLAUSIBLE: [409, 'That account type does not fit this posting key.'],
  ACCOUNT_HAS_ENTRIES: [409, 'This account has journal entries, so it cannot become a heading.'],
  INVALID_POSTING_KEY: [400, 'Unknown posting key.'],
  ACCOUNT_INACTIVE: [409, 'That account is inactive.'],
  ACCOUNT_NOT_POSTABLE: [409, 'That account is a heading. Choose an account that can be posted to.'],
  ACCOUNT_TYPE_MISSING: [409, 'That account has no type yet. Set its type in the chart of accounts first.'],
  ACCOUNT_ALREADY_MAPPED: [409, 'That account is already used by another posting key.'],
  POSTING_ACCOUNT_IN_USE: [409, 'Entries were already posted through this key. Changing its account now would split them across two accounts.'],
  TAX_CODE_NOT_FOUND: [404, 'That tax code no longer exists.'],
  TAX_CODE_REQUIRED: [400, 'Enter a code (30 characters at most).'],
  TAX_NAME_REQUIRED: [400, 'Enter a name (120 characters at most).'],
  INVALID_TAX_RATE: [400, 'The rate must be a number from 0 to less than 100, with at most four decimals.'],
  INVALID_TAX_TYPE: [400, 'Choose a tax type.'],
  TAX_RATE_MUST_BE_ZERO: [400, 'Only a VAT code can carry a rate. Zero-rated, exempt and out-of-scope codes are 0%.'],
  TAX_CODE_EXISTS: [409, 'Another tax code already uses that code.'],
  TAX_CODE_IN_USE: [409, 'This code is used on documents, so its rate and type cannot change. Add a new code and deactivate this one.'],
  INVALID_YEAR: [400, 'Enter a year between 2000 and 2100.'],
  PERIOD_OVERLAP: [409, 'A different period already covers part of that year. Nothing was created.'],
  PERIOD_NOT_FOUND: [404, 'That period no longer exists.'],
  PERIOD_ALREADY_CLOSED: [409, 'That period is already closed.'],
  PERIOD_NOT_CLOSED: [409, 'That period is not closed.'],
  PERIOD_CLOSED: [409, 'That date is inside a closed period. Reopen the period first.'],
  REASON_REQUIRED: [400, 'Enter a reason.'],
  UNKNOWN_SWITCH: [400, 'Unknown posting switch.'],
  SWITCH_NOT_READY: [409, 'This switch cannot be turned on yet: a prerequisite is not met.'],
  ACTOR_REQUIRED: [400, 'Your session has no user. Sign in again.'],
  SETTINGS_MISSING: [409, 'The accounting settings row is missing. Nothing was changed.'],
  CUTOVER_DATE_REQUIRED: [400, 'Choose a cutover date.'],
  INVALID_DATE: [400, 'That date is not valid.'],
  INVALID_DATE_RANGE: [400, 'Choose a valid date range (from on or before to).'],
  INVALID_FISCAL_YEAR_START: [409, 'The fiscal year start in Accounting Settings is not a valid month and day.'],
  OPENING_ALREADY_POSTED: [409, 'An opening balance is already posted. Reverse it before changing the cutover date or posting another.'],
  OPENING_NOT_POSTED: [409, 'There is no opening balance to reverse.'],
  NATIVE_ENTRIES_BEFORE_CUTOVER: [409, 'Journal entries posted in this app are dated before that cutover date. The books here must start on the cutover date.'],
  CUTOVER_MISMATCH: [409, 'The opening balance can only be posted for the cutover date that is set.'],
  SOURCE_YEAR_NOT_OPENED: [409, 'The old ERP has no year-opening entry for that fiscal year, so its balances cannot be taken. Close the previous year in the old ERP and sync again, or choose a cutover date inside a year it has opened.'],
  OPENING_UNMAPPED_ACCOUNTS: [409, 'Some accounts with a balance have no usable account here. Import the chart, or make those accounts active and postable.'],
  OPENING_NOT_BALANCED: [409, 'The balances taken from the old ERP do not balance, so nothing was posted.'],
  NOTHING_TO_POST: [409, 'There is no balance to bring forward for that date.'],
  UNSANCTIONED_ENTRIES: [409, 'There are journal entries on or after the cutover date that were not created by a posting function. Review them first.'],
  STALE_PREVIEW: [409, 'The balances changed since this preview was shown. Review the new preview and confirm again.'],
  UNBALANCED_JOURNAL: [409, 'The entry does not balance, so nothing was posted.'],
  /* v21 (setup suggestions) */
  ACCOUNT_ALREADY_TYPED: [409, 'One of these accounts already has a type. Reload the list; a type that is set is changed in the chart of accounts.'],
  SOURCE_META_INVALID: [400, 'The file is not SmartLife\'s chart of accounts: every row needs an account number and one of SmartLife\'s six sections.'],
  SOURCE_META_DUPLICATE: [400, 'An account number appears more than once in the file.'],
  ACCOUNT_CODE_INVALID: [400, 'Enter an account number: letters, digits, dots and dashes, 40 characters at most.'],
  ACCOUNT_CODE_EXISTS: [409, 'An account with that number already exists.'],
  PARENT_NOT_FOUND: [404, 'The heading no longer exists.'],
};

class SetupError extends Error {
  constructor(status, code, message, extra) { super(message); this.name = 'SetupError'; this.status = status; this.code = code; this.extra = extra || {}; }
}

/* Database error → SetupError, or null when it is not one of ours. The suffix after the code (a posting key) is kept. */
function mapDbError(error) {
  const text = String((error && error.message) || '');
  const match = /ACC:([A-Z_]+)(?::([a-z_]+))?/.exec(text);
  if (match && ERRORS[match[1]]) {
    const [status, message] = ERRORS[match[1]];
    const extra = {};
    if (match[2]) extra.key = match[2];
    if (error.details && typeof error.details === 'string' && error.details.length < 200) extra.detail = error.details;
    return new SetupError(status, match[1], message, extra);
  }
  if (/invalid input syntax|22P02|22007|22008|date\/time field value out of range/i.test(text)) return new SetupError(400, 'INVALID_INPUT', 'One of the values is not valid (check dates and numbers).');
  return null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID.test(value);

/* A real calendar date in YYYY-MM-DD. */
function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/* A plain decimal as text, so a confirmed total reaches the database digit for digit. */
const isDecimalText = value => typeof value === 'string' && /^\d{1,15}(\.\d{1,4})?$/.test(value);

/* Only the fields the screen may change, validated; anything else in the body is ignored. */
function cleanAccountPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
  const patch = {};
  if ('name' in body) {
    if (typeof body.name !== 'string' || !body.name.trim()) throw new SetupError(400, 'ACCOUNT_NAME_REQUIRED', ERRORS.ACCOUNT_NAME_REQUIRED[1]);
    if (body.name.trim().length > 200) throw new SetupError(400, 'ACCOUNT_NAME_TOO_LONG', ERRORS.ACCOUNT_NAME_TOO_LONG[1]);
    patch.name = body.name.trim();
  }
  if ('name_ar' in body) {
    if (body.name_ar !== null && typeof body.name_ar !== 'string') throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
    patch.name_ar = body.name_ar === null ? '' : body.name_ar.trim().slice(0, 200);
  }
  if ('account_type' in body) {
    const type = body.account_type === null ? '' : body.account_type;
    if (type !== '' && !ACCOUNT_TYPES.includes(type)) throw new SetupError(400, 'INVALID_ACCOUNT_TYPE', ERRORS.INVALID_ACCOUNT_TYPE[1]);
    patch.account_type = type;
  }
  for (const flag of ['is_postable', 'is_active', 'apply_type_to_untyped_descendants']) {
    if (flag in body) {
      if (typeof body[flag] !== 'boolean') throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
      patch[flag] = body[flag];
    }
  }
  if (!Object.keys(patch).some(k => k !== 'apply_type_to_untyped_descendants')) throw new SetupError(400, 'INVALID_PATCH', 'Nothing to change.');
  return patch;
}

function cleanTaxCode(body, { editing } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
  const out = {};
  if (editing) {
    if (!isUuid(body.id)) throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
    out.id = body.id;
  }
  for (const field of ['code', 'name', 'name_ar', 'tax_type']) {
    if (field in body) {
      if (body[field] !== null && typeof body[field] !== 'string') throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
      out[field] = (body[field] || '').trim();
    }
  }
  if ('rate_pct' in body) {
    const rate = typeof body.rate_pct === 'number' ? String(body.rate_pct) : String(body.rate_pct || '').trim();
    if (!/^\d{1,3}(\.\d{1,4})?$/.test(rate) || Number(rate) >= 100) throw new SetupError(400, 'INVALID_TAX_RATE', ERRORS.INVALID_TAX_RATE[1]);
    out.rate_pct = rate;
  }
  if ('tax_type' in out && out.tax_type && !TAX_TYPES.includes(out.tax_type)) throw new SetupError(400, 'INVALID_TAX_TYPE', ERRORS.INVALID_TAX_TYPE[1]);
  if ('is_active' in body) {
    if (typeof body.is_active !== 'boolean') throw new SetupError(400, 'INVALID_PATCH', ERRORS.INVALID_PATCH[1]);
    out.is_active = body.is_active;
  }
  if (!editing) {
    if (!out.code) throw new SetupError(400, 'TAX_CODE_REQUIRED', ERRORS.TAX_CODE_REQUIRED[1]);
    if (!out.name) throw new SetupError(400, 'TAX_NAME_REQUIRED', ERRORS.TAX_NAME_REQUIRED[1]);
    if (!('rate_pct' in out)) throw new SetupError(400, 'INVALID_TAX_RATE', ERRORS.INVALID_TAX_RATE[1]);
  } else if (Object.keys(out).length < 2) {
    throw new SetupError(400, 'INVALID_PATCH', 'Nothing to change.');
  }
  return out;
}

/* The overview: one line per thing that has to be in place, with its real state, and what stops native posting today.
   `status` is acc_setup_status(); `requiredKeys` are the posting keys native posting needs (lib/nativeDocuments.js).
   state: done | todo | warn. Texts are chosen by the page from `key`; numbers come from the database.
   `decisions` (optional) is lib/accountingSetupAdvice.js buildDecisions(): when given, a cutover date that is set but
   cannot be used is no longer shown as in place, and the open decisions get their own line and their own gaps. */
function buildOverview(status, requiredKeys, decisions) {
  const s = status || {};
  const chart = s.chart || {}, source = s.source || {}, periods = s.periods || {}, native = s.native || {}, switches = s.switches || {};
  const mapped = Array.isArray(s.posting_accounts) ? s.posting_accounts : [];
  const mappedKeys = new Set(mapped.map(row => row.key));
  const missing = POSTING_KEY_NAMES.filter(key => !mappedKeys.has(key));
  const missingRequired = (requiredKeys || POSTING_KEY_NAMES).filter(key => !mappedKeys.has(key));
  const unfit = mapped.filter(row => !row.type_ok || !row.is_active || !row.is_postable).map(row => row.key);
  const taxActive = (s.tax_codes && s.tax_codes.active) || 0;
  const opening = s.opening_balance || null;

  const checklist = [
    { key: 'chart', state: !chart.imported ? 'todo' : (source.not_in_chart > 0 || chart.without_type > 0) ? 'warn' : 'done',
      accounts: chart.accounts || 0, imported: chart.imported || 0, without_type: chart.without_type || 0, source_accounts: source.accounts || 0, not_in_chart: source.not_in_chart || 0 },
    { key: 'posting_accounts', state: missing.length === 0 && unfit.length === 0 ? 'done' : missingRequired.length || unfit.length ? 'todo' : 'warn',
      mapped: mapped.length, total: POSTING_KEY_NAMES.length, missing, unfit },
    { key: 'tax_codes', state: taxActive > 0 ? 'done' : 'todo', active: taxActive, total: (s.tax_codes && s.tax_codes.total) || 0 },
    { key: 'periods', state: !periods.total ? 'todo' : (s.cutover_date && !periods.cutover_period) || periods.today_closed ? 'warn' : 'done',
      total: periods.total || 0, closed: periods.closed || 0, first_day: periods.first_day || null, last_day: periods.last_day || null,
      cutover_period: periods.cutover_period || null, today_closed: periods.today_closed || null },
    { key: 'cutover', state: s.cutover_date ? 'done' : 'todo', cutover_date: s.cutover_date || null },
    { key: 'opening_balance', state: opening ? 'done' : 'todo', posted: !!opening, journal_number: opening && opening.journal_number,
      total: opening && opening.total, line_count: opening && opening.line_count, posted_at: opening && opening.posted_at, cutover_date: opening && opening.cutover_date,
      reversals: s.opening_reversals || 0 },
    { key: 'native_posting', state: switches.native_bill_posting_enabled || switches.native_invoice_issuing_enabled ? 'done' : 'todo',
      native_invoice_issuing_enabled: !!switches.native_invoice_issuing_enabled, native_bill_posting_enabled: !!switches.native_bill_posting_enabled },
  ];

  /* What stops a native document from being posted right now (the database enforces each of these). */
  const postingBlockers = [];
  if (missingRequired.length) postingBlockers.push({ code: 'POSTING_ACCOUNTS_MISSING', keys: missingRequired });
  if (unfit.length) postingBlockers.push({ code: 'POSTING_ACCOUNTS_UNFIT', keys: unfit });
  if (!switches.native_bill_posting_enabled) postingBlockers.push({ code: 'BILL_POSTING_OFF' });
  if (!switches.native_invoice_issuing_enabled) postingBlockers.push({ code: 'INVOICE_ISSUING_OFF' });
  if (periods.today_closed) postingBlockers.push({ code: 'TODAY_PERIOD_CLOSED', period: periods.today_closed });

  /* What is still open before the books can be said to live here. Not a gate for a single posting. */
  const cutoverGaps = [];
  if (!chart.imported) cutoverGaps.push({ code: 'CHART_NOT_IMPORTED' });
  else if (source.not_in_chart > 0) cutoverGaps.push({ code: 'SOURCE_ACCOUNTS_NOT_IN_CHART', count: source.not_in_chart });
  if (chart.without_type > 0) cutoverGaps.push({ code: 'ACCOUNTS_WITHOUT_TYPE', count: chart.without_type });
  if (!s.cutover_date) cutoverGaps.push({ code: 'CUTOVER_NOT_SET' });
  if (s.cutover_date && !opening) cutoverGaps.push({ code: 'OPENING_NOT_POSTED' });
  if (native.before_cutover > 0) cutoverGaps.push({ code: 'NATIVE_ENTRIES_BEFORE_CUTOVER', count: native.before_cutover });
  if (native.unsanctioned > 0) cutoverGaps.push({ code: 'UNSANCTIONED_ENTRIES', count: native.unsanctioned });
  if (!periods.total) cutoverGaps.push({ code: 'NO_PERIODS' });
  if (source.unposted > 0) cutoverGaps.push({ code: 'SOURCE_UNPOSTED_ENTRIES', count: source.unposted });

  if (decisions) {
    const open = Array.isArray(decisions.open) ? decisions.open : [];
    const find = key => open.find(d => d.key === key);
    const cutoverOpen = find('cutover'), roundingOpen = find('rounding'), typesOpen = find('account_types');
    /* A cutover date that is set but that the old ERP cannot supply balances for is not "in place". */
    if (cutoverOpen && cutoverOpen.state !== 'not_set') {
      const item = checklist.find(c => c.key === 'cutover');
      item.state = 'warn'; item.problem = cutoverOpen.state;
      cutoverGaps.push({ code: cutoverOpen.state === 'source_year_not_opened' ? 'CUTOVER_SOURCE_YEAR_NOT_OPENED' : 'CUTOVER_AFTER_LAST_SOURCE_ENTRY',
        cutover_date: cutoverOpen.configured_date, last_entry_date: cutoverOpen.last_entry_date });
    }
    if (roundingOpen) cutoverGaps.push({ code: 'ROUNDING_ACCOUNT_NOT_CHOSEN', residual: roundingOpen.residual_rounded, difference: roundingOpen.difference_as_stored, date: roundingOpen.evaluated_date });
    if (typesOpen) {
      const item = checklist.find(c => c.key === 'chart');
      item.suggested_certain = typesOpen.certain; item.suggested_review = typesOpen.review; item.no_evidence = typesOpen.no_evidence;
    }
    checklist.splice(1, 0, { key: 'decisions', state: open.length ? 'todo' : 'done', open: open.map(d => d.key), count: open.length });
  }

  return {
    checklist, posting_blockers: postingBlockers, cutover_gaps: cutoverGaps, open_decisions: decisions ? decisions.open_keys : null,
    chart, posting_accounts: { mapped: mapped.length, total: POSTING_KEY_NAMES.length, rows: mapped, missing },
    tax_codes: s.tax_codes || { total: 0, active: 0 }, periods, cutover_date: s.cutover_date || null, fiscal_year_start: s.fiscal_year_start || null,
    opening_balance: opening, opening_reversals: s.opening_reversals || 0, switches: { native_invoice_issuing_enabled: !!switches.native_invoice_issuing_enabled, native_bill_posting_enabled: !!switches.native_bill_posting_enabled },
    native, source,
  };
}

/* Trial balance → sheet for lib/sheets.js. Headers and the name column follow the language; amounts stay numbers. */
const TB_HEADERS = {
  en: { code: 'Account', name: 'Name', type: 'Type', opening_debit: 'Opening debit', opening_credit: 'Opening credit', debit: 'Debit', credit: 'Credit', closing_debit: 'Closing debit', closing_credit: 'Closing credit', total: 'Total' },
  ar: { code: 'رقم الحساب', name: 'اسم الحساب', type: 'النوع', opening_debit: 'رصيد افتتاحي مدين', opening_credit: 'رصيد افتتاحي دائن', debit: 'مدين', credit: 'دائن', closing_debit: 'رصيد ختامي مدين', closing_credit: 'رصيد ختامي دائن', total: 'الإجمالي' },
};
const TYPE_AR = { Asset: 'أصول', Liability: 'التزامات', Equity: 'حقوق ملكية', Revenue: 'إيرادات', Expense: 'مصروفات' };
const MONEY_COLUMNS = ['opening_debit', 'opening_credit', 'debit', 'credit', 'closing_debit', 'closing_credit'];

function trialBalanceSheet(tb, lang) {
  const ar = lang === 'ar';
  const h = TB_HEADERS[ar ? 'ar' : 'en'];
  const columns = [{ key: 'code', header: h.code, width: 16 }, { key: 'name', header: h.name, width: 44 }, { key: 'type', header: h.type, width: 14 },
    ...MONEY_COLUMNS.map(key => ({ key, header: h[key], width: 20 }))];
  const rows = (tb.rows || [])
    .filter(row => MONEY_COLUMNS.some(key => Number(row[key]) !== 0))
    .map(row => ({
      code: String(row.account_code),
      name: `${'  '.repeat(Math.min(Number(row.level) || 0, 8))}${(ar && row.name_ar) || row.name || ''}`,
      type: row.account_type ? (ar ? TYPE_AR[row.account_type] : row.account_type) : '',
      ...Object.fromEntries(MONEY_COLUMNS.map(key => [key, Number(row[key])])),
    }));
  const totals = tb.totals || {};
  rows.push({ code: '', name: h.total, type: '', ...Object.fromEntries(MONEY_COLUMNS.map(key => [key, Number(totals[key] || 0)])) });
  return { columns, rows, rtl: ar, sheetName: ar ? 'ميزان المراجعة' : 'Trial balance' };
}

module.exports = {
  ACCOUNT_TYPES, TAX_TYPES, POSTING_KEYS, POSTING_KEY_NAMES, NATIVE_REQUIRED_KEYS, postingTypeOk, ERRORS, SetupError, mapDbError,
  isUuid, isIsoDate, isDecimalText, cleanAccountPatch, cleanTaxCode, buildOverview, trialBalanceSheet, MONEY_COLUMNS,
};
