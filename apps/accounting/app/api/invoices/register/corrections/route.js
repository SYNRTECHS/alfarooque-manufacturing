'use strict';

/* Local correction of an imported SmartLife document: the party shown, its due date, or a note. Stored beside the
   source record (acc_source_corrections) and never written to it or to SmartLife; amounts, dates and status cannot be
   corrected here, so totals are unaffected. Body: { external_id, field, value (null withdraws), reason }. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { correct } = require('@/lib/sourceDocuments');

export const dynamic = 'force-dynamic';

export async function POST(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  if (!body.external_id) return json({ error: 'external_id is required.' }, 400);
  try {
    return json(await correct(getDb(), { recordType: 'sales_invoice', externalId: body.external_id, field: body.field, value: body.value ?? null, reason: body.reason, userId: session.sub }));
  } catch (error) {
    if (error.status === 400 || error.status === 404) return json({ error: error.message }, error.status);
    console.error('[invoices/corrections] failed:', error && error.message);
    return json({ error: 'Could not save the correction. Please retry.' }, 500);
  }
}
