'use strict';

/* Document numbering: the pure rules, and the counter function of migration v40 against a real disposable Postgres
   (PGlite) next to the real number generator of v05, so the preview text is proved equal to what the database issues. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const n = require('./numbering');
const store = require('./numberingStore');
const { pgDb } = require('./pgSupabaseTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const SQL = name => fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', name), 'utf8');
const V05 = SQL('acc-schema-v05-native-documents.sql');
const V40 = SQL('acc-schema-v40-numbering.sql');
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const skip = !PGlite;

test('formatNumber: a prefix without a trailing separator gets a dash, five digits', () => {
  assert.equal(n.formatNumber('INV', 2027, 1), 'INV-2027-00001');
  assert.equal(n.formatNumber('INV-', 2027, 42), 'INV-2027-00042');
  assert.equal(n.formatNumber('A/B_', 2027, 123456), 'A/B_2027-123456');
});

test('cleanPrefixes and cleanAdvance', () => {
  assert.deepEqual(n.cleanPrefixes({ invoice_prefix: ' SI- ', other: 'x' }), { invoice_prefix: 'SI-' });
  assert.throws(() => n.cleanPrefixes({ invoice_prefix: '' }), e => e.code === 'PREFIX_REQUIRED');
  assert.throws(() => n.cleanPrefixes({ bill_prefix: '-X' }), e => e.code === 'INVALID_PREFIX');
  assert.throws(() => n.cleanPrefixes({ bill_prefix: 'a b' }), e => e.code === 'INVALID_PREFIX');
  assert.throws(() => n.cleanPrefixes({ journal_prefix: 'ABCDEFGHIJKLM' }), e => e.code === 'INVALID_PREFIX');
  assert.throws(() => n.cleanPrefixes({}), e => e.code === 'NOTHING_TO_CHANGE');
  assert.deepEqual(n.cleanAdvance({ doc_type: 'invoice', year: '2027', last_no: '500', reason: ' continue paper book ' }), { doc_type: 'invoice', year: 2027, last_no: 500, reason: 'continue paper book' });
  assert.throws(() => n.cleanAdvance({ doc_type: 'Invoice', year: 2027, last_no: 5, reason: 'x' }), e => e.code === 'INVALID_DOC_TYPE');
  assert.throws(() => n.cleanAdvance({ doc_type: 'invoice', year: 1999, last_no: 5, reason: 'x' }), e => e.code === 'INVALID_YEAR');
  assert.throws(() => n.cleanAdvance({ doc_type: 'invoice', year: 2027, last_no: 0, reason: 'x' }), e => e.code === 'INVALID_NUMBER');
  assert.throws(() => n.cleanAdvance({ doc_type: 'invoice', year: 2027, last_no: 1.5, reason: 'x' }), e => e.code === 'INVALID_NUMBER');
  assert.throws(() => n.cleanAdvance({ doc_type: 'invoice', year: 2027, last_no: 5, reason: ' ' }), e => e.code === 'REASON_REQUIRED');
});

test('buildOverview: setting prefixes, fixed prefixes, counters, other years, unknown types', () => {
  const rows = n.buildOverview({ settings: { invoice_prefix: 'SI', bill_prefix: '', journal_prefix: 'JE-' },
    sequences: [{ doc_type: 'invoice', seq_year: 2027, last_no: '9' }, { doc_type: 'invoice', seq_year: 2026, last_no: 120 }, { doc_type: 'mystery', seq_year: 2027, last_no: 3 }], year: 2027 });
  const inv = rows.find(r => r.doc_type === 'invoice');
  assert.equal(inv.prefix, 'SI'); assert.equal(inv.last_no, 9); assert.equal(inv.next_number, 'SI-2027-00010'); assert.equal(inv.editable, true);
  assert.deepEqual(inv.years, [{ year: 2027, last_no: 9 }, { year: 2026, last_no: 120 }]);
  assert.equal(rows.find(r => r.doc_type === 'bill').next_number, 'BILL-2027-00001', 'an empty setting falls back to the database default');
  assert.equal(rows.find(r => r.doc_type === 'receipt').next_number, 'RCPT-2027-00001');
  assert.equal(rows.find(r => r.doc_type === 'receipt').editable, false);
  const unknown = rows.find(r => r.doc_type === 'mystery');
  assert.equal(unknown.last_no, 3); assert.equal(unknown.next_number, null);
});

async function fresh() {
  const db = new PGlite();
  await db.exec('create table acc_document_sequences (doc_type text not null, seq_year integer not null, last_no bigint not null default 0, primary key (doc_type, seq_year))');
  const start = V05.indexOf('create or replace function acc_next_document_number');
  await db.exec(V05.slice(start, V05.indexOf('end $$;', start) + 7));
  await db.exec('create table acc_settings (id uuid primary key default gen_random_uuid(), invoice_prefix text, bill_prefix text, journal_prefix text)');
  await db.exec("insert into acc_settings (invoice_prefix, bill_prefix, journal_prefix) values ('INV', 'BILL', 'JE')");
  await db.exec(V40);
  return db;
}

test('v40: the counter can only go up, atomically, with a reason, and is audited; the preview equals what is issued', { skip }, async () => {
  const db = await fresh();
  await db.exec(V40);   // re-runnable
  const issue = async (type, prefix) => (await db.query('select acc_next_document_number($1, 2027, $2) n', [type, prefix])).rows[0].n;
  assert.equal(await issue('invoice', 'INV'), n.formatNumber('INV', 2027, 1));
  assert.equal(await issue('invoice', 'INV'), n.formatNumber('INV', 2027, 2));
  const adv = (t, y, v, why = 'continue the paper book') => db.query('select acc_advance_document_sequence($1, $2, $3, $4, $5) r', [t, y, v, ACTOR, why]);
  assert.equal(Number((await adv('invoice', 2027, 100)).rows[0].r), 100);
  assert.equal(await issue('invoice', 'INV'), 'INV-2027-00101', 'the next number follows the raised counter');
  await assert.rejects(adv('invoice', 2027, 101), /ACC:NOT_HIGHER/);
  await assert.rejects(adv('invoice', 2027, 50), /ACC:NOT_HIGHER/);
  await assert.rejects(adv('invoice', 2027, 200, ' '), /ACC:REASON_REQUIRED/);
  await assert.rejects(adv('Invoice', 2027, 200), /ACC:INVALID_DOC_TYPE/);
  await assert.rejects(adv('invoice', 1999, 200), /ACC:INVALID_YEAR/);
  await assert.rejects(adv('invoice', 2027, 0), /ACC:INVALID_NUMBER/);
  assert.equal(Number((await adv('receipt', 2027, 7)).rows[0].r), 7, 'a type with no counter yet is created');
  assert.equal(await issue('receipt', 'RCPT-'), 'RCPT-2027-00008');
  const trail = (await db.query('select doc_type, old_no, new_no, reason from acc_numbering_audit order by id')).rows;
  assert.deepEqual(trail.map(t => [t.doc_type, Number(t.old_no), Number(t.new_no)]), [['invoice', 2, 100], ['receipt', 0, 7]]);
  await assert.rejects(db.query("update acc_numbering_audit set reason = 'x'"), /ACC:AUDIT_APPEND_ONLY/);
  await assert.rejects(db.query('delete from acc_numbering_audit'), /ACC:AUDIT_APPEND_ONLY/);
  await db.close();
});

test('store: overview, prefix change audited, advance through the function, refusals have fixed texts', { skip }, async () => {
  const db = await fresh();
  const sb = pgDb(db, { acc_advance_document_sequence: async a => { try { return { data: (await db.query('select acc_advance_document_sequence($1,$2,$3,$4,$5) r', [a.p_type, a.p_year, a.p_last_no, a.p_actor, a.p_reason])).rows[0].r, error: null }; } catch (error) { return { data: null, error }; } } });
  await db.query('select acc_next_document_number($1, 2027, $2)', ['journal', 'JE']);
  const o = await store.overview(sb, 2027);
  assert.equal(o.rows.find(r => r.doc_type === 'journal').last_no, 1);
  assert.equal(o.rows.find(r => r.doc_type === 'journal').next_number, 'JE-2027-00002');
  assert.deepEqual(await store.setPrefixes(sb, { invoice_prefix: 'SI-' }, ACTOR), { invoice_prefix: 'SI-' });
  assert.equal((await store.overview(sb, 2027)).rows.find(r => r.doc_type === 'invoice').next_number, 'SI-2027-00001');
  assert.equal((await db.query("select count(*)::int c from acc_numbering_audit where action = 'prefix'")).rows[0].c, 1);
  await assert.rejects(store.setPrefixes(sb, { invoice_prefix: 'x y' }, ACTOR), e => e.code === 'INVALID_PREFIX');
  assert.deepEqual(await store.advance(sb, { doc_type: 'invoice', year: 2027, last_no: 40, reason: 'paper book' }, ACTOR), { doc_type: 'invoice', year: 2027, last_no: 40 });
  await assert.rejects(store.advance(sb, { doc_type: 'invoice', year: 2027, last_no: 40, reason: 'again' }, ACTOR), e => e.code === 'NOT_HIGHER' && e.status === 409);
  await db.close();
});

test('a database fault never leaks its text', () => {
  assert.equal(store.fromDb({ message: 'could not find the function public.acc_advance_document_sequence', code: 'PGRST202' }).code, 'NUMBERING_NOT_INSTALLED');
  const generic = store.fromDb({ message: 'FATAL: password for 10.1.1.1' });
  assert.equal(generic.status, 500); assert.doesNotMatch(generic.message, /FATAL|10\.1/);
});
