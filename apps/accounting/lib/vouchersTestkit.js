'use strict';

/* Test-only helpers for vouchers, transfers and manual journals (migration v25): a disposable in-process Postgres
   (PGlite) with v05, v12, v13, v14, v16, v18, v19 (the settlement kit), then v23 (reports) and v25 applied last, a small
   made-up chart with cash/bank accounts, and helpers that read ledger facts. Nothing here touches the shared database.
   Every figure used with it is made up. */

const assert = require('node:assert/strict');
const { PGlite, read, call, rejects, n, money, invoicePayload, billPayload, journalOf, ACTOR, TAX_5, TAX_15 } = require('./nativeDbTestkit');
const { settlementDb, sourceDoc, CUTOVER, V19 } = require('./sourceSettlementsTestkit');

const V20 = 'acc-schema-v20-function-grants.sql';
const V23 = 'acc-schema-v23-native-reports.sql';
const V25 = 'acc-schema-v25-vouchers-journals.sql';

/* v23's view reads these columns of the ledger copy; the settlement kit's stand-in tables do not have them. */
const REPORT_COLUMNS = `
  alter table erp_smartlife_journal_entries add column if not exists entry_number text, add column if not exists description text,
    add column if not exists reference_number text, add column if not exists related_id text, add column if not exists entry_seq bigint;
  alter table erp_smartlife_journal_lines add column if not exists cost_center_id text, add column if not exists cost_center_name text,
    add column if not exists cost_center_number text, add column if not exists statement text;`;

/* Accounts beside the nine posting accounts the base kit creates (named after their posting key). */
const EXTRA_ACCOUNTS = [
  ['E1', 'rent', 'Expense', true, true], ['E2', 'fuel', 'Expense', true, true], ['A9', 'petty', 'Asset', true, true],
  ['R9', 'other_income', 'Revenue', true, true], ['Q1', 'capital', 'Equity', true, true], ['L9', 'accrued', 'Liability', true, true],
  ['U1', 'untyped', null, true, true], ['H1', 'heading', 'Expense', false, true], ['X1', 'inactive', 'Expense', true, false],
];

const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const account = async (db, name) => (await one(db, 'select id from acc_chart_of_accounts where name = $1', [name])).id;

/* options: enabled (the release switch, default on), cutover (default the settlement kit's), roles (create the three
   Supabase roles before v25 so its grants can be checked), moneyAccounts (default on: Bank, Cash and Petty). */
async function vouchersDb({ enabled = true, cutover = CUTOVER, roles = false, moneyAccounts = true } = {}) {
  const db = await settlementDb({ cutover });
  await db.exec(REPORT_COLUMNS);
  await db.exec(read(V23));
  if (roles) await db.exec('create role anon; create role authenticated; create role service_role;');
  await db.exec(read(V25));
  for (const [code, name, type, postable, active] of EXTRA_ACCOUNTS) {
    await db.query('insert into acc_chart_of_accounts (account_code, name, account_type, is_postable, is_active) values ($1, $2, $3, $4, $5)',
      [code, name, type, postable, active]);
  }
  db.money = {};
  if (moneyAccounts) {
    for (const [key, name, kind, acc] of [['bank', 'Main bank', 'bank', 'bank'], ['cash', 'Cash box', 'cash', 'cash'], ['petty', 'Petty cash', 'cash', 'petty']]) {
      db.money[key] = (await call(db, 'acc_save_money_account', { name, kind, account_id: await account(db, acc) }, ACTOR)).money_account.id;
    }
  }
  if (enabled) await db.query('update acc_settings set native_voucher_posting_enabled = true');
  return db;
}

let seq = 0;
const key = () => `v-${++seq}-${Math.random()}`;

const save = (db, payload) => call(db, 'acc_save_voucher', { idempotency_key: key(), voucher_date: '2026-12-05', ...payload }, ACTOR);
const post = (db, doc, allowControl = false) => call(db, 'acc_post_voucher', doc.voucher.id, doc.voucher.kind, doc.voucher.version, ACTOR, allowControl);
const reverse = (db, doc, reason = 'entered by mistake', date = '2026-12-10') =>
  call(db, 'acc_reverse_voucher', doc.voucher.id, doc.voucher.kind, reason, doc.voucher.version, ACTOR, date);
const allocate = (db, doc, allocations, k = key()) =>
  call(db, 'acc_allocate_voucher', { voucher_id: doc.voucher.id, kind: doc.voucher.kind, expected_version: doc.voucher.version, idempotency_key: k, allocations }, ACTOR);
const doc = (db, id) => call(db, 'acc_voucher_doc', id);
const blockers = async (db, id, allow = false) => (await call(db, 'acc_voucher_blockers', id, allow)).blockers;

/* A posted native sales invoice / purchase bill of a party, dated after the cutover. */
async function postedInvoice(db, customer, lines, over = {}) {
  const inv = await call(db, 'acc_save_invoice', invoicePayload({ customer_name: customer, invoice_date: '2026-12-02', lines, ...over }), ACTOR);
  return (await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR));
}
async function postedBill(db, vendor, over = {}) {
  const bill = await call(db, 'acc_save_bill', billPayload({ vendor_name: vendor, bill_date: '2026-12-02', ...over }), ACTOR);
  return (await call(db, 'acc_post_bill', bill.bill.id, 1, ACTOR));
}

/* Balance (debit - credit) of every account that has ledger lines, by account name. */
async function ledger(db) {
  const rows = (await db.query(`select c.name, sum(l.debit - l.credit) b from acc_journal_lines l
    join acc_journal_entries e on e.id = l.entry_id and e.status = 'Posted'
    join acc_chart_of_accounts c on c.id = l.account_id group by c.name order by c.name`)).rows;
  return Object.fromEntries(rows.map(r => [r.name, money(r.b)]).filter(([, b]) => b !== '0.00' && b !== '-0.00'));
}

/* Everything a refused call must leave untouched: numbers, payments, allocations, journal, vouchers, audit. */
async function snapshot(db) {
  const rows = async sql => (await db.query(sql)).rows.map(r => Object.values(r).join(':')).join(' | ');
  return {
    sequences: await rows('select doc_type, seq_year, last_no from acc_document_sequences order by 1, 2'),
    payments: await rows('select count(*), count(*) filter (where reversed_at is not null), coalesce(sum(amount), 0) from acc_payments'),
    allocations: await rows('select count(*), coalesce(sum(amount), 0) from acc_payment_allocations'),
    entries: await rows('select count(*), coalesce(sum(total_debit), 0) from acc_journal_entries'),
    lines: await rows('select count(*), coalesce(sum(debit), 0), coalesce(sum(credit), 0) from acc_journal_lines'),
    vouchers: await rows('select status, count(*), coalesce(sum(version), 0) from acc_vouchers group by status order by status'),
    voucherLines: await rows('select count(*), coalesce(sum(amount), 0) from acc_voucher_lines'),
    audit: await rows('select (select count(*) from acc_voucher_audit), (select count(*) from acc_document_audit)'),
    documents: await rows(`select 'i', status, count(*), sum(paid_amount) from acc_invoices group by status
                           union all select 'b', status, count(*), sum(paid_amount) from acc_bills group by status order by 1, 2`),
  };
}

/* A call is refused with the code and leaves no trace. */
async function refuses(db, fn, code) {
  const before = await snapshot(db);
  await rejects(fn(), code);
  assert.deepEqual(await snapshot(db), before, `${code}: a refused call writes nothing and consumes no number`);
}

/* The books balance: every entry on its own, the v18 trial balance, and the v23 trial balance (own figures per account). */
async function assertBooksBalance(db, label = '') {
  const broken = await n(db, `select count(*) n from acc_journal_entries e
    where e.total_debit <> e.total_credit
       or e.total_debit <> (select coalesce(sum(debit), 0) from acc_journal_lines where entry_id = e.id)
       or e.total_credit <> (select coalesce(sum(credit), 0) from acc_journal_lines where entry_id = e.id)`);
  assert.equal(broken, 0, `${label} every journal entry has debit = credit = its lines`);
  const v18 = (await one(db, "select acc_native_trial_balance('2026-12-01'::date, '2100-01-01'::date) r")).r;
  assert.equal(v18.balanced, true, `${label} the v18 trial balance is balanced`);
  const v23 = (await one(db, "select acc_report_trial_balance('2026-12-01'::date, '2100-01-01'::date, 'native') r")).r;
  const sum = k => v23.rows.reduce((t, r) => t + Math.round(Number(r[k]) * 100), 0);
  assert.equal(sum('own_debit'), sum('own_credit'), `${label} v23 trial balance: movement debit = movement credit`);
  assert.equal(sum('own_opening'), 0, `${label} v23 trial balance: opening balances net to zero`);
  assert.equal(sum('own_closing'), 0, `${label} v23 trial balance: closing balances net to zero`);
  /* The report and the ledger agree account by account. */
  const led = await ledger(db);
  const fromReport = Object.fromEntries(v23.rows.filter(r => Math.round(Number(r.own_closing) * 100) !== 0).map(r => [r.name, money(r.own_closing)]));
  assert.deepEqual(fromReport, led, `${label} v23 trial balance closing = ledger balance, account by account`);
  return v23;
}

module.exports = { PGlite, read, call, rejects, n, money, journalOf, ACTOR, TAX_5, TAX_15, CUTOVER, V19, V20, V23, V25,
  vouchersDb, sourceDoc, one, account, key, save, post, reverse, allocate, doc, blockers, postedInvoice, postedBill,
  ledger, snapshot, refuses, assertBooksBalance, invoicePayload, billPayload };
