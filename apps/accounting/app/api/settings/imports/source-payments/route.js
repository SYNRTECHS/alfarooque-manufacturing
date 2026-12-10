'use strict';

/* Settings → Data import → SmartLife payment history. Administrators only.
   GET   past imports and the current reconciliation.
   POST  { action: 'preview', file_name, content, voucher_kind? }  validate; nothing stored
         { action: 'start',   file_name, content, voucher_kind? }  open or resume the import and stage its rows
         { action: 'step',    batch_id }                            apply the next rows
         { action: 'finish',  batch_id }                            close, re-link and reconcile
         { action: 'relink' }                                       re-derive links (after a SmartLife sync)
   The imported rows are history only: no journal entry is created and no document total changes. */

const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');
const store = require('@/lib/sourcePaymentStore');

const MAX_CONTENT = 4 * 1024 * 1024;

function failure(error) {
  if (error instanceof store.ImportError) return json({ error: error.message, code: error.code, ...error.extra }, error.status);
  console.error('[accounting/source-payments] unexpected:', error && error.message);
  return json({ error: 'The request could not be completed.' }, 500);
}

export async function GET(req) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  try { return json(await store.overview(getDb())); } catch (error) { return failure(error); }
}

export async function POST(req) {
  const { session, response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  let body;
  try { body = await req.json(); } catch (_) { return json({ error: 'Invalid request body.' }, 400); }
  if (!body || typeof body !== 'object') return json({ error: 'Invalid request body.' }, 400);
  const actor = session.sub || session.id || null;
  const sb = getDb();
  try {
    if (body.action === 'preview' || body.action === 'start') {
      if (typeof body.content !== 'string' || !body.content) return json({ error: 'Choose a file to import.' }, 400);
      if (body.content.length > MAX_CONTENT) return json({ error: 'The file is larger than 4 MB. Split the export by date range and import each part.', code: 'FILE_TOO_LARGE' }, 413);
      const input = { content: body.content, file_name: String(body.file_name || ''), voucher_kind: body.voucher_kind };
      return json(body.action === 'preview' ? await store.preview(sb, input) : await store.start(sb, input, actor));
    }
    if (body.action === 'step' || body.action === 'finish') {
      const batchId = Number(body.batch_id);
      if (!Number.isInteger(batchId) || batchId <= 0) return json({ error: 'Unknown import.' }, 400);
      return json(body.action === 'step' ? await store.step(sb, batchId, actor, 200) : await store.finish(sb, batchId, actor));
    }
    if (body.action === 'relink') {
      const linked = await store.relink(sb, actor);
      return json({ linked, reconciliation: await store.reconciliation(sb) });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (error) { return failure(error); }
}
