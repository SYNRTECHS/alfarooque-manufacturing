'use strict';

/* Allocation proposals: which open documents a payment or advance the ledger already knows should be allocated to.
   Pure: builds the proposals from the party reconciliation (ledger against documents, v44) and the inputs of
   acc_report_allocation_inputs (v48). It proposes; it never allocates, adjusts or posts. Each proposal says on what
   evidence it rests:
     reference     SmartLife itself linked payment vouchers to this document by its number, and they add up to more than the
                   document shows as paid. The vouchers are listed. The strongest evidence.
     ledger_fifo   the ledger balance of the party account is lower than its open documents by an amount no linked voucher
                   explains, so payments or advances recorded in the ledger were never allocated; they are matched to the
                   oldest documents first. "exact" when the amount settles whole documents to the halala, "partial" when
                   the last document is only part covered. This rests on the balances alone: the accountant confirms it
                   against the vouchers before allocating.
   A party whose ledger balance is HIGHER than its documents, or that holds an advance with no open document, gets no
   proposal and is listed with the reason. */

const EPS = 0.005;
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const r4 = n => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;

function buildProposals({ side, reconciliation, inputs }) {
  const docsBy = new Map();
  for (const d of inputs.documents || []) {
    const k = d.account_code || '';
    if (!docsBy.has(k)) docsBy.set(k, []);
    docsBy.get(k).push({ ...d, balance: Number(d.balance), left: Number(d.balance) });
  }
  const names = new Map((reconciliation.rows || []).map(r => [r.account_code || '', r]));
  const proposals = [], skipped = [];
  const used = new Map();   // account -> total proposed from references

  /* 1. references */
  for (const g of inputs.reference_gaps || []) {
    const docs = docsBy.get(g.account_code || '') || [];
    const doc = docs.find(d => d.number === g.number);
    if (!doc) continue;
    const amount = r2(Math.min(doc.left, Number(g.unapplied)));
    if (amount < EPS) continue;
    doc.left = r4(doc.left - amount);
    used.set(g.account_code || '', r4((used.get(g.account_code || '') || 0) + amount));
    const info = names.get(g.account_code || '') || {};
    proposals.push({ basis: 'reference', confidence: 'exact_reference', account_code: g.account_code || null, name: info.name || null, name_ar: info.name_ar || null,
      document_number: doc.number, document_date: doc.doc_date, document_balance: doc.balance, proposed: amount, remaining_after: doc.left,
      evidence: (g.payments || []).map(p => `${p.voucher_number || '?'} · ${p.date} · ${r2(p.amount)}`).join(' ; '), vouchers: g.payments || [] });
  }

  /* 2. ledger against documents, oldest first, for what the references did not explain */
  for (const row of reconciliation.rows || []) {
    const code = row.account_code || '';
    if (!code) { if (Math.abs(Number(row.difference)) >= EPS) skipped.push({ account_code: null, name: row.name, reason: 'no_account_number', difference: row.difference }); continue; }
    const docs = docsBy.get(code) || [];
    const gap = r4(Number(row.docs_net) - Number(row.ledger_owed) - (used.get(code) || 0));   // positive: the documents still overstate the ledger
    if (Math.abs(Number(row.difference)) < EPS) continue;
    if (gap > EPS && !docs.some(d => d.left >= EPS)) {
      /* nothing left to allocate to: the ledger holds money for this party that no open document is waiting for */
      skipped.push({ account_code: code, name: row.name, name_ar: row.name_ar, reason: Number(row.ledger_owed) < -EPS ? 'advance_held_no_documents' : 'more_than_open_documents', amount: r2(gap), difference: row.difference });
    } else if (gap > EPS) {
      let rest = gap;
      for (const d of docs) {
        if (rest < EPS) break;
        if (d.left < EPS) continue;
        const amount = r2(Math.min(d.left, rest));
        d.left = r4(d.left - amount); rest = r4(rest - amount);
        proposals.push({ basis: 'ledger_fifo', confidence: d.left < EPS && rest < EPS ? 'exact_fifo' : (d.left < EPS ? 'full_document_fifo' : 'partial_fifo'),
          account_code: code, name: row.name, name_ar: row.name_ar, document_number: d.number, document_date: d.doc_date, document_balance: d.balance, proposed: amount, remaining_after: d.left,
          evidence: `ledger ${r2(row.ledger_owed)} < documents ${r2(row.docs_net)}`, vouchers: [] });
      }
      if (rest > EPS) skipped.push({ account_code: code, name: row.name, name_ar: row.name_ar, reason: 'more_than_open_documents', amount: r2(rest), difference: row.difference });
    } else if (Number(row.ledger_owed) < -EPS && !docs.length) {
      skipped.push({ account_code: code, name: row.name, name_ar: row.name_ar, reason: 'advance_held_no_documents', amount: r2(-Number(row.ledger_owed)), difference: row.difference });
    } else if (gap < -EPS) {
      skipped.push({ account_code: code, name: row.name, name_ar: row.name_ar, reason: 'ledger_higher_than_documents', amount: r2(-gap), difference: row.difference });
    }
  }
  const total = r2(proposals.reduce((s, p) => s + p.proposed, 0));
  const by = f => proposals.filter(f).reduce((s, p) => s + p.proposed, 0);
  return { side, as_of: reconciliation.as_of, proposals, skipped, totals: {
    proposals: proposals.length, proposed: total, accounts: new Set(proposals.map(p => p.account_code)).size,
    by_reference: r2(by(p => p.basis === 'reference')), by_ledger: r2(by(p => p.basis === 'ledger_fifo')),
    skipped: skipped.length, documents_total_after: r2([...docsBy.values()].flat().reduce((s, d) => s + d.left, 0)) } };
}

module.exports = { buildProposals, EPS };
