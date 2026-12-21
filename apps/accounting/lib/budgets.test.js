'use strict';

/* Budgets: the pure rules (validation, month ranges, budget against actual, the table), and the store against a real
   disposable Postgres (PGlite) with migration v38 applied, so the database guards (a locked budget cannot change, the
   audit table is append-only, one amount per account per month) are proved by the database itself. Every figure is
   made up and worked out beside it. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const b = require('./budgets');
const { budgetTable } = require('./budgetTables');
const store = require('./budgetsStore');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const V38 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v38-budgets.sql'), 'utf8');

test('cleanBudget checks name, year and notes', () => {
  assert.deepEqual(b.cleanBudget({ name: ' Plan 2027 ', fiscal_year: '2027', notes: '' }), { name: 'Plan 2027', fiscal_year: 2027, notes: null });
  assert.throws(() => b.cleanBudget({ name: ' ', fiscal_year: 2027 }), e => e.code === 'NAME_REQUIRED');
  assert.throws(() => b.cleanBudget({ name: 'x', fiscal_year: 1999 }), e => e.code === 'INVALID_YEAR');
  assert.throws(() => b.cleanBudget({ name: 'x', fiscal_year: 2027.5 }), e => e.code === 'INVALID_YEAR');
  assert.throws(() => b.cleanBudget({ name: 'x'.repeat(121), fiscal_year: 2027 }), e => e.code === 'NAME_TOO_LONG');
});

test('cleanLines: grid rows and single cells, blanks are no budget, negatives refused', () => {
  const flat = b.cleanLines([{ account_code: '40101', amounts: [100, '', 50.12345, 0, null, 1, 1, 1, 1, 1, 1, 1] }, { account_code: '50101', period: 3, amount: '20' }]);
  assert.equal(flat.length, 11);
  assert.deepEqual(flat.find(l => l.account_code === '40101' && l.period === 3), { account_code: '40101', period: 3, amount: 50.1235 });
  assert.ok(flat.some(l => l.account_code === '40101' && l.period === 4 && l.amount === 0), 'a typed zero is kept');
  assert.ok(!flat.some(l => l.account_code === '40101' && l.period === 2), 'a blank cell is not a line');
  assert.throws(() => b.cleanLines([{ account_code: '1', amounts: [1, 2] }]), e => e.code === 'INVALID_LINES');
  assert.throws(() => b.cleanLines([{ account_code: '1', period: 13, amount: 1 }]), e => e.code === 'INVALID_PERIOD');
  assert.throws(() => b.cleanLines([{ account_code: '1', period: 1, amount: -1 }]), e => e.code === 'NEGATIVE_AMOUNT');
  assert.throws(() => b.cleanLines([{ account_code: '1', period: 1, amount: 'abc' }]), e => e.code === 'INVALID_AMOUNT');
  assert.throws(() => b.cleanLines([{ account_code: '', period: 1, amount: 1 }]), e => e.code === 'ACCOUNT_REQUIRED');
  assert.throws(() => b.cleanLines('no'), e => e.code === 'INVALID_LINES');
  /* the last value of a repeated cell wins, so one cell is never two lines */
  assert.deepEqual(b.cleanLines([{ account_code: '1', period: 1, amount: 5 }, { account_code: '1', period: 1, amount: 7 }]), [{ account_code: '1', period: 1, amount: 7 }]);
});

test('monthRanges: twelve consecutive months from the fiscal year start, leap year included', () => {
  const r = b.monthRanges('2028-01-01');
  assert.equal(r.length, 12);
  assert.deepEqual(r[0], { period: 1, from: '2028-01-01', to: '2028-01-31' });
  assert.deepEqual(r[1], { period: 2, from: '2028-02-01', to: '2028-02-29' });
  assert.deepEqual(r[11], { period: 12, from: '2028-12-01', to: '2028-12-31' });
  const shifted = b.monthRanges('2026-07-01');
  assert.deepEqual(shifted[0], { period: 1, from: '2026-07-01', to: '2026-07-31' });
  assert.deepEqual(shifted[11], { period: 12, from: '2027-06-01', to: '2027-06-30' });
  assert.throws(() => b.monthRanges('nope'), e => e.code === 'INVALID_DATE');
});

test('actualOf reads each account in its own direction', () => {
  assert.equal(b.actualOf('Revenue', 10, 110), 100);
  assert.equal(b.actualOf('Expense', 70, 20), 50);
  assert.equal(b.actualOf('Liability', 0, 5), 5);
  assert.equal(b.actualOf('Asset', 5, 0), 5);
});

const chart = new Map([
  ['40101', { name: 'Sales', name_ar: 'مبيعات', account_type: 'Revenue' }],
  ['50101', { name: 'Wages', name_ar: 'أجور', account_type: 'Expense' }],
  ['60001', { name: 'Unsorted', name_ar: null, account_type: null }],
]);
const month = obj => new Map(Object.entries(obj));

test('buildVsActual: figures, variance, verdicts and totals', () => {
  /* Sales budget 100 in Jan and 100 in Feb; actual Jan 120 (credit 120), Feb 60 (credit 70, debit 10 = 60).
     Wages budget 40 in Jan; actual Jan 55 (debit 55), Feb 5 (no budget that month, still counted as actual). */
  const months = Array.from({ length: 12 }, () => new Map());
  months[0] = month({ 40101: { debit: 0, credit: 120 }, 50101: { debit: 55, credit: 0 } });
  months[1] = month({ 40101: { debit: 10, credit: 70 }, 50101: { debit: 5, credit: 0 } });
  const lines = [{ account_code: '40101', period: 1, amount: 100 }, { account_code: '40101', period: 2, amount: 100 }, { account_code: '50101', period: 1, amount: 40 },
    { account_code: '60001', period: 1, amount: 10 }, { account_code: '99999', period: 1, amount: 1 }];
  const { rows, totals } = b.buildVsActual({ lines, months, chart });
  const sales = rows.find(r => r.account_code === '40101');
  assert.equal(sales.budget_total, 200); assert.equal(sales.actual_total, 180); assert.equal(sales.variance, -20);
  assert.equal(sales.variance_pct, -10); assert.equal(sales.favourable, false);
  const wages = rows.find(r => r.account_code === '50101');
  assert.equal(wages.budget_total, 40); assert.equal(wages.actual_total, 60); assert.equal(wages.variance, 20);
  assert.equal(wages.variance_pct, 50); assert.equal(wages.favourable, false);
  const untyped = rows.find(r => r.account_code === '60001');
  assert.equal(untyped.favourable, null); assert.equal(untyped.actual_total, 0);
  assert.equal(rows.find(r => r.account_code === '99999').in_chart, false);
  assert.deepEqual(totals.revenue, { budget: 200, actual: 180 });
  assert.deepEqual(totals.expense, { budget: 40, actual: 60 });
  assert.deepEqual(totals.net, { budget: 160, actual: 120 });
  assert.equal(totals.untyped_accounts, 2); assert.equal(totals.not_in_chart, 1);
});

test('buildVsActual: a zero budget gives no percentage, never a made-up one', () => {
  const months = Array.from({ length: 12 }, () => new Map());
  months[0] = month({ 50101: { debit: 9, credit: 0 } });
  const { rows } = b.buildVsActual({ lines: [{ account_code: '50101', period: 2, amount: 0 }], months, chart });
  assert.equal(rows[0].budget_total, 0); assert.equal(rows[0].variance_pct, null); assert.equal(rows[0].favourable, false);
});

test('budgetTable: same figures in the summary and the month sections, both languages', () => {
  const months = Array.from({ length: 12 }, () => new Map());
  months[0] = month({ 40101: { debit: 0, credit: 120 } });
  const calc = b.buildVsActual({ lines: [{ account_code: '40101', period: 1, amount: 100 }], months, chart });
  const data = { budget: { name: 'Plan', fiscal_year: 2026 }, basis: 'combined', ranges: b.monthRanges('2026-01-01'), ...calc };
  const en = budgetTable(data, 'en'), ar = budgetTable(data, 'ar');
  assert.match(en.title, /budget against actual 2026/);
  assert.match(ar.title, /الموازنة مقابل الفعلي/);
  assert.equal(en.rows[0].budget, 100); assert.equal(en.rows[0].actual, 120); assert.equal(en.rows[0].variance, 20);
  assert.equal(en.rows[0].verdict, 'Favourable');
  assert.equal(en.rows.at(-1).name.startsWith('Net result'), true);
  assert.equal(en.sections.length, 2);
  assert.equal(en.sections[1].rows[0].m1, 120); assert.equal(en.sections[1].rows[0].total, 120);
  assert.equal(ar.rows[0].name, 'مبيعات');
  assert.equal(budgetTable({ ...data, rows: [], totals: { ...calc.totals } }, 'en').rows[0]._kind, 'note');
});

/* ---------------------------------------------------------------- store against the real migration */

const { pgDb } = require('./pgSupabaseTestkit');

const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const skip = !PGlite;

async function fresh() {
  const db = new PGlite();
  await db.exec(V38);
  return db;
}

test('v38 can be applied twice and holds the rules itself', { skip }, async () => {
  const db = await fresh();
  await db.exec(V38);
  await db.query("insert into acc_budgets (id, name, fiscal_year) values ('00000000-0000-4000-8000-000000000001', 'A', 2027)");
  await db.query("insert into acc_budget_lines (budget_id, account_code, period, amount) values ('00000000-0000-4000-8000-000000000001', '4', 1, 5)");
  await assert.rejects(db.query("insert into acc_budget_lines (budget_id, account_code, period, amount) values ('00000000-0000-4000-8000-000000000001', '4', 1, 6)"), /unique|duplicate/i);
  await assert.rejects(db.query("insert into acc_budget_lines (budget_id, account_code, period, amount) values ('00000000-0000-4000-8000-000000000001', '4', 13, 6)"), /check/i);
  await assert.rejects(db.query("insert into acc_budgets (name, fiscal_year) values ('a', 2027)"), /unique|duplicate/i, 'same name and year, any case');
  await db.query("update acc_budgets set status = 'approved' where id = '00000000-0000-4000-8000-000000000001'");
  await assert.rejects(db.query("update acc_budget_lines set amount = 9 where account_code = '4'"), /ACC:BUDGET_LOCKED/);
  await assert.rejects(db.query("delete from acc_budget_lines where account_code = '4'"), /ACC:BUDGET_LOCKED/);
  await assert.rejects(db.query("insert into acc_budget_lines (budget_id, account_code, period, amount) values ('00000000-0000-4000-8000-000000000001', '5', 1, 1)"), /ACC:BUDGET_LOCKED/);
  await db.query("insert into acc_budget_audit (action) values ('x')");
  await assert.rejects(db.query("update acc_budget_audit set action = 'y'"), /ACC:AUDIT_APPEND_ONLY/);
  await assert.rejects(db.query('delete from acc_budget_audit'), /ACC:AUDIT_APPEND_ONLY/);
  await db.close();
});

test('store: create, edit lines, approve, lock, reopen with a reason, delete only a draft', { skip }, async () => {
  const db = await fresh();
  const sb = pgDb(db);
  const made = await store.create(sb, { name: 'Plan 2027', fiscal_year: 2027 }, ACTOR);
  assert.equal(made.status, 'draft');
  await assert.rejects(store.create(sb, { name: 'plan 2027', fiscal_year: 2027 }, ACTOR), e => e.code === 'DUPLICATE_NAME');
  await assert.rejects(store.setStatus(sb, made.id, 'approved', ACTOR), e => e.code === 'NO_LINES');

  const saved = await store.saveLines(sb, made.id, [{ account_code: '40101', amounts: [100, 100, '', '', '', '', '', '', '', '', '', ''] }, { account_code: '50101', period: 1, amount: 40 }], ACTOR);
  assert.deepEqual(saved, { lines: 3, removed: 0 });
  /* saving again with fewer lines removes exactly what is gone and keeps the rest */
  const again = await store.saveLines(sb, made.id, [{ account_code: '40101', period: 1, amount: 110 }, { account_code: '50101', period: 1, amount: 40 }], ACTOR);
  assert.deepEqual(again, { lines: 2, removed: 1 });
  const got = await store.get(sb, made.id);
  assert.deepEqual(got.lines.map(l => `${l.account_code}/${l.period}=${l.amount}`), ['40101/1=110', '50101/1=40']);
  await assert.rejects(store.saveLines(sb, made.id, [{ account_code: '1', period: 1, amount: -5 }], ACTOR), e => e.code === 'NEGATIVE_AMOUNT');
  assert.equal((await store.get(sb, made.id)).lines.length, 2, 'a refused save changes nothing');

  const approved = await store.setStatus(sb, made.id, 'approved', ACTOR);
  assert.equal(approved.status, 'approved'); assert.equal(approved.approved_by, ACTOR);
  await assert.rejects(store.saveLines(sb, made.id, [{ account_code: '1', period: 1, amount: 1 }], ACTOR), e => e.code === 'BUDGET_LOCKED');
  await assert.rejects(store.update(sb, made.id, { name: 'Other' }, ACTOR), e => e.code === 'BUDGET_LOCKED');
  await assert.rejects(store.remove(sb, made.id, ACTOR), e => e.code === 'BUDGET_LOCKED');
  await assert.rejects(store.setStatus(sb, made.id, 'draft', ACTOR, ' '), e => e.code === 'REASON_REQUIRED');
  await assert.rejects(store.setStatus(sb, made.id, 'approved', ACTOR), e => e.code === 'INVALID_TRANSITION');
  const reopened = await store.setStatus(sb, made.id, 'draft', ACTOR, 'wrong revenue line');
  assert.equal(reopened.status, 'draft'); assert.equal(reopened.approved_by, null);
  await store.setStatus(sb, made.id, 'approved', ACTOR);
  assert.equal((await store.setStatus(sb, made.id, 'closed', ACTOR)).status, 'closed');
  await assert.rejects(store.setStatus(sb, made.id, 'draft', ACTOR, 'again'), e => e.code === 'INVALID_TRANSITION');

  const listed = await store.list(sb);
  assert.equal(listed.budgets.length, 1); assert.equal(listed.budgets[0].line_count, 2);

  const disposable = await store.create(sb, { name: 'Scratch', fiscal_year: 2027 }, ACTOR);
  await store.saveLines(sb, disposable.id, [{ account_code: '1', period: 1, amount: 1 }], ACTOR);
  await store.remove(sb, disposable.id, ACTOR);
  await assert.rejects(store.get(sb, disposable.id), e => e.code === 'BUDGET_NOT_FOUND');
  const trail = (await db.query('select action from acc_budget_audit order by id')).rows.map(r => r.action);
  assert.ok(['create', 'save_lines', 'status_draft_to_approved', 'status_approved_to_draft', 'status_approved_to_closed', 'delete'].every(a => trail.includes(a)), trail.join(','));
  await db.close();
});

test('store: budget against actual reads the ledger months and the fiscal year start', { skip }, async () => {
  const db = await fresh();
  const tbRows = [
    { account_code: '40101', name: 'Sales', name_ar: 'مبيعات', account_type: 'Revenue' },
    { account_code: '50101', name: 'Wages', name_ar: 'أجور', account_type: 'Expense' },
  ];
  const calls = [];
  const sb = pgDb(db, {
    acc_fiscal_year_start: async ({ p_date }) => { calls.push(['start', p_date]); return { data: '2027-01-01', error: null }; },
    acc_report_trial_balance: async ({ p_from, p_to, p_basis }) => {
      calls.push(['tb', p_from, p_to, p_basis]);
      const jan = p_from === '2027-01-01';
      return { data: { rows: tbRows.map(r => ({ ...r, own_debit: r.account_code === '50101' && jan ? 55 : 0, own_credit: r.account_code === '40101' && jan ? 120 : 0 })) }, error: null };
    },
  });
  const made = await store.create(sb, { name: 'Plan', fiscal_year: 2027 }, ACTOR);
  await store.saveLines(sb, made.id, [{ account_code: '40101', period: 1, amount: 100 }, { account_code: '50101', period: 1, amount: 40 }], ACTOR);
  const res = await store.vsActual(sb, made.id, { basis: 'bogus' });
  assert.equal(res.basis, 'combined', 'an unknown basis falls back to the safe default');
  assert.deepEqual(calls[0], ['start', '2027-12-31']);
  assert.equal(calls.filter(c => c[0] === 'tb').length, 12);
  assert.deepEqual(calls.find(c => c[0] === 'tb' && c[1] === '2027-02-01'), ['tb', '2027-02-01', '2027-02-28', 'combined']);
  assert.equal(res.rows.find(r => r.account_code === '40101').actual_total, 120);
  assert.equal(res.rows.find(r => r.account_code === '50101').actual_total, 55);
  assert.deepEqual(res.totals.net, { budget: 60, actual: 65 });
  await db.close();
});

test('a database fault never leaks its text', () => {
  const e = store.fromDb({ message: 'relation "acc_budgets" does not exist', code: '42P01' });
  assert.equal(e.code, 'BUDGETS_NOT_INSTALLED');
  const generic = store.fromDb({ message: 'password authentication failed for user "postgres" at 10.0.0.1' });
  assert.equal(generic.status, 500); assert.doesNotMatch(generic.message, /password|postgres|10\.0/);
});
