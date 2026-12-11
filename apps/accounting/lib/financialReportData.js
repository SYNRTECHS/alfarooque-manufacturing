'use strict';

/* Purchases and Sales Invoices are local-first (erp_financial_source_records,
   kept current by the existing canonical Sync job). VAT Report and the
   Financial Reports hub used to call readAllSmartLife() directly for these
   same two resources on every page load — a live, up-to-20-page SmartERP
   walk that duplicated data already sitting in Postgres. That live call
   existed specifically because the local snapshot could disagree with a
   separate live Dashboard read; now that Purchases/Sales Invoices pages
   themselves also read this same table, everything already agrees by
   construction, so the duplicate live fetch is removed here too — raw_payload
   is the exact original SmartERP record, so callers mapping over
   `.records` need no changes. */
async function readLocalFinancialRecords(sb, recordType) {
  /* PostgREST caps an unranged select at its default row limit (1,000) —
     without an explicit .range() a table with more rows than that (e.g.
     1,987 purchases) would silently truncate. Walk in pages until a
     short page signals the end, same stop condition used elsewhere in
     this codebase for paginated SmartERP reads. */
  const pageSize = 1000;
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await sb.from('erp_financial_source_records')
      .select('external_id, raw_payload')
      .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType)
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  /* Settlements recorded here against imported documents (v19) lower what is still open, exactly as the register
     shows it. Only the copy handed to the reports changes: the stored SmartLife record is never written, and a document
     nobody settled here is returned as the very object that was read. Totals and VAT are not touched. */
  const settled = settlementsByExternalId(await readSourceSettlements(sb), recordType);
  const records = rows.map(row => {
    const hit = settled.get(String(row.external_id));
    return hit ? netRawPayload(row.raw_payload, hit) : row.raw_payload;
  });
  return { records };
}

/* ---- settlements of imported documents recorded here (supabase/acc-schema-v19-source-settlements.sql) ----
   One truth for "what is still open": the register shows an imported document's balance as SmartLife's balance less
   the live settlements recorded here, so receivables and payables on the dashboard and in the Reports hub must use
   the same figure. acc_source_settlement_summary holds one row per imported document with live settlements.
   A settlement is not revenue: only paid and balance move, never the document's total or VAT. */
async function readSourceSettlements(sb) {
  const pageSize = 1000;
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await sb.from('acc_source_settlement_summary')
      .select('record_type, external_id, source_reference, party_name, record_date, total_amount, source_paid_amount, source_balance_amount, settled_amount')
      .order('record_type', { ascending: true }).order('external_id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) {
      /* Before v19 is applied the view does not exist and nothing can have been settled here. */
      if (/acc_source_settlement_summary/.test(String(error.message || '')) && /does not exist|schema cache/i.test(String(error.message || ''))) return [];
      throw error;
    }
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows.filter(row => Number(row.settled_amount) !== 0);
}

function settlementsByExternalId(settlements, recordType) {
  return new Map((settlements || []).filter(s => s.record_type === recordType).map(s => [String(s.external_id), s]));
}

/* A copy of one raw SmartLife record with paid and balance net of what was settled here, by the register's own
   arithmetic: the stored SmartLife paid and balance (two decimals) plus / less the settlements. normalizeFinancialDocument
   reads paid_amount / balance_amount first, so the copy needs no other change. */
const nettedRecords = new WeakSet();
function netRawPayload(record, summary) {
  const settled = roundMoney(summary.settled_amount);
  const copy = { ...record, paid_amount: roundMoney(roundMoney(summary.source_paid_amount) + settled),
    balance_amount: roundMoney(roundMoney(summary.source_balance_amount) - settled), native_settled_amount: settled };
  nettedRecords.add(copy);
  return copy;
}

/* The dashboard reads imported rows itself (record_type, party_name, record_date, total_amount, paid_amount,
   balance_amount, source_reference, currency) and hands them to beforeCutover(). Those rows carry no id, so a settled
   document is found by everything the row does carry; two rows equal in all of it are interchangeable for every total.
   A row that carries external_id is matched by it. Pure: returns the same array when nothing was settled. */
const SEP = String.fromCharCode(1);
const fixed2 = value => roundMoney(value).toFixed(2);
const sourceRowSignature = (recordType, reference, date, party, total, paid, balance) =>
  [recordType, reference ?? '', dateKey(date) ?? '', party ?? '', fixed2(total), fixed2(paid), fixed2(balance)].join(SEP);
const isImportedSourceRow = row => !!row && typeof row === 'object' && row.source !== 'native' && !nettedRecords.has(row)
  && (row.record_type === 'sales_invoice' || row.record_type === 'purchase_invoice') && row.balance_amount !== undefined;

function applySourceSettlements(rows, settlements) {
  if (!Array.isArray(rows) || !rows.length || !settlements || !settlements.length) return rows;
  const byId = new Map(); const bySignature = new Map();
  rows.forEach((row, index) => {
    if (!isImportedSourceRow(row)) return;
    if (row.external_id !== undefined && row.external_id !== null) { byId.set(row.record_type + SEP + row.external_id, index); return; }
    const key = sourceRowSignature(row.record_type, row.source_reference, row.record_date, row.party_name, row.total_amount, row.paid_amount, row.balance_amount);
    if (!bySignature.has(key)) bySignature.set(key, []);
    bySignature.get(key).push(index);
  });
  if (!byId.size && !bySignature.size) return rows;
  let out = rows;
  for (const s of settlements) {
    let index = byId.get(s.record_type + SEP + s.external_id);
    if (index === undefined) {
      const queue = bySignature.get(sourceRowSignature(s.record_type, s.source_reference, s.record_date, s.party_name, s.total_amount, s.source_paid_amount, s.source_balance_amount));
      index = queue && queue.length ? queue.shift() : undefined;
    }
    if (index === undefined) continue;      // the document is outside the rows asked for (another period)
    const row = rows[index]; const settled = roundMoney(s.settled_amount);
    const copy = { ...row, paid_amount: roundMoney(Number(row.paid_amount) + settled), balance_amount: roundMoney(Number(row.balance_amount) - settled) };
    nettedRecords.add(copy);
    if (out === rows) out = rows.slice();
    out[index] = copy;
  }
  return out;
}

/* The latest settlements read, for beforeCutover() (synchronous, called right after readCutoverDate() in the same
   request). `failed` is set when they could not be read: imported rows are then refused rather than shown un-netted. */
let latestSettlements = { rows: [], failed: null };

/* Real Period-Balance activity for Trial Balance's two control-account
   roots (10201 "العملاء ( رئيسي )" / Customers, and 20301 "الدائنون
   المحليون" / Suppliers-Creditors). This is a genuine, verifiable
   transactional fact — the sum of real, already-synced sales/purchase
   invoice totals dated within [from,to] — not an invented figure.
   IMPORTANT LIMITATION, kept honest rather than glossed over: SmartERP's
   sales/purchase invoice records carry a free-text customer/supplier NAME,
   not a link to a specific individual sub-account under 10201/20301 (there
   is no field tying e.g. "شركه المصمم الحديث للمقاولات" to account number
   1020100001) — so this total is only mathematically sound at the ROOT
   account level (all invoices in range necessarily move the Customers/
   Suppliers control account in aggregate), never attributable to one
   individual child account. Every other account, and every child under
   these two roots, has no real transactional source and stays "N/A".
   "Beginning of period" (the running balance AS OF `from`) is NOT
   computed anywhere in this file even for these two roots: that requires
   knowing when each invoice was actually PAID, which this data does not
   carry (only the invoice's current outstanding balance right now, not a
   history of balance-over-time) — so it would be a real number computed
   from a comparison that can't actually answer the question asked of it,
   which is indistinguishable from fabrication. Left "N/A" everywhere. */
async function computePeriodActivity(sb, from, to) {
  if (!from || !to) return null;
  const sumInRange = async (recordType) => {
    const { data, error } = await sb.from('erp_financial_source_records')
      .select('total_amount')
      .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType)
      .gte('record_date', from).lte('record_date', to);
    if (error) throw error;
    return roundMoney((data || []).reduce((sum, row) => sum + (Number(row.total_amount) || 0), 0));
  };
  const [customerDebit, supplierCredit] = await Promise.all([
    sumInRange('sales_invoice'), sumInRange('purchase_invoice'),
  ]);
  return { customerDebit, supplierCredit };
}

function first(record, keys) {
  for (const key of keys) {
    const value = record?.[key];
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function dateKey(value) {
  if (!value) return null;
  const match = String(value).match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : null;
}

function normalizeFinancialDocument(resource, record) {
  const total = roundMoney(first(record, ['grand_total', 'total_amount', 'total', 'net_total', 'amount']));
  const paid = roundMoney(first(record, ['paid_amount', 'amount_paid', 'paid', 'payment_total']));
  const balanceValue = first(record, ['balance_amount', 'remaining_balance', 'balance', 'due_amount']);
  return {
    id: String(first(record, ['id', 'invoice_id', 'uuid', 'reference_no', 'number', 'invoice_number', 'reference']) || ''),
    reference: String(first(record, ['reference_no', 'invoice_number', 'number', 'reference', 'code']) || ''),
    date: dateKey(first(record, ['invoice_date', 'date', 'created_at'])),
    party: String(first(record, resource === 'purchases'
      ? ['supplier', 'supplier_name', 'party_name']
      : ['customer', 'customer_name', 'party_name']) || ''),
    subtotal: roundMoney(first(record, ['subtotal', 'sub_total', 'net_amount', 'total'])),
    vat: roundMoney(first(record, ['total_tax', 'vat_amount', 'tax_amount', 'vat', 'tax'])),
    total,
    paid,
    balance: balanceValue == null ? roundMoney(Math.max(total - paid, 0)) : roundMoney(balanceValue),
    currency: String(first(record, ['currency', 'currency_code']) || 'SAR'),
  };
}

function matchesPeriod(value, month = 'all', year = 'all') {
  const date = dateKey(value);
  if (!date) return month === 'all' && year === 'all';
  const [recordYear, recordMonth] = date.split('-');
  if (year !== 'all' && recordYear !== String(year)) return false;
  if (month !== 'all' && Number(recordMonth) !== Number(month)) return false;
  return true;
}

/* Custom From/To range — local calendar-date semantics (dateKey already
   extracts the plain YYYY-MM-DD prefix, never converted through
   toISOString()/UTC, so a date typed as 17/08/2026 means that exact Saudi
   calendar day, inclusive on both ends). Takes priority over month/year
   when either bound is set, so the two controls never silently conflict. */
function matchesRange(value, from, to) {
  const date = dateKey(value);
  if (!date) return false;
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}

function periodLabel(month = 'all', year = 'all') {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  if (month === 'all' && year === 'all') return 'All available dates';
  if (month === 'all') return String(year);
  const name = months[Number(month) - 1] || `Month ${month}`;
  return year === 'all' ? `${name} · all years` : `${name} ${year}`;
}

function buildVatReport(salesRecords, purchaseRecords, month = 'all', year = 'all', from = '', to = '') {
  const useRange = !!(from || to);
  const matches = r => useRange ? matchesRange(r.date, from, to) : matchesPeriod(r.date, month, year);
  const sales = (salesRecords || []).map(r => normalizeFinancialDocument('sales-invoices', r)).filter(matches);
  const purchases = (purchaseRecords || []).map(r => normalizeFinancialDocument('purchases', r)).filter(matches);
  const rows = [
    ...sales.map(r => ({ ...r, type: 'Sale', vatDirection: 'Output VAT' })),
    ...purchases.map(r => ({ ...r, type: 'Purchase', vatDirection: 'Input VAT' })),
  ].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || String(b.id).localeCompare(String(a.id)));
  const sum = (items, key) => roundMoney(items.reduce((total, row) => total + (Number(row[key]) || 0), 0));
  const salesVat = sum(sales, 'vat');
  const purchaseVat = sum(purchases, 'vat');
  const rangeLabel = from && to ? `${from} → ${to}` : from ? `From ${from}` : to ? `Until ${to}` : null;
  return {
    period: { month, year, from, to, label: useRange ? rangeLabel : periodLabel(month, year) },
    summary: {
      sales: sum(sales, 'total'),
      salesVat,
      purchases: sum(purchases, 'total'),
      purchaseVat,
      netVat: roundMoney(salesVat - purchaseVat),
      salesCount: sales.length,
      purchaseCount: purchases.length,
    },
    rows,
    availableYears: [...new Set(rows.map(r => r.date?.slice(0, 4)).filter(Boolean))].sort((a, b) => b.localeCompare(a)),
  };
}

/* Cutover rule (docs/accounting-native-migration.md): until an admin sets acc_settings.cutover_date, totals come from SmartLife
   only and native documents count nowhere. Once it is set, imported SmartLife documents dated BEFORE the cutover and native
   posted documents dated ON/AFTER it make up the totals, so one real-world document is never counted from both systems.
   A reversed native document contributes its original on its own date and a negative credit-note row on the reversal date. */
async function readCutoverDate(sb) {
  const { data } = await sb.from('acc_settings').select('cutover_date').limit(1).maybeSingle();
  /* Every screen that applies the cutover rule reads the date first, so this is also where the settlements of
     imported documents are refreshed for beforeCutover(). A failed read never changes the date returned. */
  try { latestSettlements = { rows: await readSourceSettlements(sb), failed: null }; }
  catch (error) { latestSettlements = { rows: [], failed: error || new Error('settlements unavailable') }; }
  return dateKey(data?.cutover_date) || null;
}

async function readNativeFinancialDocuments(sb, kind, cutoverDate) {
  if (!cutoverDate) return [];
  const isInvoice = kind === 'invoice';
  const table = isInvoice ? 'acc_invoices' : 'acc_bills';
  const dateCol = isInvoice ? 'invoice_date' : 'bill_date';
  /* posted_at is set only by acc_post_invoice/acc_post_bill, so rows written by the pre-v05 app (status Sent/Paid, no journal)
     never enter the totals. */
  const { data, error } = await sb.from(table).select('*')
    .in('status', ['Posted', 'Partially Paid', 'Paid', 'Reversed']).not('posted_at', 'is', null).gte(dateCol, cutoverDate);
  if (error) throw error;
  const out = [];
  for (const doc of data || []) {
    const party = isInvoice ? doc.customer_name : doc.vendor_name;
    const base = {
      id: doc.id, reference_no: isInvoice ? doc.invoice_number : doc.bill_number, date: doc[dateCol],
      [isInvoice ? 'customer' : 'supplier']: party, subtotal: doc.subtotal, total_tax: doc.tax_amount, grand_total: doc.total_amount,
      paid_amount: doc.status === 'Reversed' ? 0 : doc.paid_amount, currency: doc.currency || 'SAR', source: 'native',
    };
    // Amount owed after credit/debit notes (v12); adjusted_total is 0 (or absent before v12) for a document without notes.
    base.balance_amount = doc.status === 'Reversed' ? 0 : roundMoney(Number(doc.total_amount) + Number(doc.adjusted_total || 0) - Number(doc.paid_amount || 0));
    out.push(base);
    if (doc.status === 'Reversed') {
      out.push({ ...base, id: `${doc.id}:reversal`, reference_no: doc.credit_note_number || `${base.reference_no} reversal`,
        date: dateKey(doc.reversed_at), subtotal: -Number(doc.subtotal), total_tax: -Number(doc.tax_amount), grand_total: -Number(doc.total_amount),
        paid_amount: 0, balance_amount: 0 });
    }
  }
  return out.concat(await readAdjustmentNoteRows(sb, isInvoice, data || []));
}

/* Credit and debit notes (v12) on the counted native documents: one row per note on its own date, negative for a credit
   note and positive for a debit note, so sales, purchases and VAT for a period include them where they were issued. A
   note on a document outside the totals (before the cutover) stays outside with it. Before v12 the table does not
   exist and there are no notes. */
async function readAdjustmentNoteRows(sb, isInvoice, docs) {
  const counted = new Map(docs.filter(d => d.status !== 'Reversed').map(d => [d.id, d]));
  if (!counted.size) return [];
  const parentCol = isInvoice ? 'invoice_id' : 'bill_id';
  const { data, error } = await sb.from('acc_adjustment_notes')
    .select(`id,${parentCol},note_type,note_number,note_date,subtotal,tax_amount,total_amount`)
    .eq('doc_type', isInvoice ? 'invoice' : 'bill'); // all notes of this kind, matched below (an id list would grow the URL)
  if (error) {
    if (/acc_adjustment_notes/.test(String(error.message || '')) && /does not exist|schema cache/i.test(String(error.message || ''))) return [];
    throw error;
  }
  return (data || []).filter(note => counted.has(note[parentCol])).map(note => {
    const doc = counted.get(note[parentCol]);
    const sign = note.note_type === 'credit' ? -1 : 1;
    return {
      id: `${note.id}:${note.note_type}_note`, reference_no: note.note_number, date: dateKey(note.note_date),
      [isInvoice ? 'customer' : 'supplier']: isInvoice ? doc.customer_name : doc.vendor_name,
      subtotal: sign * Number(note.subtotal), total_tax: sign * Number(note.tax_amount), grand_total: sign * Number(note.total_amount),
      paid_amount: 0, balance_amount: 0, currency: doc.currency || 'SAR', source: 'native', note_type: note.note_type,
    };
  });
}

/* Imported rows filtered by the cutover rule; `dateOf` reads the record date from either a raw payload or a source row. */
function beforeCutover(rows, cutoverDate, dateOf) {
  const kept = cutoverDate ? rows.filter(row => { const d = dateKey(dateOf(row)); return !d || d < cutoverDate; }) : rows;
  /* Imported source rows (the dashboard's) leave here net of the settlements recorded against them (v19). Raw records
     from readLocalFinancialRecords() are already net and pass through untouched. */
  if (!Array.isArray(kept) || !kept.some(isImportedSourceRow)) return kept;
  if (latestSettlements.failed) throw new Error('Settlements of imported documents could not be read; balances were not computed.');
  return applySourceSettlements(kept, latestSettlements.rows);
}

/* Native documents shaped like erp_financial_source_records rows, for screens that read that table (dashboard). */
function nativeAsSourceRows(nativeDocs, recordType) {
  return nativeDocs.map(doc => ({
    record_type: recordType, party_name: doc.customer || doc.supplier, record_date: doc.date, total_amount: Number(doc.grand_total),
    paid_amount: Number(doc.paid_amount) || 0, balance_amount: Number(doc.balance_amount) || 0, source_reference: doc.reference_no,
    currency: doc.currency, source: 'native',
  }));
}

module.exports = {
  first, roundMoney, dateKey, normalizeFinancialDocument, matchesPeriod, periodLabel, buildVatReport, readLocalFinancialRecords, computePeriodActivity,
  readCutoverDate, readNativeFinancialDocuments, beforeCutover, nativeAsSourceRows,
  readSourceSettlements, applySourceSettlements,
};
