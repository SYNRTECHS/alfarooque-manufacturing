'use strict';

/* Settings -> Approvals. Administrators only (approvers are administrators; the person who prepared a voucher cannot
   approve it when the rule asks for another person).

   GET                                                   the rules (one per voucher kind) and the drafts they apply to
   PUT  {kind, min_amount, require_other_person, is_active}   set the rule of a kind
   POST {voucher_id, expected_version, note?}                 approve a draft at the version shown
   The rules are enforced where vouchers are posted. Every answer is JSON; a refusal carries a code and a fixed text. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/approvalsStore');
const { ApprovalError } = require('@/lib/approvals');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const actorOf = session => { const id = session && (session.sub || session.id); return id || null; };
function fail(error) {
  if (error instanceof ApprovalError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/approvals] failed:', error && error.message);
  return json({ error: 'The approval request failed.', code: 'APPROVAL_FAILED' }, 500);
}
async function body(req) {
  try { return await req.json(); } catch (_) { throw new ApprovalError(400, 'INVALID_JSON', 'The request body is not valid JSON.'); }
}
async function adminOnly(req, action) {
  const { response, session } = await requireAction(req, action);
  if (response) return { response };
  if (session.role !== 'admin') return { response: json({ error: 'Only an administrator can manage approvals.', code: 'ADMIN_ONLY' }, 403) };
  return { session };
}

export async function GET(req) {
  const { response } = await adminOnly(req, 'view');
  if (response) return response;
  try { const sb = getDb(); return json({ rules: await store.listRules(sb), queue: await store.queue(sb) }); } catch (error) { return fail(error); }
}

export async function PUT(req) {
  const { response, session } = await adminOnly(req, 'manage');
  if (response) return response;
  try { return json({ rule: await store.saveRule(getDb(), await body(req), actorOf(session)) }); } catch (error) { return fail(error); }
}

export async function POST(req) {
  const { response, session } = await adminOnly(req, 'manage');
  if (response) return response;
  try {
    const b = await body(req);
    return json({ approval: await store.approve(getDb(), b.voucher_id, b.expected_version, b.note, actorOf(session), b.kind === 'bill' ? 'bill' : 'voucher') });
  } catch (error) { return fail(error); }
}
