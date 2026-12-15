'use strict';

/* The customer and supplier master over HTTP (lib/partyMasterRoutes.js):
     - the new paths resolve to the Customers and Suppliers permission modules and are not retired by middleware.js;
     - who may do what. The handlers run against the real shared authorization (apps/shared/moduleAuthorization.js:
       URL -> module -> action) with a stand-in session and grant, so 401 and 403 are the answers production gives;
     - every answer is JSON and no failure carries database wording. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { moduleFromPath, modulesFor } = require('../../shared/permissionRegistry');
const { authorizeRequest } = require('../../shared/moduleAuthorization');
const { createPartyRoutes } = require('./partyMasterRoutes');
const { strictDb } = require('./partyMasterTestkit');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8');
const ID = '00000000-0000-4000-8000-00000000abcd';
const USER = '22222222-2222-4222-8222-222222222222';
const VAT = '300000000000003';

const json = (data, status) => new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });

/* The same decisions lib/http.js makes, with the session and the grant supplied by the test instead of a cookie and
   the database: no session -> 401; otherwise the shared authorizeRequest decides -> 403 when the action is not held. */
function harness({ session, grant, saved } = {}) {
  const db = strictDb();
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
  const routes = kind => createPartyRoutes(kind, { json, requireAction, getDb: () => db });
  return { db, asked, customers: routes('customer'), suppliers: routes('supplier') };
}
const request = (url, body) => ({ url: `https://accounting.test${url}`, headers: { get: () => null }, json: async () => { if (body === undefined) throw new SyntaxError('no body'); return body; } });
const params = id => ({ params: Promise.resolve({ id }) });
const admin = { sub: USER, role: 'admin' };
const role = name => ({ session: { sub: USER, role: name }, grant: { app_role: name, module_access: null } });

/* ── Where the paths lead ──────────────────────────────────────────────────────────────────────────────────────── */

test('the API and page paths resolve to the existing Customers and Suppliers modules of Accounting', () => {
  const ids = modulesFor('accounting').map(m => m.id);
  assert.ok(ids.includes('customers') && ids.includes('suppliers'));
  for (const [p, module] of [
    ['/api/customers', 'customers'], [`/api/customers/${ID}`, 'customers'], [`/api/customers/${ID}?action=reactivate`, 'customers'], ['/api/customers?q=noor&page=2', 'customers'],
    ['/api/suppliers', 'suppliers'], [`/api/suppliers/${ID}`, 'suppliers'], [`/api/suppliers/${ID}?updated_at=2026-12-01T08:00:00Z`, 'suppliers'],
    ['/customers', 'customers'], ['/customers/new', 'customers'], [`/customers/${ID}`, 'customers'],
    ['/suppliers', 'suppliers'], ['/suppliers/new', 'suppliers'], [`/suppliers/${ID}`, 'suppliers'],
    /* the read-only SmartLife lists keep their module */
    ['/api/smartlife/customers', 'customers'], ['/api/smartlife/suppliers', 'suppliers'], ['/smartlife/customers', 'customers'],
  ]) assert.equal(moduleFromPath('accounting', p), module, p);
});

test('middleware.js does not retire the new API paths, and gates the new pages', () => {
  const source = read('middleware.js');
  const retired = [...source.match(/const LOCAL_FINANCIAL_APIS = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map(m => m[1]);
  assert.ok(retired.includes('/api/chart-of-accounts'), 'the retired list was read');
  for (const p of ['/api/customers', `/api/customers/${ID}`, '/api/suppliers', `/api/suppliers/${ID}`]) {
    assert.equal(retired.some(prefix => p.startsWith(prefix)), false, `${p} is not retired`);
  }
  const matcher = source.match(/matcher:\s*\[([\s\S]*?)\],\s*\};/)[1];
  for (const page of ["'/customers/:path*'", "'/suppliers/:path*'"]) assert.ok(matcher.includes(page), `${page} goes through the page gate`);
  for (const api of ["'/api/customers", "'/api/suppliers"]) assert.equal(matcher.includes(api), false, `${api} is answered by its own route, in JSON`);
});

test('each route file binds its methods to the handlers of its own kind', () => {
  const methods = source => [...source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE) = /g)].map(m => m[1]).sort();
  for (const [file, kind, part, expected] of [
    ['app/api/customers/route.js', 'customer', 'collection', ['GET', 'POST']],
    ['app/api/customers/[id]/route.js', 'customer', 'item', ['DELETE', 'GET', 'PATCH']],
    ['app/api/suppliers/route.js', 'supplier', 'collection', ['GET', 'POST']],
    ['app/api/suppliers/[id]/route.js', 'supplier', 'item', ['DELETE', 'GET', 'PATCH']],
  ]) {
    const source = read(file);
    assert.deepEqual(methods(source), expected, file);
    assert.ok(source.includes(`createPartyRoutes('${kind}').${part}`), `${file} uses the ${kind} ${part} handlers`);
    assert.doesNotMatch(source, /getDb|\.from\(/, `${file} has no database access of its own`);
  }
  assert.equal(createPartyRoutes('customer').item.PUT, undefined);
  assert.throws(() => createPartyRoutes('vendor'), /Unknown party type/);
});

/* ── Who may do what ───────────────────────────────────────────────────────────────────────────────────────────── */

async function everyCall(h, kind = 'customers', id = ID) {
  const base = `/api/${kind}`;
  const r = h[kind];
  return {
    list: await r.collection.GET(request(base)),
    read: await r.item.GET(request(`${base}/${id}`), params(id)),
    create: await r.collection.POST(request(base, { name: 'Acme' })),
    update: await r.item.PATCH(request(`${base}/${id}`, { phone: '0500000000', updated_at: '2026-12-01T08:00:01+00:00' }), params(id)),
    reactivate: await r.item.PATCH(request(`${base}/${id}?action=reactivate`, { updated_at: '2026-12-01T08:00:01+00:00' }), params(id)),
    deactivate: await r.item.DELETE(request(`${base}/${id}?updated_at=2026-12-01T08:00:01%2B00:00`), params(id)),
  };
}
const statuses = calls => Object.fromEntries(Object.entries(calls).map(([k, res]) => [k, res.status]));

test('without a session every method answers 401 in JSON and nothing is read or written', async () => {
  const h = harness({});
  for (const kind of ['customers', 'suppliers']) {
    const calls = await everyCall(h, kind);
    assert.deepEqual(statuses(calls), { list: 401, read: 401, create: 401, update: 401, reactivate: 401, deactivate: 401 });
    for (const res of Object.values(calls)) {
      assert.match(res.headers.get('content-type'), /application\/json/);
      assert.deepEqual(await res.json(), { error: 'Not authenticated.' });
    }
  }
  assert.equal(h.db.writes.length, 0);
  assert.deepEqual(h.asked.slice(0, 6), ['view', 'view', 'add', 'edit', 'delete', 'delete']);        // the action each method asks for
});

test('as the route files wire it (the real lib/http.js, no stand-ins): a request without a session cookie is 401 before any database access', async () => {
  for (const kind of ['customer', 'supplier']) {
    const real = createPartyRoutes(kind);                                                             // no injected dependencies
    const base = `/api/${kind}s`;
    for (const res of [
      await real.collection.GET(request(base)),
      await real.collection.POST(request(base, { name: 'Acme' })),
      await real.item.GET(request(`${base}/${ID}`), params(ID)),
      await real.item.PATCH(request(`${base}/${ID}`, { phone: '0500000000', updated_at: '2026-12-01T08:00:01Z' }), params(ID)),
      await real.item.DELETE(request(`${base}/${ID}?updated_at=2026-12-01T08:00:01Z`), params(ID)),
    ]) {
      assert.equal(res.status, 401);
      assert.match(res.headers.get('content-type'), /application\/json/);
      assert.deepEqual(await res.json(), { error: 'Not authenticated.' });
    }
  }
});

test('roles whose default on Customers and Suppliers is View only (readonly, accountant, production, estimator): list and read yes; every write is 403', async () => {
  for (const name of ['readonly', 'accountant', 'production', 'estimator']) {
    const h = harness(role(name));
    for (const kind of ['customers', 'suppliers']) {
      assert.deepEqual(statuses(await everyCall(h, kind)), { list: 200, read: 404, create: 403, update: 403, reactivate: 403, deactivate: 403 }, `${name} on ${kind}`);
    }
    assert.equal(h.db.writes.length, 0, name);
  }
});

test('the sales role manages customers but only views suppliers', async () => {
  const h = harness(role('sales'));
  assert.deepEqual(statuses(await everyCall(h, 'customers')), { list: 200, read: 404, create: 201, update: 404, reactivate: 404, deactivate: 404 });
  assert.deepEqual(statuses(await everyCall(h, 'suppliers')), { list: 200, read: 404, create: 403, update: 403, reactivate: 403, deactivate: 403 });
  assert.deepEqual(h.db.writes.filter(w => w.table !== 'qt_audit_logs').map(w => w.table), ['customers']);
});

test('a per-user View & Edit override on Customers: edit yes; add, deactivate and reactivate no', async () => {
  const h = harness({ session: { sub: USER, role: 'readonly' }, grant: { app_role: 'readonly', module_access: { customers: 'view_edit' } } });
  assert.deepEqual(statuses(await everyCall(h, 'customers')), { list: 200, read: 404, create: 403, update: 404, reactivate: 403, deactivate: 403 });
  assert.deepEqual(statuses(await everyCall(h, 'suppliers')), { list: 200, read: 404, create: 403, update: 403, reactivate: 403, deactivate: 403 });
});

test('a module switched off for the role hides the list as well (403)', async () => {
  const h = harness({ ...role('manager'), saved: { can_view: false, can_add: false, can_edit: false, can_delete: false, miscellaneous: {} } });
  assert.deepEqual(statuses(await everyCall(h, 'suppliers')), { list: 403, read: 403, create: 403, update: 403, reactivate: 403, deactivate: 403 });
});

/* ── The whole path, as an administrator ───────────────────────────────────────────────────────────────────────── */

test('create, find, edit, stale edit, deactivate, reactivate: one customer end to end', async () => {
  const h = harness({ session: admin });
  const { collection, item } = h.customers;

  const created = await collection.POST(request('/api/customers', { name: '  Acme Trading ', vat_number: VAT, email: 'a@acme.test', address: 'King Rd' }));
  assert.equal(created.status, 201);
  const { party } = await created.json();
  assert.deepEqual([party.name, party.vat_number, party.status, party.kind], ['Acme Trading', VAT, 'active', 'customer']);
  assert.equal(h.db.tables.customers[0].created_by, USER);

  const again = await collection.POST(request('/api/customers', { name: 'acme trading' }));
  assert.equal(again.status, 409);
  const duplicate = await again.json();
  assert.deepEqual([duplicate.code, duplicate.existing.id], ['POSSIBLE_DUPLICATE', party.id]);
  assert.equal((await collection.POST(request('/api/customers', { name: 'acme trading', allow_duplicate: true }))).status, 201);

  const found = await (await collection.GET(request('/api/customers?q=' + VAT))).json();
  assert.deepEqual([found.total, found.parties[0].id], [1, party.id]);

  const edited = await item.PATCH(request(`/api/customers/${party.id}`, { phone: '0500000000', updated_at: party.updated_at }), params(party.id));
  assert.equal(edited.status, 200);
  const after = (await edited.json()).party;
  assert.equal(after.phone, '0500000000');

  const stale = await item.PATCH(request(`/api/customers/${party.id}`, { phone: '0511111111', updated_at: party.updated_at }), params(party.id));
  assert.equal(stale.status, 409);
  const staleBody = await stale.json();
  assert.deepEqual([staleBody.code, staleBody.current.phone], ['STALE', '0500000000']);

  const off = await item.DELETE(request(`/api/customers/${party.id}?updated_at=${encodeURIComponent(after.updated_at)}`), params(party.id));
  assert.equal(off.status, 200);
  const inactive = (await off.json()).party;
  assert.deepEqual([inactive.status, h.db.tables.customers.find(r => r.id === party.id).deleted_at], ['inactive', null]);
  assert.equal((await (await collection.GET(request('/api/customers?q=' + VAT))).json()).total, 0);
  assert.equal((await (await collection.GET(request('/api/customers?status=inactive'))).json()).total, 1);

  const on = await item.PATCH(request(`/api/customers/${party.id}?action=reactivate`, { updated_at: inactive.updated_at }), params(party.id));
  assert.deepEqual([on.status, (await on.json()).party.status], [200, 'active']);
  assert.equal((await item.GET(request(`/api/customers/${party.id}`), { params: { id: party.id } })).status, 200);   // plain params object too
});

test('bad input is a 400 with the fields at fault; an unreadable body is treated as empty', async () => {
  const h = harness({ session: admin });
  const res = await h.suppliers.collection.POST(request('/api/suppliers', { name: '<b>x</b>', vat_number: '123', email: 'nope' }));
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.deepEqual([body.code, body.fields], ['VALIDATION', { name: 'NO_HTML', email: 'EMAIL_INVALID', vat_number: 'VAT_INVALID' }]);
  const empty = await h.suppliers.collection.POST(request('/api/suppliers'));
  assert.deepEqual([empty.status, (await empty.json()).fields], [400, { name: 'NAME_REQUIRED' }]);
  const noVersion = await h.suppliers.item.PATCH(request(`/api/suppliers/${ID}`, { phone: '0500000000' }), params(ID));
  assert.deepEqual([noVersion.status, (await noVersion.json()).code], [400, 'VERSION_REQUIRED']);
  assert.equal(h.db.writes.length, 0);
});

test('a database failure, or a missing database configuration, is a 500 in JSON with no database wording', async t => {
  t.mock.method(console, 'error', () => {});
  const h = harness({ session: admin });
  h.db.failNext('qt_suppliers');
  const res = await h.suppliers.collection.GET(request('/api/suppliers'));
  const text = await res.text();
  assert.equal(res.status, 500);
  assert.deepEqual(JSON.parse(text), { error: 'The request could not be completed. Please try again.', code: 'DATABASE' });
  assert.doesNotMatch(text, /column|relation|qt_|secret|schema|supabase/i);

  const noConfig = createPartyRoutes('customer', { json, requireAction: async () => ({ session: admin }), getDb: () => { const e = new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured.'); e.code = 'NO_CONFIG'; throw e; } });
  for (const res2 of [await noConfig.collection.GET(request('/api/customers')), await noConfig.collection.POST(request('/api/customers', { name: 'Acme' })), await noConfig.item.DELETE(request(`/api/customers/${ID}?updated_at=2026-12-01T08:00:01Z`), params(ID))]) {
    const body = await res2.text();
    assert.equal(res2.status, 500);
    assert.deepEqual(JSON.parse(body), { error: 'The request could not be completed. Please try again.', code: 'INTERNAL' });
    assert.doesNotMatch(body, /SUPABASE|SERVICE_ROLE/i);
  }
});
