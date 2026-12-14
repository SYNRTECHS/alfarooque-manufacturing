'use strict';

/* Add User (POST of the shared admin-users handlers), against a stand-in database that, like PostgREST, rejects a
   write naming a column app_permissions does not have. That rejection is how "Could not find the 'role' column of
   'app_permissions' in the schema cache" reached the Users page on 2026-12-14: the grant was written with a key
   named `role`; the column is `app_role`. The user row had already been inserted, so the person existed without
   access to any application. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminUsersHandlers } = require('./userAdminHandlers');

const GRANT_COLUMNS = ['user_id', 'app_id', 'app_role', 'module_access', 'can_delete', 'granted_by'];

function strictDb(users, grants) {
  const tables = { platform_users: [...users], app_permissions: [...grants] };
  const from = table => {
    const state = { filters: [], op: 'select', payload: null };
    const rows = () => tables[table].filter(r => state.filters.every(([k, v]) => String(r[k]) === String(v)));
    const run = () => {
      if (state.op === 'select') return { data: rows(), error: null };
      if (state.op === 'insert') { const row = { id: 'n' + (tables[table].length + 1), ...state.payload }; tables[table].push(row); return { data: [row], error: null }; }
      if (state.op === 'update') { for (const r of rows()) Object.assign(r, state.payload); return { data: rows(), error: null }; }
      if (state.op === 'upsert') {
        const unknown = table === 'app_permissions' ? Object.keys(state.payload).filter(k => !GRANT_COLUMNS.includes(k)) : [];
        if (unknown.length) return { data: null, error: { message: `Could not find the '${unknown[0]}' column of 'app_permissions' in the schema cache` } };
        const old = tables[table].find(r => r.user_id === state.payload.user_id && r.app_id === state.payload.app_id);
        if (old) Object.assign(old, state.payload); else tables[table].push({ ...state.payload });
        return { data: null, error: null };
      }
      return { data: null, error: null };
    };
    const b = {
      select() { return b; }, order() { return b; },
      eq(k, v) { state.filters.push([k, v]); return b; },
      insert(p) { state.op = 'insert'; state.payload = p; return b; },
      update(p) { state.op = 'update'; state.payload = p; return b; },
      upsert(p) { state.op = 'upsert'; state.payload = p; return b; },
      single() { const r = run(); return Promise.resolve({ data: r.data ? r.data[0] || null : null, error: r.error }); },
      maybeSingle() { const r = run(); return Promise.resolve({ data: r.data ? r.data[0] || null : null, error: r.error }); },
      then(res, rej) { return Promise.resolve(run()).then(res, rej); },
    };
    return b;
  };
  return { from, tables };
}

const sessions = { admin: { sub: 'a1', role: 'admin' }, manager: { sub: 'm1', role: 'manager' }, viewer: { sub: 'v1', role: 'viewer' }, '': null };
const req = (body, who = 'admin') => ({ json: async () => body, headers: { get: () => who }, url: 'http://localhost/api/admin/users' });
const ADMIN = { id: 'a1', email: 'admin@x.test', full_name: 'Admin', role: 'admin', is_active: true, is_approved: true };

function setup(appId, extraUsers = [], grants = []) {
  const db = strictDb([ADMIN, ...extraUsers], grants);
  return { db, h: createAdminUsersHandlers({ getDb: () => db, readSession: r => sessions[r.headers.get()] ?? null, appId }) };
}

for (const appId of ['accounting', 'crm', 'inventory', 'projects', 'quotation', 'cars']) {
  test(`Add User in ${appId}: one user, one grant written to app_role, no column named role`, async () => {
    const { db, h } = setup(appId);
    const res = await h.POST(req({ full_name: 'New Person', email: 'New.Person@X.test', role: 'manager', is_approved: true }));
    const body = await res.json();
    assert.equal(res.status, 201, body.error);
    assert.equal(typeof body.temp_password, 'string');
    assert.equal(db.tables.platform_users.filter(u => u.email === 'new.person@x.test').length, 1);
    assert.equal(body.user.role, 'viewer');                       // the platform role is never raised by a grant
    const grants = db.tables.app_permissions.filter(g => g.user_id === body.user.id);
    assert.equal(grants.length, 1);
    assert.deepEqual([grants[0].app_id, grants[0].app_role, grants[0].can_delete, grants[0].granted_by], [appId, 'manager', false, 'a1']);
    assert.equal('role' in grants[0], false);
  });
}

test('retry for a person left without access by the failed attempt: the grant is added, no second user, no new password', async () => {
  const half = { id: 'h1', email: 'half@x.test', full_name: 'Half Made', role: 'viewer', is_active: true, is_approved: true };
  const { db, h } = setup('accounting', [half]);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await h.POST(req({ full_name: 'Half Made', email: ' HALF@x.test ', role: 'accountant' }));
    const body = await res.json();
    assert.equal(res.status, 200, body.error);
    assert.deepEqual([body.reused_identity, body.temp_password, body.user.id], [true, null, 'h1']);
  }
  assert.equal(db.tables.platform_users.length, 2);
  assert.deepEqual(db.tables.app_permissions.filter(g => g.user_id === 'h1').map(g => [g.app_id, g.app_role]), [['accounting', 'accountant']]);
});

test('an existing grant in another application is left as it is', async () => {
  const person = { id: 'p1', email: 'p@x.test', full_name: 'Person', role: 'viewer', is_active: true, is_approved: true };
  const { db, h } = setup('accounting', [person], [{ user_id: 'p1', app_id: 'crm', app_role: 'sales', module_access: { leads: 'view_edit' }, can_delete: false }]);
  assert.equal((await h.POST(req({ full_name: 'Person', email: 'p@x.test', role: 'readonly' }))).status, 200);
  const crm = db.tables.app_permissions.find(g => g.user_id === 'p1' && g.app_id === 'crm');
  assert.deepEqual([crm.app_role, crm.module_access], ['sales', { leads: 'view_edit' }]);
  assert.equal(db.tables.app_permissions.filter(g => g.user_id === 'p1').length, 2);
});

test('an unknown role becomes readonly; an unknown application is not granted', async () => {
  const { db, h } = setup('accounting');
  const a = await (await h.POST(req({ full_name: 'Odd Role', email: 'odd@x.test', role: 'superuser' }))).json();
  assert.equal(db.tables.app_permissions.find(g => g.user_id === a.user.id).app_role, 'readonly');
  const b = await (await h.POST(req({ full_name: 'Odd App', email: 'oddapp@x.test', app_access: [{ app_id: 'website', role: 'admin' }, { app_id: 'crm', role: 'admin' }] }))).json();
  assert.deepEqual(db.tables.app_permissions.filter(g => g.user_id === b.user.id).map(g => [g.app_id, g.app_role]), [['crm', 'admin']]);
});

test('only a platform administrator may add users: manager and ordinary user 403, anonymous 401, nothing written', async () => {
  const { db, h } = setup('accounting');
  assert.equal((await h.POST(req({ full_name: 'X', email: 'x@x.test', role: 'admin' }, 'manager'))).status, 403);
  assert.equal((await h.POST(req({ full_name: 'X', email: 'x@x.test', role: 'admin' }, 'viewer'))).status, 403);
  assert.equal((await h.POST(req({ full_name: 'X', email: 'x@x.test', role: 'admin' }, ''))).status, 401);
  assert.equal(db.tables.platform_users.length, 1);
  assert.equal(db.tables.app_permissions.length, 0);
});

test('a name or a valid email is required before anything is written', async () => {
  const { db, h } = setup('accounting');
  assert.equal((await h.POST(req({ full_name: '', email: 'n@x.test' }))).status, 400);
  assert.equal((await h.POST(req({ full_name: 'No Mail', email: 'not-an-email' }))).status, 400);
  assert.equal(db.tables.platform_users.length, 1);
});

test('an access list with an empty entry does not crash Add User: the valid entries are granted', async () => {
  const { db, h } = setup('accounting');
  const res = await h.POST(req({ full_name: 'Null Entry', email: 'nullentry@x.test', app_access: [null, 'crm', { app_id: 'crm', role: 'sales' }] }));
  const body = await res.json();
  assert.equal(res.status, 201, body.error);
  assert.deepEqual(db.tables.app_permissions.filter(g => g.user_id === body.user.id).map(g => [g.app_id, g.app_role]), [['crm', 'sales']]);
});
