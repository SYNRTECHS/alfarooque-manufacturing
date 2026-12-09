'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { recheckSession } = require('./http');

const token = { sub: 'u1', email: 'staff@example.test', role: 'admin' }; // what the JWT said at sign-in

test('a demoted administrator loses admin on the next request', () => {
  const r = recheckSession(token, { role: 'user', is_active: true }, { app_role: 'accountant' });
  assert.equal(r.session.role, 'accountant');
});

test('an administrator still listed as admin keeps admin', () => {
  assert.equal(recheckSession(token, { role: 'admin', is_active: true }, null).session.role, 'admin');
});

test('a deactivated account is signed out (401)', () => {
  const r = recheckSession({ ...token, role: 'accountant' }, { role: 'user', is_active: false }, { app_role: 'accountant' });
  assert.equal(r.status, 401);
  assert.equal(r.code, 'SESSION_REVOKED');
});

test('a deleted account is signed out (401)', () => {
  assert.equal(recheckSession(token, null, null).status, 401);
});

test('removing the Accounting grant blocks the session (403)', () => {
  const r = recheckSession({ ...token, role: 'accountant' }, { role: 'user', is_active: true }, null);
  assert.equal(r.status, 403);
  assert.equal(r.code, 'APP_NOT_GRANTED');
});
