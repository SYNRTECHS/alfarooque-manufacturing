'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DocumentError, mapDatabaseError, preflightLines, cleanPayload, saveDraft, issue, cancel, removeDraft, errorResponse } = require('./nativeDocuments');

const fakeSb = (result = { data: { invoice: { id: 'i1' }, lines: [] }, error: null }) => {
  const calls = [];
  return { calls, rpc: async (fn, args) => { calls.push({ fn, args }); return typeof result === 'function' ? result(fn, args) : result; } };
};
const good = { customer_name: 'ACME', lines: [{ description: 'x', qty: 1, unit_price: 10, tax_rate: 15 }] };

test('database error codes map to safe HTTP responses', () => {
  const e = mapDatabaseError({ message: 'ACC:NOT_DRAFT' });
  assert.deepEqual([e.status, e.code], [409, 'NOT_DRAFT']);
  assert.equal(mapDatabaseError({ message: 'ACC:STALE_VERSION' }).status, 409);
  assert.equal(mapDatabaseError({ message: 'ACC:NOTHING_TO_ISSUE' }).status, 422);
  assert.equal(mapDatabaseError({ message: 'invalid input syntax for type date: "x"' }).status, 400);
  assert.equal(mapDatabaseError({ message: 'connection to server at 10.0.0.1 failed' }), null);
});

test('preflight rejects bad lines before the database is called', () => {
  assert.throws(() => preflightLines([]), DocumentError);
  assert.throws(() => preflightLines([{ qty: 0, unit_price: 1 }]), /Line 1/);
  assert.throws(() => preflightLines([{ qty: 1, unit_price: '1.00001' }]), /at most 4 decimals/);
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

test('issue / cancel / delete pass a numeric version or null and the actor', async () => {
  const sb = fakeSb();
  await issue(sb, 'invoice', 'i1', '4', 'u1');
  await issue(sb, 'bill', 'b1', 'not-a-number', 'u1');
  await cancel(sb, 'invoice', 'i1', 'duplicate', 5, 'u1');
  await removeDraft(sb, 'bill', 'b1', 'u1');
  assert.deepEqual(sb.calls.map(c => c.fn), ['acc_issue_invoice', 'acc_issue_bill', 'acc_cancel_invoice', 'acc_delete_draft_bill']);
  assert.equal(sb.calls[0].args.p_expected_version, 4);
  assert.equal(sb.calls[1].args.p_expected_version, null);
  assert.equal(sb.calls[2].args.p_reason, 'duplicate');
});

test('database failures are mapped; unknown ones return a generic message without internals', async () => {
  const known = fakeSb({ data: null, error: { message: 'ACC:HAS_PAYMENTS' } });
  await assert.rejects(issue(known, 'invoice', 'i', 1, 'u'), e => e.status === 409 && e.code === 'HAS_PAYMENTS');
  const unknown = fakeSb({ data: null, error: { message: 'password authentication failed for user "postgres" at 10.1.2.3' } });
  const log = console.error; console.error = () => {};
  try { await assert.rejects(issue(unknown, 'invoice', 'i', 1, 'u'), e => e.status === 500 && !/password|10\.1/.test(e.message)); }
  finally { console.error = log; }
});

test('errorResponse renders DocumentError as JSON with its status and hides unexpected errors', () => {
  const json = (body, status = 200) => ({ body, status });
  assert.deepEqual(errorResponse(json, new DocumentError(409, 'NOT_DRAFT', 'nope')), { body: { error: 'nope', code: 'NOT_DRAFT' }, status: 409 });
  const log = console.error; console.error = () => {};
  try { assert.deepEqual(errorResponse(json, new Error('secret stack')), { body: { error: 'Could not complete the request.' }, status: 500 }); }
  finally { console.error = log; }
});
