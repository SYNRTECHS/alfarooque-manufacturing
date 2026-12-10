'use strict';

/* Pure rules of Accounting setup (lib/accountingSetup.js) and the request checks of its store, without a database. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const setup = require('./accountingSetup');
const store = require('./accountingSetupStore');

const throwsCode = (fn, code, status) => assert.throws(fn, error => {
  assert.ok(error instanceof setup.SetupError, `expected a SetupError, got ${error && error.message}`);
  assert.equal(error.code, code);
  if (status) assert.equal(error.status, status);
  return true;
});
const rejectsCode = (promise, code, status) => assert.rejects(promise, error => { assert.equal(error.code, code); if (status) assert.equal(error.status, status); return true; });
const ID = '11111111-1111-4111-8111-111111111111';

test('dates, decimals and ids are checked strictly', () => {
  assert.deepEqual(['2026-12-11', '2024-02-29'].map(setup.isIsoDate), [true, true]);
  assert.deepEqual(['2026-02-30', '2026-13-01', '2026-1-1', '11/12/2026', '', null, 20261211, '2026-12-11T00:00:00Z'].map(setup.isIsoDate), [false, false, false, false, false, false, false, false]);
  assert.deepEqual(['0', '1305', '1305.5', '123456789012345.1234'].map(setup.isDecimalText), [true, true, true, true]);
  assert.deepEqual(['', '-1', '1,305.00', '1e3', '1.23456', ' 1', 1305, null, '1.'].map(setup.isDecimalText), [false, false, false, false, false, false, false, false, false]);
  assert.deepEqual([setup.isUuid(ID), setup.isUuid('x'), setup.isUuid(null)], [true, false, false]);
});

test('the nine posting keys and the types each accepts', () => {
  assert.deepEqual(setup.POSTING_KEY_NAMES, ['sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'inventory', 'cash', 'bank']);
  assert.deepEqual([setup.postingTypeOk('sales', 'Revenue'), setup.postingTypeOk('sales', 'Asset'), setup.postingTypeOk('purchases', 'Asset'), setup.postingTypeOk('input_vat', 'Liability'),
    setup.postingTypeOk('bank', 'Liability'), setup.postingTypeOk('bank', null), setup.postingTypeOk('petty', 'Asset')], [true, false, true, true, false, false, false]);
  for (const def of setup.POSTING_KEYS) assert.ok(def.en && def.ar && def.use_en && def.use_ar && def.types.every(t => setup.ACCOUNT_TYPES.includes(t)), def.key);
});

test('the keys native posting needs are the ones lib/nativeDocuments.js enforces', () => {
  const source = fs.readFileSync(path.join(__dirname, 'nativeDocuments.js'), 'utf8');
  const match = /const REQUIRED_POSTING_KEYS = \[([^\]]+)\]/.exec(source);
  assert.ok(match, 'REQUIRED_POSTING_KEYS is still declared in lib/nativeDocuments.js');
  assert.deepEqual(match[1].split(',').map(part => part.trim().replace(/'/g, '')), setup.NATIVE_REQUIRED_KEYS);
});

test('account patch: only known fields, each validated', () => {
  assert.deepEqual(setup.cleanAccountPatch({ name: '  Rent  ', name_ar: ' إيجار ', account_type: 'Expense', is_postable: true, is_active: false, id: 'ignored', account_code: '9', parent_id: 'x' }),
    { name: 'Rent', name_ar: 'إيجار', account_type: 'Expense', is_postable: true, is_active: false });
  assert.deepEqual(setup.cleanAccountPatch({ account_type: null, apply_type_to_untyped_descendants: false }), { account_type: '', apply_type_to_untyped_descendants: false });
  throwsCode(() => setup.cleanAccountPatch({ name: ' ' }), 'ACCOUNT_NAME_REQUIRED', 400);
  throwsCode(() => setup.cleanAccountPatch({ name: 'x'.repeat(201) }), 'ACCOUNT_NAME_TOO_LONG', 400);
  throwsCode(() => setup.cleanAccountPatch({ account_type: 'Money' }), 'INVALID_ACCOUNT_TYPE', 400);
  throwsCode(() => setup.cleanAccountPatch({ is_active: 'false' }), 'INVALID_PATCH', 400);
  throwsCode(() => setup.cleanAccountPatch({ apply_type_to_untyped_descendants: true }), 'INVALID_PATCH', 400);
  throwsCode(() => setup.cleanAccountPatch([]), 'INVALID_PATCH', 400);
  throwsCode(() => setup.cleanAccountPatch(null), 'INVALID_PATCH', 400);
});

test('tax code: add needs code, name and rate; edit needs an id and something to change', () => {
  assert.deepEqual(setup.cleanTaxCode({ code: ' VAT15 ', name: 'Standard', rate_pct: 15, tax_type: 'vat', junk: 1 }), { code: 'VAT15', name: 'Standard', tax_type: 'vat', rate_pct: '15' });
  assert.deepEqual(setup.cleanTaxCode({ id: ID, is_active: false }, { editing: true }), { id: ID, is_active: false });
  assert.deepEqual(setup.cleanTaxCode({ id: ID, rate_pct: '5.25' }, { editing: true }), { id: ID, rate_pct: '5.25' });
  throwsCode(() => setup.cleanTaxCode({ name: 'x', rate_pct: '15' }), 'TAX_CODE_REQUIRED');
  throwsCode(() => setup.cleanTaxCode({ code: 'x', rate_pct: '15' }), 'TAX_NAME_REQUIRED');
  throwsCode(() => setup.cleanTaxCode({ code: 'x', name: 'x' }), 'INVALID_TAX_RATE');
  for (const rate of ['100', '-1', '15%', '1.23456', 'abc', '']) throwsCode(() => setup.cleanTaxCode({ code: 'x', name: 'x', rate_pct: rate }), 'INVALID_TAX_RATE');
  throwsCode(() => setup.cleanTaxCode({ code: 'x', name: 'x', rate_pct: '15', tax_type: 'gst' }), 'INVALID_TAX_TYPE');
  throwsCode(() => setup.cleanTaxCode({ id: 'nope', name: 'x' }, { editing: true }), 'INVALID_PATCH');
  throwsCode(() => setup.cleanTaxCode({ id: ID }, { editing: true }), 'INVALID_PATCH');
  throwsCode(() => setup.cleanTaxCode({ id: ID, is_active: 'no' }, { editing: true }), 'INVALID_PATCH');
});

test('database errors become a status, a code and a message; nothing else leaks', () => {
  const closed = setup.mapDbError({ message: 'ACC:PERIOD_CLOSED', details: 'Period 2026-12 is closed.' });
  assert.deepEqual([closed.status, closed.code, closed.extra.detail], [409, 'PERIOD_CLOSED', 'Period 2026-12 is closed.']);
  const type = setup.mapDbError({ message: 'ACC:ACCOUNT_TYPE_NOT_PLAUSIBLE:sales' });
  assert.deepEqual([type.status, type.code, type.extra.key], [409, 'ACCOUNT_TYPE_NOT_PLAUSIBLE', 'sales']);
  assert.equal(setup.mapDbError({ message: 'ACC:STALE_PREVIEW' }).status, 409);
  assert.equal(setup.mapDbError({ message: 'invalid input syntax for type date: "x"' }).code, 'INVALID_INPUT');
  assert.equal(setup.mapDbError({ message: 'relation "acc_secret_table" does not exist' }), null);
  assert.equal(setup.mapDbError({ message: 'ACC:SOMETHING_NEW' }), null);
  assert.equal(setup.mapDbError(null), null);
  for (const [code, [status, message]] of Object.entries(setup.ERRORS)) {
    assert.ok([400, 404, 409].includes(status), code);
    assert.ok(message.length > 10 && !/acc_|ACC:|select |uuid/i.test(message), `${code} has a plain message`);
  }
});

test('overview of an empty system: everything to do, native posting blocked, nothing invented', () => {
  const o = setup.buildOverview({ chart: { accounts: 0, imported: 0, without_type: 0 }, posting_accounts: [], tax_codes: { total: 0, active: 0 }, periods: { total: 0, closed: 0 },
    cutover_date: null, opening_balance: null, opening_reversals: 0, switches: { native_invoice_issuing_enabled: false, native_bill_posting_enabled: false },
    native: { posted_entries: 0, before_cutover: 0, unsanctioned: 0 }, source: { accounts: 837, not_in_chart: 837, unposted: 12 } }, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual(o.checklist.map(c => [c.key, c.state]), [['chart', 'todo'], ['posting_accounts', 'todo'], ['tax_codes', 'todo'], ['periods', 'todo'], ['cutover', 'todo'], ['opening_balance', 'todo'], ['native_posting', 'todo']]);
  assert.deepEqual([o.posting_accounts.mapped, o.posting_accounts.total, o.posting_accounts.missing.length], [0, 9, 9]);
  assert.deepEqual(o.posting_blockers.map(b => b.code), ['POSTING_ACCOUNTS_MISSING', 'BILL_POSTING_OFF', 'INVOICE_ISSUING_OFF']);
  assert.deepEqual(o.posting_blockers[0].keys, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual(o.cutover_gaps.map(g => g.code), ['CHART_NOT_IMPORTED', 'CUTOVER_NOT_SET', 'NO_PERIODS', 'SOURCE_UNPOSTED_ENTRIES']);
  const blank = setup.buildOverview(null, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual([blank.checklist.length, blank.cutover_date, blank.opening_balance, blank.chart], [7, null, null, {}]);
});

test('overview of a configured system: done where it is done, warnings where something is still open', () => {
  const row = (key, type, extra = {}) => ({ key, account_id: ID, account_code: '1', name: 'x', account_type: type, is_active: true, is_postable: true, type_ok: true, ...extra });
  const all = setup.POSTING_KEYS.map(def => row(def.key, def.types[0]));
  const status = { chart: { accounts: 837, imported: 837, without_type: 12 }, posting_accounts: all, tax_codes: { total: 3, active: 2 },
    periods: { total: 12, closed: 2, first_day: '2026-01-01', last_day: '2026-12-31', cutover_period: '2026-12', today_closed: null }, cutover_date: '2026-12-11',
    opening_balance: { id: ID, journal_number: 'JE-2026-00001', total: 100, line_count: 5, posted_at: 'x', cutover_date: '2026-12-11' }, opening_reversals: 1,
    switches: { native_invoice_issuing_enabled: false, native_bill_posting_enabled: true }, native: { posted_entries: 9, before_cutover: 0, unsanctioned: 0 }, source: { accounts: 837, not_in_chart: 0, unposted: 0 } };
  const o = setup.buildOverview(status, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual(o.checklist.map(c => c.state), ['warn', 'done', 'done', 'done', 'done', 'done', 'done']);
  assert.deepEqual(o.posting_blockers.map(b => b.code), ['INVOICE_ISSUING_OFF']);
  assert.deepEqual(o.cutover_gaps, [{ code: 'ACCOUNTS_WITHOUT_TYPE', count: 12 }]);
  assert.deepEqual([o.checklist[5].journal_number, o.checklist[5].reversals, o.checklist[6].native_bill_posting_enabled, o.checklist[6].native_invoice_issuing_enabled], ['JE-2026-00001', 1, true, false]);

  // inventory missing is a warning, not a blocker; an account that stopped fitting is a blocker; so is a closed current period
  const withoutInventory = setup.buildOverview({ ...status, posting_accounts: all.filter(r => r.key !== 'inventory') }, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual([withoutInventory.checklist[1].state, withoutInventory.posting_blockers.map(b => b.code)], ['warn', ['INVOICE_ISSUING_OFF']]);
  const unfit = setup.buildOverview({ ...status, posting_accounts: all.map(r => (r.key === 'cash' ? { ...r, is_active: false } : r)), periods: { ...status.periods, today_closed: '2026-12' } }, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual([unfit.checklist[1].state, unfit.checklist[3].state, unfit.posting_blockers.map(b => b.code)], ['todo', 'warn', ['POSTING_ACCOUNTS_UNFIT', 'INVOICE_ISSUING_OFF', 'TODAY_PERIOD_CLOSED']]);
});

test('trial balance sheet: Arabic headers and names, numbers stay numbers, empty accounts left out, one totals row', () => {
  const tb = { rows: [
    { account_code: '1', name: 'Assets', name_ar: 'الأصول', account_type: 'Asset', level: 0, opening_debit: 100, opening_credit: 0, debit: 20, credit: 5, closing_debit: 115, closing_credit: 0 },
    { account_code: '1101', name: 'Cash', name_ar: null, account_type: null, level: 2, opening_debit: '100.0000', opening_credit: 0, debit: 20, credit: 5, closing_debit: 115, closing_credit: 0 },
    { account_code: '5', name: 'Unused', name_ar: 'غير مستخدم', account_type: 'Expense', level: 0, opening_debit: 0, opening_credit: 0, debit: 0, credit: 0, closing_debit: 0, closing_credit: 0 },
  ], totals: { opening_debit: 100, opening_credit: 100, debit: 20, credit: 20, closing_debit: 115, closing_credit: 115 } };
  const ar = setup.trialBalanceSheet(tb, 'ar');
  assert.deepEqual([ar.rtl, ar.sheetName, ar.columns.length, ar.columns[0].header, ar.columns[8].header], [true, 'ميزان المراجعة', 9, 'رقم الحساب', 'رصيد ختامي دائن']);
  assert.deepEqual(ar.rows.map(r => r.code), ['1', '1101', '']);
  assert.deepEqual([ar.rows[0].name, ar.rows[0].type, ar.rows[1].name, ar.rows[1].type, ar.rows[1].opening_debit, typeof ar.rows[1].opening_debit], ['الأصول', 'أصول', '    Cash', '', 100, 'number']);
  assert.deepEqual([ar.rows[2].name, ar.rows[2].closing_debit, ar.rows[2].closing_credit], ['الإجمالي', 115, 115]);
  const en = setup.trialBalanceSheet(tb, 'en');
  assert.deepEqual([en.rtl, en.sheetName, en.columns[1].header, en.rows[0].name, en.rows[0].type, en.rows[2].name], [false, 'Trial balance', 'Name', 'Assets', 'Asset', 'Total']);
  assert.ok(en.sheetName.length <= 31 && ar.sheetName.length <= 31);
});

/* A stand-in client that records what would be sent to the database. */
function fakeDb(settings = { cutover_date: '2026-12-11' }) {
  const calls = [];
  const sb = {
    calls,
    rpc: async (fn, args) => { calls.push([fn, args]); return { data: { ok: true, fn }, error: null }; },
    from: () => ({ select: () => ({ limit: () => ({ maybeSingle: async () => ({ data: settings, error: null }) }) }) }),
  };
  return sb;
}

test('posting an opening balance needs the date, the previewed total as text and the typed confirmation', async () => {
  const sb = fakeDb();
  const good = { cutover_date: '2026-12-11', expected_total: '1305.2500', confirm: ' POST OPENING 2026-12-11 ' };
  assert.equal(store.confirmationText('2026-12-11'), 'POST OPENING 2026-12-11');
  await store.postOpening(sb, good, ID);
  assert.deepEqual(sb.calls[0], ['acc_post_opening_balance', { p_cutover: '2026-12-11', p_expected_total: '1305.2500', p_actor: ID, p_rounding_account: null }]);
  await store.postOpening(sb, { ...good, rounding_account_id: ID }, ID);
  assert.equal(sb.calls[1][1].p_rounding_account, ID);
  const refuse = async (body, code) => { try { await store.postOpening(sb, body, ID); assert.fail('accepted'); } catch (error) { assert.equal(error.code, code); assert.equal(error.status, 400); } };
  await refuse({ ...good, cutover_date: '2026-13-01' }, 'CUTOVER_DATE_REQUIRED');
  await refuse({ ...good, expected_total: 1305.25 }, 'STALE_PREVIEW');
  await refuse({ ...good, expected_total: '' }, 'STALE_PREVIEW');
  await refuse({ ...good, confirm: 'yes' }, 'CONFIRMATION_REQUIRED');
  await refuse({ ...good, confirm: 'POST OPENING 2026-12-12' }, 'CONFIRMATION_REQUIRED');
  await refuse({ ...good, rounding_account_id: 'nope' }, 'ACCOUNT_NOT_FOUND');
  await refuse(null, 'CUTOVER_DATE_REQUIRED');
  assert.equal(sb.calls.length, 2, 'a refused request never reaches the database');
});

test('store request checks: reasons, ids, years, dates; database refusals keep their code', async () => {
  const sb = fakeDb();
  throwsCode(() => store.setPeriodClosed(sb, { id: ID, reason: '  ' }, ID, true), 'REASON_REQUIRED', 400);
  throwsCode(() => store.setPeriodClosed(sb, { id: 'x', reason: 'ok' }, ID, true), 'PERIOD_NOT_FOUND', 404);
  await store.setPeriodClosed(sb, { id: ID, reason: ' month reviewed ' }, ID, true);
  await store.setPeriodClosed(sb, { id: ID, reason: 'late bill' }, ID, false);
  assert.deepEqual(sb.calls.map(c => [c[0], c[1].p_reason]), [['acc_close_period', 'month reviewed'], ['acc_reopen_period', 'late bill']]);
  throwsCode(() => store.createYear(sb, { year: '20x6' }, ID), 'INVALID_YEAR', 400);
  throwsCode(() => store.createYear(sb, { year: 1999 }, ID), 'INVALID_YEAR', 400);
  throwsCode(() => store.setCutover(sb, { cutover_date: '11-12-2026' }, ID), 'CUTOVER_DATE_REQUIRED', 400);
  await store.setCutover(sb, { cutover_date: '2026-12-11', reason: '' }, ID);
  assert.deepEqual(sb.calls[2], ['acc_set_cutover_date', { p_date: '2026-12-11', p_reason: null, p_actor: ID }]);
  throwsCode(() => store.setPostingAccount(sb, { key: 'petty', account_id: ID }, ID), 'INVALID_POSTING_KEY', 400);
  throwsCode(() => store.setPostingAccount(sb, { key: 'cash', account_id: '' }, ID), 'ACCOUNT_NOT_FOUND', 400);
  throwsCode(() => store.reverseOpening(sb, {}, ID), 'REASON_REQUIRED', 400);
  await rejectsCode(store.trialBalance(sb, '2026-12-11', '2026-12-01'), 'INVALID_DATE_RANGE', 400);
  await rejectsCode(store.trialBalance(sb, '2026-02-30', '2026-12-01'), 'INVALID_DATE_RANGE', 400);
  await rejectsCode(store.openingPreview(sb, 'tomorrow'), 'INVALID_DATE', 400);
  const before = sb.calls.length;
  await store.trialBalance(sb, undefined, '2026-12-31');
  assert.deepEqual(sb.calls[before], ['acc_native_trial_balance', { p_from: '2026-12-11', p_to: '2026-12-31' }], 'defaults to the cutover date');
  await store.openingPreview(sb);
  assert.deepEqual(sb.calls[before + 1], ['acc_opening_balance_preview', { p_cutover: '2026-12-11' }]);
  const none = await store.openingPreview(fakeDb({ cutover_date: null }));
  assert.deepEqual([none.cutover_date, none.blockers, none.can_post, none.rows], [null, ['CUTOVER_NOT_SET'], false, []]);

  const failing = { rpc: async () => ({ data: null, error: { message: 'ACC:OPENING_ALREADY_POSTED' } }) };
  await rejectsCode(store.reverseOpening(failing, { reason: 'x' }, ID), 'OPENING_ALREADY_POSTED', 409);
  const broken = { rpc: async () => ({ data: null, error: { message: 'connection to 10.0.0.5 refused: password authentication failed' } }) };
  await assert.rejects(store.status(broken), error => { assert.equal(error.status, 500); assert.equal(error.code, 'SETUP_FAILED'); assert.ok(!/10\.0\.0\.5|password/.test(error.message)); return true; });
});
