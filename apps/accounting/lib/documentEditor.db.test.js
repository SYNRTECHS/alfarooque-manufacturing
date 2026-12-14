'use strict';

/* The payload of the full-page editor, sent through the real server path (lib/nativeDocuments.saveDraft) into a
   disposable in-process Postgres (PGlite) that carries the native-document migration. Nothing touches Supabase. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeDocument } = require('./documentMath');
const { saveDraft } = require('./nativeDocuments');
const { emptyLine, editorPayload } = require('./documentEditorPayload');
const { PGlite, freshDb, call, money, ACTOR } = require('./nativeDbTestkit');

/* Stand-in for the Supabase client: rpc() runs the same database function with the same arguments. */
const client = db => ({
  rpc: async (fn, args) => {
    try { return { data: await call(db, fn, ...Object.values(args)), error: null }; }
    catch (error) { return { data: null, error }; }
  },
});

const SALE_FORM = {
  customer_name: 'شركة الاختبار المحدودة', customer_email: '', customer_vat_number: '', customer_address: 'Jeddah, SA', customer_city: 'Jeddah',
  invoice_date: '2026-12-14', due_date: '2027-01-13', currency: 'SAR', notes: 'Payment within 30 days', warehouse_id: '',
};
const LINES = [
  { ...emptyLine(), description: 'باب خشب', qty: '2', unit_price: '1430', discount_pct: '5', tax_rate: 15, unit: 'حبة' },
  { ...emptyLine(), description: 'Installation', qty: 1, unit_price: '299.30', tax_rate: '15' },
  emptyLine(),
];

test('new sales invoice from the full page: one draft, exact totals, unpaid, unfinished row left out', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const body = editorPayload(SALE_FORM, LINES);
  assert.equal(body.lines.length, 2);
  const saved = await saveDraft(client(db), 'invoice', body, ACTOR, { headerKey: 'editor-key-1' });
  const expected = computeDocument(body.lines).totals;
  assert.deepEqual([saved.invoice.status, saved.invoice.invoice_number, saved.invoice.customer_name, saved.invoice.customer_address], ['Draft', null, SALE_FORM.customer_name, 'Jeddah, SA']);
  assert.deepEqual([money(saved.invoice.subtotal), money(saved.invoice.tax_amount), money(saved.invoice.total_amount)], [expected.subtotal, expected.tax, expected.total]);
  assert.equal(String(saved.invoice.due_date).slice(0, 10), '2027-01-13');
  assert.equal(Number(saved.invoice.amount_paid || 0), 0);
  assert.equal(saved.lines.length, 2);
  /* A second click with the same key returns the same draft. */
  const again = await saveDraft(client(db), 'invoice', body, ACTOR, { headerKey: 'editor-key-1' });
  assert.deepEqual([again.replayed, again.invoice.id], [true, saved.invoice.id]);
  assert.equal(Number((await db.query('select count(*) n from acc_invoices')).rows[0].n), 1);
});

test('editing the draft from the full page: empty optional fields are accepted and the version moves on', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const first = await saveDraft(client(db), 'invoice', editorPayload(SALE_FORM, LINES), ACTOR, { headerKey: 'editor-key-2' });
  const form = { ...SALE_FORM, customer_email: '', customer_address: '', due_date: '', notes: '', project_id: '', warehouse_id: '', expected_version: first.invoice.version };
  const lines = [{ ...emptyLine(), description: 'باب خشب', qty: 3, unit_price: 1430, tax_rate: 15 }];
  const saved = await saveDraft(client(db), 'invoice', editorPayload(form, lines), ACTOR, { id: first.invoice.id });
  assert.deepEqual([saved.invoice.id, saved.invoice.version, saved.invoice.status, saved.lines.length], [first.invoice.id, first.invoice.version + 1, 'Draft', 1]);
  assert.equal(money(saved.invoice.total_amount), computeDocument(lines).totals.total);
  /* A stale page (old version) is refused. */
  await assert.rejects(saveDraft(client(db), 'invoice', editorPayload(form, lines), ACTOR, { id: first.invoice.id }), e => e.status === 409);
});

test('new purchase invoice from the full page: expense-only bill for a typed supplier', { skip: !PGlite }, async () => {
  const db = await freshDb();
  const form = { vendor_name: 'New Supplier Est.', vendor_email: '', vendor_vat_number: '', vendor_address: '', bill_date: '2026-12-14', due_date: '', currency: 'SAR', notes: '', destination_type: '' };
  const lines = [{ ...emptyLine(), description: 'Office rent', qty: 1, unit_price: '5000', tax_rate: 15 }, emptyLine()];
  const saved = await saveDraft(client(db), 'bill', editorPayload(form, lines), ACTOR, { headerKey: 'editor-key-3' });
  assert.deepEqual([saved.bill.status, saved.bill.vendor_name, money(saved.bill.total_amount), saved.lines.length], ['Draft', 'New Supplier Est.', '5750.00', 1]);
});

test('the page cannot save without a party or without a priced line', { skip: !PGlite }, async () => {
  const db = await freshDb();
  await assert.rejects(saveDraft(client(db), 'invoice', editorPayload({ ...SALE_FORM, customer_name: ' ' }, LINES), ACTOR, {}), e => e.status === 400);
  await assert.rejects(saveDraft(client(db), 'invoice', editorPayload(SALE_FORM, [emptyLine()]), ACTOR, {}), e => e.status === 400);
  assert.equal(Number((await db.query('select count(*) n from acc_invoices')).rows[0].n), 0);
});
