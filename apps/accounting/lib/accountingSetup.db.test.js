'use strict';

/* Accounting setup (migration v18) against a real in-process Postgres (PGlite): chart import, account edits, posting
   accounts, tax codes, fiscal periods and the period lock, the cutover date, opening balances taken from a synthetic
   copy of the old ERP's ledger, and the native trial balance. Every figure here is made up for the test. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, rejects, n, money, invoicePayload, billPayload, journalOf, ACTOR, TAX_15 } = require('./nativeDbTestkit');

const skip = !PGlite;
const V18 = 'acc-schema-v18-accounting-setup.sql';

/* Stand-ins for the ledger copy, with the columns v18 reads. */
const LEDGER_DDL = `
  create table erp_smartlife_account_balances (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', external_id text not null, account_number text, account_name text, balance numeric,
    raw_payload jsonb, last_synced_at timestamptz);
  create table erp_smartlife_journal_entries (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, entry_date date, entry_type text, fiscal_year text,
    posting_status text, last_synced_at timestamptz not null default now());
  create table erp_smartlife_journal_lines (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
    source_system text not null default 'smartlife', entry_id text not null, line_index integer not null, side text not null,
    value numeric not null default 0, account_id text, account_number text, account_name text);`;

/* number, name, old ERP id. Headings: 1, 11, 2, 21, 22, 3, 4, 5. */
const ACCOUNTS = [
  ['1', 'Assets'], ['11', 'Cash and banks'], ['1101', 'الصندوق'], ['1102', 'Bank'], ['12', 'Receivables'],
  ['2', 'Liabilities'], ['21', 'Current liabilities'], ['2101', 'Payables'], ['2102', 'VAT'], ['22', 'Owners'], ['2201', 'Capital'], ['2202', 'Retained'],
  ['3', 'Cost of goods'], ['3101', 'Purchases'], ['4', 'Sales'], ['4101', 'Sales revenue'], ['5', 'Expenses'], ['5101', 'Rent'], ['13', 'Stock'],
];
/* Two fiscal years. 2025 closes with a profit of 60 that the old ERP's own 2026 opening entry carries into 2202. */
const ENTRIES = [
  ['o25', '2025-01-01', 'open_dailymove', 'posted', [['1101', 'debit', 1000], ['2201', 'credit', 1000]]],
  ['s25', '2025-03-01', 'sales', 'posted', [['12', 'debit', 115], ['4101', 'credit', 100], ['2102', 'credit', 15]]],
  ['m25', '2025-06-01', 'manual', 'posted', [['5101', 'debit', 40], ['1101', 'credit', 40]]],
  ['d25', '2025-07-01', 'manual', 'unposted', [['1101', 'debit', 999], ['4101', 'credit', 999]]],
  ['o26', '2026-01-01', 'open_dailymove', 'posted', [['1101', 'debit', 960], ['12', 'debit', 115], ['2102', 'credit', 15], ['2201', 'credit', 1000], ['2202', 'credit', 60]]],
  ['s26', '2026-02-10', 'sales', null, [['12', 'debit', 230], ['4101', 'credit', 200], ['2102', 'credit', 30]]],
  ['r26', '2026-03-05', 'catch_receipt', 'posted', [['1102', 'debit', 115], ['12', 'credit', 115]]],
  ['d26', '2026-03-10', 'manual', 'unposted', [['5101', 'debit', 500], ['1101', 'credit', 500]]],
  ['m26', '2026-06-20', 'manual', 'posted', [['5101', 'debit', '70.5'], ['1101', 'credit', '70.5']]],
];

async function loadLedger(db, { accounts = ACCOUNTS, entries = ENTRIES } = {}) {
  for (const [i, [number, name]] of accounts.entries()) {
    await db.query('insert into erp_smartlife_account_balances (external_id, account_number, account_name, raw_payload) values ($1, $2, $3, $4)',
      [String(900 + i), number, name, JSON.stringify({ id: String(900 + i), account_number: number, account_name: name })]);
  }
  for (const [id, date, type, status, lines] of entries) {
    await db.query('insert into erp_smartlife_journal_entries (entry_id, entry_date, entry_type, fiscal_year, posting_status) values ($1, $2, $3, $4, $5)',
      [id, date, type, date.slice(0, 4), status]);
    for (const [i, [number, side, value]] of lines.entries()) {
      await db.query('insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number, account_name) values ($1, $2, $3, $4, $5, $6)',
        [id, i, side, value, number, `n${number}`]);
    }
  }
}

async function db0(options) {
  const db = await freshDb({ noAccounts: true, ...options });
  await db.exec(LEDGER_DDL);
  await db.exec(read(V18));
  await loadLedger(db);
  return db;
}
const rpc = async (db, sql, params) => (await db.query(`select ${sql} as r`, params)).rows[0].r;
const account = async (db, code) => (await db.query('select * from acc_chart_of_accounts where account_code = $1', [code])).rows[0];
const preview = (db, date) => rpc(db, 'acc_opening_balance_preview($1::date)', [date]);
const own = p => Object.fromEntries(p.rows.filter(r => Number(r.own_balance) !== 0).map(r => [r.account_number, money(r.own_balance)]));
const rolled = p => Object.fromEntries(p.rows.filter(r => Number(r.balance) !== 0).map(r => [r.account_number, money(r.balance)]));
const TYPES = { 1: 'Asset', 2: 'Liability', 3: 'Expense', 4: 'Revenue', 5: 'Expense' };
const MAP = { sales: '4101', output_vat: '2102', receivables: '12', purchases: '3101', input_vat: '2102', payables: '2101', inventory: '13', cash: '1101', bank: '1102' };

/* Chart imported, every branch typed the way an accountant would, the nine keys mapped. */
async function ready(db, cutover) {
  await call(db, 'acc_import_chart_from_source', ACTOR);
  for (const [code, type] of Object.entries(TYPES)) {
    await call(db, 'acc_update_account', (await account(db, code)).id, { account_type: type, apply_type_to_untyped_descendants: true }, ACTOR);
  }
  for (const [key, code] of Object.entries(MAP)) await call(db, 'acc_set_posting_account', key, (await account(db, code)).id, ACTOR);
  if (cutover) await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', [cutover, null, ACTOR]);
  return db;
}
const post = (db, date, total) => rpc(db, 'acc_post_opening_balance($1::date, $2::numeric, $3)', [date, total, ACTOR]);
const tb = (db, from, to) => rpc(db, 'acc_native_trial_balance($1::date, $2::date)', [from, to]);

test('v18 applies twice and changes acc_post_journal by exactly one statement', { skip }, async () => {
  const db = await db0();
  await db.exec(read(V18));
  /* Line endings normalized: a Windows checkout (core.autocrlf) has CRLF in the .sql files. */
  const body = sql => /create or replace function acc_post_journal\(p_date[\s\S]*?end \$\$;/.exec(sql.replace(/\r\n/g, '\n'))[0];
  const before = body(read('acc-schema-v05-native-documents.sql'));
  const after = body(read(V18));
  const added = '  perform acc_assert_period_open(p_date);\n';
  assert.ok(after.includes(added));
  assert.equal(after.replace(added, ''), before, 'apart from the period check the function text is the v05 text');
  assert.equal(await n(db, "select count(*) n from pg_proc where proname = 'acc_post_journal'"), 1);
});

test('chart import: creates every account once, derives parents from the numbering, never guesses a type', { skip }, async () => {
  const db = await db0();
  const first = await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.deepEqual([first.source_accounts, first.created, first.linked_existing, first.renamed, first.without_type], [19, 19, 0, 0, 19]);
  const again = await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.deepEqual([again.created, again.linked_existing, again.renamed, again.parents_set, again.headings_marked, again.accounts], [0, 0, 0, 0, 0, 19]);

  const parentOf = async code => (await db.query('select p.account_code c from acc_chart_of_accounts a left join acc_chart_of_accounts p on p.id = a.parent_id where a.account_code = $1', [code])).rows[0].c;
  assert.deepEqual([await parentOf('1101'), await parentOf('11'), await parentOf('12'), await parentOf('1'), await parentOf('2202')], ['11', '1', '1', null, '22']);
  const cash = await account(db, '1101');
  assert.deepEqual([cash.account_type, cash.is_postable, cash.source_system, cash.source_account_number, cash.name, cash.name_ar], [null, true, 'smartlife', '1101', 'الصندوق', 'الصندوق']);
  assert.deepEqual([(await account(db, '11')).is_postable, (await account(db, '1')).is_postable, (await account(db, '12')).is_postable], [false, false, true],
    'an account with accounts below it and no entries is a heading; 12 has entries of its own and no children');
  assert.equal(await n(db, "select count(*) n from acc_setup_audit where area = 'chart' and action = 'import'"), 2);
});

test('chart import: local edits survive, renames in the old ERP follow only where nobody edited, nothing is deleted', { skip }, async () => {
  const db = await freshDb({ noAccounts: true });
  await db.exec(LEDGER_DDL); await db.exec(read(V18)); await loadLedger(db);
  // an account typed in by hand before the import, with the old ERP's number
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type) values ('1102', 'Main bank (ours)', 'Asset')");
  const first = await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.deepEqual([first.created, first.linked_existing], [18, 1]);
  const bank = await account(db, '1102');
  assert.deepEqual([bank.name, bank.account_type, bank.source_account_number, bank.source_name], ['Main bank (ours)', 'Asset', '1102', 'Bank']);
  assert.ok(bank.local_edits.includes('name') && bank.local_edits.includes('account_type'));
  assert.equal((await db.query('select p.account_code c from acc_chart_of_accounts a join acc_chart_of_accounts p on p.id = a.parent_id where a.account_code = $1', ['1102'])).rows[0].c, '11');

  const rent = await account(db, '5101');
  await call(db, 'acc_update_account', rent.id, { name: 'Workshop rent', account_type: 'Expense' }, ACTOR);
  await db.query("update erp_smartlife_account_balances set account_name = 'Rent and rates' where account_number = '5101'");
  await db.query("update erp_smartlife_account_balances set account_name = 'Trade payables' where account_number = '2101'");
  await db.query("update erp_smartlife_account_balances set account_name = 'Bank accounts' where account_number = '1102'");
  await db.query("delete from erp_smartlife_account_balances where account_number = '13'");
  const second = await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.deepEqual([second.created, second.renamed, second.kept_local_names, second.no_longer_in_source, second.accounts], [0, 1, 2, 1, 19]);
  assert.deepEqual([(await account(db, '5101')).name, (await account(db, '5101')).source_name, (await account(db, '5101')).account_type], ['Workshop rent', 'Rent and rates', 'Expense']);
  assert.equal((await account(db, '2101')).name, 'Trade payables');
  assert.equal((await account(db, '1102')).name, 'Main bank (ours)');
  assert.ok(await account(db, '13'), 'an account the old ERP dropped stays here');
});

test('chart import: a type the old ERP supplies is used only when it maps to one type', { skip }, async () => {
  const db = await freshDb({ noAccounts: true });
  await db.exec(LEDGER_DDL); await db.exec(read(V18));
  const row = (id, number, typeName, parent) => db.query('insert into erp_smartlife_account_balances (external_id, account_number, account_name, raw_payload) values ($1, $2, $3, $4)',
    [id, number, `acc ${number}`, JSON.stringify({ id, account_type_name: typeName, parent_id: parent })]);
  await row('1', '7', 'Assets', '0'); await row('2', '8', 'Liabilities', '0'); await row('3', '9', 'Net Sales', ''); await row('4', '95', 'Cost of goods sold', '1');
  await call(db, 'acc_import_chart_from_source', ACTOR);
  assert.deepEqual([(await account(db, '7')).account_type, (await account(db, '8')).account_type, (await account(db, '9')).account_type, (await account(db, '95')).account_type],
    ['Asset', null, 'Revenue', 'Expense'], 'the old ERP keeps equity under Liabilities, so that one is left for the accountant');
  assert.equal((await db.query("select p.account_code c from acc_chart_of_accounts a join acc_chart_of_accounts p on p.id = a.parent_id where a.account_code = '95'")).rows[0].c, '7',
    "the old ERP's own parent wins over the numbering");
  await rejects(call(await (async () => { const e = await freshDb({ noAccounts: true }); await e.exec(LEDGER_DDL); await e.exec(read(V18)); return e; })(), 'acc_import_chart_from_source', ACTOR), 'SOURCE_CHART_EMPTY');
});

test('account edit: validation, local-edit tracking, type applied to untyped accounts below', { skip }, async () => {
  const db = await db0();
  await call(db, 'acc_import_chart_from_source', ACTOR);
  const assets = await account(db, '1');
  await rejects(call(db, 'acc_update_account', assets.id, { name: '  ' }, ACTOR), 'ACCOUNT_NAME_REQUIRED');
  await rejects(call(db, 'acc_update_account', assets.id, { account_type: 'Money' }, ACTOR), 'INVALID_ACCOUNT_TYPE');
  await rejects(call(db, 'acc_update_account', assets.id, { is_active: 'yes' }, ACTOR), 'INVALID_PATCH');
  await rejects(call(db, 'acc_update_account', '00000000-0000-4000-8000-00000000dead', { name: 'x' }, ACTOR), 'ACCOUNT_NOT_FOUND');
  await call(db, 'acc_update_account', (await account(db, '12')).id, { account_type: 'Liability' }, ACTOR); // a deliberate local choice
  const done = await call(db, 'acc_update_account', assets.id, { account_type: 'Asset', apply_type_to_untyped_descendants: true }, ACTOR);
  assert.equal(done.descendants_typed, 4, '11, 1101, 1102 and 13; 12 already had a type');
  assert.deepEqual([(await account(db, '1101')).account_type, (await account(db, '12')).account_type, (await account(db, '2101')).account_type], ['Asset', 'Liability', null]);
  assert.deepEqual((await account(db, '1')).local_edits, ['account_type']);
  const audit = (await db.query("select detail from acc_setup_audit where area = 'chart' and action = 'update' order by id desc limit 1")).rows[0].detail;
  assert.deepEqual([audit.before.account_type, audit.after.account_type, audit.descendants_typed], [null, 'Asset', 4]);
});

test('posting accounts: key, existence, active, postable, type and sharing are all checked; changes are audited', { skip }, async () => {
  const db = await db0();
  await call(db, 'acc_import_chart_from_source', ACTOR);
  const id = async code => (await account(db, code)).id;
  await rejects(call(db, 'acc_set_posting_account', 'petty_cash', await id('1101'), ACTOR), 'INVALID_POSTING_KEY');
  await rejects(call(db, 'acc_set_posting_account', 'cash', '00000000-0000-4000-8000-00000000dead', ACTOR), 'ACCOUNT_NOT_FOUND');
  await rejects(call(db, 'acc_set_posting_account', 'cash', await id('1101'), ACTOR), 'ACCOUNT_TYPE_MISSING');
  for (const [code, type] of Object.entries(TYPES)) await call(db, 'acc_update_account', await id(code), { account_type: type, apply_type_to_untyped_descendants: true }, ACTOR);
  await rejects(call(db, 'acc_set_posting_account', 'cash', await id('11'), ACTOR), 'ACCOUNT_NOT_POSTABLE');
  await rejects(call(db, 'acc_set_posting_account', 'sales', await id('1101'), ACTOR), 'ACCOUNT_TYPE_NOT_PLAUSIBLE');
  await rejects(call(db, 'acc_set_posting_account', 'payables', await id('4101'), ACTOR), 'ACCOUNT_TYPE_NOT_PLAUSIBLE');
  await call(db, 'acc_update_account', await id('13'), { is_active: false }, ACTOR);
  await rejects(call(db, 'acc_set_posting_account', 'inventory', await id('13'), ACTOR), 'ACCOUNT_INACTIVE');
  await call(db, 'acc_update_account', await id('13'), { is_active: true }, ACTOR);

  for (const [key, code] of Object.entries(MAP)) assert.equal((await call(db, 'acc_set_posting_account', key, await id(code), ACTOR)).changed, true);
  assert.equal(await n(db, 'select count(*) n from acc_posting_accounts'), 9);
  assert.equal((await call(db, 'acc_set_posting_account', 'cash', await id('1101'), ACTOR)).changed, false, 'same mapping again changes nothing');
  await rejects(call(db, 'acc_set_posting_account', 'bank', await id('1101'), ACTOR), 'ACCOUNT_ALREADY_MAPPED');
  assert.equal(await n(db, "select count(*) n from acc_setup_audit where area = 'posting_account'"), 9, 'one audit row per real change');
  // input and output VAT may share one control account (done above); a mapped account cannot be retired or retyped out of range
  await rejects(call(db, 'acc_update_account', await id('1101'), { is_active: false }, ACTOR), 'ACCOUNT_IS_MAPPED');
  await rejects(call(db, 'acc_update_account', await id('1101'), { is_postable: false }, ACTOR), 'ACCOUNT_IS_MAPPED');
  await rejects(call(db, 'acc_update_account', await id('4101'), { account_type: 'Expense' }, ACTOR), 'ACCOUNT_TYPE_NOT_PLAUSIBLE');

  // once a key has postings, it cannot be pointed elsewhere
  const bill = (await call(db, 'acc_save_bill', billPayload({ destination_type: null, destination_warehouse_id: null, lines: [{ description: 'Service', qty: 1, unit_price: 100, tax_rate: 15 }] }), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', bill, 1, ACTOR);
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type) values ('3102', 'Other purchases', 'Expense')");
  await rejects(call(db, 'acc_set_posting_account', 'purchases', await id('3102'), ACTOR), 'POSTING_ACCOUNT_IN_USE');
  const remap = await call(db, 'acc_set_posting_account', 'inventory', await id('1102'), ACTOR).catch(e => e.message);
  assert.match(String(remap), /ACCOUNT_ALREADY_MAPPED/);
});

test('the type rule shown on the screen is the rule the database enforces', { skip }, async () => {
  const db = await db0();
  const { POSTING_KEY_NAMES, ACCOUNT_TYPES, postingTypeOk } = require('./accountingSetup');
  for (const key of [...POSTING_KEY_NAMES, 'unknown']) {
    for (const type of [...ACCOUNT_TYPES, null]) {
      const inDb = (await db.query('select acc_posting_type_ok($1, $2) ok', [key, type])).rows[0].ok;
      assert.equal(inDb, postingTypeOk(key, type), `${key} / ${type}`);
    }
  }
  const check = (await db.query("select pg_get_constraintdef(oid) d from pg_constraint where conname = 'acc_posting_accounts_key_check'")).rows[0].d;
  for (const key of POSTING_KEY_NAMES) assert.ok(check.includes(`'${key}'`), key);
});

test('tax codes: add, edit, deactivate; a used code keeps its rate and type; nothing is deleted', { skip }, async () => {
  const db = await db0();
  const save = payload => call(db, 'acc_save_tax_code', payload, ACTOR);
  await rejects(save({ name: 'No code', rate_pct: '15' }), 'TAX_CODE_REQUIRED');
  await rejects(save({ code: 'X', rate_pct: '15' }), 'TAX_NAME_REQUIRED');
  await rejects(save({ code: 'X', name: 'X', rate_pct: 'abc' }), 'INVALID_TAX_RATE');
  await rejects(save({ code: 'X', name: 'X', rate_pct: '100' }), 'INVALID_TAX_RATE');
  await rejects(save({ code: 'X', name: 'X', rate_pct: '15', tax_type: 'gst' }), 'INVALID_TAX_TYPE');
  await rejects(save({ code: 'X', name: 'X', rate_pct: '5', tax_type: 'exempt' }), 'TAX_RATE_MUST_BE_ZERO');
  await rejects(save({ code: 'v15', name: 'Duplicate', rate_pct: '15' }), 'TAX_CODE_EXISTS');
  const added = (await save({ code: 'ZERO', name: 'Zero rated', name_ar: 'صفري', rate_pct: '0', tax_type: 'zero_rated' })).tax_code;
  assert.deepEqual([added.code, money(added.rate_pct), added.tax_type, added.is_active, added.usage], ['ZERO', '0.00', 'zero_rated', true, 0]);
  const renamed = (await save({ id: added.id, name: 'Zero-rated exports' })).tax_code;
  assert.deepEqual([renamed.name, renamed.code, renamed.tax_type], ['Zero-rated exports', 'ZERO', 'zero_rated']);

  // V15 goes onto a document line: its rate and type are now fixed, its name is not, and it can be deactivated
  await call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'Panel', qty: 1, unit_price: 100, tax_code_id: TAX_15 }] }), ACTOR);
  await rejects(save({ id: TAX_15, rate_pct: '10' }), 'TAX_CODE_IN_USE');
  await rejects(save({ id: TAX_15, tax_type: 'zero_rated', rate_pct: '0' }), 'TAX_CODE_IN_USE');
  const off = (await save({ id: TAX_15, name: 'Standard VAT', is_active: false })).tax_code;
  assert.deepEqual([off.name, off.is_active, off.usage, money(off.rate_pct)], ['Standard VAT', false, 1, '15.00']);
  const list = await rpc(db, 'acc_tax_codes_list()', []);
  assert.equal(list.length, 3);
  assert.equal(list.find(t => t.id === TAX_15).usage, 1);
  assert.deepEqual((await db.query("select action from acc_setup_audit where area = 'tax_code' order by id")).rows.map(r => r.action), ['add', 'edit', 'deactivate']);
  await rejects(save({ id: '00000000-0000-4000-8000-00000000dead', name: 'x' }), 'TAX_CODE_NOT_FOUND');
});

test('periods: a year is created once; a closed period refuses every posting dated inside it; reopening allows it again', { skip }, async () => {
  const db = await ready(await db0());
  const created = await call(db, 'acc_create_fiscal_year_periods', 2026, ACTOR);
  assert.deepEqual([created.created, created.already_there, created.first_day], [12, 0, '2026-01-01']);
  assert.deepEqual([(await call(db, 'acc_create_fiscal_year_periods', 2026, ACTOR)).created, await n(db, 'select count(*) n from acc_periods')], [0, 12]);
  await rejects(call(db, 'acc_create_fiscal_year_periods', 1999, ACTOR), 'INVALID_YEAR');
  await db.query("insert into acc_periods (name, start_date, end_date) values ('odd', '2027-01-15', '2027-02-14')");
  await rejects(call(db, 'acc_create_fiscal_year_periods', 2027, ACTOR), 'PERIOD_OVERLAP');
  assert.equal(await n(db, "select count(*) n from acc_periods where fiscal_year = 2027"), 0, 'a refused year leaves nothing behind');
  const feb = (await db.query("select id, start_date::text s, end_date::text e from acc_periods where name = '2026-02'")).rows[0];
  assert.deepEqual([feb.s, feb.e], ['2026-02-01', '2026-02-28']);
  const dec = (await db.query("select id from acc_periods where name = '2026-12'")).rows[0].id;

  const draft = async date => (await call(db, 'acc_save_invoice', invoicePayload({ invoice_date: date }), ACTOR)).invoice.id;
  const inside = await draft('2026-12-09');
  await rejects(call(db, 'acc_close_period', dec, ' ', ACTOR), 'REASON_REQUIRED');
  await call(db, 'acc_close_period', dec, 'December reviewed', ACTOR);
  await rejects(call(db, 'acc_close_period', dec, 'again', ACTOR), 'PERIOD_ALREADY_CLOSED');
  await rejects(call(db, 'acc_post_invoice', inside, 1, ACTOR), 'PERIOD_CLOSED');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);
  assert.equal((await db.query('select status from acc_invoices where id = $1', [inside])).rows[0].status, 'Draft', 'the refused posting left the draft untouched');
  const lines = [{ key: 'cash', debit: 10, credit: 0 }, { key: 'sales', debit: 0, credit: 10 }];
  await rejects(db.query("select acc_post_journal('2026-12-31'::date, 'x', 'x', 'test', null, $1::jsonb, $2)", [JSON.stringify(lines), ACTOR]), 'PERIOD_CLOSED');
  await db.query("select acc_post_journal('2026-11-30'::date, 'x', 'x', 'test', null, $1::jsonb, $2)", [JSON.stringify(lines), ACTOR]); // the open month next to it
  const other = await draft('2026-11-15');
  assert.equal((await call(db, 'acc_post_invoice', other, 1, ACTOR)).invoice.status, 'Posted');

  await rejects(call(db, 'acc_reopen_period', dec, '', ACTOR), 'REASON_REQUIRED');
  const reopened = await call(db, 'acc_reopen_period', dec, 'Late supplier bill', ACTOR);
  assert.deepEqual([reopened.period.is_closed, reopened.period.reopen_reason, reopened.period.close_reason], [false, 'Late supplier bill', 'December reviewed']);
  await rejects(call(db, 'acc_reopen_period', dec, 'again', ACTOR), 'PERIOD_NOT_CLOSED');
  assert.equal((await call(db, 'acc_post_invoice', inside, 1, ACTOR)).invoice.status, 'Posted');
  assert.deepEqual((await db.query("select action from acc_setup_audit where area = 'period' order by id")).rows.map(r => r.action), ['create_year', 'close', 'reopen']);
});

test('opening preview follows the proven rule: year opening + movement of that year, posted entries only, nothing older', { skip }, async () => {
  const db = await db0();
  // first day of 2026: exactly the old ERP's own opening entry. 2025's movement is NOT added again (cash would be 1920) and
  // the profit-and-loss accounts are empty because that entry already carried the 2025 result into 2202.
  const jan = await preview(db, '2026-01-01');
  assert.deepEqual(own(jan), { 1101: '960.00', 12: '115.00', 2102: '-15.00', 2201: '-1000.00', 2202: '-60.00' });
  assert.deepEqual([money(jan.totals.debit), money(jan.totals.credit), jan.balanced, jan.balance_date, jan.fiscal_year_start], ['1075.00', '1075.00', true, '2025-12-31', '2026-01-01']);
  assert.deepEqual([jan.source.year_opening_entries, jan.source.movement_entries, jan.source.unposted_left_out], [1, 0, 0]);

  // inside 2026: opening + the year so far. The unposted draft of 10 March is left out; an entry whose status the source
  // did not report (s26) counts; profit-and-loss accounts carry the year to date.
  const apr = await preview(db, '2026-04-01');
  assert.deepEqual(own(apr), { 1101: '960.00', 1102: '115.00', 12: '230.00', 2102: '-45.00', 2201: '-1000.00', 2202: '-60.00', 4101: '-200.00' });
  assert.deepEqual([money(apr.totals.debit), apr.balanced, apr.source.movement_entries, apr.source.unposted_left_out, apr.totals.lines], ['1305.00', true, 2, 1, 7]);
  assert.deepEqual([rolled(apr)['11'], rolled(apr)['1'], rolled(apr)['2'], rolled(apr)['22'], rolled(apr)['4']], ['1075.00', '1305.00', '-1105.00', '-1060.00', '-200.00'],
    'a heading shows the total of the accounts below it');
  assert.equal(apr.rows.find(r => r.account_number === '1101').level, 2);
  // the day of an entry is not included: the balance is as of the day before the cutover
  assert.equal(own(await preview(db, '2026-06-20'))['5101'], undefined);
  assert.equal(own(await preview(db, '2026-06-21'))['5101'], '70.50');

  // inside 2025: that year's own opening entry and movement
  const mid25 = await preview(db, '2025-07-15');
  assert.deepEqual(own(mid25), { 1101: '960.00', 12: '115.00', 2102: '-15.00', 2201: '-1000.00', 4101: '-100.00', 5101: '40.00' });
  assert.deepEqual([mid25.balanced, mid25.source.unposted_left_out], [true, 1]);

  // a year the old ERP has not opened: no balance can be known
  const next = await preview(db, '2027-01-01');
  assert.deepEqual([next.source.year_opening_entries, next.totals.lines, next.blockers.includes('SOURCE_YEAR_NOT_OPENED'), next.can_post], [0, 0, true, false]);
  // nothing is mapped yet: every account with a balance is reported
  assert.deepEqual([jan.totals.unmapped, jan.blockers.includes('OPENING_UNMAPPED_ACCOUNTS'), jan.rows.find(r => r.account_number === '1101').issue], [5, true, 'unmapped']);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0, 'a preview writes nothing');
});

test('opening post: one entry, one line per account; refuses mismatch, unmapped, unbalanced, stale; a retry replays', { skip }, async () => {
  const db = await db0();
  await rejects(post(db, '2026-04-01', '1305'), 'CUTOVER_MISMATCH');
  await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-04-01', null, ACTOR]);
  await rejects(post(db, '2026-04-01', '1305'), 'OPENING_UNMAPPED_ACCOUNTS');
  await call(db, 'acc_import_chart_from_source', ACTOR);
  await call(db, 'acc_update_account', (await account(db, '4101')).id, { is_active: false }, ACTOR);
  assert.equal((await preview(db, '2026-04-01')).rows.find(r => r.account_number === '4101').issue, 'inactive');
  await rejects(post(db, '2026-04-01', '1305'), 'OPENING_UNMAPPED_ACCOUNTS');
  await call(db, 'acc_update_account', (await account(db, '4101')).id, { is_active: true }, ACTOR);

  // the copy stops balancing (a line lost in the old ERP's export): refused, never plugged
  await db.query("update erp_smartlife_journal_lines set value = 199 where entry_id = 's26' and account_number = '4101'");
  const broken = await preview(db, '2026-04-01');
  assert.deepEqual([broken.balanced, money(broken.totals.difference)], [false, '1.00']);
  await rejects(post(db, '2026-04-01', '1305'), 'OPENING_NOT_BALANCED');
  await db.query("update erp_smartlife_journal_lines set value = 200 where entry_id = 's26' and account_number = '4101'");

  await rejects(post(db, '2026-04-01', '1304.99'), 'STALE_PREVIEW');
  await rejects(post(db, '2026-04-01', null), 'STALE_PREVIEW');
  const shown = await preview(db, '2026-04-01');
  assert.deepEqual([shown.can_post, shown.blockers, shown.totals.expected_total, shown.totals.without_type], [true, [], '1305', 7]);
  // the ledger copy changes between preview and confirmation
  await db.query("insert into erp_smartlife_journal_entries (entry_id, entry_date, entry_type, fiscal_year, posting_status) values ('late', '2026-03-30', 'manual', '2026', 'posted')");
  await db.query("insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number) values ('late', 0, 'debit', 5, '1101'), ('late', 1, 'credit', 5, '4101')");
  await rejects(post(db, '2026-04-01', shown.totals.expected_total), 'STALE_PREVIEW');
  await db.exec("delete from erp_smartlife_journal_lines where entry_id = 'late'; delete from erp_smartlife_journal_entries where entry_id = 'late'");
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0, 'every refusal left the books empty');

  const done = await post(db, '2026-04-01', shown.totals.expected_total);
  assert.deepEqual([done.replayed, done.opening.cutover_date, money(done.opening.total), done.opening.line_count, done.opening.journal_number], [false, '2026-04-01', '1305.00', 7, 'JE-2026-00001']);
  const entry = (await db.query('select entry_date::text d, status, source_type, source_id, total_debit, total_credit, reference from acc_journal_entries')).rows;
  assert.equal(entry.length, 1);
  assert.deepEqual([entry[0].d, entry[0].status, entry[0].source_type, entry[0].source_id, money(entry[0].total_debit), money(entry[0].total_credit), entry[0].reference],
    ['2026-04-01', 'Posted', 'opening_balance', done.opening.id, '1305.00', '1305.00', 'OPENING-2026-04-01']);
  const lines = Object.fromEntries((await db.query('select c.account_code k, l.debit - l.credit v from acc_journal_lines l join acc_chart_of_accounts c on c.id = l.account_id')).rows.map(r => [r.k, money(r.v)]));
  assert.deepEqual(lines, own(shown), 'the journal is the preview, account for account');

  const again = await post(db, '2026-04-01', shown.totals.expected_total);
  assert.deepEqual([again.replayed, again.opening.id, again.opening.journal_number], [true, done.opening.id, 'JE-2026-00001']);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 1, 'a second post adds nothing');
  await rejects(post(db, '2026-05-01', '1'), 'OPENING_ALREADY_POSTED');
  await rejects(rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-05-01', 'changed our mind', ACTOR]), 'OPENING_ALREADY_POSTED');
  assert.equal((await preview(db, '2026-04-01')).can_post, false);
  assert.equal((await db.query("select detail from acc_setup_audit where area = 'opening_balance'")).rows[0].detail.lines, 7);
});

test('opening post refuses books that did not start at the cutover, entries from outside the posting functions, a closed period, an unopened year', { skip }, async () => {
  const db = await ready(await db0());
  const lines = JSON.stringify([{ key: 'cash', debit: 10, credit: 0 }, { key: 'sales', debit: 0, credit: 10 }]);
  await db.query("select acc_post_journal('2026-03-15'::date, 'early', 'x', 'test', null, $1::jsonb, $2)", [lines, ACTOR]);
  await rejects(rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-04-01', null, ACTOR]), 'NATIVE_ENTRIES_BEFORE_CUTOVER');
  await db.query('update acc_settings set cutover_date = $1', ['2026-04-01']); // a database that reached this state before v18
  await rejects(post(db, '2026-04-01', '1305'), 'NATIVE_ENTRIES_BEFORE_CUTOVER');
  await db.query("update acc_journal_entries set entry_date = '2026-04-02'");  // on/after the cutover through the posting function: fine
  assert.deepEqual((await preview(db, '2026-04-01')).blockers, []);

  await db.query("insert into acc_journal_entries (journal_number, entry_date, status, total_debit, total_credit) values ('HAND-1', '2026-04-03', 'Posted', 5, 5)");
  assert.deepEqual((await preview(db, '2026-04-01')).native, { entries_before_cutover: 0, unsanctioned_entries: 1, closed_period: null });
  await rejects(post(db, '2026-04-01', '1305'), 'UNSANCTIONED_ENTRIES');
  await db.query("delete from acc_journal_entries where journal_number = 'HAND-1'");

  await call(db, 'acc_create_fiscal_year_periods', 2026, ACTOR);
  const april = (await db.query("select id from acc_periods where name = '2026-04'")).rows[0].id;
  await call(db, 'acc_close_period', april, 'closed too early', ACTOR);
  await rejects(post(db, '2026-04-01', '1305'), 'PERIOD_CLOSED');
  await call(db, 'acc_reopen_period', april, 'opening still to post', ACTOR);
  assert.equal((await post(db, '2026-04-01', '1305')).replayed, false);

  const other = await ready(await db0());
  await rpc(other, 'acc_set_cutover_date($1::date, $2, $3)', ['2027-01-01', null, ACTOR]);
  await rejects(post(other, '2027-01-01', '0'), 'SOURCE_YEAR_NOT_OPENED');
});

test('a difference below one halala in the old ERP is never plugged: refused, explained, and posted only to an account an administrator names', { skip }, async () => {
  const db = await ready(await db0(), '2026-04-01');
  // the old ERP stores four decimals; this entry's two sides differ by 0.0001
  await db.query("insert into erp_smartlife_journal_entries (entry_id, entry_date, entry_type, fiscal_year, posting_status) values ('u26', '2026-02-15', 'manual', '2026', 'posted')");
  await db.query("insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number) values ('u26', 0, 'debit', 33.3333, '5101'), ('u26', 1, 'credit', 33.3334, '1101')");
  const shown = await preview(db, '2026-04-01');
  assert.deepEqual([shown.balanced, String(shown.totals.difference), shown.totals.difference_below_one_halala, shown.blockers, shown.can_post], [false, '-0.0001', true, ['OPENING_NOT_BALANCED'], false]);
  assert.deepEqual([shown.uneven_source_entries.count, shown.uneven_source_entries.entries.map(e => [e.entry_id, String(e.difference)])], [1, [['u26', '-0.0001']]]);
  await rejects(post(db, '2026-04-01', shown.totals.expected_total), 'OPENING_NOT_BALANCED');
  const postWith = code => db.query('select acc_post_opening_balance($1::date, $2::numeric, $3, (select id from acc_chart_of_accounts where account_code = $4)) as r', ['2026-04-01', shown.totals.expected_total, ACTOR, code]).then(r => r.rows[0].r);
  await rejects(postWith('5'), 'ACCOUNT_NOT_POSTABLE');
  await rejects(db.query('select acc_post_opening_balance($1::date, $2::numeric, $3, $4)', ['2026-04-01', shown.totals.expected_total, ACTOR, '00000000-0000-4000-8000-00000000dead']), 'ACCOUNT_NOT_FOUND');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);
  const done = await postWith('5101');
  assert.deepEqual([done.replayed, done.opening.line_count, String(Number(done.opening.rounding_amount)), done.opening.rounding_account_id], [false, shown.totals.lines, '0.0001', (await account(db, '5101')).id]);
  const entry = (await db.query('select total_debit - total_credit d, (select count(*) from acc_journal_lines) n from acc_journal_entries')).rows[0];
  assert.deepEqual([Number(entry.d), Number(entry.n)], [0, shown.totals.lines + 1], 'the difference is its own labelled line and the entry balances exactly');
  assert.equal(await n(db, "select count(*) n from acc_journal_lines where description like 'Difference below one halala%' and debit = 0.0001"), 1);
  assert.equal((await tb(db, '2026-04-01', '2026-04-01')).balanced, true);
  assert.equal(Number((await db.query("select detail from acc_setup_audit where area = 'opening_balance'")).rows[0].detail.rounding_amount), 0.0001);

  // one halala or more is never assignable
  const other = await ready(await db0(), '2026-04-01');
  await other.query("update erp_smartlife_journal_lines set value = 199.99 where entry_id = 's26' and account_number = '4101'");
  const off = await preview(other, '2026-04-01');
  assert.deepEqual([String(off.totals.difference), off.totals.difference_below_one_halala], ['0.01', false]);
  await rejects(other.query('select acc_post_opening_balance($1::date, $2::numeric, $3, (select id from acc_chart_of_accounts where account_code = $4))', ['2026-04-01', off.totals.expected_total, ACTOR, '5101']), 'OPENING_NOT_BALANCED');
  // a balanced opening ignores a named account
  const even = await ready(await db0(), '2026-04-01');
  const plain = (await even.query('select acc_post_opening_balance($1::date, $2::numeric, $3, (select id from acc_chart_of_accounts where account_code = $4)) as r', ['2026-04-01', '1305', ACTOR, '5101'])).rows[0].r;
  assert.deepEqual([Number(plain.opening.rounding_amount), plain.opening.rounding_account_id, plain.opening.line_count], [0, null, 7]);
});

test('v34: the stored opening balances at four decimals even when the old ERP carries more, and an entry stored out of balance is corrected', { skip }, async () => {
  const V34 = 'acc-schema-v34-ledger-storage-scale.sql';
  // v21 adds the rounding account an administrator names for the opening (acc_settings.opening_rounding_account_id).
  const dbWithRounding = async () => { const d = await db0(); await d.exec(read('acc-schema-v21-setup-suggestions.sql')); return d; };
  // Both sides agree at full precision (20.00008), but 10.00004 + 10.00004 stores as 20.0000 against 20.0001.
  const fractions = async db => {
    await db.query("insert into erp_smartlife_journal_entries (entry_id, entry_date, entry_type, fiscal_year, posting_status) values ('f26', '2026-02-16', 'manual', '2026', 'posted')");
    await db.query("insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number) values ('f26', 0, 'debit', 10.00004, '5101'), ('f26', 1, 'debit', 10.00004, '3101'), ('f26', 2, 'credit', 20.00008, '1101')");
  };
  const stored = async db => (await db.query('select coalesce(sum(debit), 0) - coalesce(sum(credit), 0) d, count(*) n from acc_journal_lines l join acc_opening_balances o on o.entry_id = l.entry_id where o.reversed_at is null')).rows[0];
  const postWith = (db, total, code) => db.query('select acc_post_opening_balance($1::date, $2::numeric, $3, (select id from acc_chart_of_accounts where account_code = $4)) as r', ['2026-04-01', total, ACTOR, code]).then(r => r.rows[0].r);

  // The defect as it happened in production: the old functions store an entry that is out by 0.0001 and cannot be reversed.
  const old = await ready(await dbWithRounding(), '2026-04-01');
  await fractions(old);
  const shown = await preview(old, '2026-04-01');
  assert.deepEqual([shown.balanced, shown.blockers], [true, []], 'the old ERP sides agree at full precision');
  await rpc(old, 'acc_set_opening_rounding_account((select id from acc_chart_of_accounts where account_code = $1), $2::uuid)', ['5101', ACTOR]);
  await postWith(old, shown.totals.expected_total, '5101');
  assert.equal(String(Number((await stored(old)).d)), '-0.0001', 'reproduced: stored debit is short by 0.0001');
  await rejects(rpc(old, 'acc_reverse_opening_balance($1, $2)', ['correct it', ACTOR]), 'UNBALANCED_JOURNAL');

  // The migration corrects that entry: one labelled line on the chosen rounding account, audited, and nothing else moves.
  const linesBefore = Number((await stored(old)).n);
  await old.exec(read(V34));
  assert.deepEqual([Number((await stored(old)).d), Number((await stored(old)).n)], [0, linesBefore + 1]);
  assert.equal(await n(old, "select count(*) n from acc_journal_lines where description like 'Difference below one halala%' and debit = 0.0001 and account_id = (select id from acc_chart_of_accounts where account_code = '5101')"), 1);
  const head = (await old.query('select total_debit - total_credit d from acc_journal_entries')).rows[0];
  const opening = (await old.query('select rounding_amount, rounding_account_id from acc_opening_balances')).rows[0];
  assert.deepEqual([Number(head.d), Number(opening.rounding_amount), opening.rounding_account_id], [0, 0.0001, (await account(old, '5101')).id]);
  assert.equal(await n(old, "select count(*) n from acc_setup_audit where area = 'opening_balance' and action = 'storage_scale_correction'"), 1);
  const audit = (await old.query("select actor, detail from acc_setup_audit where action = 'storage_scale_correction'")).rows[0];
  assert.deepEqual([audit.actor, audit.detail.applied_by, audit.detail.original_posted_by, Number(audit.detail.before.stored_difference)], [null, 'migration acc-schema-v34', ACTOR, -0.0001], 'the correction is recorded as the migration\'s, not as the person who posted');
  assert.equal((await tb(old, '2026-04-01', '2026-04-01')).balanced, true);
  await old.exec(read(V34));
  assert.deepEqual([Number((await stored(old)).n), await n(old, "select count(*) n from acc_setup_audit where action = 'storage_scale_correction'")], [linesBefore + 1, 1], 'running it again changes nothing');
  await rpc(old, 'acc_reverse_opening_balance($1, $2)', ['can be reversed again', ACTOR]);
  assert.equal(await n(old, 'select coalesce(sum(debit), 0) - coalesce(sum(credit), 0) n from acc_journal_lines'), 0);

  // Exactly as in production: the old ERP sides differ by 0.0000001, the old function kept that rounding line with
  // both sides stored as zero, and the stored entry is out by 0.0001. The zero line takes the amount; no line is added.
  const prod = await ready(await dbWithRounding(), '2026-04-01');
  await prod.query("insert into erp_smartlife_journal_entries (entry_id, entry_date, entry_type, fiscal_year, posting_status) values ('p26', '2026-02-16', 'manual', '2026', 'posted')");
  await prod.query("insert into erp_smartlife_journal_lines (entry_id, line_index, side, value, account_number) values ('p26', 0, 'debit', 10.00004, '5101'), ('p26', 1, 'debit', 10.00004, '3101'), ('p26', 2, 'credit', 20.0000801, '1101')");
  const tiny = await preview(prod, '2026-04-01');
  assert.deepEqual([tiny.blockers, tiny.totals.difference_below_one_halala], [['OPENING_NOT_BALANCED'], true]);
  await postWith(prod, tiny.totals.expected_total, '5101');
  const zeroLines = () => n(prod, 'select count(*) n from acc_journal_lines where debit = 0 and credit = 0');
  assert.deepEqual([String(Number((await stored(prod)).d)), await zeroLines()], ['-0.0001', 1], 'reproduced: out by 0.0001 with a zero rounding line');
  const prodLines = Number((await stored(prod)).n);
  await prod.exec(read(V34));
  assert.deepEqual([Number((await stored(prod)).d), Number((await stored(prod)).n), await zeroLines()], [0, prodLines, 0]);
  assert.equal(Number((await prod.query('select rounding_amount from acc_opening_balances')).rows[0].rounding_amount), 0.0001);
  assert.equal((await tb(prod, '2026-04-01', '2026-04-01')).balanced, true);

  // With the migration in place a new opening is stored in balance, and never without a named account.
  const db = await ready(await dbWithRounding(), '2026-04-01');
  await db.exec(read(V34));
  await fractions(db);
  const total = (await preview(db, '2026-04-01')).totals.expected_total;
  await rejects(post(db, '2026-04-01', total), 'OPENING_NOT_BALANCED');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);
  const done = await postWith(db, total, '5101');
  assert.deepEqual([Number((await stored(db)).d), Number(done.opening.rounding_amount)], [0, 0.0001]);
  assert.equal((await tb(db, '2026-04-01', '2026-04-01')).balanced, true);
  await rejects(db.query("select acc_post_journal_by_account(date '2026-04-02', 'x', 'x', 'manual', gen_random_uuid(), $1::jsonb, $2)", [JSON.stringify([
    { account_id: (await account(db, '5101')).id, debit: 10.00004, credit: 0 }, { account_id: (await account(db, '3101')).id, debit: 10.00004, credit: 0 },
    { account_id: (await account(db, '1101')).id, debit: 0, credit: 20.00008 }]), ACTOR]), 'UNBALANCED_JOURNAL');
});

test('reversal needs a reason, nets the books to zero, and lets a corrected opening be posted', { skip }, async () => {
  const db = await ready(await db0(), '2026-04-01');
  await rejects(call(db, 'acc_reverse_opening_balance', 'nothing there', ACTOR), 'OPENING_NOT_POSTED');
  const first = await post(db, '2026-04-01', '1305');
  await rejects(call(db, 'acc_reverse_opening_balance', '  ', ACTOR), 'REASON_REQUIRED');
  const reversed = await call(db, 'acc_reverse_opening_balance', 'Old ERP entries were corrected', ACTOR);
  assert.deepEqual([reversed.opening.id, reversed.opening.reversal_reason, !!reversed.opening.reversed_at], [first.opening.id, 'Old ERP entries were corrected', true]);
  const pair = (await db.query('select source_type, entry_date::text d, reverses_entry_id from acc_journal_entries order by created_at, journal_number')).rows;
  assert.deepEqual(pair.map(e => [e.source_type, e.d]), [['opening_balance', '2026-04-01'], ['opening_balance_reversal', '2026-04-01']]);
  assert.equal(pair[1].reverses_entry_id, first.opening.entry_id);
  assert.equal(await n(db, 'select count(*) n from (select account_id from acc_journal_lines group by 1 having sum(debit - credit) <> 0) x'), 0);
  const empty = await tb(db, '2026-04-01', '2026-04-30');
  assert.deepEqual([money(empty.totals.closing_debit), money(empty.totals.opening_debit), empty.balanced], ['0.00', '0.00', true]);
  await rejects(call(db, 'acc_reverse_opening_balance', 'twice', ACTOR), 'OPENING_NOT_POSTED');

  // the old ERP is corrected, the cutover moves, and a new opening is posted
  await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-06-21', 'cut over later', ACTOR]);
  const second = await post(db, '2026-06-21', (await preview(db, '2026-06-21')).totals.expected_total);
  assert.deepEqual([second.replayed, second.opening.id !== first.opening.id, second.opening.journal_number], [false, true, 'JE-2026-00003']);
  assert.equal(await n(db, 'select count(*) n from acc_opening_balances where reversed_at is null'), 1);
  assert.deepEqual((await db.query("select action from acc_setup_audit where area in ('opening_balance', 'cutover') order by id")).rows.map(r => r.action), ['set', 'post', 'reverse', 'change', 'post']);
});

test('native trial balance: the opening proves itself, later postings are movement, headings total their accounts', { skip }, async () => {
  const db = await ready(await db0(), '2026-04-01');
  const shown = await preview(db, '2026-04-01');
  await post(db, '2026-04-01', shown.totals.expected_total);
  const at = await tb(db, '2026-04-01', '2026-04-01');
  const net = (t, col) => Object.fromEntries(t.rows.filter(r => Number(r[`${col}_debit`]) - Number(r[`${col}_credit`]) !== 0).map(r => [r.account_code, money(Number(r[`${col}_debit`]) - Number(r[`${col}_credit`]))]));
  assert.deepEqual(net(at, 'closing'), rolled(shown), 'every row, headings included, equals the balance taken from the old ERP');
  assert.deepEqual(net(at, 'opening'), rolled(shown), 'on the cutover date the opening entry is the balance brought forward');
  assert.deepEqual([money(at.totals.debit), money(at.totals.credit), money(at.totals.closing_debit), money(at.totals.closing_credit), at.balanced, at.rows.length], ['0.00', '0.00', '1305.00', '1305.00', true, 19]);
  assert.deepEqual((await tb(db, '2026-03-01', '2026-03-31')).totals.accounts_with_figures, 0, 'nothing exists before the cutover');

  // a native sale after the cutover: 180.00 + 27.00 VAT
  const inv = await call(db, 'acc_save_invoice', invoicePayload({ invoice_date: '2026-04-10' }), ACTOR);
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  assert.deepEqual(await journalOf(db, posted.invoice.journal_entry_id), ['Receivables:207.00/0.00', 'Sales revenue:0.00/180.00', 'VAT:0.00/27.00']);
  await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '100.00', account_key: 'bank', payment_date: '2026-04-20', idempotency_key: 'p1' }, ACTOR);
  const april = await tb(db, '2026-04-01', '2026-04-30');
  const row = code => april.rows.find(r => r.account_code === code);
  assert.deepEqual([money(row('12').opening_debit), money(row('12').debit), money(row('12').credit), money(row('12').closing_debit)], ['230.00', '207.00', '100.00', '337.00']);
  assert.deepEqual([money(row('4101').opening_credit), money(row('4101').credit), money(row('4101').closing_credit)], ['200.00', '180.00', '380.00']);
  assert.deepEqual([money(row('1').opening_debit), money(row('1').debit), money(row('1').credit), money(row('1').closing_debit), row('1').level, row('1102').level], ['1305.00', '307.00', '100.00', '1512.00', 0, 2]);
  assert.deepEqual([money(april.totals.debit), money(april.totals.credit), money(april.totals.closing_debit), money(april.totals.closing_credit), april.balanced], ['307.00', '307.00', '1512.00', '1512.00', true]);
  // the same books read from a later date: April is now brought forward
  const may = await tb(db, '2026-05-01', '2026-05-31');
  assert.deepEqual([money(may.totals.opening_debit), money(may.totals.debit), money(may.totals.closing_debit), may.balanced], ['1512.00', '0.00', '1512.00', true]);
  await rejects(tb(db, '2026-05-01', '2026-04-01'), 'INVALID_DATE_RANGE');
});

test('cutover date and status: set through the function, audited, and reported with what is still missing', { skip }, async () => {
  const db = await db0({ gatesClosed: true });
  let status = await rpc(db, 'acc_setup_status()', []);
  assert.deepEqual([status.chart.accounts, status.posting_accounts.length, status.cutover_date, status.opening_balance, status.switches.native_bill_posting_enabled, status.source.accounts, status.source.not_in_chart],
    [0, 0, null, null, false, 19, 19]);
  await rejects(rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', [null, null, ACTOR]), 'CUTOVER_DATE_REQUIRED');
  const set = await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-04-01', null, ACTOR]);
  assert.deepEqual([set.changed, set.previous], [true, null]);
  assert.equal(await n(db, 'select count(*) n from acc_settings'), 1, 'a database without a settings row gets exactly one');
  assert.equal((await rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-04-01', null, ACTOR])).changed, false);
  await rejects(rpc(db, 'acc_set_cutover_date($1::date, $2, $3)', ['2026-05-01', ' ', ACTOR]), 'REASON_REQUIRED');
  await ready(db);
  await call(db, 'acc_create_fiscal_year_periods', 2026, ACTOR);
  await post(db, '2026-04-01', '1305');
  status = await rpc(db, 'acc_setup_status()', []);
  assert.deepEqual([status.chart.accounts, status.chart.imported, status.chart.without_type, status.chart.headings, status.posting_accounts.length, status.posting_accounts.every(p => p.type_ok)], [19, 19, 0, 8, 9, true]);
  assert.deepEqual([status.cutover_date, status.opening_balance.journal_number, money(status.opening_balance.total), status.periods.total, status.periods.cutover_period, status.native.before_cutover, status.native.unsanctioned],
    ['2026-04-01', 'JE-2026-00001', '1305.00', 12, '2026-04', 0, 0]);
  assert.deepEqual([status.source.entries, status.source.unposted, status.source.year_openings, status.source.not_in_chart, status.tax_codes.active], [9, 2, ['2025-01-01', '2026-01-01'], 0, 2]);
});

test('native documents still post, pay, credit and reverse after v18', { skip }, async () => {
  const db = await withAdjustmentNotes(await freshDb());
  await db.exec(read('acc-schema-v14-credits-refunds.sql'));
  await db.exec(LEDGER_DDL);
  await db.exec(read(V18));
  const bill = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  const postedBill = await call(db, 'acc_post_bill', bill, 1, ACTOR);
  assert.deepEqual(await journalOf(db, postedBill.bill.journal_entry_id), ['input_vat:18.75/0.00', 'payables:0.00/143.75', 'purchases:125.00/0.00']);
  const inv = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  assert.deepEqual(await journalOf(db, posted.invoice.journal_entry_id), ['output_vat:0.00/27.00', 'receivables:207.00/0.00', 'sales:0.00/180.00']);
  const pay = await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '207.00', account_key: 'bank', idempotency_key: 'p1' }, ACTOR);
  const lines = (await db.query('select id from acc_invoice_lines where invoice_id = $1', [posted.invoice.id])).rows;
  const paid = (await db.query('select version from acc_invoices where id = $1', [posted.invoice.id])).rows[0];
  const cn = await call(db, 'acc_issue_adjustment_note', { note_type: 'credit', reason: 'returned', idempotency_key: 'n1', doc_type: 'invoice', doc_id: posted.invoice.id,
    expected_version: paid.version, lines: [{ source_line_id: lines[0].id, qty: 1 }] }, ACTOR);
  assert.deepEqual(await journalOf(db, cn.note.journal_entry_id), ['output_vat:13.50/0.00', 'receivables:0.00/103.50', 'sales:90.00/0.00']);
  await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '103.50', account_key: 'bank', reason: 'returned', idempotency_key: 'r1' }, ACTOR);
  await call(db, 'acc_reverse_payment', pay.payment.id, 'test', ACTOR).catch(() => null); // refused while its credit is refunded; either way the books stay balanced
  const all = await tb(db, '2026-01-01', '2026-12-31');
  assert.equal(all.balanced, true);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries where source_type is null'), 0);
});
