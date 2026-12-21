'use strict';

/* Payment methods: the pure rules, and the store against a real disposable Postgres (PGlite) with migration v41
   applied over stand-ins for the cash / bank accounts and the chart. The seed rows are SmartLife's nine methods. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const m = require('./paymentMethods');
const store = require('./paymentMethodsStore');
const { pgDb } = require('./pgSupabaseTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const V41 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v41-payment-methods.sql'), 'utf8');
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const CHART = '00000000-0000-4000-8000-0000000000c1';
const MONEY = '00000000-0000-4000-8000-0000000000d1';
const MONEY_OFF = '00000000-0000-4000-8000-0000000000d2';
const skip = !PGlite;

test('cleanMethod checks every field', () => {
  assert.deepEqual(m.cleanMethod({ name: ' Visa ', method_type: 'card', commission_pct: '2.5', statement_text: '', is_default: true }),
    { name: 'Visa', method_type: 'card', commission_pct: 2.5, statement_text: null, is_default: true });
  assert.throws(() => m.cleanMethod({ name: '', method_type: 'cash' }), e => e.code === 'NAME_REQUIRED');
  assert.throws(() => m.cleanMethod({ name: 'x', method_type: 'barter' }), e => e.code === 'INVALID_TYPE');
  assert.throws(() => m.cleanMethod({ name: 'x', method_type: 'card', commission_pct: 101 }), e => e.code === 'INVALID_COMMISSION');
  assert.throws(() => m.cleanMethod({ name: 'x', method_type: 'card', commission_pct: -1 }), e => e.code === 'INVALID_COMMISSION');
  assert.throws(() => m.cleanMethod({ name: 'x', method_type: 'card', money_account_id: 'nope' }), e => e.code === 'INVALID_ACCOUNT');
  assert.throws(() => m.cleanMethod({ name: 'x', method_type: 'card', is_default: true, is_active: false }), e => e.code === 'DEFAULT_INACTIVE');
  assert.deepEqual(m.cleanMethod({ is_active: false }, { partial: true }), { is_active: false });
  assert.equal(m.cleanMethod({ money_account_id: '' }, { partial: true }).money_account_id, null);
});

async function fresh() {
  const db = new PGlite();
  await db.exec(`
    create table acc_chart_of_accounts (id uuid primary key, account_code text);
    create table acc_money_accounts (id uuid primary key, kind text, name text, name_ar text, account_id uuid references acc_chart_of_accounts (id), is_active boolean default true);`);
  await db.query("insert into acc_chart_of_accounts values ($1, '1030105')", [CHART]);
  await db.query("insert into acc_money_accounts (id, kind, name, account_id, is_active) values ($1, 'bank', 'Bank C', $2, true), ($3, 'bank', 'Old', $2, false)", [MONEY, CHART, MONEY_OFF]);
  await db.exec(V41);
  return { db, sb: pgDb(db) };
}

test('v41: re-runnable, nine seed methods once, no stored money, audit append-only', { skip }, async () => {
  const { db } = await fresh();
  await db.exec(V41);
  const rows = (await db.query('select * from acc_payment_methods order by sort_order')).rows;
  assert.equal(rows.length, 9, 'running it twice does not duplicate the seed');
  assert.deepEqual(rows.map(r => r.ledger_account_code), ['1030101', '10303001', '1030102', '1030103', '1030101', '1030101', '10303002', '1030104', '10303003']);
  assert.deepEqual([...new Set(rows.map(r => r.method_type))].sort(), ['bank_transfer', 'card', 'cash']);
  assert.ok(rows.every(r => r.source_system === 'smartlife' && !r.money_account_id && !r.is_default && r.is_active));
  await assert.rejects(db.query("insert into acc_payment_methods (name, method_type) values ('Cash', 'cash'), ('cash ', 'cash')"), /unique|duplicate/i);
  await db.query("insert into acc_payment_method_audit (action) values ('x')");
  await assert.rejects(db.query("update acc_payment_method_audit set action = 'y'"), /ACC:AUDIT_APPEND_ONLY/);
  await db.close();
});

test('store: list, add, link sets the ledger account, one default, deactivate, refusals', { skip }, async () => {
  const { db, sb } = await fresh();
  let l = await store.list(sb);
  assert.equal(l.methods.length, 9); assert.equal(l.unlinked, 9, 'the seed has no account to post to, and the screen can say so');
  assert.deepEqual(l.money_accounts.map(a => a.id), [MONEY], 'inactive accounts are not offered');
  assert.equal(l.money_accounts[0].account_code, '1030105');

  const made = await store.create(sb, { name: 'Mada', method_type: 'card', commission_pct: 1.5, statement_text: 'Mada payment' }, ACTOR);
  await assert.rejects(store.create(sb, { name: ' mada ', method_type: 'card' }, ACTOR), e => e.code === 'DUPLICATE_NAME');
  const linked = await store.update(sb, made.id, { money_account_id: MONEY, ledger_account_code: 'ignored' }, ACTOR);
  assert.equal(linked.money_account_id, MONEY); assert.equal(linked.ledger_account_code, '1030105', 'the ledger account follows the linked money account');
  await assert.rejects(store.update(sb, made.id, { money_account_id: MONEY_OFF }, ACTOR), e => e.code === 'ACCOUNT_INACTIVE');
  await assert.rejects(store.update(sb, made.id, { money_account_id: '00000000-0000-4000-8000-0000000000ff' }, ACTOR), e => e.code === 'INVALID_ACCOUNT');

  const first = (await store.list(sb)).methods[0];
  await store.update(sb, first.id, { is_default: true }, ACTOR);
  await store.update(sb, made.id, { is_default: true }, ACTOR);
  l = await store.list(sb);
  assert.deepEqual(l.methods.filter(x => x.is_default).map(x => x.name), ['Mada'], 'only one default');
  const off = await store.update(sb, made.id, { is_active: false }, ACTOR);
  assert.equal(off.is_active, false); assert.equal(off.is_default, false, 'deactivating drops the default');
  await assert.rejects(store.update(sb, made.id, { is_default: true }, ACTOR), e => e.code === 'DEFAULT_INACTIVE');
  await assert.rejects(store.update(sb, made.id, {}, ACTOR), e => e.code === 'NOTHING_TO_CHANGE');
  await assert.rejects(store.update(sb, '00000000-0000-4000-8000-0000000000fe', { notes: 'x' }, ACTOR), e => e.code === 'METHOD_NOT_FOUND');
  assert.equal((await db.query('select count(*)::int c from acc_payment_method_audit')).rows[0].c, 5, 'one audit row per change that was made, none for refused ones');
  await db.close();
});

test('a database fault never leaks its text', () => {
  assert.equal(store.fromDb({ message: 'relation "acc_payment_methods" does not exist', code: '42P01' }).code, 'METHODS_NOT_INSTALLED');
  const generic = store.fromDb({ message: 'timeout contacting 10.2.2.2 as admin' });
  assert.equal(generic.status, 500); assert.doesNotMatch(generic.message, /10\.2|admin/);
});

test('voucher forms are offered only the active methods that go through an active cash or bank account', async () => {
  const { paymentMethodOptions } = require('./vouchersStore');
  const rows = [
    { id: 'a', name: 'Cash', name_ar: 'نقدا', method_type: 'cash', money_account_id: 'm1', is_default: true },
    { id: 'b', name: 'Visa', name_ar: 'فيزا', method_type: 'card', money_account_id: 'm2', is_default: false },        // its account is inactive
    { id: 'c', name: 'Cheque', name_ar: null, method_type: 'cheque', money_account_id: null, is_default: false },     // no account yet
  ];
  const fake = res => ({ from: () => { const q = { select: () => q, eq: () => q, order: () => q, then: (ok, no) => Promise.resolve(res).then(ok, no) }; return q; } });
  const money = [{ id: 'm1', is_active: true }, { id: 'm2', is_active: false }];
  assert.deepEqual((await paymentMethodOptions(fake({ data: rows, error: null }), money)).map(x => x.id), ['a']);
  assert.deepEqual(await paymentMethodOptions(fake({ data: null, error: { code: '42P01' } }), money), [], 'before v41 the form just has no method list');
  assert.deepEqual(await paymentMethodOptions({ from: () => { throw new Error('boom'); } }, money), []);
});
