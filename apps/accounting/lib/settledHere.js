'use strict';

/* The block "Settled in Alfarooque Accounting" on an imported SmartLife document (screen, print and PDF).

   Pure, and safe to import in a client component. It is built from the answer of
   GET /api/smartlife/<sales-invoices|purchases>/<id>/settlements (lib/sourceSettlements.js shapeInfo), which is the
   database's own state of the document (acc_source_settlement_state), so the open amount printed here is the figure
   the register shows for the document (acc_document_register.balance_amount).

   SmartLife's own paid and balance stay the document's source figures and are not changed by this block. A document
   nobody settled here has no block: settledHereBlock answers null and the document prints as it always did. */

/* Two decimals as text, never "-0.00" (the same rule as lib/sourceSettlements.js money). */
function money(value) {
  const n = Math.round((Number(value) || 0) * 100) / 100;
  return (n === 0 ? 0 : n).toFixed(2);
}

function settledHereBlock(info) {
  const rows = info && Array.isArray(info.settlements) ? info.settlements : [];
  if (!rows.length) return null;
  const document = info.document || {};
  const settlements = rows.map(row => ({
    id: row.id, number: row.number, date: row.date, kind: row.kind, amount: money(row.amount),
    state: row.reversed ? 'reversed' : 'in_force', reversed_at: row.reversed ? (row.reversed_at || null) : null,
  }));
  const inForce = settlements.filter(row => row.state === 'in_force').length;
  return {
    doc_type: document.doc_type || null,
    currency: document.currency || 'SAR',
    /* SmartLife's own figures, as imported. */
    smartlife_paid_amount: money(document.smartlife_paid_amount),
    smartlife_balance_amount: money(document.smartlife_balance_amount),
    /* Net of what is in force here, signed like the open amount: a receipt or payment is positive, a credit paid out
       or received back is negative. Reversed settlements are listed but count for nothing. */
    settled_amount: money(info.settled_amount),
    /* SmartLife balance minus what is in force here. Above zero is still owed, below zero is a credit. */
    open_amount: money(info.open_amount),
    over_settled: !!info.over_settled,
    in_force_count: inForce,
    reversed_count: settlements.length - inForce,
    settlements,
  };
}

module.exports = { money, settledHereBlock };
