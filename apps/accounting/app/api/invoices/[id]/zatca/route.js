'use strict';

/* ZATCA preparation for one posted sales invoice or one of its notes. Same permission as the simulation route.
     GET    the submission history of this invoice and its notes (never the XML itself)
     POST   { doc?: 'credit_note', note?: '<note id>' }   build, chain and sign the document for the active
            environment. Idempotent: a document already prepared is returned as it is (200); a new one is 201.
   Preparing stores a signed document; it sends nothing. Sending is an administrator action under
   Settings → Integrations → ZATCA. Posting an invoice does not call this. */
const { json, requireAction } = require('@/lib/http');
const { store, failResponse, actorOf, readBody } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'export');
  if (response) return response;
  try { return json({ submissions: await store().historyForInvoice(params.id) }); } catch (e) { return failResponse(e, 'history'); }
}

export async function POST(req, props) {
  const params = await props.params;
  const { response, session } = await requireAction(req, 'export');
  if (response) return response;
  const body = await readBody(req);
  try {
    const result = await store().prepareSubmission({ invoiceId: params.id, doc: body.doc === 'credit_note' ? 'credit_note' : 'invoice', noteId: body.note || null }, actorOf(session));
    return json(result, result.created ? 201 : 200);
  } catch (e) { return failResponse(e, 'prepare'); }
}
