'use strict';

/* Imports SmartLife documents from an official export file or from records read through the authorized SmartLife MCP.
   Body: { record_type: 'sales_invoice'|'purchase_invoice', via: 'official_export'|'mcp_read', records: [...] }.
   Same external-id rule as the central sync, so re-importing a file or a record the sync already has adds nothing. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { importRecords } = require('@/lib/sourceDocuments');

export const dynamic = 'force-dynamic';

export async function POST(req) {
  const { response } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => null);
  if (!body) return json({ error: 'Send JSON.' }, 400);
  const via = body.via === 'mcp_read' ? 'mcp_read' : 'official_export';
  try { return json(await importRecords(getDb(), body.record_type, body.records, via)); }
  catch (error) {
    if (error.status === 400) return json({ error: error.message }, 400);
    console.error('[sync/import] failed:', error && error.message);
    return json({ error: 'Import failed. Records already stored are unchanged; you can run it again.' }, 500);
  }
}
