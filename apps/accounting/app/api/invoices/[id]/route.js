'use strict';

const { zatcaStoreFor } = require('@/lib/zatcaStore');
const { postingBlocker, afterPosting, validateInvoiceBeforePosting } = require('@/lib/zatcaIssuance');
const { getDb } = require('@/lib/db');
const { json, requireDelete, requireAction } = require('@/lib/http');
const { saveDraft, post, reverse, removeDraft, reversePayment, recordRefund, applyCredit, creditTargets, capabilities, payments, errorResponse, duplicate, updateNotes, issueAdjustmentNote, adjustmentNotes } = require('@/lib/nativeDocuments');

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const sb = getDb();
  const { data, error } = await sb.from('acc_invoices').select('*').eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load invoice.' }, 500);
  if (!data) return json({ error: 'Invoice not found.' }, 404);
  const [{ data: lines }, paymentRows, caps, noteRows] = await Promise.all([
    sb.from('acc_invoice_lines').select('*').eq('invoice_id', params.id).order('sort_order'),
    payments(sb, 'invoice', params.id),
    capabilities(sb),
    adjustmentNotes(sb, 'invoice', params.id),
  ]);
  const credit = Math.round((Number(data.paid_amount || 0) - Number(data.total_amount || 0) - Number(data.adjusted_total || 0)) * 100) / 100;
  const targets = credit > 0 ? await creditTargets(sb, 'invoice', data) : [];
  return json({ invoice: data, lines: lines || [], payments: paymentRows, capabilities: caps, adjustment_notes: noteRows,
    credit: { available: (credit > 0 ? credit : 0).toFixed(2), targets } });
}

/* Body: { action: 'save' | 'post' | 'reverse' | 'reverse_payment', expected_version, ... }.
   Status is never set directly: Draft -> Posted -> Partially Paid / Paid, or Posted -> Reversed. */
/* Each action needs its own permission: saving a draft is Edit, posting is Post, a credit note / reversal is Reverse,
   reversing a payment is Record payment (Settings -> Users & Permissions). */
/* Duplicate creates a new draft, so it needs Add; changing the note on a posted document needs Edit. */
const ACTION_PERMISSION = { save: 'edit', post: 'post', reverse: 'reverse', reverse_payment: 'payment', duplicate: 'add', notes: 'edit' };
/* A credit note (return or reduction) needs Reverse; a debit note issues a new charge, so it needs Post. */
const permissionFor = body => (body.action === 'refund' || body.action === 'apply_credit' ? 'payment' : body.action === 'adjustment_note' ? (body.note_type === 'debit' ? 'post' : 'reverse') : (ACTION_PERMISSION[body.action] || 'edit'));

export async function PATCH(req, props) {
  const params = await props.params;
  const body = await req.json().catch(() => ({}));
  const { response, session } = await requireAction(req, permissionFor(body));
  if (response) return response;

  const sb = getDb();
  try {
    const fiscal = ['post','reverse','adjustment_note'].includes(body.action) ? zatcaStoreFor(sb) : null;
    if (fiscal) {
      const code = await postingBlocker(sb, fiscal, params.id, body.action);
      if (code) return json({ code, error: 'Posting blocked. Check ZATCA activation, document origin and original invoice status.' }, 409);
    }
    if (body.action === 'save') {
      const result = await saveDraft(sb, 'invoice', body, session.sub, { id: params.id });
      return json({ invoice: result.invoice, lines: result.lines });
    }
    if (body.action === 'post') {
      const errors = await validateInvoiceBeforePosting(sb, params.id);
      if (errors.length) return json({ code: 'ZATCA_VALIDATION', errors,
        error: errors.map(({ rule, message }) => rule + ' ' + message).join(' ') }, 422);
      const result = await post(sb, 'invoice', params.id, body.expected_version, session.sub);
      const zatca = await afterPosting(fiscal, { invoiceId: params.id, doc: 'invoice' }, session.sub);
      return json({ zatca, invoice: result.invoice, lines: result.lines, replayed: !!result.replayed });
    }
    if (body.action === 'reverse') {
      const result = await reverse(sb, 'invoice', params.id, body.reason, body.expected_version, session.sub);
      const zatca = await afterPosting(fiscal, { invoiceId: params.id, doc: 'credit_note' }, session.sub);
      return json({ zatca, invoice: result.invoice, lines: result.lines, replayed: !!result.replayed });
    }
    if (body.action === 'reverse_payment') {
      const result = await reversePayment(sb, body.payment_id, body.reason, session.sub);
      return json({ payment: result.payment, replayed: !!result.replayed });
    }
    if (body.action === 'refund') {
      const result = await recordRefund(sb, 'invoice', params.id, body, session.sub, req.headers.get('idempotency-key'));
      return json({ payment: result.payment, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    if (body.action === 'apply_credit') {
      const result = await applyCredit(sb, 'invoice', params.id, body, session.sub, req.headers.get('idempotency-key'));
      return json({ payment: result.payment, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    if (body.action === 'duplicate') {
      const result = await duplicate(sb, 'invoice', params.id, session.sub, req.headers.get('idempotency-key'));
      return json({ invoice: result.invoice, lines: result.lines, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    if (body.action === 'notes') {
      const result = await updateNotes(sb, 'invoice', params.id, body.notes, body.expected_version, session.sub);
      return json({ notes: result });
    }
    if (body.action === 'adjustment_note') {
      const result = await issueAdjustmentNote(sb, 'invoice', params.id, body, session.sub, req.headers.get('idempotency-key'));
      const zatca = await afterPosting(fiscal, { invoiceId: params.id, noteId: result.note.id }, session.sub);
      return json({ zatca, note: result.note, lines: result.lines, replayed: !!result.replayed }, result.replayed ? 200 : 201);
    }
    return json({ error: "Use action 'save', 'post', 'reverse', 'reverse_payment', 'refund', 'apply_credit', 'duplicate', 'notes' or 'adjustment_note'. Status cannot be set directly." }, 400);
  } catch (error) { return errorResponse(json, error); }
}

/* Only a draft can be deleted; a posted invoice is reversed by a credit note instead and keeps its number. */
export async function DELETE(req, props) {
  const params = await props.params;
  const { response, session } = await requireDelete(req);
  if (response) return response;
  try {
    await removeDraft(getDb(), 'invoice', params.id, session.sub);
    return json({ ok: true });
  } catch (error) { return errorResponse(json, error); }
}
