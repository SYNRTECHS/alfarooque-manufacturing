'use strict';

/* Stored SmartLife line items (lib/sourceDocuments.js).
   GET  -> per type: documents, documents with stored lines, missing, changed since stored.
   POST {record_type, limit<=50} -> one bounded, resumable backfill step: read-only SmartLife detail reads for the next
        documents without current lines. Safe to repeat or interrupt; the backlog is recomputed from the stored state. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { readSmartLife } = require('@/lib/smartlife');
const { credentialsFrom } = require('@/lib/smartlifeDocument');
const { RESOURCES, coverage, backfillDetails } = require('@/lib/sourceDocuments');

export const dynamic = 'force-dynamic';

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  try { return json({ coverage: await coverage(getDb()) }); }
  catch (error) { console.error('[sync/lines] coverage failed:', error && error.message); return json({ error: 'Could not read line-item coverage.' }, 500); }
}

export async function POST(req) {
  const { response } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  const resource = RESOURCES[body.record_type];
  if (!resource) return json({ error: "record_type must be 'sales_invoice' or 'purchase_invoice'." }, 400);
  const limit = Math.min(50, Math.max(1, parseInt(body.limit, 10) || 25));
  const credentials = credentialsFrom(req);
  const readOne = async id => {
    if (!/^\d+$/.test(String(id))) return { record: null, failed: false };
    try {
      const result = await readSmartLife(resource, credentials, { detail_id: String(id) });
      const record = result?.providerPayload?.record;
      return { record: record && typeof record === 'object' ? record : null, failed: false };
    } catch (_) { return { record: null, failed: true }; }
  };
  try {
    const sb = getDb();
    const step = await backfillDetails(sb, body.record_type, readOne, limit);
    return json({ ...step, coverage: (await coverage(sb))[body.record_type] });
  } catch (error) {
    console.error('[sync/lines] backfill failed:', error && error.message);
    return json({ error: 'The line-item import step failed. Nothing was removed; run it again.' }, 500);
  }
}
