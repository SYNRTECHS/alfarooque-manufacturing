'use strict';

/* Financial reports of the books: the database calls. Server-only (takes the service-role client from lib/db.js).
   Every figure comes from one read-only function of supabase/acc-schema-v23-native-reports.sql and is shaped by
   lib/bookReports.js. A database message never leaves this file: a refusal becomes a ReportError with a fixed text. */

const reports = require('./bookReports');

class ReportError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const REFUSALS = {
  INVALID_DATE_RANGE: [400, 'Choose a valid period: the first date must not be after the last.'],
  INVALID_DATE: [400, 'The date is not valid.'],
  INVALID_BASIS: [400, 'Unknown basis. Use "native" or "combined".'],
  RANGE_SPANS_FISCAL_YEARS: [400, 'On the combined basis the period before the cutover date must stay inside one fiscal year of the imported SmartLife ledger, and a period that crosses the cutover date must start in the cutover\'s fiscal year. Choose a shorter period, or start on or after the cutover date.'],
  ACCOUNT_REQUIRED: [400, 'Choose an account.'],
  ACCOUNT_NOT_FOUND: [404, 'This account is not in the chart of accounts or in the imported ledger.'],
  ENTRY_NOT_FOUND: [404, 'This journal entry was not found.'],
  INVALID_CASH_HEADING: [400, 'That heading is not above an account mapped to the Cash or Bank posting role.'],
  INVALID_SIDE: [400, 'Unknown aging side.'],
  INVALID_DIRECTION: [400, 'Unknown voucher direction.'],
  INVALID_FISCAL_YEAR_START: [409, 'The fiscal year start in the accounting settings is not a valid month and day.'],
};

function fromDb(error) {
  const text = String((error && error.message) || '');
  const hit = /ACC:([A-Z_]+)/.exec(text);
  if (hit && REFUSALS[hit[1]]) return new ReportError(REFUSALS[hit[1]][0], hit[1], REFUSALS[hit[1]][1]);
  if (error && (error.code === 'PGRST202' || error.code === '42883' || /could not find the function/i.test(text))) {
    return new ReportError(503, 'REPORTS_NOT_INSTALLED', 'These reports are not installed in the database yet (migration v23).');
  }
  if (error && error.code === 'NO_CONFIG') return new ReportError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/reports] database error:', text);
  return new ReportError(500, 'REPORT_FAILED', 'The report could not be loaded.');
}

async function rpc(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw fromDb(error);
  return data;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;
const isIsoDate = v => typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
const BASES = ['native', 'combined'];

/* Today in the company's time zone (Saudi Arabia, UTC+3; NEXT_PUBLIC_COMPANY_TIMEZONE_OFFSET overrides). */
function today() {
  const offset = Number(process.env.NEXT_PUBLIC_COMPANY_TIMEZONE_OFFSET);
  return new Date(Date.now() + (Number.isFinite(offset) ? offset : 3) * 3600000).toISOString().slice(0, 10);
}

async function cutoverDate(sb) {
  const { data, error } = await sb.from('acc_settings').select('cutover_date').limit(1).maybeSingle();
  if (error) throw fromDb(error);
  return (data && data.cutover_date) || null;
}

/* Validated basis and period. Defaults: to = today; from = the cutover date when the books here have started,
   otherwise 1 January of that year. */
async function resolveRange(sb, { from, to, basis } = {}) {
  const b = basis || 'native';
  if (!BASES.includes(b)) throw new ReportError(400, 'INVALID_BASIS', REFUSALS.INVALID_BASIS[1]);
  let dateTo = to || today();
  let dateFrom = from;
  if (!dateFrom) {
    const cutover = await cutoverDate(sb);
    dateFrom = cutover && cutover <= dateTo ? cutover : `${dateTo.slice(0, 4)}-01-01`;
  }
  if (!isIsoDate(dateFrom) || !isIsoDate(dateTo) || dateFrom > dateTo) throw new ReportError(400, 'INVALID_DATE_RANGE', REFUSALS.INVALID_DATE_RANGE[1]);
  return { from: dateFrom, to: dateTo, basis: b };
}
function resolveDate(value) {
  const date = value || today();
  if (!isIsoDate(date)) throw new ReportError(400, 'INVALID_DATE', REFUSALS.INVALID_DATE[1]);
  return date;
}

async function trialBalance(sb, query) {
  const q = await resolveRange(sb, query);
  return reports.buildTrialBalance(await rpc(sb, 'acc_report_trial_balance', { p_from: q.from, p_to: q.to, p_basis: q.basis }));
}

/* The statements of the period, and a second trial balance from the first day of the fiscal year of the last date:
   it separates the current year's result from what earlier years left in the revenue and expense accounts. */
async function statements(sb, query) {
  const q = await resolveRange(sb, query);
  const periodTb = reports.buildTrialBalance(await rpc(sb, 'acc_report_trial_balance', { p_from: q.from, p_to: q.to, p_basis: q.basis }));
  const yearStart = await rpc(sb, 'acc_fiscal_year_start', { p_date: q.to });
  let yearTb = null;
  if (yearStart === q.from) yearTb = periodTb;
  else {
    try { yearTb = reports.buildTrialBalance(await rpc(sb, 'acc_report_trial_balance', { p_from: yearStart, p_to: q.to, p_basis: q.basis })); }
    catch (error) { if (!(error instanceof ReportError) || error.code !== 'RANGE_SPANS_FISCAL_YEARS') throw error; }
  }
  /* smartlife_layout: the same period's income statement grouped the way SmartLife's own report and the dashboard group
     it (by the first three digits of the account number), so the two can be compared figure by figure. */
  return { ...reports.buildStatements(periodTb, yearTb), smartlife_layout: reports.smartlifeIncomeSections(periodTb) };
}

/* VAT return from the ledger, month by month: output VAT is the credit-less-debit movement of the sales VAT tree
   (20303), input VAT the debit-less-credit movement of the purchases VAT tree (10207). Imported SmartLife entries
   before the cutover and native entries from it are both in the ledger, so the months before and after agree. */
const VAT_OUTPUT = '20303', VAT_INPUT = '10207';
function monthsOf(from, to) {
  const out = []; let y = Number(from.slice(0, 4)), m = Number(from.slice(5, 7));
  for (;;) {
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    out.push({ month: start.slice(0, 7), from: start < from ? from : start, to: end > to ? to : end });
    if (end >= to) return out;
    m += 1; if (m > 12) { m = 1; y += 1; }
  }
}
async function vatReturn(sb, query) {
  const q = await resolveRange(sb, query);
  const months = monthsOf(q.from, q.to);
  if (months.length > 24) throw new ReportError(400, 'RANGE_TOO_LONG', 'The VAT return covers at most 24 months.');
  const tbs = await Promise.all(months.map(async mth => reports.buildTrialBalance(await rpc(sb, 'acc_report_trial_balance', { p_from: mth.from, p_to: mth.to, p_basis: q.basis }))));
  const pick = (tb, code) => (tb.rows || []).find(r => String(r.account_code) === code);
  return {
    date_from: q.from, date_to: q.to, basis: q.basis, scope: tbs[0].scope,
    output_code: VAT_OUTPUT, input_code: VAT_INPUT,
    months: months.map((mth, i) => {
      const o = pick(tbs[i], VAT_OUTPUT), n = pick(tbs[i], VAT_INPUT);
      return { month: mth.month, from: mth.from, to: mth.to,
        output_vat: o ? Number(o.credit) - Number(o.debit) : 0, input_vat: n ? Number(n.debit) - Number(n.credit) : 0 };
    }),
  };
}

async function accountLedger(sb, query) {
  const q = await resolveRange(sb, query);
  const account = String(query.account || '').trim();
  if (!account) throw new ReportError(400, 'ACCOUNT_REQUIRED', REFUSALS.ACCOUNT_REQUIRED[1]);
  return reports.buildAccountLedger(await rpc(sb, 'acc_report_account_ledger', { p_account_code: account, p_from: q.from, p_to: q.to, p_basis: q.basis }));
}

async function journal(sb, query, options) {
  const q = await resolveRange(sb, { ...query, basis: 'native' });
  return reports.buildJournal(await rpc(sb, 'acc_report_journal', { p_from: q.from, p_to: q.to }), options);
}

async function cashFlow(sb, query) {
  const q = await resolveRange(sb, query);
  const root = String(query.cash_root || '').trim() || null;
  return reports.buildCashFlow(await rpc(sb, 'acc_report_cash_flow', { p_from: q.from, p_to: q.to, p_basis: q.basis, p_cash_root: root }));
}

async function cashFlowLines(sb, query) {
  const q = await resolveRange(sb, query);
  const account = String(query.account || '').trim();
  if (!account) throw new ReportError(400, 'ACCOUNT_REQUIRED', REFUSALS.ACCOUNT_REQUIRED[1]);
  return rpc(sb, 'acc_report_cash_flow_lines', { p_from: q.from, p_to: q.to, p_basis: q.basis, p_cash_root: String(query.cash_root || '').trim() || null, p_account_code: account });
}

/* direction 'in' = money received, 'out' = money paid. */
async function payments(sb, query, direction, options) {
  const q = await resolveRange(sb, { ...query, basis: 'native' });
  return reports.buildPayments(await rpc(sb, 'acc_report_payments', { p_from: q.from, p_to: q.to, p_direction: direction }), options);
}

async function aging(sb, side, query) {
  const asOf = resolveDate(query.as_of);
  return reports.buildAging(await rpc(sb, 'acc_report_aging', { p_side: side, p_as_of: asOf }), { ageBy: query.age_by === 'document' ? 'document' : 'due' });
}

/* The VAT of native invoices and bills (v23), joined by the input VAT of expense vouchers (v25 acc_report_voucher_vat).
   The expenses part is read on its own: if it cannot be read the check still answers for documents and bills and says
   the expenses are not included (expenses.available false), never a silent zero. */
/* Whether the voucher tables of v25 exist at all, asked independently of the function that failed: a missing internal
   function or a stale schema cache can make acc_report_voucher_vat fail on a database that has vouchers. Only a
   missing acc_vouchers table means there are no expense vouchers to count. */
async function vouchersInstalled(sb) {
  const { error } = await sb.from('acc_vouchers').select('id').limit(1);
  if (!error) return true;
  const missing = ['42P01', 'PGRST205'].includes(String(error.code)) || /relation .*acc_vouchers.* does not exist|could not find the table/i.test(String(error.message));
  return missing ? false : null;
}

async function vatCheck(sb, query) {
  const q = await resolveRange(sb, { ...query, basis: 'native' });
  const raw = await rpc(sb, 'acc_report_vat_check', { p_from: q.from, p_to: q.to });
  let expenses = null;
  if (raw && raw.available !== false) {
    const { data, error } = await sb.rpc('acc_report_voucher_vat', { p_from: q.from, p_to: q.to });
    if (error || !data) {
      if (error) console.error('[accounting/book-reports] expense VAT:', error.message);
      /* Any failure is "not read" (the report warns), never a zero. Only when acc_vouchers is confirmed absent is the
         state "not installed": then there are no expense vouchers, and the report says so in a note. */
      expenses = (await vouchersInstalled(sb)) === false
        ? { available: false, installed: false, reason: 'VOUCHERS_NOT_INSTALLED' }
        : { available: false, reason: 'EXPENSES_NOT_READ' };
    } else expenses = data;
  }
  return reports.buildVatCheck(raw, expenses);
}

async function costCenters(sb, query) {
  const q = await resolveRange(sb, { ...query, basis: 'native' });
  return reports.buildCostCenters(await rpc(sb, 'acc_report_cost_centers', { p_from: q.from, p_to: q.to }));
}
async function costCenterLines(sb, query) {
  const q = await resolveRange(sb, { ...query, basis: 'native' });
  return rpc(sb, 'acc_report_cost_center_lines', { p_number: String(query.number || ''), p_from: q.from, p_to: q.to });
}

/* Allocation proposals (v48): what the party reconciliation shows, matched to the documents it would settle. Read-only. */
async function allocationProposals(sb, side, query) {
  const reconciliation = await partyReconciliation(sb, side, query);
  const inputs = await rpc(sb, 'acc_report_allocation_inputs', { p_side: side, p_as_of: reconciliation.as_of });
  return require('./allocationProposals').buildProposals({ side, reconciliation, inputs });
}

/* Party reconciliation (v44): per supplier / customer account, the ledger balance against the open documents of the
   register. Read-only; it explains nothing and adjusts nothing. */
async function partyReconciliation(sb, side, query) {
  const asOf = resolveDate(query.as_of);
  const data = await rpc(sb, 'acc_report_party_reconciliation', { p_side: side, p_as_of: asOf });
  return { ...data, as_of: asOf };
}

async function inventory(sb, query) {
  const asOf = resolveDate(query.as_of);
  return reports.buildInventory(await rpc(sb, 'acc_report_inventory', { p_as_of: asOf }), { today: today() });
}

/* One entry with its lines and where the document behind it opens. */
async function entry(sb, query) {
  const src = query.src === 'imported' ? 'imported' : 'native';
  const key = String(query.key || '').trim();
  if (!key) throw new ReportError(404, 'ENTRY_NOT_FOUND', REFUSALS.ENTRY_NOT_FOUND[1]);
  const data = await rpc(sb, 'acc_report_entry', { p_src: src, p_entry_key: key });
  const doc = data.document;
  const imported = d => `/smartlife/${d.record_type === 'sales_invoice' ? 'sales-invoices' : 'purchases'}/${encodeURIComponent(d.external_id)}/print`;
  const hrefOf = d => (!d ? null : d.kind === 'invoice' ? `/invoices/${d.id}` : d.kind === 'bill' ? `/bills/${d.id}` : d.kind === 'imported' ? imported(d)
    : d.kind === 'imported_voucher' ? `/smartlife/receipt/${encodeURIComponent(d.entry_id)}/print` : null);
  if (doc) {
    doc.href = hrefOf(doc);
    if (Array.isArray(doc.documents)) doc.documents = doc.documents.map(d => ({ ...d, href: hrefOf(d) }));
  }
  return data;
}

/* The chart of accounts for the account picker: number, names and type. */
async function accounts(sb) {
  const pageSize = 1000; const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await sb.from('acc_chart_of_accounts').select('account_code,name,name_ar,account_type,is_postable,is_active')
      .order('account_code', { ascending: true }).range(offset, offset + pageSize - 1);
    if (error) throw fromDb(error);
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return { accounts: rows.filter(a => a.is_active !== false), cutover_date: await cutoverDate(sb), today: today() };
}

module.exports = {
  partyReconciliation, allocationProposals,
  ReportError, fromDb, isIsoDate, today, cutoverDate, resolveRange,
  trialBalance, statements, vatReturn, accountLedger, journal, cashFlow, cashFlowLines, payments, aging, vatCheck, costCenters, costCenterLines, inventory, entry, accounts,
};
