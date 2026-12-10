'use strict';

/* ZATCA Phase 2 SIMULATION for one posted sales invoice (?doc=credit_note for its credit note). Read-only: builds the
   UBL XML, runs the locally checkable rules and computes the ICV / PIH chain over every posted Alfarooque invoice and
   credit note in issue order. Nothing is signed, stored or sent to ZATCA; production issuance stays gated. */

const crypto = require('crypto');
const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { resolveInvoiceSeller, INVOICE_COMPANY } = require('@/lib/invoiceCompany');
const { buildZatcaInvoice, validateZatcaInvoice, invoiceHash, nextPih, INITIAL_PIH } = require('@/lib/zatcaPhase2');
const { sellerAddressFromSettings } = require('@/lib/sellerAddress');

export const dynamic = 'force-dynamic';

/* Structured buyer address (migration v11); null when none of its fields was entered. */
function buyerAddress(inv) {
  const a = { street: inv.customer_street, additionalStreet: inv.customer_additional_street, buildingNumber: inv.customer_building_number,
    plotIdentification: inv.customer_plot_identification, district: inv.customer_district, city: inv.customer_city,
    postalCode: inv.customer_postal_code, countryCode: inv.customer_country_code || 'SA' };
  return [a.street, a.buildingNumber, a.district, a.city, a.postalCode].some(Boolean) ? a : null;
}

/* A credit note has no row of its own; give it a stable UUID derived from its invoice. */
function derivedUuid(seed) {
  const h = crypto.createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'export');
  if (response) return response;
  const wantCredit = new URL(req.url).searchParams.get('doc') === 'credit_note';
  try {
    const sb = getDb();
    const [{ data: invoices, error: e1 }, { data: settings }] = await Promise.all([
      sb.from('acc_invoices').select('id,invoice_number,invoice_date,posted_at,reversed_at,reversal_reason,credit_note_number,customer_name,customer_vat_number,customer_street,customer_additional_street,customer_building_number,customer_plot_identification,customer_district,customer_city,customer_postal_code,customer_country_code,subtotal,tax_amount,total_amount,status')
        .not('posted_at', 'is', null).order('posted_at', { ascending: true }).order('id', { ascending: true }),
      sb.from('acc_settings').select('*').limit(1).maybeSingle(),
    ]);
    if (e1) throw e1;
    const target = (invoices || []).find(i => i.id === params.id);
    if (!target) return json({ error: 'Only a posted Alfarooque sales invoice can be simulated.' }, 404);
    if (wantCredit && !target.credit_note_number) return json({ error: 'This invoice has no credit note.' }, 404);

    const { data: lineRows, error: e2 } = await sb.from('acc_invoice_lines')
      .select('invoice_id,description,qty,unit_price,tax_rate,line_gross,line_discount,line_net,line_tax,sort_order')
      .in('invoice_id', invoices.map(i => i.id)).order('sort_order', { ascending: true });
    if (e2) throw e2;
    const linesOf = id => lineRows.filter(l => l.invoice_id === id);

    const s = resolveInvoiceSeller(settings || {});
    // Structured national address from Settings (migration v09); null until an administrator enters it.
    const seller = { name: s.sellerName, vatNumber: s.vatNumber, crNumber: settings?.cr_number || INVOICE_COMPANY.cr_number || null, address: sellerAddressFromSettings(settings) };

    const events = [];
    for (const inv of invoices) {
      events.push({ kind: 'invoice', inv, at: inv.posted_at });
      if (inv.credit_note_number && inv.reversed_at) events.push({ kind: 'credit_note', inv, at: inv.reversed_at });
    }
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)));

    let pih = INITIAL_PIH;
    for (let i = 0; i < events.length; i++) {
      const { kind, inv } = events[i];
      const credit = kind === 'credit_note';
      const built = buildZatcaInvoice({
        kind, number: credit ? inv.credit_note_number : inv.invoice_number, uuid: credit ? derivedUuid(`${inv.id}:credit_note`) : inv.id,
        invoiceDate: credit ? String(inv.reversed_at).slice(0, 10) : inv.invoice_date, postedAt: credit ? inv.reversed_at : inv.posted_at,
        customerName: inv.customer_name, customerVat: inv.customer_vat_number || null, customerAddress: buyerAddress(inv),
        lines: linesOf(inv.id), subtotal: inv.subtotal, tax_amount: inv.tax_amount, total_amount: inv.total_amount,
        original: credit ? { number: inv.invoice_number, date: inv.invoice_date } : null, reason: credit ? inv.reversal_reason : null,
      }, seller, { icv: i + 1, pih });
      if (inv.id === target.id && credit === wantCredit) {
        return json({
          simulation: true,
          issuance: 'Gated. Nothing was signed, stamped, stored or sent to ZATCA.',
          document: credit ? 'credit_note' : 'invoice', number: credit ? inv.credit_note_number : inv.invoice_number,
          type: built.model.standard ? 'standard (B2B, cleared)' : 'simplified (B2C, reported)',
          icv: i + 1, pih, hash: invoiceHash(built.xml), validation: validateZatcaInvoice(built),
          not_verified: ['ZATCA XSD / Schematron (official SDK: fatoora -validate)', 'XAdES signature with a CSID certificate', 'C14N 1.1 canonical hash', 'Phase 2 QR (tags 6-9)'],
          xml: built.xml,
        });
      }
      pih = nextPih(built.xml);
    }
    return json({ error: 'Document not found in the issue chain.' }, 404);
  } catch (error) {
    console.error('[zatca-simulation] failed:', error && error.message);
    return json({ error: 'Could not build the ZATCA simulation.' }, 500);
  }
}
