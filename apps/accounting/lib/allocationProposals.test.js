'use strict';

/* Allocation proposals: the pure matching (reference evidence first, then the ledger-against-documents gap oldest first,
   and the parties that get no proposal), and the read-only inputs function of migration v48 over stand-ins for the
   register, the imported records and the imported payments. The cases are the real ones in shape (a 108,100 advance
   against two invoices of 54,050; an invoice whose second payment never reached its paid amount), with made-up figures. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { buildProposals } = require('./allocationProposals');
const { reportTable } = require('./bookReportTables');
const store = require('./bookReportsStore');
const { pgSb } = require('./sourceSettlementsTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const SQL = name => fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', name), 'utf8');
const skip = !PGlite;

const rec = (rows, totals = {}) => ({ side: 'payables', as_of: '2026-12-21', rows, totals });
const R = (code, ledger, docs, extra = {}) => ({ account_code: code, name: `N${code}`, name_ar: null, ledger_owed: ledger, docs_net: docs, difference: Math.round((ledger - docs) * 10000) / 10000, ...extra });
const D = (code, number, date, balance) => ({ account_code: code, number, doc_date: date, balance, paid: 0, total: balance });

test('an advance larger than nothing settles whole documents oldest first and says "exact"', () => {
  const out = buildProposals({ side: 'payables', reconciliation: rec([R('131', 0, 108100)]),
    inputs: { documents: [D('131', '1841', '2026-01-08', 54050), D('131', '1840', '2026-01-27', 54050)], reference_gaps: [] } });
  assert.deepEqual(out.proposals.map(p => [p.document_number, p.proposed, p.confidence, p.remaining_after]), [['1841', 54050, 'full_document_fifo', 0], ['1840', 54050, 'exact_fifo', 0]]);
  assert.equal(out.totals.proposed, 108100); assert.equal(out.totals.by_ledger, 108100); assert.equal(out.totals.documents_total_after, 0);
  assert.deepEqual(out.skipped, []);
});

test('a gap smaller than the first document covers part of it; a gap larger than all documents leaves the rest unproposed', () => {
  const part = buildProposals({ side: 'payables', reconciliation: rec([R('1', 100, 400)]), inputs: { documents: [D('1', 'A', '2026-01-01', 250), D('1', 'B', '2026-02-01', 150)], reference_gaps: [] } });
  assert.deepEqual(part.proposals.map(p => [p.document_number, p.proposed, p.confidence, p.remaining_after]), [['A', 250, 'full_document_fifo', 0], ['B', 50, 'partial_fifo', 100]]);
  const over = buildProposals({ side: 'payables', reconciliation: rec([R('2', -50, 100)]), inputs: { documents: [D('2', 'C', '2026-01-01', 100)], reference_gaps: [] } });
  assert.deepEqual(over.proposals.map(p => [p.document_number, p.proposed]), [['C', 100]]);
  assert.deepEqual(over.skipped.map(s => [s.reason, s.amount]), [['more_than_open_documents', 50]]);
});

test('reference evidence comes first and what it explains is not proposed twice', () => {
  /* Injazat shape: the invoice shows 8,388 open; vouchers SmartLife linked to it add up to 8,388 more than it shows paid */
  const out = buildProposals({ side: 'receivables', reconciliation: { side: 'receivables', as_of: '2026-12-21', rows: [R('100', -0.27, 8387.99)] },
    inputs: { documents: [D('100', '0505', '2026-10-22', 8388)], reference_gaps: [{ account_code: '100', number: '0505', balance: 8388, paid: 8642, linked_total: 17030, unapplied: 8388,
      payments: [{ voucher_number: '536', date: '2026-10-15', amount: 8388, method: null }] }] } });
  assert.equal(out.proposals.length, 1);
  const p = out.proposals[0];
  assert.deepEqual([p.basis, p.confidence, p.proposed, p.remaining_after], ['reference', 'exact_reference', 8388, 0]);
  assert.match(p.evidence, /536 · 2026-10-15 · 8388/);
  /* the 0.01 that is left (documents 8387.99 against 8388 proposed) is not turned into a second proposal */
  assert.equal(out.totals.by_ledger, 0);
});

test('parties with no proposal are listed with the reason, and equal parties are left alone', () => {
  const out = buildProposals({ side: 'payables', reconciliation: rec([
    R('83', -28500, 0),            // we hold an advance, nothing open
    R('6', -9269.08, 0),           // same shape
    R('36', 10, 5),                // the ledger owes more than the documents
    R('500', 40, 40),              // equal
    { account_code: null, name: null, ledger_owed: 0, docs_net: 5, difference: -5 },
  ]), inputs: { documents: [D('36', 'Z', '2026-01-01', 5)], reference_gaps: [] } });
  assert.deepEqual(out.proposals, []);
  assert.deepEqual(out.skipped.map(s => [s.account_code, s.reason]).sort(), [['36', 'ledger_higher_than_documents'], ['6', 'advance_held_no_documents'], ['83', 'advance_held_no_documents'], [null, 'no_account_number']].sort());
});

test('the table keeps the figures and both languages; an empty result says so', () => {
  const data = buildProposals({ side: 'payables', reconciliation: rec([R('131', 0, 108100), R('83', -28500, 0)]), inputs: { documents: [D('131', '1841', '2026-01-08', 54050), D('131', '1840', '2026-01-27', 54050)], reference_gaps: [] } });
  const en = reportTable('allocation-payables', data, 'en'), ar = reportTable('allocation-payables', data, 'ar');
  assert.match(en.title, /proposed allocations/); assert.match(ar.title, /التخصيصات المقترحة/);
  assert.equal(en.rows[0].proposed, 54050); assert.equal(en.rows.at(-1)._kind, 'total'); assert.equal(en.rows.at(-1).proposed, 108100);
  assert.equal(en.sections[0].rows[0].reason, 'Advance held, no open document'); assert.equal(en.sections[0].rows[0].amount, 28500);
  assert.ok(en.notes[0].includes('nothing') || en.basis.includes('nothing is allocated'));
  const none = reportTable('allocation-receivables', buildProposals({ side: 'receivables', reconciliation: rec([]), inputs: { documents: [], reference_gaps: [] } }), 'en');
  assert.equal(none.rows[0]._kind, 'note');
});

const DDL = `
  create table acc_document_register (doc_type text, source text, external_id text, number text, party text, doc_date date, total_amount numeric, paid_amount numeric, balance_amount numeric, in_totals boolean);
  create table erp_financial_source_records (external_id text, record_type text, raw_payload jsonb);
  create table acc_party_account_links (source_system text, party_kind text, source_party_id text, account_code text);
  create table acc_source_payments (doc_type text, direction text, document_reference text, voucher_number text, payment_date timestamp, amount numeric, payment_method text);`;

async function fresh() {
  const db = new PGlite();
  await db.exec(DDL);
  const docs = [['d1', '203010000131', 'P1', 54050, 0, 54050], ['d2', '203010000131', 'P2', 54050, 0, 54050], ['d3', '203010000002', 'P3', 500, 400, 100], ['d4', '203010000002', 'P4', 100, 100, 0], ['d5', '203010000002', 'P5', 90, 0, -10]];
  for (const [ext, acc, num, total, paid, bal] of docs) {
    await db.query("insert into acc_document_register values ('purchase', 'smartlife', $1, $2, 'S', '2026-01-10', $3, $4, $5, true)", [ext, num, total, paid, bal]);
    await db.query("insert into erp_financial_source_records values ($1, 'purchase_invoice', $2::jsonb)", [ext, JSON.stringify({ account_num: acc })]);
  }
  /* P3: SmartLife linked 150 to it by reference but the document shows 400 paid of 500, so 100 open: linked 550? no, 150 + 300... */
  await db.query("insert into acc_source_payments values ('bill', 'out', 'P3', '77', '2026-02-01', 300, 'bank'), ('bill', 'out', 'P3', '78', '2026-03-01', 250, null)");   // linked 550 > paid 400
  await db.query("insert into acc_source_payments values ('bill', 'out', 'P4', '79', '2026-02-02', 100, null), ('bill', 'out', 'P1', '80', '2027-01-01', 999, null), ('invoice', 'in', 'P1', '81', '2026-02-02', 5, null)");
  await db.exec(SQL('acc-schema-v48-allocation-proposals.sql'));
  return db;
}

test('v48: open documents placed on accounts; only payments linked by reference that exceed what the document shows as paid', { skip }, async () => {
  const db = await fresh();
  await db.exec(SQL('acc-schema-v48-allocation-proposals.sql'));   // re-runnable
  const r = (await db.query("select acc_report_allocation_inputs('payables', '2026-12-21') r")).rows[0].r;
  assert.deepEqual(r.documents.map(d => [d.account_code, d.number, d.balance]), [['203010000002', 'P3', 100], ['203010000131', 'P1', 54050], ['203010000131', 'P2', 54050]], 'a settled document and a credit are not open documents');
  assert.deepEqual(r.reference_gaps.map(g => [g.number, g.paid, g.linked_total, g.unapplied]), [['P3', 400, 550, 150]], 'P4 is fully paid, P1\'s payment is after the date, the sales-side payment is ignored');
  assert.deepEqual(r.reference_gaps[0].payments.map(p => p.voucher_number), ['77', '78']);
  const early = (await db.query("select acc_report_allocation_inputs('payables', '2026-02-15') r")).rows[0].r;
  assert.deepEqual(early.reference_gaps, [], 'before the second voucher the linked 300 is below the 400 shown as paid: no gap');
  await assert.rejects(db.query("select acc_report_allocation_inputs('cash', '2026-12-21')"), /ACC:INVALID_SIDE/);
  await assert.rejects(db.query("select acc_report_allocation_inputs('payables', null)"), /ACC:INVALID_DATE/);
  await db.close();
});

test('store: reconciliation and inputs together give the proposals', { skip }, async () => {
  const db = await fresh();
  /* the stand-ins the reconciliation needs: ledger balances and the chart */
  await db.exec(`create table acc_chart_of_accounts (account_code text, name text, name_ar text);
    create function acc_ledger_balances(p_as_of date, p_branch text default null) returns jsonb language sql stable as $$
      select '{"203010000131": {"balance": 0}, "203010000002": {"balance": -50}}'::jsonb $$;`);
  await db.exec(SQL('acc-schema-v44-reconciliation-fixes.sql'));
  const out = await store.allocationProposals(pgSb(db), 'payables', { as_of: '2026-12-21' });
  assert.equal(out.side, 'payables');
  const byDoc = Object.fromEntries(out.proposals.map(p => [p.document_number, p]));
  assert.equal(byDoc.P1.proposed, 54050); assert.equal(byDoc.P2.proposed, 54050);
  assert.equal(byDoc.P3.basis, 'reference'); assert.equal(byDoc.P3.proposed, 100);
  assert.equal(out.totals.proposed, 108200);
  await db.close();
});
