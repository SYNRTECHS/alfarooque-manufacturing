'use strict';

/* One ZATCA submission. Administrators only.
     GET                          the submission with ZATCA's messages per attempt, its revisions, its place on the
                                  hash chain and the next step. Never the XML.
     POST { action: 'retry' }     send this prepared document now (first send of a queued one, or retry of a failed
                                  one). The same signed XML, UUID and hash are sent every time. A rejected document
                                  is never sent again.
     POST { action: 'reissue', confirm? }
                                  after a rejection: build and sign the same document again on the current chain head
                                  (new counter, the rejected one keeps its own). Sends nothing. `confirm: true` is
                                  required when ZATCA's findings point at the document's own content. */
const { json, requireSession } = require('@/lib/http');
const { store, failResponse, actorOf, readBody } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  try { return json(await store().submissionDetail(params.id)); } catch (e) { return failResponse(e, 'submission detail'); }
}

export async function POST(req, props) {
  const params = await props.params;
  const { response, session } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const body = await readBody(req);
  try {
    if (body.action === 'retry') return json(await store().submit(params.id, { manual: true }));
    if (body.action === 'reissue') {
      const result = await store().reissue(params.id, { confirm: body.confirm === true }, actorOf(session));
      return json(result, result.created ? 201 : 200);
    }
    return json({ error: "Use action 'retry' or 'reissue'.", code: 'UNKNOWN_ACTION' }, 400);
  } catch (e) { return failResponse(e, String(body.action || 'action').slice(0, 40)); }
}
