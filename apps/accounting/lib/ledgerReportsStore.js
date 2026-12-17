'use strict';

/* Financial reports over the ledger-report engine (supabase/acc-schema-v33-financial-reports.sql): the database calls.
   Server-only (takes the service-role client from lib/db.js). A database message never leaves this file: a refusal
   becomes a ReportError with a fixed text. Shaping is lib/ledgerReports.js. */

const shape = require('./ledgerReports');

class ReportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const REFUSALS = {
  INVALID_DATE_RANGE: [400, 'Choose a valid period: the first date must not be after the last.'],
  INVALID_DATE: [400, 'The date is not valid.'],
  INVALID_FILTER: [400, 'One of the filters is not valid.'],
  INVALID_FISCAL_YEAR: [400, 'Choose a valid fiscal year.'],
  INVALID_FISCAL_YEAR_START: [409, 'The fiscal year start in the accounting settings is not a valid month and day.'],
  RANGE_SPANS_FISCAL_YEARS: [400, 'The imported SmartLife ledger is read one fiscal year at a time: choose a period inside one fiscal year (each year opens with its own opening entry).'],
  EQUITY_ACCOUNT_REQUIRED: [400, 'Choose the equity account that receives the year\'s result.'],
  INVALID_EQUITY_ACCOUNT: [400, 'The receiving account must be a posting account under an equity heading.'],
  PREVIEW_CHANGED: [409, 'The figures changed since the preview. Review the new preview and approve again.'],
  CLOSING_BLOCKED: [409, 'This year cannot be closed yet: see the reasons in the preview.'],
  NOT_CLOSED: [409, 'This fiscal year has no posted closing to reopen.'],
  REASON_REQUIRED: [400, 'Give a reason for reopening the year.'],
  ACTOR_REQUIRED: [401, 'Sign in again: the approval must name the accountant.'],
  PERIOD_CLOSED: [409, 'The period of the year\'s last day is closed. Reopen the period first.'],
  UNBALANCED_JOURNAL: [409, 'The closing entry would not balance; nothing was posted.'],
  PRODUCT_REQUIRED: [400, 'Choose a product.'],
  PRODUCT_NOT_FOUND: [404, 'This product was not found.'],
};

function fromDb(error) {
  const text = String((error && error.message) || '');
  const hit = /ACC:([A-Z_]+)/.exec(text);
  if (hit && REFUSALS[hit[1]]) return new ReportError(REFUSALS[hit[1]][0], hit[1], REFUSALS[hit[1]][1]);
  if (error && (error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(text))) {
    return new ReportError(503, 'REPORTS_NOT_INSTALLED', 'These reports are not installed in the database yet (migration v33).');
  }
  if (error && error.code === 'NO_CONFIG') return new ReportError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/financial-reports] database error:', text);
  return new ReportError(500, 'REPORT_FAILED', 'The report could not be loaded.');
}

async function rpc(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw fromDb(error);
  return data;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDate = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const bad = code => new ReportError(REFUSALS[code][0], code, REFUSALS[code][1]);

function today() {
  const offset = Number(process.env.NEXT_PUBLIC_COMPANY_TIMEZONE_OFFSET);
  return new Date(Date.now() + (Number.isFinite(offset) ? offset : 3) * 3600000).toISOString().slice(0, 10);
}
const minusYear = d => { const y = Number(d.slice(0, 4)) - 1; const md = d.slice(5) === '02-29' ? '02-28' : d.slice(5); return `${y}-${md}`; };

/* Filters the engine understands; anything else is dropped. */
function ledgerFilters(q = {}) {
  const f = {};
  for (const k of ['branch', 'cost_center', 'account_type', 'search', 'party']) {
    const v = String(q[k] || '').trim();
    if (v) f[k] = v.slice(0, 100);
  }
  if (q.include_zero === true || q.include_zero === 'true' || q.include_zero === '1') f.include_zero = true;
  return f;
}

/* Period: a fiscal year (its bounds, or up to `to` inside it), or an explicit range. Default: the fiscal year of today. */
async function resolvePeriod(sb, q = {}) {
  let from = q.from || null; let to = q.to || null;
  if (q.fiscal_year || (!from && !to)) {
    const year = q.fiscal_year ? Number(q.fiscal_year) : Number(today().slice(0, 4));
    if (!Number.isInteger(year)) throw bad('INVALID_FISCAL_YEAR');
    const b = await rpc(sb, 'acc_fy_year_bounds', { p_fiscal_year: year });
    from = from || b.year_start; to = to || b.year_end;
  }
  if (!from) from = await rpc(sb, 'acc_fiscal_year_start', { p_date: to });
  if (!to) to = today();
  if (!isIsoDate(from) || !isIsoDate(to) || from > to) throw bad('INVALID_DATE_RANGE');
  return { from, to };
}

async function trialBalance(sb, q = {}) {
  const p = await resolvePeriod(sb, q);
  return rpc(sb, 'acc_fr_trial_balance', { p_from: p.from, p_to: p.to, p_filters: ledgerFilters(q) });
}

/* A comparison year the ledger holds no line for is unknown, not zero. */
const known = data => (data && data.ledger_check && Number(data.ledger_check.lines) > 0 ? data : null);

/* The same range one year earlier, or null when the ledger cannot answer it (no such year, or it crosses years). */
async function previousYear(sb, from, to, filters) {
  try { return known(await rpc(sb, 'acc_fr_trial_balance', { p_from: minusYear(from), p_to: minusYear(to), p_filters: filters })); }
  catch (error) { if (error instanceof ReportError && ['RANGE_SPANS_FISCAL_YEARS', 'INVALID_DATE_RANGE'].includes(error.code)) return null; throw error; }
}

async function incomeStatement(sb, q = {}) {
  const p = await resolvePeriod(sb, q);
  const filters = { ...ledgerFilters({ branch: q.branch, cost_center: q.cost_center }) };
  const tb = await rpc(sb, 'acc_fr_trial_balance', { p_from: p.from, p_to: p.to, p_filters: filters });
  const prev = q.compare === 'previous_year' ? await previousYear(sb, p.from, p.to, filters) : null;
  return { ...shape.incomeStatement(tb, prev), compare_unavailable: q.compare === 'previous_year' && !prev, ledger_check: tb.ledger_check };
}

async function financialPosition(sb, q = {}) {
  let asOf = q.as_of || null;
  if (!asOf && q.fiscal_year) asOf = (await rpc(sb, 'acc_fy_year_bounds', { p_fiscal_year: Number(q.fiscal_year) })).year_end;
  asOf = asOf || today();
  if (!isIsoDate(asOf)) throw bad('INVALID_DATE');
  const filters = ledgerFilters({ branch: q.branch });
  const start = await rpc(sb, 'acc_fiscal_year_start', { p_date: asOf });
  const tb = await rpc(sb, 'acc_fr_trial_balance', { p_from: start, p_to: asOf, p_filters: filters });
  let prev = null;
  if (q.compare === 'previous_year') {
    const prevAsOf = minusYear(asOf);
    const prevStart = await rpc(sb, 'acc_fiscal_year_start', { p_date: prevAsOf });
    try { prev = known(await rpc(sb, 'acc_fr_trial_balance', { p_from: prevStart, p_to: prevAsOf, p_filters: filters })); }
    catch (error) { if (!(error instanceof ReportError)) throw error; prev = null; }
  }
  return { ...shape.financialPosition(tb, prev), compare_unavailable: q.compare === 'previous_year' && !prev };
}

async function dimensions(sb) {
  const dims = await rpc(sb, 'acc_fr_dimensions', {});
  const list = async (table, cols) => {
    const { data, error } = await sb.from(table).select(cols).order('name', { ascending: true }).range(0, 999);
    if (error) return [];
    return data || [];
  };
  const [categories, brands, units, warehouses] = await Promise.all([list('inv_categories', 'id,name,name_ar,type'), list('inv_brands', 'id,name'),
    list('inv_units', 'id,name'), list('inv_warehouses', 'id,name')]);
  return { ...dims, categories, brands, units, warehouses, today: today() };
}

async function openingCheck(sb, q = {}) {
  const year = Number(q.fiscal_year || today().slice(0, 4));
  const b = await rpc(sb, 'acc_fy_year_bounds', { p_fiscal_year: year });
  return rpc(sb, 'acc_fr_opening_check', { p_year_start: b.year_start });
}

async function closingPreview(sb, q = {}) {
  const year = Number(q.fiscal_year);
  if (!Number.isInteger(year)) throw bad('INVALID_FISCAL_YEAR');
  const equity = String(q.equity_account || '').trim();
  if (!equity) throw bad('EQUITY_ACCOUNT_REQUIRED');
  return rpc(sb, 'acc_fy_close_preview', { p_fiscal_year: year, p_equity_code: equity });
}

async function closingApprove(sb, body, actor) {
  const year = Number(body && body.fiscal_year);
  if (!Number.isInteger(year)) throw bad('INVALID_FISCAL_YEAR');
  if (!actor) throw bad('ACTOR_REQUIRED');
  return rpc(sb, 'acc_fy_close_approve', { p_fiscal_year: year, p_equity_code: String(body.equity_account || '').trim(),
    p_expected_hash: String(body.preview_hash || ''), p_note: String(body.note || '').slice(0, 500), p_actor: actor });
}

async function closingReopen(sb, body, actor) {
  const year = Number(body && body.fiscal_year);
  if (!Number.isInteger(year)) throw bad('INVALID_FISCAL_YEAR');
  if (!actor) throw bad('ACTOR_REQUIRED');
  return rpc(sb, 'acc_fy_reopen', { p_fiscal_year: year, p_reason: String(body.reason || '').slice(0, 500), p_actor: actor });
}

const closings = sb => rpc(sb, 'acc_fy_closings_list', {});

function productFilters(q = {}) {
  const f = {};
  for (const k of ['branch', 'category', 'brand', 'unit', 'category_type', 'search']) {
    const v = String(q[k] || '').trim();
    if (v) f[k] = v.slice(0, 100);
  }
  if (q.non_zero === true || q.non_zero === 'true' || q.non_zero === '1') f.non_zero = true;
  return f;
}

async function productBalances(sb, q = {}) {
  const p = await resolvePeriod(sb, q);
  return rpc(sb, 'acc_fr_product_balances', { p_from: p.from, p_to: p.to, p_filters: productFilters(q) });
}

async function stockCard(sb, q = {}) {
  const p = await resolvePeriod(sb, q);
  const product = String(q.product || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(product)) throw bad('PRODUCT_REQUIRED');
  const card = await rpc(sb, 'acc_fr_stock_card', { p_product: product, p_from: p.from, p_to: p.to, p_branch: String(q.branch || '').trim() || null });
  card.lines = (card.lines || []).map(l => ({ ...l, href: shape.movementHref(l) }));
  return card;
}

module.exports = {
  ReportError, fromDb, isIsoDate, today, minusYear, ledgerFilters, productFilters, resolvePeriod,
  trialBalance, incomeStatement, financialPosition, dimensions, openingCheck, closingPreview, closingApprove, closingReopen, closings,
  productBalances, stockCard,
};
