'use strict';

/* Bank reconciliation. Permission: the Account Balances module (the Banking pages): View to read, Add to start one,
   Edit to tick lines and complete, Delete to remove an open one. Reopening a completed reconciliation is for
   administrators only.

   GET [?account=<code>]        the reconciliations (newest statement first)
   GET ?id=<uuid>               one reconciliation: the ledger lines it may tick, which are ticked, and its figures
   POST   {account_code, statement_date, statement_balance, opening_balance?, notes?}   start one
   PUT    {id, statement_date?, statement_balance?, opening_balance?, notes?, add?: [ticks], remove?: [ticks]}
   PATCH  {id, action: 'complete' | 'reopen', reason?}
   DELETE ?id=<uuid>            delete an open one
   Every answer is JSON; a refusal carries a code and a fixed text, never a database message. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/bankReconStore');
const { ReconError } = require('@/lib/bankRecon');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actorOf = session => (session && (session.sub || session.id)) || null;

function fail(error) {
  if (error instanceof ReconError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/bank-reconciliation] failed:', error && error.message);
  return json({ error: 'The reconciliation request failed.', code: 'RECON_FAILED' }, 500);
}
async function body(req) {
  try { return await req.json(); } catch (_) { throw new ReconError(400, 'INVALID_JSON', 'The request body is not valid JSON.'); }
}
const badId = () => json({ error: 'Not a valid reconciliation id.', code: 'INVALID_ID' }, 400);

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const q = new URL(req.url).searchParams;
  const id = (q.get('id') || '').trim();
  try {
    const sb = getDb();
    if (!id) return json(await store.list(sb, { account: (q.get('account') || '').trim() || undefined }));
    if (!UUID.test(id)) return badId();
    return json(await store.get(sb, id));
  } catch (error) { return fail(error); }
}

export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  try { return json({ reconciliation: await store.create(getDb(), await body(req), actorOf(session)) }, 201); } catch (error) { return fail(error); }
}

export async function PUT(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  try {
    const b = await body(req);
    if (!UUID.test(String(b.id || ''))) return badId();
    const sb = getDb(), actor = actorOf(session);
    const touched = ['statement_date', 'statement_balance', 'opening_balance', 'notes'].some(k => b[k] !== undefined);
    const reconciliation = touched ? await store.update(sb, b.id, b, actor) : null;
    const ticks = b.add !== undefined || b.remove !== undefined ? await store.setTicks(sb, b.id, b, actor) : null;
    return json({ reconciliation, ticks });
  } catch (error) { return fail(error); }
}

export async function PATCH(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  try {
    const b = await body(req);
    if (!UUID.test(String(b.id || ''))) return badId();
    const sb = getDb(), actor = actorOf(session);
    if (b.action === 'complete') return json({ reconciliation: await store.complete(sb, b.id, actor) });
    if (b.action === 'reopen') {
      if (session.role !== 'admin') return json({ error: 'Only an administrator can reopen a completed reconciliation.', code: 'ADMIN_ONLY' }, 403);
      return json({ reconciliation: await store.reopen(sb, b.id, actor, b.reason) });
    }
    return json({ error: 'Unknown action.', code: 'UNKNOWN_ACTION' }, 400);
  } catch (error) { return fail(error); }
}

export async function DELETE(req) {
  const { response, session } = await requireAction(req, 'delete');
  if (response) return response;
  try {
    const id = (new URL(req.url).searchParams.get('id') || '').trim();
    if (!UUID.test(id)) return badId();
    await store.remove(getDb(), id, actorOf(session));
    return json({ ok: true });
  } catch (error) { return fail(error); }
}
