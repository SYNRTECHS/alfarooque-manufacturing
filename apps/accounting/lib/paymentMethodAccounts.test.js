'use strict';

/* Migration v46: cash / bank accounts for the nine payment methods, created through the voucher rules (v25) over the
   chart accounts the methods name. Run on the voucher schema with the seven real account numbers as made-up chart rows:
   six are typed postable assets, one is untyped and must be refused, so its methods stay unlinked. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PGlite, read, vouchersDb, one } = require('./vouchersTestkit');

const SQL = name => fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', name), 'utf8');
const V41 = SQL('acc-schema-v41-payment-methods.sql');
const V46 = SQL('acc-schema-v46-money-accounts-for-payment-methods.sql');
void read;
const skip = !PGlite;

/* [code, type]: 1030104 has no type yet */
const CHART = [['1030101', 'Asset'], ['10303001', 'Asset'], ['1030102', 'Asset'], ['1030103', 'Asset'], ['1030104', null], ['10303002', 'Asset'], ['10303003', 'Asset']];

async function fresh() {
  const db = await vouchersDb({ moneyAccounts: false });
  for (const [code, type] of CHART) await db.query('insert into acc_chart_of_accounts (account_code, name, name_ar, account_type, is_postable, is_active) values ($1, $2, $3, $4, true, true)', [code, `Acct ${code}`, `حساب ${code}`, type]);
  await db.exec(V41);
  return db;
}
const methods = db => db.query("select name, ledger_account_code code, money_account_id is not null linked from acc_payment_methods order by sort_order").then(r => r.rows);

test('v46: money accounts through the voucher rules, the methods linked, the untyped account skipped, re-runnable', { skip }, async () => {
  const db = await fresh();
  const before = (await db.query('select count(*)::int c from acc_chart_of_accounts')).rows[0].c;
  await db.exec(V46);
  const made = (await db.query('select m.kind, c.account_code from acc_money_accounts m join acc_chart_of_accounts c on c.id = m.account_id order by c.account_code')).rows;
  assert.deepEqual(made, [{ kind: 'bank', account_code: '1030101' }, { kind: 'bank', account_code: '1030102' }, { kind: 'bank', account_code: '1030103' },
    { kind: 'cash', account_code: '10303001' }, { kind: 'cash', account_code: '10303002' }, { kind: 'cash', account_code: '10303003' }], 'cash boxes under 10303, the rest bank; 1030104 refused');
  const m = await methods(db);
  assert.equal(m.length, 9);
  assert.deepEqual(m.filter(x => !x.linked).map(x => x.code), ['1030104'], 'only the method on the untyped account stays unlinked');
  assert.equal(m.filter(x => x.linked).length, 8, 'the three methods on 1030101 share its one money account');
  assert.equal((await db.query('select count(distinct money_account_id)::int c from acc_payment_methods where money_account_id is not null')).rows[0].c, 6);
  assert.equal((await db.query('select count(*)::int c from acc_chart_of_accounts')).rows[0].c, before, 'no chart account was created');
  assert.equal((await db.query('select count(*)::int c from acc_journal_entries')).rows[0].c, 0, 'nothing was posted');
  const again = (await db.query('select count(*)::int c from acc_money_accounts')).rows[0].c;
  await db.exec(V46);
  assert.equal((await db.query('select count(*)::int c from acc_money_accounts')).rows[0].c, again, 're-running creates nothing');
  /* once the accountant types the account, a re-run finishes the job */
  await db.query("update acc_chart_of_accounts set account_type = 'Asset' where account_code = '1030104'");
  await db.exec(V46);
  assert.equal((await methods(db)).filter(x => !x.linked).length, 0);
  assert.equal((await one(db, "select count(*)::int c from acc_money_accounts m join acc_chart_of_accounts c on c.id = m.account_id where c.account_code = '1030104'")).c, 1);
  await db.close();
});

test('v46 does nothing, and says so, before v25 or v41 exist', { skip }, async () => {
  const db = new PGlite();
  await db.exec(V46);   // must not raise
  await db.close();
});
