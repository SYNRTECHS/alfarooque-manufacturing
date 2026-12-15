'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DocumentError, mapDatabaseError, preflightLines, cleanPayload, saveDraft, post, reverse, removeDraft, recordPayment, reversePayment, capabilities, errorResponse } = require('./nativeDocuments');

const fakeSb = (result = { data: { invoice: { id: 'i1' }, lines: [] }, error: null }) => {
  const calls = [];
  /* from(): the voucher check before a payment reversal (assertNotVoucherPayment) finds an ordinary payment row. */
  const from = () => { const q = { select: () => q, eq: () => q, limit: async () => ({ data: [{ id: 'p1' }], error: null }) }; return q; };
  return { calls, from, rpc: async (fn, args) => { calls.push({ fn, args }); return typeof result === 'function' ? result(fn, args) : result; } };
};
const good = { customer_name: 'ACME', lines: [{ description: 'x', qty: 1, unit_price: 10, tax_rate: 15 }] };

test('database error codes map to safe HTTP responses', () => {
  const e = mapDatabaseError({ message: 'ACC:NOT_DRAFT' });
  assert.deepEqual([e.status, e.code], [409, 'NOT_DRAFT']);
  assert.equal(mapDatabaseError({ message: 'ACC:STALE_VERSION' }).status, 409);
  assert.equal(mapDatabaseError({ message: 'ACC:NOTHING_TO_POST' }).status, 422);
  const missing = mapDatabaseError({ message: 'ACC:POSTING_ACCOUNT_MISSING:input_vat' });
  assert.deepEqual([missing.status, missing.code], [409, 'POSTING_ACCOUNT_MISSING']);
  assert.match(missing.message, /input_vat/);
  assert.equal(mapDatabaseError({ message: 'ACC:POSTING_DISABLED' }).status, 403);
  assert.equal(mapDatabaseError({ message: 'invalid input syntax for type date: "x"' }).status, 400);
  assert.equal(mapDatabaseError({ message: 'connection to server at 10.0.0.1 failed' }), null);
});

test('preflight rejects bad lines before the database is called', () => {
  assert.throws(() => preflightLines([]), DocumentError);
  assert.throws(() => preflightLines([{ qty: 0, unit_price: 1 }]), /Line 1/);
  assert.throws(() => preflightLines([{ qty: 1, unit_price: '1.00001' }]), /Unit price allows at most 4 decimal places/);
  assert.throws(() => preflightLines([{ qty: 1, unit_price: 1, discount_pct: 150 }]), /100/);
  assert.doesNotThrow(() => preflightLines([{ qty: 1, unit_price: 1, tax_code_id: 'abc' }]));
});

test('a client cannot inject status, totals, number, creator or source', () => {
  const payload = cleanPayload('invoice', { ...good, status: 'Paid', invoice_number: 'INV-1', total_amount: 1, subtotal: 1, tax_amount: 1, created_by: 'someone', source: 'smartlife', version: 99, issued_at: 'x' });
  for (const key of ['status', 'invoice_number', 'total_amount', 'subtotal', 'tax_amount', 'created_by', 'source', 'version', 'issued_at']) assert.equal(key in payload, false, key);
  assert.equal(payload.customer_name, 'ACME');
  assert.equal(payload.lines.length, 1);
});

test('saveDraft sends the actor and idempotency key to the database function', async () => {
  const sb = fakeSb();
  await saveDraft(sb, 'invoice', good, 'user-1', { headerKey: 'abc-123' });
  assert.equal(sb.calls[0].fn, 'acc_save_invoice');
  assert.equal(sb.calls[0].args.p_actor, 'user-1');
  assert.equal(sb.calls[0].args.p_payload.idempotency_key, 'abc-123');
  const update = fakeSb();
  await saveDraft(update, 'bill', { vendor_name: 'V', expected_version: 3, lines: good.lines }, 'u', { id: 'b1' });
  assert.equal(update.calls[0].fn, 'acc_save_bill');
  assert.deepEqual([update.calls[0].args.p_payload.id, update.calls[0].args.p_payload.expected_version], ['b1', 3]);
});

test('saveDraft rejects a missing party and bad lines without calling the database', async () => {
  const sb = fakeSb();
  await assert.rejects(saveDraft(sb, 'invoice', { lines: good.lines }, 'u'), e => e.status === 400);
  await assert.rejects(saveDraft(sb, 'bill', { customer_name: 'wrong field', lines: good.lines }, 'u'), e => e.status === 400);
  await assert.rejects(saveDraft(sb, 'invoice', { customer_name: 'A', lines: [{ description: 'x', qty: 0, unit_price: 1 }] }, 'u'), e => e.status === 400);
  assert.equal(sb.calls.length, 0);
});

test('post / reverse / delete / payments pass a numeric version or null and the actor', async () => {
  const sb = fakeSb();
  await post(sb, 'invoice', 'i1', '4', 'u1');
  await post(sb, 'bill', 'b1', 'not-a-number', 'u1');
  await reverse(sb, 'invoice', 'i1', 'returned', 5, 'u1');
  await removeDraft(sb, 'bill', 'b1', 'u1');
  await recordPayment(sb, 'bill', 'b1', { amount: '10.00', account_key: 'cash', status: 'Paid' }, 'u1', 'pay-key');
  await reversePayment(sb, 'p1', 'bank error', 'u1');
  assert.deepEqual(sb.calls.map(c => c.fn), ['acc_post_invoice', 'acc_post_bill', 'acc_reverse_invoice', 'acc_delete_draft_bill', 'acc_record_payment', 'acc_reverse_payment']);
  assert.equal(sb.calls[0].args.p_expected_version, 4);
  assert.equal(sb.calls[1].args.p_expected_version, null);
  assert.equal(sb.calls[2].args.p_reason, 'returned');
  assert.deepEqual(sb.calls[4].args.p_payload, { doc_type: 'bill', doc_id: 'b1', amount: '10.00', payment_date: undefined, account_key: 'cash', reference: undefined, bank_account_id: undefined, idempotency_key: 'pay-key' });
});

test('capabilities need the gate AND every required posting account', async () => {
  const sb = (settings, keys) => ({ from: table => ({
    select: () => table === 'acc_settings'
      ? { limit: () => ({ maybeSingle: async () => ({ data: settings }) }) }
      : Promise.resolve({ data: keys.map(key => ({ key })) }) }) });
  const all = ['sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'cash', 'bank'];
  assert.deepEqual(await capabilities(sb({ native_bill_posting_enabled: true }, all)), { invoicePosting: false, billPosting: true, accountsMapped: true, cutoverDate: null });
  assert.equal((await capabilities(sb({ native_bill_posting_enabled: true }, all.slice(1)))).billPosting, false);
  assert.equal((await capabilities(sb(null, all))).billPosting, false, 'no settings row = drafts only');
});

test('database failures are mapped; unknown ones return a generic message without internals', async () => {
  const known = fakeSb({ data: null, error: { message: 'ACC:HAS_PAYMENTS' } });
  await assert.rejects(post(known, 'invoice', 'i', 1, 'u'), e => e.status === 409 && e.code === 'HAS_PAYMENTS');
  const unknown = fakeSb({ data: null, error: { message: 'password authentication failed for user "postgres" at 10.1.2.3' } });
  const log = console.error; console.error = () => {};
  try { await assert.rejects(post(unknown, 'invoice', 'i', 1, 'u'), e => e.status === 500 && !/password|10\.1/.test(e.message)); }
  finally { console.error = log; }
});

test('errorResponse renders DocumentError as JSON with its status and hides unexpected errors', () => {
  const json = (body, status = 200) => ({ body, status });
  assert.deepEqual(errorResponse(json, new DocumentError(409, 'NOT_DRAFT', 'nope')), { body: { error: 'nope', code: 'NOT_DRAFT' }, status: 409 });
  const log = console.error; console.error = () => {};
  try { assert.deepEqual(errorResponse(json, new Error('secret stack')), { body: { error: 'Could not complete the request.' }, status: 500 }); }
  finally { console.error = log; }
});
