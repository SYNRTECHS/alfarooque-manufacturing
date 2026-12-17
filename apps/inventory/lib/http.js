'use strict';

function json(data, status) {
  return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
}

/* Sends the { status, body } a lib/ function returned (lib/masterData.js, lib/stockDocuments.js). */
function send(result) {
  return json(result.body, result.status);
}

/* Every mutating API route calls this first. Trusts the JWT's role
   claim (fast, no DB round-trip per request) — logout revokes the DB
   session row for audit/history, but a still-valid JWT keeps working
   until it expires (max 12h), which is an accepted tradeoff for a
   stateless-session design. Viewer role is blocked from every
   write/delete regardless of what the UI shows, so a viewer can never
   mutate data even by calling the API directly. */
const { readSession } = require('./auth');

function requireSession(req, { adminOnly } = {}) {
  const session = readSession(req);
  if (!session) return { response: json({ error: 'Not authenticated.' }, 401) };
  if (adminOnly && session.role !== 'admin') return { response: json({ error: 'Viewers cannot perform this action.' }, 403) };
  return { session };
}

async function requireDelete(req) {
  const session = readSession(req);
  if (!session) return { response: json({ error: 'Not authenticated.' }, 401) };
  const { getDb } = require('./db');
  const { authorizeRequest } = require('../../shared/moduleAuthorization');
  const authorization = await authorizeRequest(getDb(), session, 'inventory', req, 'delete');
  if (!authorization.allowed) return { response: json({ error: 'Delete permission required.' }, 403) };
  return { session, authorization };
}

async function requireAction(req, action) {
  const session = readSession(req);
  if (!session) return { response: json({ error: 'Not authenticated.' }, 401) };
  const { getDb } = require('./db');
  const { authorizeRequest } = require('../../shared/moduleAuthorization');
  const authorization = await authorizeRequest(getDb(), session, 'inventory', req, action);
  if (!authorization.allowed) return { response: json({ error: `Permission required: ${action}.` }, 403) };
  return { session, authorization };
}

/* Whether the signed-in user may also perform `action` on the module of this request, without answering for them.
   An edit (PUT) that sets is_active = false is a deactivation, the same thing DELETE does, so it needs the delete
   permission: the routes ask canDo(req, session, 'delete') before they let an edit deactivate a row. */
async function canDo(req, session, action) {
  if (!session) return false;
  const { getDb } = require('./db');
  const { authorizeRequest } = require('../../shared/moduleAuthorization');
  const authorization = await authorizeRequest(getDb(), session, 'inventory', req, action);
  return !!authorization.allowed;
}

/* For the PUT routes: true only when the body deactivates (is_active === false) and the user has delete permission. */
async function deactivationAllowed(req, session, body) {
  return !!(body && body.is_active === false) && canDo(req, session, 'delete');
}

const DEACTIVATE_NEEDS_DELETE = 'Deactivating needs the delete permission.';

module.exports = { json, send, requireSession, requireAction, requireDelete, canDo, deactivationAllowed, DEACTIVATE_NEEDS_DELETE };
