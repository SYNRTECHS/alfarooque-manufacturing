'use strict';

/* Vouchers and the "Settled in Alfarooque Accounting" block against a real, disposable, in-process Postgres (PGlite)
   with v05, v12, v13, v14, v16, v18 and v19 applied. lib/paymentVoucher.js and lib/sourceSettlements.js run unchanged
   over that database, so each case compares the voucher with the rows the database functions wrote, and the open
   amounts with the register view. Every figure is made up and worked out by hand beside the fixture. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { call, money, invoicePayload, billPayload } = require('./nativeDbTestkit');
const { PGlite, ACTOR, settlementDb, sourceDoc, pgSb } = require('./sourceSettlementsTestkit');
const settlements = require('./sourceSettlements');
const { loadVoucher } = require('./paymentVoucher');
const { settledHereBlock } = require('./settledHere');
const { DocumentError } = require('./nativeDocuments');

const skip = !PGlite;
let seq = 0;
const key = () => `v-${++seq}-${Math.random()}`;
const one = async (db, sql, params) => (await db.query(sql, params)).rows[0];
const refused = (promise, code, status) => assert.rejects(promise, error => { assert.ok(error instanceof DocumentError, String(error && error.message)); assert.equal(error.code, code); assert.equal(error.status, status); return true; });
const registerBalance = async (db, docKey, kind) => money((await one(db, 'select balance_amount from acc_document_register where doc_key = $1 and doc_type = $2', [docKey, kind])).balance_amount);
const settle = (db, kind, ext, body) => settlements.recordSettlement(pgSb(db), kind, ext, { date: '2026-12-05', account_key: 'bank', ...body }, ACTOR, key());
async function database() {
  const db = await settlementDb();
  /* The test database's platform_users has no name column; production's has (supabase/apps-schema.sql). */
  await db.exec("alter table platform_users add column if not exists full_name text; update platform_users set full_name = 'Test Accountant'");
  return db;
}
const accountCode = async (db, k) => (await one(db, 'select c.account_code from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id where p.key = $1', [k])).account_code;

test('settlements of an imported sales invoice: each voucher equals its payment and allocation; open amounts equal the register', { skip }, async () => {
  const db = await database(); const sb = pgSb(db);
  await sourceDoc(db, 'sale', 101, { total: 1150, paid: 150, balance: 1000, vat: 150 });
  const a = (await settle(db, 'invoice', 101, { amount: '400.00', reference: 'TRF-1', note: 'part' })).payment;
  const b = (await settle(db, 'invoice', 101, { amount: '250.50', account_key: 'cash' })).payment;

  const va = await loadVoucher(sb, 'source-invoice', '101', a.id);
  const row = await one(db, 'select * from acc_payments where id = $1', [a.id]);
  const allocation = await one(db, 'select * from acc_payment_allocations where payment_id = $1', [a.id]);
  const entry = await one(db, 'select journal_number, entry_date::text d from acc_journal_entries where id = $1', [row.journal_entry_id]);
  assert.deepEqual([va.id, va.number, va.date, va.amount, va.currency, va.reference, va.note, va.party.name, va.method],
    [row.id, row.payment_number, '2026-12-05', money(row.amount), row.currency, row.reference, row.notes, row.party_name, row.account_key]);
  assert.match(va.number, /^RCPT-2026-\d{5}$/);
  assert.deepEqual([va.type, va.kind, va.title.en, va.party.role, va.reversed, va.reversal], ['receipt', 'customer_receipt', 'Receipt Voucher', 'customer', false, null]);
  assert.deepEqual(va.amount_in_words, { en: 'four hundred saudi riyals zero halalas', ar: 'أربعمائة ريال سعودي' });
  assert.deepEqual([va.account.code, va.recorded_by.name, va.journal.number, va.journal.date], [await accountCode(db, 'bank'), 'Test Accountant', entry.journal_number, entry.d],
    'the account is the one the entry debited; the user is the one on the payment row');
  assert.deepEqual(va.allocations, [{ source: 'smartlife', doc_type: 'invoice', id: '101', number: 'REF-101', date: '2026-10-05', total_amount: '1150.00',
    allocated: money(allocation.amount), effect: 'lowers_open', open_after: '600.00', open_now: '349.50', later_settlements: true }]);
  assert.equal(va.allocated_total, va.amount);

  const vb = await loadVoucher(sb, 'source-invoice', '101', b.id);
  assert.deepEqual([vb.amount, vb.method, vb.account.code, vb.amount_in_words.en], ['250.50', 'cash', await accountCode(db, 'cash'), 'two hundred fifty saudi riyals fifty halalas']);
  assert.equal(vb.allocations[0].open_after, await registerBalance(db, 'smartlife:101', 'sale'), 'the latest voucher leaves what the register shows');
  assert.equal(va.allocations[0].open_now, await registerBalance(db, 'smartlife:101', 'sale'));

  /* The block on the document: its open amount is the register's balance, SmartLife's own figures are untouched. */
  let block = settledHereBlock(await settlements.settlementInfo(sb, 'invoice', '101'));
  assert.deepEqual([block.open_amount, block.settled_amount, block.smartlife_paid_amount, block.smartlife_balance_amount, block.in_force_count, block.reversed_count],
    [await registerBalance(db, 'smartlife:101', 'sale'), '650.50', '150.00', '1000.00', 2, 0]);
  assert.deepEqual(block.settlements.map(s => [s.number, s.amount, s.state]), [[a.payment_number, '400.00', 'in_force'], [b.payment_number, '250.50', 'in_force']]);

  /* Reversed: the voucher carries the mark, the date the reversal entry was posted and the reason; it settles nothing. */
  await settlements.reverseSettlement(sb, 'invoice', '101', a.id, 'entered twice', ACTOR);
  const reversed = await loadVoucher(sb, 'source-invoice', '101', a.id);
  const after = await one(db, 'select reversed_at, reversal_reason, reversal_entry_id, amount from acc_payments where id = $1', [a.id]);
  const reversalEntry = await one(db, 'select journal_number, entry_date::text d from acc_journal_entries where id = $1', [after.reversal_entry_id]);
  assert.equal(reversed.reversed, true);
  assert.deepEqual([reversed.reversal.reason, reversed.reversal.date, reversed.reversal.journal_number], ['entered twice', reversalEntry.d, reversalEntry.journal_number]);
  assert.ok(reversed.reversal.at);
  assert.deepEqual([reversed.amount, reversed.number, reversed.allocations[0].allocated, reversed.allocations[0].open_after, reversed.allocations[0].open_now],
    ['400.00', a.payment_number, '400.00', '1000.00', '749.50'], 'the amount stays as it was recorded; nothing is settled by it any more');
  assert.equal((await loadVoucher(sb, 'source-invoice', '101', b.id)).allocations[0].open_after, await registerBalance(db, 'smartlife:101', 'sale'));
  block = settledHereBlock(await settlements.settlementInfo(sb, 'invoice', '101'));
  assert.deepEqual([block.open_amount, block.settled_amount, block.in_force_count, block.reversed_count, block.settlements[0].state],
    [await registerBalance(db, 'smartlife:101', 'sale'), '250.50', 1, 1, 'reversed']);

  /* Only through its own document and module. */
  await sourceDoc(db, 'sale', 102, { total: 100, balance: 100 });
  await sourceDoc(db, 'purchase', 101, { party: 'Other Supplier', total: 100, balance: 100 });
  await refused(loadVoucher(sb, 'source-invoice', '102', a.id), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb, 'source-bill', '101', a.id), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb, 'invoice', '00000000-0000-4000-8000-0000000000d1', a.id), 'NOT_FOUND', 404);
  /* A document nobody settled has no block. */
  assert.equal(settledHereBlock(await settlements.settlementInfo(sb, 'invoice', '102')), null);
  await db.close();
});

test('a customer credit paid out, a purchase paid and a supplier credit received back: the right voucher for each direction', { skip }, async () => {
  const db = await database(); const sb = pgSb(db);
  await sourceDoc(db, 'sale', 103, { total: 0, paid: 200, balance: -200 });
  await sourceDoc(db, 'purchase', 201, { party: 'Supplier Co', total: 575, paid: 75, balance: 500, vat: 75 });
  await sourceDoc(db, 'purchase', 202, { party: 'Supplier Co', total: 0, paid: 60, balance: -60 });

  const payout = (await settle(db, 'invoice', 103, { amount: '80.00', account_key: 'cash' })).payment;
  let v = await loadVoucher(sb, 'source-invoice', '103', payout.id);
  assert.deepEqual([v.type, v.kind, v.title.ar, v.account.code, v.allocations[0].allocated, v.allocations[0].effect, v.allocations[0].open_after],
    ['payment', 'customer_refund', 'سند صرف', await accountCode(db, 'cash'), '80.00', 'lowers_credit', '-120.00'], 'money out, credited to cash');
  assert.match(v.number, /^RFND-/);
  assert.equal(v.allocations[0].open_after, await registerBalance(db, 'smartlife:103', 'sale'));

  const paid = (await settle(db, 'bill', 201, { amount: '500.00' })).payment;
  v = await loadVoucher(sb, 'source-bill', '201', paid.id);
  assert.deepEqual([v.type, v.kind, v.party.role, v.party.name, v.account.code, v.allocations[0].doc_type, v.allocations[0].open_after],
    ['payment', 'supplier_payment', 'supplier', 'Supplier Co', await accountCode(db, 'bank'), 'bill', '0.00']);
  assert.match(v.number, /^PAY-/);
  assert.equal(v.allocations[0].open_after, await registerBalance(db, 'smartlife:201', 'purchase'));

  const back = (await settle(db, 'bill', 202, { amount: '60.00' })).payment;
  v = await loadVoucher(sb, 'source-bill', '202', back.id);
  assert.deepEqual([v.type, v.kind, v.title.en, v.account.code, v.allocations[0].effect, v.allocations[0].open_after],
    ['receipt', 'supplier_refund', 'Receipt Voucher', await accountCode(db, 'bank'), 'lowers_credit', '0.00'], 'money in, debited to the bank');
  assert.match(v.number, /^SRFD-/);
  await db.close();
});

test('native documents: receipt, payment, refund and their reversal print as vouchers; a credit application does not', { skip }, async () => {
  const db = await database(); const sb = pgSb(db);
  const invoice = (await call(db, 'acc_post_invoice', (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice.id, 1, ACTOR)).invoice;   // total 207.00
  const second = (await call(db, 'acc_post_invoice', (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice.id, 1, ACTOR)).invoice;
  const bill = (await call(db, 'acc_post_bill', (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id, 1, ACTOR)).bill;                  // total 143.75

  const r1 = (await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: invoice.id, amount: '100.00', account_key: 'bank', payment_date: '2026-12-09', reference: 'CHQ-7', idempotency_key: key() }, ACTOR)).payment;
  const r2 = (await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: invoice.id, amount: '107.00', account_key: 'cash', payment_date: '2026-12-10', idempotency_key: key() }, ACTOR)).payment;
  let v = await loadVoucher(sb, 'invoice', invoice.id, r1.id);
  assert.deepEqual([v.number, v.type, v.kind, v.amount, v.date, v.reference, v.party.name, v.account.code, v.recorded_by.name],
    [r1.payment_number, 'receipt', 'customer_receipt', '100.00', '2026-12-09', 'CHQ-7', 'Test Customer', await accountCode(db, 'bank'), 'Test Accountant']);
  assert.deepEqual(v.allocations, [{ source: 'native', doc_type: 'invoice', id: invoice.id, number: invoice.invoice_number, date: '2026-12-09', total_amount: '207.00',
    allocated: '100.00', effect: 'lowers_open', open_after: '107.00', open_now: '0.00', later_settlements: true }]);
  v = await loadVoucher(sb, 'invoice', invoice.id, r2.id);
  assert.deepEqual([v.allocations[0].open_after, v.allocations[0].open_now, v.account.code], ['0.00', '0.00', await accountCode(db, 'cash')]);
  assert.equal(v.allocations[0].open_after, await registerBalance(db, `native:${invoice.id}`, 'sale'), 'the register shows the same open amount');

  /* A return against the paid invoice leaves a credit; refunding it is money paid: a payment voucher. */
  const line = await one(db, 'select id from acc_invoice_lines where invoice_id = $1', [invoice.id]);
  const version = (await one(db, 'select version from acc_invoices where id = $1', [invoice.id])).version;
  await call(db, 'acc_issue_adjustment_note', { note_type: 'credit', reason: 'returned', idempotency_key: key(), doc_type: 'invoice', doc_id: invoice.id, expected_version: version,
    lines: [{ source_line_id: line.id, qty: 1 }] }, ACTOR);                                                                                        // credit note 103.50
  const refund = (await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: invoice.id, amount: '53.50', account_key: 'bank', reason: 'returned goods', idempotency_key: key() }, ACTOR)).payment;
  v = await loadVoucher(sb, 'invoice', invoice.id, refund.id);
  assert.deepEqual([v.type, v.kind, v.title.en, v.amount, v.note, v.account.code, v.allocations[0].allocated, v.allocations[0].effect, v.allocations[0].open_after],
    ['payment', 'customer_refund', 'Payment Voucher', '53.50', 'returned goods', await accountCode(db, 'bank'), '53.50', 'lowers_credit', '-50.00'],
    'owed 207.00 - 103.50 = 103.50; paid 207.00 - 53.50 = 153.50; a credit of 50.00 is left');
  assert.match(v.number, /^RFND-/);

  /* The rest of the credit moved to another invoice: no money moved, so no voucher, through either document. */
  const applied = (await call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: invoice.id, to_id: second.id, amount: '50.00', idempotency_key: key() }, ACTOR)).payment;
  await refused(loadVoucher(sb, 'invoice', invoice.id, applied.id), 'NO_VOUCHER', 409);
  await refused(loadVoucher(sb, 'invoice', second.id, applied.id), 'NO_VOUCHER', 409);

  /* A supplier payment, then its reversal. */
  const pay = (await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: bill.id, amount: '143.75', account_key: 'bank', payment_date: '2026-12-09', idempotency_key: key() }, ACTOR)).payment;
  v = await loadVoucher(sb, 'bill', bill.id, pay.id);
  assert.deepEqual([v.type, v.kind, v.party.role, v.party.name, v.amount_in_words.en, v.allocations[0].number, v.allocations[0].open_after],
    ['payment', 'supplier_payment', 'supplier', 'Test Supplier', 'one hundred forty-three saudi riyals seventy-five halalas', bill.bill_number, '0.00']);
  await call(db, 'acc_reverse_payment', pay.id, 'wrong supplier', ACTOR);
  v = await loadVoucher(sb, 'bill', bill.id, pay.id);
  assert.deepEqual([v.reversed, v.reversal.reason, v.amount, v.allocations[0].open_after, v.allocations[0].open_now], [true, 'wrong supplier', '143.75', '143.75', '143.75']);
  assert.equal(v.reversal.date, (await one(db, 'select current_date::text d')).d);
  assert.equal(v.allocations[0].open_now, await registerBalance(db, `native:${bill.id}`, 'purchase'));

  /* Only through its own document and module. */
  await refused(loadVoucher(sb, 'invoice', second.id, r1.id), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb, 'bill', bill.id, r1.id), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb, 'invoice', bill.id, pay.id), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb, 'source-invoice', invoice.id, r1.id), 'NOT_FOUND', 404);
  await db.close();
});
