'use strict';

/* Ledger core without a database: the tree (unlimited depth, parent = sum of children, cycles and orphans), search
   with ancestors, expand to a level, statement filters / sorting / page and filtered totals, payload checks, and the
   route handlers (permission gate, admin-only changes, JSON on every failure) with stand-in dependencies. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const core = require('./ledgerCore');
const { createLedgerRoutes } = require('./ledgerCoreRoutes');
const { moduleFromPath } = require('../../shared/permissionRegistry');

const A = (id, code, parent, balance, extra = {}) => ({ id, account_code: code, name: `Account ${code}`, parent_id: parent, own: balance == null ? null : { balance, debit: 0, credit: 0, lines: 1 }, ...extra });

test('tree: unlimited depth from the parent links, children sorted, parent total = own + children, no double count', () => {
  const rows = [A('r', '1', null, null), A('a', '11', 'r', '10.1234'), A('b', '12', 'r', null), A('c', '121', 'b', '5'), A('d', '1211', 'c', '-2.5'),
    A('e', '12111', 'd', '0.0001'), A('f', '121111', 'e', '1'), A('g', '1211111', 'f', '1')];
  const tree = core.buildTree(rows, { figures: core.accountFigures });
  assert.equal(tree.maxDepth, 6, 'seven levels: depth 0 to 6');
  const n = id => tree.byId.get(id);
  assert.equal(core.fromUnits(n('r').total.balance), 14.6235, '10.1234 + 5 - 2.5 + 0.0001 + 1 + 1');
  assert.equal(core.fromUnits(n('b').total.balance), 4.5001);
  assert.equal(core.fromUnits(n('c').total.balance), 4.5001, 'c = own 5 + d subtree (-0.4999)');
  assert.deepEqual(n('r').children.map(c => c.account_code), ['11', '12']);
  assert.deepEqual(n('g').path, ['r', 'b', 'c', 'd', 'e', 'f']);
  assert.equal(n('r').descendants, 7);
});

test('tree: an orphan and a cycle become roots, flagged, and the walk terminates', () => {
  const tree = core.buildTree([A('x', '1', 'y', '1'), A('y', '2', 'x', '1'), A('o', '3', 'missing', '2'), A('k', '31', 'o', '3')], { figures: core.accountFigures });
  assert.ok(tree.cycles.length >= 1);
  assert.equal(tree.byId.get('o').orphan, true);
  assert.equal(core.fromUnits(tree.byId.get('o').total.balance), 5);
});

test('expand all / to level / search reveals the ancestors of every match (Arabic letters normalised)', () => {
  const rows = [A('r', '1', null, null, { name: 'Assets', name_ar: 'الأصول' }), A('a', '11', 'r', null, { name: 'Cash', name_ar: 'النقدية' }),
    A('b', '111', 'a', null, { name: 'Main box', name_ar: 'الصندوق الرئيسي' }), A('c', '12', 'r', null, { name: 'Banks', name_ar: 'البنوك' })];
  const tree = core.buildTree(rows);
  assert.deepEqual([...core.expandAll(tree.byId)].sort(), ['a', 'r']);
  assert.deepEqual([...core.expandToLevel(tree.byId, 2)], ['r']);
  assert.deepEqual(core.visibleRows(tree.roots, new Set(['r'])).map(n => n.id), ['r', 'a', 'c']);
  const hit = core.searchTree(tree.byId, 'الصندوق');
  assert.deepEqual([...hit.matches], ['b']);
  assert.deepEqual([...hit.expand].sort(), ['a', 'r']);
  assert.deepEqual(core.filteredRows(tree.roots, core.keepSet(tree.byId, hit), hit.expand).map(n => n.id), ['r', 'a', 'b']);
  assert.deepEqual([...core.searchTree(tree.byId, '111').matches], ['b'], 'by number');
  assert.deepEqual([...core.searchTree(tree.byId, 'اصول').matches], ['r'], 'hamza forms match');
});

test('statement view: column filters, sorting, page totals and full filtered totals; reset rows are not movement', () => {
  const rows = [
    { seq: 1, entry_no: 'J1', entry_date: '2026-01-01', reset: true, debit: '100', credit: 0, balance: '100', entry_kind: 'open_dailymove' },
    { seq: 2, entry_no: 'J2', entry_date: '2026-01-05', debit: '10.1234', credit: 0, balance: '110.1234', entry_kind: 'sales', cost_center_number: '1001', cost_center_name: 'Factory' },
    { seq: 3, entry_no: 'J3', entry_date: '2026-01-06', debit: 0, credit: '5', balance: '105.1234', entry_kind: 'manual' },
    { seq: 4, entry_no: 'J4', entry_date: '2026-01-07', debit: 0, credit: '0.0001', balance: '105.1233', entry_kind: 'manual', cost_center_number: '1002' },
  ];
  const all = core.statementView(rows, { pageSize: 2 });
  assert.deepEqual([all.total, all.pages, all.pageTotals.debit, all.filteredTotals.debit, all.filteredTotals.credit], [4, 2, 10.1234, 10.1234, 5.0001]);
  const filtered = core.statementView(rows, { filters: { cost_center: 'factory' } });
  assert.deepEqual(filtered.rows.map(r => r.entry_no), ['J2']);
  const sorted = core.statementView(rows, { sort: { key: 'credit', dir: 'desc' } });
  assert.deepEqual(sorted.rows.map(r => r.entry_no), ['J3', 'J4', 'J1', 'J2']);
  assert.equal(core.statementView(rows, { filters: { entry_kind: 'journal' } }).total, 2);
  assert.equal(core.formatAmount('-1234.5'), '(1,234.50)');
  assert.equal(core.formatAmount('0.1234'), '0.12');
  assert.equal(core.formatAmount('0.1234', { places: 4 }), '0.1234');
});

test('payloads: account fields cleaned, journal lines two decimals one side, recurring balanced', () => {
  assert.deepEqual(core.accountPayload({ account_code: ' 1101 ', name: 'Cash', currency: 'sar', is_active: true, junk: 1 }), { account_code: '1101', name: 'Cash', currency: 'SAR', is_active: true });
  assert.throws(() => core.accountPayload({ account_type: 'Cash' }), e => e.code === 'INVALID_ACCOUNT_TYPE');
  assert.throws(() => core.accountPayload({ parent_id: 'x' }), e => e.code === 'PARENT_NOT_FOUND');
  const id = '00000000-0000-4000-8000-000000000001';
  assert.throws(() => core.journalLines([{ account_id: id, debit: '1.234' }]), e => e.code === 'INVALID_AMOUNT');
  assert.throws(() => core.journalLines([{ account_id: id, debit: '1', credit: '1' }]), e => e.code === 'INVALID_VOUCHER_LINE');
  assert.throws(() => core.recurringPayload({ name: 'R', frequency: 'monthly', start_date: '2026-01-31', lines: [{ account_id: id, debit: '1' }, { account_id: id, credit: '2' }] }),
    e => e.code === 'UNBALANCED_JOURNAL');
  assert.equal(core.recurringPayload({ name: 'R', frequency: 'monthly', start_date: '2026-01-31', lines: [{ account_id: id, debit: '1' }, { account_id: id, credit: '1' }] }).lines.length, 2);
  assert.equal(core.mapDbError({ message: 'ACC:ACCOUNT_IS_MAPPED:cash' }).extra.key, 'cash');
  assert.equal(core.mapDbError({ message: 'ACC:SOMETHING_NEW' }).status, 409, 'an unknown code is still a safe refusal');
  assert.equal(core.mapDbError({ message: 'relation x does not exist' }), null);
  assert.equal(core.documentHref({ kind: 'imported', record_type: 'sales_invoice', external_id: '5' }), '/smartlife/sales-invoices/5/print');
});

/* ---- routes ---- */
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
function harness({ role = 'admin', allowed = true, store = {} } = {}) {
  const calls = [];
  const deps = {
    json,
    getDb: () => ({}),
    today: () => '2026-12-17',
    requireAction: async (req, action) => { calls.push(['action', action, new URL(req.url).pathname]); return allowed ? { session: { sub: 'u1', role } } : { response: json({ error: 'denied' }, 403) }; },
    requireSession: async (req, opts) => { calls.push(['session', opts && opts.adminOnly]); return role === 'admin' ? { session: { sub: 'u1', role } } : { response: json({ error: 'Viewers cannot perform this action.' }, 403) }; },
    store: new Proxy(store, { get: (t, k) => t[k] || (async (...args) => { calls.push(['store', k, args.slice(1)]); return { ok: k }; }) }),
  };
  return { routes: createLedgerRoutes(deps), calls };
}
const req = (url, method = 'GET', body) => new Request(`http://x${url}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
const ctx = params => ({ params: Promise.resolve(params) });
const ID = '00000000-0000-4000-8000-000000000001';

test('routes: viewing needs View on the URL module; changing the chart needs an administrator', async () => {
  const viewer = harness({ role: 'accountant' });
  assert.equal((await viewer.routes.chart.GET(req('/api/chart-of-accounts?as_of=2026-12-31'))).status, 200);
  assert.deepEqual(viewer.calls[0], ['action', 'view', '/api/chart-of-accounts']);
  const refused = await viewer.routes.chart.POST(req('/api/chart-of-accounts', 'POST', { account_code: '9', name: 'X' }));
  assert.equal(refused.status, 403);
  assert.equal(viewer.calls.some(c => c[0] === 'store' && c[1] === 'saveAccount'), false, 'nothing reached the database');
  const admin = harness();
  assert.equal((await admin.routes.chart.POST(req('/api/chart-of-accounts', 'POST', { account_code: '9', name: 'X', admin_correction: true }))).status, 200);
  const saved = admin.calls.find(c => c[1] === 'saveAccount');
  assert.equal(saved[2][0].admin_correction, false, 'a create is never a correction');
  assert.equal((await admin.routes.account.PATCH(req(`/api/chart-of-accounts/${ID}`, 'PATCH', { action: 'deactivate', reason: 'closed branch' }), ctx({ id: ID }))).status, 200);
  assert.deepEqual(admin.calls.find(c => c[1] === 'setActive')[2], [ID, false, 'closed branch', 'u1']);
  assert.equal((await admin.routes.account.DELETE(req('/api/chart-of-accounts/bad', 'DELETE', { reason: 'x' }), ctx({ id: 'bad' }))).status, 404);
  assert.equal((await admin.routes.chart.POST(new Request('http://x/api/chart-of-accounts', { method: 'POST', body: 'nope' }))).status, 400);
});

test('routes: statement dates and branch are checked; errors are JSON with a safe message', async () => {
  const { routes } = harness();
  assert.equal((await routes.statement.GET(req('/api/chart-of-accounts/statement'))).status, 400);
  assert.equal((await routes.statement.GET(req('/api/chart-of-accounts/statement?account=1101&from=2026-02-01&to=2026-01-01'))).status, 400);
  assert.equal((await routes.statement.GET(req('/api/chart-of-accounts/statement?account=1101&branch=1;drop'))).status, 400);
  const ok = harness();
  await ok.routes.statement.GET(req('/api/chart-of-accounts/statement?account=1101&branch=1'));
  assert.deepEqual(ok.calls.find(c => c[1] === 'statement')[2][0], { account: '1101', from: '2026-01-01', to: '2026-12-17', branch: '1', children: null });
  const failing = harness({ store: { chart: async () => { throw new Error('connection to 10.0.0.1 refused'); } } });
  const res = await failing.routes.chart.GET(req('/api/chart-of-accounts'));
  assert.equal(res.status, 500);
  assert.doesNotMatch(JSON.stringify(await res.json()), /10\.0\.0\.1/);
});

test('routes: entry actions map to copy=add, approve=post, correct=reverse; SmartLife entries cannot be approved or corrected', async () => {
  const native = { voucher: { id: ID, kind: 'journal', version: 2 } };
  const h = harness({ store: { entry: async () => native } });
  const post = (src, body, headers = {}) => h.routes.entry.POST(new Request(`http://x/api/journal-entries/ledger/${src}/k1`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }), ctx({ src, key: 'k1' }));
  assert.equal((await post('imported', { action: 'copy' })).status, 400, 'copy needs an Idempotency-Key');
  assert.equal((await post('imported', { action: 'copy' }, { 'Idempotency-Key': 'abc' })).status, 200);
  assert.deepEqual(h.calls.filter(c => c[0] === 'action').map(c => c[1]), ['add', 'add']);
  assert.equal((await post('native', { action: 'approve', expected_version: 2 })).status, 200);
  assert.equal((await post('native', { action: 'correct', expected_version: 2, reason: 'no' })).status, 400);
  assert.equal((await post('native', { action: 'correct', expected_version: 2, reason: 'wrong amount', date: '2026-12-10' })).status, 200);
  assert.deepEqual(h.calls.filter(c => c[0] === 'action').map(c => c[1]).slice(2), ['post', 'reverse', 'add', 'reverse', 'add'], 'a correction needs Reverse and Add');
  const sl = harness({ store: { entry: async () => ({ voucher: null }) } });
  const r = await sl.routes.entry.POST(new Request('http://x/api/journal-entries/ledger/imported/9', { method: 'POST', body: JSON.stringify({ action: 'approve', expected_version: 1 }) }), ctx({ src: 'imported', key: '9' }));
  assert.equal(r.status, 404);
  assert.equal((await post('native', { action: 'delete' })).status, 400);
});

test('routes: recurring and cost centres pick the action from the body; import is for administrators', async () => {
  const viewer = harness({ role: 'accountant' });
  assert.equal((await viewer.routes.costCenters.POST(req('/api/cost-centers', 'POST', { action: 'import' }))).status, 403);
  await viewer.routes.costCenters.POST(req('/api/cost-centers', 'POST', { code: '10', name: 'Ops' }));
  await viewer.routes.costCenters.POST(req('/api/cost-centers', 'POST', { id: ID, code: '10', name: 'Ops' }));
  await viewer.routes.costCenters.POST(req('/api/cost-centers', 'POST', { action: 'archive', id: ID, reason: 'closed' }));
  assert.deepEqual(viewer.calls.filter(c => c[0] === 'action').map(c => c[1]), ['add', 'edit', 'edit']);
  const h = harness();
  await h.routes.recurringItem.POST(req(`/api/journal-entries/recurring/${ID}`, 'POST', { action: 'generate' }), ctx({ id: ID }));
  assert.deepEqual(h.calls.find(c => c[1] === 'recurringGenerate')[2], [ID, '2026-12-17', 'u1']);
  assert.equal((await h.routes.recurringItem.POST(req(`/api/journal-entries/recurring/${ID}`, 'POST', { action: 'generate', as_of: '2030-01-01' }), ctx({ id: ID }))).status, 400);
});

test('URL modules, middleware and route files: the chart is no longer retired, /assets still is; every route file binds its own handlers', () => {
  for (const [p, m] of [['/api/chart-of-accounts', 'accounts'], ['/api/chart-of-accounts/statement', 'accounts'], ['/chart-of-accounts/statement', 'accounts'],
    ['/api/journal-entries/ledger/native/x', 'journals'], ['/api/journal-entries/recurring', 'journals'], ['/journal-entries/recurring', 'journals'],
    ['/api/cost-centers', 'cost-centers'], ['/cost-centers/statement', 'cost-centers']]) assert.equal(moduleFromPath('accounting', p), m, p);
  const root = path.join(__dirname, '..');
  const mw = fs.readFileSync(path.join(root, 'middleware.js'), 'utf8');
  const list = name => [...mw.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`))[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.deepEqual(list('LOCAL_FINANCIAL_APIS'), ['/api/assets']);
  assert.deepEqual(list('LEGACY_FINANCIAL_PAGES'), ['/assets']);
  assert.ok(list('NATIVE_DOCUMENT_APIS').includes('/api/chart-of-accounts'));
  assert.ok(mw.includes("'/cost-centers/:path*'"), 'the cost-centre pages go through the page gate');
  const files = {
    'chart-of-accounts/route.js': ['chart', ['GET', 'POST']], 'chart-of-accounts/[id]/route.js': ['account', ['DELETE', 'GET', 'PATCH']],
    'chart-of-accounts/next-number/route.js': ['nextNumber', ['GET']], 'chart-of-accounts/integrity/route.js': ['integrity', ['GET']],
    'chart-of-accounts/statement/route.js': ['statement', ['GET']], 'journal-entries/ledger/[src]/[key]/route.js': ['entry', ['GET', 'POST']],
    'journal-entries/ledger/route.js': ['ledgerList', ['GET']], 'account-balances/route.js': ['balances', ['GET']],
    'journal-entries/[id]/approve/route.js': ['approval', ['GET', 'POST']],
    'journal-entries/recurring/route.js': ['recurring', ['GET', 'POST']], 'journal-entries/recurring/[id]/route.js': ['recurringItem', ['POST']],
    'cost-centers/route.js': ['costCenters', ['GET', 'POST']], 'cost-centers/statement/route.js': ['costCenterStatement', ['GET']],
  };
  for (const [file, [group, methods]] of Object.entries(files)) {
    const src = fs.readFileSync(path.join(root, 'app', 'api', file), 'utf8');
    assert.match(src, new RegExp(`createLedgerRoutes\\(\\)\\.${group};`), file);
    assert.deepEqual([...src.matchAll(/export const (GET|POST|PATCH|DELETE) = routes\.(\w+);/g)].map(m => { assert.equal(m[1], m[2]); return m[1]; }).sort(), methods, file);
    assert.doesNotMatch(src, /from\(['"]acc_/, `${file} never writes a table directly`);
  }
});

/* ---- review fixes (independent review of d2c469b) ---- */

test('routes: the entry action must be a plain listed string; a correction needs Reverse AND Add and never runs on another action', async () => {
  const native = { voucher: { id: ID, kind: 'journal', version: 2 } };
  for (const action of [['correct'], { toString: () => 'correct' }, 'constructor', '__proto__', 'toString', 'Correct', '']) {
    const h = harness({ store: { entry: async () => native } });
    const res = await h.routes.entry.POST(new Request('http://x/api/journal-entries/ledger/native/k1', { method: 'POST', body: JSON.stringify({ action, expected_version: 2, reason: 'wrong amount' }) }), ctx({ src: 'native', key: 'k1' }));
    assert.equal(res.status, 400, `action ${JSON.stringify(action)} is refused`);
    assert.equal(h.calls.length, 0, 'no permission was checked and nothing reached the database');
  }
  /* Reverse held, Add not: the correction stops before the database */
  const calls = [];
  const deps = {
    json, getDb: () => ({}), today: () => '2026-12-17',
    requireAction: async (req, action) => { calls.push(action); return action === 'add' ? { response: json({ error: 'denied' }, 403) } : { session: { sub: 'u1', role: 'accountant' } }; },
    requireSession: async () => ({ session: { sub: 'u1' } }),
    store: { entry: async () => native, correct: async () => { calls.push('CORRECTED'); return {}; } },
  };
  const res = await createLedgerRoutes(deps).entry.POST(new Request('http://x/api/journal-entries/ledger/native/k1', { method: 'POST', body: JSON.stringify({ action: 'correct', expected_version: 2, reason: 'wrong amount' }) }), ctx({ src: 'native', key: 'k1' }));
  assert.equal(res.status, 403);
  assert.deepEqual(calls, ['reverse', 'add']);
});

test('routes: active state changes only through deactivate / restore with a reason; malformed ids are refused, never re-read as new', async () => {
  const h = harness();
  const patch = body => h.routes.account.PATCH(req(`/api/chart-of-accounts/${ID}`, 'PATCH', body), ctx({ id: ID }));
  const r1 = await patch({ name: 'X', is_active: false });
  assert.equal(r1.status, 400); assert.equal((await r1.json()).code, 'USE_ACTIVE_ACTION');
  assert.equal((await patch({ action: 'restore' })).status, 400, 'restore without a reason');
  assert.equal((await patch({ action: 'deactivate', reason: 'no' })).status, 400);
  assert.equal(h.calls.some(c => c[0] === 'store'), false);
  const rec = await h.routes.recurring.POST(req('/api/journal-entries/recurring', 'POST', { id: 'not-a-uuid', name: 'R', frequency: 'monthly', start_date: '2026-01-31', lines: [] }));
  assert.equal(rec.status, 404);
  const cc = await h.routes.costCenters.POST(req('/api/cost-centers', 'POST', { id: 'x', code: '1', name: 'A' }));
  assert.equal(cc.status, 404);
  assert.equal(h.calls.some(c => c[0] === 'store'), false, 'nothing reached the database');
});

test('payloads: over-long codes and names are refused, never cut; a malformed cost centre on a line is refused', () => {
  assert.throws(() => core.accountPayload({ account_code: '1'.repeat(41), name: 'x' }), e => e.code === 'ACCOUNT_CODE_INVALID');
  assert.throws(() => core.accountPayload({ account_code: '1', name: 'x'.repeat(201) }), e => e.code === 'ACCOUNT_NAME_TOO_LONG');
  assert.throws(() => core.costCenterPayload({ code: 'C'.repeat(41), name: 'x' }), e => e.code === 'COST_CENTER_CODE_INVALID');
  const id = '00000000-0000-4000-8000-000000000001';
  assert.throws(() => core.journalLines([{ account_id: id, debit: '1', cost_center_id: 'abc' }]), e => e.code === 'COST_CENTER_NOT_FOUND');
  assert.equal(core.journalLines([{ account_id: id, debit: '1', cost_center_id: id }])[0].cost_center_id, id);
});

test('store: recurring templates and runs are read page by page; nothing beyond 1,000 rows is dropped', async () => {
  const store = require('./ledgerCoreStore');
  const rows = { acc_recurring_journals: Array.from({ length: 3 }, (_, i) => ({ id: `t${i}` })), acc_recurring_journal_runs: Array.from({ length: 2345 }, (_, i) => ({ id: `r${i}` })) };
  const sb = { from: table => { const q = { select: () => q, order: () => q, range: async (a, b) => ({ data: rows[table].slice(a, b + 1), error: null }) }; return q; } };
  const out = await store.recurringList(sb);
  assert.equal(out.templates.length, 3);
  assert.equal(out.runs.length, 2345);
  assert.equal(new Set(out.runs.map(r => r.id)).size, 2345);
});

/* ---- round 3 ---- */

test('payloads: a cost centre given as false, 0 or an object is refused, never dropped', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  for (const bad of [false, 0, {}, [], 'x']) {
    assert.throws(() => core.journalLines([{ account_id: id, debit: '1', cost_center_id: bad }]), e => e.code === 'COST_CENTER_NOT_FOUND', JSON.stringify(bad));
  }
  assert.equal(core.journalLines([{ account_id: id, debit: '1', cost_center_id: '' }])[0].cost_center_id, null);
  assert.throws(() => core.costCenterPayload({ code: '1', name: 'A', map_history: 'yes' }), e => e.code === 'INVALID_PATCH');
});

test('routes: mapping a code\'s imported history to a cost centre needs an administrator as well as Add / Edit', async () => {
  const viewer = harness({ role: 'accountant' });
  const res = await viewer.routes.costCenters.POST(req('/api/cost-centers', 'POST', { code: 'C77', name: 'Old', map_history: true, reason: 'department of the old system' }));
  assert.equal(res.status, 403);
  assert.equal(viewer.calls.some(c => c[0] === 'store'), false);
  const admin = harness();
  await admin.routes.costCenters.POST(req('/api/cost-centers', 'POST', { code: 'C77', name: 'Old', map_history: true, reason: 'department of the old system' }));
  assert.deepEqual(admin.calls.filter(c => c[0] !== 'store').map(c => c.slice(0, 2)), [['session', true], ['action', 'add']]);
  assert.equal(admin.calls.find(c => c[1] === 'costCenterSave')[2][0].map_history, true);
});

test('navigation: the sidebar opens the native pages; the old snapshot routes redirect there with the parameters that still mean something', () => {
  const root = path.join(__dirname, '..');
  const shell = fs.readFileSync(path.join(root, 'components', 'Shell.js'), 'utf8');
  for (const old of ["href: '/smartlife/accounts'", "href: '/smartlife/account-balances'", "href: '/smartlife/daily-move'", "href: '/smartlife/cost-centers'"]) {
    assert.equal(shell.includes(old), false, `${old} is no longer a sidebar link`);
  }
  for (const page of ["href: '/chart-of-accounts', label: 'Chart of Accounts'", "href: '/journal-entries/ledger', label: 'Daily Move'", "href: '/cost-centers', label: 'Cost Centers'",
    "href: '/chart-of-accounts/statement'", "href: '/journal-entries/recurring'"]) assert.ok(shell.includes(page), page);
  const mw = fs.readFileSync(path.join(root, 'middleware.js'), 'utf8');
  const block = mw.match(/const NATIVE_REDIRECTS = \{([\s\S]*?)\};/)[1];
  /* account-balances now lands on its own page under its own module (review of 1a19afa): was '/chart-of-accounts' */
  for (const [from, to] of [['/smartlife/accounts', '/chart-of-accounts'], ['/smartlife/account-balances', '/account-balances'], ['/smartlife/daily-move', '/journal-entries/ledger'], ['/smartlife/cost-centers', '/cost-centers']]) {
    assert.match(block, new RegExp(`'${from}': \\['${to}'`), from);
    assert.equal(moduleFromPath('accounting', to), moduleFromPath('accounting', from), `${from} -> ${to}: the same permission module, so whoever opened the old page opens the new one`);
  }
  assert.equal(moduleFromPath('accounting', '/api/account-balances'), 'account-balances', 'its data comes from an API under the same module');
  assert.ok(mw.indexOf('|| nativeRedirect(req)') > mw.indexOf('if (!session) return redirectTo'), 'only a signed-in user is redirected');
  const overview = fs.readFileSync(path.join(root, 'app', '(protected)', 'smartlife', 'accounting-system', 'page.js'), 'utf8');
  assert.equal(/href: '\/smartlife\/(accounts|account-balances|daily-move|cost-centers)'/.test(overview), false, 'in-app links open the native pages');
  /* no old-system wording on the ledger-core pages (comments aside) */
  for (const f of fs.readdirSync(path.join(root, 'components', 'ledger'))) {
    const visible = fs.readFileSync(path.join(root, 'components', 'ledger', f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/['`"][^'`"\n]*(SmartLife|SmartERP|سمارت لايف)[^'`"\n]*['`"]/.test(visible), false, `${f} shows no old-system name`);
  }
});

test('routes: account balances are read under the Account Balances module and offer no change', async () => {
  const h = harness({ role: 'accountant' });
  assert.equal((await h.routes.balances.GET(req('/api/account-balances?as_of=2026-12-31'))).status, 200);
  assert.deepEqual(h.calls[0], ['action', 'view', '/api/account-balances']);
  assert.deepEqual(Object.keys(h.routes.balances), ['GET']);
  assert.equal((await h.routes.ledgerList.GET(req('/api/journal-entries/ledger?src=not_counted'))).status, 200, 'the not-counted group can be listed');
  assert.equal((await h.routes.ledgerList.GET(req('/api/journal-entries/ledger?src=other'))).status, 400);
});
