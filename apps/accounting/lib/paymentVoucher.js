'use strict';

/* Receipt and payment vouchers: the printable record of one row of acc_payments, for a native payment and for a
   settlement of an imported SmartLife document alike.

   A voucher is read-only. Everything on it is read from what was posted: the payment row, its allocations, the
   documents those allocations name, the journal entry and the user who recorded it. Nothing is computed that the
   database does not already hold, except
     - the amount in words (the same two-decimal figure, spelled out), and
     - the open amount of each document after this voucher, which is the document's amount owed minus the allocations
       in force up to and including this voucher, in the order they were recorded.
   The page, the print and the PDF all render the answer of loadVoucher, so they cannot show different data.

   Money received (payment_type 'receipt') prints as a receipt voucher, money paid ('payment') as a payment voucher:
     customer receipt, supplier credit received back          -> receipt voucher
     supplier payment, customer credit paid out / refund      -> payment voucher
   A credit moved between two documents (purpose 'credit_applied') moves no money and has no journal entry, so it has
   no voucher.

   scope names the document the request came through, which decides the permission module in the route:
     'invoice' | 'bill'                 a native document (acc_invoices / acc_bills), id = its uuid
     'source-invoice' | 'source-bill'   an imported SmartLife document, id = its external id
   The voucher is served only when the payment has an allocation to exactly that document. */

const { DocumentError, call } = require('./nativeDocuments');
const { amountInWords } = require('./amountInWords');
const { amountInWordsAr } = require('./amountInWordsAr');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCOPES = Object.freeze({
  invoice: { side: 'invoice', source: false },
  bill: { side: 'bill', source: false },
  'source-invoice': { side: 'invoice', source: true },
  'source-bill': { side: 'bill', source: true },
});
const SOURCE_TYPES = Object.freeze({ invoice: 'sales_invoice', bill: 'purchase_invoice' });
const SIDE_OF_SOURCE = Object.freeze({ sales_invoice: 'invoice', purchase_invoice: 'bill' });

/* What the voucher is, in both languages. */
const KIND_TEXT = Object.freeze({
  customer_receipt: { en: 'Received from the customer against a sales invoice', ar: 'مقبوض من العميل مقابل فاتورة مبيعات' },
  supplier_payment: { en: 'Paid to the supplier against a purchase invoice', ar: 'مدفوع للمورد مقابل فاتورة مشتريات' },
  customer_refund: { en: 'Customer credit paid out', ar: 'صرف رصيد دائن للعميل' },
  supplier_refund: { en: 'Supplier credit received back', ar: 'استلام رصيد دائن من المورد' },
});
const TITLES = Object.freeze({
  receipt: { en: 'Receipt Voucher', ar: 'سند قبض' },
  payment: { en: 'Payment Voucher', ar: 'سند صرف' },
});

const notFound = () => new DocumentError(404, 'NOT_FOUND', 'This voucher does not exist for this document.');
const serverError = (what, error) => {
  console.error(`[payment-voucher] ${what} failed:`, error && error.message);
  return new DocumentError(500, 'SERVER_ERROR', 'Could not complete the request.');
};

/* Exact two-decimal arithmetic in halalas. */
const toH = value => Math.round((Number(value) || 0) * 100);
const fromH = h => ((h === 0 ? 0 : h) / 100).toFixed(2);
const dateOnly = value => (value ? String(value).slice(0, 10) : null);

function voucherKind(side, purpose) {
  if (purpose === 'refund') return side === 'invoice' ? 'customer_refund' : 'supplier_refund';
  return side === 'invoice' ? 'customer_receipt' : 'supplier_payment';
}

/* Pure. One document line of the voucher.
   target:  { source: 'native' | 'smartlife', doc_type: 'invoice' | 'bill', id, number, date, total, owed }
            owed is what the document asks for before anything recorded here: total + notes for a native document,
            SmartLife's own balance for an imported one.
   amount:  this voucher's signed allocation to the document (positive lowers what is open, negative is a credit paid
            out or received back).
   history: every allocation to the document in the order it was recorded, [{ payment_id, amount, reversed }]. */
function allocationLine(paymentId, target, amount, history) {
  const rows = Array.isArray(history) ? history : [];
  const position = rows.findIndex(row => row.payment_id === paymentId);
  const upTo = position < 0 ? rows : rows.slice(0, position + 1);
  const inForce = list => list.filter(row => !row.reversed).reduce((sum, row) => sum + toH(row.amount), 0);
  const owedH = toH(target.owed);
  const signed = toH(amount);
  return {
    source: target.source, doc_type: target.doc_type, id: target.id, number: target.number || null, date: dateOnly(target.date),
    total_amount: fromH(toH(target.total)),
    /* The money this voucher put against the document, as printed (never negative). */
    allocated: fromH(Math.abs(signed)),
    /* lowers_open: a receipt or payment. lowers_credit: a credit paid out or received back. */
    effect: signed < 0 ? 'lowers_credit' : 'lowers_open',
    /* Signed: above zero is still owed, below zero is a credit. A reversed voucher counts for nothing. */
    open_after: fromH(owedH - inForce(upTo)),
    open_now: fromH(owedH - inForce(rows)),
    later_settlements: position >= 0 && rows.slice(position + 1).some(row => !row.reversed),
  };
}

/* Pure. The voucher as the API answers it and as the page prints it.
   input: { payment, side, lines: [allocationLine()], recordedBy, account, journal, reversalJournal } */
function buildVoucher({ payment, side, lines = [], recordedBy = null, account = null, journal = null, reversalJournal = null }) {
  if (!payment || !payment.id) throw notFound();
  if (payment.purpose === 'credit_applied') {
    throw new DocumentError(409, 'NO_VOUCHER', 'No money moved for this entry: a credit was moved from one document to another, so it has no voucher.');
  }
  const type = payment.payment_type === 'receipt' ? 'receipt' : 'payment';
  const kind = voucherKind(side, payment.purpose);
  const currency = payment.currency || 'SAR';
  const amountH = toH(payment.amount);
  const amount = fromH(amountH);
  const reversed = !!payment.reversed_at;
  const method = payment.account_key === 'cash' || payment.account_key === 'bank' ? payment.account_key : null;
  return {
    id: payment.id,
    number: payment.payment_number || null,
    type, kind,
    title: TITLES[type],
    description: KIND_TEXT[kind],
    date: dateOnly(payment.payment_date),
    currency, amount,
    /* Spelled out for riyals only: no other currency has its words here. */
    amount_in_words: currency === 'SAR' ? { en: amountInWords(amount), ar: amountInWordsAr(amount) } : null,
    party: { role: side === 'invoice' ? 'customer' : 'supplier', name: payment.party_name || null },
    method,
    /* The cash or bank account the journal entry posted to. Null when the entry or the account cannot be read. */
    account: account ? { code: account.account_code || null, name: account.name || null, name_ar: account.name_ar || null } : null,
    reference: payment.reference || null,
    note: payment.notes || null,
    recorded_by: recordedBy ? { name: recordedBy.full_name || recordedBy.email || null } : null,
    recorded_at: payment.created_at || null,
    journal: journal ? { number: journal.journal_number || null, date: dateOnly(journal.entry_date) } : null,
    reversed,
    reversal: reversed ? {
      at: payment.reversed_at,
      /* The date the reversal was posted to the ledger; the day of reversed_at when that entry cannot be read. */
      date: dateOnly((reversalJournal && reversalJournal.entry_date) || payment.reversed_at),
      reason: payment.reversal_reason || null,
      journal_number: (reversalJournal && reversalJournal.journal_number) || null,
    } : null,
    allocations: lines,
    allocated_total: fromH(lines.reduce((sum, line) => sum + toH(line.allocated), 0)),
  };
}

/* ---------------------------------------------------------------- reading */

async function rows(query, what) {
  const { data, error } = await query;
  if (error) throw serverError(what, error);
  return data || [];
}
const firstRow = async (query, what) => (await rows(query, what))[0] || null;

/* An imported document and every settlement recorded here for it, oldest first (the database's own order). */
async function sourceTarget(sb, side, externalId) {
  const state = await call(sb, 'acc_source_settlement_info', { p_doc_type: side, p_external_id: externalId });
  if (!state) throw notFound();
  return {
    target: { source: 'smartlife', doc_type: side, id: state.external_id, number: state.reference || state.external_id, date: state.record_date,
      total: state.total_amount, owed: state.source_balance_amount },
    history: (state.settlements || []).map(row => ({ payment_id: row.id, amount: row.allocated, reversed: !!row.reversed_at })),
  };
}

/* A native document and every allocation to it, in the order the payments were recorded. */
async function nativeTarget(sb, side, id) {
  const invoice = side === 'invoice';
  const column = invoice ? 'invoice_id' : 'bill_id';
  const doc = await firstRow(sb.from(invoice ? 'acc_invoices' : 'acc_bills').select('*').eq('id', id).limit(1), 'document');
  if (!doc) throw notFound();
  const allocations = await rows(sb.from('acc_payment_allocations').select('payment_id,amount').eq(column, id), 'allocations');
  const ids = [...new Set(allocations.map(row => row.payment_id))];
  const payments = ids.length
    ? await rows(sb.from('acc_payments').select('id,payment_number,created_at,reversed_at').in('id', ids).order('created_at').order('payment_number'), 'payments')
    : [];
  const history = [];
  for (const payment of payments) {
    for (const row of allocations.filter(a => a.payment_id === payment.id)) history.push({ payment_id: payment.id, amount: row.amount, reversed: !!payment.reversed_at });
  }
  return {
    target: { source: 'native', doc_type: side, id: doc.id, number: invoice ? doc.invoice_number : doc.bill_number, date: invoice ? doc.invoice_date : doc.bill_date,
      total: doc.total_amount, owed: toH(doc.total_amount) / 100 + toH(doc.adjusted_total) / 100 },
    history,
  };
}

/* The cash or bank account of the payment's own journal entry: the debit line when money came in, the credit line
   when it went out (the entry has exactly these two sides). Null when it cannot be told. */
async function postedAccount(sb, payment) {
  if (!payment.journal_entry_id) return null;
  const lines = await rows(sb.from('acc_journal_lines').select('account_id,debit,credit').eq('entry_id', payment.journal_entry_id), 'journal lines');
  const moneyIn = payment.payment_type === 'receipt';
  const cash = lines.filter(line => (moneyIn ? toH(line.debit) > 0 : toH(line.credit) > 0));
  if (cash.length !== 1) return null;
  return firstRow(sb.from('acc_chart_of_accounts').select('account_code,name,name_ar').eq('id', cash[0].account_id).limit(1), 'account');
}

async function loadVoucher(sb, scope, documentId, paymentId) {
  const cfg = SCOPES[scope];
  if (!cfg) throw new DocumentError(400, 'INVALID_PAYMENT_TARGET', 'Unknown document for this payment.');
  const docId = String(documentId ?? '').trim();
  if (!docId || docId.length > 200 || !UUID.test(String(paymentId || ''))) throw notFound();
  if (!cfg.source && !UUID.test(docId)) throw notFound();

  const payment = await firstRow(sb.from('acc_payments')
    .select('id,payment_number,payment_type,purpose,payment_date,amount,currency,account_key,reference,notes,party_name,created_by,created_at,journal_entry_id,reversed_at,reversal_reason,reversal_entry_id')
    .eq('id', paymentId).limit(1), 'payment');
  if (!payment) throw notFound();
  const allocations = await rows(sb.from('acc_payment_allocations').select('invoice_id,bill_id,source_record_type,source_external_id,amount,created_at')
    .eq('payment_id', paymentId).order('created_at'), 'allocations');
  /* Only through the document it settles: the same payment asked for through another document, or through the other
     module, does not exist as far as the caller can tell. */
  const owns = allocations.some(row => (cfg.source
    ? row.source_record_type === SOURCE_TYPES[cfg.side] && row.source_external_id === docId
    : (cfg.side === 'invoice' ? row.invoice_id : row.bill_id) === docId));
  if (!owns) throw notFound();
  if (payment.purpose === 'credit_applied') return buildVoucher({ payment, side: cfg.side });   // refuses with NO_VOUCHER

  const lines = [];
  for (const row of allocations) {
    let found;
    if (row.source_external_id) found = await sourceTarget(sb, SIDE_OF_SOURCE[row.source_record_type] || cfg.side, row.source_external_id);
    else if (row.invoice_id) found = await nativeTarget(sb, 'invoice', row.invoice_id);
    else if (row.bill_id) found = await nativeTarget(sb, 'bill', row.bill_id);
    else continue;
    lines.push(allocationLine(payment.id, found.target, row.amount, found.history));
  }

  const entryIds = [payment.journal_entry_id, payment.reversal_entry_id].filter(Boolean);
  const [recordedBy, account, entries] = await Promise.all([
    payment.created_by ? firstRow(sb.from('platform_users').select('id,full_name,email').eq('id', payment.created_by).limit(1), 'user') : null,
    postedAccount(sb, payment),
    entryIds.length ? rows(sb.from('acc_journal_entries').select('id,journal_number,entry_date').in('id', entryIds), 'journal entries') : [],
  ]);
  return buildVoucher({
    payment, side: cfg.side, lines, recordedBy, account,
    journal: entries.find(entry => entry.id === payment.journal_entry_id) || null,
    reversalJournal: entries.find(entry => entry.id === payment.reversal_entry_id) || null,
  });
}

/* Where the voucher opens as a page, and the API it reads. Used by the PDF route and by the links in the screens. */
function voucherPaths(scope, documentId, paymentId) {
  const cfg = SCOPES[scope];
  if (!cfg) return null;
  const doc = encodeURIComponent(String(documentId));
  const pay = encodeURIComponent(String(paymentId));
  const base = cfg.source
    ? `/smartlife/${cfg.side === 'invoice' ? 'sales-invoices' : 'purchases'}/${doc}/settlements/${pay}/voucher`
    : `/${cfg.side === 'invoice' ? 'invoices' : 'bills'}/${doc}/payments/${pay}/voucher`;
  return { page: base, api: `/api${base}`, pdf: `/api${base}/pdf` };
}

module.exports = { SCOPES, TITLES, KIND_TEXT, voucherKind, allocationLine, buildVoucher, loadVoucher, voucherPaths, nativeTarget, sourceTarget };
