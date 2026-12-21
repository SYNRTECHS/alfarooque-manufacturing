'use strict';

/* Budgets: the database calls. Server-only (takes the service-role client from lib/db.js). Tables of
   supabase/acc-schema-v38-budgets.sql. A database message never leaves this file: a refusal becomes a BudgetError
   with a fixed text. Actual figures come from the same read-only trial-balance function the reports use. */

const b = require('./budgets');

const { BudgetError } = b;

function fromDb(error) {
  const text = String((error && error.message) || '');
  if (/ACC:BUDGET_LOCKED/.test(text)) return new BudgetError(409, 'BUDGET_LOCKED', 'Only a draft budget can change. Reopen it first.');
  if (error && error.code === '23505') return new BudgetError(409, 'DUPLICATE_NAME', 'A budget with this name already exists for that fiscal year.');
  if (error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(text))) {
    return new BudgetError(503, 'BUDGETS_NOT_INSTALLED', 'Budgets are not installed in the database yet (migration v38).');
  }
  if (error && error.code === 'NO_CONFIG') return new BudgetError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/budgets] database error:', text);
  return new BudgetError(500, 'BUDGET_FAILED', 'The budget could not be saved or loaded.');
}
const ok = ({ data, error }) => { if (error) throw fromDb(error); return data; };

const audit = (sb, budgetId, action, actor, detail) =>
  sb.from('acc_budget_audit').insert({ budget_id: budgetId, action, actor: actor || null, detail: detail || {} }).then(r => { if (r.error) throw fromDb(r.error); });

async function list(sb) {
  const budgets = ok(await sb.from('acc_budgets').select('*').order('fiscal_year', { ascending: false }).order('name'));
  const counts = await Promise.all(budgets.map(async x => {
    const { count, error } = await sb.from('acc_budget_lines').select('id', { count: 'exact', head: true }).eq('budget_id', x.id);
    if (error) throw fromDb(error);
    return count || 0;
  }));
  return { budgets: budgets.map((x, i) => ({ ...x, line_count: counts[i] })) };
}

async function one(sb, id) {
  const row = ok(await sb.from('acc_budgets').select('*').eq('id', id).maybeSingle());
  if (!row) throw new BudgetError(404, 'BUDGET_NOT_FOUND', 'This budget was not found.');
  return row;
}

async function get(sb, id) {
  const budget = await one(sb, id);
  const lines = [];
  for (let from = 0; ; from += 1000) {
    const page = ok(await sb.from('acc_budget_lines').select('account_code,period,amount').eq('budget_id', id).order('account_code').order('period').range(from, from + 999));
    lines.push(...page);
    if (page.length < 1000) break;
  }
  return { budget, lines: lines.map(l => ({ ...l, amount: Number(l.amount) })) };
}

async function create(sb, body, actor) {
  const v = b.cleanBudget(body);
  const row = ok(await sb.from('acc_budgets').insert({ ...v, created_by: actor || null }).select('*').single());
  await audit(sb, row.id, 'create', actor, { name: v.name, fiscal_year: v.fiscal_year });
  return row;
}

async function update(sb, id, body, actor) {
  const current = await one(sb, id);
  if (current.status !== 'draft') throw new BudgetError(409, 'BUDGET_LOCKED', 'Only a draft budget can change. Reopen it first.');
  const v = b.cleanBudget({ ...current, ...(body || {}) });
  const row = ok(await sb.from('acc_budgets').update({ ...v, updated_at: new Date().toISOString() }).eq('id', id).select('*').single());
  await audit(sb, id, 'update', actor, { name: v.name, fiscal_year: v.fiscal_year });
  return row;
}

/* Replaces the lines of a draft with exactly these. Upsert first, then remove what is no longer there, so a failure
   half way leaves a superset of the plan, never a lost one. */
async function saveLines(sb, id, rawLines, actor) {
  const current = await one(sb, id);
  if (current.status !== 'draft') throw new BudgetError(409, 'BUDGET_LOCKED', 'Only a draft budget can change. Reopen it first.');
  const lines = b.cleanLines(rawLines);
  for (let i = 0; i < lines.length; i += 500) {
    ok(await sb.from('acc_budget_lines').upsert(lines.slice(i, i + 500).map(l => ({ budget_id: id, ...l })), { onConflict: 'budget_id,account_code,period' }));
  }
  const keep = new Set(lines.map(l => `${l.account_code}|${l.period}`));
  const existing = await get(sb, id);
  const stale = existing.lines.filter(l => !keep.has(`${l.account_code}|${l.period}`));
  for (const l of stale) ok(await sb.from('acc_budget_lines').delete().eq('budget_id', id).eq('account_code', l.account_code).eq('period', l.period));
  await sb.from('acc_budgets').update({ updated_at: new Date().toISOString() }).eq('id', id);
  await audit(sb, id, 'save_lines', actor, { lines: lines.length, removed: stale.length });
  return { lines: lines.length, removed: stale.length };
}

/* draft -> approved (needs lines), approved -> closed, approved -> draft (reopen, needs a reason). */
async function setStatus(sb, id, to, actor, reason) {
  const current = await one(sb, id);
  const from = current.status;
  const allowed = { draft: ['approved'], approved: ['closed', 'draft'], closed: [] };
  if (!b.STATUSES.includes(to) || !(allowed[from] || []).includes(to)) throw new BudgetError(409, 'INVALID_TRANSITION', `A ${from} budget cannot become ${to}.`);
  const why = String(reason || '').trim();
  if (to === 'draft' && !why) throw new BudgetError(400, 'REASON_REQUIRED', 'Give a reason to reopen an approved budget.');
  if (to === 'approved') {
    const { count, error } = await sb.from('acc_budget_lines').select('id', { count: 'exact', head: true }).eq('budget_id', id);
    if (error) throw fromDb(error);
    if (!count) throw new BudgetError(409, 'NO_LINES', 'A budget with no lines cannot be approved.');
  }
  const patch = { status: to, updated_at: new Date().toISOString() };
  if (to === 'approved') { patch.approved_by = actor || null; patch.approved_at = new Date().toISOString(); }
  if (to === 'draft') { patch.approved_by = null; patch.approved_at = null; }
  const row = ok(await sb.from('acc_budgets').update(patch).eq('id', id).eq('status', from).select('*').maybeSingle());
  if (!row) throw new BudgetError(409, 'CONFLICT', 'The budget changed meanwhile. Reload and try again.');
  await audit(sb, id, `status_${from}_to_${to}`, actor, why ? { reason: why } : {});
  return row;
}

async function remove(sb, id, actor) {
  const current = await one(sb, id);
  if (current.status !== 'draft') throw new BudgetError(409, 'BUDGET_LOCKED', 'Only a draft budget can be deleted.');
  ok(await sb.from('acc_budgets').delete().eq('id', id));
  await audit(sb, id, 'delete', actor, { name: current.name, fiscal_year: current.fiscal_year });
}

/* Budget against actual, month by month, for the budget's fiscal year. */
async function vsActual(sb, id, { basis } = {}) {
  const { budget, lines } = await get(sb, id);
  const useBasis = basis === 'native' ? 'native' : 'combined';
  const yearStartRes = await sb.rpc('acc_fiscal_year_start', { p_date: `${budget.fiscal_year}-12-31` });
  if (yearStartRes.error) throw fromDb(yearStartRes.error);
  const ranges = b.monthRanges(yearStartRes.data);
  const tbs = await Promise.all(ranges.map(async r => {
    const res = await sb.rpc('acc_report_trial_balance', { p_from: r.from, p_to: r.to, p_basis: useBasis });
    if (res.error) throw fromDb(res.error);
    return (res.data && res.data.rows) || [];
  }));
  const chart = new Map();
  for (const row of tbs[0] || []) chart.set(String(row.account_code), { name: row.name, name_ar: row.name_ar, account_type: row.account_type || null });
  const months = tbs.map(rows => new Map(rows.map(r => [String(r.account_code), { debit: r.own_debit, credit: r.own_credit }])));
  return { budget, basis: useBasis, ranges, ...b.buildVsActual({ lines, months, chart }) };
}

module.exports = { list, get, create, update, saveLines, setStatus, remove, vsActual, fromDb };
