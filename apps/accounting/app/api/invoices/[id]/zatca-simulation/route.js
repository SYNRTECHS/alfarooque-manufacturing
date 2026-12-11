'use strict';

/* ZATCA Phase 2 SIMULATION for one posted sales invoice (?doc=credit_note for its full-reversal credit note,
   ?note=<id> for one of its partial credit or debit notes, migration v12). Read-only: builds the UBL XML, runs the
   locally checkable rules and computes the ICV / PIH chain over every posted Alfarooque invoice, credit note and debit
   note in issue order. Nothing is signed, stored or sent to ZATCA; production issuance stays gated. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { buildZatcaInvoice, validateZatcaInvoice, invoiceHash, nextPih, INITIAL_PIH } = require('@/lib/zatcaPhase2');
/* Document assembly is shared with the submission store (lib/zatcaStore.js) so both describe an invoice identically. */
const { INVOICE_COLUMNS, NOTE_COLUMNS, LINE_COLUMNS, sellerFromSettings, documentInput } = require('@/lib/zatcaDocuments');

export const dynamic = 'force-dynamic';

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'export');
  if (response) return response;
  const search = new URL(req.url).searchParams;
  const wantCredit = search.get('doc') === 'credit_note';
  const wantNote = search.get('note') || null;
  try {
    const sb = getDb();
    const [{ data: invoices, error: e1 }, { data: settings }] = await Promise.all([
      sb.from('acc_invoices').select(INVOICE_COLUMNS)
        .not('posted_at', 'is', null).order('posted_at', { ascending: true }).order('id', { ascending: true }),
      sb.from('acc_settings').select('*').limit(1).maybeSingle(),
    ]);
    if (e1) throw e1;
    const target = (invoices || []).find(i => i.id === params.id);
    if (!target) return json({ error: 'Only a posted Alfarooque sales invoice can be simulated.' }, 404);
    if (wantCredit && !target.credit_note_number) return json({ error: 'This invoice has no credit note.' }, 404);

    /* Partial credit and debit notes with their lines (v12). Before v12 the table does not exist: no notes. */
    const { data: noteRows, error: e3 } = await sb.from('acc_adjustment_notes')
      .select(NOTE_COLUMNS)
      .eq('doc_type', 'invoice').not('note_number', 'is', null);
    const notes = e3 ? [] : (noteRows || []);
    if (wantNote && !notes.some(n => n.id === wantNote && n.invoice_id === target.id)) return json({ error: 'This invoice has no such credit or debit note.' }, 404);

    const { data: lineRows, error: e2 } = await sb.from('acc_invoice_lines')
      .select(LINE_COLUMNS)
      .in('invoice_id', invoices.map(i => i.id)).order('sort_order', { ascending: true });
    if (e2) throw e2;
    const linesOf = id => lineRows.filter(l => l.invoice_id === id);

    const seller = sellerFromSettings(settings);

    const events = [];
    for (const inv of invoices) {
      events.push({ kind: 'invoice', inv, at: inv.posted_at });
      if (inv.credit_note_number && inv.reversed_at) events.push({ kind: 'credit_note', inv, at: inv.reversed_at });
    }
    const byId = new Map(invoices.map(inv => [inv.id, inv]));
    for (const note of notes) {
      const inv = byId.get(note.invoice_id);
      if (inv) events.push({ kind: note.note_type === 'debit' ? 'debit_note' : 'credit_note', inv, note, at: note.created_at });
    }
    events.sort((a, b) => String(a.at).localeCompare(String(b.at)));

    let pih = INITIAL_PIH;
    for (let i = 0; i < events.length; i++) {
      const { kind, inv, note } = events[i];
      const credit = kind === 'credit_note' && !note; // full reversal (v05)
      const doc = documentInput({ kind, inv, note, lines: note ? null : linesOf(inv.id) });
      const built = buildZatcaInvoice(doc, seller, { icv: i + 1, pih });
      const wanted = wantNote ? note && note.id === wantNote : inv.id === target.id && !note && credit === wantCredit;
      if (wanted) {
        return json({
          simulation: true,
          issuance: 'Gated. Nothing was signed, stamped, stored or sent to ZATCA.',
          document: note ? `${note.note_type}_note` : credit ? 'credit_note' : 'invoice', number: doc.number,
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
