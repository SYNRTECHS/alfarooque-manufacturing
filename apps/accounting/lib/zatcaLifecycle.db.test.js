'use strict';

/* Migration v22 (ZATCA lifecycle) against a real in-process Postgres (PGlite), on top of v15: it applies twice and
   carries existing rows over, only posted native documents can be stored, the outcome of an attempt and its log row
   are one transaction, a rejected document is replaced once on the current chain head, production never takes a
   document with a test marker, and a changed certificate is recorded without touching the chain.

   PGlite is a single connection: these tests prove the rules one call at a time. Two sessions racing for the chain
   head are exercised on a real PostgreSQL server in lib/zatcaLifecycle.pg.test.js.
   Run: node --test lib/zatcaLifecycle.db.test.js */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, invoicePayload, ACTOR } = require('./nativeDbTestkit');
const { INITIAL_PIH } = require('./zatcaPhase2');

const skip = !PGlite;
const V15 = 'acc-schema-v15-zatca.sql';
const V22 = 'acc-schema-v22-zatca-lifecycle.sql';

async function db0({ before } = {}) {
  const db = await withAdjustmentNotes(await freshDb());
  await db.exec(read(V15));
  if (before) await before(db);
  await db.exec(read(V22));
  return db;
}
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const all = async (db, sql, params) => (await db.query(sql, params)).rows;
const fails = (promise, pattern) => assert.rejects(promise, error => { assert.match(String(error.message), pattern); return true; });
async function postedInvoice(db) {
  const inv = (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice;
  await call(db, 'acc_post_invoice', inv.id, inv.version, ACTOR);
  return inv.id;
}
const PLAIN_XML = n => `<Invoice><cbc:ID>INV-2026-${n}</cbc:ID><cac:AccountingSupplierParty><cac:Party><cac:PartyTaxScheme><cbc:CompanyID>312345678900003</cbc:CompanyID></cac:PartyTaxScheme><cac:PartyLegalEntity><cbc:RegistrationName>Unit Fixture Trading Co</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty></Invoice>`;
const TEST_XML = n => `<Invoice><cbc:ID>${n}</cbc:ID><cac:AccountingSupplierParty><cac:Party><cac:PartyTaxScheme><cbc:CompanyID>399999999900003</cbc:CompanyID></cac:PartyTaxScheme><cac:PartyLegalEntity><cbc:RegistrationName>SYNTHETIC TEST SELLER CO</cbc:RegistrationName></cac:PartyLegalEntity></cac:Party></cac:AccountingSupplierParty></Invoice>`;
let seq = 0;
function payload(over = {}) {
  seq += 1;
  return { environment: 'sandbox', mode: 'reporting', document_type: 'invoice', document_key: `invoice:${seq}`, invoice_id: null, note_id: null,
    document_number: `INV-2026-${String(seq).padStart(5, '0')}`, document_uuid: `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`, icv: 1, previous_hash: INITIAL_PIH,
    invoice_hash: `HASH-${seq}`, qr: 'QR', signed_xml: PLAIN_XML(seq), issued_at: '2026-12-10T06:00:00Z', deadline_at: '2026-12-11T06:00:00Z', prepared_by: ACTOR, ...over };
}
const commit = (db, p) => call(db, 'acc_zatca_commit_submission', p);
const reissue = (db, p) => call(db, 'acc_zatca_reissue_submission', p);
const claim = async (db, id, at = '2026-12-10T09:00:00Z', stale = 300) => (await db.query('select acc_zatca_claim_submission($1, $2::timestamptz, $3) as r', [id, at, stale])).rows[0].r;
const finish = async (db, id, attempt, p) => (await db.query('select acc_zatca_finish_submission($1, $2, $3::jsonb) as r', [id, attempt, JSON.stringify(p)])).rows[0].r;
const head = db => one(db, "select last_icv::int as last_icv, last_hash from acc_zatca_chain_heads where environment = 'sandbox'");
/* Stores the next document of the sandbox chain for a posted invoice. */
async function next(db, invoiceId, over = {}) {
  const h = await head(db);
  const result = await commit(db, payload({ invoice_id: invoiceId, icv: h.last_icv + 1, previous_hash: h.last_hash, ...over }));
  assert.equal(result.outcome, 'created');
  return result.submission;
}
async function reject(db, row) {
  const c = await claim(db, row.id);
  return finish(db, row.id, c.submission.attempt_count, { status: 'rejected', http_status: 400, zatca_response: { reportingStatus: 'NOT_REPORTED' }, last_error: 'ZATCA rejected the document: BR-KSA-37',
    authority_status: 'NOT_REPORTED', messages: [{ type: 'error', code: 'BR-KSA-37', category: 'KSA', message: 'The seller address building number must contain 4 digits.' }] });
}
const replacement = (db, old, h, over = {}) => reissue(db, { supersedes_id: old.id, mode: 'reporting', document_uuid: `00000000-0000-4000-9000-${String(++seq).padStart(12, '0')}`, icv: h.last_icv + 1, previous_hash: h.last_hash,
  invoice_hash: `HASH-R-${seq}`, qr: 'QR', signed_xml: PLAIN_XML(`r${seq}`), issued_at: '2026-12-10T06:00:00Z', deadline_at: '2026-12-11T06:00:00Z', prepared_by: ACTOR, ...over });

test('v22 applies twice on top of v15 and carries existing submissions and certificates over', { skip }, async () => {
  let existing;
  const db = await db0({ before: async d => {
    const inv = await postedInvoice(d);
    existing = (await commit(d, payload({ invoice_id: inv }))).submission;
    await d.query("insert into acc_zatca_devices (environment, status, certificate, certificate_request_id, certificate_expires_at) values ('sandbox', 'onboarded', 'TOKEN-OLD', 'REQ-1', '2027-06-01T00:00:00Z')");
  } });
  assert.deepEqual(await one(db, 'select root_key, revision, supersedes_id, failure_kind from acc_zatca_submissions where id = $1', [existing.id]), { root_key: existing.document_key, revision: 1, supersedes_id: null, failure_kind: null });
  assert.deepEqual(await all(db, "select environment, generation, certificate, status, origin, first_icv::int as first_icv from acc_zatca_certificates"), [{ environment: 'sandbox', generation: 0, certificate: 'TOKEN-OLD', status: 'active', origin: 'existing', first_icv: 0 }]);
  await db.query("update acc_zatca_chain_heads set last_icv = 5, last_hash = 'H5' where environment = 'simulation'");
  await db.exec(read(V22)); // re-run: nothing is duplicated, reset or lost
  assert.equal(Number((await one(db, 'select count(*) n from acc_zatca_certificates')).n), 1);
  assert.equal(Number((await one(db, 'select count(*) n from acc_zatca_submission_events')).n), 0, 'rows stored before v22 have no invented log');
  assert.deepEqual(await one(db, "select last_icv::int as last_icv, last_hash from acc_zatca_chain_heads where environment = 'simulation'"), { last_icv: 5, last_hash: 'H5' });
  assert.deepEqual(await one(db, 'select active_environment, production_enabled from acc_zatca_config'), { active_environment: 'sandbox', production_enabled: false });
  const rls = await all(db, "select relname, relrowsecurity from pg_class where relname in ('acc_zatca_submission_events', 'acc_zatca_certificates') order by relname");
  assert.deepEqual(rls.map(r => [r.relname, r.relrowsecurity]), [['acc_zatca_certificates', true], ['acc_zatca_submission_events', true]]);
  assert.equal(Number((await one(db, "select count(*) n from pg_policies where tablename like 'acc_zatca_%'")).n), 0, 'no policy: service role only');
  assert.equal(Number((await one(db, "select count(*) n from pg_proc where proname like 'acc_zatca_%' and prosecdef")).n), 0, 'no security definer');
  // v15's own functions still work unchanged after v22
  const inv = await postedInvoice(db);
  const row = await next(db, inv);
  assert.deepEqual([row.icv, row.root_key, row.revision], [2, row.document_key, 1]);
  assert.equal((await claim(db, row.id)).claimed, true);
});

test('only a posted native document can be stored; a compliance sample needs none', { skip }, async () => {
  const db = await db0();
  const draft = (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice.id;
  await fails(commit(db, payload({ invoice_id: draft })), /ACC:ZATCA_NOT_NATIVE/);
  const posted = await postedInvoice(db);
  const imported = await postedInvoice(db);
  await db.query("update acc_invoices set source = 'smartlife' where id = $1", [imported]);
  await fails(commit(db, payload({ invoice_id: imported })), /ACC:ZATCA_NOT_NATIVE/);
  await fails(commit(db, payload({ invoice_id: posted, note_id: '00000000-0000-4000-9000-00000000dead' })), /ACC:ZATCA_NOT_NATIVE/);
  assert.deepEqual([await head(db), Number((await one(db, 'select count(*) n from acc_zatca_submissions')).n)], [{ last_icv: 0, last_hash: INITIAL_PIH }, 0], 'a refusal stores nothing and takes no counter');
  const ok = await commit(db, payload({ invoice_id: posted }));
  assert.equal(ok.outcome, 'created');
  const sample = await commit(db, payload({ mode: 'compliance', invoice_id: null, deadline_at: null, document_key: 'compliance:R1:simplified_invoice', document_number: 'CMP-R1-SIM-INV', icv: 2, previous_hash: ok.submission.invoice_hash }));
  assert.deepEqual([sample.outcome, sample.submission.mode], ['created', 'compliance']);
  // direct inserts are held to the same rule
  await fails(db.query(`insert into acc_zatca_submissions (environment, mode, document_type, document_key, invoice_id, document_number, document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at)
    values ('sandbox', 'reporting', 'invoice', 'invoice:direct', $1, 'INV-X', '00000000-0000-4000-8000-00000000beef', 9, 'P9', 'H9', 'QR', '<Invoice/>', now(), now())`, [imported]), /ACC:ZATCA_NOT_NATIVE/);
  assert.deepEqual((await all(db, 'select event, detail from acc_zatca_submission_events order by id')).map(e => [e.event, e.detail]), [['prepared', 'Counter 1.'], ['prepared', 'Counter 2.']]);
});

test('the outcome of an attempt and its log row are stored together; only a transport failure is scheduled again', { skip }, async () => {
  const db = await db0();
  const row = await next(db, await postedInvoice(db));
  const messages = [{ type: 'error', code: 'BR-KSA-37', category: 'KSA', message: 'The seller address building number must contain 4 digits.' }];
  // no claim yet: there is no attempt to finish
  assert.equal(await finish(db, row.id, 1, { status: 'accepted' }), null);
  let c = await claim(db, row.id);
  await fails(finish(db, row.id, 1, { status: 'whatever' }), /ACC:ZATCA_INVALID_OUTCOME/);
  let r = await finish(db, row.id, 1, { status: 'failed', failure_kind: 'transport', http_status: 503, last_error: 'ZATCA answered with a server error (503).', next_attempt_at: '2026-12-10T09:01:00Z', completed_at: null, messages: [] });
  assert.deepEqual([r.status, r.failure_kind, r.http_status, new Date(r.next_attempt_at).toISOString(), r.completed_at, r.signed_xml, r.cleared_xml], ['failed', 'transport', 503, '2026-12-10T09:01:00.000Z', null, undefined, undefined]);
  assert.equal(await finish(db, row.id, 1, { status: 'accepted' }), null, 'the same attempt cannot be finished twice');
  // taking it again clears the reason of the earlier failure
  c = await claim(db, row.id, '2026-12-10T09:01:00Z');
  assert.deepEqual([c.submission.status, c.submission.failure_kind, c.submission.attempt_count], ['submitted', null, 2]);
  assert.equal(await finish(db, row.id, 1, { status: 'accepted' }), null, 'an attempt that is no longer current cannot record anything');
  // an answer held for a person never keeps a next attempt, whatever the caller passes
  r = await finish(db, row.id, 2, { status: 'failed', failure_kind: 'held', http_status: 401, last_error: 'ZATCA refused the CSID credentials (401).', next_attempt_at: '2026-12-10T09:05:00Z' });
  assert.deepEqual([r.status, r.failure_kind, r.next_attempt_at], ['failed', 'held', null]);
  c = await claim(db, row.id, '2026-12-10T10:00:00Z');
  r = await finish(db, row.id, 3, { status: 'rejected', failure_kind: 'transport', http_status: 400, zatca_response: { reportingStatus: 'NOT_REPORTED', validationResults: { status: 'ERROR' } }, last_error: 'ZATCA rejected the document: BR-KSA-37',
    next_attempt_at: '2026-12-10T11:00:00Z', completed_at: '2026-12-10T10:00:01Z', authority_status: 'NOT_REPORTED', messages });
  assert.deepEqual([r.status, r.failure_kind, r.next_attempt_at, new Date(r.completed_at).toISOString(), r.zatca_response.reportingStatus], ['rejected', null, null, '2026-12-10T10:00:01.000Z', 'NOT_REPORTED']);
  assert.deepEqual(await claim(db, row.id, '2027-01-01T00:00:00Z'), { claimed: false, status: 'rejected' });
  const events = await all(db, 'select event, attempt, outcome, failure_kind, http_status, authority_status, messages, detail from acc_zatca_submission_events where submission_id = $1 order by id', [row.id]);
  assert.deepEqual(events.map(e => [e.event, e.attempt, e.outcome, e.failure_kind, e.http_status, e.authority_status, e.messages.length]),
    [['prepared', null, null, null, null, null, 0], ['attempt', 1, 'failed', 'transport', 503, null, 0], ['attempt', 2, 'failed', 'held', 401, null, 0], ['attempt', 3, 'rejected', null, 400, 'NOT_REPORTED', 1]]);
  assert.deepEqual(events[3].messages, messages);
  // the log is append-only, and holds one row per attempt
  await fails(db.query("update acc_zatca_submission_events set detail = 'edited' where submission_id = $1", [row.id]), /ACC:ZATCA_EVENTS_APPEND_ONLY/);
  await fails(db.query('delete from acc_zatca_submission_events where submission_id = $1', [row.id]), /ACC:ZATCA_EVENTS_APPEND_ONLY/);
  await fails(db.query("insert into acc_zatca_submission_events (submission_id, environment, event, attempt) values ($1, 'sandbox', 'attempt', 3)", [row.id]), /acc_zatca_submission_events_attempt_uk/);
  await db.query("update acc_zatca_submissions set failure_kind = 'held' where id = $1", [row.id]);
  assert.equal((await one(db, 'select failure_kind from acc_zatca_submissions where id = $1', [row.id])).failure_kind, null, 'a row that is not failed cannot carry a failure reason');
  // the signed content stayed what it was through all of it
  assert.equal((await one(db, 'select signed_xml from acc_zatca_submissions where id = $1', [row.id])).signed_xml, row.signed_xml);
  // The application never deletes a submission. If a row is removed by hand, its log goes with it and only then.
  await db.query('delete from acc_zatca_submissions where id = $1', [row.id]);
  assert.equal(Number((await one(db, 'select count(*) n from acc_zatca_submission_events where submission_id = $1', [row.id])).n), 0);
});

test('a rejected document is replaced once, on the current head, with a new counter; the chain stays gapless', { skip }, async () => {
  const db = await db0();
  const invA = await postedInvoice(db); const invB = await postedInvoice(db);
  const a = await next(db, invA);
  const b = await next(db, invB);
  // not rejected yet: nothing happens
  assert.deepEqual(await replacement(db, a, await head(db)), { outcome: 'not_rejected', status: 'queued' });
  await reject(db, a);
  // signed on a head that has moved: refused and told the head
  assert.deepEqual(await replacement(db, a, { last_icv: 0, last_hash: INITIAL_PIH }), { outcome: 'chain_moved', last_icv: 2, last_hash: b.invoice_hash });
  const made = await replacement(db, a, await head(db));
  const r = made.submission;
  assert.deepEqual([made.outcome, r.icv, r.previous_hash, r.revision, r.supersedes_id, r.root_key, r.document_key, r.document_number, r.invoice_id, r.status, r.signed_xml],
    ['created', 3, b.invoice_hash, 2, a.id, a.document_key, `${a.document_key}#r2`, a.document_number, invA, 'queued', undefined]);
  assert.deepEqual(await head(db), { last_icv: 3, last_hash: r.invoice_hash });
  // asking again returns the same replacement and takes no counter
  const again = await replacement(db, a, await head(db));
  assert.deepEqual([again.outcome, again.submission.id, (await head(db)).last_icv], ['exists', r.id, 3]);
  // the rejected row is exactly what it was
  assert.deepEqual(await one(db, 'select icv::int as icv, previous_hash, invoice_hash, status, revision, signed_xml from acc_zatca_submissions where id = $1', [a.id]),
    { icv: 1, previous_hash: INITIAL_PIH, invoice_hash: a.invoice_hash, status: 'rejected', revision: 1, signed_xml: a.signed_xml });
  // the table itself allows one replacement per rejected row and one open revision per document
  const direct = (over) => {
    const p = { ...payload({ invoice_id: invA }), icv: 4, previous_hash: r.invoice_hash, document_key: `${a.document_key}#x`, root_key: a.document_key, revision: 3, supersedes_id: r.id, ...over };
    return db.query(`insert into acc_zatca_submissions (environment, mode, document_type, document_key, root_key, revision, supersedes_id, invoice_id, document_number, document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`, [p.environment, p.mode, p.document_type, p.document_key, p.root_key, p.revision, p.supersedes_id, p.invoice_id, p.document_number, p.document_uuid, p.icv, p.previous_hash, p.invoice_hash, p.qr, p.signed_xml, p.issued_at, p.deadline_at]);
  };
  await fails(direct({}), /acc_zatca_submissions_one_live_uk/);
  await fails(direct({ supersedes_id: a.id }), /acc_zatca_submissions_supersedes_uk/);
  await fails(direct({ revision: 2 }), /acc_zatca_submissions_revision_uk/);
  await fails(direct({ revision: 1 }), /acc_zatca_submissions_revision_chk/);
  await fails(direct({ supersedes_id: null }), /acc_zatca_submissions_revision_chk/);
  for (const [column, value] of [['root_key', 'other'], ['revision', 9], ['supersedes_id', b.id]]) {
    await fails(db.query(`update acc_zatca_submissions set ${column} = $2 where id = $1`, [r.id, value]), /ACC:ZATCA_SUBMISSION_IMMUTABLE/);
  }
  // rejected again: the replacement is replaced in turn (revision 3), still one open revision
  await reject(db, r);
  const third = (await replacement(db, r, await head(db))).submission;
  assert.deepEqual([third.revision, third.icv, third.supersedes_id, third.document_key], [3, 4, r.id, `${a.document_key}#r3`]);
  assert.deepEqual((await replacement(db, a, await head(db))).submission.id, r.id, 'the first rejected row keeps its one replacement');
  const chain = await all(db, "select icv::int as icv, previous_hash, invoice_hash from acc_zatca_submissions where environment = 'sandbox' order by icv");
  assert.deepEqual(chain.map(c => c.icv), [1, 2, 3, 4]);
  chain.forEach((c, i) => assert.equal(c.previous_hash, i === 0 ? INITIAL_PIH : chain[i - 1].invoice_hash));
  assert.deepEqual((await all(db, 'select event from acc_zatca_submission_events where submission_id = $1 order by id', [a.id])).map(e => e.event), ['prepared', 'attempt', 'reissued']);
  // what cannot be replaced
  const sample = (await commit(db, payload({ mode: 'compliance', invoice_id: null, deadline_at: null, document_key: 'compliance:R2:x', document_number: 'CMP-R2', icv: 5, previous_hash: third.invoice_hash }))).submission;
  await fails(replacement(db, sample, await head(db)), /ACC:ZATCA_NOT_REISSUABLE/);
  await fails(replacement(db, { id: '00000000-0000-4000-8000-00000000dead' }, await head(db)), /ACC:ZATCA_SUBMISSION_NOT_FOUND/);
  assert.deepEqual(await replacement(db, third, await head(db)), { outcome: 'not_rejected', status: 'queued' });
});

test('production never takes a document that carries a test marker, and is refused entirely while it is off', { skip }, async () => {
  const db = await db0();
  const marker = async (number, xml) => (await one(db, 'select acc_zatca_synthetic_marker($1, $2) as m', [number, xml])).m;
  assert.deepEqual([await marker('INV-2026-00001', PLAIN_XML(1)), await marker('INV-SYN-00001', PLAIN_XML(1)), await marker('CMP-X-SIM-INV', PLAIN_XML(1)), await marker('INV-2026-00001', TEST_XML('INV-2026-00001'))],
    [null, 'test document number', 'test document number', 'placeholder VAT number']);
  assert.equal(await marker('INV-1', PLAIN_XML(1).replace('Unit Fixture Trading Co', 'TEST COMPANY (isolated)')), 'synthetic seller name');
  assert.equal(await marker('INV-1', PLAIN_XML(1).replace('312345678900003', '300000000000003')), 'placeholder VAT number');
  assert.equal(await marker('INV-1', `${PLAIN_XML(1)}<cac:AccountingCustomerParty><cbc:RegistrationName>SYNTHETIC LEATHER TRADING CO</cbc:RegistrationName></cac:AccountingCustomerParty><cbc:Name>SYNTHETIC LEATHER</cbc:Name>`), null, 'a buyer or product with such a word is not a marker');

  const inv = await postedInvoice(db);
  // production off: nothing is stored for production, by commit or by re-issue
  await fails(commit(db, payload({ invoice_id: inv, environment: 'production' })), /ACC:ZATCA_PRODUCTION_DISABLED/);
  await db.query('update acc_zatca_config set production_enabled = true');
  const good = (await commit(db, payload({ invoice_id: inv, environment: 'production' }))).submission;
  const bad = (await commit(db, payload({ invoice_id: inv, environment: 'production', icv: 2, previous_hash: good.invoice_hash, signed_xml: TEST_XML('INV-2026-00077') }))).submission;
  const badNumber = (await commit(db, payload({ invoice_id: inv, environment: 'production', icv: 3, previous_hash: bad.invoice_hash, document_number: 'INV-SYN-00009' }))).submission;
  // the ordinary document can be taken for sending; the two with markers never can
  assert.equal((await claim(db, good.id)).claimed, true);
  await fails(claim(db, bad.id), /ACC:ZATCA_SYNTHETIC_DOCUMENT/);
  await fails(claim(db, badNumber.id), /ACC:ZATCA_SYNTHETIC_DOCUMENT/);
  await fails(db.query("update acc_zatca_submissions set status = 'submitted' where id = $1", [bad.id]), /ACC:ZATCA_SYNTHETIC_DOCUMENT/);
  assert.deepEqual(await all(db, 'select status, attempt_count from acc_zatca_submissions where id in ($1, $2)', [bad.id, badNumber.id]), [{ status: 'queued', attempt_count: 0 }, { status: 'queued', attempt_count: 0 }]);
  // the same document in the sandbox is fine: the refusal is about production
  const sandbox = await next(db, inv, { signed_xml: TEST_XML('INV-SYN-00010'), document_number: 'INV-SYN-00010' });
  assert.equal((await claim(db, sandbox.id)).claimed, true);
  // a production re-issue with a test marker is refused; with production off again, every re-issue is
  await finish(db, good.id, 1, { status: 'rejected', http_status: 400 });
  const h = await one(db, "select last_icv::int as last_icv, last_hash from acc_zatca_chain_heads where environment = 'production'");
  await fails(replacement(db, good, h, { signed_xml: TEST_XML('INV-2026-00078') }), /ACC:ZATCA_SYNTHETIC_DOCUMENT/);
  await db.query('update acc_zatca_config set production_enabled = false');
  await fails(replacement(db, good, h), /ACC:ZATCA_PRODUCTION_DISABLED/);
  assert.deepEqual(await one(db, "select last_icv::int as last_icv from acc_zatca_chain_heads where environment = 'production'"), { last_icv: 3 });
  // a test database can never have production on, whatever v22 added
  await db.query('update acc_zatca_config set database_is_test = true');
  await fails(db.query('update acc_zatca_config set production_enabled = true'), /acc_zatca_config_test_never_production/);
});

test('a changed certificate is recorded and the old one retired in the same statement; the chain is not touched', { skip }, async () => {
  const db = await db0();
  const inv = await postedInvoice(db);
  await db.query("insert into acc_zatca_devices (environment, status, device_fields) values ('sandbox', 'csr_generated', '{}')");
  const device = () => one(db, "select certificate, certificate_generation, renewal_csr_pem, renewal_requested_at from acc_zatca_devices where environment = 'sandbox'");
  const history = () => all(db, "select generation, certificate, status, origin, first_icv::int as first_icv, retired_reason, retired_at is not null as retired, valid_to is not null as has_expiry, request_id from acc_zatca_certificates where environment = 'sandbox' order by generation");
  assert.deepEqual([await history(), (await device()).certificate_generation], [[], 0]);
  await next(db, inv); await next(db, inv, { document_key: 'invoice:b' });
  // onboarding: the first certificate
  await db.query("update acc_zatca_devices set status = 'onboarded', certificate = 'TOKEN-1', certificate_request_id = 'REQ-1', certificate_expires_at = '2027-06-01T00:00:00Z' where environment = 'sandbox'");
  assert.deepEqual(await history(), [{ generation: 1, certificate: 'TOKEN-1', status: 'active', origin: 'onboarding', first_icv: 2, retired_reason: null, retired: false, has_expiry: true, request_id: 'REQ-1' }]);
  // an update that leaves the certificate alone records nothing
  await db.query("update acc_zatca_devices set last_error = 'x', renewal_csr_pem = 'CSR-R', renewal_requested_at = now() where environment = 'sandbox'");
  assert.deepEqual([(await history()).length, (await device()).certificate_generation, (await device()).renewal_csr_pem], [1, 1, 'CSR-R']);
  await next(db, inv, { document_key: 'invoice:c' });
  const before = await head(db);
  // renewal: the new certificate replaces the old one only if it is still the one that was seen (generation)
  const stale = await db.query("update acc_zatca_devices set certificate = 'TOKEN-X' where environment = 'sandbox' and certificate_generation = 0 returning environment");
  assert.equal(stale.rows.length, 0);
  const done = await db.query("update acc_zatca_devices set certificate = 'TOKEN-2', certificate_request_id = 'REQ-2', certificate_expires_at = '2029-06-01T00:00:00Z' where environment = 'sandbox' and certificate_generation = 1 returning environment");
  assert.equal(done.rows.length, 1);
  assert.deepEqual((await history()).map(h => [h.generation, h.certificate, h.status, h.origin, h.first_icv, h.retired_reason, h.retired]),
    [[1, 'TOKEN-1', 'retired', 'onboarding', 2, 'renewed', true], [2, 'TOKEN-2', 'active', 'renewal', 3, null, false]]);
  assert.deepEqual(await device(), { certificate: 'TOKEN-2', certificate_generation: 2, renewal_csr_pem: null, renewal_requested_at: null }, 'the renewal in progress is closed with it');
  assert.deepEqual(await head(db), before, 'the counter and the previous hash did not move');
  const after = await next(db, inv, { document_key: 'invoice:d' });
  assert.deepEqual([after.icv, after.previous_hash], [before.last_icv + 1, before.last_hash], 'the next document continues the same chain');
  // the generation cannot be set by hand, and there is one active certificate per environment
  await fails(db.query("update acc_zatca_devices set certificate_generation = 7 where environment = 'sandbox'"), /ACC:ZATCA_CERTIFICATE_GENERATION_READ_ONLY/);
  await fails(db.query("insert into acc_zatca_certificates (environment, generation, certificate, origin) values ('sandbox', 9, 'TOKEN-9', 'renewal')"), /acc_zatca_certificates_active_uk/);
  await fails(db.query("update acc_zatca_certificates set status = 'retired' where status = 'active'"), /acc_zatca_certificates_retired_chk/);
  // starting over (certificate removed): retired as removed, nothing active, chain still untouched
  await db.query("update acc_zatca_devices set status = 'csr_generated', certificate = null, certificate_request_id = null, certificate_expires_at = null where environment = 'sandbox'");
  assert.deepEqual((await history()).map(h => [h.generation, h.status, h.retired_reason]), [[1, 'retired', 'renewed'], [2, 'retired', 'removed']]);
  assert.deepEqual([(await device()).certificate_generation, (await head(db)).last_icv], [3, before.last_icv + 1]);
  const columns = (await all(db, "select column_name from information_schema.columns where table_name in ('acc_zatca_certificates', 'acc_zatca_devices', 'acc_zatca_submission_events')")).map(r => r.column_name);
  assert.ok(!columns.some(c => /otp|password|private_key|secret$/.test(c)), 'no plaintext secret or OTP column');
});
