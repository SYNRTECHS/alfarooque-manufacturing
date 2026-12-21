'use strict';

/* Bank reconciliation: the pure rules, and the store against a real disposable Postgres (PGlite) with migration v39
   applied over a stand-in for the ledger's counted-lines function. The database itself proves: a line is cleared once,
   a completed reconciliation is immutable, the audit table is append-only, one open reconciliation per account.
   A made-up bank account 1030101: opening statement balance 1,000.00; lines up to 2027-01-31 below, worked out beside them. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const r = require('./bankRecon');
const store = require('./bankReconStore');
const { pgDb } = require('./pgSupabaseTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const V39 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v39-bank-reconciliation.sql'), 'utf8');
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const skip = !PGlite;

test('cleanReconciliation checks account, date and amounts', () => {
  assert.deepEqual(r.cleanReconciliation({ account_code: ' 1030101 ', statement_date: '2027-01-31', statement_balance: '1234.5', notes: '' }),
    { account_code: '1030101', statement_date: '2027-01-31', statement_balance: 1234.5, notes: null });
  assert.throws(() => r.cleanReconciliation({ account_code: '', statement_date: '2027-01-31', statement_balance: 1 }), e => e.code === 'ACCOUNT_REQUIRED');
  assert.throws(() => r.cleanReconciliation({ account_code: '1', statement_date: '2027-02-30', statement_balance: 1 }), e => e.code === 'INVALID_DATE');
  assert.throws(() => r.cleanReconciliation({ account_code: '1', statement_date: '2027-01-31', statement_balance: '' }), e => e.code === 'INVALID_AMOUNT');
  assert.throws(() => r.cleanReconciliation({ account_code: '1', statement_date: '2027-01-31', statement_balance: 'x' }), e => e.code === 'INVALID_AMOUNT');
  assert.deepEqual(r.cleanReconciliation({ statement_balance: '5' }, { partial: true }), { statement_balance: 5 });
  assert.equal(r.cleanReconciliation({ account_code: '1', statement_date: '2027-01-31', statement_balance: -50 }).statement_balance, -50, 'an overdraft is a negative balance');
});

test('cleanTicks refuses malformed lines and oversized requests', () => {
  assert.deepEqual(r.cleanTicks([{ src: 'imported', entry_key: '7', line_key: 'a' }]), [{ src: 'imported', entry_key: '7', line_key: 'a' }]);
  assert.throws(() => r.cleanTicks([{ src: 'other', entry_key: '7', line_key: 'a' }]), e => e.code === 'INVALID_TICKS');
  assert.throws(() => r.cleanTicks([{ src: 'native', entry_key: '', line_key: 'a' }]), e => e.code === 'INVALID_TICKS');
  assert.throws(() => r.cleanTicks('no'), e => e.code === 'INVALID_TICKS');
  assert.throws(() => r.cleanTicks(Array.from({ length: 2001 }, () => ({ src: 'native', entry_key: '1', line_key: '1' }))), e => e.code === 'TOO_MANY_TICKS');
});

test('summarize: opening + ticked = cleared; difference to the statement; half a halala is the limit', () => {
  const lines = [{ src: 'native', entry_key: '1', line_key: 'a', debit: 500, credit: 0 }, { src: 'native', entry_key: '2', line_key: 'a', debit: 0, credit: 200.0049 },
    { src: 'native', entry_key: '3', line_key: 'a', debit: 90, credit: 0 }];
  const ticked = new Set([r.lineId(lines[0]), r.lineId(lines[1])]);
  const s = r.summarize({ opening_balance: 1000, statement_balance: 1300, lines, ticked });
  assert.equal(s.ticked_net, 299.9951); assert.equal(s.cleared_balance, 1299.9951); assert.equal(s.difference, 0.0049); assert.equal(s.balanced, true);
  assert.equal(s.uncleared_count, 1); assert.equal(s.uncleared_net, 90);
  assert.equal(r.summarize({ opening_balance: 1000, statement_balance: 1300.01, lines, ticked }).balanced, false);
});

/* Stand-in for the ledger's counted lines: every test line is an imported or native line of 1030101 or of another account. */
const LEDGER_DDL = `
  create table test_ledger_lines (src text, entry_key text, line_key text, entry_date date, entry_no text, reference text, line_description text,
    entry_description text, debit numeric, credit numeric, entry_order numeric, line_seq numeric, account_code text);
  create function acc_ledger_eligible_lines(p_branch text) returns table (src text, entry_key text, line_key text, entry_date date, entry_no text, reference text,
    line_description text, entry_description text, debit numeric, credit numeric, entry_order numeric, line_seq numeric, account_code text)
    language sql stable as $$ select * from test_ledger_lines $$;`;
/* [src, entry_key, line_key, date, debit, credit, account] */
const LINES = [
  ['imported', '10', 'a', '2027-01-05', 500, 0, '1030101'],      // deposit
  ['imported', '11', 'a', '2027-01-10', 0, 200, '1030101'],      // payment
  ['native', '12', 'a', '2027-01-20', 300, 0, '1030101'],        // deposit
  ['native', '13', 'a', '2027-01-30', 0, 50, '1030101'],         // payment still outstanding at the bank
  ['native', '14', 'a', '2027-02-10', 25, 0, '1030101'],         // after the statement date
  ['native', '15', 'a', '2027-01-15', 999, 0, '10303001'],       // another account
];

async function fresh() {
  const db = new PGlite();
  await db.exec(LEDGER_DDL);
  for (const [i, l] of LINES.entries()) {
    await db.query('insert into test_ledger_lines values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)', [l[0], l[1], l[2], l[3], `E${l[1]}`, `R${l[1]}`, 'line', 'entry', l[4], l[5], i, 1, l[6]]);
  }
  await db.exec(V39);
  const rpcs = { acc_recon_candidate_lines: async a => { try { return { data: (await db.query('select acc_recon_candidate_lines($1,$2,$3) r', [a.p_account, a.p_to, a.p_recon])).rows[0].r, error: null }; } catch (error) { return { data: null, error }; } } };
  return { db, sb: pgDb(db, rpcs) };
}
const tick = (src, key) => ({ src, entry_key: key, line_key: 'a' });

test('the database holds the rules itself', { skip }, async () => {
  const { db } = await fresh();
  await db.exec(V39);   // re-runnable
  await db.query("insert into acc_bank_reconciliations (id, account_code, statement_date, statement_balance) values ('00000000-0000-4000-8000-000000000001', '1030101', '2027-01-31', 1)");
  await assert.rejects(db.query("insert into acc_bank_reconciliations (account_code, statement_date, statement_balance) values ('1030101', '2027-02-28', 2)"), /unique|duplicate/i, 'one open per account');
  await db.query("insert into acc_bank_reconciliation_lines (reconciliation_id, src, entry_key, line_key, amount) values ('00000000-0000-4000-8000-000000000001', 'native', '12', 'a', 300)");
  await db.query("insert into acc_bank_reconciliations (id, account_code, statement_date, statement_balance) values ('00000000-0000-4000-8000-000000000002', '10303001', '2027-01-31', 1)");
  await assert.rejects(db.query("insert into acc_bank_reconciliation_lines (reconciliation_id, src, entry_key, line_key, amount) values ('00000000-0000-4000-8000-000000000002', 'native', '12', 'a', 300)"), /unique|duplicate/i, 'a line is cleared once');
  await db.query("update acc_bank_reconciliations set status = 'completed' where id = '00000000-0000-4000-8000-000000000001'");
  await assert.rejects(db.query("delete from acc_bank_reconciliation_lines where entry_key = '12'"), /ACC:RECONCILIATION_LOCKED/);
  await assert.rejects(db.query("insert into acc_bank_reconciliation_lines (reconciliation_id, src, entry_key, line_key, amount) values ('00000000-0000-4000-8000-000000000001', 'native', '13', 'a', -50)"), /ACC:RECONCILIATION_LOCKED/);
  await assert.rejects(db.query("update acc_bank_reconciliations set statement_balance = 5 where id = '00000000-0000-4000-8000-000000000001'"), /ACC:RECONCILIATION_LOCKED/);
  await assert.rejects(db.query("delete from acc_bank_reconciliations where id = '00000000-0000-4000-8000-000000000001'"), /ACC:RECONCILIATION_LOCKED/);
  await db.query("update acc_bank_reconciliations set status = 'open' where id = '00000000-0000-4000-8000-000000000001'");
  await db.query("insert into acc_bank_recon_audit (action) values ('x')");
  await assert.rejects(db.query("update acc_bank_recon_audit set action = 'y'"), /ACC:AUDIT_APPEND_ONLY/);
  await db.close();
});

test('the candidate function lists the account up to the date, with the book balance', { skip }, async () => {
  const { db } = await fresh();
  const res = (await db.query("select acc_recon_candidate_lines('1030101', '2027-01-31', null) r")).rows[0].r;
  assert.equal(res.rows.length, 4);
  assert.equal(Number(res.book_balance), 550);       // 500 - 200 + 300 - 50
  assert.deepEqual(res.rows.map(x => x.entry_key), ['10', '11', '12', '13']);
  await assert.rejects(db.query("select acc_recon_candidate_lines('', '2027-01-31', null)"), /ACC:ACCOUNT_REQUIRED/);
  await db.close();
});

test('store: tick, reach the statement, complete, then chain the next one from it', { skip }, async () => {
  const { db, sb } = await fresh();
  /* first reconciliation: the bank's statement on 2027-01-31 ends at 1,600.00; opening 1,000.00 entered for the first one */
  const first = await store.create(sb, { account_code: '1030101', statement_date: '2027-01-31', statement_balance: 1600, opening_balance: 1000 }, ACTOR);
  assert.equal(Number(first.opening_balance), 1000);
  await assert.rejects(store.create(sb, { account_code: '1030101', statement_date: '2027-02-28', statement_balance: 1 }, ACTOR), e => e.code === 'ALREADY_OPEN');

  let g = await store.get(sb, first.id);
  assert.equal(g.lines.length, 4); assert.equal(g.book_balance, 550);
  assert.equal(g.summary.balanced, false); assert.equal(g.summary.difference, 600);
  await assert.rejects(store.complete(sb, first.id, ACTOR), e => e.code === 'NOTHING_TICKED');

  /* the amounts come from the ledger, whatever the request says */
  await store.setTicks(sb, first.id, { add: [{ ...tick('imported', '10'), amount: 99999 }, tick('imported', '11'), tick('native', '12')] }, ACTOR);
  g = await store.get(sb, first.id);
  assert.equal(g.summary.ticked_net, 600);          // 500 - 200 + 300
  assert.equal(g.summary.cleared_balance, 1600);
  assert.equal(g.summary.difference, 0); assert.equal(g.summary.balanced, true);
  assert.equal(g.summary.uncleared_count, 1);        // the 50 payment is still outstanding at the bank
  await assert.rejects(store.setTicks(sb, first.id, { add: [tick('native', '14')] }, ACTOR), e => e.code === 'LINE_NOT_AVAILABLE', 'a line after the statement date');
  await assert.rejects(store.setTicks(sb, first.id, { add: [tick('native', '15')] }, ACTOR), e => e.code === 'LINE_NOT_AVAILABLE', 'a line of another account');

  const done = await store.complete(sb, first.id, ACTOR);
  assert.equal(done.status, 'completed'); assert.equal(done.completed_by, ACTOR);
  await assert.rejects(store.setTicks(sb, first.id, { remove: [tick('native', '12')] }, ACTOR), e => e.code === 'RECONCILIATION_LOCKED');
  await assert.rejects(store.update(sb, first.id, { statement_balance: 5 }, ACTOR), e => e.code === 'RECONCILIATION_LOCKED');
  await assert.rejects(store.remove(sb, first.id, ACTOR), e => e.code === 'RECONCILIATION_LOCKED');

  /* the second one opens from the first one's statement balance and cannot go back in time */
  await assert.rejects(store.create(sb, { account_code: '1030101', statement_date: '2027-01-31', statement_balance: 1 }, ACTOR), e => e.code === 'DATE_NOT_AFTER_PREVIOUS');
  const second = await store.create(sb, { account_code: '1030101', statement_date: '2027-02-28', statement_balance: 1575, opening_balance: 7 }, ACTOR);
  assert.equal(Number(second.opening_balance), 1600, 'the entered opening is ignored once a completed one exists');
  g = await store.get(sb, second.id);
  assert.deepEqual(g.lines.map(l => l.entry_key), ['13', '14'], 'cleared lines are not offered again');
  await store.setTicks(sb, second.id, { add: [tick('native', '13'), tick('native', '14')] }, ACTOR);
  assert.equal((await store.get(sb, second.id)).summary.balanced, true);   // 1600 - 50 + 25 = 1575
  /* the first cannot be reopened while a newer one exists */
  await assert.rejects(store.reopen(sb, first.id, ACTOR, 'x'), e => e.code === 'NOT_LATEST');
  await store.complete(sb, second.id, ACTOR);
  await assert.rejects(store.reopen(sb, second.id, ACTOR, ' '), e => e.code === 'REASON_REQUIRED');
  const reopened = await store.reopen(sb, second.id, ACTOR, 'bank sent a corrected statement');
  assert.equal(reopened.status, 'open');
  await store.update(sb, second.id, { statement_balance: 1574 }, ACTOR);
  assert.equal((await store.get(sb, second.id)).summary.balanced, false);
  await assert.rejects(store.complete(sb, second.id, ACTOR), e => e.code === 'NOT_BALANCED');
  await store.remove(sb, second.id, ACTOR);

  const trail = (await db.query('select action from acc_bank_recon_audit order by id')).rows.map(x => x.action);
  assert.ok(['create', 'ticks', 'complete', 'reopen', 'update', 'delete'].every(a => trail.includes(a)), trail.join(','));
  await db.close();
});

test('store: a ledger line that changed under a tick stops completion', { skip }, async () => {
  const { db, sb } = await fresh();
  const rec = await store.create(sb, { account_code: '1030101', statement_date: '2027-01-31', statement_balance: 1300, opening_balance: 1000 }, ACTOR);
  await store.setTicks(sb, rec.id, { add: [tick('imported', '10'), tick('imported', '11')] }, ACTOR);   // 500 - 200 = 300 -> 1300
  await db.query("update test_ledger_lines set debit = 510 where entry_key = '10'");
  await assert.rejects(store.complete(sb, rec.id, ACTOR), e => e.code === 'TICK_STALE');
  await db.query("delete from test_ledger_lines where entry_key = '11'");
  const g = await store.get(sb, rec.id);
  assert.equal(g.stale_ticks, 1);
  await db.close();
});

test('a database fault never leaks its text', () => {
  assert.equal(store.fromDb({ message: 'relation "acc_bank_reconciliations" does not exist', code: '42P01' }).code, 'RECON_NOT_INSTALLED');
  const generic = store.fromDb({ message: 'connection to 10.0.0.1 refused, password=secret' });
  assert.equal(generic.status, 500); assert.doesNotMatch(generic.message, /10\.0|secret/);
});
