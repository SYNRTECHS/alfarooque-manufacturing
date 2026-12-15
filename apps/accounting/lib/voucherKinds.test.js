'use strict';

/* The voucher kinds added after receipts and payments (design steps 4-6), over the shared lib/vouchers.js,
   lib/vouchersStore.js and lib/vouchersRoutes.js: what each request may carry, what the page sends, where each path
   leads in the permission registry and in middleware.js, which action each method asks for, and that every route file
   answers 401 JSON without a session through the real lib/http.js. No database (lib/voucherKinds.db.test.js has the
   PGlite cases). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { moduleFromPath } = require('../../shared/permissionRegistry');
const { authorizeRequest } = require('../../shared/moduleAuthorization');
const v = require('./vouchers');
const helper = require('./voucherEditorPayload');
const { createVoucherRoutes } = require('./vouchersRoutes');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const ID = '00000000-0000-4000-8000-00000000abcd';
const FILE = '00000000-0000-4000-8000-00000000f11e';
const ACC = '33333333-3333-4333-8333-333333333333';
const TAX = '00000000-0000-4000-8000-000000000015';
const MONEY = '44444444-4444-4444-8444-444444444444';
const USER = '22222222-2222-4222-8222-222222222222';

const refused = (fn, code, status) => assert.throws(fn, e => { assert.equal(e.code, code); if (status) assert.equal(e.status, status); return true; });
const json = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

/* Per kind: its API directory, permission module, the route parts it has, and the page files. Extended step by step. */
const KIND_ROUTES = {
  expense: { dir: 'expenses', module: 'expenses', parts: ['collection', 'item', 'post', 'reverse', 'attachments', 'attachment', 'voucher', 'voucherPdf', 'accountOptions'], editor: '<ExpenseEditor />' },
  transfer: { dir: 'banking/transfers', module: 'account-balances', parts: ['collection', 'item', 'post', 'reverse', 'attachments', 'attachment', 'voucher', 'voucherPdf', 'accountOptions'], editor: '<TransferEditor />' },
  journal: { dir: 'journal-entries', module: 'journals', parts: ['collection', 'item', 'post', 'reverse', 'attachments', 'attachment', 'accountOptions'], editor: '<JournalEditor />' },
};
const FILE_OF = {
  collection: 'route.js', item: '[id]/route.js', post: '[id]/post/route.js', reverse: '[id]/reverse/route.js', attachments: '[id]/attachments/route.js',
  attachment: '[id]/attachments/[attachmentId]/route.js', voucher: '[id]/voucher/route.js', voucherPdf: '[id]/voucher/pdf/route.js', accountOptions: 'account-options/route.js',
};
const ACTION_OF = { 'collection.GET': 'view', 'collection.POST': 'add', 'item.GET': 'view', 'item.PATCH': 'edit', 'item.DELETE': 'delete', 'post.POST': 'post',
  'reverse.POST': 'reverse', 'attachments.GET': 'view', 'attachments.POST': 'edit', 'attachment.GET': 'view', 'attachment.DELETE': 'delete',
  'voucher.GET': 'view', 'voucherPdf.GET': 'view', 'accountOptions.GET': 'view' };

/* ── Step 4: expenses, the pure parts ──────────────────────────────────────────────────────────────────────────── */

test('expense payload: only expense keys pass; no counterpart, no amount (the database adds net and VAT), tax by code only', () => {
  const p = v.cleanPayload('expense', {
    kind: 'journal', counterpart: 'party', amount: '999', status: 'Posted', party_type: 'customer', voucher_date: '2026-12-06', money_account_id: MONEY,
    party_name: ' Office Supplies Co ', party_vat_number: '300000000000003', supplier_invoice_number: ' INV-77 ', reference: 'CHQ 1', party_ref: 'x',
    lines: [{ account_id: ACC, amount: '1,000.50', description: 'Paper', tax_code_id: TAX, tax_amount: '1', credit: '' }],
  });
  assert.deepEqual(p, {
    kind: 'expense', voucher_date: '2026-12-06', money_account_id: MONEY, party_name: 'Office Supplies Co', party_vat_number: '300000000000003',
    supplier_invoice_number: 'INV-77', reference: 'CHQ 1', lines: [{ line_type: 'account', account_id: ACC, debit: '1000.50', description: 'Paper', tax_code_id: TAX }],
  });
  refused(() => v.cleanPayload('expense', { lines: [] }), 'NO_LINES', 400);
  refused(() => v.cleanPayload('expense', { lines: [{ account_id: ACC, amount: '1', credit: '1' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('expense', { lines: [{ account_id: ACC, amount: '1', tax_code_id: 'V15' }] }), 'UNKNOWN_TAX_CODE');
  refused(() => v.cleanPayload('expense', { lines: [{ account_id: ACC, amount: '12,50' }] }), 'INVALID_AMOUNT');
  refused(() => v.cleanPayload('expense', { lines: [{ amount: '1' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanAllocations('expense', { allocations: [{ bill_id: ACC, amount: '1' }] }), 'INVALID_PAYMENT_TARGET');
});

test('expense page payload: started lines must be complete, a ticked tax code alone starts a line, no lines is refused', () => {
  const form = { voucher_date: '2026-12-06', money_account_id: MONEY, party_name: ' Noor ', party_vat_number: '', supplier_invoice_number: 'A-1', reference: '', notes: '' };
  assert.deepEqual(helper.expensePayload(form, [{ account_id: ACC, description: ' paper ', amount: '10', tax_code_id: TAX }, helper.emptyExpenseLine()]), {
    voucher_date: '2026-12-06', money_account_id: MONEY, party_name: 'Noor', supplier_invoice_number: 'A-1',
    lines: [{ account_id: ACC, description: 'paper', amount: '10', tax_code_id: TAX }],
  });
  for (const line of [{ account_id: '', description: '', amount: '', tax_code_id: TAX }, { account_id: ACC, description: '', amount: ' ', tax_code_id: '' }]) {
    assert.throws(() => helper.expensePayload(form, [line]), e => e.code === 'LINE_INCOMPLETE' && !!e.ar);
  }
  assert.throws(() => helper.expensePayload(form, [helper.emptyExpenseLine()]), e => e.code === 'NO_LINES' && !!e.ar);
  /* The cleaned page payload passes the server's cleaning. */
  assert.equal(v.cleanPayload('expense', helper.expensePayload(form, [{ account_id: ACC, amount: '10', tax_code_id: TAX }])).lines[0].tax_code_id, TAX);
});

test('expense VAT preview equals the database rule round(net x rate / 100, 2), half away from zero, exactly', () => {
  assert.equal(helper.lineTaxH(10050, '15'), 1508, '100.50 x 15% = 15.075 -> 15.08');
  assert.equal(helper.lineTaxH(333, 15), 50, '3.33 x 15% = 0.4995 -> 0.50');
  assert.equal(helper.lineTaxH(1, '50'), 1, '0.01 x 50% = 0.005 -> 0.01');
  assert.equal(helper.lineTaxH(100, '15.0000'), 15);
  assert.equal(helper.lineTaxH(100, '5.1234'), 5, '1.00 x 5.1234% = 0.051234 -> 0.05');
  assert.equal(helper.lineTaxH(999999999999999, '15'), 150000000000000, 'large amounts stay exact');
  assert.equal(helper.lineTaxH(100, 'abc'), null);
  const codes = [{ id: TAX, rate_pct: '15.0000' }, { id: 'zero', rate_pct: 0 }];
  assert.deepEqual(helper.expenseTotals([{ account_id: ACC, amount: '100.50', tax_code_id: TAX }, { account_id: ACC, amount: '20', tax_code_id: 'zero' }, helper.emptyExpenseLine()], codes),
    { net: 12050, tax: 1508, total: 13558 });
  assert.equal(helper.expenseTotals([{ account_id: ACC, amount: '1', tax_code_id: 'unknown' }], codes), null);
  assert.equal(helper.expenseTotals([{ account_id: '', amount: '', description: 'x' }], codes), null);
});

test('expense print: the input VAT is one more line, so the lines add up to the amount paid; the supplier invoice is printed', () => {
  const doc = {
    voucher: { id: ID, kind: 'expense', counterpart: null, status: 'Posted', voucher_number: 'EXP-2026-0001', voucher_date: '2026-12-06', amount: '115.00', currency: 'SAR',
      party_name: 'Noor', party_vat_number: '300000000000003', supplier_invoice_number: 'A-1' },
    lines: [{ line_type: 'account', account_code: 'E1', account_name: 'Rent', debit: '100', credit: '0', tax_amount: '15' }], money_account: { kind: 'cash', name: 'Cash box' },
  };
  const p = v.printVoucher(doc);
  assert.deepEqual([p.type, p.title.en, p.title.ar, p.unallocated, p.party.name, p.supplier_invoice_number], ['payment', 'Expense Voucher', 'سند مصروف', null, 'Noor', 'A-1']);
  assert.deepEqual(p.account_lines.map(l => [l.code, l.name, l.amount]), [['E1', 'Rent', '100.00'], [null, 'Input VAT', '15.00']]);
  assert.equal(p.account_lines.reduce((s, l) => s + Number(l.amount), 0).toFixed(2), p.amount);
});

/* ── Paths, permissions, middleware ─────────────────────────────────────────────────────────────────────────────── */

test('every path of the new kinds resolves to its module; pages and print pages too', () => {
  for (const { dir, module, parts } of Object.values(KIND_ROUTES)) {
    for (const part of parts) {
      const p = `/api/${dir}/${FILE_OF[part]}`.replace('/route.js', '').replace('route.js', '').replace('[id]', ID).replace('[attachmentId]', FILE).replace(/\/$/, '');
      assert.equal(moduleFromPath('accounting', p), module, p);
    }
    for (const p of [`/${dir}`, `/${dir}/new`, `/${dir}/${ID}`, `/${dir}/${ID}/voucher`]) assert.equal(moduleFromPath('accounting', p), module, p);
  }
});

test('middleware.js: the APIs of the new kinds reach their JSON routes and their pages are not redirected away', () => {
  const source = read('middleware.js');
  const list = name => [...source.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`))[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  const local = list('LOCAL_FINANCIAL_APIS');
  const legacy = list('LEGACY_FINANCIAL_PAGES');
  const native = list('NATIVE_DOCUMENT_APIS');
  assert.ok(local.includes('/api/chart-of-accounts') && legacy.includes('/assets'), 'the lists were read');
  const nativeHit = p => native.some(prefix => p === prefix || p.startsWith(prefix + '/'));
  const retired = p => !nativeHit(p) && local.some(prefix => p.startsWith(prefix));
  for (const { dir } of Object.values(KIND_ROUTES)) {
    for (const p of [`/api/${dir}`, `/api/${dir}/${ID}`, `/api/${dir}/${ID}/post`]) assert.equal(retired(p), false, `${p} reaches its route`);
    assert.ok(nativeHit(`/api/${dir}`), `/api/${dir} is answered by its own route in JSON`);
    assert.equal(legacy.some(prefix => `/${dir}` === prefix || `/${dir}`.startsWith(prefix + '/')), false, `/${dir} is not a legacy page`);
    assert.ok(source.includes(`'/${dir.split('/')[0]}/:path*'`), `/${dir} goes through the page gate`);
  }
});

test('each route file of the new kinds binds to its own handlers; the legacy direct-write handlers and page are gone', () => {
  for (const [kind, { dir, parts, editor }] of Object.entries(KIND_ROUTES)) {
    for (const part of parts) {
      const file = `app/api/${dir}/${FILE_OF[part]}`;
      const source = read(file);
      assert.ok(source.includes(`createVoucherRoutes('${kind}').${part};`), file);
      assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(|acc_expenses|acc_bank/, `${file} has no database access of its own`);
      for (const m of source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = handlers\.(\w+);/g)) {
        assert.equal(m[1], m[2]);
        assert.ok(ACTION_OF[`${part}.${m[1]}`], `${file} ${m[1]} is a known handler`);
      }
    }
    assert.ok(read(`app/(protected)/${dir}/page.js`).includes(`<VoucherList kind="${kind}" />`));
    assert.ok(read(`app/(protected)/${dir}/new/page.js`).includes(editor));
    assert.ok(read(`app/(protected)/${dir}/[id]/page.js`).includes(`<VoucherDetail kind="${kind}"`));
    const routes = createVoucherRoutes(kind);
    assert.equal(routes.allocations, undefined, `${kind} has no allocations`);
    assert.equal(routes.openDocuments, undefined, `${kind} has no open documents`);
  }
  assert.doesNotMatch(read('app/(protected)/expenses/page.js'), /useLiveData|acc_expenses|showForm|CATEGORIES/, 'the legacy expenses page was replaced');
  assert.ok(read('components/Shell.js').includes("href: '/expenses', label: 'Expenses'"));
});

/* The decisions lib/http.js makes, with a stand-in session and grant (as in vouchersRoutes.test.js). */
function harness(session, grant) {
  const calls = [];
  const sb = {
    rpc: async (fn, args) => { calls.push(fn); return { data: { voucher: { id: ID, kind: 'expense', status: 'Draft', version: 1 }, lines: [], blockers: [] }, error: null }; },
    from(table) {
      const q = {};
      for (const m of ['select', 'eq', 'neq', 'gte', 'lte', 'ilike', 'in', 'is', 'order', 'range', 'limit']) q[m] = () => q;
      q.then = (res, rej) => { calls.push(`from:${table}`); return Promise.resolve({ data: table === 'acc_vouchers' ? [{ id: ID, kind: 'expense' }] : [], error: null, count: 0 }).then(res, rej); };
      return q;
    },
  };
  const permissions = { from(table) {
    return { select() { return this; }, eq() { return this; }, maybeSingle: async () => ({ data: table === 'platform_users' ? { is_active: true, is_approved: true } : table === 'app_permissions' ? grant || null : null }) };
  } };
  const asked = [];
  async function requireAction(req, action) {
    asked.push(action);
    if (!session) return { response: json({ error: 'Not authenticated.' }, 401) };
    const authorization = await authorizeRequest(permissions, session, 'accounting', req, action);
    if (!authorization.allowed) return { response: json({ error: `Permission required: ${action}.` }, 403) };
    return { session, authorization };
  }
  return { calls, asked, deps: { json, requireAction, getDb: () => sb, renderPdf: async () => Buffer.from('%PDF') } };
}
const request = (url, body, headers = {}) => ({
  url: `https://accounting.test${url}`, headers: { get: n => headers[String(n).toLowerCase()] ?? null },
  json: async () => { if (body === undefined) throw new SyntaxError('none'); return body; }, formData: async () => { throw new Error('none'); },
});
const ctx = { params: Promise.resolve({ id: ID, attachmentId: FILE }) };

test('each method of the new kinds asks for its action; a read-only role reads but changes nothing', async () => {
  for (const [kind, { dir, parts }] of Object.entries(KIND_ROUTES)) {
    const admin = harness({ sub: USER, role: 'admin' });
    const r = createVoucherRoutes(kind, admin.deps);
    for (const part of parts) {
      for (const method of Object.keys(r[part])) {
        admin.asked.length = 0;
        await r[part][method](request(`/api/${dir}/${ID}`, { expected_version: 1, reason: 'x' }, { 'idempotency-key': 'k' }), ctx);
        assert.deepEqual(admin.asked, [ACTION_OF[`${part}.${method}`]], `${kind} ${part}.${method}`);
      }
    }
    const viewer = harness({ sub: USER, role: 'readonly' }, { app_role: 'readonly', module_access: null });
    const rv = createVoucherRoutes(kind, viewer.deps);
    for (const part of parts) {
      for (const method of Object.keys(rv[part])) {
        const res = await rv[part][method](request(`/api/${dir}/${ID}`, { expected_version: 1, reason: 'x', lines: [] }, { 'idempotency-key': 'k' }), ctx);
        const action = ACTION_OF[`${part}.${method}`];
        if (action === 'view') assert.notEqual(res.status, 403, `${kind} ${part}.${method} is readable`);
        else assert.equal(res.status, 403, `${kind} ${part}.${method} (${action}) is refused`);
      }
    }
    assert.equal(viewer.calls.filter(c => /^acc_(save|post|reverse|delete|voucher_attachment_add)/.test(c)).length, 0, 'no writing function was called');
  }
});

test('every route file of the new kinds answers 401 JSON without a session through the real lib/http.js', async () => {
  let checked = 0;
  for (const [kind, { dir, parts }] of Object.entries(KIND_ROUTES)) {
    const routes = createVoucherRoutes(kind);
    for (const part of parts) {
      const source = read(`app/api/${dir}/${FILE_OF[part]}`);
      for (const [, method] of source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = handlers\.\w+;/g)) {
        const url = `https://accounting.test/api/${dir}/${FILE_OF[part]}`.replace('/route.js', '').replace('[id]', ID).replace('[attachmentId]', FILE);
        const res = await routes[part][method](new Request(url, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' }), ctx);
        assert.equal(res.status, 401, `${dir} ${part} ${method}`);
        assert.match(res.headers.get('content-type') || '', /application\/json/);
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 14, `${checked} handlers checked`);
});

/* ── Step 5: cash and bank, transfers ───────────────────────────────────────────────────────────────────────────── */

const MONEY2 = '55555555-5555-4555-8555-555555555555';

test('transfer payload: from, to, amount only; the same account twice, a missing amount or lines are refused', () => {
  assert.deepEqual(v.cleanPayload('transfer', { amount: '1,500.00', money_account_id: MONEY, to_money_account_id: MONEY2, voucher_date: '2026-12-07', party_name: 'x',
    counterpart: 'party', reference: ' DEP-1 ', status: 'Posted' }),
  { kind: 'transfer', lines: [], voucher_date: '2026-12-07', amount: '1500.00', money_account_id: MONEY, to_money_account_id: MONEY2, reference: 'DEP-1' });
  refused(() => v.cleanPayload('transfer', { amount: '5', money_account_id: MONEY, to_money_account_id: MONEY }), 'TRANSFER_ACCOUNTS_INVALID', 400);
  refused(() => v.cleanPayload('transfer', { money_account_id: MONEY, to_money_account_id: MONEY2 }), 'INVALID_AMOUNT');
  refused(() => v.cleanPayload('transfer', { amount: '12,50' }), 'INVALID_AMOUNT');
  refused(() => v.cleanPayload('transfer', { amount: '5', lines: [{ account_id: ACC, amount: '5' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('transfer', { amount: '5', to_money_account_id: 'bank' }), 'TRANSFER_ACCOUNTS_INVALID');
  assert.deepEqual(helper.transferPayload({ voucher_date: '2026-12-07', amount: ' 10 ', money_account_id: MONEY, to_money_account_id: MONEY2, reference: '', notes: '' }),
    { voucher_date: '2026-12-07', amount: '10', money_account_id: MONEY, to_money_account_id: MONEY2 });
  assert.throws(() => helper.transferPayload({ amount: ' ' }), e => e.code === 'INVALID_AMOUNT' && !!e.ar);
  assert.throws(() => helper.transferPayload({ amount: '1', money_account_id: MONEY, to_money_account_id: MONEY }), e => e.code === 'TRANSFER_ACCOUNTS_INVALID' && !!e.ar);
});

test('transfer print: no party; the two accounts are its lines', () => {
  const p = v.printVoucher({ voucher: { id: ID, kind: 'transfer', status: 'Posted', voucher_number: 'TRF-2026-0001', voucher_date: '2026-12-07', amount: '60.00' },
    lines: [], money_account: { kind: 'bank', name: 'Main bank' }, to_money_account: { kind: 'cash', name: 'Cash box', name_ar: 'الصندوق' } });
  assert.deepEqual([p.title.en, p.party, p.method, p.unallocated], ['Transfer Voucher', null, 'bank', null]);
  assert.deepEqual(p.account_lines.map(l => [l.name, l.amount]), [['From: Main bank', '60.00'], ['To: Cash box', '60.00']]);
  assert.equal(p.account_lines[1].name_ar, 'إلى: الصندوق');
});

test('/api/banking: GET the balances (View), POST is 405 JSON; /api/banking/transactions answers 410 in its own handler', async () => {
  const { createBankingRoutes } = require('./vouchersRoutes');
  const { RETIRED_MESSAGE } = require('./retiredApi');
  const balances = { as_of: '2026-12-31', accounts: [], total: 0 };
  const asked = [];
  const deps = { json, getDb: () => ({}), store: { balances: async () => balances }, requireAction: async (req, action) => { asked.push(action); return { session: { sub: USER, role: 'admin' } }; } };
  const r = createBankingRoutes(deps);
  const res = await r.GET(request('/api/banking?as_of=2026-12-31'));
  assert.deepEqual([res.status, await res.json(), asked], [200, balances, ['view']]);
  const post = await r.POST(request('/api/banking', { name: 'x' }));
  assert.deepEqual([post.status, (await post.json()).code], [405, 'METHOD_NOT_ALLOWED']);
  /* Without a session, through the real lib/http.js. */
  const unauth = await createBankingRoutes().GET(new Request('https://accounting.test/api/banking'));
  assert.equal(unauth.status, 401);
  const banking = read('app/api/banking/route.js');
  assert.ok(banking.includes('createBankingRoutes()'));
  assert.doesNotMatch(banking, /getDb|\.from\(|acc_bank/, 'the legacy bank-account handler is gone');
  const transactions = read('app/api/banking/transactions/route.js');
  for (const m of ['GET', 'POST']) assert.ok(transactions.includes(`export const ${m} = retired;`), `transactions ${m} is retired`);
  assert.doesNotMatch(transactions, /getDb|\.from\(|\.rpc\(/);
  assert.ok(RETIRED_MESSAGE.length > 0);
  assert.equal(moduleFromPath('accounting', '/api/banking'), 'account-balances');
  assert.doesNotMatch(read('app/(protected)/banking/page.js'), /useLiveData|acc_bank|transactions/, 'the legacy banking page was replaced');
  assert.ok(read('app/(protected)/banking/page.js').includes('<MoneyAccountsTab lang={lang} canManage={!!perm.manage} />'));
  const shell = read('components/Shell.js');
  assert.ok(shell.includes("href: '/banking', label: 'Cash & Bank'") && shell.includes("href: '/banking/transfers', label: 'Transfers'"));
});

/* ── Step 6: manual journal entries ─────────────────────────────────────────────────────────────────────────────── */

const ACC2 = '66666666-6666-4666-8666-666666666666';

test('journal payload: lines with exactly one side each; no amount, party or cash account; a third decimal is refused', () => {
  assert.deepEqual(v.cleanPayload('journal', { voucher_date: '2026-12-08', amount: '5', party_name: 'x', money_account_id: MONEY, reference: ' YE-1 ', notes: 'accrual',
    lines: [{ account_id: ACC, debit: '1,250.00', credit: '', description: ' rent ' }, { account_id: ACC2, debit: '0', credit: '1250' }] }), {
    kind: 'journal', voucher_date: '2026-12-08', reference: 'YE-1', notes: 'accrual',
    lines: [{ line_type: 'account', account_id: ACC, debit: '1250.00', credit: '0', description: 'rent' }, { line_type: 'account', account_id: ACC2, debit: '0', credit: '1250' }],
  });
  refused(() => v.cleanPayload('journal', { lines: [] }), 'NO_LINES');
  refused(() => v.cleanPayload('journal', { lines: [{ account_id: ACC, debit: '1', credit: '1' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('journal', { lines: [{ account_id: ACC, debit: '', credit: '' }] }), 'INVALID_VOUCHER_LINE');
  refused(() => v.cleanPayload('journal', { lines: [{ account_id: ACC, debit: '1.234' }] }), 'INVALID_AMOUNT');
  refused(() => v.cleanPayload('journal', { lines: [{ account_id: ACC, debit: '12,50' }] }), 'INVALID_AMOUNT');
  refused(() => v.cleanPayload('journal', { lines: [{ debit: '1' }] }), 'INVALID_VOUCHER_LINE');
});

test('journal page payload: two lines at least, each with an account and one side; totals in halalas say whether it balances', () => {
  const lines = [{ account_id: ACC, description: '', debit: '0.10', credit: '' }, { account_id: ACC2, description: '', debit: '0.20', credit: '' }, { account_id: ACC, description: 'x', debit: '', credit: '0.30' }, helper.emptyJournalLine()];
  assert.deepEqual(helper.journalTotals(lines), { debit: 30, credit: 30, count: 3, balanced: true }, '0.10 + 0.20 = 0.30 exactly');
  assert.equal(helper.journalPayload({ voucher_date: '2026-12-08' }, lines).lines.length, 3);
  assert.equal(helper.journalTotals([lines[0], { account_id: ACC2, credit: '0.11' }]).balanced, false);
  assert.throws(() => helper.journalPayload({}, [lines[0]]), e => e.code === 'NO_LINES' && !!e.ar);
  assert.throws(() => helper.journalPayload({}, [lines[0], { account_id: ACC2, debit: '1', credit: '1' }]), e => e.code === 'LINE_INCOMPLETE');
  assert.throws(() => helper.journalPayload({}, [lines[0], { account_id: '', description: 'started', debit: '', credit: '' }]), e => e.code === 'LINE_INCOMPLETE');
  assert.equal(helper.journalTotals([lines[0], { account_id: ACC2, description: 'half' }]), null);
  /* The page payload passes the server's cleaning. */
  assert.deepEqual(v.cleanPayload('journal', helper.journalPayload({}, lines)).lines.map(l => [l.debit, l.credit]), [['0.10', '0'], ['0.20', '0'], ['0', '0.30']]);
});

test('journal routes: Manage on Journal Entries is passed as p_allow_control to post and to the blockers; without it, false; never for other kinds', async () => {
  const sent = [];
  const sb = {
    rpc: async (fn, args) => { sent.push([fn, args]); return { data: { voucher: { id: ID, kind: fn === 'acc_voucher_doc' ? 'journal' : 'journal', status: 'Draft', version: 2 }, lines: [], blockers: [] }, error: null }; },
    from() { const q = {}; for (const m of ['select', 'eq', 'in', 'order', 'range', 'limit']) q[m] = () => q; q.then = (r, j) => Promise.resolve({ data: [], error: null }).then(r, j); return q; },
  };
  const withPermission = manage => ({ json, getDb: () => sb, requireAction: async () => ({ session: { sub: USER, role: 'accountant' },
    authorization: { allowed: true, permission: { view: true, add: true, edit: true, delete: false, miscellaneous: { manage } }, admin: false } }) });
  for (const manage of [true, false]) {
    sent.length = 0;
    const r = createVoucherRoutes('journal', withPermission(manage));
    await r.item.GET(request(`/api/journal-entries/${ID}`), ctx);
    await r.post.POST(request(`/api/journal-entries/${ID}/post`, { expected_version: 2 }), ctx);
    assert.equal(sent.find(c => c[0] === 'acc_voucher_blockers')[1].p_allow_control, manage, `blockers with manage=${manage}`);
    assert.equal(sent.find(c => c[0] === 'acc_post_voucher')[1].p_allow_control, manage, `post with manage=${manage}`);
  }
  /* An expense never gets the override, whatever the permission says. */
  sent.length = 0;
  const expense = createVoucherRoutes('expense', withPermission(true));
  await expense.post.POST(request(`/api/expenses/${ID}/post`, { expected_version: 2 }), ctx);
  assert.equal(sent.find(c => c[0] === 'acc_post_voucher')[1].p_allow_control, false);
  /* A manual journal has no printable voucher. */
  assert.equal(createVoucherRoutes('journal').voucher, undefined);
  assert.doesNotMatch(read('app/(protected)/journal-entries/page.js'), /useLiveData|acc_journal|platform_users/, 'the legacy journal page was replaced');
  assert.ok(read('components/Shell.js').includes("href: '/journal-entries', label: 'Journal Entries'"));
});

