'use strict';

/* Unified register: native Alfarooque documents and imported SmartLife history in one server-paginated list.
   Lives under /api/bills so the existing module permission for this document type applies unchanged. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { parseRegisterQuery, listRegister } = require('@/lib/documentRegister');
const { capabilities } = require('@/lib/nativeDocuments');

export const dynamic = 'force-dynamic';

export async function GET(req) {
  /* The list itself needs View; the print/PDF export walk (purpose=export) needs Export. */
  const purpose = new URL(req.url).searchParams.get('purpose');
  const { response } = await requireAction(req, purpose === 'export' ? 'export' : 'view');
  if (response) return response;
  const sb = getDb();
  try {
    const query = parseRegisterQuery(new URL(req.url).searchParams);
    const [result, caps, settings] = await Promise.all([
      listRegister(sb, 'purchase', query),
      capabilities(sb).catch(() => null),
      sb.from('acc_settings').select('cutover_date').order('id', { ascending: true }).limit(1).maybeSingle(),
    ]);
    return json({ ...result, capabilities: caps, cutover_date: settings?.data?.cutover_date || null });
  } catch (error) {
    console.error('[bills/register] list failed:', error && error.message);
    return json({ error: 'Could not load the document register. Please retry.' }, 500);
  }
}
