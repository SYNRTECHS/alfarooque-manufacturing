'use strict';

/* The receivables and payables ageing over HTTP (lib/ageingRoutes.js):
     - the API and page paths resolve to the Customers and Suppliers permission modules, are not retired by
       middleware.js, and the sidebar links lead to pages that exist;
     - who may read and who may export. The handler runs against the real shared authorization
       (apps/shared/moduleAuthorization.js: URL -> module -> action) with a stand-in session and grant, so 401 and 403
       are the answers production gives;
     - the answer is JSON (or the workbook) with the rows of lib/ageing.js, and no failure carries database wording.
   The database is a stand-in that answers one function call with made-up documents. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');
const { moduleFromPath, modulesFor } = require('../../shared/permissionRegistry');
const { authorizeRequest } = require('../../shared/moduleAuthorization');
const { createAgeingRoute } = require('./ageingRoutes');
const { SIDES, buildAgeing, filterAgeing } = require('./ageing');
const { today } = require('./bookReportsStore');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const USER = '22222222-2222-4222-8222-222222222222';
const AS_OF = '2026-12-14';

const json = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

/* What acc_report_aging answers (made up): Acme owes 400.00 (61–90) and 107.00 (not due); Beta has a credit of 40.00. */
const documents = () => [
  { doc_key: 'smartlife:101', source: 'smartlife', native_id: null, external_id: '101', number: 'REF-101', party: 'Acme Trading', doc_date: '2026-10-05', due_date: null,
    currency: 'SAR', total_amount: 1000, paid_amount: 600, balance: 400, status: 'Partially Paid', settled_here: 99.99 },
  { doc_key: 'native:11111111-1111-4111-8111-111111111111', source: 'native', native_id: '11111111-1111-4111-8111-111111111111', external_id: null, number: 'INV-2026-00002',
    party: 'Acme Trading', doc_date: '2026-12-02', due_date: '2026-12-20', currency: 'SAR', total_amount: 207, paid_amount: 100, balance: 107, status: 'Partially Paid', settled_here: null },
  { doc_key: 'smartlife:106', source: 'smartlife', native_id: null, external_id: '106', number: 'REF-106', party: 'Beta Stores', doc_date: '2026-05-20', due_date: null,
    currency: 'SAR', total_amount: -40, paid_amount: 0, balance: -40, status: 'Unpaid', settled_here: 0 },
];

/* The same decisions lib/http.js makes, with the session and the grant supplied by the test instead of a cookie and
   the database: no session -> 401; otherwise the shared authorizeRequest decides -> 403 when the action is not held. */
function harness({ session, grant, saved, rpcError } = {}) {
  const calls = [];
  const db = {
    rpc: async (fn, args) => {
      calls.push([fn, args]);
      if (rpcError) return { data: null, error: rpcError };
      return { data: { side: args.p_side, as_of: args.p_as_of, cutover_date: '2026-12-01', documents: documents() }, error: null };
    },
    from() { throw new Error('the ageing reads through one database function and no table'); },
  };
  const permissions = { from(table) {
    return { select() { return this; }, eq() { return this; }, maybeSingle: async () => {
      if (table === 'platform_users') return { data: { is_active: true, is_approved: true } };
      if (table === 'app_permissions') return { data: grant || null };
      return { data: saved || null };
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
  const route = side => createAgeingRoute(side, { json, requireAction, getDb: () => db });
  return { calls, asked, customers: route('customer'), suppliers: route('supplier') };
}
const request = url => ({ url: `https://accounting.test${url}`, headers: { get: () => null } });
const admin = { sub: USER, role: 'admin' };
const role = name => ({ session: { sub: USER, role: name }, grant: { app_role: name, module_access: null } });
const API = { customers: SIDES.customer.api, suppliers: SIDES.supplier.api };

/* ── Where the paths lead ──────────────────────────────────────────────────────────────────────────────────────── */

test('the API and page paths resolve to the existing Customers and Suppliers modules of Accounting', () => {
  const ids = modulesFor('accounting').map(m => m.id);
  assert.ok(ids.includes('customers') && ids.includes('suppliers'));
  assert.deepEqual([SIDES.customer.api, SIDES.supplier.api], ['/api/smartlife/customers/ageing', '/api/smartlife/suppliers/ageing']);
  for (const [p, module] of [
    ['/api/smartlife/customers/ageing', 'customers'], ['/api/smartlife/customers/ageing?as_of=2026-12-14&q=acme', 'customers'],
    ['/api/smartlife/customers/ageing?format=xlsx&lang=ar', 'customers'], ['/smartlife/customers/ageing', 'customers'],
    ['/api/smartlife/suppliers/ageing', 'suppliers'], ['/api/smartlife/suppliers/ageing?as_of=2026-12-14&format=xlsx', 'suppliers'], ['/smartlife/suppliers/ageing', 'suppliers'],
    /* the statements they sit beside keep their module */
    ['/api/smartlife/customers/statement', 'customers'], ['/api/smartlife/suppliers/statement/parties', 'suppliers'],
  ]) assert.equal(moduleFromPath('accounting', p), module, p);
  assert.deepEqual([SIDES.customer.module, SIDES.supplier.module], ['customers', 'suppliers'], 'the page asks for the same module the API enforces');
});

test('middleware.js does not retire the API paths, and the pages go through the page gate', () => {
  const source = read('middleware.js');
  const retired = [...source.match(/const LOCAL_FINANCIAL_APIS = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.ok(retired.includes('/api/chart-of-accounts'), 'the retired list was read');
  for (const p of Object.values(API)) assert.equal(retired.some(prefix => p.startsWith(prefix)), false, `${p} is not retired`);
  const matcher = source.match(/matcher:\s*\[([\s\S]*?)\],\s*\};/)[1];
  assert.ok(matcher.includes("'/smartlife/:path*'"), 'the pages under /smartlife go through the page gate');
  assert.equal(matcher.includes("'/api/smartlife"), false, 'the API is answered by its own route, in JSON');
});

test('each route file binds GET to the handler of its own side; the pages and the sidebar links exist', () => {
  for (const [file, side] of [['app/api/smartlife/customers/ageing/route.js', 'customer'], ['app/api/smartlife/suppliers/ageing/route.js', 'supplier']]) {
    const source = read(file);
    assert.deepEqual([...source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = /g)].map(m => m[1]), ['GET'], `${file} is read-only`);
    assert.ok(source.includes(`createAgeingRoute('${side}')`), `${file} uses the ${side} handler`);
    assert.doesNotMatch(source, /getDb|\.from\(|\.rpc\(/, `${file} has no database access of its own`);
  }
  const shell = read('components/Shell.js');
  for (const [side, pageFile] of [['customer', 'app/(protected)/smartlife/customers/ageing/page.js'], ['supplier', 'app/(protected)/smartlife/suppliers/ageing/page.js']]) {
    assert.ok(read(pageFile).includes(`<PartyAgeing side="${side}" />`), pageFile);
    assert.ok(shell.includes(`href: '${SIDES[side].page}'`), `the sidebar links to ${SIDES[side].page}`);
    assert.ok(shell.indexOf(`href: '${SIDES[side].statement}'`) < shell.indexOf(`href: '${SIDES[side].page}'`), 'beside the statements');
  }
  assert.throws(() => createAgeingRoute('vendor'), /Unknown ageing side/);
  /* A calculated report: the component offers no way to add or change a record. */
  const component = read('components/PartyAgeing.js');
  assert.doesNotMatch(component, /method:\s*'(POST|PUT|PATCH|DELETE)'/);
  assert.doesNotMatch(component, /perm\.(add|edit|delete)/);
});

/* ── Who may read and who may export ───────────────────────────────────────────────────────────────────────────── */

test('without a session both answers are 401 in JSON and the database is not asked', async () => {
  const h = harness({});
  for (const kind of ['customers', 'suppliers']) {
    for (const res of [await h[kind](request(API[kind])), await h[kind](request(`${API[kind]}?format=xlsx`))]) {
      assert.equal(res.status, 401);
      assert.match(res.headers.get('content-type'), /application\/json/);
      assert.deepEqual(await res.json(), { error: 'Not authenticated.' });
    }
  }
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.asked, ['view', 'export', 'view', 'export'], 'JSON asks for View, the workbook for Export');
});

test('as the route files wire it (the real lib/http.js, no stand-ins): no session cookie is 401 before any database access', async () => {
  for (const side of ['customer', 'supplier']) {
    const real = createAgeingRoute(side);
    for (const res of [await real(request(SIDES[side].api)), await real(request(`${SIDES[side].api}?format=xlsx`))]) {
      assert.equal(res.status, 401);
      assert.match(res.headers.get('content-type'), /application\/json/);
      assert.deepEqual(await res.json(), { error: 'Not authenticated.' });
    }
  }
});

test('every role that may view Customers and Suppliers reads the report and, by default, exports it', async () => {
  for (const name of ['readonly', 'accountant', 'production', 'estimator', 'sales', 'manager']) {
    const h = harness(role(name));
    for (const kind of ['customers', 'suppliers']) {
      assert.equal((await h[kind](request(`${API[kind]}?as_of=${AS_OF}`))).status, 200, `${name} reads ${kind}`);
      const file = await h[kind](request(`${API[kind]}?as_of=${AS_OF}&format=xlsx`));
      assert.equal(file.status, 200, `${name} exports ${kind}`);
      assert.match(file.headers.get('content-type'), /spreadsheetml/);
    }
  }
});

test('a module switched off for the role hides the report (403); Export switched off keeps the screen and refuses the file', async () => {
  const off = harness({ ...role('manager'), saved: { can_view: false, can_add: false, can_edit: false, can_delete: false, miscellaneous: {} } });
  for (const kind of ['customers', 'suppliers']) {
    for (const res of [await off[kind](request(API[kind])), await off[kind](request(`${API[kind]}?format=xlsx`))]) {
      assert.equal(res.status, 403);
      assert.match((await res.json()).error, /^Permission required: (view|export)\.$/);
    }
  }
  assert.equal(off.calls.length, 0, 'nothing is read for a refused request');

  const noExport = harness({ ...role('accountant'), saved: { can_view: true, can_add: false, can_edit: false, can_delete: false, miscellaneous: { export: false } } });
  assert.equal((await noExport.customers(request(API.customers))).status, 200);
  const refused = await noExport.customers(request(`${API.customers}?format=xlsx`));
  assert.deepEqual([refused.status, await refused.json()], [403, { error: 'Permission required: export.' }]);

  /* A per-user override on one module does not open the other. */
  const one = harness({ session: { sub: USER, role: 'readonly' }, grant: { app_role: 'readonly', module_access: { suppliers: { view: false, add: false, edit: false, delete: false, miscellaneous: {} } } } });
  assert.deepEqual([(await one.customers(request(API.customers))).status, (await one.suppliers(request(API.suppliers))).status], [200, 403]);
});

/* ── The answer ────────────────────────────────────────────────────────────────────────────────────────────────── */

test('JSON: one read-only function call for the side and the date, and the rows of lib/ageing.js', async () => {
  const h = harness({ session: admin });
  const res = await h.customers(request(`${API.customers}?as_of=${AS_OF}`));
  assert.equal(res.status, 200);
  const { ageing } = await res.json();
  assert.deepEqual(h.calls, [['acc_report_aging', { p_side: 'sale', p_as_of: AS_OF }]]);
  assert.deepEqual(ageing, JSON.parse(JSON.stringify(buildAgeing({ side: 'sale', as_of: AS_OF, cutover_date: '2026-12-01', documents: documents() }))));
  assert.deepEqual(ageing.parties.map(p => [p.party, p.not_due, p.d61_90, p.owed, p.credits, p.balance]), [['Acme Trading', 107, 400, 507, 0, 507], ['Beta Stores', 0, 0, 0, -40, -40]]);
  assert.deepEqual([ageing.totals.owed, ageing.totals.credits, ageing.totals.balance], [507, -40, 467]);

  const suppliers = await h.suppliers(request(`${API.suppliers}?as_of=${AS_OF}&q=acme`));
  const body = (await suppliers.json()).ageing;
  assert.deepEqual(h.calls[1], ['acc_report_aging', { p_side: 'purchase', p_as_of: AS_OF }]);
  assert.deepEqual([body.side, body.q, body.parties.length, body.totals.balance, body.all.balance], ['supplier', 'acme', 1, 507, 467]);

  /* No date: today in the company's time zone, decided on the server. */
  const dated = (await (await h.customers(request(API.customers))).json()).ageing;
  assert.equal(dated.as_of, today());
  assert.match(dated.as_of, /^\d{4}-\d{2}-\d{2}$/);
});

test('a date that is not a date is a 400 and the database is not asked', async () => {
  const h = harness({ session: admin });
  for (const bad of ['14/12/2026', '2026-02-30', 'today', "2026-12-14'--"]) {
    const res = await h.customers(request(`${API.customers}?as_of=${encodeURIComponent(bad)}`));
    assert.deepEqual([res.status, await res.json()], [400, { error: 'The date must be written as YYYY-MM-DD.', code: 'INVALID_DATE' }], bad);
  }
  assert.equal(h.calls.length, 0);
});

test('Excel: the workbook holds the same rows and totals as the JSON for the same date and search', async () => {
  const h = harness({ session: admin });
  const cells = async res => {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await res.arrayBuffer()));
    const rows = [];
    workbook.worksheets[0].eachRow(row => rows.push(row.values.slice(1)));
    return { sheet: workbook.worksheets[0], rows };
  };
  const res = await h.customers(request(`${API.customers}?as_of=${AS_OF}&format=xlsx`));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /spreadsheetml/);
  assert.equal(res.headers.get('content-disposition'), `attachment; filename="receivables-ageing_${AS_OF}.xlsx"`);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const { rows } = await cells(res);
  const report = buildAgeing({ side: 'sale', as_of: AS_OF, cutover_date: '2026-12-01', documents: documents() });
  assert.equal(rows[1][0], 'Receivables ageing');
  assert.deepEqual(rows.find(r => r[0] === 'Period'), ['Period', `As of ${AS_OF}`]);
  const header = rows.findIndex(r => r[0] === 'Customer' && r[1] === 'Open documents');
  assert.deepEqual(rows[header], ['Customer', 'Open documents', 'Not due', '1–30 days', '31–60 days', '61–90 days', 'Over 90 days', 'Total owed', 'Credits', 'Balance']);
  assert.deepEqual(rows.slice(header + 1, header + 4), [
    ['Acme Trading', 2, 107, 0, 0, 400, 0, 507, 0, 507],
    ['Beta Stores', 1, 0, 0, 0, 0, 0, 0, -40, -40],
    ['Total', 3, report.totals.not_due, 0, 0, report.totals.d61_90, 0, report.totals.owed, report.totals.credits, report.totals.balance],
  ]);
  const docs = rows.findIndex(r => r[0] === 'Customer' && r[1] === 'Document');
  assert.deepEqual(rows.slice(docs + 1).map(r => [r[0], r[1], r[2], r[7], r[8], r[10]]), [
    ['Acme Trading', 'REF-101', 'SmartLife', 400, 70, '61–90 days'],
    ['Acme Trading', 'INV-2026-00002', 'Alfarooque', 107, 0, 'Not due'],
    ['Beta Stores', 'REF-106', 'SmartLife', -40, undefined, 'Credit'],
  ]);
  assert.ok(rows.some(r => r[0] === 'Note' && /aged from their document date/.test(r[1])), 'the source limits are in the file');

  /* Arabic, searched: right-to-left sheet, the rows of the search only. */
  const arabic = await h.suppliers(request(`${API.suppliers}?as_of=${AS_OF}&format=xlsx&lang=ar&q=beta`));
  assert.equal(arabic.headers.get('content-disposition'), `attachment; filename="payables-ageing_${AS_OF}.xlsx"`, 'an ASCII file name: no party name or search text in a header');
  const ar = await cells(arabic);
  assert.equal(ar.sheet.views[0].rightToLeft, true);
  assert.equal(ar.rows[1][0], SIDES.supplier.title[1]);
  const shown = filterAgeing(buildAgeing({ side: 'purchase', as_of: AS_OF, cutover_date: '2026-12-01', documents: documents() }), 'beta');
  const head = ar.rows.findIndex(r => r[0] === SIDES.supplier.party[1]);
  assert.deepEqual(ar.rows.slice(head + 1, head + 3).map(r => [r[0], r[r.length - 1]]), [['Beta Stores', shown.totals.balance], ['الإجمالي', shown.totals.balance]]);
});

test('a database failure, a missing function or a missing configuration is JSON with a fixed text and no database wording', async t => {
  t.mock.method(console, 'error', () => {});
  const answer = async (h, url = API.customers) => { const res = await h.customers(request(url)); return [res.status, res.headers.get('content-type'), await res.text()]; };

  const [status, type, body] = await answer(harness({ session: admin, rpcError: { code: '42P01', message: 'relation "public.acc_document_register" does not exist' } }));
  assert.equal(status, 500);
  assert.match(type, /application\/json/);
  assert.deepEqual(JSON.parse(body), { error: 'The report could not be loaded.', code: 'REPORT_FAILED' });
  assert.doesNotMatch(body, /relation|acc_|public\.|column|schema|supabase/i);

  const missing = await answer(harness({ session: admin, rpcError: { code: 'PGRST202', message: 'Could not find the function public.acc_report_aging(p_as_of, p_side) in the schema cache' } }));
  assert.deepEqual([missing[0], JSON.parse(missing[2]).code], [503, 'REPORTS_NOT_INSTALLED']);
  assert.doesNotMatch(missing[2], /acc_report_aging|schema cache/);
  for (const format of ['', '?format=xlsx']) {
    const again = await answer(harness({ session: admin, rpcError: { code: 'XX000', message: 'connection to server at "db.internal" failed' } }), `${API.customers}${format}`);
    assert.deepEqual([again[0], JSON.parse(again[2])], [500, { error: 'The report could not be loaded.', code: 'REPORT_FAILED' }], 'the export fails the same way, in JSON');
  }

  const noConfig = createAgeingRoute('customer', { json, requireAction: async () => ({ session: admin }),
    getDb: () => { const e = new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured.'); e.code = 'NO_CONFIG'; throw e; } });
  const res = await noConfig(request(API.customers));
  const text = await res.text();
  assert.deepEqual([res.status, JSON.parse(text)], [503, { error: 'The database connection is not configured.', code: 'NO_CONFIG' }]);
  assert.doesNotMatch(text, /SUPABASE|SERVICE_ROLE/i);

  /* An answer that is not the function's shape is a failure, never an empty report shown as "nothing is owed". */
  const odd = createAgeingRoute('customer', { json, requireAction: async () => ({ session: admin }), getDb: () => ({ rpc: async () => ({ data: null, error: null }) }) });
  assert.equal((await odd(request(API.customers))).status, 500);
});
