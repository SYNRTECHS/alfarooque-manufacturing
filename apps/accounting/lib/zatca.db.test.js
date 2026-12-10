'use strict';

/* Migration v15 (acc_zatca_*) against a real in-process Postgres (PGlite): it applies twice, its constraints hold, and
   the commit / claim functions keep the invoice chain and the sending state consistent. Nothing here touches Supabase.

   PGlite is a single connection, so these tests prove the rules one call at a time (compare-and-swap on the chain
   head, uniqueness, the claim conditions). They do NOT exercise two sessions racing for the row lock; that is done on
   the isolated Postgres 17 by the harness (concurrent prepare and send calls through the app).
   Run: node --test lib/zatca.db.test.js */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, invoicePayload, ACTOR } = require('./nativeDbTestkit');
const { INITIAL_PIH } = require('./zatcaPhase2');

const skip = !PGlite;
const MIGRATION = 'acc-schema-v15-zatca.sql';

async function db0() {
  const db = await withAdjustmentNotes(await freshDb());
  await db.exec(read(MIGRATION));
  return db;
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const fails = (promise, pattern) => assert.rejects(promise, error => { assert.match(String(error.message), pattern); return true; });
const invoiceId = async db => (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice.id;
let seq = 0;
function payload(over = {}) {
  seq += 1;
  return { environment: 'sandbox', mode: 'reporting', document_type: 'invoice', document_key: `invoice:${seq}`, invoice_id: null, note_id: null,
    document_number: `INV-SYN-${seq}`, document_uuid: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, icv: 1, previous_hash: INITIAL_PIH,
    invoice_hash: `HASH-${seq}`, qr: 'QR', signed_xml: `<Invoice>${seq}</Invoice>`, issued_at: '2026-12-10T06:00:00Z', deadline_at: '2026-12-11T06:00:00Z', prepared_by: ACTOR, ...over };
}
const commit = (db, p) => call(db, 'acc_zatca_commit_submission', p);
const claim = async (db, id, at, stale = 300) => (await db.query('select acc_zatca_claim_submission($1, $2::timestamptz, $3) as r', [id, at, stale])).rows[0].r;

test('v15 applies twice and seeds one config row and three chain heads at the initial hash', { skip }, async () => {
  const db = await db0();
  await db.query("update acc_zatca_config set database_is_test = true, test_api_base_url = 'http://127.0.0.1:54398'");
  await db.query("update acc_zatca_chain_heads set last_icv = 5, last_hash = 'H5' where environment = 'sandbox'");
  await db.exec(read(MIGRATION)); // re-run: nothing is reset or duplicated
  assert.deepEqual(await one(db, 'select active_environment, production_enabled, database_is_test, test_api_base_url from acc_zatca_config'),
    { active_environment: 'sandbox', production_enabled: false, database_is_test: true, test_api_base_url: 'http://127.0.0.1:54398' });
  assert.equal(Number((await one(db, 'select count(*) n from acc_zatca_config')).n), 1);
  const heads = (await db.query('select environment, last_icv::int as last_icv, last_hash from acc_zatca_chain_heads order by environment')).rows;
  assert.deepEqual(heads, [{ environment: 'production', last_icv: 0, last_hash: INITIAL_PIH }, { environment: 'sandbox', last_icv: 5, last_hash: 'H5' }, { environment: 'simulation', last_icv: 0, last_hash: INITIAL_PIH }]);
  const rls = (await db.query("select relname, relrowsecurity from pg_class where relname like 'acc_zatca_%' and relkind = 'r' order by relname")).rows;
  assert.deepEqual(rls.map(r => [r.relname, r.relrowsecurity]), [['acc_zatca_chain_heads', true], ['acc_zatca_config', true], ['acc_zatca_devices', true], ['acc_zatca_submissions', true]]);
  assert.equal(Number((await one(db, "select count(*) n from pg_policies where tablename like 'acc_zatca_%'")).n), 0, 'no policy: service role only');
  assert.equal(Number((await one(db, "select count(*) n from pg_proc where proname like 'acc_zatca_%' and prosecdef")).n), 0, 'no security definer');
});

test('production is off by default and a test database can never switch it on', { skip }, async () => {
  const db = await db0();
  await fails(db.query("update acc_zatca_config set active_environment = 'production'"), /acc_zatca_config_production_gate/);
  await db.query('update acc_zatca_config set database_is_test = true');
  await fails(db.query('update acc_zatca_config set production_enabled = true'), /acc_zatca_config_test_never_production/);
  await fails(db.query('insert into acc_zatca_config (id) values (false)'), /check/i);
  await db.query('update acc_zatca_config set database_is_test = false, production_enabled = true');
  await db.query("update acc_zatca_config set active_environment = 'production'");
  await fails(db.query('update acc_zatca_config set production_enabled = false'), /acc_zatca_config_production_gate/);
});

test('the local stand-in must be a loopback URL and exists only in a test database', { skip }, async () => {
  const db = await db0();
  await fails(db.query("update acc_zatca_config set test_api_base_url = 'http://127.0.0.1:54398'"), /acc_zatca_config_stub_loopback/);
  await db.query('update acc_zatca_config set database_is_test = true');
  for (const url of ['https://gw-fatoora.zatca.gov.sa/e-invoicing/core', 'http://127.0.0.1.example.com', 'http://127.0.0.1:1@example.com', 'https://127.0.0.1:1', 'http://192.168.1.5:80']) {
    await fails(db.query('update acc_zatca_config set test_api_base_url = $1', [url]), /acc_zatca_config_stub_loopback/);
  }
  for (const url of ['http://127.0.0.1:54398', 'http://localhost:54398/zatca', 'http://[::1]:8080']) await db.query('update acc_zatca_config set test_api_base_url = $1', [url]);
});

test('commit stores a document only on the current chain head and advances it', { skip }, async () => {
  const db = await db0();
  const inv = await invoiceId(db);
  const first = await commit(db, payload({ invoice_id: inv }));
  assert.deepEqual([first.outcome, first.submission.icv, first.submission.status, first.submission.attempt_count], ['created', 1, 'queued', 0]);
  // Same document again (even with another counter): the stored row comes back, the chain does not move.
  const again = await commit(db, payload({ invoice_id: inv, document_key: first.submission.document_key, icv: 2, previous_hash: first.submission.invoice_hash }));
  assert.deepEqual([again.outcome, again.submission.id], ['exists', first.submission.id]);
  // A document signed on a head that has moved is refused and told the new head.
  const stale = await commit(db, payload({ invoice_id: inv }));
  assert.deepEqual(stale, { outcome: 'chain_moved', last_icv: 1, last_hash: first.submission.invoice_hash });
  const wrongHash = await commit(db, payload({ invoice_id: inv, icv: 2, previous_hash: 'not-the-head' }));
  assert.equal(wrongHash.outcome, 'chain_moved');
  const second = await commit(db, payload({ invoice_id: inv, icv: 2, previous_hash: first.submission.invoice_hash }));
  assert.deepEqual([second.outcome, second.submission.icv, second.submission.previous_hash], ['created', 2, first.submission.invoice_hash]);
  assert.deepEqual(await one(db, "select last_icv::int as last_icv, last_hash from acc_zatca_chain_heads where environment = 'sandbox'"), { last_icv: 2, last_hash: second.submission.invoice_hash });
  // Chains are per environment.
  const sim = await commit(db, payload({ invoice_id: inv, environment: 'simulation' }));
  assert.deepEqual([sim.outcome, sim.submission.icv], ['created', 1]);
  assert.equal(Number((await one(db, 'select count(*) n from acc_zatca_submissions')).n), 3);
});

test('the table itself forbids a forked chain, a duplicate document and a malformed row', { skip }, async () => {
  const db = await db0();
  const inv = await invoiceId(db);
  const first = (await commit(db, payload({ invoice_id: inv }))).submission;
  const insert = over => {
    const p = payload({ invoice_id: inv, icv: 2, previous_hash: first.invoice_hash, ...over });
    return db.query(`insert into acc_zatca_submissions (environment, mode, document_type, document_key, invoice_id, document_number, document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, [p.environment, p.mode, p.document_type, p.document_key, p.invoice_id, p.document_number, p.document_uuid, p.icv, p.previous_hash, p.invoice_hash, p.qr, p.signed_xml, p.issued_at, p.deadline_at]);
  };
  await fails(insert({ icv: 1 }), /acc_zatca_submissions_icv_uk/);
  await fails(insert({ previous_hash: INITIAL_PIH }), /acc_zatca_submissions_pih_uk/);
  await fails(insert({ document_key: first.document_key }), /acc_zatca_submissions_document_uk/);
  await fails(insert({ deadline_at: null }), /acc_zatca_submissions_deadline_chk/);
  await fails(insert({ mode: 'compliance' }), /acc_zatca_submissions_native_chk/);
  await fails(insert({ invoice_id: null }), /acc_zatca_submissions_native_chk/);
  await fails(insert({ invoice_id: '00000000-0000-4000-8000-00000000dead' }), /foreign key/);
  await fails(insert({ icv: 0 }), /check/i);
  await fails(insert({ mode: 'other' }), /check/i);
  await insert({});
  // A compliance sample has no native document behind it and no reporting deadline.
  const db2 = await db0();
  const sample = await commit(db2, payload({ mode: 'compliance', invoice_id: null, deadline_at: null, document_key: 'compliance:R1:simplified_invoice' }));
  assert.deepEqual([sample.outcome, sample.submission.mode, sample.submission.invoice_id, sample.submission.deadline_at], ['created', 'compliance', null, null]);
});

test('production rows cannot be stored or claimed while production is off or the database is a test one', { skip }, async () => {
  const db = await db0();
  const inv = await invoiceId(db);
  await fails(commit(db, payload({ invoice_id: inv, environment: 'production' })), /ACC:ZATCA_PRODUCTION_DISABLED/);
  assert.equal(Number((await one(db, 'select count(*) n from acc_zatca_submissions')).n), 0);
  await db.query('update acc_zatca_config set production_enabled = true');
  const row = (await commit(db, payload({ invoice_id: inv, environment: 'production' }))).submission;
  await db.query('update acc_zatca_config set production_enabled = false');
  await fails(claim(db, row.id, '2026-12-10T09:00:00Z'), /ACC:ZATCA_PRODUCTION_DISABLED/);
  assert.deepEqual(await one(db, 'select status, attempt_count from acc_zatca_submissions where id = $1', [row.id]), { status: 'queued', attempt_count: 0 });
  await fails(commit(db, payload({ invoice_id: inv, environment: 'staging' })), /ACC:ZATCA_UNKNOWN_ENVIRONMENT/);
});

test('claim gives one attempt to one caller; accepted and rejected rows are final; a dead attempt can be taken over', { skip }, async () => {
  const db = await db0();
  const inv = await invoiceId(db);
  const row = (await commit(db, payload({ invoice_id: inv }))).submission;
  const first = await claim(db, row.id, '2026-12-10T09:00:00Z');
  assert.deepEqual([first.claimed, first.submission.status, first.submission.attempt_count], [true, 'submitted', 1]);
  assert.deepEqual(await claim(db, row.id, '2026-12-10T09:04:59Z'), { claimed: false, status: 'submitted' });
  const takeover = await claim(db, row.id, '2026-12-10T09:05:01Z');
  assert.deepEqual([takeover.claimed, takeover.submission.attempt_count], [true, 2]);
  await db.query("update acc_zatca_submissions set status = 'failed', next_attempt_at = '2026-12-10T09:07:00Z' where id = $1", [row.id]);
  const retry = await claim(db, row.id, '2026-12-10T09:07:00Z');
  assert.deepEqual([retry.claimed, retry.submission.attempt_count, retry.submission.next_attempt_at], [true, 3, null]);
  for (const status of ['accepted', 'accepted_with_warnings', 'rejected']) {
    await db.query('update acc_zatca_submissions set status = $2 where id = $1', [row.id, status]);
    assert.deepEqual(await claim(db, row.id, '2027-01-01T00:00:00Z'), { claimed: false, status });
  }
  assert.equal(await claim(db, '00000000-0000-4000-8000-00000000dead', '2026-12-10T09:00:00Z'), null);
});

test('the signed content of a submission cannot be changed after it is stored', { skip }, async () => {
  const db = await db0();
  const inv = await invoiceId(db);
  const row = (await commit(db, payload({ invoice_id: inv }))).submission;
  for (const [column, value] of [['signed_xml', '<Invoice>tampered</Invoice>'], ['invoice_hash', 'OTHER'], ['document_uuid', '00000000-0000-4000-8000-00000000beef'],
    ['icv', 99], ['previous_hash', 'OTHER'], ['qr', 'OTHER'], ['environment', 'simulation'], ['document_number', 'X'], ['deadline_at', '2027-01-01T00:00:00Z']]) {
    await fails(db.query(`update acc_zatca_submissions set ${column} = $2 where id = $1`, [row.id, value]), /ACC:ZATCA_SUBMISSION_IMMUTABLE/);
  }
  await db.query("update acc_zatca_submissions set status = 'accepted', zatca_response = '{\"reportingStatus\":\"REPORTED\"}', cleared_xml = '<x/>', last_error = null, completed_at = now() where id = $1", [row.id]);
  assert.equal((await one(db, 'select signed_xml from acc_zatca_submissions where id = $1', [row.id])).signed_xml, row.signed_xml);
});

test('a device row keeps its secret columns together and its status within the known steps', { skip }, async () => {
  const db = await db0();
  await db.query("insert into acc_zatca_devices (environment, status, device_fields) values ('sandbox', 'csr_generated', '{\"common_name\":\"x\"}')");
  await fails(db.query("update acc_zatca_devices set secret_ciphertext = 'c' where environment = 'sandbox'"), /acc_zatca_devices_secret_complete/);
  await db.query("update acc_zatca_devices set secret_ciphertext = 'c', secret_iv = 'i', secret_tag = 't' where environment = 'sandbox'");
  await fails(db.query("update acc_zatca_devices set status = 'live' where environment = 'sandbox'"), /check/i);
  await fails(db.query("insert into acc_zatca_devices (environment) values ('staging')"), /check/i);
  await fails(db.query("insert into acc_zatca_devices (environment) values ('sandbox')"), /duplicate key|unique/i);
  const columns = (await db.query("select column_name from information_schema.columns where table_name = 'acc_zatca_devices'")).rows.map(r => r.column_name);
  assert.ok(!columns.some(c => /otp|password|private_key|secret$/.test(c)), 'no plaintext secret or OTP column');
});
