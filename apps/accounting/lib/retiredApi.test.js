'use strict';

/* A posted payment or settlement changes in one way only: reversal through the database function. These checks keep
   it so in the source: the retired /api/payments handlers answer 410 themselves (not only middleware.js), and no
   server file writes acc_payments or acc_payment_allocations directly. The same routes are probed over HTTP, with and
   without the header that skips the middleware, by the isolated harness settlement-vouchers-check.js. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { retired, RETIRED_MESSAGE } = require('./retiredApi');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
function walk(dir, out = []) {
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.next')) continue;
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(file, out);
    else if (/\.js$/.test(entry.name)) out.push(file);
  }
  return out;
}
/* The HTTP methods a route file exports, and what each one is bound to. */
function exportsOf(source) {
  const found = {};
  for (const m of source.matchAll(/export\s+const\s+(GET|POST|PUT|PATCH|DELETE)\s*=\s*([A-Za-z0-9_.]+)\s*;/g)) found[m[1]] = m[2];
  for (const m of source.matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\s*\(/g)) found[m[1]] = 'function';
  return found;
}

test('the retired answer: 410, JSON, the same message the middleware gives, and no database is touched', async () => {
  const response = retired();
  assert.equal(response.status, 410);
  assert.match(response.headers.get('content-type'), /application\/json/);
  assert.deepEqual(await response.json(), { error: RETIRED_MESSAGE });
  assert.ok(read('middleware.js').includes(RETIRED_MESSAGE), 'middleware.js answers with the same words');
});

test('/api/payments: every method of both route files is the retired answer and neither file can reach the database', () => {
  for (const file of ['app/api/payments/route.js', 'app/api/payments/[id]/route.js']) {
    const source = read(file);
    const methods = exportsOf(source);
    assert.ok(Object.keys(methods).length >= 2, `${file} exports its methods`);
    for (const [method, bound] of Object.entries(methods)) assert.equal(bound, 'retired', `${file} ${method}`);
    assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(|supabase/i, `${file} has no database access`);
  }
  const single = exportsOf(read('app/api/payments/[id]/route.js'));
  for (const method of ['GET', 'PATCH', 'PUT', 'DELETE']) assert.equal(single[method], 'retired', `payments/[id] ${method}`);
  assert.equal(exportsOf(read('app/api/payments/route.js')).POST, 'retired');
});

test('/api/journal-entries: an entry cannot be created, edited, voided or deleted by hand', () => {
  const single = exportsOf(read('app/api/journal-entries/[id]/route.js'));
  for (const method of ['PATCH', 'PUT', 'DELETE']) assert.equal(single[method], 'retired', `journal-entries/[id] ${method}`);
  assert.equal(exportsOf(read('app/api/journal-entries/route.js')).POST, 'retired');
  for (const file of ['app/api/journal-entries/route.js', 'app/api/journal-entries/[id]/route.js']) {
    assert.doesNotMatch(read(file), /\.(update|delete|insert|upsert)\(/, `${file} writes nothing`);
  }
});

test('no server file writes a payment or an allocation directly: only the database functions do', () => {
  const offenders = [];
  for (const file of [...walk('app'), ...walk('lib')]) {
    if (/\.test\.js$|Testkit\.js$/.test(file)) continue;
    /* One statement at a time, so a read of acc_payments followed by an unrelated write elsewhere is not a match. */
    for (const statement of read(file).split(';')) {
      if (/\.from\(\s*['"`]acc_payment(s|_allocations)['"`]\s*\)/.test(statement) && /\.(update|delete|insert|upsert)\s*\(/.test(statement)) offenders.push(file);
    }
  }
  assert.deepEqual([...new Set(offenders)], []);
});

/* Four functions record (payment, refund, credit application, settlement) and one changes a recorded row (reversal).
   Functions that only read (reports, acc_source_settlement_info) carry no such verb and are not counted. A new
   writing function must be a deliberate addition to this list. */
test('the payment-writing functions the server calls are exactly the known ones: reversal is the only one that changes a recorded payment', () => {
  const writers = new Set();
  for (const file of [...walk('app'), ...walk('lib')]) {
    if (/\.test\.js$|Testkit\.js$/.test(file)) continue;
    for (const m of read(file).matchAll(/['"`](acc_(?:record|reverse|apply|delete|remove|update|edit|amend|change|set|void|cancel)_[a-z_]*(?:payment|refund|credit|settlement)[a-z_]*)['"`]/g)) writers.add(m[1]);
  }
  assert.deepEqual([...writers].sort(), ['acc_apply_credit', 'acc_record_payment', 'acc_record_refund', 'acc_record_source_settlement', 'acc_reverse_payment']);
});
