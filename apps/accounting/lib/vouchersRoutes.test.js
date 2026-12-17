'use strict';

/* Receipt and payment vouchers over HTTP (lib/vouchersRoutes.js, lib/vouchersStore.js):
     - every path resolves to the Receipts or Payments module (Account Balances for the cash and bank accounts) and none
       is retired by middleware.js; the rest of /api/banking still is;
     - each method asks for the action the design lists, and the answers for no session (401) and a role without the
       action (403) are the ones production gives (the real shared authorization runs with a stand-in session);
     - a voucher of the other kind is not found; every failure is JSON and never carries database wording;
     - the old reversal path refuses a voucher's payment row with a 409 that points to the voucher. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { moduleFromPath } = require('../../shared/permissionRegistry');
const { authorizeRequest } = require('../../shared/moduleAuthorization');
const { createVoucherRoutes, createMoneyAccountRoutes } = require('./vouchersRoutes');
const { reversePayment, errorResponse } = require('./nativeDocuments');
const { reverseSettlement } = require('./sourceSettlements');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const ID = '00000000-0000-4000-8000-00000000abcd';
const FILE = '00000000-0000-4000-8000-00000000f11e';
const INV = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const PAY = '33333333-3333-4333-8333-333333333333';

const json = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

/* A stand-in for the service-role client: rpc() answers per function, from() answers rows per table. Every call is
   recorded, so a test can show that a refused request never reached the database. */
function fakeSb({ kind = 'receipt', status = 'Draft', rpcError = null, tables = {} } = {}) {
  const calls = [];
  const voucher = { id: ID, kind, counterpart: 'party', status, version: 3, voucher_date: '2026-12-05', amount: '1000.00', currency: 'SAR', party_name: 'Acme Trading',
    voucher_number: status === 'Draft' ? null : 'RCPT-2026-0001', payment_id: status === 'Draft' ? null : PAY, posted_at: status === 'Draft' ? null : '2026-12-05T09:00:00Z' };
  const doc = { voucher, lines: [], allocated: '0', unallocated: '1000.00', money_account: null, journal_number: status === 'Draft' ? null : 'JE-9' };
  const answers = {
    acc_voucher_doc: () => doc,
    acc_voucher_blockers: () => ({ blockers: ['VOUCHER_POSTING_DISABLED'] }),
    acc_save_voucher: args => ({ ...doc, voucher: { ...voucher, kind: args.p_payload.kind } }),
    acc_post_voucher: () => ({ ...doc, voucher: { ...voucher, status: 'Posted' } }),
    acc_reverse_voucher: () => ({ ...doc, voucher: { ...voucher, status: 'Reversed' } }),
    acc_allocate_voucher: () => doc,
    acc_delete_draft_voucher: () => ({ deleted: true, id: ID }),
    acc_voucher_open_documents: () => ({ documents: [], open_total: 0 }),
    acc_voucher_attachment_delete: () => ({ replayed: false }),
    acc_voucher_attachment_content: () => ({ id: FILE, file_name: 'a.txt', content_type: 'text/plain', byte_size: 2, sha256: 'x', content_base64: Buffer.from('hi').toString('base64') }),
    acc_money_account_balances: () => ({ accounts: [], total: 0 }),
    acc_save_money_account: () => ({ money_account: { id: ID } }),
  };
  function from(table) {
    const rows = tables[table] || (table === 'acc_vouchers' ? [{ id: ID, kind }] : table === 'acc_settings' ? [{ native_voucher_posting_enabled: false, cutover_date: null }] : []);
    const q = {};
    for (const m of ['select', 'eq', 'neq', 'gte', 'lte', 'ilike', 'in', 'is', 'order', 'range', 'limit', 'not']) q[m] = () => q;
    q.maybeSingle = async () => { calls.push(['from', table]); return { data: rows[0] || null, error: null }; };
    q.then = (resolve, reject) => { calls.push(['from', table]); return Promise.resolve({ data: rows, error: null, count: rows.length }).then(resolve, reject); };
    return q;
  }
  return {
    calls,
    from,
    rpc: async (fn, args) => {
      calls.push(['rpc', fn, args]);
      if (rpcError) return { data: null, error: rpcError };
      return { data: answers[fn] ? answers[fn](args) : null, error: null };
    },
  };
}

/* The decisions lib/http.js makes, with the session and the grant supplied by the test: no session -> 401; otherwise
   the shared authorizeRequest decides from the URL's module and the action -> 403 when the action is not held. */
function harness({ session, grant, sb = fakeSb() } = {}) {
  const permissions = { from(table) {
    return { select() { return this; }, eq() { return this; }, maybeSingle: async () => {
      if (table === 'platform_users') return { data: { is_active: true, is_approved: true } };
      if (table === 'app_permissions') return { data: grant || null };
      return { data: null };
    } };
  } };
  const asked = [];
  async function requireAction(req, action) {
    asked.push(action);
    if (!session) return { response: json({ error: 'Not authenticated.' }, 401) };
    const authorization = await authorizeRequest(permissions, session, 'accounting', req, action);
    if (!authorization.allowed) return { response: json({ error: `Permission required: ${action}.` }, 403) };
    return { session, authorization };
  }
  const deps = { json, requireAction, getDb: () => sb, renderPdf: async () => Buffer.from('%PDF-1.4') };
  return { sb, asked, receipts: createVoucherRoutes('receipt', deps), payments: createVoucherRoutes('payment', deps), money: createMoneyAccountRoutes(deps) };
}
const request = (url, { body, headers = {}, method = 'GET' } = {}) => ({
  url: `https://accounting.test${url}`, method,
  headers: { get: name => headers[String(name).toLowerCase()] ?? null },
  json: async () => { if (body === undefined) throw new SyntaxError('no body'); return body; },
  formData: async () => { throw new Error('no form'); },
});
const ctx = (params = {}) => ({ params: Promise.resolve({ id: ID, ...params }) });
const admin = { sub: USER, role: 'admin' };
const role = name => ({ session: { sub: USER, role: name }, grant: { app_role: name, module_access: null } });

/* Every handler of one kind, called once, with the action the design lists for it. */
function everyCall(h, dir) {
  const r = h[dir];
  const base = `/api/${dir}`;
  return [
    ['list', 'view', () => r.collection.GET(request(base))],
    ['excel', 'export', () => r.collection.GET(request(`${base}?format=xlsx`))],
    ['create', 'add', () => r.collection.POST(request(base, { body: { party_name: 'Acme Trading', amount: '10' }, headers: { 'idempotency-key': 'k1' } }))],
    ['read', 'view', () => r.item.GET(request(`${base}/${ID}`), ctx())],
    ['update', 'edit', () => r.item.PATCH(request(`${base}/${ID}`, { body: { party_name: 'Acme Trading', expected_version: 3 } }), ctx())],
    ['delete', 'delete', () => r.item.DELETE(request(`${base}/${ID}`), ctx())],
    ['post', 'post', () => r.post.POST(request(`${base}/${ID}/post`, { body: { expected_version: 3 } }), ctx())],
    ['reverse', 'reverse', () => r.reverse.POST(request(`${base}/${ID}/reverse`, { body: { reason: 'typo', expected_version: 3 } }), ctx())],
    ['allocate', 'payment', () => r.allocations.POST(request(`${base}/${ID}/allocations`, { body: { expected_version: 3, allocations: [{ [dir === 'receipts' ? 'invoice_id' : 'bill_id']: INV, amount: '5' }] }, headers: { 'idempotency-key': 'k2' } }), ctx())],
    ['open documents', 'view', () => r.openDocuments.GET(request(`${base}/open-documents?party=Acme`))],
    ['account options', 'view', () => r.accountOptions.GET(request(`${base}/account-options`))],
    ['files', 'view', () => r.attachments.GET(request(`${base}/${ID}/attachments`), ctx())],
    ['upload', 'edit', () => r.attachments.POST(request(`${base}/${ID}/attachments`, { headers: { 'content-type': 'application/json' } }), ctx())],
    ['download', 'view', () => r.attachment.GET(request(`${base}/${ID}/attachments/${FILE}`), ctx({ attachmentId: FILE }))],
    ['remove file', 'delete', () => r.attachment.DELETE(request(`${base}/${ID}/attachments/${FILE}`), ctx({ attachmentId: FILE }))],
    ['voucher', 'view', () => r.voucher.GET(request(`${base}/${ID}/voucher`), ctx())],
    ['pdf', 'view', () => r.voucherPdf.GET(request(`${base}/${ID}/voucher/pdf`), ctx())],
  ];
}

/* ── Where the paths lead ──────────────────────────────────────────────────────────────────────────────────────── */

test('every voucher path resolves to its own module; cash and bank accounts to Account Balances', () => {
  for (const [dir, module] of [['receipts', 'receipts'], ['payments', 'payments']]) {
    for (const p of [`/api/${dir}`, `/api/${dir}?format=xlsx&status=Posted`, `/api/${dir}/${ID}`, `/api/${dir}/${ID}/post`, `/api/${dir}/${ID}/reverse`,
      `/api/${dir}/${ID}/allocations`, `/api/${dir}/${ID}/attachments`, `/api/${dir}/${ID}/attachments/${FILE}`, `/api/${dir}/${ID}/voucher`,
      `/api/${dir}/${ID}/voucher/pdf`, `/api/${dir}/open-documents?party=x`, `/api/${dir}/account-options`,
      `/${dir}`, `/${dir}/new`, `/${dir}/${ID}`, `/${dir}/${ID}/voucher`]) assert.equal(moduleFromPath('accounting', p), module, p);
  }
  assert.equal(moduleFromPath('accounting', '/api/banking/money-accounts'), 'account-balances');
  assert.equal(moduleFromPath('accounting', '/api/banking/money-accounts?as_of=2026-12-31'), 'account-balances');
  /* The imported SmartLife payment history keeps its module. */
  assert.equal(moduleFromPath('accounting', '/smartlife/payments'), 'payments');
});

test('middleware.js: voucher APIs pass to their own JSON routes, the pages go through the page gate, the still-retired APIs answer 410', () => {
  const source = read('middleware.js');
  const list = name => [...source.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`))[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  const local = list('LOCAL_FINANCIAL_APIS');
  const legacy = list('LEGACY_FINANCIAL_PAGES');
  const native = list('NATIVE_DOCUMENT_APIS');
  assert.ok(local.includes('/api/assets') && legacy.includes('/assets'), 'the lists were read');
  for (const p of ['/api/receipts', '/api/payments', '/api/banking']) assert.ok(native.includes(p), `${p} is a native API (/api/banking covers /api/banking/money-accounts)`);
  for (const p of ['/api/payments', '/api/receipts']) assert.equal(local.some(prefix => p.startsWith(prefix) || prefix.startsWith(p)), false, `${p} is not retired`);
  for (const p of ['/payments', '/receipts']) assert.equal(legacy.some(prefix => p === prefix || p.startsWith(prefix + '/')), false, `${p} is not a legacy page`);
  /* What the middleware answers for a path, in the order it checks. */
  const nativeHit = p => native.some(prefix => p === prefix || p.startsWith(prefix + '/'));
  const retired = p => !nativeHit(p) && local.some(prefix => p.startsWith(prefix));
  assert.ok(source.indexOf('NATIVE_DOCUMENT_APIS.some') < source.indexOf('LOCAL_FINANCIAL_APIS.some'), 'the native list is checked first');
  for (const p of ['/api/payments', `/api/payments/${ID}`, `/api/receipts/${ID}/post`, '/api/banking/money-accounts']) assert.equal(retired(p), false, `${p} reaches its route`);
  assert.equal(retired('/api/assets'), true, '/api/assets still answers 410');
  /* The chart of accounts has a real backend again (v32 ledger core): its API reaches its own JSON route. */
  assert.equal(retired('/api/chart-of-accounts'), false, '/api/chart-of-accounts reaches its route');
  assert.doesNotMatch(source, /'\/smartlife\/payments'/, 'the old /payments redirect is gone');
  const matcher = source.match(/matcher:\s*\[([\s\S]*?)\],\s*\};/)[1];
  for (const page of ["'/receipts/:path*'", "'/payments/:path*'"]) assert.ok(matcher.includes(page), `${page} goes through the page gate`);
});

test('each route file binds its methods to the handlers of its own kind, and nothing else', () => {
  const expected = {
    'route.js': ['collection', ['GET', 'POST']], '[id]/route.js': ['item', ['DELETE', 'GET', 'PATCH']], '[id]/post/route.js': ['post', ['POST']],
    '[id]/reverse/route.js': ['reverse', ['POST']], '[id]/allocations/route.js': ['allocations', ['POST']],
    '[id]/attachments/route.js': ['attachments', ['GET', 'POST']], '[id]/attachments/[attachmentId]/route.js': ['attachment', ['DELETE', 'GET']],
    '[id]/voucher/route.js': ['voucher', ['GET']], '[id]/voucher/pdf/route.js': ['voucherPdf', ['GET']],
    'open-documents/route.js': ['openDocuments', ['GET']], 'account-options/route.js': ['accountOptions', ['GET']],
  };
  for (const [dir, kind] of [['receipts', 'receipt'], ['payments', 'payment']]) {
    for (const [file, [part, methods]] of Object.entries(expected)) {
      const source = read(`app/api/${dir}/${file}`);
      assert.deepEqual([...source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = handlers\.(\w+);/g)].map(m => { assert.equal(m[1], m[2]); return m[1]; }).sort(), methods, `${dir}/${file}`);
      assert.ok(source.includes(`createVoucherRoutes('${kind}').${part};`), `${dir}/${file} uses the ${kind} ${part} handlers`);
      assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(/, `${dir}/${file} has no database access of its own`);
    }
  }
  const money = read('app/api/banking/money-accounts/route.js');
  assert.ok(money.includes('createMoneyAccountRoutes()'));
  assert.deepEqual([...money.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = /g)].map(m => m[1]).sort(), ['GET', 'PATCH', 'POST']);
  assert.throws(() => createVoucherRoutes('nope'), /Unknown voucher kind/);
});

test('the pages exist, the legacy payments page is gone, and the sidebar links them', () => {
  for (const [dir, kind] of [['receipts', 'receipt'], ['payments', 'payment']]) {
    assert.ok(read(`app/(protected)/${dir}/page.js`).includes(`<VoucherList kind="${kind}" />`));
    assert.ok(read(`app/(protected)/${dir}/new/page.js`).includes(`<VoucherEditor kind="${kind}" />`));
    assert.ok(read(`app/(protected)/${dir}/[id]/page.js`).includes(`<VoucherDetail kind="${kind}"`));
    assert.ok(read(`app/${dir}/[id]/voucher/page.js`).includes(`/api/${dir}/`));
  }
  assert.doesNotMatch(read('app/(protected)/payments/page.js'), /useLiveData|acc_payments|showForm/, 'the legacy direct-write page was replaced');
  const shell = read('components/Shell.js');
  assert.ok(shell.includes("href: '/receipts', label: 'Receipt Vouchers'"));
  assert.ok(shell.includes("href: '/payments', label: 'Payment Vouchers'"));
  assert.ok(shell.includes("href: '/smartlife/payments', label: 'Payment history (SmartLife)'"));
  assert.ok(read('app/(protected)/settings/accounting/page.js').includes('<MoneyAccountsTab'));
});

/* ── Who may do what ───────────────────────────────────────────────────────────────────────────────────────────── */

test('each method asks for the action the design lists', async () => {
  for (const dir of ['receipts', 'payments']) {
    const h = harness({ session: admin });
    for (const [name, action, call] of everyCall(h, dir)) {
      h.asked.length = 0;
      await call();
      assert.deepEqual(h.asked, [action], `${dir} ${name}`);
    }
  }
  const h = harness({ session: admin });
  for (const [method, action] of [['GET', 'view'], ['POST', 'manage'], ['PATCH', 'manage']]) {
    h.asked.length = 0;
    await h.money[method](request('/api/banking/money-accounts', { body: { id: ID, name: 'Bank' } }));
    assert.deepEqual(h.asked, [action], `money accounts ${method}`);
  }
});

test('without a session every handler answers 401 in JSON and the database is not asked', async () => {
  for (const dir of ['receipts', 'payments']) {
    const h = harness({});
    for (const [name, , call] of everyCall(h, dir)) {
      const res = await call();
      assert.equal(res.status, 401, `${dir} ${name}`);
      assert.match(res.headers.get('content-type'), /application\/json/);
      assert.deepEqual(await res.json(), { error: 'Not authenticated.' });
    }
    assert.deepEqual(h.sb.calls, [], 'nothing was read or written');
  }
});

test('a read-only role reads and prints but cannot add, change, delete, post, reverse, allocate or manage (403, nothing written)', async () => {
  const h = harness(role('readonly'));
  const allowed = new Set(['list', 'excel', 'read', 'open documents', 'account options', 'files', 'download', 'voucher', 'pdf']);
  for (const dir of ['receipts', 'payments']) {
    for (const [name, action, call] of everyCall(h, dir)) {
      const res = await call();
      if (allowed.has(name)) assert.notEqual(res.status, 403, `${dir} ${name} (${action}) is allowed`);
      else {
        assert.equal(res.status, 403, `${dir} ${name} (${action}) is refused`);
        assert.deepEqual(await res.json(), { error: `Permission required: ${action}.` });
      }
    }
  }
  assert.equal(h.sb.calls.filter(c => c[0] === 'rpc' && !/doc|blockers|open_documents|content|balances/.test(c[1])).length, 0, 'no writing function was called');
  const money = harness(role('accountant'));
  assert.equal((await money.money.POST(request('/api/banking/money-accounts', { body: { name: 'Bank' } }))).status, 403, 'manage is not held by default');
  assert.equal((await money.money.GET(request('/api/banking/money-accounts'))).status, 200);
});

test('the accountant role (View and Edit on vouchers by default) may save, post and reverse but not add or delete', async () => {
  const h = harness(role('accountant'));
  const statuses = {};
  for (const [name, , call] of everyCall(h, 'receipts')) statuses[name] = (await call()).status;
  assert.deepEqual([statuses.create, statuses.delete, statuses['remove file']], [403, 403, 403]);
  assert.deepEqual([statuses.update, statuses.post, statuses.reverse, statuses.allocate], [200, 200, 200, 200]);
});

/* ── Answers ───────────────────────────────────────────────────────────────────────────────────────────────────── */

test('a voucher of the other kind is not found through this module, and an id that is not a uuid never reaches the database', async () => {
  const h = harness({ session: admin, sb: fakeSb({ kind: 'payment' }) });
  for (const res of [await h.receipts.item.GET(request(`/api/receipts/${ID}`), ctx()), await h.receipts.voucher.GET(request(`/api/receipts/${ID}/voucher`), ctx())]) {
    assert.equal(res.status, 404);
    assert.equal((await res.json()).code, 'NOT_FOUND');
  }
  assert.equal((await h.receipts.attachments.GET(request(`/api/receipts/${ID}/attachments`), ctx())).status, 404);
  /* The writing functions receive the route's kind, and the database answers NOT_FOUND for another kind. */
  await h.receipts.post.POST(request(`/api/receipts/${ID}/post`, { body: { expected_version: 3 } }), ctx());
  assert.equal(h.sb.calls.find(c => c[1] === 'acc_post_voucher')[2].p_kind, 'receipt');
  assert.equal(h.sb.calls.find(c => c[1] === 'acc_post_voucher')[2].p_allow_control, false, 'a receipt never posts to a control account');
  const before = h.sb.calls.length;
  const bad = await h.receipts.item.GET(request('/api/receipts/1%20or%201=1'), ctx({ id: '1 or 1=1' }));
  assert.equal(bad.status, 404);
  assert.equal(h.sb.calls.length, before, 'the database was not asked');
});

test('a draft is read with the reasons it cannot be posted; create passes the Idempotency-Key and answers 201', async () => {
  const h = harness({ session: admin });
  const read1 = await (await h.receipts.item.GET(request(`/api/receipts/${ID}`), ctx())).json();
  assert.deepEqual(read1.blockers, ['VOUCHER_POSTING_DISABLED']);
  const res = await h.receipts.collection.POST(request('/api/receipts', { body: { party_name: 'Acme Trading', amount: '10', status: 'Posted' }, headers: { 'idempotency-key': 'abc' } }));
  assert.equal(res.status, 201);
  const sent = h.sb.calls.find(c => c[1] === 'acc_save_voucher')[2].p_payload;
  assert.deepEqual([sent.kind, sent.idempotency_key, 'status' in sent], ['receipt', 'abc', false]);
  assert.equal(h.sb.calls.find(c => c[1] === 'acc_save_voucher')[2].p_actor, USER);
  const list = await (await h.receipts.collection.GET(request('/api/receipts'))).json();
  assert.deepEqual([list.capabilities.postingEnabled, list.capabilities.installed], [false, true]);
  /* Update needs the version it read; without one it is refused before the database. */
  const stale = await h.receipts.item.PATCH(request(`/api/receipts/${ID}`, { body: { party_name: 'Acme Trading' } }), ctx());
  assert.equal(stale.status, 400);
  assert.equal((await stale.json()).code, 'VERSION_REQUIRED');
});

test('every failure is JSON: rule refusals keep their code and Arabic wording, unexpected errors say nothing about the database', async () => {
  const quiet = console.error; console.error = () => {};
  try {
    const off = harness({ session: admin, sb: fakeSb({ rpcError: { message: 'ACC:VOUCHER_POSTING_DISABLED' } }) });
    const res = await off.receipts.post.POST(request(`/api/receipts/${ID}/post`, { body: { expected_version: 3 } }), ctx());
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, 'VOUCHER_POSTING_DISABLED');
    assert.match(body.error_ar, /[؀-ۿ]/);
    const broken = harness({ session: admin, sb: fakeSb({ rpcError: { message: 'could not connect to server at 10.1.2.3: acc_vouchers lock timeout' } }) });
    for (const [name, , call] of everyCall(broken, 'payments')) {
      const r = await call();
      assert.match(r.headers.get('content-type') || '', /application\/json|spreadsheetml|octet|text\/plain/, `${name} content type`);
      if (r.status >= 500) {
        const text = await r.text();
        assert.doesNotMatch(text, /10\.1\.2\.3|acc_|lock timeout/, `${name} leaks nothing`);
      }
    }
    const missing = harness({ session: admin, sb: fakeSb({ rpcError: { message: 'Could not find the function public.acc_voucher_doc(p_id)', code: 'PGRST202' } }) });
    const notInstalled = await missing.receipts.item.GET(request(`/api/receipts/${ID}`), ctx());
    assert.equal(notInstalled.status, 503);
    assert.equal((await notInstalled.json()).code, 'NOT_INSTALLED');
    /* A reversal needs a reason; it is refused before the database. */
    const h = harness({ session: admin });
    const noReason = await h.payments.reverse.POST(request(`/api/payments/${ID}/reverse`, { body: { expected_version: 3 } }), ctx());
    assert.equal(noReason.status, 400);
    assert.equal(h.sb.calls.some(c => c[1] === 'acc_reverse_voucher'), false);
    /* Allocation needs an Idempotency-Key. */
    const noKey = await h.receipts.allocations.POST(request(`/api/receipts/${ID}/allocations`, { body: { expected_version: 3, allocations: [{ invoice_id: INV, amount: '1' }] } }), ctx());
    assert.equal((await noKey.json()).code, 'IDEMPOTENCY_KEY_REQUIRED');
    /* A draft has no printable voucher. */
    const draftPrint = await h.receipts.voucher.GET(request(`/api/receipts/${ID}/voucher`), ctx());
    assert.deepEqual([draftPrint.status, (await draftPrint.json()).code], [409, 'NO_VOUCHER_YET']);
  } finally { console.error = quiet; }
});

test('a posted voucher prints, and its PDF is the print page rendered by the server', async () => {
  const h = harness({ session: admin, sb: fakeSb({ status: 'Posted', tables: { acc_payment_allocations: [] } }) });
  const body = await (await h.receipts.voucher.GET(request(`/api/receipts/${ID}/voucher`), ctx())).json();
  assert.deepEqual([body.voucher.number, body.voucher.type, body.voucher.unallocated, body.voucher.amount_in_words.en.length > 0], ['RCPT-2026-0001', 'receipt', '1000.00', true]);
  const pdf = await h.receipts.voucherPdf.GET(request(`/api/receipts/${ID}/voucher/pdf`), ctx());
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
});

/* ── The old reversal path and voucher payments ────────────────────────────────────────────────────────────────── */

/* A client whose acc_payments row belongs to a voucher (or not), recording whether the reversal function was called. */
function paymentSb({ voucherId = ID, error = null, row = undefined } = {}) {
  const calls = [];
  return {
    calls,
    from(table) {
      const q = { select: () => q, eq: () => q, limit: async () => {
        calls.push(['from', table]);
        if (error) return { data: null, error };
        if (table === 'acc_payments') return { data: [row !== undefined ? row : { id: PAY, voucher_id: voucherId }], error: null };
        if (table === 'acc_vouchers') return { data: [{ id: ID, kind: 'receipt', voucher_number: 'RCPT-2026-0007' }], error: null };
        return { data: [{ payment_id: PAY }], error: null };
      } };
      return q;
    },
    rpc: async (fn, args) => { calls.push(['rpc', fn, args]); return { data: { payment: { id: PAY } }, error: null }; },
  };
}

test('reversing a voucher payment through an invoice, a bill or an imported document is refused with 409 and points to the voucher', async () => {
  const sb = paymentSb();
  await assert.rejects(reversePayment(sb, PAY, 'wrong', USER), e => {
    assert.deepEqual([e.status, e.code], [409, 'USE_VOUCHER_REVERSAL']);
    assert.match(e.message, /receipt voucher RCPT-2026-0007/);
    assert.deepEqual(e.voucher, { id: ID, kind: 'receipt', number: 'RCPT-2026-0007', href: `/receipts/${ID}` });
    return true;
  });
  assert.equal(sb.calls.some(c => c[0] === 'rpc'), false, 'acc_reverse_payment was never called');
  const res = await (async () => { try { await reversePayment(paymentSb(), PAY, 'x', USER); } catch (e) { return errorResponse(json, e); } })();
  assert.equal(res.status, 409);
  assert.deepEqual((await res.json()).voucher.href, `/receipts/${ID}`);
  /* The settlement of an imported document by a voucher: the same refusal. */
  const settled = paymentSb();
  await assert.rejects(reverseSettlement(settled, 'invoice', '501', PAY, 'wrong', USER), e => e.code === 'USE_VOUCHER_REVERSAL' && e.status === 409);
  assert.equal(settled.calls.some(c => c[0] === 'rpc'), false);
});

test('an ordinary payment is still reversed by acc_reverse_payment, also before v25 (no voucher_id column); a failed lookup reverses nothing', async () => {
  for (const row of [{ id: PAY, voucher_id: null }, { id: PAY }]) {
    const sb = paymentSb({ row });
    await reversePayment(sb, PAY, 'bank error', USER);
    assert.deepEqual(sb.calls.at(-1), ['rpc', 'acc_reverse_payment', { p_payment: PAY, p_reason: 'bank error', p_actor: USER }]);
  }
  const quiet = console.error; console.error = () => {};
  try {
    const broken = paymentSb({ error: { message: 'connection reset' } });
    await assert.rejects(reversePayment(broken, PAY, 'x', USER), e => e.status === 500 && !/connection/.test(e.message));
    assert.equal(broken.calls.some(c => c[0] === 'rpc'), false);
  } finally { console.error = quiet; }
  /* The invoice and bill routes reverse a payment only through reversePayment, so the check covers both. */
  for (const file of ['app/api/invoices/[id]/route.js', 'app/api/bills/[id]/route.js']) {
    const source = read(file);
    assert.ok(source.includes('reversePayment(sb, body.payment_id'), file);
    assert.doesNotMatch(source, /acc_reverse_payment/, `${file} never calls the function directly`);
  }
});

/* ── Independent review fixes ──────────────────────────────────────────────────────────────────────────────────── */

const writes = sb => sb.calls.filter(c => c[0] === 'rpc' && /save|post|reverse|allocate|delete/.test(c[1]));

test('review 6 and 7: create without an Idempotency-Key, or with one over 120 characters, is refused before the database', async () => {
  const h = harness({ session: admin });
  const none = await h.receipts.collection.POST(request('/api/receipts', { body: { party_name: 'Acme Trading', amount: '10' } }));
  assert.deepEqual([none.status, (await none.json()).code], [400, 'IDEMPOTENCY_KEY_REQUIRED']);
  const long = await h.receipts.collection.POST(request('/api/receipts', { body: { party_name: 'Acme Trading', amount: '10' }, headers: { 'idempotency-key': 'k'.repeat(121) } }));
  assert.deepEqual([long.status, (await long.json()).code], [400, 'INVALID_IDEMPOTENCY_KEY']);
  const longAlloc = await h.receipts.allocations.POST(request(`/api/receipts/${ID}/allocations`, { body: { expected_version: 3, allocations: [{ invoice_id: INV, amount: '1' }] }, headers: { 'idempotency-key': 'k'.repeat(121) } }), ctx());
  assert.equal((await longAlloc.json()).code, 'INVALID_IDEMPOTENCY_KEY');
  assert.deepEqual(writes(h.sb), [], 'nothing reached a writing function');
});

test('review a: post, reverse, allocate and update need an integer expected_version; missing, true or 3.5 is refused before the database', async () => {
  const h = harness({ session: admin });
  for (const version of [undefined, null, true, '3.5', 'x']) {
    const body = version === undefined ? {} : { expected_version: version };
    const calls = [
      h.receipts.post.POST(request(`/api/receipts/${ID}/post`, { body }), ctx()),
      h.receipts.reverse.POST(request(`/api/receipts/${ID}/reverse`, { body: { ...body, reason: 'typo' } }), ctx()),
      h.receipts.allocations.POST(request(`/api/receipts/${ID}/allocations`, { body: { ...body, allocations: [{ invoice_id: INV, amount: '1' }] }, headers: { 'idempotency-key': 'k9' } }), ctx()),
      h.receipts.item.PATCH(request(`/api/receipts/${ID}`, { body: { ...body, party_name: 'Acme Trading' } }), ctx()),
    ];
    for (const res of await Promise.all(calls)) assert.deepEqual([res.status, (await res.json()).code], [400, 'VERSION_REQUIRED'], `version ${JSON.stringify(version)}`);
  }
  assert.deepEqual(writes(h.sb), []);
});

test('review 9: database detail text that is not allowlisted never reaches the JSON', async () => {
  const h = harness({ session: admin, sb: fakeSb({ rpcError: { message: 'ACC:POSTING_ACCOUNT_MISSING:internal_secret_table' } }) });
  const res = await h.receipts.post.POST(request(`/api/receipts/${ID}/post`, { body: { expected_version: 3 } }), ctx());
  const text = await res.text();
  assert.equal(res.status, 409);
  assert.doesNotMatch(text, /internal_secret_table/);
});

/* Every handler under the paths middleware.js lets through without the page gate asks requireAction itself: each
   route file, as bound, called with no session through the real lib/http.js, answers 401 in JSON. */
test('review c: every route file under /api/receipts, /api/payments and /api/banking/money-accounts answers 401 JSON without a session', async () => {
  const walk = (dir, out = []) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(file, out); else if (entry.name === 'route.js') out.push(file);
    }
    return out;
  };
  const files = [...walk('app/api/receipts'), ...walk('app/api/payments'), ...walk('app/api/banking/money-accounts')];
  assert.equal(files.length, 23, 'eleven route files per kind and the cash and bank accounts');
  let checked = 0;
  for (const file of files) {
    const source = read(file);
    const voucher = /createVoucherRoutes\('(\w+)'\)\.(\w+);/.exec(source);
    const handlers = voucher ? createVoucherRoutes(voucher[1])[voucher[2]] : /createMoneyAccountRoutes\(\);/.test(source) ? createMoneyAccountRoutes() : null;
    assert.ok(handlers, `${file} binds known handlers`);
    const methods = [...source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = handlers\.(\w+);/g)].map(m => m[1]);
    assert.ok(methods.length, `${file} exports methods`);
    const url = `https://accounting.test/${file.replace(/^app\//, '').replace(/\/route\.js$/, '').replace('[id]', ID).replace('[attachmentId]', FILE)}`;
    for (const method of methods) {
      assert.equal(typeof handlers[method], 'function', `${file} ${method}`);
      const res = await handlers[method](new Request(url, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' }), ctx({ attachmentId: FILE }));
      assert.equal(res.status, 401, `${file} ${method}`);
      assert.match(res.headers.get('content-type') || '', /application\/json/, `${file} ${method}`);
      checked += 1;
    }
  }
  assert.equal(checked, 35, 'every exported method was called (16 per kind, 3 for cash and bank accounts)');
});
