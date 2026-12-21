'use strict';

/* Settings -> Document numbering. Permission: the Settings module. Changing a prefix or raising a counter is for
   administrators only.

   GET [?year=YYYY]   every document type: its prefix, the last number used in that year, the next number, other years
   PATCH {invoice_prefix?, bill_prefix?, journal_prefix?}                     change a prefix (new numbers only)
   POST  {doc_type, year, last_no, reason}                                    raise a counter (never lower)
   Every answer is JSON; a refusal carries a code and a fixed text, never a database message. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/numberingStore');
const { NumberingError } = require('@/lib/numbering');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const actorOf = session => (session && (session.sub || session.id)) || null;
function fail(error) {
  if (error instanceof NumberingError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/numbering] failed:', error && error.message);
  return json({ error: 'The numbering request failed.', code: 'NUMBERING_FAILED' }, 500);
}
async function body(req) {
  try { return await req.json(); } catch (_) { throw new NumberingError(400, 'INVALID_JSON', 'The request body is not valid JSON.'); }
}
const adminOnly = () => json({ error: 'Only an administrator can change document numbering.', code: 'ADMIN_ONLY' }, 403);

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  try { return json(await store.overview(getDb(), new URL(req.url).searchParams.get('year'))); } catch (error) { return fail(error); }
}

export async function PATCH(req) {
  const { response, session } = await requireAction(req, 'manage');
  if (response) return response;
  if (session.role !== 'admin') return adminOnly();
  try { return json({ changed: await store.setPrefixes(getDb(), await body(req), actorOf(session)) }); } catch (error) { return fail(error); }
}

export async function POST(req) {
  const { response, session } = await requireAction(req, 'manage');
  if (response) return response;
  if (session.role !== 'admin') return adminOnly();
  try { return json({ counter: await store.advance(getDb(), await body(req), actorOf(session)) }); } catch (error) { return fail(error); }
}
