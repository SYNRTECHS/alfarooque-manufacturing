'use strict';

/* Partial credit notes, debit notes and line-level returns (migration v12) against a real in-process Postgres (PGlite).
   Each case checks the journal, stock, payment status, VAT and the register. Nothing here touches Supabase. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, freshDb, withAdjustmentNotes, call, rejects, n, money, invoicePayload, billPayload, journalOf, ACTOR, WH, PRODUCT } = require('./nativeDbTestkit');

const skip = !PGlite;
const db0 = async () => withAdjustmentNotes(await freshDb());
const note = (over = {}) => ({ note_type: 'credit', reason: 'goods returned', idempotency_key: `n-${Math.random()}`, ...over });
const docRow = async (db, table, id) => (await db.query(`select * from ${table} where id=$1`, [id])).rows[0];

async function stockedSale(db, lines) {
  const bill = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill.id;
  await call(db, 'acc_post_bill', bill, 1, ACTOR); // 10 panels in stock
  const inv = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines }), ACTOR);
  const posted = await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR);
  return { bill, inv: posted.invoice, lines: posted.lines || inv.lines };
}
const SALE_LINES = [
  { description: 'Panel', qty: 4, unit_price: 20, discount_pct: 5, tax_rate: 15, inv_product_id: PRODUCT }, // 76.00 + 11.40
  { description: 'Fitting service', qty: 1, unit_price: 50, tax_rate: 15 },                                // 50.00 + 7.50
];

test('sales line return: partial credit note posts journal, restocks and reduces what is owed', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await stockedSale(db, SALE_LINES);
  assert.equal(money(inv.total_amount), '144.90');
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 6);

  const cn = await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: lines[0].id, qty: 1 }] }), ACTOR);
  assert.deepEqual([cn.note.note_number, money(cn.note.subtotal), money(cn.note.tax_amount), money(cn.note.total_amount), cn.note.restocked],
    ['CN-2026-00001', '19.00', '2.85', '21.85', true]);
  assert.deepEqual(await journalOf(db, cn.note.journal_entry_id), ['output_vat:2.85/0.00', 'receivables:0.00/21.85', 'sales:19.00/0.00']);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 7);
  assert.equal(await n(db, "select count(*) n from inv_stock_movements where movement_type='return_in' and reference_type='acc_invoice_credit_note'"), 1);

  const after = await docRow(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, money(after.total_amount), money(after.adjusted_total), after.version], ['Posted', '144.90', '-21.85', inv.version + 1]);
  const reg = (await db.query("select total_amount, vat_amount, balance_amount, adjusted from acc_document_register where native_id=$1", [inv.id])).rows[0];
  assert.deepEqual([money(reg.total_amount), money(reg.vat_amount), money(reg.balance_amount), reg.adjusted], ['123.05', '16.05', '123.05', true]);
  assert.equal(await n(db, "select count(*) n from acc_document_register where search_text like '%cn-2026-00001%'"), 1);
  assert.equal(await n(db, "select count(*) n from acc_document_audit where action='credit_note' and actor=$1", [ACTOR]), 1);
});

test('returning every unit in parts equals the original line to the halala; over-return is refused', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await stockedSale(db, [{ description: 'Small part', qty: 3, unit_price: '0.335', tax_rate: 15, inv_product_id: PRODUCT }]);
  assert.deepEqual([money(lines[0].line_net), money(lines[0].line_tax)], ['1.01', '0.15']);
  let version = inv.version;
  const parts = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: version,
      lines: [{ source_line_id: lines[0].id, qty: 1 }] }), ACTOR);
    parts.push([money(r.lines[0].line_net), money(r.lines[0].line_tax)]);
    version += 1;
  }
  assert.deepEqual(parts, [['0.34', '0.05'], ['0.34', '0.05'], ['0.33', '0.05']]); // last part is the exact remainder
  const after = await docRow(db, 'acc_invoices', inv.id);
  assert.equal(money(after.adjusted_total), money(-Number(inv.total_amount)));
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: version,
    lines: [{ source_line_id: lines[0].id, qty: 1 }] }), ACTOR), 'QTY_EXCEEDS_REMAINING');
  assert.equal(await n(db, 'select count(*) n from acc_adjustment_notes'), 3);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 10);
});

test('payments use the amount owed after notes; a credit beyond the unpaid balance leaves the customer in credit', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await stockedSale(db, SALE_LINES);
  await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.id, amount: '100.00', account_key: 'bank', idempotency_key: 'rc-a' }, ACTOR);
  // 44.90 unpaid. Returning two panels (43.70) leaves 1.20 to pay.
  const cn = await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: lines[0].id, qty: 2 }] }), ACTOR);
  assert.equal(cn.note.note_number, 'CN-2026-00001');
  await rejects(call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.id, amount: '1.21', account_key: 'bank' }, ACTOR), 'OVERPAYMENT');
  await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.id, amount: '1.20', account_key: 'bank' }, ACTOR);
  let after = await docRow(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, money(after.paid_amount)], ['Paid', '101.20']);
  let reg = (await db.query('select balance_amount from acc_document_register where native_id=$1', [inv.id])).rows[0];
  assert.equal(money(reg.balance_amount), '0.00');

  // Returning the other two panels of a now fully paid invoice is accepted: the register shows a negative balance,
  // the customer's credit (refunded or applied through migration v14).
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: after.version,
    lines: [{ source_line_id: lines[0].id, qty: 2 }] }), ACTOR);
  after = await docRow(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, money(after.paid_amount), money(Number(after.total_amount) + Number(after.adjusted_total))], ['Paid', '101.20', '57.50']);
  reg = (await db.query('select balance_amount from acc_document_register where native_id=$1', [inv.id])).rows[0];
  assert.equal(money(reg.balance_amount), '-43.70');
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 10, 'all four panels are back in stock, once each');
});

test('sales debit note adds a charge: journal, VAT, status back to Partially Paid, no stock', { skip }, async () => {
  const db = await db0();
  const { inv } = await stockedSale(db, SALE_LINES);
  await call(db, 'acc_record_payment', { doc_type: 'invoice', doc_id: inv.id, amount: '144.90', account_key: 'cash' }, ACTOR);
  assert.equal((await docRow(db, 'acc_invoices', inv.id)).status, 'Paid');
  const movesBefore = await n(db, 'select count(*) n from inv_stock_movements');
  const dn = await call(db, 'acc_issue_adjustment_note', note({ note_type: 'debit', reason: 'delivery charge agreed', doc_type: 'invoice', doc_id: inv.id,
    expected_version: inv.version, lines: [{ description: 'Delivery', qty: 1, unit_price: 10, tax_rate: 15 }] }), ACTOR);
  assert.deepEqual([dn.note.note_number, money(dn.note.total_amount), dn.note.restocked], ['DN-2026-00001', '11.50', false]);
  assert.deepEqual(await journalOf(db, dn.note.journal_entry_id), ['output_vat:0.00/1.50', 'receivables:11.50/0.00', 'sales:0.00/10.00']);
  assert.equal(await n(db, 'select count(*) n from inv_stock_movements'), movesBefore);
  const after = await docRow(db, 'acc_invoices', inv.id);
  assert.deepEqual([after.status, money(after.adjusted_total)], ['Partially Paid', '11.50']);
  // Output VAT in the ledger = invoice VAT + debit-note VAT.
  assert.equal(money(await n(db, "select sum(l.credit - l.debit) n from acc_journal_lines l join acc_chart_of_accounts c on c.id=l.account_id where c.name='output_vat'")), '20.40');
});

test('guards: drafts, reversed documents, stale versions, unknown lines, and full reversal after notes', { skip }, async () => {
  const db = await db0();
  const draft = await call(db, 'acc_save_invoice', invoicePayload(), ACTOR);
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: draft.invoice.id, expected_version: 1,
    lines: [{ source_line_id: draft.lines[0].id, qty: 1 }] }), ACTOR), 'NOT_ADJUSTABLE');
  const { inv, lines } = await stockedSale(db, SALE_LINES);
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version - 1,
    lines: [{ source_line_id: lines[0].id, qty: 1 }] }), ACTOR), 'STALE_VERSION');
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: draft.lines[0].id, qty: 1 }] }), ACTOR), 'UNKNOWN_LINE');
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version, reason: ' ',
    lines: [{ source_line_id: lines[0].id, qty: 1 }] }), ACTOR), 'REASON_REQUIRED');
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: lines[0].id, qty: 1 }, { source_line_id: lines[0].id, qty: 1 }] }), ACTOR), 'DUPLICATE_LINE');
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: lines[1].id, qty: 1 }] }), ACTOR);
  await rejects(call(db, 'acc_reverse_invoice', inv.id, 'cancel', inv.version + 1, ACTOR), 'HAS_ADJUSTMENT_NOTES');

  const other = await call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'X', qty: 1, unit_price: 10, tax_rate: 15 }] }), ACTOR);
  await call(db, 'acc_post_invoice', other.invoice.id, 1, ACTOR);
  await call(db, 'acc_reverse_invoice', other.invoice.id, 'wrong customer', 2, ACTOR);
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: other.invoice.id, expected_version: 3,
    lines: [{ source_line_id: other.lines[0].id, qty: 1 }] }), ACTOR), 'NOT_ADJUSTABLE');
});

test('idempotency: a retried or doubled note posts once; a key reused on another document is refused', { skip }, async () => {
  const db = await db0();
  const { inv, lines } = await stockedSale(db, SALE_LINES);
  const payload = note({ idempotency_key: 'note-double-click', doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version,
    lines: [{ source_line_id: lines[0].id, qty: 1 }] });
  const [a, b] = await Promise.all([call(db, 'acc_issue_adjustment_note', payload, ACTOR), call(db, 'acc_issue_adjustment_note', payload, ACTOR)]);
  assert.equal(a.note.id, b.note.id);
  const c = await call(db, 'acc_issue_adjustment_note', payload, ACTOR);
  assert.equal(c.replayed, true);
  assert.equal(await n(db, 'select count(*) n from acc_adjustment_notes'), 1);
  assert.equal(await n(db, "select count(*) n from acc_journal_entries where source_type='invoice_credit_note'"), 1);
  assert.equal(await n(db, "select count(*) n from inv_stock_movements where reference_type='acc_invoice_credit_note'"), 1);
  assert.equal(money((await docRow(db, 'acc_invoices', inv.id)).adjusted_total), '-21.85');

  const second = await call(db, 'acc_save_invoice', invoicePayload({ lines: [{ description: 'Y', qty: 1, unit_price: 10, tax_rate: 15 }] }), ACTOR);
  const posted = await call(db, 'acc_post_invoice', second.invoice.id, 1, ACTOR);
  await rejects(call(db, 'acc_issue_adjustment_note', { ...payload, doc_id: second.invoice.id, expected_version: posted.invoice.version,
    lines: [{ source_line_id: second.lines[0].id, qty: 1 }] }, ACTOR), 'IDEMPOTENCY_KEY_REUSED');
});

test('purchase return: supplier credit note posts journal and takes the goods out of stock; restock can be off', { skip }, async () => {
  const db = await db0();
  const saved = await call(db, 'acc_save_bill', billPayload(), ACTOR); // 10 x 12.50 + 15%
  const bill = (await call(db, 'acc_post_bill', saved.bill.id, 1, ACTOR)).bill;
  const pcn = await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'bill', doc_id: bill.id, expected_version: bill.version, reason: 'damaged on arrival',
    lines: [{ source_line_id: saved.lines[0].id, qty: 4 }] }), ACTOR);
  assert.deepEqual([pcn.note.note_number, money(pcn.note.subtotal), money(pcn.note.tax_amount), money(pcn.note.total_amount)], ['PCN-2026-00001', '50.00', '7.50', '57.50']);
  assert.deepEqual(await journalOf(db, pcn.note.journal_entry_id), ['input_vat:0.00/7.50', 'payables:57.50/0.00', 'purchases:0.00/50.00']);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 6);
  const mv = (await db.query("select qty, unit_cost from inv_stock_movements where reference_type='acc_bill_credit_note'")).rows[0];
  assert.deepEqual([Number(mv.qty), Number(mv.unit_cost)], [4, 12.5]);

  const noRestock = await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'bill', doc_id: bill.id, expected_version: bill.version + 1, restock: false,
    reason: 'price reduction on one unit', lines: [{ source_line_id: saved.lines[0].id, qty: 1 }] }), ACTOR);
  assert.deepEqual([noRestock.note.restocked, Number(noRestock.lines[0].restock_qty)], [false, 0]);
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 6);

  const pdn = await call(db, 'acc_issue_adjustment_note', note({ note_type: 'debit', doc_type: 'bill', doc_id: bill.id, expected_version: bill.version + 2,
    reason: 'freight invoiced later', lines: [{ description: 'Freight', qty: 1, unit_price: 20, tax_rate: 15 }] }), ACTOR);
  assert.deepEqual([pdn.note.note_number, money(pdn.note.total_amount)], ['PDN-2026-00001', '23.00']);
  assert.deepEqual(await journalOf(db, pdn.note.journal_entry_id), ['input_vat:3.00/0.00', 'payables:0.00/23.00', 'purchases:20.00/0.00']);
  const after = await docRow(db, 'acc_bills', bill.id);
  assert.equal(money(after.adjusted_total), money(-57.5 - 14.38 + 23)); // one unit: 12.50 + 1.88 (12.50 x 15% = 1.875 -> 1.88)
  const reg = (await db.query('select total_amount, balance_amount from acc_document_register where native_id=$1', [bill.id])).rows[0];
  assert.deepEqual([money(reg.total_amount), money(reg.balance_amount)], [money(143.75 - 57.5 - 14.38 + 23), money(143.75 - 57.5 - 14.38 + 23)]);
});

test('a purchase return that would make stock negative fails atomically', { skip }, async () => {
  const db = await db0();
  const saved = await call(db, 'acc_save_bill', billPayload(), ACTOR);
  const bill = (await call(db, 'acc_post_bill', saved.bill.id, 1, ACTOR)).bill;
  const inv = await call(db, 'acc_save_invoice', invoicePayload({ warehouse_id: WH, lines: [{ description: 'Panel', qty: 8, unit_price: 20, tax_rate: 15, inv_product_id: PRODUCT }] }), ACTOR);
  await call(db, 'acc_post_invoice', inv.invoice.id, 1, ACTOR); // 2 left
  await rejects(call(db, 'acc_issue_adjustment_note', note({ doc_type: 'bill', doc_id: bill.id, expected_version: bill.version,
    lines: [{ source_line_id: saved.lines[0].id, qty: 3 }] }), ACTOR), 'INSUFFICIENT_STOCK');
  assert.equal(await n(db, 'select count(*) n from acc_adjustment_notes'), 0);
  assert.equal(await n(db, "select count(*) n from acc_journal_entries where source_type like 'bill_%_note'"), 0);
  assert.equal(money((await docRow(db, 'acc_bills', bill.id)).adjusted_total), '0.00');
  assert.equal(await n(db, 'select qty_on_hand n from inv_products'), 2);
});

test('after notes the ledger is balanced and VAT accounts equal document VAT net of notes', { skip }, async () => {
  const db = await db0();
  const { inv, lines, bill } = await stockedSale(db, SALE_LINES);
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version, lines: [{ source_line_id: lines[0].id, qty: 3 }] }), ACTOR);
  await call(db, 'acc_issue_adjustment_note', note({ note_type: 'debit', doc_type: 'invoice', doc_id: inv.id, expected_version: inv.version + 1,
    lines: [{ description: 'Extra', qty: 2, unit_price: '7.5', tax_rate: 15 }] }), ACTOR);
  const billLines = (await db.query('select id from acc_bill_lines where bill_id=$1', [bill])).rows;
  await call(db, 'acc_issue_adjustment_note', note({ doc_type: 'bill', doc_id: bill, expected_version: 2, lines: [{ source_line_id: billLines[0].id, qty: 1 }] }), ACTOR);
  assert.equal(await n(db, `select count(*) n from (select entry_id from acc_journal_lines group by entry_id having sum(debit) <> sum(credit)) x`), 0);
  assert.equal(await n(db, 'select sum(debit) - sum(credit) n from acc_journal_lines'), 0);
  const vat = async name => money(await n(db, `select sum(l.credit - l.debit) n from acc_journal_lines l join acc_chart_of_accounts c on c.id=l.account_id where c.name='${name}'`));
  const docVat = async table => money(await n(db, `select sum(tax_amount + adjusted_tax) n from ${table} where status <> 'Draft'`));
  assert.equal(await vat('output_vat'), await docVat('acc_invoices'));
  assert.equal(await vat('input_vat'), money(-Number(await docVat('acc_bills'))));
  const recv = money(await n(db, "select sum(l.debit - l.credit) n from acc_journal_lines l join acc_chart_of_accounts c on c.id=l.account_id where c.name='receivables'"));
  assert.equal(recv, money(await n(db, "select balance_amount n from acc_document_register where doc_type='sale' and source='native'")));
});
