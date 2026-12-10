'use strict';

/* SmartLife payment history, read-only.
   GET ?doc_type=invoice|bill&external_id=…   the payments of one imported document, oldest first
   GET ?view=payments|vouchers&from&to&q&kind&linked&page   the full history, newest first, 50 a page
   Needs View on Accounting. These rows are records of what SmartLife received and paid; they carry no posting. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/sourcePaymentStore');

const PAGE = 50;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const clean = v => String(v || '').replace(/[%,()*\\]/g, ' ').trim().slice(0, 80);

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const p = new URL(req.url).searchParams;
  try {
    if (p.get('external_id')) {
      const docType = p.get('doc_type');
      if (docType !== 'invoice' && docType !== 'bill') return json({ error: 'Unknown document type.' }, 400);
      const rows = await store.historyOf(sb, docType, p.get('external_id'));
      const total = rows.reduce((s, r) => s + Math.round(Number(r.amount) * 10000), 0) / 10000;
      return json({ rows, total: total.toFixed(4) });
    }

    const view = p.get('view') === 'vouchers' ? 'vouchers' : 'payments';
    const page = Math.max(1, parseInt(p.get('page'), 10) || 1);
    const from = DATE.test(p.get('from') || '') ? p.get('from') : null, to = DATE.test(p.get('to') || '') ? p.get('to') : null;
    const q = clean(p.get('q'));
    const dateColumn = view === 'payments' ? 'payment_date' : 'voucher_date';
    const columns = view === 'payments'
      ? 'external_id,payment_kind,direction,doc_type,document_reference,document_external_id,link_method,voucher_external_id,payment_date,amount,voucher_number,payment_reference,party_name,payment_method,note,operation_type,created_by_name,revision'
      : 'external_id,voucher_kind,voucher_number,reference,voucher_date,amount,currency,party_account_name,cash_account_name,payment_method,operation_type,journal_entry_id,cost_center,notes,created_by_name,doc_type,document_external_id,allocates_document,revision';
    let query = sb.from(view === 'payments' ? 'acc_source_payments' : 'acc_source_vouchers').select(columns, { count: 'exact' });
    if (from) query = query.gte(dateColumn, `${from}T00:00:00`);
    if (to) query = query.lte(dateColumn, `${to}T23:59:59`);
    const kind = p.get('kind');
    if (view === 'payments' && ['received', 'sent', 'returned'].includes(kind)) query = query.eq('payment_kind', kind);
    if (view === 'vouchers' && ['receipt', 'payment'].includes(kind)) query = query.eq('voucher_kind', kind);
    if (p.get('linked') === 'no') query = query.is('document_external_id', null);
    if (p.get('linked') === 'yes') query = query.not('document_external_id', 'is', null);
    if (q) {
      query = view === 'payments'
        ? query.or(`party_name.ilike.%${q}%,document_reference.ilike.%${q}%,payment_reference.ilike.%${q}%,voucher_number.eq.${q}`)
        : query.or(`party_account_name.ilike.%${q}%,cash_account_name.ilike.%${q}%,notes.ilike.%${q}%,voucher_number.eq.${q},reference.eq.${q}`);
    }
    const { data, error, count } = await query.order(dateColumn, { ascending: false }).order('external_id', { ascending: false }).range((page - 1) * PAGE, page * PAGE - 1);
    if (error) { console.error('[accounting/source-payments] list:', error.message); return json({ error: 'Payment history could not be loaded.' }, 500); }
    return json({ view, rows: data, page, page_size: PAGE, total_rows: count ?? 0 });
  } catch (error) {
    if (error instanceof store.ImportError) return json({ error: error.message }, error.status);
    console.error('[accounting/source-payments] unexpected:', error && error.message);
    return json({ error: 'Payment history could not be loaded.' }, 500);
  }
}
