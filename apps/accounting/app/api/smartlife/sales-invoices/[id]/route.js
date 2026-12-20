'use strict';

const { json, requireAction } = require('@/lib/http');
const { getDb } = require('@/lib/db');
const { readDetail, mergeDetail } = require('@/lib/sourceDocuments');
const { readArtifact, legacyStatus, decideHistoricalQr, parseTlv } = require('@/lib/sourceZatcaArtifacts');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// All historical sales reads stay inside the ERP, even when a capture is incomplete.
export async function GET(req, props) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const { id } = await props.params;
  const sb = getDb();
  const [header, capture] = await Promise.all([
    sb.from('erp_financial_source_records').select('raw_payload')
      .match({ tenant_id: 'alfarooque', source_system: 'smartlife', record_type: 'sales_invoice', external_id: id }).maybeSingle(),
    readArtifact(sb, id),
  ]);
  if (header.error) return json({ error: 'Invoice archive unavailable.' }, 503);
  const original = header.data?.raw_payload;
  if (!original) return json({ error: 'Historical invoice not found.' }, 404);
  if (String(original.id) !== id) return json({ error: 'Historical identity mismatch. Review required.' }, 409);
  const stored = original.items?.length ? null : await readDetail(sb, 'sales_invoice', id);
  const record = mergeDetail(original, stored);
  const artifact = capture.artifact;
  if (artifact && artifact.reference_no !== original.reference_no) return json({ error: 'Archived reference mismatch.' }, 409);
  const qr = decideHistoricalQr({ artifact });
  const fields = parseTlv(qr.payload);
  const legacy = legacyStatus(artifact);
  const history = { ...legacy, manual_review: legacy.manual_review || !fields,
    has_xml: !!artifact?.xml_sha256 && !artifact.exception,
    seller: fields?.sellerName || null, vat: fields?.vatNumber || null };
  return json({ record: { ...record, _history: history }, source: 'local-archive', lines_unavailable: !record.items?.length, ...history });
}
