'use strict';

/* Settling imported SmartLife documents after the cutover (migration v19) against a real, disposable, in-process
   Postgres (PGlite) with v05, v12, v13, v14, v16, v18 and v19 applied. The server module (lib/sourceSettlements.js)
   runs unchanged over that database, so each case checks the rule, the journal, the register, and that the imported
   row itself was not written. Every figure is made up and worked out by hand beside the fixture. Real concurrency
   (two connections) is checked on the isolated Postgres instead (source-settlements-check.js). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { freshDb, withAdjustmentNotes, call, rejects, n, money, invoicePayload, journalOf } = require('./nativeDbTestkit');
const { PGlite, read, V19, ACTOR, settlementDb, sourceDoc, sourceRewrite, pgSb } = require('./sourceSettlementsTestkit');
const settlements = require('./sourceSettlements');
const { DocumentError } = require('./nativeDocuments');
const report = require('./financialReportData');
const { balanceBreakdown } = require('./balanceBreakdown');

const skip = !PGlite;
let seq = 0;
const key = () => `k-${++seq}-${Math.random()}`;
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const registerRow = async (db, kind, ext) => {
  const r = await one(db, `select paid_amount, balance_amount, status, settlement_state, source_balance_amount, settled_amount, in_totals
                             from acc_document_register where doc_key = $1 and doc_type = $2`, [`smartlife:${ext}`, kind]);
  return [money(r.paid_amount), money(r.balance_amount), r.status, r.settlement_state, money(r.source_balance_amount), money(r.settled_amount)];
};
const sourceRow = async (db, ext) => {
  const r = await one(db, 'select paid_amount, balance_amount from erp_financial_source_records where external_id = $1', [String(ext)]);
  return [money(r.paid_amount), money(r.balance_amount)];
};
const balance = async (db, k) => money((await one(db, `select coalesce(sum(l.debit - l.credit), 0) b from acc_journal_lines l
  join acc_posting_accounts p on p.account_id = l.account_id where p.key = $1`, [k])).b);
const settle = (db, kind, ext, body, k = key()) => settlements.recordSettlement(pgSb(db), kind, ext, { date: '2026-12-05', account_key: 'bank', ...body }, ACTOR, k);
const info = (db, kind, ext) => settlements.settlementInfo(pgSb(db), kind, ext);
const refused = (promise, code, status) => assert.rejects(promise, error => {
  assert.ok(error instanceof DocumentError, `a DocumentError, got ${error && error.message}`);
  assert.equal(error.code, code);
  if (status) assert.equal(error.status, status);
  assert.doesNotMatch(error.message, /ACC:|acc_|erp_/, 'the message is plain, with no code or table name');
  return true;
});
const balancedEntries = async db => n(db, 'select count(*) n from acc_journal_entries e where total_debit <> total_credit or total_debit <> (select sum(debit) from acc_journal_lines where entry_id = e.id) or total_credit <> (select sum(credit) from acc_journal_lines where entry_id = e.id)');

/* The register's v12 columns, in order, with their types: `create or replace view` must keep every one of them. */
const V12_COLUMNS = ['doc_type:text', 'source:text', 'doc_key:text', 'native_id:uuid', 'external_id:text', 'number:text', 'party:text', 'doc_date:date',
  'due_date:date', 'currency:text', 'subtotal:numeric', 'vat_amount:numeric', 'total_amount:numeric', 'paid_amount:numeric', 'balance_amount:numeric',
  'status:text', 'source_status:text', 'version:integer', 'posted_at:timestamp with time zone', 'reversed_at:timestamp with time zone',
  'reversal_number:text', 'in_totals:boolean', 'totals_reason:text', 'created_at:timestamp with time zone', 'search_text:text', 'corrected:boolean',
  'correction_conflict:boolean', 'source_party:text', 'local_note:text', 'adjusted:boolean'];

test('v19 applies again on top of itself, keeps the register columns, and the test kit gives older suites the re-created objects', { skip }, async () => {
  const db = await settlementDb();
  await db.exec(read(V19));
  const columns = (await db.query(`select column_name || ':' || data_type c from information_schema.columns where table_name = 'acc_document_register' order by ordinal_position`)).rows.map(r => r.c);
  assert.deepEqual(columns.slice(0, V12_COLUMNS.length), V12_COLUMNS, 'every v12 column keeps its name, position and type');
  assert.deepEqual(columns.slice(V12_COLUMNS.length), ['settlement_state:text', 'source_balance_amount:numeric', 'settled_amount:numeric']);
  assert.equal((await one(db, "select convalidated v from pg_constraint where conname = 'acc_payment_allocations_target_check'")).v, true);
  assert.equal(await n(db, "select count(*) n from pg_constraint where conname = 'acc_pa_one_target'"), 0, 'the older invoice-or-bill check is replaced by the three-target check');
  assert.equal(await n(db, "select count(*) n from pg_indexes where indexname = 'acc_payment_allocations_source_idx'"), 1);

  /* An allocation names exactly one target. */
  const pay = (await one(db, "insert into acc_payments (payment_type, amount) values ('receipt', 1) returning id")).id;
  await assert.rejects(db.query('insert into acc_payment_allocations (payment_id, amount) values ($1, 1)', [pay]), /acc_payment_allocations_target_check/);
  await assert.rejects(db.query("insert into acc_payment_allocations (payment_id, source_external_id, amount) values ($1, '9', 1)", [pay]), /acc_payment_allocations_target_check/);
  await assert.rejects(db.query("insert into acc_payment_allocations (payment_id, source_record_type, source_external_id, amount) values ($1, 'expense', '9', 1)", [pay]), /acc_payment_allocations_target_check/);
  const inv = (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice.id;
  await assert.rejects(db.query("insert into acc_payment_allocations (payment_id, invoice_id, source_record_type, source_external_id, amount) values ($1, $2, 'sales_invoice', '9', 1)", [pay, inv]),
    /acc_payment_allocations_target_check/);

  /* A database built the way the v14 suite builds its own (v12, then v14) ends with v19's objects: the older suites
     exercise the re-created acc_reverse_payment, register and statement view. */
  const older = await withAdjustmentNotes(await freshDb());
  await older.exec(read('acc-schema-v14-credits-refunds.sql'));
  assert.match((await one(older, "select pg_get_functiondef('acc_reverse_payment(uuid,text,uuid)'::regprocedure) d")).d, /acc_source_settlement:/);
  assert.equal(await n(older, "select count(*) n from information_schema.columns where table_name = 'acc_document_register' and column_name = 'settlement_state'"), 1);
  assert.equal((await one(older, "select to_regclass('public.acc_party_statement_lines') is not null ok")).ok, true);
});

test('an unpaid imported sale: receive part, receive the rest, never more than what is open', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'sale', 101, { total: 1000, paid: 0, balance: 1000, vat: 130.43 });
  assert.deepEqual(await registerRow(db, 'sale', 101), ['0.00', '1000.00', 'Unpaid', 'none', '1000.00', '0.00']);
  let i = await info(db, 'invoice', 101);
  assert.deepEqual([i.open_amount, i.max_amount, i.settled_amount, i.direction, i.can_settle, i.blocked, i.settlements.length, i.document.smartlife_paid_amount, i.cutover_date],
    ['1000.00', '1000.00', '0.00', 'receipt', true, null, 0, '0.00', '2026-12-01']);

  const first = await settle(db, 'invoice', 101, { amount: '400.00', reference: 'TRF-1', note: 'first part' });
  assert.deepEqual([first.replayed, first.payment.payment_number, first.payment.payment_type, first.payment.purpose, money(first.payment.amount), first.payment.account_key,
    first.payment.invoice_id, first.payment.bill_id, first.payment.party_name, first.payment.reference, first.payment.notes, first.payment.payment_date],
  [false, 'RCPT-2026-00001', 'receipt', 'payment', '400.00', 'bank', null, null, 'Acme Trading', 'TRF-1', 'first part', '2026-12-05']);
  assert.deepEqual(await journalOf(db, first.payment.journal_entry_id), ['bank:400.00/0.00', 'receivables:0.00/400.00']);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['400.00', '600.00', 'Partially Paid', 'partial', '1000.00', '400.00']);
  assert.deepEqual(await sourceRow(db, 101), ['0.00', '1000.00'], 'the imported row is not written');

  await refused(settle(db, 'invoice', 101, { amount: '600.01' }), 'EXCEEDS_OPEN', 409);
  const rest = await settle(db, 'invoice', 101, { amount: '600.00', account_key: 'cash', date: '2026-12-06' });
  assert.equal(rest.payment.payment_number, 'RCPT-2026-00002');
  assert.deepEqual(await journalOf(db, rest.payment.journal_entry_id), ['cash:600.00/0.00', 'receivables:0.00/600.00']);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['1000.00', '0.00', 'Paid', 'settled', '1000.00', '1000.00']);
  await refused(settle(db, 'invoice', 101, { amount: '0.01' }), 'NOTHING_OPEN', 409);

  i = await info(db, 'invoice', 101);
  assert.deepEqual([i.open_amount, i.settled_amount, i.can_settle, i.blocked.code, i.direction], ['0.00', '1000.00', false, 'NOTHING_OPEN', null]);
  assert.deepEqual(i.settlements.map(s => [s.number, s.kind, s.date, s.amount, s.allocated, s.account_key, s.reversed]),
    [['RCPT-2026-00001', 'receipt', '2026-12-05', '400.00', '400.00', 'bank', false], ['RCPT-2026-00002', 'receipt', '2026-12-06', '600.00', '600.00', 'cash', false]]);
  assert.deepEqual([await balance(db, 'receivables'), await balance(db, 'bank'), await balance(db, 'cash'), await balance(db, 'sales'), await balance(db, 'output_vat')],
    ['-1000.00', '400.00', '600.00', '0.00', '0.00'], 'cash and receivables move by the settled amounts; sales and VAT do not move');
  const audit = (await db.query("select detail from acc_document_audit where action = 'source_settlement' order by id")).rows.map(r => r.detail);
  assert.deepEqual(audit.map(d => [d.record_type, d.external_id, d.reference, d.direction, money(d.amount), money(d.open_before)]),
    [['sales_invoice', '101', 'REF-101', 'receipt', '400.00', '1000.00'], ['sales_invoice', '101', 'REF-101', 'receipt', '600.00', '600.00']]);
  assert.equal(await balancedEntries(db), 0);
});

test('a part-paid imported sale: SmartLife paid plus what was received here', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'sale', 105, { total: 1000, paid: 300, balance: 700 });
  assert.deepEqual(await registerRow(db, 'sale', 105), ['300.00', '700.00', 'Partially Paid', 'none', '700.00', '0.00']);
  await refused(settle(db, 'invoice', 105, { amount: '700.01' }), 'EXCEEDS_OPEN');
  await settle(db, 'invoice', 105, { amount: '250.50' });
  assert.deepEqual(await registerRow(db, 'sale', 105), ['550.50', '449.50', 'Partially Paid', 'partial', '700.00', '250.50']);
  await settle(db, 'invoice', 105, { amount: '449.50' });
  assert.deepEqual(await registerRow(db, 'sale', 105), ['1000.00', '0.00', 'Paid', 'settled', '700.00', '700.00']);
});

test('an owed imported purchase is paid; a supplier credit is received back', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'purchase', 201, { party: 'Steel Supply', total: 500, paid: 0, balance: 500 });
  await sourceDoc(db, 'purchase', 202, { party: 'Steel Supply', total: 300, paid: 380, balance: -80 });
  assert.equal((await info(db, 'bill', 201)).direction, 'payment');
  const pay = await settle(db, 'bill', 201, { amount: '500.00', account_key: 'cash' });
  assert.deepEqual([pay.payment.payment_number, pay.payment.payment_type, pay.payment.purpose], ['PAY-2026-00001', 'payment', 'payment']);
  assert.deepEqual(await journalOf(db, pay.payment.journal_entry_id), ['cash:0.00/500.00', 'payables:500.00/0.00']);
  assert.deepEqual(await registerRow(db, 'purchase', 201), ['500.00', '0.00', 'Paid', 'settled', '500.00', '500.00']);

  /* 80.00 paid beyond the invoice: the supplier owes it back. Receiving it is money in and raises payables to zero. */
  const before = await info(db, 'bill', 202);
  assert.deepEqual([before.open_amount, before.max_amount, before.direction, before.can_settle], ['-80.00', '80.00', 'credit_receipt', true]);
  await refused(settle(db, 'bill', 202, { amount: '80.01' }), 'EXCEEDS_OPEN');
  const back = await settle(db, 'bill', 202, { amount: '80.00' });
  assert.deepEqual([back.payment.payment_number, back.payment.payment_type, back.payment.purpose, money(back.payment.amount)], ['SRFD-2026-00001', 'receipt', 'refund', '80.00']);
  assert.deepEqual(await journalOf(db, back.payment.journal_entry_id), ['bank:80.00/0.00', 'payables:0.00/80.00']);
  assert.equal(money((await one(db, 'select amount from acc_payment_allocations where payment_id = $1', [back.payment.id])).amount), '-80.00');
  assert.deepEqual(await registerRow(db, 'purchase', 202), ['300.00', '0.00', 'Paid', 'settled', '-80.00', '-80.00']);
  assert.deepEqual((await info(db, 'bill', 202)).settlements.map(s => [s.kind, s.amount, s.allocated]), [['credit_receipt', '80.00', '-80.00']]);
  assert.deepEqual([await balance(db, 'payables'), await balance(db, 'cash'), await balance(db, 'bank'), await balance(db, 'purchases'), await balance(db, 'input_vat')],
    ['420.00', '-500.00', '80.00', '0.00', '0.00']);
  assert.equal(await balancedEntries(db), 0);
});

test('a customer credit is paid out: money out, receivables back towards zero', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'sale', 102, { total: -115, paid: 0, balance: -115 });                   // a return not yet refunded
  const before = await info(db, 'invoice', 102);
  assert.deepEqual([before.open_amount, before.max_amount, before.direction], ['-115.00', '115.00', 'credit_payout']);
  const out = await settle(db, 'invoice', 102, { amount: '100.00', account_key: 'cash' });
  assert.deepEqual([out.payment.payment_number, out.payment.payment_type, out.payment.purpose], ['RFND-2026-00001', 'payment', 'refund']);
  assert.deepEqual(await journalOf(db, out.payment.journal_entry_id), ['cash:0.00/100.00', 'receivables:100.00/0.00']);
  assert.deepEqual(await registerRow(db, 'sale', 102), ['-100.00', '-15.00', 'Partially Paid', 'partial', '-115.00', '-100.00']);
  await refused(settle(db, 'invoice', 102, { amount: '15.01' }), 'EXCEEDS_OPEN');
  await settle(db, 'invoice', 102, { amount: '15.00', account_key: 'cash' });
  assert.deepEqual(await registerRow(db, 'sale', 102), ['-115.00', '0.00', 'Paid', 'settled', '-115.00', '-115.00']);
  assert.deepEqual([await balance(db, 'receivables'), await balance(db, 'cash')], ['115.00', '-115.00']);
});

test('refusals: cutover, dates, unknown or settled documents, bad input, and nothing is written when refused', { skip }, async () => {
  const none = await settlementDb({ cutover: null });
  await sourceDoc(none, 'sale', 101, { total: 1000, balance: 1000 });
  await refused(settle(none, 'invoice', 101, { amount: '10.00' }), 'NO_CUTOVER_DATE', 409);
  const blocked = await info(none, 'invoice', 101);
  assert.deepEqual([blocked.can_settle, blocked.blocked.code, blocked.open_amount, blocked.cutover_date], [false, 'NO_CUTOVER_DATE', '1000.00', null]);
  assert.match(blocked.blocked.message, /No cutover date is set/);
  assert.ok(blocked.blocked.message_ar);

  const db = await settlementDb();
  await sourceDoc(db, 'sale', 101, { total: 1000, balance: 1000 });
  await sourceDoc(db, 'sale', 103, { total: 200, paid: 200, balance: 0 });
  await sourceDoc(db, 'sale', 104, { total: 999, balance: 999, date: '2026-12-01' });          // the cutover day itself
  await sourceDoc(db, 'sale', 106, { total: 50, balance: 50, date: null });
  await refused(settle(db, 'invoice', 101, { amount: '10.00', date: '2026-11-30' }), 'SETTLEMENT_BEFORE_CUTOVER', 409);
  await refused(settle(db, 'invoice', 104, { amount: '10.00' }), 'SOURCE_NOT_BEFORE_CUTOVER', 409);
  await refused(settle(db, 'invoice', 106, { amount: '10.00' }), 'SOURCE_NOT_BEFORE_CUTOVER');
  await refused(settle(db, 'invoice', 103, { amount: '10.00' }), 'SOURCE_ALREADY_SETTLED', 409);
  await refused(settle(db, 'invoice', 999, { amount: '10.00' }), 'NOT_FOUND', 404);
  await refused(settle(db, 'bill', 101, { amount: '10.00' }), 'NOT_FOUND', 404);                // a sale is not a purchase
  await refused(info(db, 'invoice', 999), 'NOT_FOUND', 404);
  assert.deepEqual((await info(db, 'invoice', 104)).blocked.code, 'SOURCE_NOT_BEFORE_CUTOVER');
  assert.deepEqual((await info(db, 'invoice', 103)).blocked.code, 'SOURCE_ALREADY_SETTLED');
  for (const amount of ['0', '-5', '10.001', 'abc', '', '1e3']) await refused(settle(db, 'invoice', 101, { amount }), 'INVALID_AMOUNT', 400);
  await refused(settle(db, 'invoice', 101, { amount: '10.00', account_key: 'card' }), 'INVALID_PAYMENT_ACCOUNT', 400);
  await refused(settle(db, 'invoice', 101, { amount: '10.00', date: '2026-13-40' }), 'INVALID_INPUT', 400);
  await refused(settle(db, 'invoice', 101, { amount: '10.00' }, ''), 'IDEMPOTENCY_KEY_REQUIRED', 400);
  await refused(settle(db, 'quote', 101, { amount: '10.00' }), 'INVALID_PAYMENT_TARGET', 400);
  /* The database refuses the same things when called directly. */
  await rejects(call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '101', amount: '10.001', idempotency_key: 'x' }, ACTOR), 'INVALID_AMOUNT');
  await rejects(call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '101', amount: '10.00' }, ACTOR), 'IDEMPOTENCY_KEY_REQUIRED');
  await rejects(call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '101', amount: '2000.00', idempotency_key: 'x' }, ACTOR), 'EXCEEDS_OPEN');
  await rejects(call(db, 'acc_record_source_settlement', { external_id: '101', amount: '10.00', idempotency_key: 'x' }, ACTOR), 'INVALID_PAYMENT_TARGET');

  /* Without the posting accounts the journal cannot be written, so nothing at all is. */
  await db.exec("delete from acc_posting_accounts where key = 'receivables'");
  await refused(settle(db, 'invoice', 101, { amount: '10.00' }), 'POSTING_ACCOUNT_MISSING', 409);
  assert.deepEqual([await n(db, 'select count(*) n from acc_payments'), await n(db, 'select count(*) n from acc_payment_allocations'), await n(db, 'select count(*) n from acc_journal_entries'),
    await n(db, "select count(*) n from acc_document_audit where action = 'source_settlement'"), await n(db, "select count(*) n from acc_document_sequences where doc_type = 'receipt'")], [0, 0, 0, 0, 0]);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['0.00', '1000.00', 'Unpaid', 'none', '1000.00', '0.00']);
});

test('idempotency: a repeat returns the first settlement, the key cannot be reused elsewhere, and the re-check after the lock holds', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'sale', 101, { total: 1000, balance: 1000 });
  await sourceDoc(db, 'sale', 107, { total: 300, balance: 300 });
  const a = await settle(db, 'invoice', 101, { amount: '400.00' }, 'same-key');
  const b = await settle(db, 'invoice', 101, { amount: '400.00' }, 'same-key');
  assert.deepEqual([a.replayed, b.replayed, b.payment.id], [false, true, a.payment.id]);
  assert.deepEqual([await n(db, 'select count(*) n from acc_payments'), await n(db, 'select count(*) n from acc_journal_entries')], [1, 1]);
  await refused(settle(db, 'invoice', 107, { amount: '10.00' }, 'same-key'), 'IDEMPOTENCY_KEY_REUSED', 409);
  /* A key that belongs to a native payment is not a settlement of this document either. */
  const inv = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '7.00', account_key: 'bank', idempotency_key: 'native-key' }, ACTOR);
  await refused(settle(db, 'invoice', 107, { amount: '10.00' }, 'native-key'), 'IDEMPOTENCY_KEY_REUSED');

  /* The same request arriving twice at once: the second passes the first key check, waits for the document lock
     while the first commits, and must find it when it looks again. One connection cannot wait on itself, so the
     wait is staged: computing the lock key records the "first" request (once), exactly as if it had committed
     while this one waited. The function under test is unchanged. */
  await db.exec(`
    create function public.hashtextextended(p text, s bigint) returns bigint language plpgsql as $$
    begin
      if p like 'acc_source_settlement:%' and current_setting('test.first_request', true) is not null and current_setting('test.first_request', true) <> '' then
        declare v_payload jsonb := current_setting('test.first_request')::jsonb;
        begin
          perform set_config('test.first_request', '', false);
          perform acc_record_source_settlement(v_payload, null);
        end;
      end if;
      return pg_catalog.hashtextextended(p, s);
    end $$;
    set search_path = public, pg_catalog;`);
  const payload = { doc_type: 'invoice', external_id: '107', amount: '300.00', date: '2026-12-05', account_key: 'bank', idempotency_key: 'double-click' };
  await db.query("select set_config('test.first_request', $1, false)", [JSON.stringify(payload)]);
  const second = await call(db, 'acc_record_source_settlement', payload, ACTOR);
  assert.equal(second.replayed, true, 'the request that waited gets the first settlement back');
  assert.deepEqual([await n(db, "select count(*) n from acc_payments where idempotency_key = 'double-click'"),
    await n(db, "select count(*) n from acc_payment_allocations where source_external_id = '107'"),
    await n(db, "select count(*) n from acc_journal_entries where reference = $1", [second.payment.payment_number])], [1, 1, 1]);
  assert.deepEqual(await registerRow(db, 'sale', 107), ['300.00', '0.00', 'Paid', 'settled', '300.00', '300.00']);

  /* Two different requests for the same open amount, one after the other behind the lock: the second sees what the
     first settled and is refused. */
  await sourceDoc(db, 'sale', 108, { total: 90, balance: 90 });
  const racing = { doc_type: 'invoice', external_id: '108', amount: '90.00', date: '2026-12-05', account_key: 'bank' };
  await db.query("select set_config('test.first_request', $1, false)", [JSON.stringify({ ...racing, idempotency_key: 'race-a' })]);
  await rejects(call(db, 'acc_record_source_settlement', { ...racing, idempotency_key: 'race-b' }, ACTOR), 'NOTHING_OPEN');
});

test('reversal: the right journal on the right side, the open amount returns, native payments reverse as before', { skip }, async () => {
  const db = await settlementDb();
  const sb = pgSb(db);
  await sourceDoc(db, 'sale', 101, { total: 1000, balance: 1000 });
  await sourceDoc(db, 'sale', 102, { total: -115, balance: -115 });
  await sourceDoc(db, 'purchase', 201, { party: 'Steel Supply', total: 500, balance: 500 });
  await sourceDoc(db, 'purchase', 202, { party: 'Steel Supply', total: 300, paid: 380, balance: -80 });
  const receipt = (await settle(db, 'invoice', 101, { amount: '400.00' })).payment;
  const payout = (await settle(db, 'invoice', 102, { amount: '115.00', account_key: 'cash' })).payment;
  const payment = (await settle(db, 'bill', 201, { amount: '500.00', account_key: 'cash' })).payment;
  const creditBack = (await settle(db, 'bill', 202, { amount: '80.00' })).payment;

  await refused(settlements.reverseSettlement(sb, 'invoice', 101, receipt.id, '  ', ACTOR), 'REASON_REQUIRED', 400);
  await refused(settlements.reverseSettlement(sb, 'invoice', 102, receipt.id, 'wrong document', ACTOR), 'NOT_SOURCE_SETTLEMENT', 404);
  await refused(settlements.reverseSettlement(sb, 'bill', 101, receipt.id, 'wrong side', ACTOR), 'NOT_SOURCE_SETTLEMENT', 404);
  await refused(settlements.reverseSettlement(sb, 'invoice', 101, 'not-an-id', 'x', ACTOR), 'NOT_SOURCE_SETTLEMENT', 404);
  await refused(settlements.reverseSettlement(sb, 'invoice', 101, '00000000-0000-4000-8000-00000000dead', 'x', ACTOR), 'NOT_SOURCE_SETTLEMENT', 404);
  assert.equal(await n(db, 'select count(*) n from acc_payments where reversed_at is not null'), 0);

  const r1 = await settlements.reverseSettlement(sb, 'invoice', 101, receipt.id, 'entered twice', ACTOR);
  assert.deepEqual([r1.replayed, r1.payment.reversal_reason, !!r1.payment.reversed_at], [false, 'entered twice', true]);
  assert.deepEqual(await journalOf(db, r1.payment.reversal_entry_id), ['bank:0.00/400.00', 'receivables:400.00/0.00']);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['0.00', '1000.00', 'Unpaid', 'none', '1000.00', '0.00'], 'the register reads as before the settlement');
  assert.equal((await settlements.reverseSettlement(sb, 'invoice', 101, receipt.id, 'again', ACTOR)).replayed, true);
  assert.equal(await n(db, "select count(*) n from acc_journal_entries where source_type = 'payment_reversal'"), 1, 'a repeated reversal posts nothing');
  const after = await info(db, 'invoice', 101);
  assert.deepEqual([after.open_amount, after.can_settle, after.settlements.map(s => [s.number, s.reversed, s.reversal_reason])],
    ['1000.00', true, [['RCPT-2026-00001', true, 'entered twice']]]);
  await settle(db, 'invoice', 101, { amount: '1000.00' });                                     // the whole amount is open again

  const r2 = await settlements.reverseSettlement(sb, 'invoice', 102, payout.id, 'paid out in error', ACTOR);
  assert.deepEqual(await journalOf(db, r2.payment.reversal_entry_id), ['cash:115.00/0.00', 'receivables:0.00/115.00']);
  assert.deepEqual(await registerRow(db, 'sale', 102), ['0.00', '-115.00', 'Unpaid', 'none', '-115.00', '0.00']);
  const r3 = await settlements.reverseSettlement(sb, 'bill', 201, payment.id, 'wrong supplier', ACTOR);
  assert.deepEqual(await journalOf(db, r3.payment.reversal_entry_id), ['cash:500.00/0.00', 'payables:0.00/500.00']);
  const r4 = await settlements.reverseSettlement(sb, 'bill', 202, creditBack.id, 'not received', ACTOR);
  assert.deepEqual(await journalOf(db, r4.payment.reversal_entry_id), ['bank:0.00/80.00', 'payables:80.00/0.00']);
  assert.deepEqual([await balance(db, 'payables'), await balance(db, 'cash'), await balance(db, 'bank'), await balance(db, 'receivables')], ['0.00', '0.00', '1000.00', '-1000.00']);
  const reversals = (await db.query("select detail from acc_document_audit where action = 'reverse' order by id")).rows.map(r => [r.detail.record_type, r.detail.external_id, r.detail.purpose]);
  assert.deepEqual(reversals, [['sales_invoice', '101', 'payment'], ['sales_invoice', '102', 'refund'], ['purchase_invoice', '201', 'payment'], ['purchase_invoice', '202', 'refund']]);

  /* Native documents: receipt, reversal, and the paid-below-zero guard are what they were in v14. */
  const inv = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);                     // 207.00
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  const nativePay = await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '207.00', account_key: 'bank', idempotency_key: key() }, ACTOR);
  const lines = (await db.query('select id from acc_invoice_lines where invoice_id = $1', [posted.invoice.id])).rows;
  const version = (await one(db, 'select version from acc_invoices where id = $1', [posted.invoice.id])).version;
  await call(db, 'acc_issue_adjustment_note', { note_type: 'credit', reason: 'returned', idempotency_key: key(), doc_type: 'invoice', doc_id: posted.invoice.id, expected_version: version,
    lines: [{ source_line_id: lines[0].id, qty: 1 }] }, ACTOR);                                // 103.50 of credit
  const refund = await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '103.50', account_key: 'bank', reason: 'returned', idempotency_key: key() }, ACTOR);
  await rejects(call(db, 'acc_reverse_payment', nativePay.payment.id, 'x', ACTOR), 'CREDIT_ALREADY_USED');
  const undone = await call(db, 'acc_reverse_payment', refund.payment.id, 'refund cancelled', ACTOR);
  assert.deepEqual(await journalOf(db, undone.payment.reversal_entry_id), ['bank:103.50/0.00', 'receivables:0.00/103.50']);
  const nativeReversed = await call(db, 'acc_reverse_payment', nativePay.payment.id, 'bounced', ACTOR);
  assert.deepEqual(await journalOf(db, nativeReversed.payment.reversal_entry_id), ['bank:0.00/207.00', 'receivables:207.00/0.00']);
  const doc = await one(db, 'select status, paid_amount from acc_invoices where id = $1', [posted.invoice.id]);
  assert.deepEqual([doc.status, money(doc.paid_amount)], ['Posted', '0.00']);
  /* A native payment cannot be reversed through an imported document's route. */
  await refused(settlements.reverseSettlement(sb, 'invoice', 101, nativePay.payment.id, 'x', ACTOR), 'NOT_SOURCE_SETTLEMENT', 404);
  assert.equal(await balancedEntries(db), 0);
});

test('closed accounting period: no settlement and no reversal is posted into it', { skip }, async () => {
  /* Dates follow today's date, because a reversal is posted on the day it is made. */
  const today = (await one(await settlementDb({ cutover: null }), "select current_date::text d, extract(year from current_date)::int y")).d;
  const year = Number(today.slice(0, 4));
  const db = await settlementDb({ cutover: `${year}-01-01` });
  await sourceDoc(db, 'sale', 101, { total: 1000, balance: 1000, date: `${year - 1}-10-05` });
  await call(db, 'acc_create_fiscal_year_periods', year, ACTOR);
  const period = (await one(db, 'select id from acc_periods where $1::date between start_date and end_date', [today])).id;
  await call(db, 'acc_close_period', period, 'month reviewed', ACTOR);
  await refused(settle(db, 'invoice', 101, { amount: '100.00', date: today }), 'PERIOD_CLOSED', 409);
  assert.deepEqual([await n(db, 'select count(*) n from acc_payments'), await n(db, 'select count(*) n from acc_payment_allocations'), await n(db, 'select count(*) n from acc_journal_entries')], [0, 0, 0]);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['0.00', '1000.00', 'Unpaid', 'none', '1000.00', '0.00']);

  await call(db, 'acc_reopen_period', period, 'late receipt', ACTOR);
  const paid = (await settle(db, 'invoice', 101, { amount: '100.00', date: today })).payment;
  await call(db, 'acc_close_period', period, 'month reviewed again', ACTOR);
  await refused(settlements.reverseSettlement(pgSb(db), 'invoice', 101, paid.id, 'entered twice', ACTOR), 'PERIOD_CLOSED', 409);
  assert.equal((await one(db, 'select reversed_at from acc_payments where id = $1', [paid.id])).reversed_at, null, 'the settlement stays in force');
  assert.deepEqual(await registerRow(db, 'sale', 101), ['100.00', '900.00', 'Partially Paid', 'partial', '1000.00', '100.00']);
  await call(db, 'acc_reopen_period', period, 'correction', ACTOR);
  await settlements.reverseSettlement(pgSb(db), 'invoice', 101, paid.id, 'entered twice', ACTOR);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['0.00', '1000.00', 'Unpaid', 'none', '1000.00', '0.00']);
});

test('SmartLife changes a balance after money was recorded here: over-settled is flagged, never a silent figure', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'sale', 101, { total: 1000, balance: 1000 });
  const receipt = (await settle(db, 'invoice', 101, { amount: '1000.00' })).payment;
  /* The old ERP now also shows 600.00 received: its balance is 400.00, and 1,000.00 was recorded here. */
  await sourceRewrite(db, 'sale', 101, { paid: 600, balance: 400 });
  assert.deepEqual(await registerRow(db, 'sale', 101), ['1600.00', '-600.00', 'Paid', 'over_settled', '400.00', '1000.00']);
  const state = await info(db, 'invoice', 101);
  assert.deepEqual([state.over_settled, state.can_settle, state.blocked.code, state.open_amount], [true, false, 'OVER_SETTLED', '-600.00']);
  await refused(settle(db, 'invoice', 101, { amount: '100.00' }), 'OVER_SETTLED', 409);
  const summary = await one(db, "select over_settled, open_amount, settled_amount from acc_source_settlement_summary where external_id = '101'");
  assert.deepEqual([summary.over_settled, money(summary.open_amount), money(summary.settled_amount)], [true, '-600.00', '1000.00']);

  /* SmartLife shows the document fully settled while a settlement here is still live. */
  await sourceRewrite(db, 'sale', 101, { paid: 1000, balance: 0 });
  assert.deepEqual(await registerRow(db, 'sale', 101), ['2000.00', '-1000.00', 'Paid', 'over_settled', '0.00', '1000.00']);
  assert.equal((await info(db, 'invoice', 101)).blocked.code, 'OVER_SETTLED');

  /* Reversing what was recorded here clears it; the document then follows SmartLife again. */
  await sourceRewrite(db, 'sale', 101, { paid: 600, balance: 400 });
  await settlements.reverseSettlement(pgSb(db), 'invoice', 101, receipt.id, 'also recorded in SmartLife', ACTOR);
  assert.deepEqual(await registerRow(db, 'sale', 101), ['600.00', '400.00', 'Partially Paid', 'none', '400.00', '0.00']);
  assert.equal(await n(db, 'select count(*) n from acc_source_settlement_summary'), 0);
  await settle(db, 'invoice', 101, { amount: '400.00' });
  assert.deepEqual(await registerRow(db, 'sale', 101), ['1000.00', '0.00', 'Paid', 'settled', '400.00', '400.00']);

  /* A balance that grows in SmartLife simply leaves more open. */
  await sourceRewrite(db, 'sale', 101, { paid: 600, balance: 450 });
  assert.deepEqual(await registerRow(db, 'sale', 101), ['1000.00', '50.00', 'Partially Paid', 'partial', '450.00', '400.00']);
  assert.equal((await info(db, 'invoice', 101)).can_settle, true);

  /* The same on the credit side: 80.00 received back here, then SmartLife shows only 30.00 of credit. */
  await sourceDoc(db, 'purchase', 202, { party: 'Steel Supply', total: 300, paid: 380, balance: -80 });
  await settle(db, 'bill', 202, { amount: '80.00' });
  await sourceRewrite(db, 'purchase', 202, { paid: 330, balance: -30 });
  assert.deepEqual(await registerRow(db, 'purchase', 202), ['250.00', '50.00', 'Paid', 'over_settled', '-30.00', '-80.00']);
  await refused(settle(db, 'bill', 202, { amount: '10.00' }), 'OVER_SETTLED');
});

test('four-decimal SmartLife balances: what is open is the balance at two decimals; a residue below half a halala is settled', { skip }, async () => {
  const db = await settlementDb();
  await sourceDoc(db, 'sale', 301, { total: 100.0049, balance: 100.0049 });
  await sourceDoc(db, 'sale', 302, { total: 50, paid: 49.9951, balance: 0.0049 });
  await sourceDoc(db, 'sale', 303, { total: 50, paid: 49.995, balance: 0.005 });
  await sourceDoc(db, 'sale', 304, { total: 10.005, balance: 10.005 });
  assert.equal(Number((await one(db, "select balance_amount b from acc_document_register where doc_key = 'smartlife:301'")).b), 100.0049, 'an untouched document reads exactly as SmartLife has it');
  assert.deepEqual([(await info(db, 'invoice', 301)).open_amount, (await info(db, 'invoice', 304)).open_amount], ['100.00', '10.01']);
  await refused(settle(db, 'invoice', 301, { amount: '100.01' }), 'EXCEEDS_OPEN');
  await settle(db, 'invoice', 301, { amount: '100.00' });
  assert.deepEqual(await registerRow(db, 'sale', 301), ['100.00', '0.00', 'Paid', 'settled', '100.00', '100.00']);
  assert.equal(Number((await one(db, "select balance_amount b from acc_document_register where doc_key = 'smartlife:301'")).b), 0, 'no 0.0049 is left behind');
  await refused(settle(db, 'invoice', 302, { amount: '0.01' }), 'SOURCE_ALREADY_SETTLED');
  assert.deepEqual([(await info(db, 'invoice', 303)).open_amount, (await info(db, 'invoice', 303)).can_settle], ['0.01', true]);
  await settle(db, 'invoice', 303, { amount: '0.01' });
  assert.deepEqual((await registerRow(db, 'sale', 303)).slice(1, 4), ['0.00', 'Paid', 'settled']);
  await settle(db, 'invoice', 304, { amount: '10.01' });
  assert.deepEqual((await registerRow(db, 'sale', 304)).slice(1, 4), ['0.00', 'Paid', 'settled']);
});

/* ---- one truth: register = statement = dashboard = Reports, and sales, purchases and VAT do not move ---- */
const PARTY = 'Acme Trading';
const SUPPLIER = 'Steel Supply';
let paySeq = 0;
const sourcePayment = (db, docType, ext, kind, at, amount, party) => db.query(
  `insert into acc_source_payments (external_id, payment_kind, direction, doc_type, document_external_id, payment_date, amount, voucher_number, party_name, raw_payload, row_hash)
   values ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, $1)`,
  [`sp-${++paySeq}`, kind, kind === 'received' ? 'in' : 'out', docType, String(ext), at, amount, `V${paySeq}`, party]);
const statement = async (db, side, party) => (await one(db, 'select acc_party_statement($1, $2, null::date, null::date) as r', [side, party])).r;
const registerTotals = async (db, docType) => {
  const r = await one(db, `select coalesce(sum(round(balance_amount, 2)) filter (where balance_amount > 0), 0) gross, coalesce(sum(round(balance_amount, 2)) filter (where balance_amount < 0), 0) credits,
      coalesce(sum(round(balance_amount, 2)), 0) net, coalesce(sum(total_amount), 0) total, coalesce(sum(vat_amount), 0) vat
    from acc_document_register where in_totals and doc_type = $1`, [docType]);
  return { gross: money(r.gross), credits: money(r.credits), net: money(r.net), total: money(r.total), vat: money(r.vat) };
};
/* The dashboard's own steps (app/api/dashboard/summary/route.js): it reads the imported rows itself. */
async function dashboard(db) {
  const sb = pgSb(db);
  const rows = (await sb.from('erp_financial_source_records').select('record_type, party_name, record_date, total_amount, paid_amount, balance_amount, source_reference, currency')
    .in('record_type', ['sales_invoice', 'purchase_invoice'])).data;
  const cutover = await report.readCutoverDate(sb);
  const native = [...report.nativeAsSourceRows(await report.readNativeFinancialDocuments(sb, 'invoice', cutover), 'sales_invoice'),
    ...report.nativeAsSourceRows(await report.readNativeFinancialDocuments(sb, 'bill', cutover), 'purchase_invoice')];
  const all = report.beforeCutover(rows, cutover, r => r.record_date).concat(native);
  const side = type => { const list = all.filter(r => r.record_type === type); const b = balanceBreakdown(list);
    return { gross: money(b.gross), credits: money(b.credits), net: money(b.net), total: money(list.reduce((s, r) => s + Number(r.total_amount), 0)) }; };
  return { sale: side('sales_invoice'), purchase: side('purchase_invoice') };
}
/* The Reports hub's own steps (app/api/smartlife/reports/route.js), and the VAT report's totals. */
async function reportsHub(db) {
  const sb = pgSb(db);
  const [sales, purchases] = [await report.readLocalFinancialRecords(sb, 'sales_invoice'), await report.readLocalFinancialRecords(sb, 'purchase_invoice')];
  const cutover = await report.readCutoverDate(sb);
  const nativeSales = await report.readNativeFinancialDocuments(sb, 'invoice', cutover); const nativePurchases = await report.readNativeFinancialDocuments(sb, 'bill', cutover);
  const kpi = d => ({ total_amount: d.total, balance_amount: d.balance, vat_amount: d.vat });
  const s = report.beforeCutover(sales.records, cutover, r => r.date).concat(nativeSales).map(r => kpi(report.normalizeFinancialDocument('sales-invoices', r)));
  const p = report.beforeCutover(purchases.records, cutover, r => r.date).concat(nativePurchases).map(r => kpi(report.normalizeFinancialDocument('purchases', r)));
  const side = list => { const b = balanceBreakdown(list); return { gross: money(b.gross), credits: money(b.credits), net: money(b.net),
    total: money(list.reduce((t, r) => t + Number(r.total_amount), 0)), vat: money(list.reduce((t, r) => t + Number(r.vat_amount), 0)) }; };
  const vat = report.buildVatReport(report.beforeCutover(sales.records, cutover, r => r.date).concat(nativeSales), report.beforeCutover(purchases.records, cutover, r => r.date).concat(nativePurchases));
  return { sale: side(s), purchase: side(p), vat: vat.summary };
}
async function agree(db, label) {
  const [d, r] = [await dashboard(db), await reportsHub(db)];
  for (const [docType, side, party] of [['sale', 'customer', PARTY], ['purchase', 'supplier', SUPPLIER]]) {
    const reg = await registerTotals(db, docType);
    assert.deepEqual({ gross: d[docType].gross, credits: d[docType].credits, net: d[docType].net }, { gross: reg.gross, credits: reg.credits, net: reg.net }, `${label}: dashboard ${docType} = register`);
    assert.deepEqual({ gross: r[docType].gross, credits: r[docType].credits, net: r[docType].net }, { gross: reg.gross, credits: reg.credits, net: reg.net }, `${label}: Reports ${docType} = register`);
    const s = await statement(db, side, party);
    const partyBalance = money((await one(db, 'select coalesce(sum(balance_amount), 0) b from acc_document_register where in_totals and doc_type = $1 and lower(btrim(party)) = lower($2)', [docType, party])).b);
    assert.equal(money(s.closing_balance), partyBalance, `${label}: ${side} statement closing = register`);
    assert.equal(s.difference_lines, 0, `${label}: no unexplained difference line on the ${side} statement`);
  }
  assert.equal(await balancedEntries(db), 0, `${label}: every journal entry is balanced`);
  return { dashboard: d, reports: r, sale: await registerTotals(db, 'sale'), purchase: await registerTotals(db, 'purchase') };
}

test('one truth: after each settlement the register, the statements, the dashboard and the Reports hub agree; sales, purchases and VAT do not move', { skip }, async () => {
  const db = await settlementDb();
  /* Imported, before the cutover (2026-12-01):
       sale 101      1,000.00, receipts 300.0050 + 200.0050 in SmartLife: paid 500.01, balance 499.99
       sale 102       -115.00, a return not refunded:                              balance -115.00
       sale 109        230.00, another customer, unpaid:                           balance  230.00
       purchase 201    500.00, owed:                                               balance  500.00
       purchase 202    300.00, 380.00 paid:                                        balance  -80.00
     Imported on the cutover day (not counted): sale 104 999.00.
     Native: invoice 207.00 on 12-02 with a 100.00 receipt: balance 107.00.
     Receivables 499.99 + 230.00 + 107.00 = 836.99 gross, -115.00 credits, 721.99 net. Payables 500.00 gross, -80.00 credits. */
  await sourceDoc(db, 'sale', 101, { total: 1000, paid: 500.01, balance: 499.99, vat: 130.43 });
  await sourcePayment(db, 'invoice', 101, 'received', '2026-10-10', '300.0050', PARTY);
  await sourcePayment(db, 'invoice', 101, 'received', '2026-11-02', '200.0050', PARTY);
  await sourceDoc(db, 'sale', 102, { total: -115, balance: -115, vat: -15, date: '2026-11-10' });
  await sourceDoc(db, 'sale', 109, { party: 'Other Customer', total: 230, balance: 230, vat: 30 });
  await sourceDoc(db, 'sale', 104, { total: 999, balance: 999, vat: 130.3, date: '2026-12-01' });
  await sourceDoc(db, 'purchase', 201, { party: SUPPLIER, total: 500, balance: 500, vat: 65.22 });
  await sourceDoc(db, 'purchase', 202, { party: SUPPLIER, total: 300, paid: 380, balance: -80, vat: 39.13 });
  await sourcePayment(db, 'bill', 202, 'sent', '2026-10-20', '380.00', SUPPLIER);
  const inv = await call(db, 'acc_save_invoice', invoicePayload({ customer_name: PARTY, invoice_date: '2026-12-02' }), ACTOR);
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: '100.00', account_key: 'bank', payment_date: '2026-12-03', idempotency_key: key() }, ACTOR);

  const start = await agree(db, 'start');
  assert.deepEqual([start.sale.gross, start.sale.credits, start.sale.net, start.purchase.gross, start.purchase.credits, start.purchase.net], ['836.99', '-115.00', '721.99', '500.00', '-80.00', '420.00']);
  const fixed = { saleTotal: start.sale.total, saleVat: start.sale.vat, purchaseTotal: start.purchase.total, purchaseVat: start.purchase.vat, vat: start.reports.vat,
    sales: await balance(db, 'sales'), outputVat: await balance(db, 'output_vat'), purchases: await balance(db, 'purchases'), inputVat: await balance(db, 'input_vat') };
  const unchanged = async (state, label) => {
    assert.deepEqual([state.sale.total, state.sale.vat, state.purchase.total, state.purchase.vat], [fixed.saleTotal, fixed.saleVat, fixed.purchaseTotal, fixed.purchaseVat], `${label}: register sales, purchases and VAT`);
    assert.deepEqual([state.dashboard.sale.total, state.dashboard.purchase.total, state.reports.sale.total, state.reports.sale.vat, state.reports.purchase.total, state.reports.purchase.vat],
      [start.dashboard.sale.total, start.dashboard.purchase.total, start.reports.sale.total, start.reports.sale.vat, start.reports.purchase.total, start.reports.purchase.vat], `${label}: dashboard and Reports totals`);
    assert.deepEqual(state.reports.vat, fixed.vat, `${label}: VAT report`);
    assert.deepEqual([await balance(db, 'sales'), await balance(db, 'output_vat'), await balance(db, 'purchases'), await balance(db, 'input_vat')],
      [fixed.sales, fixed.outputVat, fixed.purchases, fixed.inputVat], `${label}: revenue, purchases and VAT accounts`);
  };
  const ledger0 = { receivables: Number(await balance(db, 'receivables')), payables: Number(await balance(db, 'payables')), bank: Number(await balance(db, 'bank')), cash: Number(await balance(db, 'cash')) };
  const moved = async () => ({ receivables: money(Number(await balance(db, 'receivables')) - ledger0.receivables), payables: money(Number(await balance(db, 'payables')) - ledger0.payables),
    bank: money(Number(await balance(db, 'bank')) - ledger0.bank), cash: money(Number(await balance(db, 'cash')) - ledger0.cash) });

  /* 1. Part of sale 101: 199.99 into the bank. */
  const part = (await settle(db, 'invoice', 101, { amount: '199.99', date: '2026-12-05', reference: 'TRF-9' })).payment;
  let now = await agree(db, 'after a part receipt');
  assert.deepEqual([now.sale.gross, now.sale.credits, now.sale.net], ['637.00', '-115.00', '522.00']);
  assert.deepEqual(await moved(), { receivables: '-199.99', payables: '0.00', bank: '199.99', cash: '0.00' });
  await unchanged(now, 'after a part receipt');

  /* 2. The rest of sale 101 in cash, and a receipt entered by mistake then reversed. */
  await settle(db, 'invoice', 101, { amount: '250.00', date: '2026-12-06', account_key: 'cash' });
  const mistake = (await settle(db, 'invoice', 101, { amount: '50.00', date: '2026-12-07' })).payment;
  await settlements.reverseSettlement(pgSb(db), 'invoice', 101, mistake.id, 'entered twice', ACTOR);
  await settle(db, 'invoice', 101, { amount: '50.00', date: '2026-12-08', account_key: 'cash' });
  now = await agree(db, 'after the rest');
  assert.deepEqual([now.sale.gross, now.sale.credits, now.sale.net], ['337.00', '-115.00', '222.00']);
  assert.deepEqual(await moved(), { receivables: '-499.99', payables: '0.00', bank: '199.99', cash: '300.00' });
  await unchanged(now, 'after the rest');

  /* 3. The customer's credit paid out, the supplier paid in part, the supplier's credit received back. */
  await settle(db, 'invoice', 102, { amount: '115.00', date: '2026-12-08', account_key: 'cash' });
  await settle(db, 'bill', 201, { amount: '200.00', date: '2026-12-08' });
  await settle(db, 'bill', 202, { amount: '80.00', date: '2026-12-09' });
  now = await agree(db, 'after credits and the supplier');
  assert.deepEqual([now.sale.gross, now.sale.credits, now.sale.net, now.purchase.gross, now.purchase.credits, now.purchase.net], ['337.00', '0.00', '337.00', '300.00', '0.00', '300.00']);
  /* Debit less credit: receivables fell by 499.99 and rose by 115.00; payables were debited 200.00 and credited 80.00. */
  assert.deepEqual(await moved(), { receivables: '-384.99', payables: '120.00', bank: '79.99', cash: '185.00' });
  await unchanged(now, 'after credits and the supplier');

  /* The statement shows each settlement recorded here as its own dated line; the reversed one is not there. */
  const s = await statement(db, 'customer', PARTY);
  const of = docKey => s.lines.filter(l => l.doc_key === docKey).map(l => [l.kind, l.date, money(l.debit), money(l.credit), l.reference]);
  assert.deepEqual(of('smartlife:101'), [['invoice', '2026-10-05', '1000.00', '0.00', 'REF-101'], ['payment', '2026-10-10', '0.00', '300.01', 'V1'], ['payment', '2026-11-02', '0.00', '200.00', 'V2'],
    ['payment', '2026-12-05', '0.00', '199.99', part.payment_number], ['payment', '2026-12-06', '0.00', '250.00', 'RCPT-2026-00003'], ['payment', '2026-12-08', '0.00', '50.00', 'RCPT-2026-00005']]);
  assert.deepEqual(of('smartlife:102'), [['return', '2026-11-10', '0.00', '115.00', 'REF-102'], ['refund', '2026-12-08', '115.00', '0.00', 'RFND-2026-00001']]);
  assert.equal(s.lines.some(l => l.reference === mistake.payment_number), false, 'a reversed settlement is not on the statement');
  assert.equal(s.lines.find(l => l.reference === part.payment_number).description, 'TRF-9');
  assert.equal(money(s.closing_balance), '107.00', 'only the native invoice is still open for this customer');
  const sup = await statement(db, 'supplier', SUPPLIER);
  assert.deepEqual(sup.lines.filter(l => l.doc_key === 'smartlife:202').map(l => [l.kind, money(l.debit), money(l.credit)]), [['bill', '0.00', '300.00'], ['payment', '380.00', '0.00'], ['refund', '0.00', '80.00']]);
  assert.equal(money(sup.closing_balance), '300.00');
  const parties = (await one(db, "select acc_statement_parties('customer', null, 25, 0) r")).r;
  assert.equal(money(parties.side_balance), now.sale.net, 'the party list totals the same reduced balances');

  /* Reversing everything returns every total to where it started. */
  for (const row of (await db.query("select p.id, a.source_record_type t, a.source_external_id e from acc_payments p join acc_payment_allocations a on a.payment_id = p.id where a.source_external_id is not null and p.reversed_at is null")).rows) {
    await settlements.reverseSettlement(pgSb(db), row.t === 'sales_invoice' ? 'invoice' : 'bill', row.e, row.id, 'test cleanup', ACTOR);
  }
  const end = await agree(db, 'after reversing everything');
  assert.deepEqual([end.sale, end.purchase, end.dashboard, end.reports], [start.sale, start.purchase, start.dashboard, start.reports]);
  assert.deepEqual(await moved(), { receivables: '0.00', payables: '0.00', bank: '0.00', cash: '0.00' });
});
