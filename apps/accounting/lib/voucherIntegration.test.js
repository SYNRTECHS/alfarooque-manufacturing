'use strict';

/* Step 7 of the voucher design, without a database: the existing screens and reports that now meet vouchers.
     - a payment row of a voucher carries a link to it (native documents and imported settlements), and the screens show
       that link instead of Reverse;
     - the statement carries the party's advances on account beside the documents balance;
     - the VAT check counts the input VAT of expense vouchers on the input side;
     - the new entry kinds have labels in both languages. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { payments } = require('./nativeDocuments');
const { settlementInfo } = require('./sourceSettlements');
const statementStore = require('./partyStatementStore');
const R = require('./bookReports');
const { reportTable } = require('./bookReportTables');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const INV = '11111111-1111-4111-8111-111111111111';
const PAY1 = '22222222-2222-4222-8222-222222222222';
const PAY2 = '33333333-3333-4333-8333-333333333333';
const VOUCHER = '44444444-4444-4444-8444-444444444444';

/* A client whose tables answer from a script; every query is recorded. */
function scripted(tables, { failOn = null, rpc = async () => ({ data: null, error: null }) } = {}) {
  const asked = [];
  return {
    asked,
    rpc,
    from(table) {
      const q = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) q[m] = () => q;
      q.then = (res, rej) => {
        asked.push(table);
        if (failOn === table) return Promise.resolve({ data: null, error: { message: 'boom' } }).then(res, rej);
        return Promise.resolve({ data: tables[table] || [], error: null }).then(res, rej);
      };
      return q;
    },
  };
}

test('native document payments: a voucher payment carries its voucher link; an ordinary payment none; a failed voucher lookup gives no links, not an error', async () => {
  const tables = {
    acc_payment_allocations: [{ payment_id: PAY1, amount: '300.00', created_at: '1' }, { payment_id: PAY2, amount: '45.00', created_at: '2' }],
    acc_payments: [{ id: PAY1, payment_number: 'RCPT-2026-0001', voucher_id: VOUCHER, journal_entry_id: 'j' }, { id: PAY2, payment_number: 'RCPT-2026-0002', voucher_id: null, journal_entry_id: 'k' }],
    acc_vouchers: [{ id: VOUCHER, kind: 'receipt', voucher_number: 'RCPT-2026-0001' }],
  };
  const rows = await payments(scripted(tables), 'invoice', INV);
  assert.deepEqual(rows.map(r => [r.id, r.allocated, r.voucher && r.voucher.href]), [[PAY1, '300.00', `/receipts/${VOUCHER}`], [PAY2, '45.00', null]]);
  assert.deepEqual(rows[0].voucher, { id: VOUCHER, kind: 'receipt', number: 'RCPT-2026-0001', href: `/receipts/${VOUCHER}` });
  const quiet = console.error; console.error = () => {};
  try {
    const noLinks = await payments(scripted(tables, { failOn: 'acc_vouchers' }), 'invoice', INV);
    assert.deepEqual(noLinks.map(r => r.voucher), [null, null]);
  } finally { console.error = quiet; }
});

test('imported document settlements: a voucher settlement carries its voucher link; the lookup failing leaves the settlements unchanged', async () => {
  const state = { external_id: '501', settlements: [{ id: PAY1, payment_number: 'RCPT-2026-0001', amount: 400, payment_date: '2026-12-05' }, { id: PAY2, payment_number: 'RCPT-2026-0003', amount: 10 }],
    can_settle: true, open_amount: 0, source_balance_amount: 410 };
  const rpc = async () => ({ data: state, error: null });
  const tables = { acc_payments: [{ id: PAY1, voucher_id: VOUCHER }, { id: PAY2, voucher_id: null }], acc_vouchers: [{ id: VOUCHER, kind: 'receipt', voucher_number: 'RCPT-2026-0001' }] };
  const info = await settlementInfo(scripted(tables, { rpc }), 'invoice', '501');
  assert.deepEqual(info.settlements.map(s => s.voucher && s.voucher.href), [`/receipts/${VOUCHER}`, null]);
  const quiet = console.error; console.error = () => {};
  try {
    const plain = await settlementInfo(scripted(tables, { rpc, failOn: 'acc_payments' }), 'invoice', '501');
    assert.deepEqual(plain.settlements.map(s => s.voucher), [undefined, undefined]);
    assert.equal(plain.settlements.length, 2);
  } finally { console.error = quiet; }
});

test('the document screens link to the voucher instead of offering Reverse on a voucher payment', () => {
  const detail = read('components/NativeDocumentDetail.js');
  assert.match(detail, /\{!p\.voucher && !p\.reversed_at && \(p\.journal_entry_id \|\| p\.purpose === 'credit_applied'\) && perm\.payment && <GlassButton[^>]*onClick=\{\(\) => reversePay\(p\)\}/);
  assert.match(detail, /p\.voucher && \(p\.voucher\.href/);
  const register = read('components/DocumentRegisterList.js');
  assert.match(register, /\{!s\.voucher && !s\.reversed && info\.permissions\?\.reverse/);
  assert.match(register, /s\.voucher && s\.voucher\.href/);
});

test('statement: advances on account beside the documents balance, net = documents - advances; unreadable advances are said, never zero', async () => {
  const calls = [];
  const sb = { rpc: async (fn, args) => {
    calls.push([fn, args]);
    if (fn === 'acc_party_statement') return { data: { found: true, current_balance: '45.00', closing_balance: '45.00', lines: [] }, error: null };
    return { data: { side: 'customer', total: '300.00', vouchers: [{ voucher_id: VOUCHER, kind: 'receipt', voucher_number: 'RCPT-1', unallocated: '300.00' }] }, error: null };
  } };
  const s = await statementStore.statement(sb, 'customer', { party: 'Acme Trading' });
  assert.deepEqual(s.advances, { available: true, total: 300, vouchers: [{ voucher_id: VOUCHER, kind: 'receipt', voucher_number: 'RCPT-1', unallocated: '300.00' }], documents_balance: 45, net_balance: -255 });
  assert.deepEqual(calls[1], ['acc_party_advances', { p_side: 'customer', p_party: 'Acme Trading' }]);
  const quiet = console.error; console.error = () => {};
  try {
    const broken = { rpc: async fn => (fn === 'acc_party_statement' ? { data: { found: true, current_balance: 1, lines: [] }, error: null } : { data: null, error: { message: 'boom' } }) };
    assert.deepEqual((await statementStore.statement(broken, 'supplier', { party: 'X' })).advances, { available: false });
  } finally { console.error = quiet; }
  const page = read('components/PartyStatement.js');
  assert.match(page, /s\.advances && s\.advances\.available === false/);
  assert.match(page, /data-advances="yes"/);
});

test('VAT check: the input VAT of expense vouchers joins the input side, by account or, with one shared account, by what posted it', () => {
  const base = { available: true, date_from: '2026-12-01', date_to: '2026-12-31', counted_from: '2026-12-01', cutover_date: '2026-12-01',
    documents: { output_vat: 45, input_vat: 15, output_rows: 1, input_rows: 1, output_net: 300, input_net: 100 } };
  const expenses = { available: true, documents: { input_vat: 15.08, input_net: 100.5, input_rows: 1 }, ledger: { input_account_movement: 15.08 } };
  /* Separate accounts: the input account moved 15 (bill) + 15.08 (expense); the expense entry is no longer "other". */
  const split = R.buildVatCheck({ ...base, same_account: false, ledger: { output_account_movement: 45, input_account_movement: 30.08, output_from_sales_documents: 45,
    input_from_purchase_documents: 15, other_entries: 1, other_entries_net_credit: -15.08, by_source: [{ kind: 'bill', debit: 15, credit: 0, entries: 1 }, { kind: 'expense', debit: 15.08, credit: 0, entries: 1 }] } }, expenses);
  assert.deepEqual([split.input.documents, split.input.ledger, split.input.difference, split.input.rows, split.other_entries.count, split.other_entries.net_credit, split.agrees],
    [30.08, 30.08, 0, 2, 0, 0, true]);
  /* One shared account: the input side is the bills' entries plus the expenses' entries. */
  const shared = R.buildVatCheck({ ...base, same_account: true, ledger: { output_account_movement: 14.92, input_account_movement: -14.92, output_from_sales_documents: 45,
    input_from_purchase_documents: 15, other_entries: 1, other_entries_net_credit: -15.08, by_source: [{ kind: 'expense', debit: 15.08, credit: 0, entries: 1 }] } }, expenses);
  assert.deepEqual([shared.input.ledger, shared.net.documents, shared.net.ledger, shared.agrees], [30.08, 14.92, 14.92, true]);
  assert.match(reportTable('vat-check', shared, 'en').notes.join(' '), /expense voucher/);
  /* Without the expenses part the check is the documents alone and says so. */
  const without = R.buildVatCheck({ ...base, same_account: false, ledger: { output_account_movement: 45, input_account_movement: 15 } }, { available: false, reason: 'EXPENSES_NOT_READ' });
  assert.deepEqual([without.input.documents, without.expenses.available], [15, false]);
  assert.match(reportTable('vat-check', without, 'en').warnings.join(' '), /could not be read/);
});

test('the voucher entry kinds have labels in both languages', () => {
  for (const kind of ['expense', 'expense_reversal', 'transfer', 'transfer_reversal', 'manual_journal', 'manual_journal_reversal', 'payment', 'payment_reversal']) {
    assert.notEqual(R.entryKindLabel(kind, 'en'), kind, kind);
    assert.match(R.entryKindLabel(kind, 'ar'), /[؀-ۿ]/, kind);
  }
});

/* ── Review of steps 4-7 ───────────────────────────────────────────────────────────────────────────────────────── */

const books = require('./bookReportsStore');
const vstore = require('./vouchersStore');
const helper = require('./voucherEditorPayload');
const { createVoucherRoutes } = require('./vouchersRoutes');

/* A client for vatCheck: the v23 check answers; the expense part fails with `voucherError`; acc_vouchers exists or not. */
function vatSb({ voucherError, vouchersTable = true }) {
  return {
    rpc: async fn => {
      if (fn === 'acc_report_vat_check') return { data: { available: true, date_from: '2026-12-01', date_to: '2026-12-31', counted_from: '2026-12-01', cutover_date: '2026-12-01',
        same_account: false, documents: { output_vat: 0, input_vat: 0 }, ledger: { output_account_movement: 0, input_account_movement: 0 } }, error: null };
      if (fn === 'acc_report_voucher_vat') return { data: null, error: voucherError };
      return { data: null, error: null };
    },
    from(table) {
      const q = {}; for (const m of ['select', 'eq', 'order', 'limit']) q[m] = () => q;
      q.then = (res, rej) => Promise.resolve(table === 'acc_vouchers' && !vouchersTable
        ? { data: null, error: { code: '42P01', message: 'relation "acc_vouchers" does not exist' } } : { data: [], error: null }).then(res, rej);
      return q;
    },
  };
}

test('review 1: a failing expense-VAT call is "not read" (a warning), never a zero; only a database without acc_vouchers is "not installed"', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    for (const error of [{ code: '42883', message: 'function acc_document_paid(text, uuid) does not exist' }, { code: 'PGRST202', message: 'Could not find the function in the schema cache' }, { message: 'timeout' }]) {
      const v = await books.vatCheck(vatSb({ voucherError: error }), { from: '2026-12-01', to: '2026-12-31' });
      assert.deepEqual([v.expenses.available, v.expenses.reason], [false, 'EXPENSES_NOT_READ'], error.message);
      assert.match(reportTable('vat-check', v, 'en').warnings.join(' '), /could not be read/);
    }
    const absent = await books.vatCheck(vatSb({ voucherError: { code: '42883', message: 'function acc_report_voucher_vat(date, date) does not exist' }, vouchersTable: false }), { from: '2026-12-01', to: '2026-12-31' });
    assert.deepEqual([absent.expenses.available, absent.expenses.installed, absent.expenses.reason], [false, false, 'VOUCHERS_NOT_INSTALLED']);
    const table = reportTable('vat-check', absent, 'en');
    assert.doesNotMatch(table.warnings.join(' '), /could not be read/);
    assert.match(table.notes.join(' '), /not installed/);
  } finally { console.error = quiet; }
});

test('review a: expense VAT is counted once per side, and an unavailable expense part leaves the check exactly as it was before vouchers', () => {
  const base = { available: true, date_from: '2026-12-01', date_to: '2026-12-31', counted_from: '2026-12-01', cutover_date: '2026-12-01',
    documents: { output_vat: 45, input_vat: 15, output_rows: 1, input_rows: 1 } };
  const ledger = { output_account_movement: 14.92, input_account_movement: -14.92, output_from_sales_documents: 45, input_from_purchase_documents: 15, other_entries: 1,
    other_entries_net_credit: -15.08, by_source: [{ kind: 'expense', debit: 15.08, credit: 0, entries: 1 }] };
  const missing = R.buildVatCheck({ ...base, same_account: true, ledger }, { available: false, reason: 'EXPENSES_NOT_READ' });
  assert.deepEqual([missing.input.documents, missing.input.ledger, missing.other_entries.count, missing.other_entries.net_credit, missing.expenses.available],
    [15, 15, 1, -15.08, false], 'no expense documents, so the expense entries stay "other" and are not added to the ledger side');
  const counted = R.buildVatCheck({ ...base, same_account: true, ledger }, { available: true, documents: { input_vat: 15.08, input_rows: 1 }, ledger: { input_account_movement: 15.08 } });
  assert.deepEqual([counted.input.documents, counted.input.ledger, counted.net.documents, counted.net.ledger, counted.agrees], [30.08, 30.08, 14.92, 14.92, true]);
});

test('review 3: a database without acc_payments.voucher_id still returns the payment history (old projection)', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const asked = [];
    const sb = { from(table) {
      let cols = '';
      const q = { select: c => { cols = c || ''; return q; }, eq: () => q, in: () => q, order: () => q, limit: () => q };
      q.then = (res, rej) => {
        asked.push([table, cols]);
        if (table === 'acc_payment_allocations') return Promise.resolve({ data: [{ payment_id: PAY1, amount: '10.00' }], error: null }).then(res, rej);
        if (table === 'acc_payments' && cols.includes('voucher_id')) return Promise.resolve({ data: null, error: { code: '42703', message: 'column acc_payments.voucher_id does not exist' } }).then(res, rej);
        if (table === 'acc_payments') return Promise.resolve({ data: [{ id: PAY1, payment_number: 'PAY-1' }], error: null }).then(res, rej);
        return Promise.resolve({ data: [], error: null }).then(res, rej);
      };
      return q;
    } };
    const rows = await payments(sb, 'invoice', INV);
    assert.deepEqual(rows.map(r => [r.payment_number, r.allocated, r.voucher]), [['PAY-1', '10.00', null]]);
    assert.equal(asked.filter(a => a[0] === 'acc_payments').length, 2, 'asked once with voucher_id, once without');
  } finally { console.error = quiet; }
});

test('review 4: an invalid as_of is refused with 400; absent uses the default', async () => {
  const called = [];
  const sb = { rpc: async (fn, args) => { called.push(args); return { data: { accounts: [] }, error: null }; } };
  for (const bad of ['2026-13-01', 'today', '2026-12-1', '1e3']) {
    await assert.rejects(vstore.balances(sb, bad), e => e.code === 'INVALID_DATE' && e.status === 400, bad);
    await assert.rejects(vstore.moneyAccounts(sb, bad), e => e.code === 'INVALID_DATE' && e.status === 400, bad);
  }
  assert.equal(called.length, 0, 'the database was not asked');
  await vstore.balances(sb, null);
  await vstore.balances(sb, '2026-12-31');
  assert.deepEqual(called, [{ p_as_of: books.today() }, { p_as_of: '2026-12-31' }]);
});

test('live check 2026-12-17: with no as_of the balances are taken on today in Saudi Arabia, not the UTC date', async () => {
  const realNow = Date.now;
  Date.now = () => Date.parse('2026-12-16T21:16:00Z'); // 00:16 on 17 December in Riyadh
  try {
    const called = [];
    const sb = { rpc: async (fn, args) => { called.push(args); return { data: { accounts: [] }, error: null }; },
      from: () => ({ select: () => ({ order: () => ({ range: async () => ({ data: [], error: null }) }), then: r => r({ data: [], error: null }) }) }) };
    await vstore.balances(sb);
    await vstore.balances(sb, '');
    assert.deepEqual(called, [{ p_as_of: '2026-12-17' }, { p_as_of: '2026-12-17' }]);
  } finally { Date.now = realNow; }
});

test('review 2: a replayed create opens the recovered draft and never posts it; review e: no late navigation after the editor is gone', () => {
  assert.equal(helper.nextStepAfterSave({ replayed: true }, true), 'open', 'a replay is reviewed first, even after "Save and post"');
  assert.equal(helper.nextStepAfterSave({ replayed: false }, true), 'post');
  assert.equal(helper.nextStepAfterSave({}, false), 'open');
  for (const file of ['components/VoucherEditor.js', 'components/ExpenseEditor.js', 'components/TransferEditor.js', 'components/JournalEditor.js']) {
    const source = read(file);
    assert.match(source, /nextStepAfterSave\(doc, thenPost\) === 'post'/, `${file} decides with nextStepAfterSave`);
    assert.doesNotMatch(source, /if \(thenPost\) \{/, `${file} has no unconditional post after save`);
    assert.match(source, /alive\.current/, `${file} guards its navigation`);
    for (const m of source.matchAll(/window\.location\.assign/g)) assert.equal(source.slice(Math.max(0, m.index - 40), m.index).includes('alive.current'), true, `${file}: every navigation is guarded`);
  }
});

test('review b: /api/journal-entries is the journals module and Manage comes only from the server authorization, never from the body', async () => {
  const { moduleFromPath } = require('../../shared/permissionRegistry');
  for (const p of ['/api/journal-entries', '/api/journal-entries/x/post', '/journal-entries/new']) assert.equal(moduleFromPath('accounting', p), 'journals');
  const sent = [];
  const sb = { rpc: async (fn, args) => { sent.push([fn, args]); return { data: { voucher: { id: INV, kind: 'journal', status: 'Draft', version: 1 }, lines: [] }, error: null }; } };
  const r = createVoucherRoutes('journal', { json: (d, s) => new Response(JSON.stringify(d), { status: s || 200 }), getDb: () => sb,
    requireAction: async () => ({ session: { sub: PAY1, role: 'accountant' }, authorization: { allowed: true, permission: { view: true, edit: true, miscellaneous: { manage: false } }, admin: false } }) });
  const req = { url: `https://a.test/api/journal-entries/${INV}/post`, headers: { get: () => null }, json: async () => ({ expected_version: 1, allow_control: true, p_allow_control: true, manage: true }) };
  await r.post.POST(req, { params: Promise.resolve({ id: INV }) });
  assert.equal(sent.find(c => c[0] === 'acc_post_voucher')[1].p_allow_control, false);
});

test('review c: a voucher of another kind is refused before its blockers are asked for', async () => {
  const sent = [];
  const sb = { rpc: async fn => { sent.push(fn); return { data: { voucher: { id: INV, kind: 'payment', status: 'Draft', version: 1 }, lines: [] }, error: null }; } };
  await assert.rejects(vstore.getVoucher(sb, 'journal', INV, { allowControl: true }), e => e.code === 'NOT_FOUND');
  assert.deepEqual(sent, ['acc_voucher_doc']);
});
