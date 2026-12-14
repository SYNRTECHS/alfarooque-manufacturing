'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getDeleteAuthorization } = require('./authorization');

function db({ user, grant, userError = null, grantError = null }) {
  return { from(table) {
    const result = table === 'platform_users' ? { data: user, error: userError } : { data: grant, error: grantError };
    const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => result };
    return chain;
  } };
}

test('an active, approved admin has delete authorization; a deactivated or unapproved admin does not', async () => {
  const session = { sub: 'a', role: 'admin' };
  assert.equal((await getDeleteAuthorization(db({ user: { id: 'a', is_active: true, is_approved: true } }), session, 'crm')).allowed, true);
  for (const user of [{ id: 'a', is_active: false, is_approved: true }, { id: 'a', is_active: true, is_approved: false }]) {
    assert.deepEqual(await getDeleteAuthorization(db({ user }), session, 'crm'), { allowed: false, reason: 'not_approved' });
  }
  /* No row, or a failed read, is not evidence of deactivation: the master account must not be locked out by it. */
  assert.equal((await getDeleteAuthorization(db({ user: null }), session, 'crm')).allowed, true);
  assert.equal((await getDeleteAuthorization(db({ user: null, userError: { message: 'down' } }), session, 'crm')).allowed, true);
});

test('approved active non-admin requires the explicit app delete grant', async () => {
  const session = { sub: 'u', role: 'viewer' };
  assert.equal((await getDeleteAuthorization(db({ user: { is_active: true, is_approved: true, role: 'viewer' }, grant: { can_delete: true } }), session, 'projects')).allowed, true);
  assert.equal((await getDeleteAuthorization(db({ user: { is_active: true, is_approved: true, role: 'viewer' }, grant: { can_delete: false } }), session, 'projects')).allowed, false);
});

test('unapproved, inactive, and read-only users without a grant are denied', async () => {
  const session = { sub: 'u', role: 'viewer' };
  assert.equal((await getDeleteAuthorization(db({ user: { is_active: true, is_approved: false, role: 'viewer' }, grant: { can_delete: true } }), session, 'cars')).allowed, false);
  assert.equal((await getDeleteAuthorization(db({ user: { is_active: false, is_approved: true, role: 'viewer' }, grant: { can_delete: true } }), session, 'cars')).allowed, false);
  assert.equal((await getDeleteAuthorization(db({ user: { is_active: true, is_approved: true, role: 'viewer' }, grant: null }), session, 'cars')).allowed, false);
});
