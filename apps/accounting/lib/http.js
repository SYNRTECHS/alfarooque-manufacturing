'use strict';

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}

/* Every API route authenticates through currentSession(). The JWT proves who the caller is; what they may do is
   re-read from the database on every request, so deactivating an account, removing its Accounting grant or demoting
   an admin takes effect on the next request instead of when the 12-hour token expires. (The shared module check
   trusts an 'admin' role claim without a database read, which is why the role is corrected here first.) The
   super-admin account is fixed in code and keeps its override. */
const { readSession } = require('./auth');
const { isSuperAdminEmail } = require('./superAdmin');
const { sessionRoleFor } = require('../../shared/appAccess');

const APP_ID = 'accounting';

async function currentSession(req) {
  const session = readSession(req);
  if (!session) return { response: json({ error: 'Not authenticated.' }, 401) };
  if (isSuperAdminEmail(session.email)) return { session };
  const userId = session.sub || session.id;
  if (!userId) return { response: json({ error: 'Not authenticated.' }, 401) };
  const { getDb } = require('./db');
  const sb = getDb();
  const [{ data: user, error: userError }, { data: grant, error: grantError }] = await Promise.all([
    sb.from('platform_users').select('id,role,is_active').eq('id', userId).maybeSingle(),
    sb.from('app_permissions').select('app_role').eq('user_id', userId).eq('app_id', APP_ID).maybeSingle(),
  ]);
  if (userError || grantError) {
    console.error('[accounting/session] revalidation failed:', (userError || grantError).message);
    return { response: json({ error: 'Could not verify your session. Please try again.' }, 503) };
  }
  const decision = recheckSession(session, user, grant);
  if (decision.status) return { response: json({ error: decision.error, code: decision.code }, decision.status) };
  return decision;
}

/* Pure: the session as the database says it should be now. */
function recheckSession(session, user, grant) {
  if (!user || !user.is_active) return { status: 401, code: 'SESSION_REVOKED', error: 'Your session is no longer valid. Please sign in again.' };
  if (user.role !== 'admin' && !grant) return { status: 403, code: 'APP_NOT_GRANTED', error: 'Your account no longer has access to Accounting.' };
  return { session: { ...session, role: sessionRoleFor({ user, grant, isSuperAdmin: false }) } };
}

async function requireSession(req, { adminOnly } = {}) {
  const current = await currentSession(req);
  if (current.response) return current;
  if (adminOnly && current.session.role !== 'admin') return { response: json({ error: 'Viewers cannot perform this action.' }, 403) };
  return current;
}

async function authorize(req, action, deniedMessage) {
  const current = await currentSession(req);
  if (current.response) return current;
  const { getDb } = require('./db');
  const { authorizeRequest } = require('../../shared/moduleAuthorization');
  const authorization = await authorizeRequest(getDb(), current.session, APP_ID, req, action);
  if (!authorization.allowed) return { response: json({ error: deniedMessage }, 403) };
  return { session: current.session, authorization };
}

const requireDelete = req => authorize(req, 'delete', 'Delete permission required.');
const requireAction = (req, action) => authorize(req, action, `Permission required: ${action}.`);

module.exports = { json, currentSession, recheckSession, requireSession, requireAction, requireDelete };
