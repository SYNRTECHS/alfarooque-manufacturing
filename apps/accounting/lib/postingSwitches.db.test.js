'use strict';
/* acc-schema-v28-posting-switches.sql: an administrator turns the native posting switches on from Accounting setup.
   Turning on is refused until posting accounts, cutover date, opening balance and an open period are in place (and,
   for sales invoices, ZATCA production onboarding); turning off is always possible. Every change is audited. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, call, rejects, ACTOR, CUTOVER } = require('./vouchersTestkit');
const { vouchersDb } = require('./vouchersTestkit');
const store = require('./accountingSetupStore');

const V28 = 'acc-schema-v28-posting-switches.sql';
const today = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

async function db28() {
  const db = await vouchersDb({ enabled: false });
  await db.exec(read('acc-schema-v15-zatca.sql'));
  await db.exec(read(V28));
  await db.query('update acc_settings set native_invoice_issuing_enabled = false, native_bill_posting_enabled = false, native_voucher_posting_enabled = false');
  return db;
}
const readiness = async (db, sw) => call(db, 'acc_posting_switch_readiness', sw);
const failing = r => r.checks.filter(c => !c.ok).map(c => c.key).sort();

async function satisfyBooks(db) {
  await call(db, 'acc_create_fiscal_year_periods', Number(today().slice(0, 4)), ACTOR);
  const cutover = (await db.query('select cutover_date::text d from acc_settings')).rows[0].d;
  const entry = (await db.query(`insert into acc_journal_entries (journal_number, entry_date, description, status)
                                 values ('JE-OPEN', $1, 'Opening', 'Draft') returning id`, [cutover])).rows[0].id;
  await db.query('insert into acc_opening_balances (cutover_date, entry_id, total, line_count) values ($1, $2, 100, 2)', [cutover, entry]);
  /* an opening whose journal is not posted does not count */
  assert.ok(failing(await readiness(db, 'native_bill_posting_enabled')).includes('opening_balance'));
  await db.query("update acc_journal_entries set status = 'Posted' where id = $1", [entry]);
}

test('v28: a switch is refused until every prerequisite is met; then it turns on, off, and each change is audited', { skip: !PGlite }, async () => {
  const db = await db28();
  const before = await readiness(db, 'native_bill_posting_enabled');
  assert.equal(before.ready, false);
  assert.ok(failing(before).includes('opening_balance'));
  await rejects(call(db, 'acc_set_posting_switch', 'native_bill_posting_enabled', true, 'go live with purchases', ACTOR), 'SWITCH_NOT_READY');
  assert.equal((await db.query('select native_bill_posting_enabled b from acc_settings')).rows[0].b, false);

  await satisfyBooks(db);
  const ready = await readiness(db, 'native_bill_posting_enabled');
  assert.deepEqual(failing(ready), [], JSON.stringify(ready.checks));
  await rejects(call(db, 'acc_set_posting_switch', 'native_bill_posting_enabled', true, 'go', ACTOR), 'REASON_REQUIRED');
  const on = await call(db, 'acc_set_posting_switch', 'native_bill_posting_enabled', true, 'go live with purchases', ACTOR);
  assert.equal(on.enabled, true);
  assert.equal((await db.query('select native_bill_posting_enabled b from acc_settings')).rows[0].b, true);

  /* the voucher switch is independent and the sales switch still needs ZATCA production onboarding */
  assert.equal((await readiness(db, 'native_voucher_posting_enabled')).ready, true);
  assert.deepEqual(failing(await readiness(db, 'native_invoice_issuing_enabled')), ['zatca_production']);
  await rejects(call(db, 'acc_set_posting_switch', 'native_invoice_issuing_enabled', true, 'start invoicing', ACTOR), 'SWITCH_NOT_READY');

  /* switching off needs no prerequisite; an unknown switch is refused */
  await db.query("update acc_periods set is_closed = true where current_date between start_date and end_date");
  const off = await call(db, 'acc_set_posting_switch', 'native_bill_posting_enabled', false, 'pause for the year-end check', ACTOR);
  assert.equal(off.enabled, false);
  await rejects(call(db, 'acc_set_posting_switch', 'native_whatever', true, 'nonsense here', ACTOR), 'UNKNOWN_SWITCH');
  await rejects(call(db, 'acc_set_posting_switch', 'native_bill_posting_enabled', false, 'no actor given', null), 'ACTOR_REQUIRED');
  /* OFF works even when a prerequisite cannot be read */
  await db.exec('alter table acc_zatca_config rename to acc_zatca_config_hidden');
  assert.equal((await call(db, 'acc_set_posting_switch', 'native_voucher_posting_enabled', false, 'emergency stop test', ACTOR)).enabled, false);
  await db.exec('alter table acc_zatca_config_hidden rename to acc_zatca_config');

  const audit = (await db.query('select switch_name, enabled, reason, actor from acc_posting_switch_audit order by id')).rows;
  assert.deepEqual(audit.map(a => [a.switch_name, a.enabled, a.reason, a.actor]),
    [['native_bill_posting_enabled', true, 'go live with purchases', ACTOR], ['native_bill_posting_enabled', false, 'pause for the year-end check', ACTOR],
     ['native_voucher_posting_enabled', false, 'emergency stop test', ACTOR]]);

  const all = await call(db, 'acc_posting_switches');
  assert.deepEqual(all.map(s => [s.switch, s.enabled]), [['native_bill_posting_enabled', false], ['native_invoice_issuing_enabled', false], ['native_voucher_posting_enabled', false]]);
  assert.equal(all[0].last_change.reason, 'pause for the year-end check');
});

test('v28 store: request shape is checked before the database; refusals keep their code', async () => {
  const calls = [];
  const sb = { rpc: async (fn, args) => { calls.push([fn, args]); return { data: null, error: { code: 'P0001', message: 'ACC:SWITCH_NOT_READY:opening_balance' } }; } };
  await assert.rejects(store.setSwitch(sb, { switch: 'x', enabled: true, reason: 'a reason' }, null), e => e.code === 'UNKNOWN_SWITCH' && e.status === 400);
  await assert.rejects(store.setSwitch(sb, { switch: 'native_bill_posting_enabled', enabled: 'yes', reason: 'a reason' }, null), e => e.code === 'INVALID_PATCH');
  await assert.rejects(store.setSwitch(sb, { switch: 'native_bill_posting_enabled', enabled: true, reason: ' ab ' }, null), e => e.code === 'REASON_REQUIRED');
  await assert.rejects(store.setSwitch(sb, { switch: 'native_bill_posting_enabled', enabled: true, reason: { a: 'object reason' } }, null), e => e.code === 'REASON_REQUIRED');
  assert.equal(calls.length, 0);
  await assert.rejects(store.setSwitch(sb, { switch: 'native_bill_posting_enabled', enabled: true, reason: 'go live now' }, null), e => e.code === 'SWITCH_NOT_READY' && e.status === 409);
  assert.deepEqual(calls[0][0], 'acc_set_posting_switch');
});
