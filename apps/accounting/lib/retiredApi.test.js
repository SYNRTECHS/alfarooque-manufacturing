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

/* /api/payments now serves payment vouchers (v25). The old handlers wrote acc_payments directly; the new files are thin
   bindings to lib/vouchersRoutes.js, and every change goes through a database function (RPC), never a table write. */
test('/api/payments: every route file binds to the voucher handlers and has no database access of its own; changes are RPC only', () => {
  const files = walk('app/api/payments');
  assert.ok(files.length >= 10, 'the payment voucher routes exist');
  for (const file of files) {
    const source = read(file);
    const methods = exportsOf(source);
    assert.ok(Object.keys(methods).length >= 1, `${file} exports its methods`);
    for (const [method, bound] of Object.entries(methods)) assert.equal(bound, `handlers.${method}`, `${file} ${method}`);
    assert.ok(source.includes("createVoucherRoutes('payment')"), `${file} serves payment vouchers`);
    assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(|supabase/i, `${file} has no database access of its own`);
  }
  assert.equal(exportsOf(read('app/api/payments/[id]/route.js')).PUT, undefined, 'a voucher has no PUT');
  /* The voucher store reads tables but writes only through the v25 functions. */
  const store = read('lib/vouchersStore.js');
  for (const statement of store.split(';')) {
    assert.doesNotMatch(statement, /\.from\([^)]*\)[\s\S]*\.(update|delete|insert|upsert)\s*\(/, 'lib/vouchersStore.js writes no table directly');
  }
});

test('/api/banking/transactions: the legacy bank-transaction route answers 410 itself and cannot reach the database', () => {
  const source = read('app/api/banking/transactions/route.js');
  const methods = exportsOf(source);
  assert.deepEqual(Object.keys(methods).sort(), ['GET', 'POST']);
  for (const [method, bound] of Object.entries(methods)) assert.equal(bound, 'retired', `transactions ${method}`);
  assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(|supabase/i);
});

/* /api/journal-entries now serves manual journal entries (v25). An entry still cannot be written by hand: the route
   files are thin bindings to lib/vouchersRoutes.js and every change is a database function (acc_save_voucher,
   acc_post_voucher, acc_reverse_voucher, acc_delete_draft_voucher). A posted entry is never edited or deleted. */
test('/api/journal-entries: every route file binds to the journal handlers, has no database access, and no file writes the ledger tables directly', () => {
  const files = walk('app/api/journal-entries');
  assert.ok(files.length >= 7, 'the journal routes exist');
  for (const file of files) {
    const source = read(file);
    const methods = exportsOf(source);
    assert.ok(Object.keys(methods).length >= 1, `${file} exports its methods`);
    /* The ledger-core routes (v32: the full entry view, approval, recurring templates) bind lib/ledgerCoreRoutes.js the
       same way; they write only through acc_ledger_* / acc_recurring_* functions, which create drafts via acc_save_voucher. */
    const ledgerCore = source.includes('createLedgerRoutes()');
    for (const [method, bound] of Object.entries(methods)) assert.equal(bound, `${ledgerCore ? 'routes' : 'handlers'}.${method}`, `${file} ${method}`);
    assert.ok(ledgerCore || source.includes("createVoucherRoutes('journal')"), `${file} serves manual journals`);
    assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(|supabase/i, `${file} has no database access of its own`);
  }
  assert.equal(exportsOf(read('app/api/journal-entries/[id]/route.js')).PUT, undefined);
  const offenders = [];
  for (const file of [...walk('app'), ...walk('lib')]) {
    if (/\.test\.js$|Testkit\.js$/.test(file)) continue;
    for (const statement of read(file).split(';')) {
      if (/\.from\(\s*['"`]acc_journal_(entries|lines)['"`]\s*\)/.test(statement) && /\.(update|delete|insert|upsert)\s*\(/.test(statement)) offenders.push(file);
    }
  }
  assert.deepEqual([...new Set(offenders)], [], 'no server file writes acc_journal_entries or acc_journal_lines');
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
  assert.deepEqual([...writers].sort(), ['acc_apply_credit', 'acc_record_payment', 'acc_record_refund', 'acc_record_source_settlement', 'acc_reverse_payment', 'acc_set_voucher_payment_method']);   // the last one (v47) only names the payment method of a DRAFT voucher; it records no payment
});

/* The voucher functions (v25) the server calls are exactly these: five change a voucher, two its files, one a cash or
   bank account, and the rest only read (acc_report_voucher_vat: the VAT check of Books Reports). A new one must be a deliberate addition to this list.
   v43 adds acc_approve_voucher (approves a draft) and acc_voucher_approval_gate (read-only; asked before a voucher is posted). */
test('the voucher functions the server calls are exactly the known ones', () => {
  const called = new Set();
  for (const file of [...walk('app'), ...walk('lib')]) {
    if (/\.test\.js$|Testkit\.js$/.test(file)) continue;
    /* acc_source_vouchers is the imported SmartLife voucher list (read-only, v19), not a v25 object. acc_voucher_audit is the
       append-only audit TABLE, read by the audit history page (lib/auditLog.js); it is not a function the server calls.
       acc_voucher_payment_methods is the TABLE that keeps the payment method of a voucher (v47), likewise not a function. */
    for (const m of read(file).matchAll(/['"`](acc_(?!source_|voucher_audit['"`]|voucher_payment_methods['"`])[a-z_]*(?:voucher|money_account)[a-z_]*)['"`]/g)) called.add(m[1]);
  }
  assert.deepEqual([...called].sort(), [
    'acc_allocate_voucher', 'acc_approve_voucher', 'acc_delete_draft_voucher', 'acc_money_account_balances', 'acc_money_accounts', 'acc_post_voucher',
    'acc_report_voucher_vat', 'acc_reverse_voucher', 'acc_save_money_account', 'acc_save_voucher', 'acc_set_voucher_payment_method', 'acc_voucher_approval_gate', 'acc_voucher_attachment_add', 'acc_voucher_attachment_content',
    'acc_voucher_attachment_delete', 'acc_voucher_blockers', 'acc_voucher_doc', 'acc_voucher_open_documents', 'acc_voucher_register',
    'acc_vouchers',
  ]);
});
