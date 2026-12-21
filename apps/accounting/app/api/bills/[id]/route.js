'use strict';

const { getDb } = require('@/lib/db');
const { json, requireDelete, requireAction } = require('@/lib/http');
const { saveDraft, post, reverse, removeDraft, reversePayment, recordRefund, applyCredit, creditTargets, capabilities, payments, errorResponse, duplicate, updateNotes, issueAdjustmentNote, adjustmentNotes } = require('@/lib/nativeDocuments');

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const sb = getDb();
  const { data, error } = await sb.from('acc_bills').select('*').eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load bill.' }, 500);
  if (!data) return json({ error: 'Bill not found.' }, 404);
  const [{ data: lines }, paymentRows, caps, noteRows] = await Promise.all([
    sb.from('acc_bill_lines').select('*').eq('bill_id', params.id).order('sort_order'),
    payments(sb, 'bill', params.id),
    capabilities(sb),
    adjustmentNotes(sb, 'bill', params.id),
  ]);
  const credit = Math.round((Number(data.paid_amount || 0) - Number(data.total_amount || 0) - Number(data.adjusted_total || 0)) * 100) / 100;
  const targets = credit > 0 ? await creditTargets(sb, 'bill', data) : [];
  return json({ bill: data, lines: lines || [], payments: paymentRows, capabilities: caps, adjustment_notes: noteRows,
    credit: { available: (credit > 0 ? credit : 0).toFixed(2), targets } });
}

/* Body: { action: 'save' | 'post' | 'reverse' | 'reverse_payment', expected_version, ... }.
   Status is never set directly: Draft -> Posted -> Partially Paid / Paid, or Posted -> Reversed. */
/* Each action needs its own permission: saving a draft is Edit, posting is Post, a credit note / reversal is Reverse,
   reversing a payment is Record payment (Settings -> Users & Permissions). */
/* Duplicate creates a new draft, so it needs Add; changing the note on a posted document needs Edit. */
const ACTION_PERMISSION = { save: 'edit', approve: 'edit', post: 'post', reverse: 'reverse', reverse_payment: 'payment', duplicate: 'add', notes: 'edit' };
/* A credit note (return or reduction) needs Reverse; a debit note issues a new charge, so it needs Post. */
const permissionFor = body => (body.action === 'refund' || body.action === 'apply_credit' ? 'payment' : body.action === 'adjustment_note' ? (body.note_type === 'debit' ? 'post' : 'reverse') : (ACTION_PERMISSION[body.action] || 'edit'));

export async function PATCH(req, props) {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  const { response, session } = await requireAction(req, permissionFor(body));
  if (response) return response;

  const sb = getDb();
  try {
    if (body.action === 'save') {
      const result = await saveDraft(sb, 'bill', body, session.sub, { id: params.id });
      return json({ bill: result.bill, lines: result.lines });
    }
    if (body.action === 'approve') {
      if (session.role !== 'admin') return json({ error: 'Only an administrator can approve a purchase invoice.', code: 'ADMIN_ONLY' }, 403);
      return json({ approval: await require('@/lib/approvalsStore').approve(sb, params.id, body.expected_version, body.note, session.sub, 'bill') });
    }
    if (body.action === 'post') {
      /* An approval rule (Settings -> Approvals) that applies to this bill must be satisfied first. */
      const refusal = await require('@/lib/approvalsStore').billPostingRefusal(sb, params.id);
      if (refusal) return json({ error: refusal.message, code: refusal.code }, refusal.status);
      const result = await post(sb, 'bill', params.id, body.expected_version, session.sub);
      return json({ bill: result.bill, lines: result.lines, replayed: !!result.replayed });
    }
    if (body.action === 'reverse') {
      const result = await reverse(sb, 'bill', params.id, body.reason, body.expected_version, session.sub);
      return json({ bill: result.bill, lines: result.lines, replayed: !!result.replayed });
    }
    if (body.action === 'reverse_payment') {
      const result = await reversePayment(sb, body.payment_id, body.reason, session.sub);
      return json({ payment: result.payment, replayed: !!result.replayed });
    }
    if (body.action === 'refund') {
      const result = await recordRefund(sb, 'bill', params.id, body, session.sub, req.headers.get('idempotency-key'));
      return json({ payment: result.payment, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    if (body.action === 'apply_credit') {
      const result = await applyCredit(sb, 'bill', params.id, body, session.sub, req.headers.get('idempotency-key'));
      return json({ payment: result.payment, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    if (body.action === 'duplicate') {
      const result = await duplicate(sb, 'bill', params.id, session.sub, req.headers.get('idempotency-key'));
      return json({ bill: result.bill, lines: result.lines, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    if (body.action === 'notes') {
      const result = await updateNotes(sb, 'bill', params.id, body.notes, body.expected_version, session.sub);
      return json({ notes: result });
    }
    if (body.action === 'adjustment_note') {
      const result = await issueAdjustmentNote(sb, 'bill', params.id, body, session.sub, req.headers.get('idempotency-key'));
      return json({ note: result.note, lines: result.lines, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    return json({ error: "Use action 'save', 'approve', 'post', 'reverse', 'reverse_payment', 'refund', 'apply_credit', 'duplicate', 'notes' or 'adjustment_note'. Status cannot be set directly." }, 400);
  } catch (error) { return errorResponse(json, error); }
}

/* Only a draft can be deleted; a posted bill is reversed instead and keeps its number. */
export async function DELETE(req, props) {
  const params = await props.params;
  const { response, session } = await requireDelete(req);
  if (response) return response;
  try {
    await removeDraft(getDb(), 'bill', params.id, session.sub);
    return json({ ok: true });
  } catch (error) { return errorResponse(json, error); }
}
