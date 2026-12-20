'use strict';

/* Ledger core (migration v32) against a real, disposable, in-process Postgres (PGlite) with v05-v25 applied by the
   voucher kit and v32 on top. A made-up company: a SmartLife ledger copy with two year-opening entries (2025, 2026),
   four-decimal values, an unposted entry, a line after the cutover (2026-12-01) and an account number that is not in
   the chart; one native manual journal posted after the cutover. Every figure is made up and worked out beside it.

   Proves: the migration is re-runnable and server-only; balances follow SmartLife's year openings (no year counted
   twice), the cutover rule and the branch filter; the statement's opening, reset rows, running balance and closing;
   chart maintenance rules (duplicates, cycles, history, admin correction with reason, audited); integrity counts;
   the entry view and its copy / approve / correct actions; recurring drafts on request, idempotent; cost-centre
   import with derived parents and the cost-centre statement's profit and loss. Nothing is posted by v32 itself. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, call, rejects, ACTOR } = require('./nativeDbTestkit');
const { vouchersDb, save, post } = require('./vouchersTestkit');
const { pgSb } = require('./sourceSettlementsTestkit');
const store = require('./ledgerCoreStore');
const core = require('./ledgerCore');

const skip = !PGlite;
const V32 = 'acc-schema-v32-ledger-core.sql';

const EXTRA_DDL = `
  alter table erp_smartlife_journal_entries add column if not exists entry_datetime timestamptz, add column if not exists branch_id text,
    add column if not exists branch_name text, add column if not exists raw_payload jsonb not null default '{}'::jsonb;
  alter table erp_smartlife_journal_lines add column if not exists branch_id text;
  create table if not exists crm_record_mappings (id uuid primary key default gen_random_uuid(), tenant_id text, entity_type text, source_system text,
    source_record_id text, metadata jsonb, updated_at timestamptz default now());
  create table if not exists acc_source_chart_meta (source_system text, account_number text, source_account_id text, source_parent_id text,
    source_type_name text, source_nature text, loaded_at timestamptz, loaded_by uuid);`;

/* [entry id, date, type, posting status, branch, lines [account, side, value, cost centre number, cost centre name, branch]] */
const ENTRIES = [
  ['O25', '2025-01-01', 'open_dailymove', null, '1', [['T7', 'debit', '1000', null, null, '1'], ['Q1', 'credit', '1000', null, null, '1']]],
  ['101', '2025-03-01', 'manual', null, '1', [['E1', 'debit', '40.1234', '1001', 'Factory', '1'], ['T7', 'credit', '40.1234', null, null, '1']]],
  ['102', '2025-06-01', 'sales', null, '2', [['T2', 'debit', '115', null, null, '2'], ['T0', 'credit', '100', '1002', 'Showroom', '2'], ['T1', 'credit', '15', null, null, '2']]],
  ['103', '2025-07-01', 'manual', 'unposted', '1', [['T7', 'debit', '999', null, null, '1'], ['R9', 'credit', '999', null, null, '1']]],
  ['O26', '2026-01-01', 'open_dailymove', null, '1', [['T7', 'debit', '959.8766', null, null, '1'], ['T2', 'debit', '115', null, null, '1'],
                                                      ['T1', 'credit', '15', null, null, '1'], ['Q1', 'credit', '1059.8766', null, null, '1'],
                                                      ['A9', 'debit', '600', null, null, '1'], ['Q1', 'credit', '600', null, null, '1']]],
  /* a second year-opening entry on the same day (another branch): the two count as ONE opening */
  ['O26b', '2026-01-01', 'open_dailymove', null, '2', [['A9', 'debit', '400', null, null, '2'], ['Q1', 'credit', '400', null, null, '2']]],
  ['204', '2026-01-15', 'manual', null, '1', [['A9', 'debit', '50', null, null, '1'], ['U1', 'credit', '50', null, null, '1']]],
  ['201', '2026-02-10', 'manual', null, '1', [['E1', 'debit', '10', '1001', 'Factory', '1'], ['T7', 'credit', '10', null, null, '1']]],
  ['203', '2026-03-01', 'manual', null, '2', [['ZZ9', 'debit', '7', null, null, '2'], ['T7', 'credit', '7', null, null, '2']]],
  ['202', '2026-12-05', 'manual', null, '1', [['T7', 'debit', '5000', null, null, '1'], ['Q1', 'credit', '5000', null, null, '1']]],   // after the cutover
];

const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const acc = async (db, code) => one(db, 'select * from acc_chart_of_accounts where account_code = $1', [code]);
const num = v => Number(v);

async function ledgerDb() {
  const db = await vouchersDb({ roles: true });
  await db.exec(EXTRA_DDL);
  await db.exec(read(V32));
  await db.exec(read(V32));                                  // re-runnable
  for (const [id, date, type, status, branch, lines] of ENTRIES) {
    await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, description, reference_number, posting_status,
                      entry_datetime, branch_id, branch_name, entry_seq, raw_payload) values ($1, $2, $3, $4, $5, $6, $7, $3::date + time '09:30', $8, $9, $10, $11)`,
      [id, `SL-${id}`, date, type, `${type} ${id}`, `REF-${id}`, status, branch, `Branch ${branch}`, Number(id.replace(/\D/g, '')) || 1, JSON.stringify({ created_by: 'sl-user' })]);
    for (const [i, [number, side, value, ccn, ccName, lineBranch]] of lines.entries()) {
      await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name, cost_center_number, cost_center_name, statement, branch_id)
                      values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`, [id, i, side, value, number, `SL ${number}`, ccn, ccName, `line ${i}`, lineBranch]);
    }
  }
  /* H1 (a heading in the kit) above E1 and E2. */
  const h1 = (await acc(db, 'H1')).id;
  await db.query("update acc_chart_of_accounts set parent_id = $1 where account_code in ('E1', 'E2')", [h1]);
  /* one native manual journal posted after the cutover: Dr rent 25 / Cr cash 25 */
  const doc = await save(db, { kind: 'journal', voucher_date: '2026-12-05', lines: [
    { account_id: (await acc(db, 'E1')).id, debit: 25, credit: 0, description: 'Rent' }, { account_id: (await acc(db, 'T7')).id, debit: 0, credit: 25 }] });
  const posted = await post(db, doc, true);
  db.journal = posted;
  /* a native line dated BEFORE the 2026 year opening (inserted as posted, as an earlier native posting would be): the
     SmartLife opening restates the imported balance only, so this native amount must survive it */
  const early = (await db.query(`insert into acc_journal_entries (journal_number, entry_date, description, status, total_debit, total_credit, posted_at, source_type)
                                 values ('JE-EARLY', '2025-12-15', 'native before the opening', 'Posted', 100, 100, now(), 'manual_journal') returning id`)).rows[0].id;
  await db.query('insert into acc_journal_lines (entry_id, account_id, debit, credit) values ($1, $2, 100, 0), ($1, $3, 0, 100)',
    [early, (await acc(db, 'A9')).id, (await acc(db, 'Q1')).id]);
  return db;
}
let shared = null;
const getDb = () => (shared = shared || ledgerDb());

test('v32 is re-runnable, adds only SECURITY INVOKER functions, and none is callable by anon or authenticated', { skip }, async () => {
  const db = await getDb();
  const fns = (await db.query(`select p.oid::regprocedure::text sig, p.prosecdef from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                where n.nspname = 'public' and (p.proname like 'acc_ledger%' or p.proname like 'acc_recurring%' or p.proname like 'acc_cost_center%'
                                  or p.proname in ('acc_chart_integrity', 'acc_import_cost_centers_from_source'))`)).rows;
  assert.ok(fns.length >= 26, `functions found: ${fns.length}`);
  for (const f of fns) {
    assert.equal(f.prosecdef, false, `${f.sig} is SECURITY INVOKER`);
    for (const role of ['anon', 'authenticated']) {
      assert.equal((await one(db, 'select has_function_privilege($1, $2, \'execute\') ok', [role, f.sig])).ok, false, `${role} cannot run ${f.sig}`);
    }
    assert.equal((await one(db, 'select has_function_privilege(\'service_role\', $1, \'execute\') ok', [f.sig])).ok, true, `service_role runs ${f.sig}`);
  }
  for (const t of ['acc_ledger_audit', 'acc_journal_approvals', 'acc_recurring_journals', 'acc_recurring_journal_runs', 'acc_cost_centers']) {
    assert.equal((await one(db, 'select relrowsecurity r from pg_class where relname = $1', [t])).r, true, `${t} has RLS`);
  }
});

test('balances follow the year openings, the cutover and the branch; four decimals kept; numbers not in the chart are listed', { skip }, async () => {
  const db = await getDb();
  const chart = await call(db, 'acc_ledger_chart', '2026-12-31', null);
  const own = code => chart.accounts.find(a => a.account_code === code).own;
  assert.equal(num(own('T7').balance), 917.8766, '2026 opening 959.8766 - 10 - 7 (imported) - 25 (native); the 5000 after the cutover and the unposted 999 are left out');
  assert.equal(num(own('E1').balance), 35, 'expense: 2025 is closed by the 2026 opening; 10 imported + 25 native');
  assert.deepEqual(chart.not_in_chart.map(r => r.account_code), ['ZZ9']);
  const end2025 = await call(db, 'acc_ledger_chart', '2025-12-31', null);
  assert.equal(num(end2025.accounts.find(a => a.account_code === 'T7').own.balance), 959.8766, 'end of 2025 = 1000 - 40.1234, exactly as the 2026 opening restates it');
  const branch1 = await call(db, 'acc_ledger_chart', '2026-12-31', '1');
  assert.equal(num(branch1.accounts.find(a => a.account_code === 'T7').own.balance), 949.8766, 'branch 1: no branch-2 line, no native line');
  assert.equal(branch1.native_excluded_by_branch, true);
  assert.deepEqual(branch1.branches.map(b => b.id), ['1', '2']);

  /* the tree: a parent = own + the sum of its children, nothing counted twice */
  const tree = core.buildTree(chart.accounts, { figures: core.accountFigures });
  const h1 = [...tree.byId.values()].find(n => n.account_code === 'H1');
  assert.equal(core.fromUnits(h1.total.balance), 35, 'H1 = E1 (35) + E2 (0)');
  assert.equal(h1.children.length, 2);
});

test('account statement: opening from all earlier lines under the year rule, reset at a year opening, running balance, closing', { skip }, async () => {
  const db = await getDb();
  const s = await call(db, 'acc_ledger_account_statement', 'T7', '2025-06-01', '2026-12-31', null, null);
  assert.equal(num(s.opening), 959.8766);
  assert.deepEqual(s.rows.map(r => [r.entry_date, r.reset, num(r.debit), num(r.credit), num(r.balance)]), [
    ['2026-01-01', true, 959.8766, 0, 959.8766], ['2026-02-10', false, 0, 10, 949.8766], ['2026-03-01', false, 0, 7, 942.8766], ['2026-12-05', false, 0, 25, 917.8766]]);
  assert.equal(num(s.closing), 917.8766);
  assert.equal(s.rows[3].src, 'native');
  const y = await call(db, 'acc_ledger_account_statement', 'T7', '2026-01-01', '2026-12-31', null, null);
  assert.equal(y.opening_from_year_entry, true);
  assert.equal(num(y.opening), 959.8766, 'a year opening dated on the first day is the opening itself');
  assert.equal(y.rows.length, 3);
  assert.equal(num(y.closing), 917.8766);
  const b = await call(db, 'acc_ledger_account_statement', 'T7', '2026-01-01', '2026-12-31', '1', null);
  assert.deepEqual([num(b.opening), b.rows.length, num(b.closing), b.native_excluded_by_branch], [959.8766, 1, 949.8766, true]);
  /* a heading includes the accounts below it */
  const h = await call(db, 'acc_ledger_account_statement', 'H1', '2025-01-01', '2025-12-31', null, null);
  assert.deepEqual([h.include_children, h.rows.length, num(h.rows[0].debit), String(h.rows[0].debit)], [true, 1, 40.1234, '40.1234']);
  /* an imported number that is not in the chart still has a statement */
  const z = await call(db, 'acc_ledger_account_statement', 'ZZ9', '2026-01-01', '2026-12-31', null, null);
  assert.deepEqual([z.account.in_chart, num(z.closing)], [false, 7]);
  await rejects(call(db, 'acc_ledger_account_statement', 'NOPE', '2026-01-01', '2026-12-31', null, null), 'ACCOUNT_NOT_FOUND');
  await rejects(call(db, 'acc_ledger_account_statement', 'T7', '2026-02-01', '2026-01-01', null, null), 'INVALID_DATE_RANGE');
  /* page and filtered totals leave the reset row out */
  const view = core.statementView(s.rows, { pageSize: 2 });
  assert.deepEqual([view.pageTotals.debit, view.filteredTotals.credit, view.total, view.pages], [0, 42, 4, 2]);
});

test('chart maintenance: suggested numbers, duplicates, cycles, history, admin correction with a reason; every change audited', { skip }, async () => {
  const db = await getDb();
  const h1 = await acc(db, 'H1'); const e1 = await acc(db, 'E1'); const t7 = await acc(db, 'T7');
  assert.equal(await call(db, 'acc_ledger_next_account_number', h1.id), 'H101', 'no numeric child: parent number + the width its level uses (2)');
  const created = (await call(db, 'acc_ledger_save_account', { account_code: 'H101', name: 'Office rent', name_ar: 'إيجار المكتب', parent_id: h1.id, branch_id: '1', description: 'Monthly' }, ACTOR)).account;
  assert.deepEqual([created.account_type, created.currency, created.branch_id, created.is_active], ['Expense', 'SAR', '1', true], 'type taken from the parent');
  await rejects(call(db, 'acc_ledger_save_account', { account_code: 'H101', name: 'Again', parent_id: h1.id }, ACTOR), 'ACCOUNT_CODE_EXISTS');
  await rejects(call(db, 'acc_ledger_save_account', { id: h1.id, parent_id: created.id }, ACTOR), 'PARENT_CYCLE');
  await rejects(call(db, 'acc_ledger_save_account', { id: created.id, parent_id: created.id }, ACTOR), 'PARENT_CYCLE');
  await rejects(call(db, 'acc_ledger_save_account', { account_code: 'X 1', name: 'Bad' }, ACTOR), 'ACCOUNT_CODE_INVALID');
  /* an account with history: number locked, type/parent need an admin correction with a reason */
  await rejects(call(db, 'acc_ledger_save_account', { id: e1.id, account_code: 'E1X' }, ACTOR), 'ACCOUNT_CODE_LOCKED');
  await rejects(call(db, 'acc_ledger_save_account', { id: e1.id, parent_id: null }, ACTOR), 'ACCOUNT_IN_USE');
  await rejects(call(db, 'acc_ledger_save_account', { id: e1.id, parent_id: null, admin_correction: true, reason: 'x' }, ACTOR), 'REASON_REQUIRED');
  await rejects(call(db, 'acc_ledger_save_account', { id: t7.id, account_type: 'Expense', admin_correction: true, reason: 'wrong type at import' }, ACTOR), 'ACCOUNT_TYPE_NOT_PLAUSIBLE');
  const moved = (await call(db, 'acc_ledger_save_account', { id: e1.id, parent_id: null, admin_correction: true, reason: 'moved out of the heading' }, ACTOR)).account;
  assert.equal(moved.parent_id, null);
  const audit = await one(db, "select action, reason, actor from acc_ledger_audit where area = 'account' and ref = $1 order by id desc limit 1", [e1.id]);
  assert.deepEqual([audit.action, audit.reason, audit.actor], ['admin_correction', 'moved out of the heading', ACTOR]);
  await call(db, 'acc_ledger_save_account', { id: e1.id, parent_id: h1.id, admin_correction: true, reason: 'back under the heading' }, ACTOR);
  /* active / inactive / delete */
  await rejects(call(db, 'acc_ledger_set_account_active', t7.id, false, 'not used any more', ACTOR), 'ACCOUNT_IS_MAPPED');
  await rejects(call(db, 'acc_ledger_set_account_active', h1.id, false, 'closing the heading', ACTOR), 'HAS_ACTIVE_CHILDREN');
  await rejects(call(db, 'acc_ledger_set_account_active', created.id, false, 'no', ACTOR), 'REASON_REQUIRED');
  assert.equal((await call(db, 'acc_ledger_set_account_active', created.id, false, 'office closed', ACTOR)).account.is_active, false);
  assert.equal((await call(db, 'acc_ledger_set_account_active', created.id, true, 'office reopened', ACTOR)).account.is_active, true);
  await rejects(call(db, 'acc_ledger_delete_account', e1.id, 'cleaning up', ACTOR), 'ACCOUNT_IN_USE');
  assert.equal((await call(db, 'acc_ledger_delete_account', created.id, 'created by mistake', ACTOR)).deleted, true);
  assert.equal(await acc(db, 'H101'), undefined);
  assert.equal(Number((await one(db, "select count(*) n from acc_ledger_audit where area = 'account'")).n), 6, 'create, two corrections, deactivate, restore, delete: every change audited');
});

test('integrity: counts duplicates, orphans, cycles, depth and parents against SmartLife\'s own', { skip }, async () => {
  const db = await getDb();
  await db.query(`insert into acc_source_chart_meta (source_system, account_number, source_account_id, source_parent_id) values
                  ('smartlife', 'H1', 'm1', null), ('smartlife', 'E1', 'm2', 'm1'), ('smartlife', 'E2', 'm3', 'm1'), ('smartlife', 'A9', 'm4', 'm1')`);
  let r = await call(db, 'acc_chart_integrity');
  assert.deepEqual([r.source_accounts, r.source_missing_in_chart, r.parent_mismatches, r.duplicate_numbers, r.orphans, r.in_cycles, r.max_depth],
    [4, 0, 1, 0, 0, 0, 2], 'A9 should sit under H1 according to SmartLife');
  assert.equal(r.ledger_numbers_not_in_chart, 1);
  assert.equal(r.ok, false);
  const c1 = (await call(db, 'acc_ledger_save_account', { account_code: 'C1', name: 'Loop one' }, ACTOR)).account;
  const c2 = (await call(db, 'acc_ledger_save_account', { account_code: 'C2', name: 'Loop two', parent_id: c1.id }, ACTOR)).account;
  await db.query('update acc_chart_of_accounts set parent_id = $1 where id = $2', [c2.id, c1.id]);   // only possible by hand; the functions refuse it
  r = await call(db, 'acc_chart_integrity');
  assert.equal(r.in_cycles, 2);
  const tree = core.buildTree((await call(db, 'acc_ledger_chart', '2026-12-31', null)).accounts);
  assert.equal(tree.cycles.length >= 1, true, 'the screen shows a cycle once and never loops');
  await db.query('delete from acc_chart_of_accounts where id in ($1, $2)', [c1.id, c2.id]);
});

test('entry view, copy, approve and correct; SmartLife-era entries are read-only and keep their decimals', { skip }, async () => {
  const db = await getDb();
  const imported = await call(db, 'acc_ledger_entry', 'imported', '101');
  assert.deepEqual([imported.entry.read_only, imported.entry.status, imported.entry.created_by, String(imported.lines[0].debit)], [true, 'Posted', 'sl-user', '40.1234']);
  assert.equal((await call(db, 'acc_ledger_entry', 'imported', '103')).entry.status, 'Unposted');
  const nativeKey = db.journal.voucher.journal_entry_id;
  const nat = await call(db, 'acc_ledger_entry', 'native', nativeKey);
  assert.deepEqual([nat.entry.read_only, nat.voucher.kind, nat.lines.length, num(nat.entry.total_debit)], [false, 'journal', 2, 25]);
  await rejects(call(db, 'acc_ledger_entry', 'native', 'not-a-uuid'), 'ENTRY_NOT_FOUND');

  const copy = await call(db, 'acc_ledger_copy_entry', 'imported', '101', 'k1', ACTOR);
  assert.deepEqual([copy.voucher.status, copy.voucher.kind, copy.rounded, copy.balanced, num(copy.voucher.amount)], ['Draft', 'journal', true, true, 40.12]);
  const again = await call(db, 'acc_ledger_copy_entry', 'imported', '101', 'k1', ACTOR);
  assert.equal(again.voucher.id, copy.voucher.id, 'the same key never makes a second draft');
  await rejects(call(db, 'acc_ledger_copy_entry', 'imported', '203', 'k2', ACTOR), 'ACCOUNT_NOT_FOUND');

  await rejects(call(db, 'acc_ledger_approve_journal', copy.voucher.id, copy.voucher.version + 1, null, ACTOR), 'STALE_VERSION');
  const ok = await call(db, 'acc_ledger_approve_journal', copy.voucher.id, copy.voucher.version, 'checked', ACTOR);
  assert.equal(ok.approved, true);
  await rejects(call(db, 'acc_ledger_approve_journal', db.journal.voucher.id, db.journal.voucher.version, null, ACTOR), 'NOT_DRAFT');

  const corrected = await call(db, 'acc_ledger_correct_journal', db.journal.voucher.id, 'wrong amount entered', db.journal.voucher.version, '2026-12-10', 'c1', ACTOR);
  assert.equal(corrected.reversed.voucher.status, 'Reversed');
  assert.equal(corrected.draft.voucher.status, 'Draft');
  const after = await call(db, 'acc_ledger_entry', 'native', nativeKey);
  assert.equal(after.entry.status, 'Reversed');
  const t7 = await call(db, 'acc_ledger_account_statement', 'T7', '2026-01-01', '2026-12-31', null, null);
  assert.equal(num(t7.closing), 942.8766, 'the reversal brings the cash back: nothing posted by the correction itself');
});

test('recurring templates: balanced lines only, drafts on request, one per occurrence, schedule locked after a run, pause', { skip }, async () => {
  const db = await getDb();
  const e1 = (await acc(db, 'E1')).id; const t7 = (await acc(db, 'T7')).id;
  const lines = [{ account_id: e1, debit: 100, credit: 0 }, { account_id: t7, debit: 0, credit: 100 }];
  await rejects(call(db, 'acc_recurring_save', { name: 'Rent', frequency: 'monthly', start_date: '2026-10-31', lines: [lines[0], { ...lines[1], credit: 90 }] }, ACTOR), 'UNBALANCED_JOURNAL');
  await rejects(call(db, 'acc_recurring_save', { name: 'Rent', frequency: 'monthly', start_date: '2026-10-31', lines: [lines[0], { account_id: (await acc(db, 'H1')).id, debit: 0, credit: 100 }] }, ACTOR), 'ACCOUNT_NOT_POSTABLE');
  const t = (await call(db, 'acc_recurring_save', { name: 'Rent', frequency: 'monthly', start_date: '2026-10-31', max_runs: 4, lines }, ACTOR)).template;
  const g = await call(db, 'acc_recurring_generate', t.id, '2026-12-31', ACTOR);
  assert.deepEqual(g.generated.map(x => x.date), ['2026-10-31', '2026-11-30', '2026-12-31'], 'month ends follow the start date, no drift');
  assert.equal(g.next_run_date, '2027-01-31');
  const again = await call(db, 'acc_recurring_generate', t.id, '2026-12-31', ACTOR);
  assert.equal(again.generated.length, 0, 'a repeated call makes no second draft');
  const drafts = await one(db, "select count(*) n, count(*) filter (where status = 'Draft') d from acc_vouchers where idempotency_key like 'recurring:%'");
  assert.deepEqual([Number(drafts.n), Number(drafts.d)], [3, 3], 'drafts only, nothing posted');
  await rejects(call(db, 'acc_recurring_save', { id: t.id, expected_version: g.template.version, name: 'Rent', frequency: 'weekly', start_date: '2026-10-31', lines }, ACTOR), 'RECURRING_SCHEDULE_LOCKED');
  await call(db, 'acc_recurring_set_status', t.id, 'paused', ACTOR);
  await rejects(call(db, 'acc_recurring_generate', t.id, '2027-03-31', ACTOR), 'RECURRING_NOT_ACTIVE');
  await call(db, 'acc_recurring_set_status', t.id, 'active', ACTOR);
  const last = await call(db, 'acc_recurring_generate', t.id, '2027-03-31', ACTOR);
  assert.deepEqual([last.generated.length, last.template.status, last.next_run_date], [1, 'ended', null], 'max_runs 4 ends the template');
});

test('cost centres: import with derived parents (idempotent), rules, list and statement with profit and loss', { skip }, async () => {
  const db = await getDb();
  for (const [id, number, name] of [['1', '10', 'Operations'], ['2', '1001', 'Factory'], ['3', '1002', 'Showroom']]) {
    await db.query("insert into crm_record_mappings (tenant_id, entity_type, source_system, source_record_id, metadata) values ('alfarooque', 'cost-centers', 'smartlife', $1, $2)",
      [id, JSON.stringify({ raw_payload: { id, number, name } })]);
  }
  const first = await call(db, 'acc_import_cost_centers_from_source', ACTOR);
  assert.deepEqual([first.created, first.parents_derived, first.line_numbers_without_master], [3, 2, 0]);
  const second = await call(db, 'acc_import_cost_centers_from_source', ACTOR);
  assert.deepEqual([second.created, second.linked_existing, second.renamed], [0, 0, 0]);
  const parent = await one(db, "select * from acc_cost_centers where code = '10'");
  await rejects(call(db, 'acc_cost_center_save', { code: '1001', name: 'Dup' }, ACTOR), 'COST_CENTER_CODE_EXISTS');
  await rejects(call(db, 'acc_cost_center_save', { id: parent.id, parent_id: (await one(db, "select id from acc_cost_centers where code = '1001'")).id }, ACTOR), 'PARENT_CYCLE');
  await rejects(call(db, 'acc_cost_center_save', { id: parent.id, code: '11' }, ACTOR), 'COST_CENTER_CODE_LOCKED');
  await rejects(call(db, 'acc_cost_center_archive', parent.id, true, 'not used', ACTOR), 'HAS_ACTIVE_CHILDREN');
  const made = (await call(db, 'acc_cost_center_save', { code: '1003', name: 'Workshop', parent_id: parent.id, cc_type: 'department' }, ACTOR)).cost_center;
  assert.equal((await call(db, 'acc_cost_center_archive', made.id, true, 'workshop closed', ACTOR)).cost_center.is_active, false);

  const s = await call(db, 'acc_cost_center_statement', '10', '2025-01-01', '2026-12-31', null, true);
  assert.deepEqual(s.rows.map(r => [r.entry_date, r.class, num(r.expense), num(r.income), num(r.running)]), [
    ['2025-03-01', 'pl', 40.1234, 0, -40.1234], ['2025-06-01', 'pl', 0, 100, 59.8766], ['2026-02-10', 'pl', 10, 0, 49.8766]]);
  assert.deepEqual([num(s.totals.expenses), num(s.totals.income), num(s.totals.profit_loss)], [50.1234, 100, 49.8766]);
  const only = await call(db, 'acc_cost_center_statement', '1001', '2025-01-01', '2026-12-31', null, true);
  assert.equal(only.rows.length, 2);
  const list = await call(db, 'acc_cost_center_list', '2025-01-01', '2026-12-31', null);
  const f = list.cost_centers.find(c => c.code === '1001');
  assert.deepEqual([num(f.expenses), f.lines, f.in_master], [50.1234, 2, true]);
});

test('the store answers database refusals as LedgerError with a safe message', { skip }, async () => {
  const db = await getDb();
  const sb = pgSb(db);
  await assert.rejects(store.saveAccount(sb, { account_code: 'T7', name: 'dup' }, ACTOR), e => e instanceof core.LedgerError && e.code === 'ACCOUNT_CODE_EXISTS' && e.status === 409);
  const chart = await store.chart(sb, '2026-12-31', null);
  assert.ok(Array.isArray(chart.accounts) && chart.accounts.length > 10);
});

/* ---- review fixes (independent review of d2c469b) ---- */

test('year openings restart only the imported part; two openings on one day are one opening; native history before an opening is kept', { skip }, async () => {
  const db = await getDb();
  const chart = await call(db, 'acc_ledger_chart', '2026-01-31', null);
  assert.equal(num(chart.accounts.find(a => a.account_code === 'A9').own.balance), 1150, 'openings 600 + 400, January 50, native 100 from December');
  const s = await call(db, 'acc_ledger_account_statement', 'A9', '2025-12-01', '2026-01-31', null, null);
  assert.deepEqual(s.rows.map(r => [r.entry_date, r.src, r.reset, num(r.balance), num(r.imported_balance), num(r.native_balance)]), [
    ['2025-12-15', 'native', false, 100, 0, 100],
    ['2026-01-01', 'imported', true, 1100, 1000, 100],          // ONE reset row for both opening entries of the day
    ['2026-01-15', 'imported', false, 1150, 1050, 100]]);
  assert.equal(s.rows[1].source_ref, 'O26,O26b');
  assert.deepEqual([num(s.closing), num(s.balance_at_end)], [1150, 1150]);
  const jan = await call(db, 'acc_ledger_account_statement', 'A9', '2026-01-01', '2026-01-31', null, null);
  assert.deepEqual([jan.opening_from_year_entry, num(jan.opening_imported), num(jan.opening_native), num(jan.closing)], [true, 1000, 100, 1150]);
  const b1 = await call(db, 'acc_ledger_account_statement', 'A9', '2025-12-01', '2026-01-31', '1', null);
  assert.deepEqual([b1.rows.length, num(b1.closing), num(b1.balance_at_end)], [2, 650, 650], 'branch 1: its own opening line (600) and January line; native lines carry no branch');
  const b2 = await call(db, 'acc_ledger_account_statement', 'A9', '2026-01-01', '2026-01-31', '2', null);
  assert.deepEqual([num(b2.opening), b2.rows.length, num(b2.closing), num(b2.balance_at_end)], [400, 0, 400, 400]);
  /* the statement's closing always equals the balance rule, for every account, range and branch */
  for (const code of ['T7', 'E1', 'A9', 'Q1', 'H1', 'U1', 'ZZ9']) {
    for (const [from, to] of [['2024-06-01', '2026-12-31'], ['2025-02-01', '2025-12-31'], ['2025-12-01', '2026-02-28'], ['2026-01-01', '2026-01-01'], ['2026-01-02', '2026-12-31']]) {
      for (const branch of [null, '1', '2']) {
        const r = await call(db, 'acc_ledger_account_statement', code, from, to, branch, null);
        assert.equal(core.toUnits(r.closing), core.toUnits(r.balance_at_end), `${code} ${from}..${to} branch ${branch}`);
      }
    }
  }
});

test('history of an account or anything below it: every type change (none to a type too) and every move is an audited correction; active state only with a reason', { skip }, async () => {
  const db = await getDb();
  const u1 = await acc(db, 'U1'); const h1 = await acc(db, 'H1'); const a9 = await acc(db, 'A9');
  assert.equal(u1.account_type, null);
  await rejects(call(db, 'acc_ledger_save_account', { id: u1.id, account_type: 'Liability' }, ACTOR), 'ACCOUNT_IN_USE');
  assert.equal((await call(db, 'acc_ledger_save_account', { id: u1.id, account_type: 'Liability', admin_correction: true, reason: 'type confirmed by the accountant' }, ACTOR)).account.account_type, 'Liability');
  assert.equal((await one(db, "select action from acc_ledger_audit where ref = $1 order by id desc limit 1", [u1.id])).action, 'admin_correction');
  /* H1 has no line of its own; E1 below it has. Moving or retyping H1 moves that history. */
  const usage = await call(db, 'acc_ledger_account_usage', h1.id);
  assert.deepEqual([usage.native_lines, usage.imported_lines > 0, usage.subtree_lines > 0], [0, false, true]);
  await rejects(call(db, 'acc_ledger_save_account', { id: h1.id, parent_id: a9.id }, ACTOR), 'ACCOUNT_IN_USE');
  await rejects(call(db, 'acc_ledger_save_account', { id: h1.id, account_type: 'Revenue' }, ACTOR), 'ACCOUNT_IN_USE');
  await call(db, 'acc_ledger_save_account', { id: h1.id, parent_id: a9.id, admin_correction: true, reason: 'regrouped by the accountant' }, ACTOR);
  await call(db, 'acc_ledger_save_account', { id: h1.id, parent_id: null, admin_correction: true, reason: 'back to the top level' }, ACTOR);
  /* the generic save never changes the active state */
  await rejects(call(db, 'acc_ledger_save_account', { id: u1.id, is_active: false }, ACTOR), 'USE_ACTIVE_ACTION');
  /* next number: no truncation, never an occupied number */
  const p9 = (await call(db, 'acc_ledger_save_account', { account_code: 'P9', name: 'Width test' }, ACTOR)).account;
  const c999 = (await call(db, 'acc_ledger_save_account', { account_code: '999', name: 'Last', parent_id: p9.id }, ACTOR)).account;
  await rejects(call(db, 'acc_ledger_next_account_number', p9.id), 'NO_FREE_NUMBER');
  await call(db, 'acc_ledger_delete_account', c999.id, 'test account removed', ACTOR);
  await call(db, 'acc_ledger_delete_account', p9.id, 'test account removed', ACTOR);
});

test('approval belongs to one version: an edit after approval makes it stale; the posted version shows it only when it was approved', { skip }, async () => {
  const db = await getDb();
  const e1 = (await acc(db, 'E1')).id; const t7 = (await acc(db, 'T7')).id;
  const lines = amount => [{ account_id: e1, debit: amount, credit: 0 }, { account_id: t7, debit: 0, credit: amount }];
  let d = await save(db, { kind: 'journal', voucher_date: '2026-12-06', lines: lines(5) });
  await call(db, 'acc_ledger_approve_journal', d.voucher.id, d.voucher.version, 'ok', ACTOR);
  assert.equal((await call(db, 'acc_ledger_journal_approval', d.voucher.id)).valid, true);
  d = await call(db, 'acc_save_voucher', { id: d.voucher.id, kind: 'journal', expected_version: d.voucher.version, voucher_date: '2026-12-06', lines: lines(6) }, ACTOR);
  const stale = await call(db, 'acc_ledger_journal_approval', d.voucher.id);
  assert.deepEqual([stale.valid, stale.approved_version, stale.draft_version], [false, 1, 2]);
  const posted = await post(db, d, true);
  const view = await call(db, 'acc_ledger_entry', 'native', posted.voucher.journal_entry_id);
  assert.equal(view.voucher.approval.valid, false, 'the posted version (2) was never approved');
  const d2 = await save(db, { kind: 'journal', voucher_date: '2026-12-06', lines: lines(7) });
  await call(db, 'acc_ledger_approve_journal', d2.voucher.id, d2.voucher.version, null, ACTOR);
  const p2 = await post(db, d2, true);
  assert.equal((await call(db, 'acc_ledger_entry', 'native', p2.voucher.journal_entry_id)).voucher.approval.valid, true);
  /* the correction of a posted journal cannot run twice */
  const c = await call(db, 'acc_ledger_correct_journal', p2.voucher.id, 'wrong amount entered', p2.voucher.version, '2026-12-10', 'a', ACTOR);
  assert.equal(c.reversed.voucher.status, 'Reversed');
  await rejects(call(db, 'acc_ledger_correct_journal', p2.voucher.id, 'wrong amount entered', p2.voucher.version, '2026-12-10', 'b', ACTOR), 'NOT_REVERSIBLE');
  assert.equal((await call(db, 'acc_ledger_journal_approval', p2.voucher.id)).valid, true, 'reversed: the approval still names the version that was posted');
});

test('cost centres: native amounts assigned on a voucher line are not lost (and a reversal takes them back); copies keep them; unassigned native lines are reported', { skip }, async () => {
  const db = await getDb();
  const cc1002 = (await one(db, "select id from acc_cost_centers where code = '1002'")).id;
  const e1 = (await acc(db, 'E1')).id; const t7 = (await acc(db, 'T7')).id;
  const d = await save(db, { kind: 'journal', voucher_date: '2026-12-07', lines: [
    { account_id: e1, debit: 30, credit: 0, cost_center_id: cc1002, description: 'Showroom rent' }, { account_id: t7, debit: 0, credit: 30 }] });
  const p = await post(db, d, true);
  let s = await call(db, 'acc_cost_center_statement', '10', '2026-12-01', '2026-12-31', null, true);
  /* round 3: the centre is now written onto the posted ledger line itself (one allocation per line), not read from the voucher */
  assert.deepEqual(s.rows.map(r => [r.via, r.src, num(r.expense)]), [['ledger', 'native', 30]]);
  assert.equal(s.totals.voucher_lines, 0);
  assert.equal((await one(db, 'select cost_center_id from acc_journal_lines where entry_id = $1 and debit > 0', [p.voucher.journal_entry_id])).cost_center_id, cc1002);
  assert.equal((await call(db, 'acc_ledger_entry', 'native', p.voucher.journal_entry_id)).lines.find(l => num(l.debit) === 30).cost_center_number, '1002', 'the journal detail shows the same centre');
  assert.ok(s.native_without_cost_center.lines >= 1, 'native rent lines without any centre are counted, not hidden');
  const branch = await call(db, 'acc_cost_center_statement', '10', '2026-12-01', '2026-12-31', '1', true);
  assert.deepEqual([branch.rows.length, branch.native_excluded_by_branch], [0, true]);
  const copy = await call(db, 'acc_ledger_copy_entry', 'native', p.voucher.journal_entry_id, 'cc-copy', ACTOR);
  assert.equal((await one(db, 'select cost_center_id from acc_voucher_lines where voucher_id = $1 and debit > 0', [copy.voucher.id])).cost_center_id, cc1002);
  await call(db, 'acc_reverse_voucher', p.voucher.id, 'journal', 'entered twice', p.voucher.version, ACTOR, '2026-12-08');
  s = await call(db, 'acc_cost_center_statement', '10', '2026-12-01', '2026-12-31', null, true);
  assert.deepEqual([s.rows.length, num(s.totals.expenses)], [2, 0], 'the reversal takes the amount back out');
  const list = await call(db, 'acc_cost_center_list', '2026-12-01', '2026-12-31', null);
  assert.equal(list.cost_centers.find(c => c.code === '1002').lines, 2, 'the posting and its reversal, both on ledger lines');
  assert.equal(list.cost_centers.find(c => c.code === '1002').voucher_lines, 0);
});

test('cost-centre import: re-import corrects derived parents, never makes a cycle, and leaves parents chosen here alone', { skip }, async () => {
  const db = await getDb();
  const id = code => one(db, 'select id, parent_id from acc_cost_centers where code = $1', [code]);
  /* a centre made here: '1' below '1001' (a local choice), later also in SmartLife's list */
  const local = (await call(db, 'acc_cost_center_save', { code: '1', name: 'Head office', parent_id: (await id('1001')).id }, ACTOR)).cost_center;
  for (const [sid, number, name] of [['4', '1', 'Head office'], ['5', '100', 'Operations A']]) {
    await db.query("insert into crm_record_mappings (tenant_id, entity_type, source_system, source_record_id, metadata) values ('alfarooque', 'cost-centers', 'smartlife', $1, $2)",
      [sid, JSON.stringify({ raw_payload: { id: sid, number, name } })]);
  }
  const r = await call(db, 'acc_import_cost_centers_from_source', ACTOR);
  assert.equal(r.parents_skipped_cycle, 1, "'10' below '1' would be a cycle through the local choice: not applied");
  assert.equal((await id('1')).parent_id, (await id('1001')).id, 'the parent chosen here stays');
  assert.equal((await id('1001')).parent_id, (await id('100')).id, 're-import moves 1001 below the new longer prefix 100');
  assert.equal((await id('100')).parent_id, (await id('10')).id);
  const cycles = await one(db, `with recursive walk as (select id, array[id] path, false cyc from acc_cost_centers where parent_id is null
                                  union all select c.id, w.path || c.id, c.id = any(w.path) from acc_cost_centers c join walk w on c.parent_id = w.id where not w.cyc)
                                select (select count(*) from acc_cost_centers) - (select count(distinct id) from walk where not cyc) n`);
  assert.equal(Number(cycles.n), 0, 'every centre is reachable from a root: no cycle');
  assert.ok(local.local_edits.includes('parent_id'));
  /* the statement of 10 now includes 1001 and 1002 through 100 */
  const s = await call(db, 'acc_cost_center_statement', '10', '2025-01-01', '2025-12-31', null, true);
  assert.equal(s.rows.length, 2);
});

test('integrity reports real failures: a planted duplicate number, orphan and cycle each fail the check', { skip }, async () => {
  const db = await getDb();
  const base = await call(db, 'acc_chart_integrity');
  assert.ok(base.failures.includes('ledger_lines_not_in_chart'), 'ZZ9 has ledger lines and is not in the chart: a failure, not a warning');
  assert.equal(base.ok, false);
  const untyped = (await call(db, 'acc_ledger_save_account', { account_code: 'UT9', name: 'Untyped for the check' }, ACTOR)).account;
  const withUntyped = await call(db, 'acc_chart_integrity');
  assert.ok(withUntyped.warnings.includes('without_type') && !withUntyped.failures.includes('without_type'), 'an account without a type is a warning, not a failure');
  await call(db, 'acc_ledger_delete_account', untyped.id, 'check account removed', ACTOR);
  await db.exec('begin');
  try {
    await db.exec('alter table acc_chart_of_accounts drop constraint acc_chart_of_accounts_account_code_key');
    await db.query("insert into acc_chart_of_accounts (account_code, name) values ('E2', 'Duplicate of E2')");
    await db.exec("set local session_replication_role = replica");
    await db.query("insert into acc_chart_of_accounts (account_code, name, parent_id) values ('ORPH', 'Orphan', gen_random_uuid())");
    await db.exec("set local session_replication_role = origin");
    const c1 = (await db.query("insert into acc_chart_of_accounts (account_code, name) values ('CY1', 'Cycle one') returning id")).rows[0].id;
    const c2 = (await db.query("insert into acc_chart_of_accounts (account_code, name, parent_id) values ('CY2', 'Cycle two', $1) returning id", [c1])).rows[0].id;
    await db.query('update acc_chart_of_accounts set parent_id = $1 where id = $2', [c2, c1]);
    const r = await call(db, 'acc_chart_integrity');
    for (const f of ['duplicate_numbers', 'orphans', 'in_cycles']) assert.ok(r.failures.includes(f), f);
    assert.deepEqual([r.duplicate_numbers, r.orphans, r.in_cycles, r.ok], [1, 1, 2, false], 'the orphan is walked from, not counted as a cycle');
  } finally { await db.exec('rollback'); }
  assert.equal((await call(db, 'acc_chart_integrity')).orphans, 0);
});

/* ---- round 3 (second independent review of 840d5d1) ---- */

/* Runs fn inside a transaction that is always rolled back: the shared database is left as it was. */
async function rolledBack(db, fn) {
  await db.exec('begin');
  try { return await fn(); } finally { await db.exec('rollback'); }
}

test('cutover opening: imported history + the opening (moving a balance to a control account) + native lines, nothing counted twice', { skip }, async () => {
  const db = await getDb();
  const cut = (await one(db, 'select cutover_date::text d from acc_settings order by updated_at limit 1')).d;
  const dayBefore = new Date(Date.parse(`${cut}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const t7Before = num((await call(db, 'acc_ledger_chart', '2026-12-31', null)).accounts.find(a => a.account_code === 'T7').own.balance);
  const t7AtCut = num((await db.query("select acc_ledger_balance_of(array['T7'], $1::date, null) r", [dayBefore])).rows[0].r);
  await rolledBack(db, async () => {
    const trc = (await call(db, 'acc_ledger_save_account', { account_code: 'TRC', name: 'Trade receivables (control)', account_type: 'Asset' }, ACTOR)).account;
    /* the opening as at the day before the cutover: A9's imported 1,050 moves to the control account; T7 is restated as it stands */
    const entry = (await db.query(`insert into acc_journal_entries (journal_number, entry_date, description, status, total_debit, total_credit, posted_at, source_type)
                                   values ('OPEN-TEST', $1, 'opening', 'Posted', $2, $2, now(), 'opening_balance') returning id`, [cut, 1050 + Math.abs(t7AtCut)])).rows[0].id;
    const id = async c => (await acc(db, c)).id;
    await db.query(`insert into acc_journal_lines (entry_id, account_id, debit, credit) values ($1, $2, 1050, 0), ($1, $3, $5::numeric, $6::numeric), ($1, $4, $6::numeric, $5::numeric + 1050)`,
      [entry, trc.id, await id('T7'), await id('Q1'), Math.max(t7AtCut, 0), Math.max(-t7AtCut, 0)]);
    await db.query('insert into acc_opening_balances (cutover_date, entry_id, total, line_count) values ($1, $2, $3, 3)', [cut, entry, 1050 + Math.abs(t7AtCut)]);
    /* a native posting on the control account after the cutover */
    const later = (await db.query(`insert into acc_journal_entries (journal_number, entry_date, description, status, total_debit, total_credit, posted_at, source_type)
                                   values ('JE-LATER', '2026-12-10', 'native after cutover', 'Posted', 5, 5, now(), 'manual_journal') returning id`)).rows[0].id;
    await db.query('insert into acc_journal_lines (entry_id, account_id, debit, credit) values ($1, $2, 5, 0), ($1, $3, 0, 5)', [later, trc.id, await id('T7')]);

    const chart = await call(db, 'acc_ledger_chart', '2026-12-31', null);
    const own = code => num(chart.accounts.find(a => a.account_code === code).own.balance);
    assert.equal(own('TRC'), 1055, 'the opening (1,050) and the native line (5), once each');
    assert.equal(own('A9'), 100, 'A9: its imported 1,050 now lives in the control account; its native 100 stays');
    assert.equal(own('T7'), t7Before - 5, 'T7 restated as it stood: not doubled, only the new native line moves it');
    const a9 = await call(db, 'acc_ledger_account_statement', 'A9', '2026-11-01', '2026-12-31', null, null);
    assert.deepEqual([num(a9.opening), num(a9.closing), num(a9.balance_at_end)], [1150, 100, 100]);
    const reset = a9.rows.find(r => r.reset);
    assert.deepEqual([reset.src, reset.entry_kind, num(reset.balance)], ['native', 'opening_balance', 100]);
    const trcS = await call(db, 'acc_ledger_account_statement', 'TRC', '2026-11-01', '2026-12-31', null, null);
    assert.deepEqual(trcS.rows.map(r => [r.reset, num(r.balance)]), [[true, 1050], [false, 1055]]);
    assert.equal(num(trcS.balance_at_end), 1055);
    const fromCut = await call(db, 'acc_ledger_account_statement', 'TRC', cut, '2026-12-31', null, null);
    assert.deepEqual([fromCut.opening_from_year_entry, num(fromCut.opening), fromCut.rows.length, num(fromCut.closing)], [true, 1050, 1, 1055]);
    /* a branch view continues with that branch's imported lines: the native opening carries no branch */
    const b1 = await call(db, 'acc_ledger_account_statement', 'A9', '2025-12-01', '2026-12-31', '1', null);
    assert.deepEqual([num(b1.closing), num(b1.balance_at_end)], [650, 650]);
    /* the statement closes on the balance rule for every account and range across the cutover */
    for (const code of ['T7', 'A9', 'TRC', 'Q1', 'E1']) {
      for (const [from, to] of [['2025-01-01', '2026-12-31'], ['2026-11-15', '2026-12-31'], [cut, cut], ['2026-12-02', '2026-12-31']]) {
        const r = await call(db, 'acc_ledger_account_statement', code, from, to, null, null);
        assert.equal(core.toUnits(r.closing), core.toUnits(r.balance_at_end), `${code} ${from}..${to}`);
      }
    }
  });
});

test('cost centres: one allocation per posted line, mixed lines reconcile, reversal copies keep the allocation', { skip }, async () => {
  const db = await getDb();
  const cc = (await one(db, "select id from acc_cost_centers where code = '1002'")).id;
  const e1 = (await acc(db, 'E1')).id; const t7 = (await acc(db, 'T7')).id;
  const d = await save(db, { kind: 'journal', voucher_date: '2026-12-09', lines: [
    { account_id: e1, debit: 60, credit: 0, cost_center_id: cc, description: 'Showroom' }, { account_id: e1, debit: 40, credit: 0, description: 'General' },
    { account_id: t7, debit: 0, credit: 100 }] });
  const p = await post(db, d, true);
  const s = await call(db, 'acc_cost_center_statement', '1002', '2026-12-09', '2026-12-09', null, true);
  assert.deepEqual([s.rows.length, num(s.totals.expenses)], [1, 60]);
  assert.deepEqual([s.native_without_cost_center.lines, num(s.native_without_cost_center.debit)], [1, 40], 'the 40 without a centre is reported, not hidden');
  const rec = s.reconciliation.native;
  assert.deepEqual([num(rec.ledger_debit), num(rec.assigned_debit), num(rec.unassigned_debit), num(rec.ledger_credit), num(rec.assigned_credit), num(rec.unassigned_credit), rec.reconciles],
    [100, 60, 40, 0, 0, 0, true], 'assigned + unassigned = ledger, debit and credit apart');
  const rv = await call(db, 'acc_reverse_voucher', p.voucher.id, 'journal', 'entered twice', p.voucher.version, ACTOR, '2026-12-10');
  const reversalLines = (await db.query('select credit, cost_center_id from acc_journal_lines where entry_id = $1 and account_id = $2 order by credit desc', [rv.voucher.reversal_entry_id, e1])).rows;
  assert.deepEqual(reversalLines.map(r => [num(r.credit), r.cost_center_id]), [[60, cc], [40, null]], 'the reversal carries the allocation line for line');
  const copy = await call(db, 'acc_ledger_copy_entry', 'native', rv.voucher.reversal_entry_id, 'copy-of-reversal', ACTOR);
  const copied = (await db.query('select credit, cost_center_id from acc_voucher_lines where voucher_id = $1 and account_id = $2 order by credit desc', [copy.voucher.id, e1])).rows;
  assert.deepEqual(copied.map(r => [num(r.credit), r.cost_center_id]), [[60, cc], [40, null]], 'a copy of the reversal keeps it too');
  const period = await call(db, 'acc_cost_center_reconciliation', '2026-12-01', '2026-12-31', null);
  for (const src of Object.keys(period)) assert.equal(period[src].reconciles, true, src);
});

test('history follows numbers and codes: mapping a number or code that carries imported history is an audited administrator act; used codes never change', { skip }, async () => {
  const db = await getDb();
  /* a refused call aborts an open transaction: each one runs in a savepoint that is rolled back */
  const refused = async (promise, code) => { await db.exec('savepoint refusal'); await rejects(promise(), code); await db.exec('rollback to savepoint refusal'); };
  await rolledBack(db, async () => {
    await refused(() => call(db, 'acc_ledger_save_account', { account_code: 'ZZ9', name: 'Mapped', account_type: 'Revenue' }, ACTOR), 'ACCOUNT_NUMBER_HAS_HISTORY');
    const x = (await call(db, 'acc_ledger_save_account', { account_code: 'X100', name: 'Unused', account_type: 'Revenue' }, ACTOR)).account;
    await refused(() => call(db, 'acc_ledger_save_account', { id: x.id, account_code: 'ZZ9' }, ACTOR), 'ACCOUNT_NUMBER_HAS_HISTORY');
    await refused(() => call(db, 'acc_ledger_save_account', { id: x.id, account_code: 'ZZ9', map_history: true }, ACTOR), 'REASON_REQUIRED');
    await call(db, 'acc_ledger_save_account', { id: x.id, account_code: 'ZZ9', map_history: true, reason: 'number of the old system confirmed' }, ACTOR);
    assert.equal((await one(db, "select action from acc_ledger_audit where ref = $1 order by id desc limit 1", [x.id])).action, 'historical_mapping');
  });
  const c1002 = await one(db, "select * from acc_cost_centers where code = '1002'");
  await rejects(call(db, 'acc_cost_center_save', { id: c1002.id, code: '1009' }, ACTOR), 'COST_CENTER_CODE_LOCKED');
  await rolledBack(db, async () => {
    /* a centre made here, used only on a voucher line (journal lines empty): its code is locked */
    const d10 = (await call(db, 'acc_cost_center_save', { code: 'D10', name: 'Dept 10' }, ACTOR)).cost_center;
    await save(db, { kind: 'journal', voucher_date: '2026-12-11', lines: [{ account_id: (await acc(db, 'E1')).id, debit: 9, credit: 0, cost_center_id: d10.id }, { account_id: (await acc(db, 'T7')).id, debit: 0, credit: 9 }] });
    await refused(() => call(db, 'acc_cost_center_save', { id: d10.id, code: 'D20' }, ACTOR), 'COST_CENTER_CODE_LOCKED');
    /* a code that imported lines already carry */
    await db.query("update erp_smartlife_journal_lines set cost_center_number = 'C77', cost_center_name = 'Old dept' where entry_id = '203' and line_index = 0");
    await refused(() => call(db, 'acc_cost_center_save', { code: 'C77', name: 'Old dept' }, ACTOR), 'COST_CENTER_CODE_HAS_HISTORY');
    const c77 = (await call(db, 'acc_cost_center_save', { code: 'C77', name: 'Old dept', map_history: true, reason: 'department of the old system' }, ACTOR)).cost_center;
    assert.equal((await one(db, "select action from acc_ledger_audit where ref = $1 order by id desc limit 1", [c77.id])).action, 'historical_mapping');
  });
});

test('a reversal entry shows the original approval as the original\'s, with its own reverser and reason', { skip }, async () => {
  const db = await getDb();
  const lines = [{ account_id: (await acc(db, 'E1')).id, debit: 3, credit: 0 }, { account_id: (await acc(db, 'T7')).id, debit: 0, credit: 3 }];
  const d = await save(db, { kind: 'journal', voucher_date: '2026-12-12', lines });
  await call(db, 'acc_ledger_approve_journal', d.voucher.id, d.voucher.version, 'checked', ACTOR);
  const p = await post(db, d, true);
  const rv = await call(db, 'acc_reverse_voucher', p.voucher.id, 'journal', 'posted in error', p.voucher.version, ACTOR, '2026-12-13');
  const original = await call(db, 'acc_ledger_entry', 'native', p.voucher.journal_entry_id);
  assert.equal(original.voucher.approval.valid, true);
  const reversal = await call(db, 'acc_ledger_entry', 'native', rv.voucher.reversal_entry_id);
  assert.equal(reversal.voucher.approval, null, 'the reversal was not approved: nothing is shown as its approval');
  assert.equal(reversal.voucher.original_approval.valid, true);
  assert.deepEqual([reversal.voucher.reversed_by, reversal.voucher.reversal_reason], ['tester@example.invalid', 'posted in error']);
});

test('cost-centre import reads one tenant only', { skip }, async () => {
  const db = await getDb();
  const before = await one(db, "select name from acc_cost_centers where code = '10'");
  await rolledBack(db, async () => {
    for (const [sid, number, name] of [['1', '10', 'Other tenant'], ['99', '9999', 'Other tenant only']]) {
      await db.query("insert into crm_record_mappings (tenant_id, entity_type, source_system, source_record_id, metadata, updated_at) values ('other', 'cost-centers', 'smartlife', $1, $2, now() + interval '1 day')",
        [sid, JSON.stringify({ raw_payload: { id: sid, number, name } })]);
    }
    await call(db, 'acc_import_cost_centers_from_source', ACTOR);
    assert.equal((await one(db, "select name from acc_cost_centers where code = '10'")).name, before.name, 'another tenant never renames a centre');
    assert.equal(await one(db, "select id from acc_cost_centers where code = '9999'"), undefined, 'nor adds one');
  });
});

test('integrity: a source root given a parent and a parent missing from the source fail; a deep chain is not a cycle', { skip }, async () => {
  const db = await getDb();
  await rolledBack(db, async () => {
    await db.query("update acc_chart_of_accounts set parent_id = (select id from acc_chart_of_accounts where account_code = 'A9') where account_code = 'H1'");
    await db.query("insert into acc_source_chart_meta (source_system, account_number, source_account_id, source_parent_id) values ('smartlife', 'R9', 'm9', 'm-missing')");
    const r = await call(db, 'acc_chart_integrity');
    assert.equal(r.source_roots_with_parent, 1);
    assert.ok(r.failures.includes('parent_mismatches') && r.failures.includes('source_parent_not_in_source'));
  });
  await rolledBack(db, async () => {
    let parent = null;
    for (let i = 0; i < 150; i++) parent = (await db.query('insert into acc_chart_of_accounts (account_code, name, parent_id) values ($1, $2, $3) returning id', [`DEEP${i}`, `Deep ${i}`, parent])).rows[0].id;
    const r = await call(db, 'acc_chart_integrity');
    assert.equal(r.in_cycles, 0, '150 levels deep, no cycle');
    assert.ok(r.max_depth >= 150);
  });
});
