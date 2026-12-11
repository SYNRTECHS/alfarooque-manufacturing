'use strict';

/* Receipt and payment vouchers: the parts that need no database (what a voucher is, the open amount after it, the
   reversal mark, which document may show which payment). The same builder runs over a real Postgres in
   paymentVoucher.db.test.js. Every figure is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { SCOPES, voucherKind, allocationLine, buildVoucher, loadVoucher, voucherPaths } = require('./paymentVoucher');
const { DocumentError } = require('./nativeDocuments');

const refused = (promise, code, status) => assert.rejects(promise, error => {
  assert.ok(error instanceof DocumentError, `a DocumentError, got ${error && error.message}`);
  assert.equal(error.code, code); assert.equal(error.status, status);
  assert.doesNotMatch(error.message, /ACC:|acc_|erp_/, 'the message is plain');
  return true;
});
const P1 = '00000000-0000-4000-8000-000000000001';
const P2 = '00000000-0000-4000-8000-000000000002';
const P3 = '00000000-0000-4000-8000-000000000003';
const DOC = '00000000-0000-4000-8000-0000000000d1';
const OTHER = '00000000-0000-4000-8000-0000000000d2';
const USER = '00000000-0000-4000-8000-0000000000aa';
const target = (over = {}) => ({ source: 'native', doc_type: 'invoice', id: DOC, number: 'INV-2026-00001', date: '2026-12-02', total: 1150, owed: 1150, ...over });
const payment = (over = {}) => ({ id: P1, payment_number: 'RCPT-2026-00001', payment_type: 'receipt', purpose: 'payment', payment_date: '2026-12-05', amount: 400, currency: 'SAR',
  account_key: 'bank', reference: 'TRF-1', notes: 'part', party_name: 'Acme', created_by: USER, created_at: '2026-12-05T10:00:00Z', journal_entry_id: 'j1', reversed_at: null,
  reversal_reason: null, reversal_entry_id: null, ...over });

test('what a voucher is: money received is a receipt voucher, money paid a payment voucher', () => {
  assert.deepEqual([voucherKind('invoice', 'payment'), voucherKind('bill', 'payment'), voucherKind('invoice', 'refund'), voucherKind('bill', 'refund')],
    ['customer_receipt', 'supplier_payment', 'customer_refund', 'supplier_refund']);
  const kinds = [
    ['invoice', { payment_type: 'receipt', purpose: 'payment' }, 'receipt', 'customer_receipt', 'customer', 'Receipt Voucher', 'سند قبض'],
    ['bill', { payment_type: 'payment', purpose: 'payment' }, 'payment', 'supplier_payment', 'supplier', 'Payment Voucher', 'سند صرف'],
    ['invoice', { payment_type: 'payment', purpose: 'refund' }, 'payment', 'customer_refund', 'customer', 'Payment Voucher', 'سند صرف'],
    ['bill', { payment_type: 'receipt', purpose: 'refund' }, 'receipt', 'supplier_refund', 'supplier', 'Receipt Voucher', 'سند قبض'],
  ];
  for (const [side, over, type, kind, role, en, ar] of kinds) {
    const v = buildVoucher({ payment: payment(over), side });
    assert.deepEqual([v.type, v.kind, v.party.role, v.title.en, v.title.ar], [type, kind, role, en, ar]);
    assert.ok(v.description.en && v.description.ar);
  }
});

test('the open amount after a voucher counts what is in force up to and including it, in the order recorded', () => {
  const history = [{ payment_id: P1, amount: 400, reversed: false }, { payment_id: P2, amount: 250.5, reversed: false }, { payment_id: P3, amount: 100, reversed: false }];
  const first = allocationLine(P1, target(), 400, history);
  assert.deepEqual(first, { source: 'native', doc_type: 'invoice', id: DOC, number: 'INV-2026-00001', date: '2026-12-02', total_amount: '1150.00',
    allocated: '400.00', effect: 'lowers_open', open_after: '750.00', open_now: '399.50', later_settlements: true });
  const last = allocationLine(P3, target(), 100, history);
  assert.deepEqual([last.open_after, last.open_now, last.later_settlements], ['399.50', '399.50', false], 'the latest voucher leaves exactly what is open now');
  /* An earlier voucher reversed since: it counts for nothing, on its own voucher and on the later ones. */
  const reversed = [{ ...history[0], reversed: true }, history[1], history[2]];
  assert.deepEqual([allocationLine(P1, target(), 400, reversed).open_after, allocationLine(P2, target(), 250.5, reversed).open_after, allocationLine(P3, target(), 100, reversed).open_now],
    ['1150.00', '899.50', '799.50']);
  /* A later voucher reversed does not count as a later settlement. */
  assert.equal(allocationLine(P1, target(), 400, [history[0], { ...history[1], reversed: true }]).later_settlements, false);
});

test('a credit paid out or received back: printed as a positive amount, the open amount stays signed', () => {
  const line = allocationLine(P1, target({ source: 'smartlife', id: '103', number: 'REF-103', owed: -200, total: 0 }), -80, [{ payment_id: P1, amount: -80, reversed: false }]);
  assert.deepEqual([line.allocated, line.effect, line.open_after, line.open_now, line.total_amount], ['80.00', 'lowers_credit', '-120.00', '-120.00', '0.00']);
  /* Exact to the halala where floating point is not: 0.1 + 0.2 settled against 0.3. */
  const exact = allocationLine(P2, target({ owed: 0.3 }), 0.2, [{ payment_id: P1, amount: 0.1, reversed: false }, { payment_id: P2, amount: 0.2, reversed: false }]);
  assert.equal(exact.open_after, '0.00');
});

test('the voucher carries what was posted: number, date, party, amount in figures and words, account, reference, who recorded it', () => {
  const line = allocationLine(P1, target(), 400, [{ payment_id: P1, amount: 400, reversed: false }]);
  const v = buildVoucher({ payment: payment(), side: 'invoice', lines: [line], recordedBy: { full_name: 'Test Accountant', email: 'a@example.invalid' },
    account: { account_code: '1120', name: 'Bank', name_ar: 'البنك' }, journal: { journal_number: 'JE-2026-00009', entry_date: '2026-12-05' } });
  assert.deepEqual(v, {
    id: P1, number: 'RCPT-2026-00001', type: 'receipt', kind: 'customer_receipt', title: { en: 'Receipt Voucher', ar: 'سند قبض' },
    description: { en: 'Received from the customer against a sales invoice', ar: 'مقبوض من العميل مقابل فاتورة مبيعات' },
    date: '2026-12-05', currency: 'SAR', amount: '400.00', amount_in_words: { en: 'four hundred saudi riyals zero halalas', ar: 'أربعمائة ريال سعودي' },
    party: { role: 'customer', name: 'Acme' }, method: 'bank', account: { code: '1120', name: 'Bank', name_ar: 'البنك' }, reference: 'TRF-1', note: 'part',
    recorded_by: { name: 'Test Accountant' }, recorded_at: '2026-12-05T10:00:00Z', journal: { number: 'JE-2026-00009', date: '2026-12-05' },
    reversed: false, reversal: null, allocations: [line], allocated_total: '400.00',
  });
  /* What is not known is null, never a made-up value. */
  const bare = buildVoucher({ payment: payment({ reference: null, notes: null, created_by: null, journal_entry_id: null, account_key: null, party_name: null }), side: 'bill' });
  assert.deepEqual([bare.reference, bare.note, bare.recorded_by, bare.journal, bare.account, bare.method, bare.party.name, bare.allocations, bare.allocated_total],
    [null, null, null, null, null, null, null, [], '0.00']);
  assert.equal(buildVoucher({ payment: payment(), side: 'invoice', recordedBy: { email: 'a@example.invalid' } }).recorded_by.name, 'a@example.invalid', 'the email when the user has no name');
  assert.equal(buildVoucher({ payment: payment({ currency: 'USD' }), side: 'invoice' }).amount_in_words, null, 'words are for riyals only');
  assert.equal(buildVoucher({ payment: payment({ amount: '1250.5000' }), side: 'invoice' }).amount_in_words.en, 'one thousand two hundred fifty saudi riyals fifty halalas');
});

test('a reversed voucher says so: the mark, the date the reversal was posted, the reason', () => {
  const reversedPayment = payment({ reversed_at: '2026-12-06T21:30:00Z', reversal_reason: 'entered twice', reversal_entry_id: 'j2' });
  const v = buildVoucher({ payment: reversedPayment, side: 'invoice', reversalJournal: { journal_number: 'JE-2026-00010', entry_date: '2026-12-07' } });
  assert.equal(v.reversed, true);
  assert.deepEqual(v.reversal, { at: '2026-12-06T21:30:00Z', date: '2026-12-07', reason: 'entered twice', journal_number: 'JE-2026-00010' });
  assert.equal(buildVoucher({ payment: reversedPayment, side: 'invoice' }).reversal.date, '2026-12-06', 'the day it was reversed when the entry cannot be read');
});

test('a credit moved between documents moves no money and has no voucher', () => {
  assert.throws(() => buildVoucher({ payment: payment({ purpose: 'credit_applied', payment_number: 'CRA-2026-00001' }), side: 'invoice' }),
    error => error instanceof DocumentError && error.code === 'NO_VOUCHER' && error.status === 409);
  assert.throws(() => buildVoucher({ payment: null, side: 'invoice' }), error => error.code === 'NOT_FOUND' && error.status === 404);
});

/* A stand-in for the Supabase client over plain arrays: the calls loadVoucher makes. */
function memorySb(tables, rpcs = {}) {
  const asked = [];
  const from = name => {
    let list = [...(tables[name] || [])];
    const api = {
      select() { return api; },
      eq(column, value) { list = list.filter(row => row[column] === value); return api; },
      in(column, values) { list = list.filter(row => values.includes(row[column])); return api; },
      order(column) { list = [...list].sort((a, b) => String(a[column]).localeCompare(String(b[column]))); return api; },
      limit(n) { list = list.slice(0, n); return api; },
      then(resolve, reject) { asked.push(name); return Promise.resolve({ data: list, error: tables[`${name}:error`] ? { message: 'boom acc_payments' } : null }).then(resolve, reject); },
    };
    return api;
  };
  const rpc = async (fn, args) => { asked.push(fn); return { data: rpcs[fn] ? rpcs[fn](args) : null, error: null }; };
  return { from, rpc, asked };
}
const nativeTables = () => ({
  acc_payments: [payment(), payment({ id: P2, payment_number: 'RCPT-2026-00002', amount: 250.5, created_at: '2026-12-06T09:00:00Z', journal_entry_id: 'j2', account_key: 'cash' })],
  acc_payment_allocations: [{ payment_id: P1, invoice_id: DOC, bill_id: null, source_record_type: null, source_external_id: null, amount: 400, created_at: '2026-12-05T10:00:00Z' },
    { payment_id: P2, invoice_id: DOC, bill_id: null, source_record_type: null, source_external_id: null, amount: 250.5, created_at: '2026-12-06T09:00:00Z' }],
  acc_invoices: [{ id: DOC, invoice_number: 'INV-2026-00001', invoice_date: '2026-12-02', total_amount: 1150, adjusted_total: -115 }, { id: OTHER, invoice_number: 'INV-2026-00002', total_amount: 10, adjusted_total: 0 }],
  acc_journal_lines: [{ entry_id: 'j1', account_id: 'bank-account', debit: 400, credit: 0 }, { entry_id: 'j1', account_id: 'receivables-account', debit: 0, credit: 400 }],
  acc_chart_of_accounts: [{ id: 'bank-account', account_code: '1120', name: 'Bank', name_ar: null }, { id: 'receivables-account', account_code: '1200', name: 'Receivables', name_ar: null }],
  acc_journal_entries: [{ id: 'j1', journal_number: 'JE-2026-00009', entry_date: '2026-12-05' }],
  platform_users: [{ id: USER, full_name: 'Test Accountant', email: 'a@example.invalid' }],
});

test('a native payment: read through its own document; amount owed is the total with its credit and debit notes', async () => {
  const v = await loadVoucher(memorySb(nativeTables()), 'invoice', DOC, P1);
  assert.deepEqual([v.number, v.type, v.amount, v.account.code, v.recorded_by.name, v.journal.number], ['RCPT-2026-00001', 'receipt', '400.00', '1120', 'Test Accountant', 'JE-2026-00009']);
  assert.deepEqual(v.allocations, [{ source: 'native', doc_type: 'invoice', id: DOC, number: 'INV-2026-00001', date: '2026-12-02', total_amount: '1150.00',
    allocated: '400.00', effect: 'lowers_open', open_after: '635.00', open_now: '384.50', later_settlements: true }], '1150 - 115 credit note - 400 = 635, then - 250.50');
});

test('a voucher is served only through the document it settles, and only for a well-formed request', async () => {
  const sb = () => memorySb(nativeTables());
  await refused(loadVoucher(sb(), 'invoice', OTHER, P1), 'NOT_FOUND', 404);                 // another invoice
  await refused(loadVoucher(sb(), 'bill', DOC, P1), 'NOT_FOUND', 404);                      // the purchases module
  await refused(loadVoucher(sb(), 'source-invoice', DOC, P1), 'NOT_FOUND', 404);            // as if it were an imported document
  await refused(loadVoucher(sb(), 'invoice', DOC, P3), 'NOT_FOUND', 404);                   // no such payment
  await refused(loadVoucher(sb(), 'invoice', DOC, 'not-a-uuid'), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb(), 'invoice', 'not-a-uuid', P1), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb(), 'invoice', '', P1), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb(), 'source-invoice', 'x'.repeat(201), P1), 'NOT_FOUND', 404);
  await refused(loadVoucher(sb(), 'quote', DOC, P1), 'INVALID_PAYMENT_TARGET', 400);
  const never = memorySb(nativeTables());
  await refused(loadVoucher(never, 'invoice', DOC, 'not-a-uuid'), 'NOT_FOUND', 404);
  assert.deepEqual(never.asked, [], 'a malformed id is refused before the database is asked');
  /* A database failure is a plain 500: no table name reaches the caller. */
  await refused(loadVoucher(memorySb({ ...nativeTables(), 'acc_payments:error': true }), 'invoice', DOC, P1), 'SERVER_ERROR', 500);
  /* A credit application reached through its own document is refused as "no voucher", not as missing. */
  const credit = nativeTables(); credit.acc_payments[0] = payment({ purpose: 'credit_applied', journal_entry_id: null });
  await refused(loadVoucher(memorySb(credit), 'invoice', DOC, P1), 'NO_VOUCHER', 409);
});

test('a settlement of an imported document: the open amount comes from the database state of that document', async () => {
  const tables = {
    acc_payments: [payment({ party_name: 'Supplier Co', payment_type: 'payment', payment_number: 'PAY-2026-00001' })],
    acc_payment_allocations: [{ payment_id: P1, invoice_id: null, bill_id: null, source_record_type: 'purchase_invoice', source_external_id: '201', amount: 400, created_at: 'c' }],
    acc_journal_lines: [{ entry_id: 'j1', account_id: 'payables-account', debit: 400, credit: 0 }, { entry_id: 'j1', account_id: 'bank-account', debit: 0, credit: 400 }],
    acc_chart_of_accounts: [{ id: 'bank-account', account_code: '1120', name: 'Bank', name_ar: 'البنك' }, { id: 'payables-account', account_code: '2100', name: 'Payables' }],
    acc_journal_entries: [], platform_users: [],
  };
  const info = args => ({ external_id: args.p_external_id, reference: 'PO-9', record_date: '2026-10-05', total_amount: 575, source_balance_amount: 500,
    settlements: [{ id: P1, allocated: 400, reversed_at: null }] });
  const sb = memorySb(tables, { acc_source_settlement_info: info });
  const v = await loadVoucher(sb, 'source-bill', '201', P1);
  assert.deepEqual([v.type, v.kind, v.party.role, v.account.code, v.recorded_by, v.journal], ['payment', 'supplier_payment', 'supplier', '1120', null, null],
    'money out: the bank is the credit line; a user or an entry that cannot be read is left empty');
  assert.deepEqual(v.allocations, [{ source: 'smartlife', doc_type: 'bill', id: '201', number: 'PO-9', date: '2026-10-05', total_amount: '575.00',
    allocated: '400.00', effect: 'lowers_open', open_after: '100.00', open_now: '100.00', later_settlements: false }]);
  await refused(loadVoucher(memorySb(tables, { acc_source_settlement_info: info }), 'source-bill', '202', P1), 'NOT_FOUND', 404);
  await refused(loadVoucher(memorySb(tables, { acc_source_settlement_info: info }), 'source-invoice', '201', P1), 'NOT_FOUND', 404);
});

test('where a voucher opens: the page, its API and its PDF sit under the document they belong to', () => {
  assert.deepEqual(Object.keys(SCOPES), ['invoice', 'bill', 'source-invoice', 'source-bill']);
  assert.deepEqual(voucherPaths('source-invoice', 'S 9', P1), { page: `/smartlife/sales-invoices/S%209/settlements/${P1}/voucher`,
    api: `/api/smartlife/sales-invoices/S%209/settlements/${P1}/voucher`, pdf: `/api/smartlife/sales-invoices/S%209/settlements/${P1}/voucher/pdf` });
  assert.equal(voucherPaths('source-bill', '42', P1).api, `/api/smartlife/purchases/42/settlements/${P1}/voucher`);
  assert.equal(voucherPaths('invoice', DOC, P1).page, `/invoices/${DOC}/payments/${P1}/voucher`);
  assert.equal(voucherPaths('bill', DOC, P1).pdf, `/api/bills/${DOC}/payments/${P1}/voucher/pdf`);
  assert.equal(voucherPaths('quote', DOC, P1), null);
});
