'use strict';

/* The ledger core (v32) over the production shape of 2026-12-20 (PGlite, made-up figures):
     - imported history of the fiscal year up to 2026-12-19, with values at more than four decimals whose two sides
       differ by less than one halala (the case that left JE-2026-00001 out of balance before v34);
     - cutover 2026-12-20; the opening posted by acc_post_opening_balance (v18, as replaced by v34) with a named
       rounding account that receives the 0.0001 line;
     - a native journal voucher after the cutover, with a cost centre;
     - an imported entry dated after the cutover (the old system still had it): never counted.
   Proves that the chart, every account statement, balance_at_end and the cost-centre statement count the opening
   once and agree with the native trial balance (acc_native_trial_balance, v18) account by account. v32 redefines
   neither acc_post_journal_by_account nor acc_post_opening_balance: v34's bodies are the ones used here. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, call, ACTOR } = require('./nativeDbTestkit');
const { vouchersDb, save, post } = require('./vouchersTestkit');
const core = require('./ledgerCore');

const skip = !PGlite;
const CUTOVER = '2026-12-20';
const EXTRA_DDL = `
  alter table erp_smartlife_journal_entries add column if not exists entry_datetime timestamptz, add column if not exists branch_id text,
    add column if not exists branch_name text, add column if not exists raw_payload jsonb not null default '{}'::jsonb;
  alter table erp_smartlife_journal_lines add column if not exists branch_id text;
  create table if not exists crm_record_mappings (id uuid primary key default gen_random_uuid(), tenant_id text, entity_type text, source_system text,
    source_record_id text, metadata jsonb, updated_at timestamptz default now());`;

/* Accounts of the kit: T7 cash, T2 receivables, T0 sales, T1 output VAT, E1 rent, E2 fuel (the rounding account),
   Q1 capital. [id, date, type, lines [account, side, value, cost centre]] */
const ENTRIES = [
  ['o26', '2026-01-01', 'open_dailymove', [['T7', 'debit', '1000'], ['Q1', 'credit', '1000']]],
  ['s1', '2026-03-01', 'sales', [['T2', 'debit', '115'], ['T0', 'credit', '100'], ['T1', 'credit', '15']]],
  ['f1', '2026-05-16', 'manual', [['E1', 'debit', '10.00004'], ['T2', 'debit', '10.00004'], ['T7', 'credit', '20.0000801']]],   // sides differ by 0.0000001
  ['c1', '2026-06-01', 'manual', [['E1', 'debit', '40', '1001'], ['T7', 'credit', '40']]],
  ['l1', '2026-12-19', 'manual', [['E1', 'debit', '5'], ['T7', 'credit', '5']]],
  ['x1', '2026-12-21', 'manual', [['T7', 'debit', '999'], ['Q1', 'credit', '999']]],                                                // after the cutover: never counted
];
const num = v => Number(v);
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const acc = async (db, code) => one(db, 'select * from acc_chart_of_accounts where account_code = $1', [code]);

async function cutoverDb() {
  const db = await vouchersDb({ cutover: null });
  await db.exec(EXTRA_DDL);
  await db.exec(read('acc-schema-v21-setup-suggestions.sql'));
  await db.exec(read('acc-schema-v34-ledger-storage-scale.sql'));
  await db.exec(read('acc-schema-v32-ledger-core.sql'));
  await db.exec(read('acc-schema-v37-journal-book-columns.sql'));
  for (const [id, date, type, lines] of ENTRIES) {
    await db.query(`insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, description, fiscal_year, posting_status, entry_seq, branch_id)
                    values ($1, $2, $3, $4, $5, '2026', 'posted', $6, '1')`, [id, `SL-${id}`, date, type, `${type} ${id}`, ENTRIES.findIndex(e => e[0] === id) + 1]);
    for (const [i, [number, side, value, cc]] of lines.entries()) {
      await db.query(`insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name, cost_center_number, cost_center_name, branch_id)
                      values ($1, $2, $3, $4, $5, $6, $7, $8, '1')`, [id, i, side, value, number, `old ${number}`, cc || null, cc ? 'Factory' : null]);
    }
  }
  await call(db, 'acc_cost_center_save', { code: '1001', name: 'Factory', map_history: true, reason: 'centre of the old system' }, ACTOR);
  await db.query('select acc_set_cutover_date($1::date, null, $2)', [CUTOVER, ACTOR]);
  const e2 = (await acc(db, 'E2')).id;
  await call(db, 'acc_set_opening_rounding_account', e2, ACTOR);
  const preview = (await db.query('select acc_opening_balance_preview($1::date) r', [CUTOVER])).rows[0].r;
  db.preview = preview;
  db.opening = (await db.query('select acc_post_opening_balance($1::date, $2::numeric, $3, $4) r', [CUTOVER, preview.totals.expected_total, ACTOR, e2])).rows[0].r;
  /* the first native document after the cutover: a manual journal with a cost centre */
  const cc = (await one(db, "select id from acc_cost_centers where code = '1001'")).id;
  const d = await save(db, { kind: 'journal', voucher_date: '2026-12-21', lines: [
    { account_id: (await acc(db, 'E1')).id, debit: 30, credit: 0, cost_center_id: cc }, { account_id: (await acc(db, 'T7')).id, debit: 0, credit: 30 }] });
  db.voucher = await post(db, d, true);
  return db;
}
let shared = null;
const getDb = () => (shared = shared || cutoverDb());

test('fixture has the production shape: one opening by acc_post_opening_balance with a sub-halala rounding line, balanced; then a native voucher', { skip }, async () => {
  const db = await getDb();
  assert.ok(db.preview.blockers.includes('OPENING_NOT_BALANCED') && db.preview.totals.difference_below_one_halala, 'the old sides differ by less than one halala');
  const entry = await one(db, "select e.* from acc_journal_entries e where e.source_type = 'opening_balance'");
  assert.equal(num(entry.total_debit), num(entry.total_credit));
  const sums = await one(db, 'select sum(debit) d, sum(credit) c, count(*) n from acc_journal_lines where entry_id = $1', [entry.id]);
  assert.equal(num(sums.d), num(sums.c), 'the stored opening balances (v34)');
  const rounding = await one(db, 'select debit, credit from acc_journal_lines where entry_id = $1 and account_id = $2', [entry.id, (await acc(db, 'E2')).id]);
  assert.equal(core.toUnits(rounding.debit) + core.toUnits(rounding.credit), 1, 'one line of 0.0001 on the rounding account');
  assert.equal(db.voucher.voucher.status, 'Posted');
});

test('chart and native trial balance agree account by account after the cutover; the opening is counted once', { skip }, async () => {
  const db = await getDb();
  for (const to of [CUTOVER, '2026-12-21', '2026-12-31']) {
    const chart = await call(db, 'acc_ledger_chart', to, null);
    const tb = (await db.query('select acc_native_trial_balance($1::date, $2::date) r', [CUTOVER, to])).rows[0].r;
    assert.equal(tb.balanced, true);
    const native = Object.fromEntries(tb.rows.map(r => [r.account_code, core.toUnits(r.own_closing)]));
    const mine = Object.fromEntries(chart.accounts.map(a => [a.account_code, core.toUnits(a.own && a.own.balance)]));
    for (const code of new Set([...Object.keys(native), ...Object.keys(mine)])) {
      assert.equal(mine[code] || 0, native[code] || 0, `${code} on ${to}`);
    }
    assert.equal(Object.values(mine).reduce((t, v) => t + v, 0), 0, 'the books balance');
  }
  /* the day before: the imported figures, which the opening restates (to four decimals) */
  const before = await call(db, 'acc_ledger_chart', '2026-12-19', null);
  const opening = (await db.query(`select c.account_code, sum(l.debit - l.credit) b from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
                                   join acc_chart_of_accounts c on c.id = l.account_id where e.source_type = 'opening_balance' group by c.account_code`)).rows;
  for (const r of opening) {
    if (r.account_code === 'E2') continue;   // the rounding line
    const imported = num(before.accounts.find(a => a.account_code === r.account_code).own.balance);
    assert.ok(Math.abs(imported - num(r.b)) < 0.00005, `${r.account_code}: opening ${r.b} restates ${imported}`);
  }
  const t7 = num((await call(db, 'acc_ledger_chart', '2026-12-31', null)).accounts.find(a => a.account_code === 'T7').own.balance);
  assert.equal(t7, 1000 - 20.0001 - 40 - 5 - 30, 'opening 934.9999 then the native 30; the imported 999 after the cutover is not counted');
});

test('every account statement closes on balance_at_end and on the chart, across the cutover, with the opening once', { skip }, async () => {
  const db = await getDb();
  const chart = await call(db, 'acc_ledger_chart', '2026-12-31', null);
  for (const a of chart.accounts) {
    for (const [from, to] of [['2026-01-01', '2026-12-31'], ['2026-12-01', '2026-12-31'], [CUTOVER, '2026-12-31'], ['2026-12-21', '2026-12-31'], ['2026-06-01', '2026-12-19']]) {
      const s = await call(db, 'acc_ledger_account_statement', a.account_code, from, to, null, null);
      assert.equal(core.toUnits(s.closing), core.toUnits(s.balance_at_end), `${a.account_code} ${from}..${to}`);
      if (to === '2026-12-31') assert.equal(core.toUnits(s.closing), core.toUnits(a.own ? a.own.balance : 0) + (a.is_postable ? 0 : 0), `${a.account_code} ${from}..${to} = chart`);
    }
  }
  const t7 = await call(db, 'acc_ledger_account_statement', 'T7', '2026-01-01', '2026-12-31', null, null);
  const resets = t7.rows.filter(r => r.reset);
  assert.deepEqual(resets.map(r => [r.entry_date, r.src, r.entry_kind]), [[CUTOVER, 'native', 'opening_balance']], 'the cutover opening is one restating row');
  assert.equal(t7.rows.some(r => r.src === 'imported' && r.entry_date >= CUTOVER), false, 'no imported line from the cutover on');
  const fromCut = await call(db, 'acc_ledger_account_statement', 'T7', CUTOVER, '2026-12-31', null, null);
  assert.deepEqual([fromCut.opening_from_year_entry, num(fromCut.opening), fromCut.rows.length, num(fromCut.closing)], [true, 934.9999, 1, 904.9999]);
});

test('cost-centre statement: imported and native lines, the opening never; assigned + unassigned reconcile to the ledger', { skip }, async () => {
  const db = await getDb();
  const s = await call(db, 'acc_cost_center_statement', '1001', '2026-01-01', '2026-12-31', null, true);
  assert.deepEqual(s.rows.map(r => [r.entry_date, r.src, num(r.expense)]), [['2026-06-01', 'imported', 40], ['2026-12-21', 'native', 30]]);
  assert.equal(num(s.totals.expenses), 70);
  for (const [src, r] of Object.entries(s.reconciliation)) assert.equal(r.reconciles, true, src);
  assert.equal(num(s.reconciliation.native.assigned_debit), 30, 'the native rent line carries its centre');
  assert.equal(s.native_without_cost_center.lines, 0, 'the opening is not a cost-centre line and is never reported as unassigned');
});

/* ---- review of 1a19afa: nothing posted disappears from the journal book ---- */

test('journal book lists a reversed opening, its reversal and imported entries after the cutover, marked as not counted; balances unchanged', { skip }, async () => {
  const db = await getDb();
  const book = async src => call(db, 'acc_ledger_entry_list', '2026-01-01', '2026-12-31', null, src, 500, 0);
  const imported = (await book(null)).rows.find(r => r.entry_key === 'x1');
  assert.deepEqual([imported.grp, imported.counted], ['imported_after_cutover', false], 'listed, never counted');
  /* v37: every row says its branch and Auto/Manual, and carries its own account lines */
  assert.ok(['auto', 'manual'].includes(imported.mode) && Array.isArray(imported.accounts) && imported.accounts.length > 0, 'mode and account lines present');
  assert.equal(imported.branch_id, '1');
  assert.deepEqual(Object.keys(imported.accounts[0]).sort(), ['account_code', 'credit', 'debit', 'name', 'name_ar']);
  const nativeOpening = (await book('native')).rows.find(r => r.entry_kind === 'opening_balance');
  assert.equal(nativeOpening.mode, 'manual');
  const x1 = await call(db, 'acc_ledger_entry', 'imported', 'x1');
  assert.deepEqual([x1.entry.counted, x1.entry.not_counted_reason], [false, 'imported_after_cutover']);
  await db.exec('begin');
  try {
    const before = Object.fromEntries((await call(db, 'acc_ledger_chart', '2026-12-31', null)).accounts.map(a => [a.account_code, core.toUnits(a.own && a.own.balance)]));
    const first = (await db.query("select id, journal_number from acc_journal_entries where source_type = 'opening_balance'")).rows[0];
    await db.query('select acc_reverse_opening_balance($1, $2)', ['figures corrected by the accountant', ACTOR]);
    const preview = (await db.query('select acc_opening_balance_preview($1::date) r', [CUTOVER])).rows[0].r;
    await db.query('select acc_post_opening_balance($1::date, $2::numeric, $3, $4)', [CUTOVER, preview.totals.expected_total, ACTOR, (await acc(db, 'E2')).id]);
    const all = (await book('native')).rows;
    const openings = all.filter(r => ['opening_balance', 'opening_balance_reversal'].includes(r.entry_kind));
    assert.equal(openings.length, 3, 'the first opening, its reversal and the new opening are all listed');
    assert.deepEqual(openings.filter(r => !r.counted).map(r => r.grp).sort(), ['reversed_opening', 'reversed_opening']);
    assert.ok(all.some(r => r.entry_key === first.id && r.entry_no === first.journal_number && !r.counted), 'the first opening keeps its number in the book');
    const numbers = all.map(r => r.entry_no).filter(Boolean).sort();
    assert.equal(new Set(numbers).size, numbers.length);
    const notCounted = await book('not_counted');
    assert.deepEqual([notCounted.groups.reversed_opening, notCounted.groups.imported_after_cutover], [2, 1]);
    const view = await call(db, 'acc_ledger_entry', 'native', first.id);
    assert.deepEqual([view.entry.counted, view.entry.not_counted_reason], [false, 'reversed_opening']);
    /* balances: the opening in force only, so nothing moves and the native trial balance still agrees */
    const after = Object.fromEntries((await call(db, 'acc_ledger_chart', '2026-12-31', null)).accounts.map(a => [a.account_code, core.toUnits(a.own && a.own.balance)]));
    assert.deepEqual(after, before);
    const tb = (await db.query('select acc_native_trial_balance($1::date, $2::date) r', [CUTOVER, '2026-12-31'])).rows[0].r;
    for (const r of tb.rows) assert.equal(after[r.account_code] || 0, core.toUnits(r.own_closing), r.account_code);
  } finally { await db.exec('rollback'); }
});
