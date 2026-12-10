'use strict';

/* Returns against paid documents, party credits, refunds and applying a credit (migration v14, with v12 as amended)
   against a real in-process Postgres (PGlite). Each case checks the journal, the paid amount and status, and that
   nothing is counted twice. Lock ordering under real concurrency is checked on the isolated Postgres instead. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, rejects, n, money, invoicePayload, billPayload, journalOf, ACTOR, WH, PRODUCT } = require('./nativeDbTestkit');

const skip = !PGlite;
const db0 = async () => { const db = await withAdjustmentNotes(await freshDb()); await db.exec(read('acc-schema-v14-credits-refunds.sql')); return db; };
const note = (over = {}) => ({ note_type: 'credit', reason: 'goods returned', idempotency_key: `n-${Math.random()}`, ...over });
const row = async (db, table, id) => (await db.query(`select * from ${table} where id=$1`, [id])).rows[0];
const balance = async (db, key) => Number((await db.query(`select coalesce(sum(l.debit - l.credit), 0) b from acc_journal_lines l
  join acc_posting_accounts p on p.account_id = l.account_id where p.key = $1`, [key])).rows[0].b).toFixed(2);
const LINES = [
  { description: 'Panel', qty: 4, unit_price: 20, discount_pct: 5, tax_rate: 15, inv_product_id: PRODUCT }, // 76.00 + 11.40
  { description: 'Fitting service', qty: 1, unit_price: 50, tax_rate: 15 },                                // 50.00 + 7.50
];
async function paidSale(db, paid) {
  const bill = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', bill, 1, ACTOR);
  const inv = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: LINES }), ACTOR);
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);                              // 144.90
  if (paid) await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: posted.invoice.id, amount: paid, account_key: 'bank', idempotency_key: `p-${Math.random()}` }, ACTOR);
  return { inv: await row(db, 'acc_invoices', posted.invoice.id), lines: posted.lines || inv.lines };
}
const credit = async (db, id, type = 'invoice') => money((await db.query('select acc_document_credit($1, $2) c', [type, id])).rows[0].c);

test('return against a fully paid invoice: credit note posts, stock returns once, the customer is in credit', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await paidSale(db, '144.90');
  assert.equal(inv.status, 'Paid');
  const cn = await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: lines[0].id, qty: 2 }] }), ACTOR);                                           // 38.00 + 5.70 = 43.70
  assert.deepEqual(await journalOf(db, cn.note.journal_entry_id), ['output_vat:5.70/0.00', 'receivables:0.00/43.70', 'sales:38.00/0.00']);
  const after = await row(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, money(after.paid_amount), money(Number(after.total_amount) + Number(after.adjusted_total))], ['Paid', '144.90', '101.20']);
  assert.equal(await credit(db, inv.id), '43.70');
  assert.equal(await balance(db, 'receivables'), '-43.70', 'the receivable is negative: we owe the customer');
  assert.equal(await n(db, "select count(*) n from inv_stock_movements where movement_type='return_in'"), 1);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 8);

  // More than was sold cannot be returned, and a credit note takes the document's own lines only, so it can never
  // exceed the document.
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: after.version,
    lines: [{ source_line_id: lines[0].id, qty: 3 }] }), ACTOR), 'QTY_EXCEEDS_REMAINING');
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: after.version,
    lines: [{ description: 'Price allowance', qty: 1, unit_price: 200, tax_rate: 15 }] }), ACTOR), 'LINE_REQUIRED');
  assert.equal(await n(db, 'select count(*) n from acc_adjustment_notes'), 1);
  assert.equal(await n(db, "select count(*) n from inv_stock_movements where movement_type='return_in'"), 1, 'refused notes moved no stock');
});

test('refund pays the credit out once, in parts, never more than the credit', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await paidSale(db, '144.90');
  await rejects(call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '10.00', account_key: 'cash', reason: 'x', idempotency_key: 'r0' }, ACTOR), 'NO_CREDIT');
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version, lines: [{ source_line_id: lines[0].id, qty: 2 }] }), ACTOR);
  await rejects(call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '43.71', account_key: 'cash', reason: 'return', idempotency_key: 'r1' }, ACTOR), 'EXCEEDS_CREDIT');
  await rejects(call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '20.00', account_key: 'cash', idempotency_key: 'r1' }, ACTOR), 'REASON_REQUIRED');
  await rejects(call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '20.00', account_key: 'cash', reason: 'return' }, ACTOR), 'IDEMPOTENCY_KEY_REQUIRED');

  const first = await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '20.00', account_key: 'cash', reason: 'return', idempotency_key: 'r1' }, ACTOR);
  assert.deepEqual([first.payment.payment_number, first.payment.purpose, first.payment.payment_type, money(first.payment.amount)], ['RFND-2026-00001', 'refund', 'payment', '20.00']);
  assert.deepEqual(await journalOf(db, first.payment.journal_entry_id), ['cash:0.00/20.00', 'receivables:20.00/0.00']);
  const again = await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '20.00', account_key: 'cash', reason: 'return', idempotency_key: 'r1' }, ACTOR);
  assert.deepEqual([again.replayed, again.payment.id], [true, first.payment.id]);
  assert.equal(await n(db, "select count(*) n from acc_payments where purpose='refund'"), 1, 'a retried refund is not paid twice');
  assert.equal(await credit(db, inv.id), '23.70');

  await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '23.70', account_key: 'bank', reason: 'return', idempotency_key: 'r2' }, ACTOR);
  const after = await row(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, money(after.paid_amount), await credit(db, inv.id), await balance(db, 'receivables')], ['Paid', '101.20', '0.00', '0.00']);
  await rejects(call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '0.01', account_key: 'cash', reason: 'x', idempotency_key: 'r3' }, ACTOR), 'NO_CREDIT');
  // the key of a refund cannot be reused for another document's refund
  await rejects(call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: inv.id, to_id: '00000000-0000-4000-8000-00000000dead', amount: '1.00', idempotency_key: 'r1' }, ACTOR), 'NOT_FOUND');
});

test('return against a partly paid invoice: the note first reduces what is owed, then leaves a credit', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await paidSale(db, '120.00');                                                     // 24.90 unpaid
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version, lines: [{ source_line_id: lines[0].id, qty: 2 }] }), ACTOR); // 43.70
  const after = await row(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, await credit(db, inv.id)], ['Paid', '18.80']);                            // 120.00 − 101.20
  await rejects(call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.id, amount: '0.01', account_key: 'bank' }, ACTOR), 'NOT_PAYABLE');
});

test('credit applied to a later invoice of the same customer: no cash, no journal, both documents settle', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await paidSale(db, '144.90');
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version, lines: [{ source_line_id: lines[0].id, qty: 2 }] }), ACTOR); // credit 43.70
  const next = await call(db, 'acc_post_invoice', (await call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'Service', qty: 1, unit_price: 100, tax_rate: 15 }] }), ACTOR)).invoice.id, 1, ACTOR); // 115.00
  const other = await call(db, 'acc_post_invoice', (await call(db, 'acc_save_invoice', invoicePayload({ customer_name: 'Someone Else', lines: [{ description: 'Service', qty: 1, unit_price: 100, tax_rate: 15 }] }), ACTOR)).invoice.id, 1, ACTOR);
  const entries = await n(db, 'select count(*) n from acc_journal_entries');
  const cash = [await balance(db, 'cash'), await balance(db, 'bank')];

  await rejects(call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: inv.id, to_id: other.invoice.id, amount: '10.00', idempotency_key: 'a0' }, ACTOR), 'DIFFERENT_PARTY');
  await rejects(call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: inv.id, to_id: next.invoice.id, amount: '43.71', idempotency_key: 'a0' }, ACTOR), 'EXCEEDS_CREDIT');
  await rejects(call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: next.invoice.id, to_id: inv.id, amount: '1.00', idempotency_key: 'a0' }, ACTOR), 'NOT_PAYABLE');
  const applied = await call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: inv.id, to_id: next.invoice.id, amount: '43.70', idempotency_key: 'a1' }, ACTOR);
  assert.deepEqual([applied.payment.purpose, applied.payment.journal_entry_id, applied.payment.payment_number], ['credit_applied', null, 'CRA-2026-00001']);
  assert.equal((await call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: inv.id, to_id: next.invoice.id, amount: '43.70', idempotency_key: 'a1' }, ACTOR)).replayed, true);
  assert.equal(await n(db, "select count(*) n from acc_payments where purpose='credit_applied'"), 1);

  const a = await row(db, 'acc_invoices', inv.id), b = await row(db, 'acc_invoices', next.invoice.id);
  assert.deepEqual([a.status, money(a.paid_amount), await credit(db, inv.id)], ['Paid', '101.20', '0.00']);
  assert.deepEqual([b.status, money(b.paid_amount)], ['Partially Paid', '43.70']);
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), entries, 'no journal entry: the receivable only moved between documents');
  assert.deepEqual([await balance(db, 'cash'), await balance(db, 'bank')], cash, 'no cash moved');
  assert.equal(await balance(db, 'receivables'), '186.30', '115.00 + 115.00 − 43.70 still to collect');
  assert.equal(money((await db.query('select sum(amount) s from acc_payment_allocations')).rows[0].s), '144.90', 'allocations still add up to the cash received');
});

test('reversals: a refund or an application can be undone; a receipt cannot be reversed while its credit is used', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await paidSale(db, '144.90');
  const receipt = (await db.query("select id from acc_payments where purpose='payment' and invoice_id=$1", [inv.id])).rows[0].id;
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version, lines: [{ source_line_id: lines[0].id, qty: 4 }, { source_line_id: lines[1].id, qty: 1 }] }), ACTOR); // all 144.90
  const refund = await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: inv.id, amount: '144.90', account_key: 'bank', reason: 'full return', idempotency_key: 'r1' }, ACTOR);
  assert.equal(money((await row(db, 'acc_invoices', inv.id)).paid_amount), '0.00');
  await rejects(call(db, 'acc_reverse_payment', receipt, 'mistake', ACTOR), 'CREDIT_ALREADY_USED');

  const undone = await call(db, 'acc_reverse_payment', refund.payment.id, 'refund bounced', ACTOR);
  assert.ok(undone.payment.reversed_at);
  assert.deepEqual(await journalOf(db, undone.payment.reversal_entry_id), ['bank:144.90/0.00', 'receivables:0.00/144.90']);
  assert.equal((await call(db, 'acc_reverse_payment', refund.payment.id, 'again', ACTOR)).replayed, true);
  assert.equal(await credit(db, inv.id), '144.90', 'the credit is back');
  await call(db, 'acc_reverse_payment', receipt, 'receipt bounced', ACTOR);                                // now allowed
  assert.deepEqual([await credit(db, inv.id), await balance(db, 'bank'), await balance(db, 'receivables')], ['0.00', '0.00', '0.00']);
});

test('supplier side: a return on a paid bill leaves a supplier credit that is refunded to us', { skip }, async () => {
  const db = await db0();
  const saved = await call(db, 'acc_save_bill', billPayload(), ACTOR);                                      // 10 × 12.50 + 15% = 143.75
  const posted = await call(db, 'acc_post_bill', saved.bill.id, 1, ACTOR);
  await call(db, 'acc_record_payment', { doc_type: 'bill', doc_id: posted.bill.id, amount: '143.75', account_key: 'bank', idempotency_key: 'bp' }, ACTOR);
  const bill = await row(db, 'acc_bills', posted.bill.id);
  const lines = (await db.query('select id from acc_bill_lines where bill_id=$1', [bill.id])).rows;
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'bill', doc_id: bill.id, expected_version: bill.version, lines: [{ source_line_id: lines[0].id, qty: 4 }] }), ACTOR); // 50.00 + 7.50
  assert.equal(await credit(db, bill.id, 'bill'), '57.50');
  const refund = await call(db, 'acc_record_refund', { doc_type: 'bill', doc_id: bill.id, amount: '57.50', account_key: 'bank', reason: 'supplier refund', idempotency_key: 'sr' }, ACTOR);
  assert.deepEqual([refund.payment.payment_number, refund.payment.payment_type], ['SRFD-2026-00001', 'receipt']);
  assert.deepEqual(await journalOf(db, refund.payment.journal_entry_id), ['bank:57.50/0.00', 'payables:0.00/57.50']);
  const after = await row(db, 'acc_bills', bill.id);
  assert.deepEqual([after.status, money(after.paid_amount), await credit(db, bill.id, 'bill'), await balance(db, 'payables')], ['Paid', '86.25', '0.00', '0.00']);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 6, 'the four returned units left stock once');
});
