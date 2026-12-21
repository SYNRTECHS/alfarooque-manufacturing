'use strict';

/* Budgets: the pure part. Validates what a user sends and works out budget against actual. No database, no I/O.
   A budget amount is entered in the natural direction of its account: revenue, liability and equity accounts as a
   credit amount, asset and expense accounts as a debit amount, both positive. Actual is read from the ledger in the
   same direction, so budget and actual of one account always compare like with like. Nothing here invents a figure:
   an account with no budget line has no budget, and a month with no ledger movement has an actual of zero. */

const STATUSES = ['draft', 'approved', 'closed'];
const MAX_LINES = 5000;
const CREDIT_TYPES = new Set(['Revenue', 'Liability', 'Equity']);

class BudgetError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new BudgetError(status, code, message);

const text = v => (v == null ? '' : String(v).trim());
const round4 = n => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function cleanBudget(body) {
  const b = body || {};
  const name = text(b.name);
  if (!name) throw bad('NAME_REQUIRED', 'Give the budget a name.');
  if (name.length > 120) throw bad('NAME_TOO_LONG', 'The budget name is too long (120 characters at most).');
  const year = Number(b.fiscal_year);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) throw bad('INVALID_YEAR', 'Choose a fiscal year between 2000 and 2100.');
  const notes = text(b.notes);
  if (notes.length > 2000) throw bad('NOTES_TOO_LONG', 'The notes are too long (2000 characters at most).');
  return { name, fiscal_year: year, notes: notes || null };
}

/* Accepts [{account_code, amounts:[12 numbers]}] (a grid row) or [{account_code, period, amount}] (one cell).
   Returns one flat row per non-zero cell: {account_code, period, amount}. A blank cell is no budget, not zero. */
function cleanLines(lines) {
  if (!Array.isArray(lines)) throw bad('INVALID_LINES', 'The budget lines must be a list.');
  const out = new Map();
  const put = (code, period, value) => {
    if (value === '' || value === null || value === undefined) return;
    const n = Number(value);
    if (!Number.isFinite(n)) throw bad('INVALID_AMOUNT', `The amount for account ${code}, month ${period} is not a number.`);
    if (n < 0) throw bad('NEGATIVE_AMOUNT', `The amount for account ${code}, month ${period} is negative. Enter amounts as positive figures in the account's natural direction.`);
    if (n >= 1e12) throw bad('INVALID_AMOUNT', `The amount for account ${code}, month ${period} is too large.`);
    out.set(`${code}|${period}`, { account_code: code, period, amount: round4(n) });
  };
  for (const raw of lines) {
    const code = text(raw && raw.account_code);
    if (!code) throw bad('ACCOUNT_REQUIRED', 'Every budget line needs an account number.');
    if (code.length > 40) throw bad('INVALID_ACCOUNT', `Account number ${code.slice(0, 12)}… is too long.`);
    if (Array.isArray(raw.amounts)) {
      if (raw.amounts.length !== 12) throw bad('INVALID_LINES', `Account ${code} must have twelve monthly amounts.`);
      raw.amounts.forEach((v, i) => put(code, i + 1, v));
    } else {
      const period = Number(raw.period);
      if (!Number.isInteger(period) || period < 1 || period > 12) throw bad('INVALID_PERIOD', `Account ${code}: the month must be 1 to 12.`);
      put(code, period, raw.amount);
    }
    if (out.size > MAX_LINES * 12) throw bad('TOO_MANY_LINES', 'Too many budget lines.');
  }
  return [...out.values()];
}

/* The twelve month ranges of the fiscal year that starts on yearStart (YYYY-MM-DD). */
function monthRanges(yearStart) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(yearStart || '')) throw bad('INVALID_DATE', 'The fiscal year start is not a valid date.', 409);
  const [y, m, d] = yearStart.split('-').map(Number);
  const iso = date => date.toISOString().slice(0, 10);
  const ranges = [];
  for (let i = 0; i < 12; i++) {
    const from = new Date(Date.UTC(y, m - 1 + i, d));
    const next = new Date(Date.UTC(y, m - 1 + i + 1, d));
    const to = new Date(next.getTime() - 86400000);
    ranges.push({ period: i + 1, from: iso(from), to: iso(to) });
  }
  return ranges;
}

const isCredit = type => CREDIT_TYPES.has(type);

/* The actual of one account in one month, in the account's natural direction. */
function actualOf(type, debit, credit) {
  const d = Number(debit) || 0, c = Number(credit) || 0;
  return isCredit(type) ? c - d : d - c;
}

/* lines: flat budget rows. months: array of 12 Maps code -> {debit, credit}. chart: Map code -> {name, name_ar, account_type}.
   Returns one row per budgeted account, with the twelve budget and actual figures, totals and the variance. */
function buildVsActual({ lines, months, chart }) {
  const byCode = new Map();
  for (const l of lines) {
    if (!byCode.has(l.account_code)) byCode.set(l.account_code, Array(12).fill(null));
    byCode.get(l.account_code)[l.period - 1] = Number(l.amount);
  }
  const rows = [];
  for (const [code, budgetCells] of byCode) {
    const info = chart.get(code) || {};
    const type = info.account_type || null;
    const actual = months.map(map => {
      const m = map.get(code);
      return m ? round4(actualOf(type, m.debit, m.credit)) : 0;
    });
    const budget = budgetCells.map(v => (v === null ? 0 : v));
    const budgetTotal = round4(budget.reduce((a, b) => a + b, 0));
    const actualTotal = round4(actual.reduce((a, b) => a + b, 0));
    const variance = round4(actualTotal - budgetTotal);
    rows.push({
      account_code: code, name: info.name || null, name_ar: info.name_ar || null, account_type: type,
      in_chart: !!chart.get(code), budget, actual, budget_total: budgetTotal, actual_total: actualTotal, variance,
      variance_pct: budgetTotal === 0 ? null : round2((variance / budgetTotal) * 100),
      /* Revenue ahead of budget is favourable; an expense above budget is not. Types the accountant has not set give no verdict. */
      favourable: type === 'Revenue' ? variance >= 0 : type === 'Expense' ? variance <= 0 : null,
    });
  }
  rows.sort((a, b) => (a.account_code < b.account_code ? -1 : a.account_code > b.account_code ? 1 : 0));
  const sum = (type, key) => round4(rows.filter(r => r.account_type === type).reduce((s, r) => s + r[key], 0));
  const totals = {
    revenue: { budget: sum('Revenue', 'budget_total'), actual: sum('Revenue', 'actual_total') },
    expense: { budget: sum('Expense', 'budget_total'), actual: sum('Expense', 'actual_total') },
  };
  totals.net = { budget: round4(totals.revenue.budget - totals.expense.budget), actual: round4(totals.revenue.actual - totals.expense.actual) };
  totals.untyped_accounts = rows.filter(r => !r.account_type).length;
  totals.not_in_chart = rows.filter(r => !r.in_chart).length;
  return { rows, totals };
}

module.exports = { STATUSES, MAX_LINES, BudgetError, cleanBudget, cleanLines, monthRanges, actualOf, buildVsActual, round4 };
