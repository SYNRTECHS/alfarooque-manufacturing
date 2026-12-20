'use strict';

const QRCode = require('qrcode');
const { json, requireAction } = require('@/lib/http');
const { store } = require('@/lib/zatcaHttp');
const { customerQr } = require('@/lib/zatcaSigner');

export async function GET(req, props) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const { id } = await props.params;
  const noteId = new URL(req.url).searchParams.get('note');
  if (noteId !== null && !/^[0-9a-f-]{36}$/i.test(noteId)) return json({ error: 'Invalid note.' }, 400);
  try {
    const payload = await customerQr(store(), { invoiceId: id, doc: 'invoice', noteId });
    if (!payload) return json({ error: 'No accepted production QR.' }, 409);
    const dataUrl = await QRCode.toDataURL(payload, { errorCorrectionLevel: 'M', margin: 4, width: 600 });
    const result = json({ dataUrl, payload });
    result.headers.set('Cache-Control', 'private, no-store');
    return result;
  } catch {
    return json({ error: 'Unable to verify the fiscal document.' }, 503);
  }
}
