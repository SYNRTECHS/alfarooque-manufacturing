'use strict';

/* One ZATCA submission. Administrators only.
     POST { action: 'retry' }   send this prepared document now (first send of a queued one, or retry of a failed one).
   The same signed XML, UUID and hash are sent every time. A rejected document is never sent again. */
const { json, requireSession } = require('@/lib/http');
const { store, failResponse, readBody } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function POST(req, { params }) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const body = await readBody(req);
  if (body.action !== 'retry') return json({ error: "Use action 'retry'.", code: 'UNKNOWN_ACTION' }, 400);
  try { return json(await store().submit(params.id, { manual: true })); } catch (e) { return failResponse(e, 'retry'); }
}
