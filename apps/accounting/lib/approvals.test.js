'use strict';

/* Approval workflows: the pure rules, the database gate and approval function of migration v43, and the posting gate
   in lib/vouchersStore.js, against a real disposable Postgres (PGlite) holding the voucher schema (v05-v25).
   Posting itself is left switched off in these databases: a voucher that passes the gate is then refused by the
   posting switch (VOUCHER_POSTING_DISABLED), which proves the gate let it through and posted nothing. */

const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('./approvals');
const store = require('./approvalsStore');
const vstore = require('./vouchersStore');
const { PGlite, read, call, ACTOR } = require('./nativeDbTestkit');
const { vouchersDb, save, account } = require('./vouchersTestkit');
const { pgSb } = require('./sourceSettlementsTestkit');
const { pgDb } = require('./pgSupabaseTestkit');

const skip = !PGlite;
const V43 = 'acc-schema-v43-approvals.sql';
const V49 = 'acc-schema-v49-bill-approvals.sql';
const { billPayload } = require('./nativeDbTestkit');
const OTHER = '00000000-0000-4000-8000-0000000000bb';

test('cleanRule: kind, amount, defaults', () => {
  assert.deepEqual(a.cleanRule({ kind: 'payment', min_amount: '5000.5' }), { kind: 'payment', min_amount: 5000.5, require_other_person: true, is_active: true });
  assert.deepEqual(a.cleanRule({ kind: 'journal', min_amount: '', require_other_person: false, is_active: false }), { kind: 'journal', min_amount: 0, require_other_person: false, is_active: false });
  assert.throws(() => a.cleanRule({ kind: 'invoice', min_amount: 1 }), e => e.code === 'INVALID_KIND');
  assert.throws(() => a.cleanRule({ kind: 'payment', min_amount: -1 }), e => e.code === 'INVALID_AMOUNT');
  assert.throws(() => a.cleanRule({ kind: 'payment', min_amount: 'x' }), e => e.code === 'INVALID_AMOUNT');
});

test('needOf and buildQueue', () => {
  assert.equal(a.needOf(null), 'none'); assert.equal(a.needOf({ required: false }), 'none');
  assert.equal(a.needOf({ required: true, ok: true }), 'approved');
  assert.equal(a.needOf({ required: true, ok: false, same_person: true }), 'other_person');
  assert.equal(a.needOf({ required: true, ok: false, approved: true, valid: false }), 'stale');
  assert.equal(a.needOf({ required: true, ok: false, approved: false }), 'pending');
  const rules = [{ kind: 'payment', min_amount: 1000, require_other_person: true, is_active: true }, { kind: 'receipt', min_amount: 0, require_other_person: true, is_active: false }];
  const drafts = [
    { id: 'p1', kind: 'payment', amount: 2000, voucher_date: '2026-12-02', version: 2, created_by: 'u1' },
    { id: 'p2', kind: 'payment', amount: 999, voucher_date: '2026-12-03', version: 1, created_by: 'u1' },   // below the minimum
    { id: 'p3', kind: 'payment', amount: 5000, voucher_date: '2026-12-04', version: 3, created_by: 'u1' },
    { id: 'p4', kind: 'payment', amount: 5000, voucher_date: '2026-12-05', version: 1, created_by: 'u1' },
    { id: 'r1', kind: 'receipt', amount: 9000, voucher_date: '2026-12-06', version: 1, created_by: 'u1' },    // rule inactive
  ];
  const approvals = [{ voucher_id: 'p1', approved_version: 2, approved_by: 'u2' }, { voucher_id: 'p3', approved_version: 2, approved_by: 'u2' }, { voucher_id: 'p4', approved_version: 1, approved_by: 'u1' }];
  const q = a.buildQueue({ rules, drafts, approvals });
  assert.deepEqual(q.map(r => [r.id, r.need]), [['p4', 'other_person'], ['p3', 'stale'], ['p1', 'approved']]);
});

async function fresh() {
  const db = await vouchersDb({ enabled: false });
  /* v32's approval table, exactly as v32 creates it (v32 itself needs the whole ledger copy, which these tests do not use) */
  await db.exec(`create table if not exists acc_journal_approvals (
    voucher_id uuid primary key references acc_vouchers(id) on delete cascade, approved_version integer not null, approved_by uuid,
    approved_at timestamptz not null default now(), note text check (note is null or length(note) <= 500));`);
  await db.exec(read(V43));
  await db.exec(read(V49));
  /* reads and writes from the PGlite client, function calls with named arguments from the settlement kit's */
  return { db, sb: { ...pgDb(db, {}), rpc: pgSb(db).rpc } };
}
const journal = async (db, amount) => {
  const rent = await account(db, 'rent'), capital = await account(db, 'capital');
  return save(db, { kind: 'journal', reference: 'Test', lines: [{ account_id: rent, debit: String(amount) }, { account_id: capital, credit: String(amount) }] });
};

test('v43: re-runnable; the gate follows rules, versions and people; the audit is append-only', { skip }, async () => {
  const { db } = await fresh();
  await db.exec(read(V43));
  const d = await journal(db, 200);
  const id = d.voucher.id;
  let g = await call(db, 'acc_voucher_approval_gate', id);
  assert.equal(g.required, false); assert.equal(g.ok, true, 'no rule, nothing asked');
  await db.query("insert into acc_approval_rules (kind, min_amount) values ('journal', 100)");
  g = await call(db, 'acc_voucher_approval_gate', id);
  assert.equal(g.required, true); assert.equal(g.ok, false); assert.equal(g.approved, false);
  await assert.rejects(call(db, 'acc_approve_voucher', id, d.voucher.version, 'ok', ACTOR), /ACC:SAME_PERSON/, 'the preparer cannot approve');
  await call(db, 'acc_approve_voucher', id, d.voucher.version, 'checked', OTHER);
  g = await call(db, 'acc_voucher_approval_gate', id);
  assert.equal(g.ok, true); assert.equal(g.valid, true); assert.equal(g.approved_by, OTHER);
  await assert.rejects(call(db, 'acc_approve_voucher', id, d.voucher.version + 5, '', OTHER), /ACC:STALE_VERSION/);
  await db.query("update acc_approval_rules set min_amount = 500 where kind = 'journal'");
  assert.equal((await call(db, 'acc_voucher_approval_gate', id)).required, false, 'below the minimum, no approval needed');
  await db.query("update acc_approval_rules set min_amount = 100, require_other_person = false where kind = 'journal'");
  const same = await journal(db, 300);
  await call(db, 'acc_approve_voucher', same.voucher.id, same.voucher.version, '', ACTOR);
  assert.equal((await call(db, 'acc_voucher_approval_gate', same.voucher.id)).ok, true, 'a rule that does not ask for another person accepts the preparer');
  await db.query("update acc_approval_rules set require_other_person = true where kind = 'journal'");
  const g2 = await call(db, 'acc_voucher_approval_gate', same.voucher.id);
  assert.equal(g2.same_person, true); assert.equal(g2.ok, false, 'an approval by the preparer given before the rule asked for another person no longer counts');
  await assert.rejects(call(db, 'acc_voucher_approval_gate', '00000000-0000-4000-8000-0000000000ee'), /ACC:NOT_FOUND/);
  const trail = (await db.query("select action from acc_approval_audit")).rows;
  assert.equal(trail.length, 2);
  await assert.rejects(db.query("update acc_approval_audit set action = 'x'"), /ACC:AUDIT_APPEND_ONLY/);
  await assert.rejects(db.query('delete from acc_approval_audit'), /ACC:AUDIT_APPEND_ONLY/);
  await db.close();
});

test('posting gate: no rule posts as before; a rule stops an unapproved voucher; a stale or self approval does not count', { skip }, async () => {
  const { db, sb } = await fresh();
  const d = await journal(db, 200);
  const post = () => vstore.postVoucher(sb, 'journal', d.voucher.id, d.voucher.version, ACTOR);
  /* no rule: the gate asks nothing, and the (switched off) posting is what refuses */
  await assert.rejects(post(), e => e.code === 'VOUCHER_POSTING_DISABLED');
  await db.query("insert into acc_approval_rules (kind, min_amount) values ('journal', 100)");
  await assert.rejects(post(), e => e.code === 'APPROVAL_REQUIRED' && e.status === 409);
  await store.approve(sb, d.voucher.id, d.voucher.version, 'looks right', OTHER);
  await assert.rejects(post(), e => e.code === 'VOUCHER_POSTING_DISABLED', 'approved by another person: the gate passes');
  /* an approval by the preparer does not satisfy a rule that asks for another person */
  const mine = await journal(db, 250);
  await db.query("update acc_approval_rules set require_other_person = false");
  await store.approve(sb, mine.voucher.id, mine.voucher.version, '', ACTOR);
  await db.query("update acc_approval_rules set require_other_person = true");
  await assert.rejects(vstore.postVoucher(sb, 'journal', mine.voucher.id, mine.voucher.version, ACTOR), e => e.code === 'APPROVAL_SAME_PERSON');
  await db.close();
});

test('store: rules saved and audited, queue lists what needs approval, approve refusals have fixed texts', { skip }, async () => {
  const { db, sb } = await fresh();
  const rule = await store.saveRule(sb, { kind: 'payment', min_amount: '100' }, ACTOR);
  assert.equal(rule.min_amount, 100);
  await store.saveRule(sb, { kind: 'payment', min_amount: '150', require_other_person: false }, ACTOR);
  assert.equal((await db.query("select count(*)::int c from acc_approval_rules")).rows[0].c, 1, 'one rule per kind');
  const rules = await store.listRules(sb);
  assert.equal(rules.length, 6, 'five voucher kinds and purchase invoices'); assert.equal(rules.find(r => r.kind === 'payment').rule.min_amount, 150); assert.equal(rules.find(r => r.kind === 'receipt').rule, null);
  assert.deepEqual((await db.query("select action from acc_approval_audit order by id")).rows.map(r => r.action), ['rule_create', 'rule_update']);
  await assert.rejects(store.saveRule(sb, { kind: 'x' }, ACTOR), e => e.code === 'INVALID_KIND');
  await assert.rejects(store.approve(sb, 'nope', 1, '', ACTOR), e => e.code === 'INVALID_ID');
  await assert.rejects(store.approve(sb, '00000000-0000-4000-8000-0000000000ee', 1, '', ACTOR), e => e.code === 'NOT_FOUND' && e.status === 404);
  assert.deepEqual(await store.queue(sb), [], 'no drafts yet');
  await db.close();
});

test('a database fault never leaks its text', () => {
  assert.equal(store.fromDb({ message: 'function acc_approve_voucher does not exist', code: '42883' }).code, 'APPROVALS_NOT_INSTALLED');
  const generic = store.fromDb({ message: 'connection refused 10.4.4.4 user=postgres' });
  assert.equal(generic.status, 500); assert.doesNotMatch(generic.message, /10\.4|postgres/);
});

test('v49: purchase invoices follow the same rules: gate, other person, stale after an edit, queue, posting refusal', { skip }, async () => {
  const { db, sb } = await fresh();
  await db.exec(read(V49));   // re-runnable
  const saved = await call(db, 'acc_save_bill', billPayload({ vendor_name: 'Acme', bill_date: '2026-12-02' }), ACTOR);
  const id = saved.bill.id, version = saved.bill.version;
  const gate = () => call(db, 'acc_bill_approval_gate', id);
  assert.equal((await gate()).ok, true, 'no rule, nothing asked');
  assert.equal(await store.billPostingRefusal(sb, id), null);
  await store.saveRule(sb, { kind: 'bill', min_amount: '1' }, ACTOR);          // the kind is accepted since v49
  assert.equal((await gate()).required, true);
  const refusal = await store.billPostingRefusal(sb, id);
  assert.deepEqual([refusal.code, refusal.status], ['APPROVAL_REQUIRED', 409]);
  assert.equal((await store.queue(sb)).find(r => r.id === id).need, 'pending');
  await assert.rejects(store.approve(sb, id, version, 'mine', ACTOR, 'bill'), e => e.code === 'SAME_PERSON' && e.status === 409);
  await store.approve(sb, id, version, 'checked the supplier invoice', OTHER, 'bill');
  assert.equal((await gate()).ok, true); assert.equal(await store.billPostingRefusal(sb, id), null);
  assert.equal((await store.queue(sb)).find(r => r.id === id).need, 'approved');
  /* an edit moves the version: the approval is stale and posting is refused again */
  await db.query('update acc_bills set version = version + 1 where id = $1', [id]);
  assert.equal((await store.billPostingRefusal(sb, id)).code, 'APPROVAL_REQUIRED');
  assert.equal((await store.queue(sb)).find(r => r.id === id).need, 'stale');
  await assert.rejects(store.approve(sb, id, version, '', OTHER, 'bill'), e => e.code === 'STALE_VERSION');
  /* below the minimum amount: nothing asked */
  await store.saveRule(sb, { kind: 'bill', min_amount: '1000000' }, ACTOR);
  assert.equal(await store.billPostingRefusal(sb, id), null);
  /* a bill that does not exist is the posting function's to refuse */
  assert.equal(await store.billPostingRefusal(sb, '00000000-0000-4000-8000-0000000000ee'), null);
  assert.ok((await db.query("select count(*)::int c from acc_approval_audit where action = 'approve_bill'")).rows[0].c >= 1);
  await db.close();
});
