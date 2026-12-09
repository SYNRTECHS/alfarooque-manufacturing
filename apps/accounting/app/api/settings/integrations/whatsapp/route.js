'use strict';

/* Settings → Integrations → WhatsApp. Administrators only. Secrets go in, never out. */
const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');
const { loadRow, saveSettings, testConnection, publicView, WhatsAppError } = require('@/lib/whatsapp');

const fail = e => (e instanceof WhatsAppError
  ? json({ error: e.message, code: e.code, fields: e.fields }, e.status)
  : (console.error('[whatsapp settings]', e.message), json({ error: 'Could not complete the request.' }, 500)));

export async function GET(req) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  try {
    const sb = getDb();
    const [row, { data: recent }] = await Promise.all([
      loadRow(sb),
      sb.from('acc_whatsapp_messages').select('id,doc_id,recipient,status,error_code,error_message,created_at,accepted_at,delivered_at,read_at,failed_at')
        .order('created_at', { ascending: false }).limit(20),
    ]);
    const { maskPhone } = require('@/lib/whatsapp');
    return json({ whatsapp: publicView(row), log: (recent || []).map(m => ({ ...m, recipient: maskPhone(m.recipient) })) });
  } catch (e) { return fail(e); }
}

export async function PUT(req) {
  const { response, session } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  try { return json({ whatsapp: await saveSettings(getDb(), body, session.sub) }); } catch (e) { return fail(e); }
}

/* Body { action: 'test' }: asks Meta for the phone number with the saved token. */
export async function POST(req) {
  const { response, session } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  if (body.action !== 'test') return json({ error: "Use action 'test'." }, 400);
  try { return json({ whatsapp: await testConnection(getDb(), session.sub) }); } catch (e) { return fail(e); }
}
