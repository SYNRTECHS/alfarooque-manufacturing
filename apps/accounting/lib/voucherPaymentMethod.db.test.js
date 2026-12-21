'use strict';

/* The payment method chosen on a voucher (migration v47) on the real voucher schema (v05-v25) with the payment methods
   (v41): the database refuses a method that does not go through the voucher's account, an inactive one, a posted voucher
   and the wrong kind; the store sets it with the save, keeps a snapshot of its name, and drops it when the cash or bank
   account is changed. Posting works as before. Every figure is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PGlite, call, ACTOR, vouchersDb, save, post } = require('./vouchersTestkit');
const { pgSb } = require('./sourceSettlementsTestkit');
const { pgDb } = require('./pgSupabaseTestkit');
const store = require('./vouchersStore');

const SQL = name => fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', name), 'utf8');
const skip = !PGlite;

async function fresh() {
  const db = await vouchersDb();
  await db.exec(SQL('acc-schema-v41-payment-methods.sql'));
  await db.exec(SQL('acc-schema-v47-voucher-payment-method.sql'));
  const m = {};
  for (const [key, name, type, acct, active] of [['bank', 'Bank transfer', 'bank_transfer', db.money.bank, true], ['cash', 'Cash', 'cash', db.money.cash, true],
    ['dead', 'Old cash', 'cash', db.money.cash, false], ['petty', 'Petty', 'cash', db.money.petty, true]]) {
    m[key] = (await db.query('insert into acc_payment_methods (name, name_ar, method_type, money_account_id, is_active) values ($1, $2, $3, $4, $5) returning id', [name, `${name} ar`, type, acct, active])).rows[0].id;
  }
  /* acc_payment_methods came with nine seed rows; they have no money account, so they are not offered and never match */
  return { db, m, sb: { ...pgDb(db), rpc: pgSb(db).rpc } };
}
const receipt = (db, extra = {}) => ({ kind: 'receipt', counterpart: 'account', money_account_id: db.money.bank, lines: [{ account_id: null, credit: '10' }], ...extra });

test('v47: re-runnable; the method must fit the account, be active and sit on a draft of the right kind', { skip }, async () => {
  const { db, m } = await fresh();
  await db.exec(SQL('acc-schema-v47-voucher-payment-method.sql'));
  const d = await save(db, { kind: 'payment', party_name: 'Wood Supplier', amount: '75', money_account_id: db.money.bank });
  const id = d.voucher.id;
  const set = (voucher, method) => call(db, 'acc_set_voucher_payment_method', voucher, method, ACTOR);
  const ok = await set(id, m.bank);
  assert.equal(ok.payment_method.name, 'Bank transfer');
  await assert.rejects(set(id, m.cash), /ACC:METHOD_ACCOUNT_MISMATCH/, 'cash goes through another account than this voucher names');
  await assert.rejects(set(id, m.dead), /ACC:METHOD_ACCOUNT_MISMATCH|ACC:METHOD_INACTIVE/);
  await assert.rejects(set(id, '00000000-0000-4000-8000-0000000000ee'), /ACC:METHOD_NOT_FOUND/);
  await assert.rejects(set('00000000-0000-4000-8000-0000000000ee', m.bank), /ACC:NOT_FOUND/);
  await db.query("update acc_payment_methods set name = 'Renamed' where id = $1", [m.bank]);
  assert.equal((await db.query('select method_name from acc_voucher_payment_methods where voucher_id = $1', [id])).rows[0].method_name, 'Bank transfer', 'the voucher keeps the name it was given');
  assert.equal((await set(id, null)).payment_method, null);
  assert.equal((await db.query('select count(*)::int c from acc_voucher_payment_methods')).rows[0].c, 0);
  const inactive = await save(db, { kind: 'payment', party_name: 'X', amount: '5', money_account_id: db.money.cash });
  await assert.rejects(set(inactive.voucher.id, m.dead), /ACC:METHOD_INACTIVE/);
  const journal = await save(db, { kind: 'transfer', money_account_id: db.money.bank, to_money_account_id: db.money.cash, amount: '5' });
  await assert.rejects(set(journal.voucher.id, m.bank), /ACC:METHOD_NOT_FOR_KIND/);

  /* a posted voucher keeps its method and cannot get or lose one */
  const p = await save(db, { kind: 'payment', party_name: 'Y', amount: '20', money_account_id: db.money.bank });
  await set(p.voucher.id, m.bank);
  await post(db, p);
  await assert.rejects(set(p.voucher.id, null), /ACC:NOT_DRAFT/);
  await assert.rejects(db.query('delete from acc_voucher_payment_methods where voucher_id = $1', [p.voucher.id]), /ACC:NOT_DRAFT/);
  await assert.rejects(db.query("update acc_voucher_payment_methods set method_name = 'x' where voucher_id = $1", [p.voucher.id]), /ACC:NOT_DRAFT/);
  assert.equal((await db.query('select method_name from acc_voucher_payment_methods where voucher_id = $1', [p.voucher.id])).rows[0].method_name, 'Renamed');
  await db.close();
});

test('store: the method is saved with the voucher, read back, listed, cleared when the account changes, refused before saving', { skip }, async () => {
  const { db, m, sb } = await fresh();
  const base = { party_name: 'Wood Supplier', amount: '75' };
  const body = (extra = {}) => ({ ...base, money_account_id: db.money.bank, ...extra });
  const created = await store.saveDraft(sb, 'payment', body({ payment_method_id: m.bank }), ACTOR, { headerKey: 'k-1' });
  assert.equal(created.payment_method.name, 'Bank transfer');
  const read = await store.getVoucher(sb, 'payment', created.voucher.id);
  assert.deepEqual([read.payment_method.id, read.payment_method.type], [m.bank, 'bank_transfer']);

  /* a refused choice leaves nothing behind: no voucher is saved */
  const before = (await db.query('select count(*)::int c from acc_vouchers')).rows[0].c;
  await assert.rejects(store.saveDraft(sb, 'payment', body({ money_account_id: db.money.cash, payment_method_id: m.bank }), ACTOR, { headerKey: 'k-2' }), e => e.code === 'METHOD_ACCOUNT_MISMATCH' && e.status === 409);
  await assert.rejects(store.saveDraft(sb, 'payment', body({ money_account_id: db.money.cash, payment_method_id: m.dead }), ACTOR, { headerKey: 'k-3' }), e => e.code === 'METHOD_INACTIVE');
  await assert.rejects(store.saveDraft(sb, 'payment', body({ payment_method_id: 'nope' }), ACTOR, { headerKey: 'k-4' }), e => e.code === 'INVALID_INPUT');
  assert.equal((await db.query('select count(*)::int c from acc_vouchers')).rows[0].c, before);

  /* an edit that says nothing about the method keeps it; changing the account drops it; an explicit null clears it */
  const same = await store.saveDraft(sb, 'payment', { ...body(), expected_version: created.voucher.version }, ACTOR, { id: created.voucher.id });
  assert.equal(same.payment_method.id, m.bank);
  const moved = await store.saveDraft(sb, 'payment', { ...body({ money_account_id: db.money.cash }), expected_version: same.voucher.version }, ACTOR, { id: created.voucher.id });
  assert.equal(moved.payment_method, null, 'the cash account is not the bank transfer method\'s account');
  const again = await store.saveDraft(sb, 'payment', { ...body({ money_account_id: db.money.cash, payment_method_id: m.cash }), expected_version: moved.voucher.version }, ACTOR, { id: created.voucher.id });
  assert.equal(again.payment_method.name, 'Cash');
  const cleared = await store.saveDraft(sb, 'payment', { ...body({ money_account_id: db.money.cash, payment_method_id: null }), expected_version: again.voucher.version }, ACTOR, { id: created.voucher.id });
  assert.equal(cleared.payment_method, null);

  /* the list and the Excel rows carry the method name */
  await store.saveDraft(sb, 'payment', body({ payment_method_id: m.bank, reference: 'R-9' }), ACTOR, { headerKey: 'k-5' });
  const rows = (await store.exportVouchers(sb, 'payment', new URLSearchParams())).vouchers;
  assert.deepEqual(rows.map(v => v.payment_method_name).sort(), ['Bank transfer', null].sort());
  await db.close();
});

test('without v47 nothing about payment methods can break a save, a read or a list', { skip }, async () => {
  const db = await vouchersDb();
  const sb = { ...pgDb(db), rpc: pgSb(db).rpc };
  const doc = await store.saveDraft(sb, 'payment', { party_name: 'A', amount: '5', money_account_id: db.money.bank, payment_method_id: '00000000-0000-4000-8000-0000000000aa' }, ACTOR, { headerKey: 'x-1' })
    .catch(e => e);
  /* the method table does not exist: the check is skipped, the voucher saves, the set is a quiet no-op */
  assert.ok(doc.voucher, doc.message || 'saved');
  assert.equal(doc.payment_method, null);
  assert.equal((await store.getVoucher(sb, 'payment', doc.voucher.id)).payment_method, null);
  await db.close();
});
