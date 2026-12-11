'use strict';

/* Setup suggestions (migration v21) against a real in-process Postgres (PGlite), on top of v18: SmartLife's own chart
   metadata as evidence, account-type suggestions and their acceptance, posting-account evidence, the explicit account
   creation, the rounding-account choice and the open decisions. Every account, entry and figure here is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, call, rejects, n, ACTOR } = require('./nativeDbTestkit');
const advice = require('./accountingSetupAdvice');

const skip = !PGlite;
const V18 = 'acc-schema-v18-accounting-setup.sql';
const V21 = 'acc-schema-v21-setup-suggestions.sql';

/* Stand-ins for the ledger copy, with the columns v18 and v21 read. */
const LEDGER_DDL = `
  create table erp_smartlife_account_balances (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', external_id text not null, account_number text, account_name text, balance numeric,
    raw_payload jsonb, last_synced_at timestamptz);
  create table erp_smartlife_journal_entries (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, entry_number text, entry_date date, entry_type text, description text,
    fiscal_year text, posting_status text, last_synced_at timestamptz not null default now());
  create table erp_smartlife_journal_lines (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, line_index integer not null, side text not null,
    value numeric not null default 0, account_id text, account_number text, account_name text);`;

/* number, name, SmartLife section (null = SmartLife states nothing for it). Headings: 1, 11, 12, 13, 14, 2, 21, 22, 23, 3, 4, 5, 6, 9. */
const ACCOUNTS = [
  ['1', 'Assets', 'Assets'], ['11', 'Cash and banks', 'Assets'], ['1101', 'Cash box', 'Assets'], ['1102', 'Bank', 'Assets'],
  ['12', 'Customers', 'Assets'], ['1201', 'Customer A', 'Assets'], ['1202', 'Customer B', 'Assets'], ['1203', 'Customer C', 'Assets'],
  ['13', 'Stock', 'Assets'], ['1301', 'Stock main', 'Assets'], ['1302', 'Stock transit', 'Assets'], ['14', 'Purchase tax', 'Assets'], ['1401', 'VAT paid', 'Assets'],
  ['2', 'Liabilities', 'Liabilities'], ['21', 'Suppliers', 'Liabilities'], ['2101', 'Supplier A', 'Liabilities'], ['2102', 'Supplier B', 'Liabilities'],
  ['22', 'Sales tax', 'Liabilities'], ['2201', 'VAT charged', 'Liabilities'], ['23', 'Owners', 'Liabilities'], ['2301', 'Capital', 'Liabilities'],
  ['3', 'Cost of goods', 'Cost of goods sold'], ['3101', 'Purchases', 'Cost of goods sold'],
  ['4', 'Sales', 'Net Sales'], ['4101', 'Sales revenue', 'Net Sales'],
  ['5', 'Expenses', 'Expenses'], ['5101', 'Rent', 'Expenses'],
  ['6', 'Other income', 'Income'], ['6101', 'Interest', 'Income'], ['6102', 'Sundry income', null],
  ['9', 'Unclassified', null], ['9101', 'Suspense', null],
];
const META = ACCOUNTS.filter(a => a[2]).map(([number, , section], i) => ({ account_number: number, source_account_id: String(700 + i), source_type_name: section,
  source_nature: ['Assets', 'Cost of goods sold', 'Expenses'].includes(section) ? 'debit' : 'credit' }));

/* id, date, type, status, description, lines. The 2026 opening balances on its own; "uneven" carries the kind of
   sub-halala difference a ledger stored to four decimals can hold; d1 and d2 are drafts. */
const ENTRIES = [
  ['o26', '2026-01-01', 'open_dailymove', 'posted', 'Opening 2026', [['1101', 'debit', 1000], ['2301', 'credit', 1000]]],
  ['s1', '2026-02-01', 'sales', 'posted', 'Invoice 1', [['1201', 'debit', 115], ['4101', 'credit', 100], ['2201', 'credit', 15]]],
  ['s2', '2026-02-02', 'sales', null, 'Invoice 2', [['1202', 'debit', 230], ['4101', 'credit', 200], ['2201', 'credit', 30]]],
  ['s3', '2026-02-03', 'sales', 'posted', 'Invoice 3', [['1201', 'debit', '57.5'], ['4101', 'credit', 50], ['2201', 'credit', '7.5']]],
  ['p1', '2026-03-01', 'purchases', 'posted', 'Bill 1', [['1301', 'debit', 400], ['1401', 'debit', 60], ['2101', 'credit', 460]]],
  ['p2', '2026-03-02', 'purchases', 'posted', 'Bill 2', [['1301', 'debit', 200], ['1401', 'debit', 30], ['2102', 'credit', 230]]],
  ['r1', '2026-03-05', 'catch_receipt', 'posted', 'Receipt 1', [['1101', 'debit', 115], ['1201', 'credit', 115]]],
  ['m1', '2026-04-01', 'manual', 'posted', 'Rent', [['5101', 'debit', '80.004'], ['1102', 'credit', '80.004']]],
  ['uneven', '2026-04-02', 'manual', 'posted', 'Stored to four decimals', [['5101', 'debit', '10.0051'], ['1102', 'credit', '10.0049']]],
  ['d1', '2026-04-10', 'manual', 'unposted', 'Draft one', [['5101', 'debit', 500], ['1101', 'credit', 500]]],
  ['d2', '2026-05-11', 'sales', 'unposted', 'Draft two', [['1203', 'debit', '99.75'], ['4101', 'credit', '99.75']]],
  ['m2', '2026-06-20', 'manual', 'posted', 'Last entry', [['5101', 'debit', 20], ['1101', 'credit', 20]]],
];

async function db0() {
  const db = await freshDb({ noAccounts: true });
  await db.exec(LEDGER_DDL);
  await db.exec(read(V18));
  await db.exec(read(V21));
  for (const [i, [number, name]] of ACCOUNTS.entries()) {
    await db.query('insert into erp_smartlife_account_balances (external_id, account_number, account_name, raw_payload) values ($1, $2, $3, $4)',
      [String(700 + i), number, name, JSON.stringify({ id: String(700 + i), account_number: number, account_name: name })]);
  }
  for (const [id, date, type, status, description, lines] of ENTRIES) {
    await db.query('insert into erp_smartlife_journal_entries (entry_id, entry_number, entry_date, entry_type, description, fiscal_year, posting_status) values ($1, $2, $3, $4, $5, $6, $7)',
      [id, `N-${id}`, date, type, description, date.slice(0, 4), status]);
    for (const [i, [number, side, value]] of lines.entries()) {
      await db.query('insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name) values ($1, $2, $3, $4, $5, $6)', [id, i, side, value, number, `n${number}`]);
    }
  }
  await call(db, 'acc_import_chart_from_source', ACTOR);
  return db;
}
const withMeta = async () => { const db = await db0(); await call(db, 'acc_load_source_chart_meta', META, ACTOR); return db; };
const account = async (db, code) => (await db.query('select * from acc_chart_of_accounts where account_code = $1', [code])).rows[0];
const idOf = async (db, code) => (await account(db, code)).id;
const suggestions = db => call(db, 'acc_account_type_suggestions');
const byCode = s => Object.fromEntries(s.rows.map(r => [r.account_code, r]));
const audit = async (db, action) => (await db.query('select * from acc_setup_audit where action = $1 order by id', [action])).rows;
const typesOf = async db => Object.fromEntries((await db.query('select account_code c, account_type t from acc_chart_of_accounts')).rows.map(r => [r.c, r.t]));
/* Every account typed the way the made-up company's accountant would (owners' accounts are equity). */
async function typed(db) {
  for (const [code, type] of [['1', 'Asset'], ['2', 'Liability'], ['3', 'Expense'], ['4', 'Revenue'], ['5', 'Expense'], ['6', 'Revenue'], ['9', 'Expense']]) {
    if (code === '2') await call(db, 'acc_update_account', await idOf(db, '23'), { account_type: 'Equity', apply_type_to_untyped_descendants: true }, ACTOR);
    await call(db, 'acc_update_account', await idOf(db, code), { account_type: type, apply_type_to_untyped_descendants: true }, ACTOR);
  }
  return db;
}

test('v21 applies twice; nothing it adds runs as its definer; the reading functions are declared read-only', { skip }, async () => {
  const db = await db0();
  await db.exec(read(V21));
  const fns = (await db.query(`select proname, prosecdef, provolatile from pg_proc where proname = any ($1)`, [[
    'acc_source_type_candidates', 'acc_load_source_chart_meta', 'acc_account_type_suggestions', 'acc_apply_account_types', 'acc_accept_certain_types',
    'acc_posting_account_recommendations', 'acc_posting_heading_accounts', 'acc_create_account', 'acc_set_opening_rounding_account', 'acc_setup_decisions']])).rows;
  assert.equal(fns.length, 10, 'one definition of each function');
  assert.ok(fns.every(f => f.prosecdef === false), 'no SECURITY DEFINER');
  const volatility = Object.fromEntries(fns.map(f => [f.proname, f.provolatile]));
  assert.deepEqual(['acc_account_type_suggestions', 'acc_posting_account_recommendations', 'acc_posting_heading_accounts', 'acc_setup_decisions'].map(f => volatility[f]), ['s', 's', 's', 's']);
  assert.equal((await db.query("select relrowsecurity r from pg_class where relname = 'acc_source_chart_meta'")).rows[0].r, true);
  assert.equal(/security\s+definer/i.test(read(V21).replace(/--.*$/gm, '')), false);
  assert.equal((read(V21).match(/^begin;\r?$/gm) || []).length, 1);
  assert.equal((read(V21).match(/^commit;\r?$/gm) || []).length, 1);
});

test('a SmartLife section maps to the same type v18 calls certain, and "Liabilities" stays open between two', { skip }, async () => {
  const db = await db0();
  const rows = (await db.query(`select s, acc_source_type_candidates(s) c, acc_certain_account_type(s) t
                                  from unnest(array['Assets','assets ','Liabilities','Cost of goods sold','Net Sales','Expenses','Income','Equity','',null]) s`)).rows;
  for (const row of rows) {
    if (row.t) assert.deepEqual(row.c, [row.t], `${row.s}: one type, the one v18 sets`);
    else if (row.s === 'Liabilities') assert.deepEqual(row.c, ['Liability', 'Equity']);
    else assert.equal(row.c, null, `${row.s}: not a SmartLife section`);
  }
});

test('without any evidence nothing is suggested, and it says so', { skip }, async () => {
  const db = await db0();
  const s = await suggestions(db);
  assert.deepEqual([s.summary.accounts, s.summary.typed, s.summary.untyped, s.summary.certain, s.summary.review, s.summary.no_evidence, s.summary.source_metadata_rows], [32, 0, 32, 0, 0, 32, 0]);
  assert.ok(s.rows.every(r => r.suggested_type === null && r.confidence === null && r.basis === 'no_evidence' && /No evidence/.test(r.basis_text)));
});

test('loading SmartLife\'s chart metadata: stored as evidence, repeatable, refused when it is not that', { skip }, async () => {
  const db = await db0();
  const first = await call(db, 'acc_load_source_chart_meta', META, ACTOR);
  assert.deepEqual([first.received, first.added, first.updated, first.unchanged, first.stored, first.in_chart, first.chart_accounts_without_metadata], [29, 29, 0, 0, 29, 29, 3]);
  const again = await call(db, 'acc_load_source_chart_meta', META, ACTOR);
  assert.deepEqual([again.added, again.updated, again.unchanged], [0, 0, 29]);
  const changed = await call(db, 'acc_load_source_chart_meta', [{ ...META[0], source_parent_id: '5' }], ACTOR);
  assert.deepEqual([changed.added, changed.updated, changed.stored], [0, 1, 29]);
  assert.equal((await audit(db, 'load_source_metadata')).length, 2, 'audited when something changed, not on the repeat');
  assert.equal((await audit(db, 'load_source_metadata'))[0].actor, ACTOR);
  await rejects(call(db, 'acc_load_source_chart_meta', [{ account_number: '1', source_type_name: 'Equity' }], ACTOR), 'SOURCE_META_INVALID');
  await rejects(call(db, 'acc_load_source_chart_meta', [{ source_type_name: 'Assets' }], ACTOR), 'SOURCE_META_INVALID');
  await rejects(call(db, 'acc_load_source_chart_meta', [{ account_number: '1', source_nature: 'left' }], ACTOR), 'SOURCE_META_INVALID');
  await rejects(call(db, 'acc_load_source_chart_meta', [{ account_number: '1' }, { account_number: '1' }], ACTOR), 'SOURCE_META_DUPLICATE');
  await rejects(call(db, 'acc_load_source_chart_meta', [], ACTOR), 'SOURCE_META_INVALID');
  await rejects(db.query(`select acc_load_source_chart_meta('{"rows": 1}'::jsonb, null)`), 'SOURCE_META_INVALID');
  /* Evidence only: the chart itself is untouched. */
  assert.ok(Object.values(await typesOf(db)).every(t => t === null), 'loading the metadata set no type');
  assert.equal(await n(db, 'select count(*) n from acc_chart_of_accounts where source_account_type is not null'), 0);
});

test('suggestions: certain where SmartLife states it, review for Liabilities and for the numbering, nothing without evidence', { skip }, async () => {
  const db = await withMeta();
  const before = await n(db, 'select count(*) n from acc_setup_audit');
  const s = await suggestions(db);
  const row = byCode(s);
  assert.deepEqual([s.summary.untyped, s.summary.certain, s.summary.review, s.summary.no_evidence, s.summary.accounts_with_source_section], [32, 21, 9, 2, 29]);
  assert.deepEqual([row['1101'].suggested_type, row['1101'].confidence, row['1101'].basis, row['1101'].source_section, row['1101'].source_nature], ['Asset', 'certain', 'source_states_type', 'Assets', 'debit']);
  assert.match(row['1101'].basis_text, /SmartLife files this account under "Assets", which is Asset here\./);
  assert.deepEqual([row['3101'].suggested_type, row['4101'].suggested_type, row['5101'].suggested_type, row['6101'].suggested_type], ['Expense', 'Revenue', 'Expense', 'Revenue']);
  assert.deepEqual([row['2301'].suggested_type, row['2301'].confidence, row['2301'].basis, row['2301'].alternatives], ['Liability', 'review', 'source_states_liabilities', ['Equity']]);
  assert.match(row['2301'].basis_text, /liability or equity: the accountant decides/);
  assert.deepEqual([row['6102'].suggested_type, row['6102'].confidence, row['6102'].basis, row['6102'].digit_accounts, row['6102'].digit_section], ['Revenue', 'review', 'number_structure', 2, 'Income']);
  assert.match(row['6102'].basis_text, /All 2 accounts whose number starts with 6 .* are under "Income"/);
  assert.deepEqual([row['9101'].suggested_type, row['9101'].confidence, row['9101'].basis], [null, null, 'no_evidence']);
  const groups = Object.fromEntries(s.groups.map(g => [g.account_code, [g.untyped, g.certain, g.review, g.no_evidence]]));
  assert.deepEqual(groups, { 1: [13, 13, 0, 0], 2: [8, 0, 8, 0], 3: [2, 2, 0, 0], 4: [2, 2, 0, 0], 5: [2, 2, 0, 0], 6: [3, 2, 1, 0], 9: [2, 0, 0, 2] });
  /* Reading is all that happened: suggestions never apply themselves. */
  for (let i = 0; i < 3; i++) await suggestions(db);
  await call(db, 'acc_posting_account_recommendations');
  await call(db, 'acc_setup_decisions', null);
  await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.ok(Object.values(await typesOf(db)).every(t => t === null), 'no account got a type by being read, or by a later chart import');
  assert.equal(await n(db, 'select count(*) n from acc_setup_audit'), before + 1, 'the only new audit row is the chart import');
});

test('the numbering is used only while SmartLife\'s own sections show no exception for that digit', { skip }, async () => {
  const db = await withMeta();
  await call(db, 'acc_load_source_chart_meta', [{ account_number: '6101', source_type_name: 'Expenses' }], ACTOR);
  const row = byCode(await suggestions(db));
  assert.deepEqual([row['6102'].suggested_type, row['6102'].basis], [null, 'no_evidence'], 'digit 6 now holds two sections: nothing is inferred from it');
  assert.deepEqual([row['6101'].suggested_type, row['6101'].confidence], ['Expense', 'certain'], 'an account\'s own section still stands');
});

test('accepting writes the type and one audit row with the basis; overruling and deciding without a suggestion are recorded as such', { skip }, async () => {
  const db = await withMeta();
  const ids = { cash: await idOf(db, '1101'), capital: await idOf(db, '2301'), unclassified: await idOf(db, '9'), rent: await idOf(db, '5101') };
  const done = await call(db, 'acc_apply_account_types', [
    { account_id: ids.cash, account_type: 'Asset' }, { account_id: ids.capital, account_type: 'Equity' }, { account_id: ids.unclassified, account_type: 'Expense' }], ACTOR);
  assert.deepEqual([done.applied, done.accepted, done.overruled, done.set_without_suggestion, done.without_type], [3, 1, 1, 1, 29]);
  const cash = await account(db, '1101');
  assert.deepEqual([cash.account_type, cash.local_edits], ['Asset', ['account_type']]);
  const [accepted] = await audit(db, 'accept_type_suggestion');
  assert.deepEqual([accepted.area, accepted.ref, accepted.actor, accepted.detail.account_code, accepted.detail.chosen_type, accepted.detail.suggested_type, accepted.detail.confidence, accepted.detail.basis],
    ['chart', ids.cash, ACTOR, '1101', 'Asset', 'Asset', 'certain', 'source_states_type']);
  assert.match(accepted.detail.basis_text, /SmartLife files this account under "Assets"/);
  assert.ok(accepted.at, 'when');
  const [overruled] = await audit(db, 'overrule_type_suggestion');
  assert.deepEqual([overruled.detail.account_code, overruled.detail.chosen_type, overruled.detail.suggested_type, overruled.detail.confidence, overruled.detail.alternatives], ['2301', 'Equity', 'Liability', 'review', ['Equity']]);
  const [plain] = await audit(db, 'set_type_without_suggestion');
  assert.deepEqual([plain.detail.account_code, plain.detail.chosen_type, plain.detail.suggested_type, plain.detail.basis], ['9', 'Expense', null, 'no_evidence']);
  assert.equal((await account(db, '2301')).account_type, 'Equity');

  /* A person's decision on the account above now covers the account below. */
  const row = byCode(await suggestions(db));
  assert.deepEqual([row['9101'].suggested_type, row['9101'].confidence, row['9101'].basis, row['9101'].ancestor_code], ['Expense', 'certain', 'ancestor_typed_by_person', '9']);
  assert.equal(row['1101'], undefined, 'a typed account is no longer in the list');

  /* All or nothing, and only for accounts that still have no type. */
  await rejects(call(db, 'acc_apply_account_types', [{ account_id: ids.rent, account_type: 'Expense' }, { account_id: ids.cash, account_type: 'Asset' }], ACTOR), 'ACCOUNT_ALREADY_TYPED');
  assert.equal((await account(db, '5101')).account_type, null, 'the valid half of a refused request was not applied');
  await rejects(call(db, 'acc_apply_account_types', [{ account_id: ids.rent, account_type: 'Money' }], ACTOR), 'INVALID_ACCOUNT_TYPE');
  await rejects(call(db, 'acc_apply_account_types', [{ account_id: '00000000-0000-4000-8000-00000000dead', account_type: 'Asset' }], ACTOR), 'ACCOUNT_NOT_FOUND');
  await rejects(call(db, 'acc_apply_account_types', [], ACTOR), 'INVALID_PATCH');
  await rejects(call(db, 'acc_apply_account_types', [{ account_id: 'x', account_type: 'Asset' }], ACTOR), 'INVALID_PATCH');
  assert.equal(await n(db, "select count(*) n from acc_setup_audit where action like '%type%suggestion'"), 3);
});

test('an account above typed by a person: certain when SmartLife agrees, review when it does not; typed otherwise: review', { skip }, async () => {
  const db = await withMeta();
  await call(db, 'acc_update_account', await idOf(db, '23'), { account_type: 'Equity' }, ACTOR);        // SmartLife: Liabilities, which can be equity
  await call(db, 'acc_update_account', await idOf(db, '12'), { account_type: 'Liability' }, ACTOR);     // SmartLife: Assets
  await db.query("update acc_chart_of_accounts set account_type = 'Expense' where account_code = '9'");  // typed, but not by a person here
  const row = byCode(await suggestions(db));
  assert.deepEqual([row['2301'].suggested_type, row['2301'].confidence, row['2301'].basis, row['2301'].ancestor_code], ['Equity', 'certain', 'ancestor_typed_by_person', '23']);
  assert.deepEqual([row['1201'].suggested_type, row['1201'].confidence, row['1201'].basis, row['1201'].alternatives], ['Liability', 'review', 'ancestor_conflicts_with_source', ['Asset']]);
  assert.match(row['1201'].basis_text, /given the type Liability by a person here, but SmartLife files this account under "Assets"/);
  assert.deepEqual([row['9101'].suggested_type, row['9101'].confidence, row['9101'].basis], ['Expense', 'review', 'ancestor_typed']);
  assert.deepEqual([row['2101'].suggested_type, row['2101'].confidence, row['2101'].basis], ['Liability', 'review', 'source_states_liabilities'], 'the other branches of 2 are not covered by 23');
});

test('accept all certain under a heading: only that branch, only the certain ones, each audited', { skip }, async () => {
  const db = await withMeta();
  const under1 = await call(db, 'acc_accept_certain_types', await idOf(db, '1'), ACTOR);
  assert.deepEqual([under1.applied, under1.accepted, under1.overruled, under1.left_for_review, under1.heading, under1.without_type], [13, 13, 0, 0, '1', 19]);
  const types = await typesOf(db);
  assert.ok(ACCOUNTS.filter(a => a[0].startsWith('1')).every(a => types[a[0]] === 'Asset'));
  assert.ok(ACCOUNTS.filter(a => !a[0].startsWith('1')).every(a => types[a[0]] === null), 'nothing outside the heading changed');
  const rows = await audit(db, 'accept_type_suggestion');
  assert.equal(rows.length, 13);
  assert.ok(rows.every(r => r.actor === ACTOR && r.detail.batch === 'certain_under:1' && r.detail.confidence === 'certain' && r.detail.basis_text));
  /* Liabilities are 'review': the bulk action leaves every one of them. */
  const under2 = await call(db, 'acc_accept_certain_types', await idOf(db, '2'), ACTOR);
  assert.deepEqual([under2.applied, under2.left_for_review], [0, 8]);
  /* Once the accountant has decided the headings, the accounts below are covered and can be accepted together. */
  await call(db, 'acc_apply_account_types', [{ account_id: await idOf(db, '23'), account_type: 'Equity' }, { account_id: await idOf(db, '2'), account_type: 'Liability' }], ACTOR);
  const after = await call(db, 'acc_accept_certain_types', await idOf(db, '2'), ACTOR);
  assert.deepEqual([after.applied, after.left_for_review], [6, 0]);
  const now = await typesOf(db);
  assert.deepEqual([now['2301'], now['2101'], now['2201'], now['21']], ['Equity', 'Liability', 'Liability', 'Liability']);
  await rejects(call(db, 'acc_accept_certain_types', '00000000-0000-4000-8000-00000000dead', ACTOR), 'ACCOUNT_NOT_FOUND');
  const again = await call(db, 'acc_accept_certain_types', await idOf(db, '1'), ACTOR);
  assert.equal(again.applied, 0, 'nothing left to accept there');
});

test('posting-account evidence: one account is recommended only when the evidence leaves exactly one', { skip }, async () => {
  const db = await withMeta();
  const keyed = r => Object.fromEntries(r.keys.map(k => [k.key, k]));
  /* Before the accounts have types nothing can be told apart, and it says so. */
  let rec = keyed(await call(db, 'acc_posting_account_recommendations'));
  assert.deepEqual(Object.values(rec).map(k => k.reason), Array(9).fill('types_missing'));
  assert.ok(Object.values(rec).every(k => k.recommended_account_id === null && k.valid_candidates === 0));

  await typed(db);
  const full = await call(db, 'acc_posting_account_recommendations');
  rec = keyed(full);
  assert.equal(full.balance_date, '2026-06-20', 'no cutover date: balances as of the last entry of the ledger copy');
  const id = Object.fromEntries(await Promise.all(['4101', '2201', '1101', '12', '21', '13', '14', '1201', '1301'].map(async code => [code, await idOf(db, code)])));
  assert.deepEqual([rec.sales.reason, rec.sales.recommended_account_id, rec.sales.evidence_entries, rec.sales.evidence_lines, rec.sales.evidence_accounts], ['sole_account', id['4101'], 3, 3, 1]);
  assert.deepEqual([rec.output_vat.reason, rec.output_vat.recommended_account_id], ['sole_account', id['2201']]);
  /* One account per customer under one heading: the evidence does not single one out. */
  assert.deepEqual([rec.receivables.reason, rec.receivables.recommended_account_id, rec.receivables.evidence_accounts, rec.receivables.evidence_headings], ['several_accounts', null, 2, 1]);
  const customers = rec.receivables.groups[0];
  assert.deepEqual([customers.heading.account_code, customers.heading.is_postable, customers.evidence_accounts, customers.postable_children, customers.evidence_lines], ['12', false, 2, 3, 3]);
  assert.deepEqual(customers.accounts.map(a => [a.account_code, a.evidence_lines, a.ledger_lines, Number(a.balance)]), [['1201', 2, 3, 57.5], ['1202', 1, 1, 230]]);
  assert.deepEqual([rec.payables.reason, rec.payables.groups[0].heading.account_code, rec.payables.groups[0].accounts.map(a => a.account_code)], ['several_accounts', '21', ['2101', '2102']]);
  /* Purchases, input VAT and inventory read the same lines: two accounts under two headings, none singled out. */
  for (const key of ['purchases', 'input_vat', 'inventory']) {
    assert.deepEqual([rec[key].reason, rec[key].recommended_account_id, rec[key].groups.map(g => g.heading.account_code).sort()], ['several_accounts', null, ['13', '14']], key);
  }
  /* Cash and bank both point at the one account receipts went to; it cannot serve both, so neither is recommended. */
  assert.deepEqual([rec.cash.reason, rec.cash.other_keys, rec.cash.recommended_account_id, rec.bank.reason, rec.bank.other_keys], ['same_account_for_other_key', 'bank', null, 'same_account_for_other_key', 'cash']);

  /* The drafts are not evidence: 1203 was used only by an unposted entry. */
  assert.ok(!customers.accounts.some(a => a.account_code === '1203'));

  /* Every postable account below a heading, on request. */
  const below = await call(db, 'acc_posting_heading_accounts', id['12']);
  assert.deepEqual([below.heading.account_code, below.accounts.map(a => [a.account_code, a.ledger_lines, Number(a.balance)])], ['12', [['1201', 3, 57.5], ['1202', 1, 230], ['1203', 0, 0]]]);
  await rejects(call(db, 'acc_posting_heading_accounts', '00000000-0000-4000-8000-00000000dead'), 'ACCOUNT_NOT_FOUND');

  /* Reading recommended nothing into being: no mapping exists, and a heading is still refused. */
  assert.equal(await n(db, 'select count(*) n from acc_posting_accounts'), 0);
  await rejects(call(db, 'acc_set_posting_account', 'receivables', id['12'], ACTOR), 'ACCOUNT_NOT_POSTABLE');
  await rejects(call(db, 'acc_set_posting_account', 'inventory', id['13'], ACTOR), 'ACCOUNT_NOT_POSTABLE');

  /* What a person maps is then reported as mapped, and an account in use elsewhere is not offered again. */
  await call(db, 'acc_set_posting_account', 'sales', id['4101'], ACTOR);
  await call(db, 'acc_set_posting_account', 'cash', id['1101'], ACTOR);
  rec = keyed(await call(db, 'acc_posting_account_recommendations'));
  assert.deepEqual([rec.sales.reason, rec.sales.mapped_account_id, rec.sales.recommended_account_id], ['already_mapped', id['4101'], null]);
  assert.deepEqual([rec.cash.reason, rec.bank.reason, rec.bank.other_keys, rec.bank.recommended_account_id], ['already_mapped', 'account_mapped_to_other_key', 'cash', null]);
  assert.deepEqual(rec.bank.groups[0].accounts[0].mapped_keys, ['cash']);
});

test('a key whose document type has no entries says there is no evidence', { skip }, async () => {
  const db = await withMeta();
  await typed(db);
  await db.query("delete from erp_smartlife_journal_lines where entry_id = 'r1'");
  const rec = Object.fromEntries((await call(db, 'acc_posting_account_recommendations')).keys.map(k => [k.key, k]));
  assert.deepEqual([rec.cash.reason, rec.cash.evidence_accounts, rec.cash.groups, rec.cash.recommended_account_id], ['no_evidence', 0, [], null]);
  assert.ok(rec.cash.valid_candidates > 0, 'the valid candidates are still counted, so the picker stays usable');
});

test('a dedicated account is created only when asked for, audited, and mapped by nobody', { skip }, async () => {
  const db = await withMeta();
  await typed(db);
  const heading = await account(db, '12');
  const before = await n(db, 'select count(*) n from acc_chart_of_accounts');
  await call(db, 'acc_posting_account_recommendations');
  await call(db, 'acc_posting_heading_accounts', heading.id);
  assert.equal(await n(db, 'select count(*) n from acc_chart_of_accounts'), before, 'reading the evidence created nothing');

  const made = (await call(db, 'acc_create_account', { account_code: '1299', name: 'Receivables control', name_ar: 'حساب مراقبة العملاء', parent_id: heading.id }, ACTOR)).account;
  assert.deepEqual([made.account_code, made.parent_id, made.account_type, made.is_postable, made.is_active, made.source_system], ['1299', heading.id, 'Asset', true, true, null]);
  const [row] = await audit(db, 'create');
  assert.deepEqual([row.area, row.ref, row.actor, row.detail.account_code, row.detail.parent_code, row.detail.type_from_parent], ['chart', made.id, ACTOR, '1299', '12', true]);
  assert.equal(await n(db, 'select count(*) n from acc_posting_accounts'), 0, 'creating an account maps nothing');
  await call(db, 'acc_set_posting_account', 'receivables', made.id, ACTOR);   // the separate, explicit step

  await rejects(call(db, 'acc_create_account', { account_code: '1299', name: 'Again' }, ACTOR), 'ACCOUNT_CODE_EXISTS');
  await rejects(call(db, 'acc_create_account', { account_code: ' ', name: 'No number' }, ACTOR), 'ACCOUNT_CODE_INVALID');
  await rejects(call(db, 'acc_create_account', { account_code: '12 99', name: 'Space' }, ACTOR), 'ACCOUNT_CODE_INVALID');
  await rejects(call(db, 'acc_create_account', { account_code: '1298' }, ACTOR), 'ACCOUNT_NAME_REQUIRED');
  await rejects(call(db, 'acc_create_account', { account_code: '1298', name: 'x', account_type: 'Money' }, ACTOR), 'INVALID_ACCOUNT_TYPE');
  await rejects(call(db, 'acc_create_account', { account_code: '1298', name: 'x', parent_id: '00000000-0000-4000-8000-00000000dead' }, ACTOR), 'PARENT_NOT_FOUND');
  const loose = (await call(db, 'acc_create_account', { account_code: '8001', name: 'No parent, no type' }, ACTOR)).account;
  assert.deepEqual([loose.parent_id, loose.account_type, loose.local_edits], [null, null, []]);
  /* A later chart import leaves an account created here alone. */
  await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.deepEqual([(await account(db, '1299')).name, (await account(db, '1299')).source_system], ['Receivables control', null]);
});

test('decisions: the figures come from the data for the date asked, and reading them decides nothing', { skip }, async () => {
  const db = await withMeta();
  const raw = await call(db, 'acc_setup_decisions', null);
  /* No cutover date is set: the figures are for the day after the last entry of the ledger copy, and say so. */
  assert.deepEqual([raw.cutover.configured_date, raw.cutover.evaluated_date, raw.cutover.evaluated_because, raw.cutover.balance_date, raw.cutover.last_entry_date, raw.cutover.after_last_entry],
    [null, '2026-06-21', 'day_after_last_entry', '2026-06-20', '2026-06-20', false]);
  assert.deepEqual([raw.cutover.fiscal_year_start, raw.cutover.next_fiscal_year_start, raw.cutover.year_opening_entries, raw.cutover.movement_entries, raw.cutover.drafts_left_out,
    raw.cutover.source_entries_not_carried], ['2026-01-01', '2027-01-01', 1, 9, 2, 0]);
  assert.deepEqual([raw.cutover.ledger_fiscal_year_start, raw.cutover.ledger_next_fiscal_year_start, raw.cutover.ledger_year_opening_entries, raw.cutover.ledger_next_year_opening_entries], ['2026-01-01', '2027-01-01', 1, 0]);

  /* The residual, against an independent computation straight from the ledger lines. */
  const independent = (await db.query(`
    select sum(own)::text as stored, sum(round(own, 2))::text as rounded, count(*) filter (where own <> round(own, 2)) as fractions, max(scale(own)) as places
      from (select l.account_number, sum(case when l.side = 'debit' then l.value else -l.value end) as own
              from erp_smartlife_journal_lines l join erp_smartlife_journal_entries e on e.entry_id = l.entry_id
             where e.posting_status is distinct from 'unposted' and e.entry_date >= '2026-01-01' and e.entry_date < '2027-01-01'
               and (e.entry_type = 'open_dailymove' or e.entry_date < '2026-06-21')
             group by 1) x`)).rows[0];
  assert.deepEqual([raw.rounding.difference_as_stored_text, raw.rounding.residual_rounded_text, raw.rounding.accounts_with_fraction_below_halala, raw.rounding.largest_decimal_places, raw.rounding.evaluated_date],
    [independent.stored, independent.rounded, Number(independent.fractions), independent.places, '2026-06-21']);
  assert.deepEqual([independent.stored, independent.rounded], ['0.0002', '0.00'], 'the made-up ledger: 0.0002 as stored, nothing once each balance is rounded to halalas');
  assert.equal(Number(raw.rounding.rounded_debit), Number(raw.rounding.rounded_credit));

  /* The drafts, from the data. */
  assert.deepEqual(raw.drafts.entries.map(d => [d.entry_id, d.entry_number, d.entry_date, d.entry_type, d.description, Number(d.amount), d.lines]),
    [['d1', 'N-d1', '2026-04-10', 'manual', 'Draft one', 500, 2], ['d2', 'N-d2', '2026-05-11', 'sales', 'Draft two', 99.75, 2]]);
  assert.equal(raw.drafts.count, 2);

  /* What the app shows as open. */
  let d = advice.buildDecisions(raw);
  assert.deepEqual(d.open_keys, ['account_types', 'posting_accounts', 'cutover', 'rounding', 'drafts']);
  assert.deepEqual([d.open[2].state, d.open[3].difference_as_stored, d.open[3].residual_rounded, d.open[3].provisional_date, d.open[4].count], ['not_set', '0.0002', '0.00', true, 2]);

  /* A what-if date: figures for that date; the cutover date itself is not touched. */
  const march = await call(db, 'acc_setup_decisions', '2026-03-01');
  assert.deepEqual([march.cutover.evaluated_date, march.cutover.evaluated_because, march.cutover.movement_entries, march.cutover.source_entries_not_carried, Number(march.rounding.difference_as_stored)],
    ['2026-03-01', 'requested', 3, 6, 0]);
  const nextYear = await call(db, 'acc_setup_decisions', '2027-01-01');
  assert.ok(nextYear.cutover.blockers.includes('SOURCE_YEAR_NOT_OPENED'));
  assert.deepEqual([nextYear.cutover.year_opening_entries, nextYear.cutover.lines], [0, 0]);
  assert.equal(await n(db, 'select count(*) n from acc_settings where cutover_date is not null'), 0, 'no cutover date was set by looking');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);

  /* Year-to-date profit and loss carried by a cutover inside the year, once the accounts have types. */
  await typed(db);
  const typedRaw = await call(db, 'acc_setup_decisions', null);
  assert.deepEqual([typedRaw.cutover.profit_and_loss.revenue_accounts, typedRaw.cutover.profit_and_loss.expense_accounts, Number(typedRaw.cutover.profit_and_loss.revenue_net_credit),
    Number(typedRaw.cutover.profit_and_loss.expense_net_debit), Number(typedRaw.cutover.profit_and_loss.profit_carried), typedRaw.cutover.accounts_with_balance_without_type],
  [1, 1, 350, 110.0091, 239.9909, 0]);
  assert.deepEqual(advice.buildDecisions(typedRaw).open_keys, ['posting_accounts', 'cutover', 'rounding', 'drafts']);
});

test('the rounding account is recorded by a person, audited, and refused when it cannot take a posting', { skip }, async () => {
  const db = await withMeta();
  await typed(db);
  const rent = await account(db, '5101'), heading = await account(db, '5');
  await rejects(call(db, 'acc_set_opening_rounding_account', heading.id, ACTOR), 'ACCOUNT_NOT_POSTABLE');
  await rejects(call(db, 'acc_set_opening_rounding_account', '00000000-0000-4000-8000-00000000dead', ACTOR), 'ACCOUNT_NOT_FOUND');
  await call(db, 'acc_update_account', (await account(db, '1302')).id, { is_active: false }, ACTOR);
  await rejects(call(db, 'acc_set_opening_rounding_account', (await account(db, '1302')).id, ACTOR), 'ACCOUNT_INACTIVE');

  const set = await call(db, 'acc_set_opening_rounding_account', rent.id, ACTOR);
  assert.deepEqual([set.changed, set.opening_rounding_account_id], [true, rent.id]);
  assert.equal((await call(db, 'acc_set_opening_rounding_account', rent.id, ACTOR)).changed, false);
  const [row] = await audit(db, 'rounding_account_chosen');
  assert.deepEqual([row.area, row.ref, row.actor, row.detail.account_code], ['opening_balance', rent.id, ACTOR, '5101']);
  let d = advice.buildDecisions(await call(db, 'acc_setup_decisions', null));
  assert.equal(d.rounding.chosen_account.account_code, '5101');
  assert.ok(!d.open_keys.includes('rounding'), 'recorded: no longer open');
  /* Recording the account posts nothing and sets no date. */
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_settings where cutover_date is not null'), 0);

  /* If the chosen account later stops being usable, the decision is open again. */
  await call(db, 'acc_update_account', rent.id, { is_active: false }, ACTOR);
  d = advice.buildDecisions(await call(db, 'acc_setup_decisions', null));
  assert.deepEqual([d.open_keys.includes('rounding'), d.open.find(x => x.key === 'rounding').chosen_unusable], [true, true]);
  await call(db, 'acc_update_account', rent.id, { is_active: true }, ACTOR);

  const cleared = await call(db, 'acc_set_opening_rounding_account', null, ACTOR);
  assert.equal(cleared.changed, true);
  assert.equal((await audit(db, 'rounding_account_cleared')).length, 1);
  assert.ok(advice.buildDecisions(await call(db, 'acc_setup_decisions', null)).open_keys.includes('rounding'));
});

test('with everything decided and the opening posted, no decision is left open; a cutover the ledger cannot supply stays open', { skip }, async () => {
  const db = await withMeta();
  await typed(db);
  const id = async code => idOf(db, code);
  const control = (await call(db, 'acc_create_account', { account_code: '1299', name: 'Receivables control', parent_id: await id('12') }, ACTOR)).account.id;
  const payable = (await call(db, 'acc_create_account', { account_code: '2199', name: 'Payables control', parent_id: await id('21') }, ACTOR)).account.id;
  for (const [key, account] of [['sales', await id('4101')], ['output_vat', await id('2201')], ['receivables', control], ['purchases', await id('3101')], ['input_vat', await id('1401')],
    ['payables', payable], ['inventory', await id('1301')], ['cash', await id('1101')], ['bank', await id('1102')]]) {
    await call(db, 'acc_set_posting_account', key, account, ACTOR);
  }
  /* A cutover on the first day of a year SmartLife never opened: set, but not usable, so still an open decision. */
  await db.query("select acc_set_cutover_date('2027-01-01'::date, null, $1)", [ACTOR]);
  let d = advice.buildDecisions(await call(db, 'acc_setup_decisions', null));
  assert.deepEqual([d.open_keys, d.open[0].state, d.open[0].options.map(o => [o.code, o.obtainable])],
    [['cutover', 'drafts'], 'source_year_not_opened', [['next_year_start', false], ['inside_synchronized_year', true]]]);

  /* A cutover later than the ledger copy reaches: also open, with the gap in days. */
  await db.query("select acc_set_cutover_date('2026-07-01'::date, 'test', $1)", [ACTOR]);
  d = advice.buildDecisions(await call(db, 'acc_setup_decisions', null));
  assert.deepEqual([d.open_keys, d.open[0].state, d.open[0].days_after_last_entry], [['cutover', 'rounding', 'drafts'], 'after_last_entry', 10]);

  /* The day after the last entry: usable. What remains is the residual and the drafts. */
  await db.query("select acc_set_cutover_date('2026-06-21'::date, 'test', $1)", [ACTOR]);
  d = advice.buildDecisions(await call(db, 'acc_setup_decisions', null));
  assert.deepEqual([d.open_keys, d.open[0].provisional_date, d.cutover.options[1].latest_date, d.cutover.options[1].obtainable], [['rounding', 'drafts'], false, '2026-06-21', true]);
  await call(db, 'acc_set_opening_rounding_account', await id('5101'), ACTOR);
  assert.deepEqual(advice.buildDecisions(await call(db, 'acc_setup_decisions', null)).open_keys, ['drafts']);

  const preview = (await db.query("select acc_opening_balance_preview('2026-06-21'::date) as r")).rows[0].r;
  await db.query('select acc_post_opening_balance($1::date, $2::numeric, $3, $4)', ['2026-06-21', preview.totals.expected_total, ACTOR, await id('5101')]);
  await rejects(call(db, 'acc_set_opening_rounding_account', await id('1102'), ACTOR), 'OPENING_ALREADY_POSTED');
  d = advice.buildDecisions(await call(db, 'acc_setup_decisions', null));
  assert.deepEqual([d.open_keys, d.opening_posted], [[], true], 'the opening stands: the drafts were left out of it and nothing is open');
});
