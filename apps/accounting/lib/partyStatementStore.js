'use strict';

/* Database side of the account statements (supabase/acc-schema-v16-statements-attachments.sql, and the advances of
   acc-schema-v25-vouchers-journals.sql). Server-only: takes the service-role client. Read-only: every call is a stable
   database function; nothing is written. */

class StatementError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function fromDb(error, message) {
  console.error('[accounting/statements]', error && error.message);
  return new StatementError(500, message);
}

/* The statement of one party: opening balance, lines with running balance, totals. `found` is false when no counted
   document carries that party name. */
async function statement(sb, side, { party, from, to }) {
  const { data, error } = await sb.rpc('acc_party_statement', { p_side: side, p_party: party, p_from: from || null, p_to: to || null });
  if (error) throw fromDb(error, 'The statement could not be loaded.');
  if (!data) throw new StatementError(500, 'The statement could not be loaded.');
  return { ...data, advances: await advances(sb, side, party, data.current_balance) };
}

const r2 = value => Math.round((Number(value) || 0) * 100) / 100;

/* Advances on account (v25 acc_party_advances): what posted, not reversed receipt or payment vouchers of this party
   have not allocated to a document. The statement itself is built from documents, so an advance is not one of its
   lines; it is shown beside it: the documents balance for all dates, less the advances, gives the net. Both sides use
   the same sign: a customer's advance is owed back to the customer, a supplier's advance is owed by the supplier.
   When the advances cannot be read the statement still loads and says so ({ available: false }), never a zero. */
async function advances(sb, side, party, documentsBalance) {
  const { data, error } = await sb.rpc('acc_party_advances', { p_side: side === 'customer' ? 'customer' : 'supplier', p_party: party || null });
  if (error || !data) {
    console.error('[accounting/statements] advances:', error && error.message);
    return { available: false };
  }
  const total = r2(data.total);
  return {
    available: true, total, vouchers: Array.isArray(data.vouchers) ? data.vouchers : [],
    documents_balance: r2(documentsBalance), net_balance: r2(r2(documentsBalance) - total),
  };
}

/* The parties of one side, most documents first. */
async function parties(sb, side, { q, page, size }) {
  const { data, error } = await sb.rpc('acc_statement_parties', { p_side: side, p_q: q || null, p_limit: size, p_offset: (page - 1) * size });
  if (error) throw fromDb(error, 'The party list could not be loaded.');
  if (!data) throw new StatementError(500, 'The party list could not be loaded.');
  return { ...data, page, page_size: size };
}

module.exports = { StatementError, statement, parties, advances };
