'use strict';

/* The invoice chain, duplicate protection and re-issue under REAL concurrency: many independent connections to a real
   PostgreSQL server (one psql process per call, started at the same moment), not PGlite. Proves that the counter is
   never used twice and never skips, that the chain never forks, that one document is stored once, that one sending
   attempt is handed to one caller and recorded once, and that a rejected document gets exactly one replacement,
   whatever races.

   It needs a THROWAWAY database that already has migrations v05–v22 and nothing of value in it: it empties the
   acc_zatca_* tables of that database. It refuses any database whose name does not start with af_zatca2_, and it is
   skipped unless these are set (it never guesses a server):
     ZATCA_PG_PSQL       full path of psql
     ZATCA_PG_DATABASE   af_zatca2_…            (the throwaway database)
     PGHOST PGPORT PGUSER PGPASSWORD             the usual libpq variables
   Run: node --test lib/zatcaLifecycle.pg.test.js */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { INITIAL_PIH } = require('./zatcaPhase2');

const PSQL = process.env.ZATCA_PG_PSQL || '';
const DB = process.env.ZATCA_PG_DATABASE || '';
const configured = !!(PSQL && DB && process.env.PGHOST && process.env.PGPORT && process.env.PGUSER && process.env.PGPASSWORD);
const skip = !configured ? 'set ZATCA_PG_PSQL, ZATCA_PG_DATABASE and the PG* variables to run against a throwaway PostgreSQL database' : false;
if (configured && !/^af_zatca2_[a-z0-9_]+$/.test(DB)) throw new Error(`refusing to run: ${DB} is not a throwaway af_zatca2_ database`);

/* One statement batch in its own session. Resolves with the unaligned output; rejects with psql's error text. */
function session(sql) {
  return new Promise((resolve, reject) => {
    const child = spawn(PSQL, ['-d', DB, '-At', '-q', '-v', 'ON_ERROR_STOP=1', '-f', '-'], { env: { ...process.env, PGCLIENTENCODING: 'UTF8', PGOPTIONS: '-c client_min_messages=warning' }, windowsHide: true });
    let out = ''; let err = '';
    child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err.trim() || `psql exited ${code}`))));
    child.stdin.end(sql);
  });
}
const json = async sql => JSON.parse(await session(sql));
const lit = value => `$zj$${JSON.stringify(value)}$zj$::jsonb`;
const ACTOR = '11111111-1111-4111-8111-111111111111';
const XML = n => `<Invoice><cbc:ID>INV-PG-${n}</cbc:ID></Invoice>`;
let seq = 0;
function document(over = {}) {
  seq += 1;
  return { environment: 'sandbox', mode: 'reporting', document_type: 'invoice', document_key: `pgtest:${process.pid}:${seq}`, note_id: null, document_number: `INV-PG-${String(seq).padStart(5, '0')}`,
    document_uuid: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, invoice_hash: `PGHASH-${process.pid}-${seq}`, qr: 'QR', signed_xml: XML(seq), issued_at: '2026-12-10T06:00:00Z', deadline_at: '2026-12-11T06:00:00Z', prepared_by: ACTOR, ...over };
}
const commit = payload => json(`select acc_zatca_commit_submission(${lit(payload)})`);
const reissue = payload => json(`select acc_zatca_reissue_submission(${lit(payload)})`);
/* What the application does: sign on the head it knows, and sign again when told the head has moved. */
async function store(call, doc, stats) {
  let head = { last_icv: 0, last_hash: INITIAL_PIH };
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = await call({ ...doc, icv: head.last_icv + 1, previous_hash: head.last_hash });
    if (result.outcome !== 'chain_moved') return result;
    if (stats) stats.moved += 1;
    head = { last_icv: result.last_icv, last_hash: result.last_hash };
  }
  throw new Error('the chain head never held still');
}
async function chain() {
  const rows = (await session("select icv || '|' || previous_hash || '|' || invoice_hash from acc_zatca_submissions where environment = 'sandbox' order by icv")).split(/\r?\n/).filter(Boolean).map(l => l.split('|'));
  const head = (await session("select last_icv || '|' || last_hash from acc_zatca_chain_heads where environment = 'sandbox'")).split('|');
  return { rows, head };
}
function assertChain({ rows, head }, expected) {
  assert.equal(rows.length, expected, 'every document is on the chain exactly once');
  assert.deepEqual(rows.map(r => Number(r[0])), rows.map((_, i) => i + 1), 'counters are 1..n: none skipped, none used twice');
  rows.forEach((r, i) => assert.equal(r[1], i === 0 ? INITIAL_PIH : rows[i - 1][2], `the previous hash of counter ${r[0]} is the hash of counter ${Number(r[0]) - 1}`));
  assert.deepEqual([Number(head[0]), head[1]], [rows.length, rows[rows.length - 1][2]], 'the head is the last document');
}

let invoiceId = null;
test('setup: an empty chain and one posted native invoice in the throwaway database', { skip }, async () => {
  assert.equal(await session('select current_database()'), DB);
  assert.equal(await session('select database_is_test and not production_enabled from acc_zatca_config'), 't', 'the database must be flagged as a test database with production off');
  await session(`truncate acc_zatca_submission_events, acc_zatca_submissions; update acc_zatca_chain_heads set last_icv = 0, last_hash = '${INITIAL_PIH}';`);
  const today = new Date().toISOString().slice(0, 10);
  invoiceId = await session(`select acc_save_invoice(${lit({ customer_name: 'SYNTHETIC PG TEST CUSTOMER', invoice_date: today, idempotency_key: `pgtest-${process.pid}-${Date.now()}`, lines: [{ description: 'SYNTHETIC line', qty: 1, unit_price: '100.00', tax_rate: 15 }] })}, '${ACTOR}'::uuid)->'invoice'->>'id'`);
  assert.match(invoiceId, /^[0-9a-f-]{36}$/);
  assert.equal(await session(`select acc_post_invoice('${invoiceId}', 1, '${ACTOR}')->'invoice'->>'status'`), 'Posted');
});

test('production sales cannot be claimed twice after a stale or failed attempt', { skip }, async () => {
  assert.equal(await session('select database_is_test and not production_enabled from acc_zatca_config'), 't');
  const patch = readFileSync(path.join(__dirname, '../../../supabase/acc-zatca-production-claim.sql'), 'utf8');
  await session(patch);
  const doc = document({ environment: 'production', invoice_id: invoiceId, icv: 1, previous_hash: INITIAL_PIH });
  // Use one uncommitted transaction in the isolated database. The test contacts no gateway.
  const answer = await session(`
    begin;
    update acc_zatca_config set database_is_test = false, production_enabled = true, active_environment = 'production';
    create temp table probe as select (acc_zatca_commit_submission(${lit(doc)})->'submission'->>'id')::uuid as id;
    select acc_zatca_claim_submission(id, now(), 300)->>'claimed' from probe;
    select acc_zatca_claim_submission(id, now() + interval '10 minutes', 300)->>'claimed' from probe;
    update acc_zatca_submissions set status = 'failed', failure_kind = 'transport' where id = (select id from probe);
    select acc_zatca_claim_submission(id, now() + interval '20 minutes', 300)->>'claimed' from probe;
    select attempt_count from acc_zatca_submissions where id = (select id from probe);
    rollback;
  `);
  assert.deepEqual(answer.split(/\r?\n/), ['true', 'false', 'false', '1']);
});

test('a session that holds the chain head makes the next one wait, and the waiter is told the head has moved', { skip }, async () => {
  const a = document({ invoice_id: invoiceId, icv: 1, previous_hash: INITIAL_PIH });
  const b = document({ invoice_id: invoiceId, icv: 1, previous_hash: INITIAL_PIH });
  const tag = `zatca-pg-holder-${process.pid}`;
  const holder = session(`set application_name = '${tag}'; begin; select acc_zatca_commit_submission(${lit(a)}); select pg_sleep(3); commit;`);
  /* Start the second session only once the holder really has the row lock and is sleeping inside its transaction:
     a fixed delay is not enough on a busy machine, where starting psql alone can take longer than the delay. */
  for (let i = 0; ; i++) {
    const sleeping = await session(`select count(*) from pg_stat_activity where application_name = '${tag}' and state = 'active' and query like '%pg_sleep%'`);
    if (sleeping === '1') break;
    if (i > 200) throw new Error('the holder session never reached its sleep');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const started = Date.now();
  const waiter = await commit(b);
  const waited = Date.now() - started;
  await holder;
  assert.ok(waited >= 900, `the second session waited for the lock (${waited} ms)`);
  assert.deepEqual([waiter.outcome, waiter.last_icv, waiter.last_hash], ['chain_moved', 1, a.invoice_hash], 'it did not take counter 1 as well');
  const again = await commit({ ...b, icv: 2, previous_hash: a.invoice_hash });
  assert.deepEqual([again.outcome, again.submission.icv], ['created', 2]);
  assertChain(await chain(), 2);
});

test('8 sessions storing 40 different documents at once: counters 1..n without a gap, one unbroken chain', { skip }, async () => {
  const before = (await chain()).rows.length;
  const stats = { moved: 0 };
  const workers = Array.from({ length: 8 }, () => (async () => { const made = []; for (let i = 0; i < 5; i++) made.push(await store(commit, document({ invoice_id: invoiceId }), stats)); return made; })());
  const results = (await Promise.all(workers)).flat();
  assert.deepEqual([results.length, results.every(r => r.outcome === 'created')], [40, true]);
  assert.equal(new Set(results.map(r => r.submission.icv)).size, 40, 'no two documents share a counter');
  assert.ok(stats.moved > 0, `the sessions really collided (${stats.moved} attempts were told the head had moved)`);
  assertChain(await chain(), before + 40);
});

test('the same document from 10 sessions at once is stored once', { skip }, async () => {
  const before = (await chain()).rows.length;
  const doc = document({ invoice_id: invoiceId });
  const results = await Promise.all(Array.from({ length: 10 }, () => store(commit, doc)));
  assert.deepEqual(results.map(r => r.outcome).sort(), ['created', ...Array(9).fill('exists')]);
  assert.equal(new Set(results.map(r => r.submission.id)).size, 1, 'every session was answered with the same row');
  assert.equal(await session(`select count(*) from acc_zatca_submissions where document_key = '${doc.document_key}'`), '1');
  assertChain(await chain(), before + 1);
});

test('one sending attempt goes to one of 10 sessions, and its outcome is recorded once', { skip }, async () => {
  const row = (await store(commit, document({ invoice_id: invoiceId }))).submission;
  const claims = await Promise.all(Array.from({ length: 10 }, () => json(`select acc_zatca_claim_submission('${row.id}', now(), 300)`)));
  assert.equal(claims.filter(c => c.claimed).length, 1, 'exactly one caller may send');
  assert.ok(claims.filter(c => !c.claimed).every(c => c.status === 'submitted'));
  const outcome = { status: 'rejected', http_status: 400, last_error: 'ZATCA rejected the document: BR-KSA-37', authority_status: 'NOT_REPORTED', messages: [{ type: 'error', code: 'BR-KSA-37', category: 'KSA', message: 'The seller address building number must contain 4 digits.' }] };
  const finished = await Promise.all(Array.from({ length: 8 }, () => session(`select coalesce(acc_zatca_finish_submission('${row.id}', 1, ${lit(outcome)})::text, 'null')`)));
  assert.equal(finished.filter(f => f !== 'null').length, 1, 'the attempt is finished by one session only');
  assert.equal(await session(`select status || '|' || attempt_count || '|' || (select count(*) from acc_zatca_submission_events where submission_id = '${row.id}' and event = 'attempt') from acc_zatca_submissions where id = '${row.id}'`), 'rejected|1|1');
  const late = await Promise.all(Array.from({ length: 4 }, () => json(`select acc_zatca_claim_submission('${row.id}', now() + interval '1 day', 300)`)));
  assert.ok(late.every(c => c.claimed === false && c.status === 'rejected'), 'a rejected document is never handed out again');
});

test('8 sessions re-issue one rejected document while 8 others store new documents: one replacement, no gap, no fork', { skip }, async () => {
  const rejected = (await session("select id from acc_zatca_submissions where status = 'rejected' and environment = 'sandbox' limit 1"));
  assert.match(rejected, /^[0-9a-f-]{36}$/);
  const before = (await chain()).rows.length;
  const replacement = () => { seq += 1; return { supersedes_id: rejected, mode: 'reporting', document_uuid: `00000000-0000-4000-9000-${String(seq).padStart(12, '0')}`, invoice_hash: `PGHASH-R-${process.pid}-${seq}`, qr: 'QR', signed_xml: XML(`R${seq}`), issued_at: '2026-12-10T06:00:00Z', deadline_at: '2026-12-11T06:00:00Z', prepared_by: ACTOR }; };
  const stats = { moved: 0 };
  const tasks = [];
  for (let i = 0; i < 8; i++) { tasks.push(store(reissue, replacement(), stats)); tasks.push(store(commit, document({ invoice_id: invoiceId }), stats)); }
  const results = await Promise.all(tasks);
  const reissues = results.filter((_, i) => i % 2 === 0); const others = results.filter((_, i) => i % 2 === 1);
  assert.deepEqual(reissues.map(r => r.outcome).sort(), ['created', ...Array(7).fill('exists')]);
  assert.equal(new Set(reissues.map(r => r.submission.id)).size, 1);
  assert.ok(others.every(r => r.outcome === 'created'));
  assert.equal(await session(`select count(*) || '|' || max(revision) from acc_zatca_submissions where supersedes_id = '${rejected}'`), '1|2');
  assert.equal(await session(`select count(*) from acc_zatca_submissions s where environment = 'sandbox' and status <> 'rejected' group by root_key having count(*) > 1 limit 1`), '', 'never two open revisions of one document');
  assertChain(await chain(), before + 9);
  // the rejected row still holds its own counter and hash
  assert.equal(await session(`select status || '|' || revision from acc_zatca_submissions where id = '${rejected}'`), 'rejected|1');
});

test('the tables refuse a forked chain even when the functions are bypassed by concurrent direct inserts', { skip }, async () => {
  const { head } = await chain();
  const icv = Number(head[0]) + 1;
  const insert = n => session(`insert into acc_zatca_submissions (environment, mode, document_type, document_key, invoice_id, document_number, document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at)
    values ('sandbox', 'reporting', 'invoice', 'pgtest:direct:${process.pid}:${n}', '${invoiceId}', 'INV-PG-D${n}', gen_random_uuid(), ${icv}, '${head[1]}', 'PGHASH-D-${process.pid}-${n}', 'QR', '<Invoice/>', now(), now() + interval '1 day')`)
    .then(() => 'stored', error => (/acc_zatca_submissions_(icv|pih)_uk/.test(error.message) ? 'refused' : `other: ${error.message}`));
  const results = await Promise.all(Array.from({ length: 6 }, (_, n) => insert(n)));
  assert.deepEqual(results.sort(), ['refused', 'refused', 'refused', 'refused', 'refused', 'stored'], 'one row can take a counter and a previous hash');
  assert.equal(await session(`select count(*) from acc_zatca_submissions where environment = 'sandbox' and icv = ${icv}`), '1');
});
