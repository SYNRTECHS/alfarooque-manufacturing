'use strict';

/* Receipt, payment and expense vouchers, transfers and manual journals (migration v25) against a real, disposable,
   in-process Postgres (PGlite) with v05, v12, v13, v14, v16, v18, v19, v23 and v25 applied. Each case asserts ledger
   facts, not only that a call returned: the journal lines by account, debit = credit for every entry, document
   statuses and balances, that a refused call wrote nothing and used no number, and that the trial balance of v18 and
   of v23 stays balanced. Every figure is made up and worked out by hand beside the case. Real concurrency (two
   connections) cannot be shown on PGlite; the lock order is in the migration and belongs on an isolated Postgres. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, call, rejects, n, money, journalOf, ACTOR, TAX_15, V19, V20, V25, vouchersDb, sourceDoc, one, account, key,
  save, post, reverse, allocate, doc, blockers, postedInvoice, postedBill, ledger, snapshot, refuses, assertBooksBalance } = require('./vouchersTestkit');

const { sourceRewrite } = require('./sourceSettlementsTestkit');

const skip = !PGlite;
/* 3 x 100.00 + 15% VAT = 345.00 */
const LINE345 = [{ description: 'Panel', qty: 3, unit_price: 100, tax_rate: 15 }];
const row = async (db, table, id) => one(db, `select * from ${table} where id = $1`, [id]);
const registerRow = async (db, ext) => {
  const r = await one(db, 'select paid_amount, balance_amount, status, settlement_state, settled_amount from acc_document_register where doc_key = $1', [`smartlife:${ext}`]);
  return [money(r.paid_amount), money(r.balance_amount), r.status, r.settlement_state, money(r.settled_amount)];
};
const allocationsOf = async (db, paymentId) => (await db.query(
  `select coalesce(invoice_id::text, bill_id::text, source_record_type || ':' || source_external_id) t, amount from acc_payment_allocations
    where payment_id = $1 order by created_at, amount`, [paymentId])).rows.map(r => `${r.t}=${money(r.amount)}`);
const entryCount = db => n(db, 'select count(*) n from acc_journal_entries');
const receipt = (db, over = {}) => ({ kind: 'receipt', counterpart: 'party', party_name: 'Acme Trading', amount: '1000', money_account_id: db.money.bank, ...over });
const V25_FUNCTIONS = ['acc_payments_voucher_guard', 'acc_voucher_assert_read_committed', 'acc_voucher_amount_ok', 'acc_assert_voucher_account', 'acc_voucher_assert_allocation', 'acc_save_money_account',
  'acc_money_account_balances', 'acc_voucher_doc', 'acc_save_voucher', 'acc_post_voucher', 'acc_reverse_voucher', 'acc_allocate_voucher',
  'acc_delete_draft_voucher', 'acc_voucher_blockers', 'acc_voucher_open_documents', 'acc_party_advances', 'acc_report_voucher_vat',
  'acc_voucher_attachment_add', 'acc_voucher_attachment_delete', 'acc_voucher_attachment_content'];
const V25_TABLES = ['acc_money_accounts', 'acc_vouchers', 'acc_voucher_lines', 'acc_voucher_audit'];

/* ---------------------------------------------------------------------------------------------------- 1 */
test('1. v25 applies again on top of itself, stays server-only, and the reversal guard survives a re-run of v19', { skip }, async () => {
  const db = await vouchersDb({ roles: true });
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  const b64 = Buffer.from('scan of the invoice').toString('base64');
  await call(db, 'acc_attachment_add', { kind: 'invoice', id: inv.invoice.id }, 'scan.txt', 'text/plain', b64, null, ACTOR);
  const posted = await post(db, await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '100' }] })));
  const plain = await post(db, await save(db, receipt(db, { amount: '50' })));                 // on account, no document
  const before = await snapshot(db);
  const ledgerBefore = await ledger(db);

  await db.exec(read(V25));
  await db.exec(read(V25));
  assert.deepEqual(await snapshot(db), before, 'a second and a third run change no row');
  assert.deepEqual(await ledger(db), ledgerBefore);

  /* Structure: every new table has row level security and no policy; the scope check was replaced, not duplicated. */
  for (const t of V25_TABLES) {
    assert.equal((await one(db, 'select relrowsecurity r from pg_class where relname = $1', [t])).r, true, `${t}: row level security`);
    assert.equal(await n(db, 'select count(*) n from pg_policies where tablename = $1', [t]), 0, `${t}: no policy`);
  }
  assert.equal(await n(db, "select count(*) n from pg_trigger where tgname = 'acc_payments_voucher_guard' and not tgisinternal"), 1);
  assert.equal(await n(db, "select count(*) n from pg_constraint where conname = 'acc_attachments_scope_chk'"), 0, 'the v16 scope check is replaced');
  for (const c of ['acc_attachments_scope_v25_chk', 'acc_attachments_voucher_fk', 'acc_payments_voucher_fk']) {
    assert.equal((await one(db, 'select convalidated v from pg_constraint where conname = $1', [c])).v, true, `${c} is validated`);
  }
  assert.equal(await n(db, "select count(*) n from pg_indexes where indexname in ('acc_payments_voucher_uk', 'acc_attachments_voucher_file_uk', 'acc_vouchers_idempotency_uk', 'acc_voucher_audit_request_uk')"), 4);
  /* A file belongs to exactly one of the four scopes; the v16 function still serves an invoice. */
  await assert.rejects(db.query(`insert into acc_attachments (invoice_id, voucher_id, file_name, content_type, byte_size, sha256, content)
    values ($1, $2, 'x.txt', 'text/plain', 1, encode(sha256('x'::bytea), 'hex'), 'x'::bytea)`, [inv.invoice.id, posted.voucher.id]), /acc_attachments_scope_v25_chk/);
  await assert.rejects(db.query(`insert into acc_attachments (file_name, content_type, byte_size, sha256, content)
    values ('x.txt', 'text/plain', 1, encode(sha256('x'::bytea), 'hex'), 'x'::bytea)`), /acc_attachments_scope_v25_chk/);
  const again = await call(db, 'acc_attachment_add', { kind: 'invoice', id: inv.invoice.id }, 'second.txt', 'text/plain', Buffer.from('another').toString('base64'), null, ACTOR);
  assert.equal(again.duplicate, false);
  assert.equal(await n(db, 'select count(*) n from acc_attachments where invoice_id is not null and voucher_id is null'), 2);
  const afterUpload = await snapshot(db);

  /* Access: nothing for the public API roles, everything for the service role, also after the v20 sweep. */
  const access = async () => {
    const fns = (await db.query(`select p.proname, has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u,
                                        has_function_privilege('service_role', p.oid, 'execute') s
                                   from pg_proc p where p.proname = any ($1::text[]) order by 1`, [V25_FUNCTIONS])).rows;
    assert.equal(fns.length, V25_FUNCTIONS.length, 'every v25 function exists once (no overload left behind)');
    for (const f of fns) assert.deepEqual([f.proname, f.a, f.u, f.s], [f.proname, false, false, true]);
    for (const t of [...V25_TABLES, 'acc_voucher_register']) {
      const p = await one(db, `select has_table_privilege('anon', $1, 'select') a, has_table_privilege('authenticated', $1, 'select') u,
                                      has_table_privilege('service_role', $1, 'select') s`, [t]);
      assert.deepEqual([t, p.a, p.u, p.s], [t, false, false, true]);
    }
    for (const t of V25_TABLES) {
      assert.equal((await one(db, "select has_table_privilege('service_role', $1, 'insert, update, delete') w", [t])).w, true, `${t}: the server writes`);
      assert.equal((await one(db, "select has_any_column_privilege('anon', $1, 'insert, update') w", [t])).w, false);
    }
  };
  await access();
  await db.exec(read(V20));
  await access();

  /* The older reversal path is closed for a voucher's payment, and stays closed when v19 re-creates its function. */
  const entries = await entryCount(db);
  const oldPath = v => call(db, 'acc_reverse_payment', v.voucher.payment_id, 'through the old button', ACTOR);
  await rejects(oldPath(plain), 'USE_VOUCHER_REVERSAL');
  await assert.rejects(oldPath(posted), /ACC:(USE_VOUCHER_REVERSAL|CREDIT_ALREADY_USED)/);
  await db.exec(read(V19));
  await db.exec(read(V25));
  await rejects(oldPath(plain), 'USE_VOUCHER_REVERSAL');
  await db.exec(read(V19));                                              // v19 last, v25 not run after it: the trigger is still there
  await rejects(oldPath(plain), 'USE_VOUCHER_REVERSAL');
  await assert.rejects(oldPath(posted), /ACC:(USE_VOUCHER_REVERSAL|CREDIT_ALREADY_USED)/);
  assert.equal(await entryCount(db), entries, 'the refused reversals left no journal entry behind');
  assert.equal((await row(db, 'acc_payments', plain.voucher.payment_id)).reversed_at, null);
  assert.equal((await row(db, 'acc_payments', posted.voucher.payment_id)).reversed_at, null);
  assert.deepEqual(await snapshot(db), afterUpload);
  /* The voucher's own reversal still works after all of that. */
  const rev = await reverse(db, posted);
  assert.equal(rev.voucher.status, 'Reversed');
  await assertBooksBalance(db, 'after re-runs');
});

/* ---------------------------------------------------------------------------------------------------- 2 */
test('2. gates: switch off, no cutover date, date before the cutover, closed period: refused, nothing written, no number used', { skip }, async () => {
  const db = await vouchersDb({ enabled: false });
  assert.equal((await one(db, 'select native_voucher_posting_enabled e from acc_settings')).e, false, 'the migration leaves the switch off');
  const rent = await account(db, 'rent'); const capital = await account(db, 'capital');
  /* Drafts of every kind save with the switch off. */
  const drafts = [
    await save(db, receipt(db, { amount: '500' })),
    await save(db, { kind: 'payment', party_name: 'Wood Supplier', amount: '75', money_account_id: db.money.cash }),
    await save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [{ account_id: rent, debit: '40' }] }),
    await save(db, { kind: 'transfer', amount: '60', money_account_id: db.money.bank, to_money_account_id: db.money.cash }),
    await save(db, { kind: 'journal', lines: [{ account_id: rent, debit: '10' }, { account_id: capital, credit: '10' }] }),
  ];
  assert.deepEqual(drafts.map(d => [d.voucher.kind, d.voucher.status, d.voucher.voucher_number]),
    [['receipt', 'Draft', null], ['payment', 'Draft', null], ['expense', 'Draft', null], ['transfer', 'Draft', null], ['journal', 'Draft', null]]);
  for (const d of drafts) {
    assert.deepEqual(await blockers(db, d.voucher.id), ['VOUCHER_POSTING_DISABLED']);
    await refuses(db, () => post(db, d), 'VOUCHER_POSTING_DISABLED');
  }
  const d = drafts[0];

  await db.query('update acc_settings set native_voucher_posting_enabled = true, cutover_date = null');
  assert.deepEqual(await blockers(db, d.voucher.id), ['NO_CUTOVER_DATE']);
  await refuses(db, () => post(db, d), 'NO_CUTOVER_DATE');

  await db.query("update acc_settings set cutover_date = '2026-12-01'");
  const early = await save(db, receipt(db, { amount: '500', voucher_date: '2026-11-30' }));
  assert.deepEqual(await blockers(db, early.voucher.id), ['DATE_BEFORE_CUTOVER']);
  await refuses(db, () => post(db, early), 'DATE_BEFORE_CUTOVER');

  await call(db, 'acc_create_fiscal_year_periods', 2026, ACTOR);
  const december = (await one(db, "select id from acc_periods where name = '2026-12'")).id;
  await call(db, 'acc_close_period', december, 'month closed', ACTOR);
  assert.deepEqual(await blockers(db, d.voucher.id), ['PERIOD_CLOSED']);
  await refuses(db, () => post(db, d), 'PERIOD_CLOSED');

  /* Not one number was drawn, not one payment row or journal entry exists. */
  assert.equal(await n(db, 'select count(*) n from acc_document_sequences'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_payments'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);

  await call(db, 'acc_reopen_period', december, 'correction', ACTOR);
  assert.deepEqual(await blockers(db, d.voucher.id), []);
  const posted = await post(db, d);
  assert.equal(posted.voucher.voucher_number, 'RCPT-2026-00001', 'the first number: the refused attempts used none');
  assert.equal((await row(db, 'acc_journal_entries', posted.voucher.journal_entry_id)).journal_number, 'JE-2026-00001');
  await assertBooksBalance(db, 'gates');
});

/* ---------------------------------------------------------------------------------------------------- 3 */
test('3. receipt 1000 over a native invoice (300) and an imported invoice (400): journal, allocations, advance, statuses', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);                                                  // 345.00
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  const draft = await save(db, receipt(db, { party_name: '  ACME trading ', reference: 'TT-1', lines: [
    { invoice_id: inv.invoice.id, amount: '300' }, { source_record_type: 'sales_invoice', source_external_id: '9001', amount: '400' }] }));
  assert.deepEqual([money(draft.allocated), money(draft.unallocated), draft.voucher.party_type, draft.voucher.party_name], ['700.00', '300.00', 'customer', 'ACME trading']);
  assert.equal(await n(db, 'select count(*) n from acc_payments'), 0, 'a draft writes no payment row');
  const open = await call(db, 'acc_voucher_open_documents', 'customer', 'acme trading');
  assert.deepEqual(open.documents.map(x => [x.kind, money(x.balance)]), [['imported', '400.00'], ['invoice', '345.00']]);

  const p = await post(db, draft);
  assert.deepEqual([p.voucher.status, p.voucher.voucher_number, money(p.voucher.amount), money(p.allocated), money(p.unallocated)],
    ['Posted', 'RCPT-2026-00001', '1000.00', '700.00', '300.00']);
  /* The whole amount is on the control account; the journal has exactly these two lines. */
  assert.deepEqual(await journalOf(db, p.voucher.journal_entry_id), ['bank:1000.00/0.00', 'receivables:0.00/1000.00']);
  const entry = await row(db, 'acc_journal_entries', p.voucher.journal_entry_id);
  assert.deepEqual([entry.source_type, entry.source_id, entry.status, money(entry.total_debit), money(entry.total_credit), entry.reference],
    ['payment', p.voucher.payment_id, 'Posted', '1000.00', '1000.00', 'RCPT-2026-00001']);
  /* One payment row, numbered like the voucher, with one allocation per document. */
  const pay = await row(db, 'acc_payments', p.voucher.payment_id);
  assert.deepEqual([pay.payment_number, pay.payment_type, pay.purpose, money(pay.amount), pay.account_key, pay.voucher_id, pay.journal_entry_id, pay.invoice_id, pay.bill_id, pay.idempotency_key],
    ['RCPT-2026-00001', 'receipt', 'payment', '1000.00', 'bank', p.voucher.id, p.voucher.journal_entry_id, null, null, `voucher:${p.voucher.id}`]);
  assert.equal(await n(db, 'select count(*) n from acc_payments'), 1);
  assert.deepEqual(await allocationsOf(db, pay.id), [`${inv.invoice.id}=300.00`, 'sales_invoice:9001=400.00']);
  /* The documents: the native invoice is part paid, the imported one is settled here and SmartLife's row is untouched. */
  const invNow = await row(db, 'acc_invoices', inv.invoice.id);
  assert.deepEqual([invNow.status, money(invNow.paid_amount)], ['Partially Paid', '300.00']);
  assert.deepEqual(await registerRow(db, '9001'), ['400.00', '0.00', 'Paid', 'settled', '400.00']);
  const src = await one(db, "select paid_amount, balance_amount from erp_financial_source_records where external_id = '9001'");
  assert.deepEqual([money(src.paid_amount), money(src.balance_amount)], ['0.00', '400.00'], 'the imported row itself is never written');
  /* The statement shows the allocated parts under their documents, with no difference line; the rest is the advance. */
  const lines = (await db.query("select kind, amount from acc_party_statement_lines where side = 'customer' and party_key = 'acme trading' order by doc_key, sort_group")).rows
    .map(r => `${r.kind}:${money(r.amount)}`).sort();
  assert.deepEqual(lines, ['invoice:345.00', 'invoice:400.00', 'payment:-300.00', 'payment:-400.00']);
  const advances = await call(db, 'acc_party_advances', 'customer', 'Acme Trading');
  assert.deepEqual([money(advances.total), advances.vouchers.length, advances.vouchers[0].voucher_number], ['300.00', 1, 'RCPT-2026-00001']);
  /* The v23 payments report and the entry drill-down read the voucher with no change to them. */
  const report = (await one(db, "select acc_report_payments('2026-12-01'::date, '2026-12-31'::date, 'in') r")).r;
  assert.deepEqual(report.payments.map(x => [x.payment_number, money(x.amount), x.documents.length, x.debit_accounts[0].name, x.credit_accounts[0].name]),
    [['RCPT-2026-00001', '1000.00', 2, 'bank', 'receivables']]);
  const drill = await call(db, 'acc_report_entry', 'native', p.voucher.journal_entry_id);
  assert.deepEqual([drill.document.kind, drill.document.number, drill.document.documents.length], ['payment', 'RCPT-2026-00001', 2]);

  /* The supplier side: 500 paid from the cash box over a native bill (143.75, in full) and an imported purchase (100 of 250). */
  const bill = await postedBill(db, 'Wood Supplier');                                                            // 143.75
  await sourceDoc(db, 'purchase', '7001', { party: 'Wood Supplier', total: 250, balance: 250 });
  const pv = await post(db, await save(db, { kind: 'payment', party_name: 'Wood Supplier', amount: '500', money_account_id: db.money.cash, lines: [
    { bill_id: bill.bill.id, amount: '143.75' }, { source_record_type: 'purchase_invoice', source_external_id: '7001', amount: '100' }] }));
  assert.deepEqual([pv.voucher.voucher_number, money(pv.allocated), money(pv.unallocated)], ['PAY-2026-00001', '243.75', '256.25']);
  assert.deepEqual(await journalOf(db, pv.voucher.journal_entry_id), ['cash:0.00/500.00', 'payables:500.00/0.00']);
  const billNow = await row(db, 'acc_bills', bill.bill.id);
  assert.deepEqual([billNow.status, money(billNow.paid_amount)], ['Paid', '143.75']);
  assert.deepEqual(await registerRow(db, '7001'), ['100.00', '150.00', 'Partially Paid', 'partial', '100.00']);
  const payOut = await row(db, 'acc_payments', pv.voucher.payment_id);
  assert.deepEqual([payOut.payment_type, payOut.account_key], ['payment', 'cash']);
  assert.equal(money((await call(db, 'acc_party_advances', 'supplier', null)).total), '256.25');
  /* receivables: 345 invoice - 1000 receipt; payables: -143.75 bill + 500 payment. */
  const led = await ledger(db);
  assert.deepEqual([led.receivables, led.payables, led.bank, led.cash], ['-655.00', '356.25', '1000.00', '-500.00']);
  await assertBooksBalance(db, 'receipt and payment');
});

/* ---------------------------------------------------------------------------------------------------- 4 */
test('4. two identical save requests and two posts: one voucher, one number, one payment row, one entry', { skip }, async () => {
  const db = await vouchersDb();
  const payload = receipt(db, { amount: '250', idempotency_key: 'same-request' });
  const a = await save(db, payload);
  const b = await save(db, payload);
  assert.equal(b.voucher.id, a.voucher.id);
  assert.equal(b.replayed, true);
  assert.equal(await n(db, 'select count(*) n from acc_vouchers'), 1);
  assert.equal(await n(db, "select count(*) n from acc_voucher_audit where action = 'create' and kind = 'receipt'"), 1);
  await refuses(db, () => save(db, { ...payload, kind: 'payment', party_name: 'Wood Supplier', money_account_id: db.money.cash }), 'IDEMPOTENCY_KEY_REUSED');

  const first = await post(db, a);
  const second = await post(db, a);                                    // the second click, still holding the draft's version
  assert.equal(second.replayed, true);
  assert.deepEqual([second.voucher.id, second.voucher.voucher_number, second.voucher.journal_entry_id, second.voucher.payment_id],
    [first.voucher.id, 'RCPT-2026-00001', first.voucher.journal_entry_id, first.voucher.payment_id]);
  assert.equal(first.replayed, undefined);
  assert.equal((await one(db, "select last_no from acc_document_sequences where doc_type = 'receipt'")).last_no, 1, 'one receipt number');
  assert.equal((await one(db, "select last_no from acc_document_sequences where doc_type = 'journal'")).last_no, 1, 'one journal number');
  assert.equal(await n(db, 'select count(*) n from acc_payments'), 1);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 1);
  assert.equal(await n(db, 'select count(*) n from acc_journal_lines'), 2);
  assert.equal(await n(db, "select count(*) n from acc_voucher_audit where action = 'post'"), 1);
  assert.deepEqual(await ledger(db), { bank: '250.00', receivables: '-250.00' });
  /* A second payment row for the same voucher is impossible even by a direct write. */
  await assert.rejects(db.query("insert into acc_payments (payment_type, amount, voucher_id) values ('receipt', 250, $1)", [a.voucher.id]), /acc_payments_voucher_uk/);
  await assertBooksBalance(db, 'idempotency');
});

/* ---------------------------------------------------------------------------------------------------- 5 */
test('5. allocations that must be refused: over the document, over the voucher, wrong side, another party, not payable', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);                                                  // 345.00
  const other = await postedInvoice(db, 'Beta Stores', LINE345);
  const bill = await postedBill(db, 'Acme Trading');                                                             // a bill of the same name
  const draftInv = (await call(db, 'acc_save_invoice', { customer_name: 'Acme Trading', invoice_date: '2026-12-02', idempotency_key: key(), lines: LINE345 }, ACTOR)).invoice.id;
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  await sourceDoc(db, 'sale', '9002', { party: 'Acme Trading', total: -50, balance: -50 });                      // a credit: paid out through v19, not a voucher
  await sourceDoc(db, 'sale', '9003', { party: 'Acme Trading', date: '2026-12-03', total: 90, balance: 90 });    // dated after the cutover
  await sourceDoc(db, 'purchase', '7001', { party: 'Acme Trading', total: 250, balance: 250 });
  const rent = await account(db, 'rent');
  const imported = (ext, amount, type = 'sales_invoice') => ({ source_record_type: type, source_external_id: ext, amount });

  /* Refused when the draft is saved: nothing is stored at all. */
  await refuses(db, () => save(db, receipt(db, { lines: [{ bill_id: bill.bill.id, amount: '10' }] })), 'INVALID_PAYMENT_TARGET');
  await refuses(db, () => save(db, receipt(db, { lines: [imported('7001', '10', 'purchase_invoice')] })), 'INVALID_PAYMENT_TARGET');
  await refuses(db, () => save(db, receipt(db, { party_type: 'supplier' })), 'INVALID_PAYMENT_TARGET');
  await refuses(db, () => save(db, receipt(db, { lines: [{ invoice_id: draftInv, amount: '10' }] })), 'NOT_PAYABLE');
  await refuses(db, () => save(db, receipt(db, { lines: [imported('none', '10')] })), 'NOT_FOUND');
  await refuses(db, () => save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '10' }, { invoice_id: inv.invoice.id, amount: '5' }] })), 'DUPLICATE_LINE');
  await refuses(db, () => save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '10.005' }] })), 'INVALID_AMOUNT');
  await refuses(db, () => save(db, receipt(db, { lines: [{ account_id: rent, credit: '10' }] })), 'INVALID_VOUCHER_LINE');
  await refuses(db, () => save(db, receipt(db, { party_name: ' ' })), 'PARTY_REQUIRED');
  assert.equal(await n(db, 'select count(*) n from acc_vouchers'), 0);

  /* Refused when posted: the draft stays a draft, no number, no payment, no entry. */
  const cases = [
    [receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '345.01' }] }), 'OVERPAYMENT'],
    [receipt(db, { lines: [imported('9001', '400.01')] }), 'EXCEEDS_OPEN'],
    [receipt(db, { amount: '500', lines: [{ invoice_id: inv.invoice.id, amount: '345' }, imported('9001', '400')] }), 'ALLOCATION_EXCEEDS_VOUCHER'],
    [receipt(db, { lines: [{ invoice_id: other.invoice.id, amount: '100' }] }), 'DIFFERENT_PARTY'],
    [receipt(db, { lines: [imported('9002', '10')] }), 'NOT_PAYABLE'],
    [receipt(db, { lines: [imported('9003', '10')] }), 'SOURCE_NOT_BEFORE_CUTOVER'],
  ];
  for (const [payload, code] of cases) {
    const d = await save(db, payload);
    assert.ok((await blockers(db, d.voucher.id)).includes(code), `the blockers list names ${code}`);
    await refuses(db, () => post(db, d), code);
    assert.equal((await doc(db, d.voucher.id)).voucher.status, 'Draft');
  }
  /* A line of the wrong side written straight into the table is still caught by posting. */
  const forged = await save(db, receipt(db));
  await db.query("insert into acc_voucher_lines (voucher_id, sort_order, line_type, bill_id, amount) values ($1, 1, 'allocation', $2, 10)", [forged.voucher.id, bill.bill.id]);
  await refuses(db, () => post(db, forged), 'INVALID_PAYMENT_TARGET');
  /* A document that stopped being payable between the draft and the posting. */
  const late = await save(db, receipt(db, { party_name: 'Beta Stores', lines: [{ invoice_id: other.invoice.id, amount: '100' }] }));
  await call(db, 'acc_reverse_invoice', other.invoice.id, 'issued twice', (await row(db, 'acc_invoices', other.invoice.id)).version, ACTOR);
  await refuses(db, () => post(db, late), 'NOT_PAYABLE');
  /* Part of the imported invoice was already received through the document itself (v19): only the rest is open. */
  await call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '9001', amount: '150', date: '2026-12-04', account_key: 'bank', idempotency_key: key() }, ACTOR);
  const tooMuch = await save(db, receipt(db, { lines: [imported('9001', '250.01')] }));
  await refuses(db, () => post(db, tooMuch), 'EXCEEDS_OPEN');
  const ok = await post(db, await save(db, receipt(db, { amount: '250', lines: [imported('9001', '250')] })));
  assert.deepEqual([ok.voucher.status, money(ok.unallocated)], ['Posted', '0.00']);
  assert.deepEqual(await registerRow(db, '9001'), ['400.00', '0.00', 'Paid', 'settled', '400.00']);
  assert.deepEqual(await journalOf(db, ok.voucher.journal_entry_id), ['bank:250.00/0.00', 'receivables:0.00/250.00']);
  assert.equal(await n(db, "select count(*) n from acc_vouchers where status = 'Posted'"), 1, 'of all these attempts exactly one voucher posted');
  await assertBooksBalance(db, 'refusals');
});

/* ---------------------------------------------------------------------------------------------------- 6 */
test('6. allocating an advance later moves no ledger; a second voucher cannot take what is no longer owed', { skip }, async () => {
  const db = await vouchersDb();
  const a = await postedInvoice(db, 'Acme Trading', LINE345);                                                    // 345.00
  const c = await postedInvoice(db, 'Acme Trading', LINE345);                                                    // 345.00
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  /* Two other receipts drafted while both invoices were still open. */
  const rivalA = await save(db, receipt(db, { amount: '345', lines: [{ invoice_id: a.invoice.id, amount: '345' }] }));
  const rivalC = await save(db, receipt(db, { amount: '345', lines: [{ invoice_id: c.invoice.id, amount: '345' }] }));
  let v = await post(db, await save(db, receipt(db)));                                                           // 1000 on account
  assert.deepEqual([money(v.allocated), money(v.unallocated)], ['0.00', '1000.00']);
  const entries = await entryCount(db);
  const led = await ledger(db);
  assert.equal(led.receivables, '-310.00');                                                                      // 690 invoiced - 1000 received

  v = await allocate(db, v, [{ invoice_id: a.invoice.id, amount: '345' }], 'alloc-1');
  assert.deepEqual([money(v.allocated), money(v.unallocated), v.voucher.status], ['345.00', '655.00', 'Posted']);
  assert.deepEqual([(await row(db, 'acc_invoices', a.invoice.id)).status, money((await row(db, 'acc_invoices', a.invoice.id)).paid_amount)], ['Paid', '345.00']);
  assert.equal(await entryCount(db), entries, 'an allocation posts no journal entry');
  assert.deepEqual(await ledger(db), led, 'and moves no account');
  /* The same request again: the voucher as it is, nothing added. The same key on another voucher is refused. */
  const stale = { voucher: { ...v.voucher, version: v.voucher.version - 1 } };
  const replay = await allocate(db, stale, [{ invoice_id: a.invoice.id, amount: '345' }], 'alloc-1');
  assert.equal(replay.replayed, true);
  assert.equal(await n(db, 'select count(*) n from acc_payment_allocations'), 1);
  await refuses(db, () => allocate(db, stale, [{ invoice_id: c.invoice.id, amount: '10' }]), 'STALE_VERSION');
  const second = await post(db, await save(db, receipt(db, { amount: '20' })));
  await refuses(db, () => allocate(db, second, [{ invoice_id: c.invoice.id, amount: '10' }], 'alloc-1'), 'IDEMPOTENCY_KEY_REUSED');
  await refuses(db, () => allocate(db, second, [{ invoice_id: c.invoice.id, amount: '10' }], ' '), 'IDEMPOTENCY_KEY_REQUIRED');
  await reverse(db, second, 'not received');
  const afterSecond = await entryCount(db);

  /* The receipt drafted for invoice A cannot post any more: A is paid. More of A from the advance is refused as well. */
  await refuses(db, () => post(db, rivalA), 'NOT_PAYABLE');
  await refuses(db, () => allocate(db, v, [{ invoice_id: a.invoice.id, amount: '1' }]), 'NOT_PAYABLE');
  /* More than the advance, a document twice in one request, the wrong side, a third decimal. */
  await refuses(db, () => allocate(db, v, [{ invoice_id: c.invoice.id, amount: '345' }, { source_record_type: 'sales_invoice', source_external_id: '9001', amount: '310.01' }]), 'ALLOCATION_EXCEEDS_VOUCHER');
  await refuses(db, () => allocate(db, v, [{ invoice_id: c.invoice.id, amount: '10' }, { invoice_id: c.invoice.id, amount: '10' }]), 'DUPLICATE_LINE');
  await refuses(db, () => allocate(db, v, [{ invoice_id: c.invoice.id, amount: '345.01' }]), 'OVERPAYMENT');
  await refuses(db, () => allocate(db, v, [{ invoice_id: c.invoice.id, amount: '1.001' }]), 'INVALID_AMOUNT');
  await refuses(db, () => allocate(db, v, []), 'NO_LINES');

  /* Two partial allocations to the same invoice: two allocation rows, one voucher line carrying their sum. */
  v = await allocate(db, v, [{ invoice_id: c.invoice.id, amount: '100' }]);
  v = await allocate(db, v, [{ invoice_id: c.invoice.id, amount: '50' }, { source_record_type: 'sales_invoice', source_external_id: '9001', amount: '400' }]);
  assert.deepEqual([money(v.allocated), money(v.unallocated)], ['895.00', '105.00']);
  assert.deepEqual(v.lines.map(l => money(l.amount)).sort(), ['150.00', '345.00', '400.00']);
  assert.deepEqual(await allocationsOf(db, v.voucher.payment_id),
    [`${a.invoice.id}=345.00`, `${c.invoice.id}=100.00`, `${c.invoice.id}=50.00`, 'sales_invoice:9001=400.00']);
  const cNow = await row(db, 'acc_invoices', c.invoice.id);
  assert.deepEqual([cNow.status, money(cNow.paid_amount)], ['Partially Paid', '150.00']);
  assert.deepEqual(await registerRow(db, '9001'), ['400.00', '0.00', 'Paid', 'settled', '400.00']);
  assert.equal(await entryCount(db), afterSecond, 'four allocations later, not one more journal entry');
  assert.deepEqual(await ledger(db), led);
  assert.equal(money((await call(db, 'acc_party_advances', 'customer', 'Acme Trading')).total), '105.00');
  /* The receipt drafted for the whole of invoice C would now overpay it by 150. */
  await refuses(db, () => post(db, rivalC), 'OVERPAYMENT');
  /* Reversing the voucher takes every allocation away again, the later ones included. */
  await reverse(db, v);
  assert.deepEqual([(await row(db, 'acc_invoices', a.invoice.id)).status, (await row(db, 'acc_invoices', c.invoice.id)).status], ['Posted', 'Posted']);
  assert.deepEqual(await registerRow(db, '9001'), ['0.00', '400.00', 'Unpaid', 'none', '0.00']);
  assert.equal((await ledger(db)).receivables, '690.00');
  await assertBooksBalance(db, 'later allocation');
});

/* ---------------------------------------------------------------------------------------------------- 7 */
test('7. reversal puts every account, document and imported balance back; refused while a credit resting on it was refunded', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  const before = await ledger(db);
  const p = await post(db, await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '300' },
    { source_record_type: 'sales_invoice', source_external_id: '9001', amount: '400' }] })));
  assert.notDeepEqual(await ledger(db), before);

  await refuses(db, () => reverse(db, p, ' '), 'REASON_REQUIRED');
  await refuses(db, () => reverse(db, p, 'wrong date', '2026-12-04'), 'REVERSAL_DATE_INVALID');             // before the voucher date
  await refuses(db, () => reverse(db, { voucher: { ...p.voucher, version: 1 } }, 'stale'), 'STALE_VERSION');
  const entries = await entryCount(db);
  const r = await reverse(db, p, 'received twice', '2026-12-10');
  assert.deepEqual([r.voucher.status, r.voucher.voucher_number, r.voucher.reversal_reason, money(r.allocated), money(r.unallocated)],
    ['Reversed', 'RCPT-2026-00001', 'received twice', '0.00', '0.00']);
  assert.deepEqual(await ledger(db), before, 'every account balance is back to its value before the posting');
  /* The reversal entry is the posted entry with the sides swapped, linked to it. */
  assert.deepEqual(await journalOf(db, r.voucher.reversal_entry_id), ['bank:0.00/1000.00', 'receivables:1000.00/0.00']);
  const rev = await one(db, 'select source_type, source_id, reverses_entry_id, entry_date::text d, reference from acc_journal_entries where id = $1', [r.voucher.reversal_entry_id]);
  assert.deepEqual([rev.source_type, rev.source_id, rev.reverses_entry_id, rev.d, rev.reference],
    ['payment_reversal', p.voucher.payment_id, p.voucher.journal_entry_id, '2026-12-10', 'RCPT-2026-00001']);
  const pay = await row(db, 'acc_payments', p.voucher.payment_id);
  assert.ok(pay.reversed_at, 'the payment row is marked reversed');
  assert.deepEqual([pay.reversal_entry_id, pay.reversal_reason], [r.voucher.reversal_entry_id, 'received twice']);
  /* Documents back to unpaid; the imported invoice is open again in the register. */
  const invNow = await row(db, 'acc_invoices', inv.invoice.id);
  assert.deepEqual([invNow.status, money(invNow.paid_amount)], ['Posted', '0.00']);
  assert.deepEqual(await registerRow(db, '9001'), ['0.00', '400.00', 'Unpaid', 'none', '0.00']);
  assert.equal(money((await call(db, 'acc_party_advances', 'customer', 'Acme Trading')).total), '0.00');
  /* A second reversal returns the same voucher and posts nothing. */
  const again = await reverse(db, p, 'received twice', '2026-12-10');
  assert.equal(again.replayed, true);
  assert.equal(again.voucher.reversal_entry_id, r.voucher.reversal_entry_id);
  assert.equal(await entryCount(db), entries + 1);
  await refuses(db, () => post(db, r), 'NOT_DRAFT');
  await refuses(db, () => allocate(db, r, [{ invoice_id: inv.invoice.id, amount: '10' }]), 'NOT_POSTED');

  /* A credit note on a fully received invoice leaves the customer in credit; once that credit is refunded, the receipt
     it rests on cannot be reversed. */
  const sale = await postedInvoice(db, 'Beta Stores', LINE345);
  const rc = await post(db, await save(db, receipt(db, { party_name: 'Beta Stores', amount: '345', lines: [{ invoice_id: sale.invoice.id, amount: '345' }] })));
  assert.equal((await row(db, 'acc_invoices', sale.invoice.id)).status, 'Paid');
  await call(db, 'acc_issue_adjustment_note', { doc_type: 'invoice', doc_id: sale.invoice.id, note_type: 'credit', reason: 'one panel returned', note_date: '2026-12-06',
    expected_version: (await row(db, 'acc_invoices', sale.invoice.id)).version, idempotency_key: key(), lines: [{ source_line_id: sale.lines[0].id, qty: 1 }] }, ACTOR);  // 115.00
  const refund = await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: sale.invoice.id, amount: '115', refund_date: '2026-12-07', account_key: 'bank',
    reason: 'returned goods', idempotency_key: key() }, ACTOR);
  await refuses(db, () => reverse(db, rc, 'bounced'), 'CREDIT_ALREADY_USED');
  assert.equal((await doc(db, rc.voucher.id)).voucher.status, 'Posted');
  /* The refund is not a voucher payment: the older path still reverses it. Then the receipt can go. */
  await call(db, 'acc_reverse_payment', refund.payment.id, 'refund cancelled', ACTOR);
  const gone = await reverse(db, rc, 'bounced', '2026-12-10');
  assert.equal(gone.voucher.status, 'Reversed');
  const saleNow = await row(db, 'acc_invoices', sale.invoice.id);
  assert.deepEqual([saleNow.status, money(saleNow.paid_amount)], ['Posted', '0.00']);
  await assertBooksBalance(db, 'reversal');
});

/* ---------------------------------------------------------------------------------------------------- 8 */
test('8. acc_reverse_payment on a voucher payment is refused (USE_VOUCHER_REVERSAL), and no entry is left behind', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  const bill = await postedBill(db, 'Wood Supplier');
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  const rent = await account(db, 'rent'); const fuel = await account(db, 'fuel');
  const party = await post(db, await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '300' }] })));
  const vouchers = [
    await post(db, await save(db, receipt(db, { amount: '50' }))),                                                // on account
    await post(db, await save(db, receipt(db, { amount: '90', lines: [{ source_record_type: 'sales_invoice', source_external_id: '9001', amount: '90' }] }))),
    await post(db, await save(db, { kind: 'payment', party_name: 'Wood Supplier', amount: '100', money_account_id: db.money.cash, lines: [{ bill_id: bill.bill.id, amount: '100' }] })),
    await post(db, await save(db, { kind: 'payment', counterpart: 'account', money_account_id: db.money.cash, lines: [{ account_id: rent, debit: '80' }] })),
    await post(db, await save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [{ account_id: fuel, debit: '20' }] })),
  ];
  const expense = vouchers[4];
  for (const v of [...vouchers, party]) {
    if (v !== party) await refuses(db, () => call(db, 'acc_reverse_payment', v.voucher.payment_id, 'old reverse button', ACTOR), 'USE_VOUCHER_REVERSAL');
    /* The trigger itself: the row cannot be marked reversed by anything but acc_reverse_voucher. */
    await refuses(db, () => db.query('update acc_payments set reversed_at = now() where id = $1', [v.voucher.payment_id]), 'USE_VOUCHER_REVERSAL');
    assert.equal((await row(db, 'acc_payments', v.voucher.payment_id)).reversed_at, null);
  }
  /* A receipt allocated to a NATIVE invoice never reaches the trigger: acc_reverse_payment (v19) takes the side of a
     payment that has no invoice_id / bill_id from an imported allocation only, reads this one as a supplier payment and
     stops at its own guard, with that guard's code. It is refused all the same and writes nothing. The application
     must send a voucher's payment to the voucher's own reversal (it knows acc_payments.voucher_id). */
  const snap = await snapshot(db);
  await assert.rejects(call(db, 'acc_reverse_payment', party.voucher.payment_id, 'old reverse button', ACTOR), /ACC:CREDIT_ALREADY_USED/);
  assert.deepEqual(await snapshot(db), snap);
  assert.equal(await n(db, "select count(*) n from acc_journal_entries where source_type = 'payment_reversal'"), 0);
  assert.equal((await row(db, 'acc_invoices', inv.invoice.id)).status, 'Partially Paid');
  /* The transaction-local permission does not outlive the reversal that set it. */
  await reverse(db, expense);
  await rejects(db.query('update acc_payments set reversed_at = null where id = $1', [expense.voucher.payment_id]), 'USE_VOUCHER_REVERSAL');
  /* A payment recorded on a document the older way is not a voucher payment and reverses as before. */
  const old = await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.invoice.id, amount: '45', payment_date: '2026-12-06', account_key: 'bank', idempotency_key: key() }, ACTOR);
  assert.equal((await row(db, 'acc_invoices', inv.invoice.id)).status, 'Paid');
  const undone = await call(db, 'acc_reverse_payment', old.payment.id, 'typed twice', ACTOR);
  assert.ok(undone.payment.reversed_at);
  assert.deepEqual([(await row(db, 'acc_invoices', inv.invoice.id)).status, money((await row(db, 'acc_invoices', inv.invoice.id)).paid_amount)], ['Partially Paid', '300.00']);
  await assertBooksBalance(db, 'guard');
});

/* ---------------------------------------------------------------------------------------------------- 9 */
test('9. expense: net and VAT entry, VAT needs the supplier details, the VAT report equals the ledger; account receipts and payments', { skip }, async () => {
  const db = await vouchersDb();
  const [rent, fuel, income, sales, bank, receivables] = await Promise.all(['rent', 'fuel', 'other_income', 'sales', 'bank', 'receivables'].map(k => account(db, k)));
  const lines = [{ account_id: rent, description: 'Office rent', debit: '200', tax_code_id: TAX_15 }, { account_id: fuel, description: 'Diesel', debit: '100' }];
  const supplier = { party_name: 'Fuel Co', party_vat_number: '300000000000003', supplier_invoice_number: 'F-77' };

  /* VAT without the supplier's name, VAT number and invoice number is refused. */
  for (const missing of ['party_name', 'party_vat_number', 'supplier_invoice_number']) {
    const d = await save(db, { kind: 'expense', money_account_id: db.money.cash, ...supplier, [missing]: '', lines });
    assert.deepEqual(await blockers(db, d.voucher.id), ['EXPENSE_VAT_NEEDS_SUPPLIER']);
    await refuses(db, () => post(db, d), 'EXPENSE_VAT_NEEDS_SUPPLIER');
  }
  const draft = await save(db, { kind: 'expense', money_account_id: db.money.cash, ...supplier, lines });
  assert.deepEqual([money(draft.voucher.amount), money(draft.tax_amount), draft.voucher.party_type, draft.lines.map(l => `${money(l.debit)}+${money(l.tax_amount)}`).join(' ')],
    ['330.00', '30.00', 'supplier', '200.00+30.00 100.00+0.00']);                                              // 200 + 15% + 100
  const p = await post(db, draft);
  assert.equal(p.voucher.voucher_number, 'EXP-2026-00001');
  assert.deepEqual(await journalOf(db, p.voucher.journal_entry_id), ['cash:0.00/330.00', 'fuel:100.00/0.00', 'input_vat:30.00/0.00', 'rent:200.00/0.00']);
  const entry = await row(db, 'acc_journal_entries', p.voucher.journal_entry_id);
  assert.deepEqual([entry.source_type, entry.source_id], ['expense', p.voucher.id]);
  const pay = await row(db, 'acc_payments', p.voucher.payment_id);
  assert.deepEqual([pay.payment_number, pay.payment_type, money(pay.amount), pay.party_name, pay.voucher_id], ['EXP-2026-00001', 'payment', '330.00', 'Fuel Co', p.voucher.id]);
  assert.equal(await n(db, 'select count(*) n from acc_payment_allocations'), 0, 'an expense allocates to no document');

  /* The VAT of expenses equals the movement they made on the input VAT account, and closes the gap of the v23 check. */
  const vat = async (from, to) => (await one(db, 'select acc_report_voucher_vat($1::date, $2::date) r', [from, to])).r;
  let v = await vat('2026-12-01', '2026-12-31');
  assert.deepEqual([money(v.documents.input_vat), money(v.documents.input_net), v.documents.input_rows, money(v.ledger.input_account_movement)], ['30.00', '300.00', 1, '30.00']);
  const check = (await one(db, "select acc_report_vat_check('2026-12-01'::date, '2026-12-31'::date) r")).r;
  assert.equal(money(check.ledger.input_account_movement), money(Number(check.documents.input_vat) + Number(v.documents.input_vat)));

  /* Other refusals of an expense. */
  const bad = async (payload, code) => { const d = await save(db, { kind: 'expense', money_account_id: db.money.cash, ...payload }); await refuses(db, () => post(db, d), code); };
  await bad({ amount: '999', lines: [{ account_id: fuel, debit: '100' }] }, 'VOUCHER_TOTAL_MISMATCH');
  await bad({ lines: [{ account_id: income, debit: '100' }] }, 'EXPENSE_ACCOUNT_REQUIRED');                    // a revenue account
  await bad({ lines: [{ account_id: bank, debit: '100' }] }, 'MONEY_ACCOUNT_AS_LINE');                         // that is a transfer
  await bad({ lines: [{ account_id: receivables, debit: '100' }] }, 'CONTROL_ACCOUNT_BLOCKED:receivables');
  await bad({ money_account_id: null, lines: [{ account_id: fuel, debit: '100' }] }, 'MONEY_ACCOUNT_REQUIRED');
  await refuses(db, () => save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [{ account_id: fuel, credit: '100' }] }), 'INVALID_VOUCHER_LINE');
  await refuses(db, () => save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [] }), 'NO_LINES');
  await refuses(db, () => save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [{ account_id: fuel, debit: '10', tax_code_id: '00000000-0000-4000-8000-00000000dead' }] }), 'UNKNOWN_TAX_CODE');
  await refuses(db, () => save(db, { kind: 'payment', counterpart: 'account', money_account_id: db.money.cash, lines: [{ account_id: fuel, debit: '10', tax_code_id: TAX_15 }] }), 'TAX_NOT_ALLOWED');

  /* A receipt and a payment against accounts: the cash/bank account takes the sum, each line its own amount. */
  const rc = await post(db, await save(db, { kind: 'receipt', counterpart: 'account', money_account_id: db.money.bank, reference: 'Scrap sold', party_name: 'Scrap dealer',
    lines: [{ account_id: income, credit: '120.50' }, { account_id: sales, credit: '79.50' }] }));
  assert.deepEqual([rc.voucher.voucher_number, money(rc.voucher.amount), rc.unallocated, rc.voucher.party_type], ['RCPT-2026-00001', '200.00', null, null]);
  assert.deepEqual(await journalOf(db, rc.voucher.journal_entry_id), ['bank:200.00/0.00', 'other_income:0.00/120.50', 'sales:0.00/79.50']);
  assert.equal((await row(db, 'acc_payments', rc.voucher.payment_id)).party_name, 'Scrap dealer', 'who paid is kept on the payment row; it is not a customer account');
  assert.equal(money((await call(db, 'acc_party_advances', 'customer', null)).total), '0.00');
  const pm = await post(db, await save(db, { kind: 'payment', counterpart: 'account', money_account_id: db.money.petty, lines: [{ account_id: rent, debit: '60' }] }));
  assert.deepEqual(await journalOf(db, pm.voucher.journal_entry_id), ['petty:0.00/60.00', 'rent:60.00/0.00']);
  assert.equal(pm.voucher.voucher_number, 'PAY-2026-00001');
  assert.equal(await n(db, 'select count(*) n from acc_payments where voucher_id is not null'), 3, 'each cash voucher has one payment row');
  const out = (await one(db, "select acc_report_payments('2026-12-01'::date, '2026-12-31'::date, 'out') r")).r;
  assert.deepEqual(out.payments.map(x => x.payment_number).sort(), ['EXP-2026-00001', 'PAY-2026-00001']);

  /* Reversing the expense takes its VAT out on the day of the reversal. */
  await reverse(db, p, 'wrong supplier', '2026-12-10');
  v = await vat('2026-12-01', '2026-12-31');
  assert.deepEqual([money(v.documents.input_vat), money(v.ledger.input_account_movement), v.documents.input_rows], ['0.00', '0.00', 2]);
  v = await vat('2026-12-01', '2026-12-09');
  assert.deepEqual([money(v.documents.input_vat), money(v.ledger.input_account_movement)], ['30.00', '30.00']);
  assert.deepEqual(await ledger(db), { bank: '200.00', other_income: '-120.50', petty: '-60.00', rent: '60.00', sales: '-79.50' });
  await assertBooksBalance(db, 'expense');
});

/* ---------------------------------------------------------------------------------------------------- 10 */
test('10. transfer: two lines, the same or an inactive account is refused, it shows in the cash flow as cash only', { skip }, async () => {
  const db = await vouchersDb();
  const rent = await account(db, 'rent');
  await refuses(db, () => save(db, { kind: 'transfer', amount: '250', money_account_id: db.money.bank, to_money_account_id: db.money.bank }), 'TRANSFER_ACCOUNTS_INVALID');
  await refuses(db, () => save(db, { kind: 'transfer', amount: '250', money_account_id: db.money.bank, to_money_account_id: db.money.cash,
    lines: [{ account_id: rent, debit: '250' }] }), 'INVALID_VOUCHER_LINE');
  await refuses(db, () => save(db, { kind: 'transfer', money_account_id: db.money.bank, to_money_account_id: db.money.cash }), 'INVALID_AMOUNT');
  const noDest = await save(db, { kind: 'transfer', amount: '250', money_account_id: db.money.bank });
  await refuses(db, () => post(db, noDest), 'TRANSFER_ACCOUNTS_INVALID');
  const toPetty = await save(db, { kind: 'transfer', amount: '40', money_account_id: db.money.bank, to_money_account_id: db.money.petty });
  await call(db, 'acc_save_money_account', { id: db.money.petty, is_active: false }, ACTOR);
  await refuses(db, () => post(db, toPetty), 'TRANSFER_ACCOUNTS_INVALID');
  const fromPetty = await save(db, { kind: 'transfer', amount: '40', money_account_id: db.money.petty, to_money_account_id: db.money.bank });
  await refuses(db, () => post(db, fromPetty), 'MONEY_ACCOUNT_INACTIVE');

  const t = await post(db, await save(db, { kind: 'transfer', amount: '250', money_account_id: db.money.bank, to_money_account_id: db.money.cash, reference: 'Cash for the week' }));
  assert.deepEqual([t.voucher.voucher_number, t.voucher.status, t.voucher.payment_id, t.unallocated], ['TRF-2026-00001', 'Posted', null, null]);
  assert.deepEqual(await journalOf(db, t.voucher.journal_entry_id), ['bank:0.00/250.00', 'cash:250.00/0.00']);
  assert.equal(await n(db, 'select count(*) n from acc_journal_lines where entry_id = $1', [t.voucher.journal_entry_id]), 2);
  const entry = await row(db, 'acc_journal_entries', t.voucher.journal_entry_id);
  assert.deepEqual([entry.source_type, entry.source_id], ['transfer', t.voucher.id]);
  assert.equal(await n(db, 'select count(*) n from acc_payments'), 0, 'a transfer is not a payment');
  /* Cash flow of v23: an entry between two cash accounts has no counterpart flow; it is listed as cash only. */
  const flow = (await one(db, "select acc_report_cash_flow('2026-12-01'::date, '2026-12-31'::date, 'native', null) r")).r;
  assert.deepEqual([flow.cash_only_entries.entries, money(flow.cash_only_entries.turnover), money(flow.cash_only_entries.net), flow.flows.length], [1, '250.00', '0.00', 0]);
  const balances = await call(db, 'acc_money_account_balances', '2026-12-31');
  assert.deepEqual(balances.accounts.map(a => [a.name, money(a.balance), a.in_cash_flow, a.is_active]),
    [['Main bank', '-250.00', true, true], ['Cash box', '250.00', true, true], ['Petty cash', '0.00', false, false]]);
  assert.equal(money(balances.total), '0.00');
  assert.equal(money((await call(db, 'acc_money_account_balances', '2026-12-04')).accounts[0].balance), '0.00', 'as of the day before the transfer');
  const r = await reverse(db, t, 'not withdrawn');
  assert.deepEqual(await journalOf(db, r.voucher.reversal_entry_id), ['bank:250.00/0.00', 'cash:0.00/250.00']);
  assert.equal((await row(db, 'acc_journal_entries', r.voucher.reversal_entry_id)).source_type, 'transfer_reversal');
  assert.deepEqual(await ledger(db), {});
  await assertBooksBalance(db, 'transfer');
});

/* ---------------------------------------------------------------------------------------------------- 11 */
test('11. manual journal: unbalanced, one line, a third decimal, control accounts, untyped accounts are refused; a balanced one posts and reverses', { skip }, async () => {
  const db = await vouchersDb();
  const id = {};
  for (const k of ['rent', 'fuel', 'capital', 'accrued', 'receivables', 'payables', 'output_vat', 'input_vat', 'inventory', 'untyped', 'heading', 'inactive', 'bank']) id[k] = await account(db, k);
  const journal = (lines, over = {}) => save(db, { kind: 'journal', reference: 'Month end', lines, ...over });
  const refusedAtPost = async (lines, code, allow = false, over = {}) => {
    const d = await journal(lines, over);
    assert.ok((await blockers(db, d.voucher.id, allow)).includes(code), `the blockers list names ${code}`);
    await refuses(db, () => post(db, d, allow), code);
  };
  await refusedAtPost([{ account_id: id.rent, debit: '100' }, { account_id: id.capital, credit: '90' }], 'UNBALANCED_JOURNAL');
  await refusedAtPost([{ account_id: id.rent, debit: '100' }], 'UNBALANCED_JOURNAL');                           // a single line
  await refusedAtPost([{ account_id: id.rent, debit: '100' }, { account_id: id.capital, credit: '100' }], 'UNBALANCED_JOURNAL', false, { amount: '90' });
  await refuses(db, () => journal([{ account_id: id.rent, debit: '100.005' }, { account_id: id.capital, credit: '100.005' }]), 'INVALID_AMOUNT');
  await refuses(db, () => journal([{ account_id: id.rent, debit: '100', credit: '100' }, { account_id: id.capital, credit: '100' }]), 'INVALID_VOUCHER_LINE');
  await refuses(db, () => journal([{ account_id: id.rent, debit: '-5' }, { account_id: id.capital, credit: '-5' }]), 'INVALID_AMOUNT');
  await refuses(db, () => journal([{ account_id: id.rent, debit: '5', tax_code_id: TAX_15 }, { account_id: id.capital, credit: '5' }]), 'TAX_NOT_ALLOWED');
  /* Receivables and payables are never hand-posted, with or without the override. */
  for (const allow of [false, true]) {
    await refusedAtPost([{ account_id: id.receivables, debit: '50' }, { account_id: id.capital, credit: '50' }], 'CONTROL_ACCOUNT_BLOCKED:receivables', allow);
    await refusedAtPost([{ account_id: id.rent, debit: '50' }, { account_id: id.payables, credit: '50' }], 'CONTROL_ACCOUNT_BLOCKED:payables', allow);
  }
  await refusedAtPost([{ account_id: id.rent, debit: '50' }, { account_id: id.output_vat, credit: '50' }], 'CONTROL_ACCOUNT_BLOCKED:output_vat');
  await refusedAtPost([{ account_id: id.input_vat, debit: '50' }, { account_id: id.capital, credit: '50' }], 'CONTROL_ACCOUNT_BLOCKED:input_vat');
  await refusedAtPost([{ account_id: id.inventory, debit: '50' }, { account_id: id.capital, credit: '50' }], 'CONTROL_ACCOUNT_BLOCKED:inventory');
  await refusedAtPost([{ account_id: id.untyped, debit: '50' }, { account_id: id.capital, credit: '50' }], 'ACCOUNT_TYPE_MISSING');
  await refusedAtPost([{ account_id: id.heading, debit: '50' }, { account_id: id.capital, credit: '50' }], 'ACCOUNT_NOT_POSTABLE');
  await refusedAtPost([{ account_id: id.inactive, debit: '50' }, { account_id: id.capital, credit: '50' }], 'ACCOUNT_INACTIVE');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), 0);
  assert.equal(await n(db, 'select count(*) n from acc_document_sequences'), 0);

  /* A balanced journal posts exactly its lines. */
  const j = await post(db, await journal([{ account_id: id.rent, debit: '500', description: 'Rent accrued' },
    { account_id: id.accrued, credit: '300' }, { account_id: id.capital, credit: '200' }]));
  assert.deepEqual([j.voucher.voucher_number, money(j.voucher.amount), j.voucher.payment_id, j.voucher.money_account_id], ['JV-2026-00001', '500.00', null, null]);
  assert.deepEqual(await journalOf(db, j.voucher.journal_entry_id), ['accrued:0.00/300.00', 'capital:0.00/200.00', 'rent:500.00/0.00']);
  const entry = await row(db, 'acc_journal_entries', j.voucher.journal_entry_id);
  assert.deepEqual([entry.source_type, entry.source_id, entry.journal_number], ['manual_journal', j.voucher.id, 'JE-2026-00001']);
  assert.equal(await n(db, 'select count(*) n from acc_payments'), 0);
  /* With the override a VAT account and the stock account can be posted; it is recorded in the audit. A journal may
     also post to a cash/bank account. */
  const vat = await post(db, await journal([{ account_id: id.output_vat, debit: '15' }, { account_id: id.inventory, debit: '85' }, { account_id: id.bank, credit: '100' }]), true);
  assert.deepEqual(await journalOf(db, vat.voucher.journal_entry_id), ['bank:0.00/100.00', 'inventory:85.00/0.00', 'output_vat:15.00/0.00']);
  assert.equal((await one(db, "select detail->>'allow_control' a from acc_voucher_audit where voucher_id = $1 and action = 'post'", [vat.voucher.id])).a, 'true');
  /* The reversal swaps every line. */
  const r = await reverse(db, j, 'accrued twice');
  assert.deepEqual(await journalOf(db, r.voucher.reversal_entry_id), ['accrued:300.00/0.00', 'capital:200.00/0.00', 'rent:0.00/500.00']);
  const rev = await row(db, 'acc_journal_entries', r.voucher.reversal_entry_id);
  assert.deepEqual([rev.source_type, rev.reverses_entry_id], ['manual_journal_reversal', j.voucher.journal_entry_id]);
  assert.deepEqual(await ledger(db), { bank: '-100.00', inventory: '85.00', output_vat: '15.00' });
  await assertBooksBalance(db, 'journal');
});

/* ---------------------------------------------------------------------------------------------------- 12 */
test('12. a stale version is refused; another kind answers NOT_FOUND on every call; a draft is deleted, a posted voucher is not', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  let d = await save(db, receipt(db, { amount: '100' }));
  const id = d.voucher.id;
  /* Two users: the second save carries the first one's version. */
  const edited = await save(db, receipt(db, { id, expected_version: 1, amount: '120' }));
  assert.deepEqual([edited.voucher.version, money(edited.voucher.amount)], [2, '120.00']);
  await refuses(db, () => save(db, receipt(db, { id, expected_version: 1, amount: '130' })), 'STALE_VERSION');
  await refuses(db, () => save(db, receipt(db, { id, amount: '130' })), 'STALE_VERSION');
  await refuses(db, () => post(db, d), 'STALE_VERSION');                                                       // d still has version 1
  await refuses(db, () => call(db, 'acc_post_voucher', id, 'receipt', null, ACTOR, false), 'STALE_VERSION');
  d = edited;

  /* The permission of one module never reaches another module's document. */
  const rent = await account(db, 'rent'); const capital = await account(db, 'capital');
  const asKind = {
    payment: { party_name: 'Wood Supplier', amount: '5', money_account_id: db.money.cash },
    expense: { money_account_id: db.money.cash, lines: [{ account_id: rent, debit: '5' }] },
    transfer: { amount: '5', money_account_id: db.money.bank, to_money_account_id: db.money.cash },
    journal: { lines: [{ account_id: rent, debit: '5' }, { account_id: capital, credit: '5' }] },
  };
  for (const kind of ['payment', 'expense', 'transfer', 'journal', null]) {
    await refuses(db, () => call(db, 'acc_post_voucher', id, kind, d.voucher.version, ACTOR, false), 'NOT_FOUND');
    await refuses(db, () => call(db, 'acc_delete_draft_voucher', id, kind, ACTOR), 'NOT_FOUND');
    await refuses(db, () => call(db, 'acc_reverse_voucher', id, kind, 'x', d.voucher.version, ACTOR, '2026-12-10'), 'NOT_FOUND');
    if (kind) await refuses(db, () => save(db, { kind, id, expected_version: d.voucher.version, ...asKind[kind] }), 'NOT_FOUND');
    await refuses(db, () => call(db, 'acc_voucher_attachment_add', id, kind, 'a.txt', 'text/plain', Buffer.from('a').toString('base64'), null, ACTOR), 'NOT_FOUND');
  }
  await refuses(db, () => save(db, { kind: 'cheque', amount: '5' }), 'INVALID_VOUCHER_KIND');
  const missing = '00000000-0000-4000-8000-0000000000ff';
  await refuses(db, () => call(db, 'acc_post_voucher', missing, 'receipt', 1, ACTOR, false), 'NOT_FOUND');
  await refuses(db, () => call(db, 'acc_voucher_blockers', missing, false), 'NOT_FOUND');
  assert.equal(await call(db, 'acc_voucher_doc', missing), null);

  /* A draft can be deleted (its lines go with it, the audit row stays); a posted or reversed voucher cannot be deleted or edited. */
  let gone = await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '10' }] }));
  /* Saving a draft again replaces its lines and raises its version. */
  gone = await save(db, receipt(db, { id: gone.voucher.id, expected_version: 1, amount: '40', lines: [{ invoice_id: inv.invoice.id, amount: '25' }] }));
  assert.deepEqual([gone.voucher.version, gone.lines.length, money(gone.lines[0].amount), money(gone.unallocated)], [2, 1, '25.00', '15.00']);
  assert.deepEqual(await call(db, 'acc_delete_draft_voucher', gone.voucher.id, 'receipt', ACTOR), { deleted: true, id: gone.voucher.id });
  assert.equal(await n(db, 'select count(*) n from acc_voucher_lines where voucher_id = $1', [gone.voucher.id]), 0);
  assert.equal(await n(db, "select count(*) n from acc_voucher_audit where voucher_id = $1 and action = 'delete_draft'", [gone.voucher.id]), 1);
  const p = await post(db, d);
  await refuses(db, () => call(db, 'acc_delete_draft_voucher', id, 'receipt', ACTOR), 'NOT_DRAFT');
  await refuses(db, () => save(db, receipt(db, { id, expected_version: p.voucher.version, amount: '1' })), 'NOT_DRAFT');
  await refuses(db, () => call(db, 'acc_reverse_voucher', id, 'payment', 'x', p.voucher.version, ACTOR, '2026-12-10'), 'NOT_FOUND');
  await refuses(db, () => allocate(db, { voucher: { ...p.voucher, kind: 'payment' } }, [{ invoice_id: inv.invoice.id, amount: '10' }]), 'NOT_FOUND');
  await assert.rejects(db.query('delete from acc_vouchers where id = $1', [id]), /acc_payments_voucher_fk/, 'even a direct delete of a posted cash voucher is stopped');
  assert.deepEqual(await blockers(db, id), ['NOT_DRAFT']);
  const r = await reverse(db, p);
  await refuses(db, () => call(db, 'acc_delete_draft_voucher', id, 'receipt', ACTOR), 'NOT_DRAFT');
  assert.equal(r.voucher.version, p.voucher.version + 1);
  await assertBooksBalance(db, 'versions and kinds');
});

/* ---------------------------------------------------------------------------------------------------- 13 */
test('13. every kind together: the trial balance of v18 and of v23 stays balanced after each step and ends on the hand-worked figures', { skip }, async () => {
  const db = await vouchersDb();
  const [rent, fuel, income, capital, accrued] = await Promise.all(['rent', 'fuel', 'other_income', 'capital', 'accrued'].map(k => account(db, k)));
  const step = async (label, fn) => { const out = await fn(); await assertBooksBalance(db, label); return out; };
  const inv = await step('invoice', () => postedInvoice(db, 'Acme Trading', LINE345));                           // Dr receivables 345 / Cr sales 300, output_vat 45
  const bill = await step('bill', () => postedBill(db, 'Wood Supplier'));                                        // Dr purchases 125, input_vat 18.75 / Cr payables 143.75
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  const capitalIn = await step('journal', async () => post(db, await save(db, { kind: 'journal', voucher_date: '2026-12-01',
    lines: [{ account_id: accrued, debit: '2000' }, { account_id: capital, credit: '2000' }] })));              // Dr accrued 2000 / Cr capital 2000
  const rc = await step('receipt', async () => post(db, await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '345' },
    { source_record_type: 'sales_invoice', source_external_id: '9001', amount: '400' }] }))));                  // Dr bank 1000 / Cr receivables 1000
  await step('transfer', async () => post(db, await save(db, { kind: 'transfer', amount: '300', money_account_id: db.money.bank, to_money_account_id: db.money.cash })));
  await step('payment', async () => post(db, await save(db, { kind: 'payment', party_name: 'Wood Supplier', amount: '143.75', money_account_id: db.money.bank,
    lines: [{ bill_id: bill.bill.id, amount: '143.75' }] })));                                                  // Dr payables 143.75 / Cr bank 143.75
  const exp = await step('expense', async () => post(db, await save(db, { kind: 'expense', money_account_id: db.money.cash, party_name: 'Fuel Co',
    party_vat_number: '300000000000003', supplier_invoice_number: 'F-1', lines: [{ account_id: fuel, debit: '80', tax_code_id: TAX_15 }, { account_id: rent, debit: '50' }] })));  // 80 + 12 + 50 = 142
  await step('account receipt', async () => post(db, await save(db, { kind: 'receipt', counterpart: 'account', money_account_id: db.money.cash, lines: [{ account_id: income, credit: '25.25' }] })));
  const wrong = await step('second expense', async () => post(db, await save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [{ account_id: rent, debit: '70' }] })));
  await step('expense reversed', () => reverse(db, wrong, 'paid twice', '2026-12-11'));
  await step('receipt allocated later: nothing to add', () => rejects(allocate(db, rc, [{ invoice_id: inv.invoice.id, amount: '1' }]), 'NOT_PAYABLE'));

  /* By hand:
       bank          +1000 - 300 - 143.75                    =  556.25
       cash          +300 - 142 + 25.25 (- 70 + 70)          =  183.25
       receivables   +345 - 1000                             = -655.00   (the imported invoice's 400 came in with the opening, which this made-up company has not posted)
       payables      -143.75 + 143.75                        =    0
       sales -300, output_vat -45, purchases 125, input_vat 18.75 + 12 = 30.75
       fuel 80, rent 50 (+70 - 70), other_income -25.25, accrued 2000, capital -2000 */
  const expected = { accrued: '2000.00', bank: '556.25', capital: '-2000.00', cash: '183.25', fuel: '80.00', input_vat: '30.75', other_income: '-25.25',
    output_vat: '-45.00', purchases: '125.00', receivables: '-655.00', rent: '50.00', sales: '-300.00' };
  assert.deepEqual(await ledger(db), expected);
  const tb = await assertBooksBalance(db, 'all kinds');
  assert.deepEqual(Object.fromEntries(tb.rows.filter(r => Number(r.own_closing) !== 0).map(r => [r.name, money(r.own_closing)])), expected);
  /* The entry kinds the reports will label, one number series each, and the document states. */
  const kinds = (await db.query('select source_type k, count(*) c from acc_journal_entries group by 1 order by 1')).rows.map(r => `${r.k}:${r.c}`);
  assert.deepEqual(kinds, ['bill:1', 'expense:2', 'expense_reversal:1', 'invoice:1', 'manual_journal:1', 'payment:3', 'transfer:1']);
  const series = (await db.query('select doc_type, last_no from acc_document_sequences order by 1')).rows.map(r => `${r.doc_type}:${r.last_no}`);
  assert.deepEqual(series, ['bill:1', 'expense:2', 'invoice:1', 'journal:10', 'manual_journal:1', 'payment:1', 'receipt:2', 'transfer:1']);
  assert.deepEqual([(await row(db, 'acc_invoices', inv.invoice.id)).status, (await row(db, 'acc_bills', bill.bill.id)).status], ['Paid', 'Paid']);
  const register = (await db.query('select kind, status, voucher_number, allocated, unallocated, journal_number from acc_voucher_register order by created_at')).rows;
  assert.deepEqual(register.map(r => [r.kind, r.status, r.voucher_number, r.unallocated === null ? null : money(r.unallocated)]), [
    ['journal', 'Posted', 'JV-2026-00001', null], ['receipt', 'Posted', 'RCPT-2026-00001', '255.00'], ['transfer', 'Posted', 'TRF-2026-00001', null],
    ['payment', 'Posted', 'PAY-2026-00001', '0.00'], ['expense', 'Posted', 'EXP-2026-00001', null], ['receipt', 'Posted', 'RCPT-2026-00002', null],
    ['expense', 'Reversed', 'EXP-2026-00002', null]]);
  assert.ok(register.every(r => r.journal_number), 'every posted voucher shows its journal number');
  assert.equal(capitalIn.journal_number, 'JE-2026-00003');
  assert.equal(exp.voucher.voucher_number, 'EXP-2026-00001');
  const balances = await call(db, 'acc_money_account_balances', '2026-12-31');
  assert.deepEqual(balances.accounts.map(a => [a.name, money(a.balance)]), [['Main bank', '556.25'], ['Cash box', '183.25'], ['Petty cash', '0.00']]);
});

/* ---------------------------------------------------------------------------------------------------- extras */
test('cash/bank accounts: only a typed, postable asset account that is no control account; attachments of a voucher stay with their voucher and kind', { skip }, async () => {
  const db = await vouchersDb({ moneyAccounts: false });
  const id = {};
  for (const k of ['bank', 'cash', 'petty', 'receivables', 'input_vat', 'rent', 'untyped', 'heading', 'inactive']) id[k] = await account(db, k);
  const add = payload => call(db, 'acc_save_money_account', payload, ACTOR);
  await rejects(add({ name: 'Debtors', kind: 'bank', account_id: id.receivables }), 'CONTROL_ACCOUNT_BLOCKED:receivables');
  await rejects(add({ name: 'VAT', kind: 'bank', account_id: id.input_vat }), 'CONTROL_ACCOUNT_BLOCKED:input_vat');
  await rejects(add({ name: 'Rent', kind: 'cash', account_id: id.rent }), 'ACCOUNT_TYPE_NOT_PLAUSIBLE:money');
  await rejects(add({ name: 'No type', kind: 'cash', account_id: id.untyped }), 'ACCOUNT_TYPE_MISSING');
  await rejects(add({ name: 'Heading', kind: 'cash', account_id: id.heading }), 'ACCOUNT_NOT_POSTABLE');
  await rejects(add({ name: 'Closed', kind: 'cash', account_id: id.inactive }), 'ACCOUNT_INACTIVE');
  await rejects(add({ name: ' ', kind: 'cash', account_id: id.cash }), 'MONEY_ACCOUNT_NAME_REQUIRED');
  await rejects(add({ name: 'Cheques', kind: 'cheque', account_id: id.cash }), 'INVALID_MONEY_ACCOUNT_KIND');
  assert.equal(await n(db, 'select count(*) n from acc_money_accounts'), 0);
  const bank = (await add({ name: 'Main bank', kind: 'bank', account_id: id.bank })).money_account;
  const cash = (await add({ name: 'Cash box', kind: 'cash', account_id: id.cash })).money_account;
  await rejects(add({ name: 'Second name', kind: 'bank', account_id: id.bank }), 'ACCOUNT_ALREADY_MAPPED:money_account');
  db.money = { bank: bank.id, cash: cash.id };
  const p = await post(db, await save(db, receipt(db, { amount: '10' })));
  /* Its chart account cannot change once a voucher was posted through it; its name can. */
  await rejects(add({ id: bank.id, account_id: id.petty }), 'MONEY_ACCOUNT_IN_USE');
  assert.equal((await add({ id: bank.id, name: 'Riyad Bank current' })).money_account.name, 'Riyad Bank current');
  assert.equal(await n(db, "select count(*) n from acc_voucher_audit where kind = 'money_account'"), 3);

  /* Attachments. */
  const b64 = Buffer.from('bank transfer advice').toString('base64');
  const up = await call(db, 'acc_voucher_attachment_add', p.voucher.id, 'receipt', 'advice.pdf', 'application/pdf', b64, 'from the bank', ACTOR);
  assert.deepEqual([up.duplicate, up.attachment.voucher_id, up.attachment.byte_size], [false, p.voucher.id, 20]);
  assert.equal((await call(db, 'acc_voucher_attachment_add', p.voucher.id, 'receipt', 'again.pdf', 'application/pdf', b64, null, ACTOR)).duplicate, true);
  await rejects(call(db, 'acc_voucher_attachment_add', p.voucher.id, 'receipt', 'x.exe', 'application/x-msdownload', b64, null, ACTOR), 'FILE_TYPE_NOT_ALLOWED');
  await rejects(call(db, 'acc_voucher_attachment_add', p.voucher.id, 'receipt', '../x.pdf', 'application/pdf', b64, null, ACTOR), 'INVALID_FILE_NAME');
  await rejects(call(db, 'acc_voucher_attachment_add', p.voucher.id, 'receipt', 'x.pdf', 'application/pdf', '', null, ACTOR), 'FILE_EMPTY');
  assert.equal(await n(db, 'select count(*) n from acc_attachments'), 1);
  const content = await call(db, 'acc_voucher_attachment_content', p.voucher.id, 'receipt', up.attachment.id);
  assert.equal(Buffer.from(content.content_base64, 'base64').toString(), 'bank transfer advice');
  assert.equal(await call(db, 'acc_voucher_attachment_content', p.voucher.id, 'payment', up.attachment.id), null, 'another kind reads nothing');
  /* The v16 functions do not reach a voucher's file. */
  assert.equal(await call(db, 'acc_attachment_content', { kind: 'invoice', id: p.voucher.id }, up.attachment.id), null);
  await rejects(call(db, 'acc_attachment_delete', { kind: 'invoice', id: p.voucher.id }, up.attachment.id, ACTOR), 'NOT_FOUND');
  await rejects(call(db, 'acc_voucher_attachment_delete', p.voucher.id, 'payment', up.attachment.id, ACTOR), 'NOT_FOUND');
  const del = await call(db, 'acc_voucher_attachment_delete', p.voucher.id, 'receipt', up.attachment.id, ACTOR);
  assert.ok(del.attachment.deleted_at);
  assert.equal((await call(db, 'acc_voucher_attachment_delete', p.voucher.id, 'receipt', up.attachment.id, ACTOR)).replayed, true);
  assert.equal(await call(db, 'acc_voucher_attachment_content', p.voucher.id, 'receipt', up.attachment.id), null);
  assert.equal(await n(db, "select count(*) n from acc_voucher_audit where action like 'attachment_%'"), 2);
  /* A draft's files go with the draft. */
  const d = await save(db, receipt(db, { amount: '5' }));
  await call(db, 'acc_voucher_attachment_add', d.voucher.id, 'receipt', 'note.txt', 'text/plain', b64, null, ACTOR);
  await call(db, 'acc_delete_draft_voucher', d.voucher.id, 'receipt', ACTOR);
  assert.equal(await n(db, 'select count(*) n from acc_attachments where voucher_id = $1', [d.voucher.id]), 0);
  await assertBooksBalance(db, 'money accounts and attachments');
});

/* ============================================================================================ independent review
   One case per finding of the independent review of v25. Each fails on the migration as it was before the fix. */

test('review 1. isolation: under REPEATABLE READ or SERIALIZABLE every writing function refuses before it reads or writes', { skip }, async () => {
  const db = await vouchersDb();
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  const imported = [{ source_record_type: 'sales_invoice', source_external_id: '9001', amount: '100' }];
  const draft = await save(db, receipt(db, { lines: imported }));
  const posted = await post(db, await save(db, receipt(db, { amount: '500' })));
  const spare = await save(db, receipt(db, { amount: '5' }));
  const b64 = Buffer.from('x').toString('base64');
  const up = await call(db, 'acc_voucher_attachment_add', posted.voucher.id, 'receipt', 'a.txt', 'text/plain', b64, null, ACTOR);
  const attempts = {
    save: () => save(db, receipt(db)),
    post: () => post(db, draft),
    allocate: () => allocate(db, posted, imported),
    reverse: () => reverse(db, posted),
    delete_draft: () => call(db, 'acc_delete_draft_voucher', spare.voucher.id, 'receipt', ACTOR),
    money_account: () => call(db, 'acc_save_money_account', { id: db.money.petty, name: 'Renamed' }, ACTOR),
    attachment_add: () => call(db, 'acc_voucher_attachment_add', posted.voucher.id, 'receipt', 'b.txt', 'text/plain', Buffer.from('y').toString('base64'), null, ACTOR),
    attachment_delete: () => call(db, 'acc_voucher_attachment_delete', posted.voucher.id, 'receipt', up.attachment.id, ACTOR),
  };
  const before = await snapshot(db);
  for (const level of ['repeatable read', 'serializable']) {
    for (const [name, attempt] of Object.entries(attempts)) {
      await db.exec(`begin isolation level ${level}`);
      try {
        await assert.rejects(attempt(), error => { assert.match(String(error.message), /ACC:ISOLATION_NOT_SUPPORTED/, `${name} under ${level}`); return true; });
      } finally { await db.exec('rollback'); }
    }
  }
  assert.deepEqual(await snapshot(db), before);
  assert.equal(await n(db, 'select count(*) n from acc_attachments where deleted_at is null'), 1);
  /* The level the API uses still works inside an explicit transaction. */
  await db.exec('begin isolation level read committed');
  const ok = await post(db, draft);
  await db.exec('commit');
  assert.deepEqual([ok.voucher.status, money(ok.allocated)], ['Posted', '100.00']);
  await assertBooksBalance(db, 'isolation');
});

test('review 2. a cash/bank account keeps its chart account once a draft names it or an entry was posted to that account', { skip }, async () => {
  const db = await vouchersDb();
  await db.query("insert into acc_chart_of_accounts (account_code, name, account_type) values ('A8', 'safe', 'Asset')");
  const [safe, petty, capital] = await Promise.all(['safe', 'petty', 'capital'].map(k => account(db, k)));
  const remap = to => call(db, 'acc_save_money_account', { id: db.money.petty, account_id: to }, ACTOR);
  const balanceOf = async name => money((await call(db, 'acc_money_account_balances', '2026-12-31')).accounts.find(a => a.name === name).balance);

  /* (b) Only a DRAFT names Petty cash: it would post to another account than the one its user chose. */
  const draft = await save(db, { kind: 'transfer', amount: '40', money_account_id: db.money.bank, to_money_account_id: db.money.petty });
  await rejects(remap(safe), 'MONEY_ACCOUNT_IN_USE');
  const asSource = await save(db, { kind: 'expense', money_account_id: db.money.petty, lines: [{ account_id: await account(db, 'rent'), debit: '5' }] });
  await call(db, 'acc_delete_draft_voucher', draft.voucher.id, 'transfer', ACTOR);
  await rejects(remap(safe), 'MONEY_ACCOUNT_IN_USE');
  await call(db, 'acc_delete_draft_voucher', asSource.voucher.id, 'expense', ACTOR);
  assert.equal((await one(db, 'select account_id from acc_money_accounts where id = $1', [db.money.petty])).account_id, petty);
  /* Nothing names it and nothing was posted to its account: it may be re-pointed. */
  assert.equal((await remap(safe)).money_account.account_id, safe);

  /* (c) A manual journal posts to the chart account directly; no voucher names the cash/bank account. */
  await post(db, await save(db, { kind: 'journal', lines: [{ account_id: safe, debit: '100' }, { account_id: capital, credit: '100' }] }));
  assert.equal(await n(db, 'select count(*) n from acc_vouchers where money_account_id = $1 or to_money_account_id = $1', [db.money.petty]), 0);
  assert.equal(await balanceOf('Petty cash'), '100.00');
  await rejects(remap(petty), 'MONEY_ACCOUNT_IN_USE');
  assert.equal(await balanceOf('Petty cash'), '100.00', 'the balance shown for the cash/bank account did not move');
  /* Its name and its active flag can still change. */
  assert.equal((await call(db, 'acc_save_money_account', { id: db.money.petty, name: 'Office safe' }, ACTOR)).money_account.name, 'Office safe');
  await assertBooksBalance(db, 'money account remap');
});

test('review 3. a reversal is never dated after today (a voucher dated ahead is reversed on its own date)', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  const p = await post(db, await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '300' }] })));
  const tomorrow = (await one(db, "select (greatest(current_date, ((now() at time zone 'UTC') + interval '3 hours')::date) + 1)::text d")).d;
  await refuses(db, () => reverse(db, p, 'post-dated', '2100-01-01'), 'REVERSAL_DATE_INVALID');
  await refuses(db, () => reverse(db, p, 'post-dated', tomorrow), 'REVERSAL_DATE_INVALID');
  assert.equal((await row(db, 'acc_invoices', inv.invoice.id)).status, 'Partially Paid', 'the allocation is still there');
  const today = (await one(db, 'select current_date::text d')).d;
  const r = await reverse(db, p, 'entered twice', today);
  assert.equal((await one(db, 'select entry_date::text d from acc_journal_entries where id = $1', [r.voucher.reversal_entry_id])).d, today);
  assert.equal((await row(db, 'acc_invoices', inv.invoice.id)).status, 'Posted');
  /* A voucher dated ahead: its allocations took effect when it was posted, so it is reversed on its own date, not later. */
  const ahead = await post(db, await save(db, receipt(db, { amount: '50', voucher_date: '2099-06-01' })));
  await refuses(db, () => reverse(db, ahead, 'typed 2099', '2099-06-02'), 'REVERSAL_DATE_INVALID');
  await refuses(db, () => reverse(db, ahead, 'typed 2099', today), 'REVERSAL_DATE_INVALID');
  const gone = await reverse(db, ahead, 'typed 2099', '2099-06-01');
  assert.equal(gone.voucher.status, 'Reversed');
  await assertBooksBalance(db, 'reversal date');
});

test('review 4. the key that created a draft stays consumed after the draft is deleted: a late retry makes no second voucher', { skip }, async () => {
  const db = await vouchersDb();
  const payload = receipt(db, { amount: '75', idempotency_key: 'create-once' });
  const first = await save(db, payload);
  assert.equal((await save(db, payload)).replayed, true);
  await call(db, 'acc_delete_draft_voucher', first.voucher.id, 'receipt', ACTOR);
  assert.equal(await n(db, 'select count(*) n from acc_vouchers'), 0);
  await refuses(db, () => save(db, payload), 'VOUCHER_DELETED');                       // the delayed retry of the original request
  await refuses(db, () => save(db, { ...payload, kind: 'payment', party_name: 'Wood Supplier', money_account_id: db.money.cash }), 'VOUCHER_DELETED');
  assert.equal(await n(db, 'select count(*) n from acc_vouchers'), 0);
  const tomb = await one(db, "select voucher_id, action, detail->>'idempotency_key' k from acc_voucher_audit where request_key = 'deleted-create:create-once'");
  assert.deepEqual([tomb.voucher_id, tomb.action, tomb.k], [first.voucher.id, 'delete_draft', 'create-once']);
  /* A new request (a new key) makes a new voucher; a draft saved without a key deletes without a tombstone. */
  assert.equal((await save(db, { ...payload, idempotency_key: 'create-again' })).voucher.status, 'Draft');
  const keyless = await call(db, 'acc_save_voucher', receipt(db, { amount: '5' }), ACTOR);
  await call(db, 'acc_delete_draft_voucher', keyless.voucher.id, 'receipt', ACTOR);
  assert.equal(await n(db, "select count(*) n from acc_voucher_audit where action = 'delete_draft' and request_key is null"), 1);
});

test('review 5. v25 drops the older attachment scope check only when it is the rule of v16; anything else stops the migration', { skip }, async () => {
  const db = await vouchersDb();
  const V16_RULE = 'check (num_nonnulls(invoice_id, bill_id, external_id) = 1 and (external_id is null) = (record_type is null))';
  const has = name => n(db, 'select count(*) n from pg_constraint where conname = $1', [name]);
  /* Something else under the old name: the migration refuses and applies nothing. */
  await db.exec('alter table acc_attachments add constraint acc_attachments_scope_chk check (num_nonnulls(invoice_id, bill_id) <= 1)');
  await db.exec('alter table acc_payments drop constraint acc_payments_voucher_fk');     // something the run would otherwise restore
  await assert.rejects(db.exec(read(V25)), /acc_attachments_scope_chk is not the rule of v16/);
  await db.exec('rollback');
  assert.equal(await has('acc_attachments_scope_chk'), 1, 'the unexpected constraint is still there');
  assert.equal(await has('acc_payments_voucher_fk'), 0, 'the refused run was rolled back as a whole');
  /* The rule of v16, valid or not yet validated: replaced as before, and the file stays re-runnable. */
  for (const suffix of ['', ' not valid']) {
    await db.exec(`alter table acc_attachments drop constraint if exists acc_attachments_scope_chk;
                   alter table acc_attachments add constraint acc_attachments_scope_chk ${V16_RULE}${suffix}`);
    await db.exec(read(V25));
    assert.equal(await has('acc_attachments_scope_chk'), 0);
    assert.equal(await has('acc_attachments_scope_v25_chk'), 1);
  }
  await db.exec(read(V25));
  assert.equal(await has('acc_payments_voucher_fk'), 1);
});

test('review 6b. a voucher is not reversed while a credit paid out on an imported document rests on what it received', { skip }, async () => {
  const db = await vouchersDb();
  await sourceDoc(db, 'sale', '9001', { party: 'Acme Trading', total: 400, balance: 400 });
  const p = await post(db, await save(db, receipt(db, { amount: '400', lines: [{ source_record_type: 'sales_invoice', source_external_id: '9001', amount: '400' }] })));
  /* On its own a voucher cannot create a credit there: it never allocates more than is open. */
  const more = await save(db, receipt(db, { amount: '1', lines: [{ source_record_type: 'sales_invoice', source_external_id: '9001', amount: '1' }] }));
  await refuses(db, () => post(db, more), 'NOTHING_OPEN');
  /* SmartLife then turns the invoice into a credit of 50 (a return keyed there). v19 pays out what is open: 450. */
  await sourceRewrite(db, 'sale', '9001', { paid: 450, balance: -50 });
  const payout = await call(db, 'acc_record_source_settlement', { doc_type: 'invoice', external_id: '9001', amount: '450', date: '2026-12-08', account_key: 'bank', idempotency_key: key() }, ACTOR);
  assert.equal(payout.payment.purpose, 'refund');
  await refuses(db, () => reverse(db, p, 'cheque returned'), 'CREDIT_ALREADY_USED');
  assert.equal((await doc(db, p.voucher.id)).voucher.status, 'Posted');
  /* The payout is reversed first (it is not a voucher payment); then the receipt can go. */
  await call(db, 'acc_reverse_payment', payout.payment.id, 'paid out by mistake', ACTOR);
  const r = await reverse(db, p, 'cheque returned');
  assert.equal(r.voucher.status, 'Reversed');
  assert.deepEqual(await registerRow(db, '9001'), ['450.00', '-50.00', 'Paid', 'none', '0.00']);
  assert.deepEqual(await ledger(db), {});
  await assertBooksBalance(db, 'imported credit');
});

test('review 6c. what a document owes must be a known number: a null or NaN amount owed is never allocated to', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  const draft = await save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: '900' }] }));            // far more than 345
  const onAccount = await post(db, await save(db, receipt(db)));
  await refuses(db, () => post(db, draft), 'OVERPAYMENT');
  await db.exec('alter table acc_invoices alter column adjusted_total drop not null');                              // a column no migration leaves nullable
  for (const broken of [null, 'NaN']) {
    await db.query('update acc_invoices set adjusted_total = $1 where id = $2', [broken, inv.invoice.id]);
    assert.ok((await blockers(db, draft.voucher.id)).includes('NOT_PAYABLE'));
    await refuses(db, () => post(db, draft), 'NOT_PAYABLE');
    await refuses(db, () => allocate(db, onAccount, [{ invoice_id: inv.invoice.id, amount: '900' }]), 'NOT_PAYABLE');
  }
  await db.query('update acc_invoices set adjusted_total = 0 where id = $1', [inv.invoice.id]);
  assert.equal(money((await row(db, 'acc_invoices', inv.invoice.id)).paid_amount), '0.00');
  await assertBooksBalance(db, 'unknown amount owed');
});

test('review 6d. NaN and infinity are not amounts: refused wherever an amount is accepted, and by the tables themselves', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  const [rent, capital] = await Promise.all(['rent', 'capital'].map(k => account(db, k)));
  const posted = await post(db, await save(db, receipt(db)));
  for (const bad of ['NaN', 'Infinity', '-Infinity', '100000000000000', '-1', '0', '1.005']) {
    await refuses(db, () => save(db, receipt(db, { amount: bad })), 'INVALID_AMOUNT');
    await refuses(db, () => save(db, receipt(db, { lines: [{ invoice_id: inv.invoice.id, amount: bad }] })), 'INVALID_AMOUNT');
    await refuses(db, () => save(db, { kind: 'transfer', amount: bad, money_account_id: db.money.bank, to_money_account_id: db.money.cash }), 'INVALID_AMOUNT');
    await refuses(db, () => allocate(db, posted, [{ invoice_id: inv.invoice.id, amount: bad }]), 'INVALID_AMOUNT');
    if (bad !== '0') {
      await refuses(db, () => save(db, { kind: 'journal', lines: [{ account_id: rent, debit: bad }, { account_id: capital, credit: bad }] }), 'INVALID_AMOUNT');
      await refuses(db, () => save(db, { kind: 'expense', money_account_id: db.money.cash, lines: [{ account_id: rent, debit: bad, tax_code_id: TAX_15 }] }), 'INVALID_AMOUNT');
    }
  }
  const ok = async (v, zero) => (await one(db, 'select acc_voucher_amount_ok($1::numeric, $2) r', [v, zero])).r;
  assert.deepEqual([await ok('0.01', false), await ok('99999999999999.99', false), await ok('0', true), await ok('0', false), await ok(null, true), await ok('NaN', true)],
    [true, true, true, false, false, false]);
  /* Written past the functions, NaN is still refused by the tables, so posting can never meet one. */
  await assert.rejects(db.query("insert into acc_vouchers (kind, counterpart, party_type, party_name, amount) values ('receipt', 'party', 'customer', 'Acme Trading', 'NaN')"), /acc_vouchers_amount_check/);
  const d = await save(db, { kind: 'journal', lines: [{ account_id: rent, debit: '10' }, { account_id: capital, credit: '10' }] });
  await assert.rejects(db.query("update acc_voucher_lines set debit = 'NaN' where voucher_id = $1 and debit > 0", [d.voucher.id]), /acc_voucher_lines_shape_chk/);
  await assert.rejects(db.query("insert into acc_voucher_lines (voucher_id, line_type, invoice_id, amount) values ($1, 'allocation', $2, 'NaN')", [posted.voucher.id, inv.invoice.id]), /acc_voucher_lines_shape_chk/);
  assert.equal(await n(db, "select count(*) n from acc_journal_lines where debit = 'NaN' or credit = 'NaN'"), 0);
  assert.equal(await n(db, "select count(*) n from acc_journal_entries where total_debit = 'NaN'"), 0);
  await assertBooksBalance(db, 'NaN');
});

test('review 6e. the cutover date cannot move past a posted voucher; if it is moved another way, no allocation is taken', { skip }, async () => {
  const db = await vouchersDb();
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  const p = await post(db, await save(db, receipt(db)));                                                           // dated 2026-12-05
  /* Through its function the cutover date cannot pass a posted entry (v18). */
  await rejects(call(db, 'acc_set_cutover_date', '2026-12-06', 'moved', ACTOR), 'NATIVE_ENTRIES_BEFORE_CUTOVER');
  await db.query("update acc_settings set cutover_date = '2026-12-06'");                                           // a direct write
  await refuses(db, () => allocate(db, p, [{ invoice_id: inv.invoice.id, amount: '100' }]), 'DATE_BEFORE_CUTOVER');
  await db.query("update acc_settings set cutover_date = '2026-12-01'");
  const a = await allocate(db, p, [{ invoice_id: inv.invoice.id, amount: '100' }]);
  assert.equal(money(a.allocated), '100.00');
  await assertBooksBalance(db, 'cutover');
});
