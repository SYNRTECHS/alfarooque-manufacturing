'use strict';

const { cutoverTime, legacyCollision } = require('./zatcaCutover');
const { loadZatcaDocument } = require('./zatcaDocuments');
const { buildZatcaInvoice, validateZatcaInvoice, INITIAL_PIH } = require('./zatcaPhase2');

// Use the same buyer, lines, VAT and seller rules as the signer before committing the invoice.
// The placeholders are purely local. Validation allocates neither a number nor a chain position.
async function validateInvoiceBeforePosting(sb, invoiceId) {
  const { inv, input, seller } = await loadZatcaDocument(sb, { invoiceId, doc: 'invoice' }, { validateDraft: true });
  if (inv.status !== 'Draft') return []; // let the posting RPC handle an idempotent replay
  const draft = { ...input, number: 'DRAFT', postedAt: new Date().toISOString() };
  return validateZatcaInvoice(buildZatcaInvoice(draft, seller, { icv: 1, pih: INITIAL_PIH })).errors;
}

function checkOrigin(inv, activation, now) {
  const start = cutoverTime(activation);
  if (!Number.isFinite(start) || start > now) return 'ACTIVATION_REQUIRED';
  if (!inv || inv.source !== 'native') return 'NOT_NATIVE';
  const created = Date.parse(inv.created_at);
  const day = new Date(start + 10800000).toISOString().slice(0, 10);
  if (!(created > start && created <= now) || !inv.invoice_date || inv.invoice_date < day) return 'PRE_CUTOVER';
  return null;
}

// Run before the existing idempotent accounting RPC. A refusal must not post a journal.
async function postingBlocker(sb, service, id, action) {
  const { data: inv, error } = await sb.from('acc_invoices')
    .select('id,source,created_at,invoice_date,invoice_number').eq('id', id).maybeSingle();
  if (error) return 'ORIGIN_UNAVAILABLE';
  const block = checkOrigin(inv, process.env.ZATCA_NATIVE_ACTIVATED_AT, Date.now());
  if (block) return block;
  const state = await service.status();
  const device = state.devices.production;
  if (state.active_environment !== 'production' || !state.production.issuing || !device.can_send ||
      !device.csr?.matches_current_fields || !device.certificate?.valid_to ||
      !(Date.parse(device.certificate.valid_to) > Date.now())) return 'PRODUCTION_NOT_READY';
  if (inv.invoice_number && await legacyCollision(sb, {inv, input:{number:inv.invoice_number}}, id)) return 'LEGACY_REVIEW';
  if (action !== 'post') {
    const original = await service.documentStatus({invoiceId:id, doc:'invoice'});
    if (original.environment !== 'production' || !['accepted','accepted_with_warnings'].includes(original.submission?.status))
      return 'ORIGINAL_NOT_ACCEPTED';
  }
  return null;
}

// A committed journal must never be posted again because a gateway response was lost.
// The database allocates one chain entry per document and one claim per attempt.
async function afterPosting(service, ref, actor) {
  try {
    const { submission } = await service.prepareSubmission(ref, actor, { expectedEnvironment: 'production' });
    if (!submission || submission.environment !== 'production' || submission.invoice_id !== ref.invoiceId ||
        (submission.note_id || null) !== (ref.noteId || null) ||
        !['reporting','clearance'].includes(submission.mode)) return { status:'review', code:'IDENTITY_MISMATCH' };
    const row = submission.status === 'queued' ? (await service.submit(submission.id)).submission : submission;
    return { id:row.id, status:row.status, mode:row.mode };
  } catch (error) {
    return { status:'review', code: typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'CHECK_SUBMISSION' };
  }
}

module.exports = { checkOrigin, postingBlocker, afterPosting, validateInvoiceBeforePosting };
