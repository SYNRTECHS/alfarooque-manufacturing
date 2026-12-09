'use strict';

/* One register per document type over public.acc_document_register (supabase/acc-schema-v06-document-register.sql):
   native Alfarooque documents and imported SmartLife history in a single list. Filtering, sorting and paging all run
   in the database, so page 3 of a search is page 3 of the combined result, not of one source.

   Rows are identified by doc_key ('native:<uuid>' / 'smartlife:<external_id>'), never by number: an imported and a
   native document may carry the same number. */

const DOC_TYPES = Object.freeze({ sale: 'sale', purchase: 'purchase' });
const SOURCES = Object.freeze(['native', 'smartlife']);
const STATUSES = Object.freeze(['Draft', 'Posted', 'Unpaid', 'Partially Paid', 'Paid', 'Reversed']);
const SORTS = Object.freeze({ date: 'doc_date', number: 'number', party: 'party', total: 'total_amount', status: 'status' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/* Validates and normalises the query string. Unknown values are dropped rather than passed to the database. */
function parseRegisterQuery(searchParams) {
  const get = key => (searchParams.get(key) || '').trim();
  const page = Math.max(1, parseInt(get('page') || '1', 10) || 1);
  const pageSize = Math.min(500, Math.max(1, parseInt(get('pageSize') || '25', 10) || 25));
  const sort = SORTS[get('sort')] ? get('sort') : 'date';
  const dir = get('dir') === 'asc' ? 'asc' : 'desc';
  /* PostgREST or() syntax uses , ( ) and the ilike wildcard %; strip them so a search cannot change the filter. */
  const search = get('search').replace(/[%,()*\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  const source = SOURCES.includes(get('source')) ? get('source') : '';
  const status = STATUSES.includes(get('status')) ? get('status') : '';
  const dateFrom = DATE_RE.test(get('dateFrom')) ? get('dateFrom') : '';
  const dateTo = DATE_RE.test(get('dateTo')) ? get('dateTo') : '';
  const inTotals = get('inTotals') === 'yes' ? true : get('inTotals') === 'no' ? false : null;
  return { page, pageSize, sort, dir, search, source, status, dateFrom, dateTo, inTotals };
}

function applyFilters(query, docType, q) {
  query = query.eq('doc_type', docType);
  if (q.source) query = query.eq('source', q.source);
  if (q.status) query = query.eq('status', q.status);
  if (q.dateFrom) query = query.gte('doc_date', q.dateFrom);
  if (q.dateTo) query = query.lte('doc_date', q.dateTo);
  if (q.inTotals !== null) query = query.eq('in_totals', q.inTotals);
  if (q.search) query = query.ilike('search_text', `%${q.search.toLowerCase()}%`);
  return query;
}

async function listRegister(sb, docType, q) {
  if (!DOC_TYPES[docType]) throw new Error('Unknown document type.');
  let query = applyFilters(sb.from('acc_document_register').select('*', { count: 'exact' }), docType, q);
  query = query.order(SORTS[q.sort], { ascending: q.dir === 'asc', nullsFirst: false })
    .order('doc_key', { ascending: true })
    .range((q.page - 1) * q.pageSize, q.page * q.pageSize - 1);
  const { data, error, count } = await query;
  if (error) throw error;
  return { documents: (data || []).map(withLinks), total: count || 0, page: q.page, pageSize: q.pageSize };
}

/* Where each row opens. Native documents keep their existing detail pages; imported ones open the SmartLife document
   view (the same record the print/PDF uses). Both are keyed by id, never by number. */
function withLinks(row) {
  const sale = row.doc_type === 'sale';
  const href = row.source === 'native'
    ? `/${sale ? 'invoices' : 'bills'}/${row.native_id}`
    : `/smartlife/${sale ? 'sales-invoices' : 'purchases'}/${encodeURIComponent(row.external_id)}/print`;
  return { ...row, href };
}

module.exports = { DOC_TYPES, SOURCES, STATUSES, SORTS, parseRegisterQuery, applyFilters, listRegister, withLinks };
