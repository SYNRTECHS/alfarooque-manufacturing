'use strict';

/* ZATCA submissions. Administrators only.
     GET   ?environment=&status=&mode=&document_type=&failure_kind=&from=&to=&q=&limit=&offset=
           list (never the XML itself) with ZATCA's findings, what replaced a rejected document and the next step
           of each, + deadlines. failure_kind: transport | held. from / to: YYYY-MM-DD, the day it was prepared.
     POST  { action: 'process_due' }   send queued documents and failed ones whose wait is over */
const { json, requireSession } = require('@/lib/http');
const { store, failResponse, readBody } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function GET(req) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const q = new URL(req.url).searchParams;
  const filters = Object.fromEntries(['environment', 'status', 'mode', 'document_type', 'failure_kind', 'from', 'to', 'q', 'limit', 'offset'].map(k => [k, q.get(k) || undefined]));
  try {
    const s = store();
    const [list, deadlines] = await Promise.all([s.listSubmissions(filters), s.deadlines()]);
    return json({ ...list, deadlines });
  } catch (e) { return failResponse(e, 'submissions'); }
}

export async function POST(req) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const body = await readBody(req);
  if (body.action !== 'process_due') return json({ error: "Use action 'process_due'.", code: 'UNKNOWN_ACTION' }, 400);
  try { return json(await store().processDue({ limit: body.limit })); } catch (e) { return failResponse(e, 'process due'); }
}
