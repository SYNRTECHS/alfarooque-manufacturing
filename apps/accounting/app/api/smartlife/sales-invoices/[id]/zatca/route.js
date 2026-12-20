'use strict';

const QRCode = require('qrcode');
const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { legacyStatus, readArtifact, decideHistoricalQr, parseTlv } = require('@/lib/sourceZatcaArtifacts');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  try {
    const qrOptions = { errorCorrectionLevel: 'M', margin: 4, width: 360, type: 'image/png', color: { dark: '#000000', light: '#FFFFFF' } };
    /* The QR of a document SmartLife issued through ZATCA is the original payload, unchanged (migration v24).
       It is never rebuilt from the figures: a rebuilt code has no invoice hash and no cryptographic stamp, and
       its text differs from the code on the original document. */
    const { artifact } = await readArtifact(getDb(), params.id);
    const decision = decideHistoricalQr({ artifact });
    const legacy = legacyStatus(artifact);
    if (decision.use === 'original') {
      const fields = parseTlv(decision.payload) || {};
      const dataUrl = await QRCode.toDataURL(decision.payload, qrOptions);
      return json({
        ...legacy, payload: decision.payload, dataUrl, source: 'original', origin: decision.origin, phase: decision.phase, has_xml: !!artifact.xml_sha256,
        fields: { 1: fields.sellerName, 2: fields.vatNumber, 3: fields.timestamp, 4: fields.total, 5: fields.vatTotal },
        invoice_hash: artifact.invoice_hash || null, zatca_uuid: artifact.zatca_uuid || null,
      });
    }
    return json({ ...legacy, manual_review: true, error: decision.reason, original_missing: true }, 409);
  } catch {
    return json({ ...legacyStatus(null), error: 'Original SmartLife QR unavailable. Manual review required.' }, 503);
  }
}
