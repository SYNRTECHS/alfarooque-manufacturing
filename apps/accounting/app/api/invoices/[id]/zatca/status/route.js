'use strict';

/* ZATCA status of one document of a sales invoice, for the invoice screen (components/ZatcaDocumentStatus.js).
     GET ?doc=credit_note     the invoice's full credit note instead of the invoice
     GET ?note=<note id>      one of its credit / debit notes
   Read-only, for anyone who may view the invoice. It answers for the ACTIVE environment: whether the document is
   eligible, whether it is prepared, its status, counter and place on the hash chain, ZATCA's last answer with its
   messages, the 24-hour limit, and the next step. Never the XML, a key or a secret. */
const { json, requireAction } = require('@/lib/http');
const { store, failResponse } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const q = new URL(req.url).searchParams;
  const note = q.get('note');
  if (note && !/^[0-9a-f-]{36}$/i.test(note)) return json({ error: 'Unknown note.', code: 'NOT_FOUND' }, 404);
  try {
    return json({ zatca: await store().documentStatus({ invoiceId: params.id, doc: q.get('doc') === 'credit_note' ? 'credit_note' : 'invoice', noteId: note || null }) });
  } catch (e) { return failResponse(e, 'document status'); }
}
