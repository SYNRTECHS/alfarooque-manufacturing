'use strict';

/* Settings -> Payment methods. Permission: the Settings module (View to read, Add to create, Manage to change).
   GET                                   the methods, the cash / bank accounts they can be linked to, and how many have none
   POST  {name, method_type, ...}        add a method
   PATCH {id, ...fields}                 change a method (make it inactive instead of deleting; one default at most)
   A method is never deleted. Every answer is JSON; a refusal carries a code and a fixed text. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/paymentMethodsStore');
const { MethodError, UUID } = require('@/lib/paymentMethods');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const actorOf = session => (session && (session.sub || session.id)) || null;
function fail(error) {
  if (error instanceof MethodError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/payment-methods] failed:', error && error.message);
  return json({ error: 'The payment method request failed.', code: 'METHOD_FAILED' }, 500);
}
async function body(req) {
  try { return await req.json(); } catch (_) { throw new MethodError(400, 'INVALID_JSON', 'The request body is not valid JSON.'); }
}

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  try { return json(await store.list(getDb())); } catch (error) { return fail(error); }
}

export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  try { return json({ method: await store.create(getDb(), await body(req), actorOf(session)) }, 201); } catch (error) { return fail(error); }
}

export async function PATCH(req) {
  const { response, session } = await requireAction(req, 'manage');
  if (response) return response;
  try {
    const b = await body(req);
    if (!UUID.test(String(b.id || ''))) return json({ error: 'Not a valid payment method id.', code: 'INVALID_ID' }, 400);
    const { id, ...fields } = b;
    return json({ method: await store.update(getDb(), id, fields, actorOf(session)) });
  } catch (error) { return fail(error); }
}
