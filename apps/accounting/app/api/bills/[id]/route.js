'use strict';

const { getDb } = require('@/lib/db');
const { json, requireDelete, requireAction } = require('@/lib/http');
const { saveDraft, issue, cancel, removeDraft, errorResponse } = require('@/lib/nativeDocuments');

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const sb = getDb();
  const { data, error } = await sb.from('acc_bills').select('*').eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load bill.' }, 500);
  if (!data) return json({ error: 'Bill not found.' }, 404);
  const { data: lines } = await sb.from('acc_bill_lines').select('*').eq('bill_id', params.id).order('sort_order');
  return json({ bill: data, lines: lines || [] });
}

/* Body: { action: 'save' | 'issue' | 'cancel', expected_version, ... }.
   Status is never set directly: it follows the document state machine (Draft -> Unpaid -> Cancelled);
   Paid / Partially Paid come from recorded payments, not from a manual edit. */
export async function PATCH(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;

  const body = await req.json().catch(() => ({}));
  const sb = getDb();
  try {
    if (body.action === 'save') {
      const result = await saveDraft(sb, 'bill', body, session.sub, { id: params.id });
      return json({ bill: result.bill, lines: result.lines });
    }
    if (body.action === 'issue') {
      const result = await issue(sb, 'bill', params.id, body.expected_version, session.sub);
      return json({ bill: result.bill, lines: result.lines, replayed: !!result.replayed });
    }
    if (body.action === 'cancel') {
      const result = await cancel(sb, 'bill', params.id, body.reason, body.expected_version, session.sub);
      return json({ bill: result.bill, lines: result.lines, replayed: !!result.replayed });
    }
    return json({ error: "Use action 'save', 'issue' or 'cancel'. Status cannot be set directly." }, 400);
  } catch (error) { return errorResponse(json, error); }
}

/* Only a draft can be deleted; an issued bill is cancelled instead and its number is kept. */
export async function DELETE(req, { params }) {
  const { response, session } = await requireDelete(req);
  if (response) return response;
  try {
    await removeDraft(getDb(), 'bill', params.id, session.sub);
    return json({ ok: true });
  } catch (error) { return errorResponse(json, error); }
}
