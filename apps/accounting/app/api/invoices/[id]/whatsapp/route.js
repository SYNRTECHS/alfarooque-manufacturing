'use strict';

/* Send a posted native invoice notice by WhatsApp, and list what was sent for it. Sending needs the Export permission
   (it shares a document outside the company); the recipient is confirmed by the user in the dialog. */
const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { sendInvoice, maskPhone, WhatsAppError } = require('@/lib/whatsapp');

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const { data, error } = await getDb().from('acc_whatsapp_messages')
    .select('id,recipient,status,template_name,error_code,error_message,created_at,accepted_at,sent_at,delivered_at,read_at,failed_at')
    .eq('doc_type', 'invoice').eq('doc_id', params.id).order('created_at', { ascending: false });
  if (error) return json({ messages: [], available: false });
  return json({ messages: (data || []).map(m => ({ ...m, recipient: maskPhone(m.recipient) })), available: true });
}

export async function POST(req, props) {
  const params = await props.params;
  const { response, session } = await requireAction(req, 'export');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  if (body.confirm !== true) return json({ error: 'Confirm the recipient before sending.', code: 'CONFIRM_REQUIRED' }, 400);
  try {
    const { customerQr } = require('@/lib/zatcaSigner');
    const { store } = require('@/lib/zatcaHttp');
    if (!await customerQr(store(), { invoiceId: params.id, doc: 'invoice' })) {
      return json({ error: 'Production clearance or reporting required.' }, 409);
    }
    const { message, replayed } = await sendInvoice(getDb(), { invoiceId: params.id, recipient: body.recipient, idempotencyKey: req.headers.get('idempotency-key'), actor: session.sub });
    const out = { ...message, recipient: maskPhone(message.recipient) }; delete out.idempotency_key;
    return json({ message: out, replayed }, replayed ? 200 : 201);
  } catch (e) {
    if (e instanceof WhatsAppError) return json({ error: e.message, code: e.code }, e.status);
    console.error('[whatsapp send]', e.message);
    return json({ error: 'Could not send the message.' }, 500);
  }
}
