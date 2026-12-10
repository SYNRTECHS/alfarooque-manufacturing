'use strict';

/* Database side of the account statements (supabase/acc-schema-v16-statements-attachments.sql). Server-only: takes
   the service-role client. Read-only: both calls are stable database functions; nothing is written. */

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
  return data;
}

/* The parties of one side, most documents first. */
async function parties(sb, side, { q, page, size }) {
  const { data, error } = await sb.rpc('acc_statement_parties', { p_side: side, p_q: q || null, p_limit: size, p_offset: (page - 1) * size });
  if (error) throw fromDb(error, 'The party list could not be loaded.');
  if (!data) throw new StatementError(500, 'The party list could not be loaded.');
  return { ...data, page, page_size: size };
}

module.exports = { StatementError, statement, parties };
