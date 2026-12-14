'use strict';

/* Original ZATCA artifacts of imported SmartLife sales documents (table acc_source_zatca_artifacts, migration v24).

   A historical invoice was issued, signed and cleared or reported to ZATCA by SmartLife. The QR printed on it is
   part of that fiscal document. A reprint from Alfarooque Accounting must carry the same payload, byte for byte;
   it is never rebuilt, re-signed or resubmitted here.

   Two originals are kept per document: the QR SmartLife printed on its own invoice (display_qr_payload) and the
   signed XML it submitted to ZATCA, whose QR element carries the real hash and stamp (qr_payload).

   Rules (decideHistoricalQr):
     1. An original payload is on file            -> use it, unchanged. The code SmartLife printed on the invoice
                                                      comes first, so a reprint scans exactly like the original
                                                      document; the QR of the signed XML is the fallback.
     2. None on file, and the document is dated on or after the day the company was linked to ZATCA through
        SmartLife                                  -> no QR. A rebuilt five-field code would misrepresent a document
                                                      that carries a cryptographic stamp. Reported as an exception.
     3. None on file, document older than the link -> the five-field code built from the invoice's own figures, as
                                                      before (those documents never had a cryptographic stamp).

   The company was linked on 2025-05-13 (SmartLife's own e-invoicing screen, read 2026-12-14). */

const ZATCA_LINK_DATE = process.env.ZATCA_SOURCE_LINK_DATE || '2025-05-13';
const TABLE = 'acc_source_zatca_artifacts';

/* Tags 1-5 are text; 6 is the invoice hash; 7 the signature; 8 the public key; 9 the certificate signature. */
function parseTlv(payload) {
  const text = String(payload || '').trim();
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const buffer = Buffer.from(text, 'base64');
  const tags = {};
  for (let offset = 0; offset < buffer.length;) {
    if (offset + 2 > buffer.length) return null;
    const tag = buffer[offset++]; const length = buffer[offset++];
    if (offset + length > buffer.length) return null;
    tags[tag] = buffer.subarray(offset, offset + length);
    offset += length;
  }
  if (!tags[1] || !tags[2] || !tags[3] || !tags[4] || !tags[5]) return null;
  const textOf = tag => (tags[tag] ? tags[tag].toString('utf8') : null);
  return {
    phase: tags[6] && tags[7] && tags[8] ? 2 : 1,
    sellerName: textOf(1), vatNumber: textOf(2), timestamp: textOf(3), total: textOf(4), vatTotal: textOf(5),
    invoiceHash: textOf(6),
    tagCount: Object.keys(tags).length,
  };
}

const sameMoney = (a, b) => Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && Math.abs(Number(a) - Number(b)) < 0.011;

/* Checks a captured payload against the invoice it is filed under. Returns a list of problems (empty = sound). */
function checkPayloadAgainstInvoice(fields, { vatNumber, total, vatTotal, date } = {}) {
  const problems = [];
  if (!fields) return ['The captured QR is not a ZATCA TLV payload.'];
  if (vatNumber && fields.vatNumber !== String(vatNumber)) problems.push('Seller VAT number differs from the company VAT number.');
  if (total !== undefined && total !== null && !sameMoney(fields.total, total)) problems.push(`Total in the QR (${fields.total}) differs from the document total (${total}).`);
  if (vatTotal !== undefined && vatTotal !== null && !sameMoney(fields.vatTotal, vatTotal)) problems.push(`VAT in the QR (${fields.vatTotal}) differs from the document VAT (${vatTotal}).`);
  if (date && String(fields.timestamp || '').slice(0, 10) !== String(date).slice(0, 10)) problems.push(`Date in the QR (${String(fields.timestamp).slice(0, 10)}) differs from the document date (${String(date).slice(0, 10)}).`);
  return problems;
}

function decideHistoricalQr({ artifact, invoiceDate }) {
  if (artifact && !artifact.exception) {
    const payload = artifact.display_qr_payload || artifact.qr_payload;
    if (payload) return { use: 'original', payload, origin: artifact.display_qr_payload ? 'invoice-document' : 'signed-xml', phase: (parseTlv(payload) || {}).phase || null };
  }
  const day = String(invoiceDate || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < ZATCA_LINK_DATE) return { use: 'rebuilt' };
  return {
    use: 'none',
    reason: artifact && artifact.exception
      ? 'The original ZATCA QR on file for this invoice did not pass its checks.'
      : 'The original ZATCA QR of this invoice is not on file.',
  };
}

async function readArtifact(sb, externalId) {
  const { data, error } = await sb.from(TABLE)
    .select('external_id,reference_no,zatca_uuid,zatca_status,zatca_mode,qr_payload,display_qr_payload,qr_phase,invoice_hash,exception,xml_sha256,xml_file_name,captured_at')
    .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', 'sales_invoice')
    .eq('external_id', String(externalId)).maybeSingle();
  /* The table arrives with migration v24. Before it is applied the read fails; that must not break invoices. */
  if (error) return { artifact: null, unavailable: true };
  return { artifact: data || null, unavailable: false };
}

module.exports = { ZATCA_LINK_DATE, TABLE, parseTlv, checkPayloadAgainstInvoice, decideHistoricalQr, readArtifact };
