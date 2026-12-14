'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { TABLE } = require('@/lib/sourceZatcaArtifacts');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* The official electronic document of a historical invoice: the signed XML exactly as SmartLife submitted it to
   ZATCA (migration v24). It is served from the stored copy, byte for byte; nothing is rebuilt, signed or sent. */
export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'export');
  if (response) return response;
  const { data, error } = await getDb().from(TABLE)
    .select('xml_document,xml_file_name,exception')
    .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', 'sales_invoice')
    .eq('external_id', String(params.id)).maybeSingle();
  if (error) return json({ error: 'Could not read the stored electronic invoice.' }, 500);
  if (!data || !data.xml_document) return json({ error: 'No original electronic invoice (XML) is on file for this document.' }, 404);
  if (data.exception) return json({ error: 'The electronic invoice on file for this document did not pass its checks.' }, 409);
  const name = String(data.xml_file_name || `invoice-${params.id}.xml`).replace(/[^A-Za-z0-9._-]/g, '_');
  return new Response(data.xml_document, {
    status: 200,
    headers: { 'content-type': 'application/xml; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'private, no-store' },
  });
}
