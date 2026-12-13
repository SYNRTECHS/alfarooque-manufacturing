'use strict';

/* Pure rules of the advisory side of Accounting setup (lib/accountingSetupAdvice.js) and the request checks of its
   store calls, without a database. Every account, date and figure here is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const setup = require('./accountingSetup');
const advice = require('./accountingSetupAdvice');
const store = require('./accountingSetupStore');

const throwsCode = (fn, code, status) => assert.throws(fn, error => {
  assert.ok(error instanceof setup.SetupError, `expected a SetupError, got ${error && error.message}`);
  assert.equal(error.code, code);
  if (status) assert.equal(error.status, status);
  return true;
});
const ID = '11111111-1111-4111-8111-111111111111', ID2 = '22222222-2222-4222-8222-222222222222';

test('SmartLife chart rows are reduced to the five evidence fields; names never leave the request', () => {
  const rows = advice.cleanSourceMetaRows({ rows: [
    { id: '7', account_num: ' 101 ', name: 'A private name', english_name: 'Another', parent_id: '0', account_type_id: '1', account_type: '1', account_type_name: 'Assets', branch_id: '0' },
    { id: 8, account_num: '20101', parent_id: 9, account_type: 2, account_type_name: 'liabilities' },
    { account_number: '3', source_type_name: 'Cost of goods sold', source_nature: 'debit', source_parent_id: '', source_account_id: '' },
    { account_num: '9' },
  ] });
  assert.deepEqual(rows, [
    { account_number: '101', source_account_id: '7', source_parent_id: null, source_type_name: 'Assets', source_nature: 'debit' },
    { account_number: '20101', source_account_id: '8', source_parent_id: '9', source_type_name: 'liabilities', source_nature: 'credit' },
    { account_number: '3', source_account_id: null, source_parent_id: null, source_type_name: 'Cost of goods sold', source_nature: 'debit' },
    { account_number: '9', source_account_id: null, source_parent_id: null, source_type_name: null, source_nature: null },
  ]);
  assert.ok(!JSON.stringify(rows).includes('private'), 'the account name is dropped');
  assert.deepEqual(advice.cleanSourceMetaRows([{ account_num: '1' }]).length, 1, 'a bare array is accepted too');
  throwsCode(() => advice.cleanSourceMetaRows(null), 'SOURCE_META_INVALID', 400);
  throwsCode(() => advice.cleanSourceMetaRows({ rows: [] }), 'SOURCE_META_INVALID');
  throwsCode(() => advice.cleanSourceMetaRows([{ name: 'no number' }]), 'SOURCE_META_INVALID');
  throwsCode(() => advice.cleanSourceMetaRows(['101']), 'SOURCE_META_INVALID');
  throwsCode(() => advice.cleanSourceMetaRows([{ account_num: '1', account_type_name: 'Equity' }]), 'SOURCE_META_INVALID');
  throwsCode(() => advice.cleanSourceMetaRows([{ account_num: '1', source_nature: 'left' }]), 'SOURCE_META_INVALID');
  throwsCode(() => advice.cleanSourceMetaRows([{ account_num: '1' }, { account_number: '1' }]), 'SOURCE_META_DUPLICATE');
  throwsCode(() => advice.cleanSourceMetaRows(Array.from({ length: 5001 }, (_, i) => ({ account_num: String(i) }))), 'SOURCE_META_INVALID');
  assert.deepEqual(advice.SOURCE_SECTIONS.length, 6);
});

test('type decisions and new accounts are checked before they reach the database', () => {
  assert.deepEqual(advice.cleanTypeItems([{ account_id: ID, account_type: 'Equity', extra: 1 }]), [{ account_id: ID, account_type: 'Equity' }]);
  throwsCode(() => advice.cleanTypeItems([]), 'INVALID_PATCH', 400);
  throwsCode(() => advice.cleanTypeItems('x'), 'INVALID_PATCH');
  throwsCode(() => advice.cleanTypeItems([{ account_id: 'x', account_type: 'Asset' }]), 'ACCOUNT_NOT_FOUND', 404);
  throwsCode(() => advice.cleanTypeItems([{ account_id: ID, account_type: 'asset' }]), 'INVALID_ACCOUNT_TYPE', 400);
  throwsCode(() => advice.cleanTypeItems([{ account_id: ID, account_type: 'Asset' }, { account_id: ID, account_type: 'Asset' }]), 'INVALID_PATCH');

  assert.deepEqual(advice.cleanNewAccount({ account_code: ' 1299 ', name: ' Control ', name_ar: ' مراقبة ', parent_id: ID, account_type: 'Asset', is_postable: false }),
    { account_code: '1299', name: 'Control', name_ar: 'مراقبة', parent_id: ID, account_type: 'Asset' });
  assert.deepEqual(advice.cleanNewAccount({ account_code: 'A-1.2', name: 'x', parent_id: '', account_type: null }), { account_code: 'A-1.2', name: 'x' });
  throwsCode(() => advice.cleanNewAccount(null), 'INVALID_PATCH');
  throwsCode(() => advice.cleanNewAccount({ account_code: '12 99', name: 'x' }), 'ACCOUNT_CODE_INVALID', 400);
  throwsCode(() => advice.cleanNewAccount({ account_code: '', name: 'x' }), 'ACCOUNT_CODE_INVALID');
  throwsCode(() => advice.cleanNewAccount({ account_code: '1'.repeat(41), name: 'x' }), 'ACCOUNT_CODE_INVALID');
  throwsCode(() => advice.cleanNewAccount({ account_code: '1', name: '  ' }), 'ACCOUNT_NAME_REQUIRED');
  throwsCode(() => advice.cleanNewAccount({ account_code: '1', name: 'x'.repeat(201) }), 'ACCOUNT_NAME_TOO_LONG');
  throwsCode(() => advice.cleanNewAccount({ account_code: '1', name: 'x', parent_id: 'abc' }), 'PARENT_NOT_FOUND', 404);
  throwsCode(() => advice.cleanNewAccount({ account_code: '1', name: 'x', account_type: 'Money' }), 'INVALID_ACCOUNT_TYPE');

  assert.deepEqual([advice.cleanCutoverQuery(null), advice.cleanCutoverQuery(''), advice.cleanCutoverQuery('2026-06-21')], [null, null, '2026-06-21']);
  throwsCode(() => advice.cleanCutoverQuery('soon'), 'INVALID_DATE', 400);
  throwsCode(() => advice.cleanCutoverQuery('2026-02-30'), 'INVALID_DATE');
});

test('the new refusals of v21 have a status and a message a person can act on', () => {
  for (const code of ['ACCOUNT_ALREADY_TYPED', 'SOURCE_META_INVALID', 'SOURCE_META_DUPLICATE', 'ACCOUNT_CODE_INVALID', 'ACCOUNT_CODE_EXISTS', 'PARENT_NOT_FOUND']) {
    const mapped = setup.mapDbError({ message: `ACC:${code}` });
    assert.ok(mapped && mapped.code === code && mapped.status >= 400 && mapped.status < 500 && mapped.message.length > 20, code);
    assert.ok(!/acc_|ACC:/.test(mapped.message), `${code}: no internal name in the message`);
  }
  assert.equal(setup.mapDbError({ message: 'ACC:ACCOUNT_ALREADY_TYPED', details: 'Account 1101 already has a type.' }).extra.detail, 'Account 1101 already has a type.');
});

test('progress counts are the database\'s counts; the percentage never rounds up to done', () => {
  assert.deepEqual(advice.typeProgress({ accounts: 837, typed: 836, untyped: 1, certain: 0, review: 1, no_evidence: 0 }),
    { accounts: 837, typed: 836, untyped: 1, certain: 0, review: 1, no_evidence: 0, typed_pct: 99 });
  assert.deepEqual(advice.typeProgress(null), { accounts: 0, typed: 0, untyped: 0, certain: 0, review: 0, no_evidence: 0, typed_pct: 0 });
  assert.equal(advice.typeProgress({ accounts: 4, typed: 4 }).typed_pct, 100);
});

/* What acc_setup_decisions() returns, reduced to what the rules read. */
const RAW = (over = {}) => ({
  opening_posted: false,
  account_types: { accounts: 30, typed: 10, untyped: 20, certain: 12, review: 6, no_evidence: 2, source_metadata_rows: 28 },
  posting_accounts: { mapped: ['bank', 'cash', 'sales'], unfit: ['cash'] },
  cutover: { configured_date: null, evaluated_date: '2026-06-21', evaluated_because: 'day_after_last_entry', last_entry_date: '2026-06-20', last_synced_at: '2026-06-20T10:00:00Z',
    after_last_entry: false, days_after_last_entry: 0, blockers: ['CUTOVER_MISMATCH'], ledger_fiscal_year_start: '2026-01-01', ledger_next_fiscal_year_start: '2027-01-01',
    ledger_year_opening_entries: 1, ledger_next_year_opening_entries: 0 },
  rounding: { evaluated_date: '2026-06-21', difference_as_stored: 0.0002, difference_as_stored_text: '0.0002', residual_rounded: 0, residual_rounded_text: '0.00',
    accounts_with_fraction_below_halala: 2, largest_decimal_places: 4, chosen_account: null },
  drafts: { count: 2, entries: [{ entry_id: 'd1' }, { entry_id: 'd2' }] },
  ...over,
});

test('every decision is open until the data shows it was taken', () => {
  const d = advice.buildDecisions(RAW());
  assert.deepEqual(d.open_keys, ['account_types', 'posting_accounts', 'cutover', 'rounding', 'drafts']);
  const [types, posting, cutover, rounding, drafts] = d.open;
  assert.deepEqual([types.untyped, types.certain, types.review, types.no_evidence, types.source_metadata_rows], [20, 12, 6, 2, 28]);
  assert.deepEqual([posting.missing, posting.missing_required, posting.unfit, posting.mapped, posting.total],
    [['output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'inventory'], ['output_vat', 'receivables', 'purchases', 'input_vat', 'payables'], ['cash'], 3, 9]);
  assert.deepEqual([cutover.state, cutover.configured_date, cutover.source_access_ends], ['not_set', null, advice.SOURCE_ACCESS_ENDS]);
  assert.deepEqual([rounding.difference_as_stored, rounding.residual_rounded, rounding.provisional_date, rounding.accounts_with_fraction_below_halala, rounding.largest_decimal_places], ['0.0002', '0.00', true, 2, 4]);
  assert.deepEqual([drafts.count, drafts.entries.length], [2, 2]);

  const all = { account_types: { accounts: 30, typed: 30, untyped: 0 }, posting_accounts: { mapped: setup.POSTING_KEY_NAMES, unfit: [] }, drafts: { count: 0, entries: [] },
    cutover: { ...RAW().cutover, configured_date: '2026-06-21', evaluated_because: 'configured', blockers: [] },
    rounding: { ...RAW().rounding, chosen_account: { id: ID, account_code: '5101', is_active: true, is_postable: true } } };
  assert.deepEqual(advice.buildDecisions(RAW(all)).open_keys, [], 'nothing open');
  assert.deepEqual(advice.buildDecisions({}).open_keys, ['posting_accounts', 'cutover'], 'an empty answer is not read as "all decided"');
  assert.deepEqual(advice.buildDecisions(null).open_keys, ['posting_accounts', 'cutover']);
});

test('a cutover date that is set but cannot be used is still an open decision', () => {
  const set = over => RAW({ cutover: { ...RAW().cutover, configured_date: '2027-01-01', evaluated_date: '2027-01-01', evaluated_because: 'configured', ...over } });
  let d = advice.buildDecisions(set({ blockers: ['SOURCE_YEAR_NOT_OPENED', 'NOTHING_TO_POST'] }));
  assert.equal(d.open.find(x => x.key === 'cutover').state, 'source_year_not_opened');
  d = advice.buildDecisions(set({ configured_date: '2026-07-01', evaluated_date: '2026-07-01', blockers: [], after_last_entry: true, days_after_last_entry: 10 }));
  assert.deepEqual([d.open.find(x => x.key === 'cutover').state, d.open.find(x => x.key === 'cutover').days_after_last_entry], ['after_last_entry', 10]);
  d = advice.buildDecisions(set({ configured_date: '2026-06-21', evaluated_date: '2026-06-21', blockers: ['OPENING_NOT_BALANCED'] }));
  assert.ok(!d.open_keys.includes('cutover'), 'a usable date is a taken decision');
  /* A what-if date neither closes nor opens the decision about the configured date. */
  d = advice.buildDecisions(set({ configured_date: '2026-06-21', evaluated_date: '2027-01-01', evaluated_because: 'requested', blockers: ['SOURCE_YEAR_NOT_OPENED'] }));
  assert.ok(!d.open_keys.includes('cutover'));
  /* Once the opening stands, the date, the residual and the drafts are behind us. */
  assert.deepEqual(advice.buildDecisions(RAW({ opening_posted: true })).open_keys, ['account_types', 'posting_accounts']);
});

test('the rounding decision: open only while there is a residual and no usable account is recorded', () => {
  const r = over => advice.buildDecisions(RAW({ rounding: { ...RAW().rounding, ...over } })).open_keys.includes('rounding');
  assert.equal(r({}), true);
  assert.equal(r({ difference_as_stored: 0, residual_rounded: 0 }), false, 'no residual: nothing to decide');
  assert.equal(r({ difference_as_stored: 0, residual_rounded: -0.01 }), true, 'balanced as stored but not once rounded to halalas');
  assert.equal(r({ chosen_account: { id: ID, is_active: true, is_postable: true } }), false);
  assert.equal(r({ chosen_account: { id: ID, is_active: false, is_postable: true } }), true);
  assert.equal(r({ chosen_account: { id: ID, is_active: true, is_postable: false } }), true);
  assert.equal(r({ evaluated_date: null }), false, 'no date, no figure: the cutover decision covers it');
});

test('cutover options: a year-start cutover needs a close the old ERP can no longer give once access has ended', () => {
  const c = RAW().cutover;
  const [next, inside] = advice.cutoverOptions(c, '2026-12-19');
  assert.deepEqual([next.code, next.date, next.source_year_end, next.needs_source_year_close, next.source_year_opened, next.obtainable, next.source_access_ends],
    ['next_year_start', '2027-01-01', '2026-12-31', true, false, false, '2026-12-19']);
  assert.deepEqual([inside.code, inside.earliest_date, inside.latest_date, inside.needs_source_year_close, inside.obtainable, inside.carries, inside.leaves_out],
    ['inside_synchronized_year', '2026-01-01', '2026-06-21', false, true, 'year_opening_plus_movement_with_profit_and_loss', 'source_entries_on_or_after_cutover_and_drafts']);
  assert.equal(advice.cutoverOptions(c, '2026-12-31')[0].obtainable, false, 'access ending on the last day of the year is still too early to close it');
  assert.equal(advice.cutoverOptions(c, '2027-01-15')[0].obtainable, true);
  assert.equal(advice.cutoverOptions(c, null)[0].obtainable, true, 'no end of access known: not ruled out');
  assert.equal(advice.cutoverOptions({ ...c, ledger_next_year_opening_entries: 1 }, '2026-12-19')[0].obtainable, true, 'the old ERP already opened that year');
  assert.equal(advice.cutoverOptions({ ...c, ledger_year_opening_entries: 0 }, '2026-12-19')[1].obtainable, false);
  assert.deepEqual(advice.cutoverOptions({}), []);
  assert.deepEqual(advice.cutoverOptions(null), []);
  assert.match(advice.SOURCE_ACCESS_ENDS, /^\d{4}-\d{2}-\d{2}$/);
});

/* acc_setup_status() of a company that looks finished except for what the decisions know. */
const STATUS = {
  chart: { accounts: 30, imported: 30, without_type: 0 }, source: { accounts: 30, not_in_chart: 0, unposted: 0 },
  posting_accounts: setup.POSTING_KEY_NAMES.map(key => ({ key, type_ok: true, is_active: true, is_postable: true })),
  tax_codes: { total: 2, active: 2 }, periods: { total: 12, closed: 0, cutover_period: '2027-01' }, cutover_date: '2027-01-01',
  switches: { native_invoice_issuing_enabled: true, native_bill_posting_enabled: true }, native: {}, opening_balance: null,
};

test('the overview does not call a cutover date "in place" when the decisions say it cannot be used', () => {
  const plain = setup.buildOverview(STATUS, setup.NATIVE_REQUIRED_KEYS);
  assert.deepEqual(plain.checklist.map(c => [c.key, c.state]), [['chart', 'done'], ['posting_accounts', 'done'], ['tax_codes', 'done'], ['periods', 'done'], ['cutover', 'done'], ['opening_balance', 'todo'], ['native_posting', 'done']],
    'without the decisions the overview is what it was');
  assert.equal(plain.open_decisions, null);

  const unusable = advice.buildDecisions(RAW({ account_types: { accounts: 30, typed: 30, untyped: 0 }, posting_accounts: { mapped: setup.POSTING_KEY_NAMES, unfit: [] },
    cutover: { ...RAW().cutover, configured_date: '2027-01-01', evaluated_date: '2027-01-01', evaluated_because: 'configured', blockers: ['SOURCE_YEAR_NOT_OPENED'] } }));
  const o = setup.buildOverview(STATUS, setup.NATIVE_REQUIRED_KEYS, unusable);
  assert.deepEqual(o.checklist.map(c => [c.key, c.state]), [['chart', 'done'], ['decisions', 'todo'], ['posting_accounts', 'done'], ['tax_codes', 'done'], ['periods', 'done'], ['cutover', 'warn'],
    ['opening_balance', 'todo'], ['native_posting', 'done']]);
  assert.deepEqual([o.checklist[1].open, o.checklist[1].count, o.checklist[5].problem, o.open_decisions], [['cutover', 'rounding', 'drafts'], 3, 'source_year_not_opened', ['cutover', 'rounding', 'drafts']]);
  assert.deepEqual(o.cutover_gaps.map(g => g.code), ['OPENING_NOT_POSTED', 'CUTOVER_SOURCE_YEAR_NOT_OPENED', 'ROUNDING_ACCOUNT_NOT_CHOSEN']);
  assert.deepEqual([o.cutover_gaps[2].difference, o.cutover_gaps[2].residual, o.cutover_gaps[2].date], ['0.0002', '0.00', '2026-06-21']);

  const late = advice.buildDecisions(RAW({ cutover: { ...RAW().cutover, configured_date: '2026-07-01', evaluated_because: 'configured', blockers: [], after_last_entry: true, days_after_last_entry: 10 } }));
  const lateOverview = setup.buildOverview({ ...STATUS, cutover_date: '2026-07-01', chart: { accounts: 30, imported: 30, without_type: 20 } }, setup.NATIVE_REQUIRED_KEYS, late);
  assert.deepEqual([lateOverview.checklist.find(c => c.key === 'cutover').state, lateOverview.cutover_gaps.map(g => g.code).includes('CUTOVER_AFTER_LAST_SOURCE_ENTRY')], ['warn', true]);
  assert.deepEqual([lateOverview.checklist[0].state, lateOverview.checklist[0].suggested_certain, lateOverview.checklist[0].suggested_review, lateOverview.checklist[0].no_evidence], ['warn', 12, 6, 2]);

  const none = setup.buildOverview({ ...STATUS, cutover_date: '2026-06-21', opening_balance: { journal_number: 'JE-1' } }, setup.NATIVE_REQUIRED_KEYS, advice.buildDecisions({
    opening_posted: true, account_types: { untyped: 0 }, posting_accounts: { mapped: setup.POSTING_KEY_NAMES, unfit: [] } }));
  assert.deepEqual([none.checklist[1].key, none.checklist[1].state, none.checklist[1].count, none.checklist.every(c => c.state === 'done')], ['decisions', 'done', 0, true]);
});

/* A stand-in for the service-role client: records the calls and answers what the test tells it to. */
function fakeDb(answers = {}) {
  const calls = [];
  return { calls, rpc: async (fn, args) => { calls.push([fn, args]); const a = answers[fn]; return typeof a === 'function' ? a(args) : a || { data: {}, error: null }; } };
}

test('store: bad requests are refused before any database call; good ones call exactly one function', async () => {
  const sb = fakeDb({ acc_apply_account_types: { data: { applied: 1 }, error: null } });
  await assert.rejects(async () => store.applyTypes(sb, { items: [{ account_id: 'x', account_type: 'Asset' }] }, ID), e => e.code === 'ACCOUNT_NOT_FOUND');
  await assert.rejects(async () => store.applyTypes(sb, {}, ID), e => e.code === 'INVALID_PATCH');
  await assert.rejects(async () => store.acceptCertain(sb, { heading_id: 'x' }, ID), e => e.code === 'ACCOUNT_NOT_FOUND' && e.status === 404);
  await assert.rejects(async () => store.loadSourceMeta(sb, { rows: [{ name: 'x' }] }, ID), e => e.code === 'SOURCE_META_INVALID');
  await assert.rejects(async () => store.headingAccounts(sb, 'x'), e => e.code === 'ACCOUNT_NOT_FOUND');
  await assert.rejects(async () => store.createAccount(sb, { account_code: '1 2', name: 'x' }, ID), e => e.code === 'ACCOUNT_CODE_INVALID');
  await assert.rejects(async () => store.decisions(sb, 'soon'), e => e.code === 'INVALID_DATE');
  await assert.rejects(async () => store.setRoundingAccount(sb, {}, ID), e => e.code === 'ACCOUNT_NOT_FOUND' && e.status === 400);
  await assert.rejects(async () => store.setRoundingAccount(sb, { account_id: 'x' }, ID), e => e.code === 'ACCOUNT_NOT_FOUND');
  assert.deepEqual(sb.calls, [], 'nothing reached the database');

  assert.deepEqual(await store.applyTypes(sb, { items: [{ account_id: ID2, account_type: 'Equity' }] }, ID), { applied: 1 });
  await store.setRoundingAccount(sb, { account_id: null }, ID);
  assert.deepEqual(sb.calls, [['acc_apply_account_types', { p_items: [{ account_id: ID2, account_type: 'Equity' }], p_actor: ID, p_batch: null }],
    ['acc_set_opening_rounding_account', { p_account: null, p_actor: ID }]]);
});

test('store: reading suggestions, evidence or decisions calls only read functions', async () => {
  const sb = fakeDb({
    acc_account_type_suggestions: { data: { rows: [], groups: [], summary: { accounts: 4, typed: 1, untyped: 3, certain: 2, review: 1, no_evidence: 0 } }, error: null },
    acc_posting_account_recommendations: { data: { keys: [{ key: 'sales', reason: 'sole_account' }, { key: 'inventory', reason: 'no_evidence' }] }, error: null },
    acc_setup_decisions: { data: RAW(), error: null },
  });
  const s = await store.typeSuggestions(sb);
  assert.deepEqual([s.progress.typed, s.progress.untyped, s.progress.typed_pct, s.account_types], [1, 3, 25, setup.ACCOUNT_TYPES]);
  const r = await store.postingRecommendations(sb);
  assert.deepEqual(r.keys.map(k => [k.key, k.types, k.required_for_posting]), [['sales', ['Revenue'], true], ['inventory', ['Asset'], false]]);
  const d = await store.decisions(sb, '2026-06-21');
  assert.equal(d.open_keys.length, 5);
  assert.deepEqual(sb.calls.map(c => c[0]), ['acc_account_type_suggestions', 'acc_posting_account_recommendations', 'acc_setup_decisions']);
  assert.deepEqual(sb.calls[2][1], { p_cutover: '2026-06-21' });
});

test('store: the overview folds the decisions in, and says so plainly when v21 is not applied yet', async () => {
  const withDecisions = fakeDb({ acc_setup_status: { data: STATUS, error: null }, acc_setup_decisions: { data: RAW(), error: null } });
  const o = await store.status(withDecisions);
  assert.deepEqual([o.decisions_unavailable, o.checklist[1].key, o.checklist[1].state, o.checklist[1].count], [false, 'decisions', 'todo', 5]);

  const missing = fakeDb({ acc_setup_status: { data: STATUS, error: null },
    acc_setup_decisions: { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.acc_setup_decisions in the schema cache' } } });
  const old = await store.status(missing);
  assert.deepEqual([old.decisions_unavailable, old.checklist.length, old.checklist.some(c => c.key === 'decisions'), old.open_decisions], [true, 7, false, null]);

  const broken = fakeDb({ acc_setup_status: { data: STATUS, error: null }, acc_setup_decisions: { data: null, error: { code: 'XX000', message: 'boom at acc_secret_table' } } });
  await assert.rejects(async () => store.status(broken), e => e.code === 'SETUP_FAILED' && !/acc_secret_table/.test(e.message), 'any other failure is a failure, with no internal name in the message');
});

test('treatment hints come from the account name or an inheriting heading, and never invent a type where the chart cannot tell', () => {
  const row = (id, code, name, parent, postable = true) => ({ account_id: id, account_code: code, name, name_ar: name, parent_id: parent, is_postable: postable });
  const rows = advice.annotateTreatments([
    row('h1', '901', 'مخصص اهلاك ممتلكات ومعدات (رئيسي)', null, false),
    row('a1', '90101', 'Vehicles', 'h1'),                                   // inherits from its heading
    row('a2', '902', 'مخصص ديون مشكوك في تحصيلها', null),
    row('h2', '903', 'الدائنون المحليون', null, false),
    row('a3', '90301', 'Some Supplier Trading Co.', 'h2'),                   // a supplier named only by its company name
    row('h3', '904', 'حقوق الملكية', null, false),
    row('a4', '90401', 'A partner', 'h3'),                                    // owner account: no type suggested
    row('a5', '905', 'مصلحة الزكاة والضريبة - ضريبة القيمة المضافة المستحقة', null), // VAT, although the name also says zakat
    row('a6', '906', 'ملغي', 'h2'),                                           // cancelled wins over the supplier heading
    row('a7', '907', 'Plain account', null),
  ]);
  const t = Object.fromEntries(rows.map(r => [r.account_code, r.treatment && [r.treatment.code, r.treatment.suggest, r.treatment.contra, r.treatment.from]]));
  assert.deepEqual(t['901'], ['accumulated_depreciation', 'Asset', true, '901']);
  assert.deepEqual(t['90101'], ['accumulated_depreciation', 'Asset', true, '901']);
  assert.deepEqual(t['902'], ['doubtful_debts', 'Asset', true, '902']);
  assert.deepEqual(t['90301'], ['trade_payables', 'Liability', false, '903']);
  assert.deepEqual(t['904'], ['equity_heading', 'Equity', false, '904']);
  assert.deepEqual(t['90401'], ['owner_accounts', null, false, '904']);
  assert.deepEqual(t['905'], ['vat_payable', 'Liability', false, '905']);
  assert.deepEqual(t['906'], ['cancelled', null, false, '906']);
  assert.equal(t['907'], null);
  assert.equal(rows.find(r => r.account_code === '90101').treatment.inherited, true);
});

test('a group decision label is optional and only takes the heading form', () => {
  assert.equal(advice.cleanBatchLabel(undefined), null);
  assert.equal(advice.cleanBatchLabel('heading:20201'), 'heading:20201');
  throwsCode(() => advice.cleanBatchLabel('heading:20201; drop'), 'INVALID_PATCH');
  throwsCode(() => advice.cleanBatchLabel('anything'), 'INVALID_PATCH');
});
