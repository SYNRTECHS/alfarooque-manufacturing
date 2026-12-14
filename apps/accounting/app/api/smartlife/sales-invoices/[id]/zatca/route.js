'use strict';

const QRCode = require('qrcode');
const { getDb } = require('@/lib/db');
const { json, requireSession , requireAction } = require('@/lib/http');
const { resolveSmartLifeDocument } = require('@/lib/smartlifeDocument');
const { buildSalesInvoiceZatcaData, ZatcaDataError } = require('@/lib/zatca');
const { resolveInvoiceSeller } = require('@/lib/invoiceCompany');
const { readArtifact, decideHistoricalQr, parseTlv } = require('@/lib/sourceZatcaArtifacts');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  /* Was: a LIST-endpoint search only, which is why a real invoice reported
     "not found" and the page showed "ZATCA QR unavailable". Now the shared
     resolver is used (snapshot → SmartERP detail → list), the same order
     every other document surface uses. The QR itself is unchanged: still a
     genuine ZATCA TLV payload built from the invoice's own seller/VAT/
     timestamp/total/VAT-total values — never a fabricated or
     invoice-number-only code. */
  const { record: invoice, liveFailed } = await resolveSmartLifeDocument(req, 'sales-invoices', params.id);
  if (!invoice) {
    return json({
      error: liveFailed
        ? 'The sales invoice could not be retrieved from SmartERP right now, so the ZATCA QR cannot be built yet.'
        : 'This sales invoice does not exist in SmartERP.',
    }, liveFailed ? 502 : 404);
  }

  const { data: settings, error: settingsError } = await getDb()
    .from('acc_settings').select('company_name,vat_number').maybeSingle();
  if (settingsError) return json({ error: 'Could not load the authoritative Accounting seller settings.' }, 500);

  try {
    const qrOptions = { errorCorrectionLevel: 'M', margin: 4, width: 360, type: 'image/png', color: { dark: '#000000', light: '#FFFFFF' } };
    /* The QR of a document SmartLife issued through ZATCA is the original payload, unchanged (migration v24).
       It is never rebuilt from the figures: a rebuilt code has no invoice hash and no cryptographic stamp, and
       its text differs from the code on the original document. */
    const { artifact } = await readArtifact(getDb(), params.id);
    const invoiceDate = invoice.invoice_timestamp || invoice.date || invoice.invoice_date || invoice.created_at;
    const decision = decideHistoricalQr({ artifact, invoiceDate });
    if (decision.use === 'original') {
      const fields = parseTlv(decision.payload) || {};
      const dataUrl = await QRCode.toDataURL(decision.payload, qrOptions);
      return json({
        payload: decision.payload, dataUrl, source: 'original', origin: decision.origin, phase: decision.phase, has_xml: !!artifact.xml_sha256,
        fields: { 1: fields.sellerName, 2: fields.vatNumber, 3: fields.timestamp, 4: fields.total, 5: fields.vatTotal },
        invoice_hash: artifact.invoice_hash || null, zatca_uuid: artifact.zatca_uuid || null, zatca_status: artifact.zatca_status || null,
      });
    }
    if (decision.use === 'none') return json({ error: decision.reason, original_missing: true }, 409);
    const zatca = buildSalesInvoiceZatcaData(invoice, resolveInvoiceSeller(settings || {}));
    const dataUrl = await QRCode.toDataURL(zatca.payload, qrOptions);
    return json({ payload: zatca.payload, fields: zatca.fields, dataUrl, source: 'invoice-data' });
  } catch (error) {
    if (error instanceof ZatcaDataError) return json({ error: error.message, missing_field: error.field }, 422);
    console.error('[smartlife sales invoice ZATCA] generation failed:', error.message);
    return json({ error: 'Could not generate the ZATCA QR.' }, 500);
  }
}
