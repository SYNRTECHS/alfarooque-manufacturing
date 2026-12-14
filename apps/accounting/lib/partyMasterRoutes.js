'use strict';

/* Request handlers for the editable customer and supplier master, shared by four route files:

     GET    /api/customers?q=&page=&pageSize=&status=active|inactive|all   list and search   View   on Customers
     POST   /api/customers                                                 create            Add    on Customers
     GET    /api/customers/[id]                                            read one          View   on Customers
     PATCH  /api/customers/[id]                 { ...fields, updated_at }  update            Edit   on Customers
     PATCH  /api/customers/[id]?action=reactivate           { updated_at } reactivate        Delete on Customers
     DELETE /api/customers/[id]?updated_at=                                deactivate        Delete on Customers

   and the same under /api/suppliers with the Suppliers module. The URL decides the permission module
   (apps/shared/permissionRegistry.js moduleFromPath: /api/customers -> customers, /api/suppliers -> suppliers), so each
   route file only names its kind. The paths are not among the retired /api prefixes in middleware.js.

   Deactivating and reactivating both need Delete: whoever may not deactivate a party may not undo a deactivation.
   Every answer is JSON, also on failure. Rules and storage: lib/partyMaster.js. */

const store = require('./partyMaster');

function dependencies(deps) {
  const http = deps.json && deps.requireAction ? null : require('./http');
  return {
    json: deps.json || http.json,
    requireAction: deps.requireAction || http.requireAction,
    getDb: deps.getDb || (() => require('./db').getDb()),
  };
}

function failure(json, error) {
  if (error instanceof store.PartyError) {
    const body = { error: error.message, code: error.code };
    for (const key of ['fields', 'existing', 'match', 'current']) if (error[key] !== undefined) body[key] = error[key];
    return json(body, error.status);
  }
  console.error('[accounting/parties] unexpected:', error && error.message);
  return json({ error: 'The request could not be completed. Please try again.', code: 'INTERNAL' }, 500);
}

async function readBody(req) {
  try {
    const body = await req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch (_) { return {}; }
}
function clientIp(req) {
  const forwarded = req.headers && typeof req.headers.get === 'function' ? req.headers.get('x-forwarded-for') : '';
  return String(forwarded || '').split(',')[0].trim() || null;
}
const idOf = async context => ((await (context && context.params)) || {}).id;

function createPartyRoutes(kind, deps = {}) {
  store.columnsOf(kind); // an unknown kind fails when the route file loads, not on the first request

  async function list(req) {
    const { json, requireAction, getDb } = dependencies(deps);
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    try { return json(await store.listParties(getDb(), kind, new URL(req.url).searchParams)); }
    catch (error) { return failure(json, error); }
  }

  async function create(req) {
    const { json, requireAction, getDb } = dependencies(deps);
    const { response, session } = await requireAction(req, 'add');
    if (response) return response;
    const body = await readBody(req);
    try {
      const party = await store.createParty(getDb(), kind, body, { actorId: session && session.sub, allowDuplicate: body.allow_duplicate === true, ip: clientIp(req) });
      return json({ party }, 201);
    } catch (error) { return failure(json, error); }
  }

  async function read(req, context) {
    const { json, requireAction, getDb } = dependencies(deps);
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    try { return json({ party: await store.getParty(getDb(), kind, await idOf(context)) }); }
    catch (error) { return failure(json, error); }
  }

  async function update(req, context) {
    const { json, requireAction, getDb } = dependencies(deps);
    const reactivate = new URL(req.url).searchParams.get('action') === 'reactivate';
    const { response, session } = await requireAction(req, reactivate ? 'delete' : 'edit');
    if (response) return response;
    const body = await readBody(req);
    const options = { expectedUpdatedAt: body.updated_at, actorId: session && session.sub, ip: clientIp(req) };
    try {
      const id = await idOf(context);
      const result = reactivate
        ? await store.setPartyStatus(getDb(), kind, id, 'active', options)
        : await store.updateParty(getDb(), kind, id, body, options);
      return json(result);
    } catch (error) { return failure(json, error); }
  }

  async function deactivate(req, context) {
    const { json, requireAction, getDb } = dependencies(deps);
    const { response, session } = await requireAction(req, 'delete');
    if (response) return response;
    const body = await readBody(req);
    const expectedUpdatedAt = body.updated_at || new URL(req.url).searchParams.get('updated_at');
    try {
      return json(await store.setPartyStatus(getDb(), kind, await idOf(context), 'inactive', { expectedUpdatedAt, actorId: session && session.sub, ip: clientIp(req) }));
    } catch (error) { return failure(json, error); }
  }

  return { collection: { GET: list, POST: create }, item: { GET: read, PATCH: update, DELETE: deactivate } };
}

module.exports = { createPartyRoutes };
