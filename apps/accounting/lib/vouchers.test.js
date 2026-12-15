'use strict';

/* Receipt and payment vouchers, the pure parts: what a request may carry (lib/vouchers.js cleanPayload), how every
   database refusal reads (mapDatabaseError, both languages, never database wording), the printed voucher, and the
   payload the full-page editor sends (lib/voucherEditorPayload.js). No database. */

const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('./vouchers');
const { editorPayload, accountTotal, allocationSummary, documentKeys } = require('./voucherEditorPayload');

const INV = '11111111-1111-4111-8111-111111111111';
const BILL = '22222222-2222-4222-8222-222222222222';
const ACC = '33333333-3333-4333-8333-333333333333';
const MONEY = '44444444-4444-4444-8444-444444444444';

const refused = (fn, code, status) => assert.throws(fn, e => {
  assert.ok(e instanceof v.VoucherError, 'a VoucherError');
  assert.equal(e.code, code);
  if (status) assert.equal(e.status, status);
  return true;
});

test('a client cannot set status, number, version, journal, payment row, party type, tax or another kind', () => {
  const payload = v.cleanPayload('receipt', {
    kind: 'journal', status: 'Posted', voucher_number: 'RCPT-1', version: 9, journal_entry_id: ACC, payment_id: ACC, party_type: 'supplier',
    posted_at: 'now', created_by: ACC, counterpart: 'party', party_name: '  Acme Trading  ', amount: '1000', money_account_id: MONEY,
    voucher_date: '2026-12-05', reference: ' TRX-9 ', notes: '', lines: [{ invoice_id: INV, amount: '300', tax_code_id: ACC, account_id: ACC }],
  });
  assert.deepEqual(payload, {
    kind: 'receipt', counterpart: 'party', voucher_date: '2026-12-05', amount: '1000', money_account_id: MONEY, party_name: 'Acme Trading',
    reference: 'TRX-9', lines: [{ line_type: 'allocation', invoice_id: INV, amount: '300' }],
  });
});

test('party vouchers: a receipt names sales invoices only, a payment purchase invoices only; imported documents by external id', () => {
  assert.deepEqual(v.cleanPayload('payment', { party_name: 'Wood Co', lines: [{ bill_id: BILL, amount: '10.5' }, { source_external_id: ' 77 ', amount: '1' }] }).lines,
    [{ line_type: 'allocation', bill_id: BILL, amount: '10.5' }, { line_type: 'allocation', source_record_type: 'purchase_invoice', source_external_id: '77', amount: '1' }]);
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: [{ bill_id: BILL, amount: '1' }] }), 'INVALID_PAYMENT_TARGET', 400);
  refused(() => v.cleanPayload('payment', { party_name: 'A', lines: [{ invoice_id: INV, amount: '1' }] }), 'INVALID_PAYMENT_TARGET', 400);
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: [{ source_record_type: 'purchase_invoice', source_external_id: '1', amount: '1' }] }), 'INVALID_PAYMENT_TARGET');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: [{ invoice_id: INV, source_external_id: '1', amount: '1' }] }), 'INVALID_PAYMENT_TARGET');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: [{ invoice_id: 'not-a-uuid', amount: '1' }] }), 'INVALID_PAYMENT_TARGET');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: [{ source_external_id: "1' or '1'='1", amount: '1' }] }), 'INVALID_PAYMENT_TARGET');
  refused(() => v.cleanPayload('receipt', { lines: [] }), 'PARTY_REQUIRED', 400);
});

test('account vouchers: a receipt credits its lines, a payment debits them; the other side is refused', () => {
  assert.deepEqual(v.cleanPayload('receipt', { counterpart: 'account', lines: [{ account_id: ACC, amount: '25.00', description: ' rent refund ' }] }).lines,
    [{ line_type: 'account', account_id: ACC, credit: '25.00', description: 'rent refund' }]);
  assert.deepEqual(v.cleanPayload('payment', { counterpart: 'account', lines: [{ account_id: ACC, debit: '4' }] }).lines,
    [{ line_type: 'account', account_id: ACC, debit: '4' }]);
  refused(() => v.cleanPayload('receipt', { counterpart: 'account', lines: [{ account_id: ACC, amount: '1', debit: '1' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('payment', { counterpart: 'account', lines: [{ account_id: ACC, amount: '1', credit: '2' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('payment', { counterpart: 'account', lines: [{ amount: '1' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('payment', { counterpart: 'account', lines: [] }), 'NO_LINES');
});

test('amounts, dates, ids and texts are checked before the database is asked', () => {
  for (const bad of ['0', '-1', '1.234', 'abc', '1e3']) refused(() => v.cleanPayload('receipt', { party_name: 'A', amount: bad }), 'INVALID_AMOUNT', 400);
  assert.equal(v.cleanPayload('receipt', { party_name: 'A', amount: '1,250.50' }).amount, '1250.50');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', voucher_date: '2026-13-45' }), 'INVALID_DATE');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', money_account_id: 'cash' }), 'MONEY_ACCOUNT_REQUIRED');
  refused(() => v.cleanPayload('receipt', { party_name: 'x'.repeat(201) }), 'TEXT_TOO_LONG');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: 'x' }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('receipt', { party_name: 'A', lines: Array.from({ length: v.MAX_LINES + 1 }, () => ({ invoice_id: INV, amount: '1' })) }), 'TOO_MANY_LINES');
  assert.throws(() => v.cleanPayload('expense', {}), /Unknown voucher kind/);
  assert.deepEqual(v.cleanAllocations('receipt', { allocations: [{ invoice_id: INV, amount: '5' }] }), [{ invoice_id: INV, amount: '5' }]);
  refused(() => v.cleanAllocations('receipt', { allocations: [] }), 'NO_LINES');
});

test('every database refusal maps to a status and a sentence in both languages, never database wording', () => {
  const codes = ['NOT_FOUND', 'NOT_DRAFT', 'STALE_VERSION', 'VOUCHER_POSTING_DISABLED', 'NO_CUTOVER_DATE', 'DATE_BEFORE_CUTOVER', 'PERIOD_CLOSED',
    'MONEY_ACCOUNT_REQUIRED', 'MONEY_ACCOUNT_INACTIVE', 'PARTY_REQUIRED', 'ALLOCATION_EXCEEDS_VOUCHER', 'INVALID_VOUCHER_LINE', 'VOUCHER_TOTAL_MISMATCH',
    'MONEY_ACCOUNT_AS_LINE', 'USE_VOUCHER_REVERSAL', 'REVERSAL_DATE_INVALID', 'INVALID_AMOUNT', 'NO_LINES', 'NOT_PAYABLE', 'OVERPAYMENT', 'EXCEEDS_OPEN',
    'DIFFERENT_PARTY', 'INVALID_PAYMENT_TARGET', 'REASON_REQUIRED', 'CREDIT_ALREADY_USED', 'NOT_REVERSIBLE', 'NOT_POSTED', 'DUPLICATE_LINE',
    'IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_KEY_REQUIRED', 'ACCOUNT_INACTIVE', 'ACCOUNT_NOT_POSTABLE', 'ACCOUNT_TYPE_MISSING', 'ACCOUNT_ALREADY_MAPPED',
    'MONEY_ACCOUNT_IN_USE', 'SOURCE_NOT_BEFORE_CUTOVER', 'SOURCE_ALREADY_SETTLED', 'NOTHING_OPEN', 'OVER_SETTLED'];
  for (const code of codes) {
    const e = v.mapDatabaseError({ message: `ACC:${code}` });
    assert.ok(e, code);
    assert.equal(e.code, code);
    assert.ok(e.status >= 400 && e.status < 600, `${code} status`);
    assert.doesNotMatch(e.message, /ACC:|acc_|select|relation/i, `${code} English`);
    assert.ok(e.extra.error_ar && /[؀-ۿ]/.test(e.extra.error_ar), `${code} Arabic`);
  }
  assert.equal(v.mapDatabaseError({ message: 'ACC:VOUCHER_POSTING_DISABLED' }).status, 403);
  assert.equal(v.mapDatabaseError({ message: 'ACC:STALE_VERSION' }).status, 409);
  const control = v.mapDatabaseError({ message: 'ACC:CONTROL_ACCOUNT_BLOCKED:receivables' });
  assert.deepEqual([control.code, control.status, control.extra.detail], ['CONTROL_ACCOUNT_BLOCKED', 409, 'receivables']);
  assert.match(control.message, /\(receivables\)\.$/);
  assert.match(control.extra.error_ar, /الذمم المدينة/);
  assert.match(v.mapDatabaseError({ message: 'ACC:POSTING_ACCOUNT_MISSING:payables' }).message, /payables/);
  /* An unknown rule code is still a refusal, without its name in the sentence. */
  const unknown = v.mapDatabaseError({ message: 'ACC:SOMETHING_NEW' });
  assert.deepEqual([unknown.code, unknown.status], ['REFUSED', 409]);
  /* v25 not applied on this database: a clear 503, never the missing relation's name. */
  for (const error of [{ message: 'relation "public.acc_voucher_register" does not exist', code: '42P01' }, { message: 'Could not find the function public.acc_save_voucher', code: 'PGRST202' }]) {
    const e = v.mapDatabaseError(error);
    assert.deepEqual([e.code, e.status], ['NOT_INSTALLED', 503]);
    assert.doesNotMatch(e.message, /acc_|relation|function/);
  }
  assert.equal(v.mapDatabaseError({ message: 'invalid input syntax for type uuid: "x"', code: '22P02' }).code, 'INVALID_INPUT');
  assert.equal(v.mapDatabaseError({ message: 'connection to server at 10.0.0.1 failed' }), null);
  assert.equal(v.messageFor('NOT_DRAFT', 'ar'), v.ERRORS.NOT_DRAFT[2]);
});

test('list filters: page sizes, statuses and dates are whitelisted; the search text is cut', () => {
  const f = v.listFilters(new URLSearchParams('page=0&pageSize=7&status=Paid&from=2026-12-01&to=bad&q=' + 'x'.repeat(150)));
  assert.deepEqual([f.page, f.pageSize, f.status, f.from, f.to, f.q.length], [1, 25, null, '2026-12-01', null, 100]);
  assert.equal(v.listFilters(new URLSearchParams('status=Posted&pageSize=500')).status, 'Posted');
  assert.equal(v.listFilters(new URLSearchParams('pageSize=500')).pageSize, 500);
});

test('print: a draft has no voucher; a posted party voucher prints its advance; an account voucher prints its lines', () => {
  const base = { id: INV, kind: 'receipt', counterpart: 'party', status: 'Draft', voucher_date: '2026-12-05', amount: '1000.00', currency: 'SAR', party_name: 'Acme Trading' };
  refused(() => v.printVoucher({ voucher: base }), 'NO_VOUCHER_YET', 409);
  const posted = v.printVoucher({ voucher: { ...base, status: 'Posted', voucher_number: 'RCPT-2026-0001', posted_at: '2026-12-05T09:00:00Z' }, unallocated: '300', journal_number: 'JE-1',
    money_account: { kind: 'bank', name: 'Main bank' } }, { lines: [{ allocated: '700.00' }] });
  assert.deepEqual([posted.number, posted.type, posted.method, posted.unallocated, posted.allocated_total, posted.journal.number, posted.title.ar],
    ['RCPT-2026-0001', 'receipt', 'bank', '300.00', '700.00', 'JE-1', 'سند قبض']);
  const reversed = v.printVoucher({ voucher: { ...base, status: 'Reversed', voucher_number: 'RCPT-1', reversed_at: '2026-12-10T10:00:00Z', reversal_reason: 'typo' }, unallocated: '300' });
  assert.deepEqual([reversed.reversed, reversed.unallocated, reversed.reversal.reason, reversed.reversal.date], [true, '0.00', 'typo', '2026-12-10']);
  const account = v.printVoucher({ voucher: { ...base, kind: 'payment', counterpart: 'account', status: 'Posted', voucher_number: 'PAY-1' },
    lines: [{ line_type: 'account', account_code: 'E1', account_name: 'Rent', debit: '40', credit: '0' }] });
  assert.deepEqual([account.type, account.unallocated, account.allocations, account.account_lines], ['payment', null, [],
    [{ code: 'E1', name: 'Rent', name_ar: null, description: null, amount: '40.00' }]]);
});

test('editor payload: rows without a document and untouched lines are left out, keys of an open document only, account total in halalas', () => {
  const form = { counterpart: 'party', voucher_date: '2026-12-05', amount: '1000', money_account_id: MONEY, party_name: ' Acme ', reference: '', notes: ' paid in cash ' };
  const docs = [
    { doc: { invoice_id: INV, bill_id: null, source_record_type: null, source_external_id: null, number: 'INV-1', balance: '345.00' }, amount: '300' },
    { doc: { invoice_id: null, bill_id: null, source_record_type: 'sales_invoice', source_external_id: '501', number: 'REF-501' }, amount: '400.00' },
    { doc: null, amount: '5' },                 // not a ticked document (a ticked one with a blank amount is refused: review 3)
  ];
  assert.deepEqual(editorPayload(form, { allocations: docs }), {
    counterpart: 'party', voucher_date: '2026-12-05', money_account_id: MONEY, party_name: 'Acme', notes: 'paid in cash', amount: '1000',
    lines: [{ invoice_id: INV, amount: '300' }, { source_record_type: 'sales_invoice', source_external_id: '501', amount: '400.00' }],
  });
  const lines = [{ account_id: ACC, description: 'a', amount: '0.10' }, { account_id: ACC, description: '', amount: '0.20' }, { account_id: '', description: '', amount: '' }];
  const payload = editorPayload({ counterpart: 'account', amount: '999' }, { accountLines: lines });
  assert.equal(payload.amount, '0.30', '0.10 + 0.20 is 0.30, not 0.30000000000000004');
  assert.equal(payload.lines.length, 2);
  assert.equal(accountTotal([{ account_id: ACC, amount: '1.234' }]), null);
  assert.deepEqual(allocationSummary('1000', docs), { allocated: '700.00', unallocated: '300.00', over: false, invalid: false });
  assert.equal(allocationSummary('500', docs).over, true);
  assert.equal(documentKeys({ bill_id: BILL, invoice_id: null }).bill_id, BILL);
  /* The cleaned payload of the page passes the server's own cleaning unchanged in meaning. */
  const cleaned = v.cleanPayload('receipt', editorPayload(form, { allocations: docs }));
  assert.deepEqual(cleaned.lines.map(l => l.amount), ['300', '400.00']);
});

/* ── Independent review fixes ──────────────────────────────────────────────────────────────────────────────────── */

const helper = require('./voucherEditorPayload');
const refusedPlain = (fn, code) => assert.throws(fn, e => { assert.equal(e.code, code); assert.ok(e.message && e.ar, 'English and Arabic wording'); return true; });

test('review 1: one amount parser for page and server; commas only in valid thousands groups; no exponents, NaN or Infinity', () => {
  for (const bad of ['12,50', '1,,2', ',100', '1,23', '1234,567', '1,234,56', '1e3', 'NaN', 'Infinity', '-5', '+5', '1 000', '.5', '5.', '1.234', '0x10']) {
    refused(() => v.cleanPayload('receipt', { party_name: 'A', amount: bad }), 'INVALID_AMOUNT');
    assert.equal(helper.toH(bad), null, `page parser refuses ${bad}`);
  }
  refused(() => v.cleanPayload('receipt', { party_name: 'A', amount: Infinity }), 'INVALID_AMOUNT');
  assert.equal(v.cleanPayload('receipt', { party_name: 'A', amount: '1,234.56' }).amount, '1234.56');
  assert.equal(v.cleanPayload('receipt', { party_name: 'A', amount: '12,345,678.9' }).amount, '12345678.9');
  assert.equal(helper.toH('1,234.56'), 123456);
  assert.equal(helper.allocationSummary('12,50', []).unallocated, null);
  assert.equal(helper.accountTotal([{ account_id: ACC, amount: '1,,2' }]), null);
});

test('review 3: a ticked document with a blank amount is refused, not turned into an advance', () => {
  refusedPlain(() => editorPayload({ counterpart: 'party', party_name: 'A', amount: '10' }, { allocations: [{ doc: { invoice_id: INV, number: 'INV-1' }, amount: '  ' }] }), 'ALLOCATION_AMOUNT_REQUIRED');
});

test('review 8: a started account line (description, account or amount) must be completed or removed', () => {
  for (const line of [{ account_id: '', description: 'rent', amount: '' }, { account_id: ACC, description: '', amount: '' }, { account_id: '', description: '', amount: '5' }]) {
    refusedPlain(() => editorPayload({ counterpart: 'account' }, { accountLines: [line] }), 'LINE_INCOMPLETE');
    assert.equal(helper.accountTotal([line]), null);
  }
  assert.equal(editorPayload({ counterpart: 'account' }, { accountLines: [{ account_id: ACC, description: '', amount: '5' }, { account_id: '', description: ' ', amount: '' }] }).lines.length, 1, 'an untouched row is not a line');
});

test('review 7 and 6: idempotency keys are refused when too long, never cut; versions are integers only', () => {
  assert.equal(v.requestKey('k-1'), 'k-1');
  assert.equal(v.requestKey('', {}), undefined);
  refused(() => v.requestKey('x'.repeat(121)), 'INVALID_IDEMPOTENCY_KEY', 400);
  refused(() => v.requestKey(null, { idempotency_key: 'y'.repeat(200) }), 'INVALID_IDEMPOTENCY_KEY', 400);
  assert.equal(v.requestKey('z'.repeat(120)).length, 120);
  for (const bad of [true, false, null, undefined, '', '3.5', 3.5, '1e2', 'x', [3], -1]) assert.equal(v.versionOf(bad), null, `version ${JSON.stringify(bad)}`);
  assert.deepEqual([v.versionOf(3), v.versionOf('4')], [3, 4]);
});

test('review 9: only allowlisted detail values reach a message or the JSON', () => {
  for (const text of ['ACC:POSTING_ACCOUNT_MISSING:secret_table', 'ACC:CONTROL_ACCOUNT_BLOCKED:constructor', 'ACC:CONTROL_ACCOUNT_BLOCKED:__proto__', 'ACC:ACCOUNT_TYPE_NOT_PLAUSIBLE:tostring']) {
    const e = v.mapDatabaseError({ message: text });
    assert.equal(e.extra.detail, undefined, text);
    assert.doesNotMatch(`${e.message} ${e.extra.error_ar}`, /secret|constructor|proto|tostring/i, text);
  }
  assert.equal(v.mapDatabaseError({ message: 'ACC:POSTING_ACCOUNT_MISSING:payables' }).extra.detail, 'payables');
  assert.doesNotMatch(v.messageFor('POSTING_ACCOUNT_MISSING', 'en', 'hasOwnProperty'), /hasOwnProperty/);
});

test('review 5: a change of party clears the old VAT number and reference and takes the picked party\'s', () => {
  const form = { party_name: 'Acme', party_vat_number: '300000000000003', party_ref: 'P-1' };
  assert.deepEqual(helper.partyChange(form, 'Acme', null), { party_name: 'Acme' }, 'the same name keeps them');
  assert.deepEqual(helper.partyChange(form, ' acme ', null), { party_name: ' acme ' });
  assert.deepEqual(helper.partyChange(form, 'Acme Two', null), { party_name: 'Acme Two', party_vat_number: '', party_ref: '' });
  assert.deepEqual(helper.partyChange(form, 'Noor', { id: 'p-9', name: 'Noor', vat_number: '311111111111113' }), { party_name: 'Noor', party_vat_number: '311111111111113', party_ref: 'p-9' });
  assert.deepEqual(helper.partyChange(form, 'Acme', { id: 'p-2', name: 'Acme' }), { party_name: 'Acme', party_vat_number: '', party_ref: 'p-2' });
});

test('review 2: a chosen document missing from the current results is unresolved and blocks saving', () => {
  const docs = [{ invoice_id: INV, number: 'INV-1' }];
  const picked = { [INV]: { doc: docs[0], amount: '1' }, 'sales_invoice:9': { doc: { source_record_type: 'sales_invoice', source_external_id: '9' }, amount: '2' } };
  assert.deepEqual(helper.unresolvedAllocations(picked, { status: 'ready', rows: docs }).map(d => d.source_external_id), ['9']);
  assert.equal(helper.unresolvedAllocations(picked, { status: 'error', rows: [] }).length, 2, 'after a failed lookup every chosen document is unresolved');
  assert.equal(helper.unresolvedAllocations({}, { status: 'error', rows: [] }).length, 0);
});

test('review b: the create key is kept per form session in storage, and a broken storage still gives a key', () => {
  const store = new Map();
  const storage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, val) => store.set(k, val), removeItem: k => store.delete(k) };
  let n = 0;
  const make = () => `key-${++n}`;
  const first = helper.formSessionKey(storage, 'voucher-new:receipt', make);
  assert.equal(helper.formSessionKey(storage, 'voucher-new:receipt', make), first, 'a reload reuses the key');
  helper.forgetFormSessionKey(storage, 'voucher-new:receipt');
  assert.notEqual(helper.formSessionKey(storage, 'voucher-new:receipt', make), first, 'after a save a new form gets a new key');
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }, removeItem() { throw new Error('denied'); } };
  assert.match(helper.formSessionKey(broken, 'k', make), /^key-/);
  assert.doesNotThrow(() => helper.forgetFormSessionKey(broken, 'k'));
  assert.match(helper.formSessionKey(null, 'k', make), /^key-/);
});

test('review d: Excel cells starting with = + - @ are written as literal text, never formulas', async () => {
  const ExcelJS = require('exceljs');
  const { buildXlsx } = require('./sheets');
  const texts = ['=HYPERLINK("http://x","y")', '+1+1', '-2+3', '@SUM(A1)', '=1+1'];
  const buffer = await buildXlsx({ sheetName: 'T', columns: [{ key: 'party', header: 'Party' }], rows: texts.map(party => ({ party })) });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const cells = [];
  wb.worksheets[0].eachRow((row, i) => { if (i > 1) cells.push(row.getCell(1)); });
  assert.equal(cells.length, texts.length);
  for (const [i, cell] of cells.entries()) {
    assert.equal(cell.type, ExcelJS.ValueType.String, `${texts[i]} is a string cell`);
    assert.equal(cell.formula, undefined, `${texts[i]} has no formula`);
    assert.equal(cell.value, texts[i]);
  }
  assert.doesNotMatch(buffer.toString('latin1'), /<f>/, 'no formula element in the workbook');
});
