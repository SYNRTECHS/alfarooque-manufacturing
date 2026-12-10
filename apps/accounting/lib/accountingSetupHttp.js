'use strict';

/* Shared wrapper for the routes under app/api/settings/accounting: administrators only, a JSON body where one is
   expected, and a JSON answer whatever happens (never an HTML error page, never a database message). */

const { getDb } = require('./db');
const { json, requireSession } = require('./http');
const store = require('./accountingSetupStore');

function failure(error) {
  if (error instanceof store.SetupError) return json({ error: error.message, code: error.code, ...error.extra }, error.status);
  if (error && error.code === 'NO_CONFIG') {
    console.error('[accounting/setup] database is not configured');
    return json({ error: 'The database connection is not configured.', code: 'NO_CONFIG' }, 503);
  }
  console.error('[accounting/setup] unexpected:', error && error.message);
  return json({ error: 'The request could not be completed.' }, 500);
}

/* handler({ req, sb, actor, body, params }) → plain object (sent as JSON) or a Response. */
function adminRoute(handler, { withBody } = {}) {
  return async function route(req, context) {
    try {
      const { session, response } = await requireSession(req, { adminOnly: true });
      if (response) return response;
      let body;
      if (withBody) {
        try { body = await req.json(); } catch (_) { return json({ error: 'Invalid request body.' }, 400); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'Invalid request body.' }, 400);
      }
      const result = await handler({ req, sb: getDb(), actor: session.sub || session.id || null, body, params: (context && context.params) || {} });
      return result instanceof Response ? result : json(result);
    } catch (error) { return failure(error); }
  };
}

module.exports = { adminRoute, failure };
