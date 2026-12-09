'use strict';

/* Meta WhatsApp webhook. Not behind the login (Meta calls it); GET is Meta's subscription check with the saved verify
   token, POST must carry a valid X-Hub-Signature-256 made with the saved app secret. Only message statuses are used. */
const { getDb } = require('@/lib/db');
const { verifyWebhookChallenge, applyStatusWebhook, WhatsAppError } = require('@/lib/whatsapp');

export const dynamic = 'force-dynamic';

export async function GET(req) {
  try {
    const challenge = await verifyWebhookChallenge(getDb(), req.nextUrl.searchParams);
    if (challenge === null) return new Response('Forbidden', { status: 403 });
    return new Response(challenge, { status: 200, headers: { 'Content-Type': 'text/plain' } });
  } catch { return new Response('Unavailable', { status: 503 }); }
}

export async function POST(req) {
  const raw = await req.text();
  try {
    const result = await applyStatusWebhook(getDb(), raw, req.headers.get('x-hub-signature-256'));
    return Response.json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof WhatsAppError) return Response.json({ error: e.message }, { status: e.status });
    console.error('[whatsapp webhook]', e.message);
    return Response.json({ error: 'Could not process the webhook.' }, { status: 500 });
  }
}
