'use strict';

/* Download the XML of one submission. Administrators only.
     GET ?kind=signed   the signed document exactly as it is (or will be) sent   (default)
     GET ?kind=cleared  the stamped document ZATCA returned for a standard invoice */
const { requireSession } = require('@/lib/http');
const { store, failResponse } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const kind = new URL(req.url).searchParams.get('kind') === 'cleared' ? 'cleared' : 'signed';
  try {
    const { xml, filename } = await store().xmlOf(params.id, kind);
    return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' } });
  } catch (e) { return failResponse(e, 'xml'); }
}
