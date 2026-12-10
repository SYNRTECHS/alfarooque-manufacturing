'use strict';

/* Customer and supplier account statements (supabase/acc-schema-v16-statements-attachments.sql): the parts that need
   no database and no server module, so the page, the API and the Excel export describe a line the same way.
   The figures themselves are computed in the database (acc_party_statement); nothing here changes an amount. */

const SIDES = {
  customer: { module: 'customers', api: '/api/smartlife/customers/statement', page: '/smartlife/customers/statement', list: '/smartlife/customers',
    title: ['Customer statement', 'كشف حساب عميل'], titlePlural: ['Customer statements', 'كشوف حسابات العملاء'], party: ['Customer', 'العميل'],
    balance: ['Balance (receivable)', 'الرصيد (مستحق لنا)'], file: 'customer-statement' },
  supplier: { module: 'suppliers', api: '/api/smartlife/suppliers/statement', page: '/smartlife/suppliers/statement', list: '/smartlife/suppliers',
    title: ['Supplier statement', 'كشف حساب مورد'], titlePlural: ['Supplier statements', 'كشوف حسابات الموردين'], party: ['Supplier', 'المورد'],
    balance: ['Balance (payable)', 'الرصيد (مستحق علينا)'], file: 'supplier-statement' },
};

const KIND_LABELS = {
  customer: {
    invoice: ['Sales invoice', 'فاتورة مبيعات'], return: ['Sales return', 'مرتجع مبيعات'], reversal: ['Invoice reversal', 'عكس فاتورة'],
    credit_note: ['Credit note', 'إشعار دائن'], debit_note: ['Debit note', 'إشعار مدين'], payment: ['Receipt', 'قبض'],
    refund: ['Refund to customer', 'استرداد للعميل'],
  },
  supplier: {
    bill: ['Purchase invoice', 'فاتورة مشتريات'], return: ['Purchase return', 'مرتجع مشتريات'], reversal: ['Bill reversal', 'عكس فاتورة مشتريات'],
    credit_note: ['Supplier credit note', 'إشعار دائن من المورد'], debit_note: ['Supplier debit note', 'إشعار مدين من المورد'], payment: ['Payment', 'دفعة'],
    refund: ['Refund from supplier', 'استرداد من المورد'],
  },
};

/* Whether a line raises the balance: a debit on a customer statement, a credit on a supplier statement. */
function raisesBalance(side, line) {
  return side === 'customer' ? Number(line.debit) > 0 : Number(line.credit) > 0;
}

/* [English, Arabic] label of a line. */
function kindLabel(side, line) {
  if (line.kind === 'credit_applied') {
    return raisesBalance(side, line) ? ['Credit moved to another document', 'رصيد دائن محوّل إلى مستند آخر'] : ['Credit applied from another document', 'رصيد دائن مطبّق من مستند آخر'];
  }
  if (line.kind === 'difference') {
    return raisesBalance(side, line)
      ? ['Payment history exceeds the amount settled on the document', 'سجل المدفوعات يزيد عن المبلغ المسدد في المستند']
      : ['Settled on the document, not in the payment history', 'مسدد في المستند وغير موجود في سجل المدفوعات'];
  }
  return (KIND_LABELS[side] && KIND_LABELS[side][line.kind]) || [String(line.kind || ''), String(line.kind || '')];
}

const SOURCE_LABELS = { native: ['Alfarooque', 'الفاروق'], smartlife: ['SmartLife', 'SmartLife'] };
function sourceLabel(source) { return SOURCE_LABELS[source] || [String(source || ''), String(source || '')]; }

/* Where a line's document opens. Null when the key is not one this app can open. */
function documentHref(side, docKey) {
  const key = String(docKey || '');
  const at = key.indexOf(':');
  if (at < 1) return null;
  const source = key.slice(0, at), id = key.slice(at + 1);
  if (!id) return null;
  if (source === 'native') return `${side === 'customer' ? '/invoices' : '/bills'}/${encodeURIComponent(id)}`;
  if (source === 'smartlife') return `${side === 'customer' ? '/smartlife/sales-invoices' : '/smartlife/purchases'}/${encodeURIComponent(id)}/print`;
  return null;
}

/* The attachments API of a line's document (components/DocumentAttachments.js). */
function attachmentsApi(side, docKey) {
  const key = String(docKey || '');
  const at = key.indexOf(':');
  if (at < 1 || !key.slice(at + 1)) return null;
  const source = key.slice(0, at), id = encodeURIComponent(key.slice(at + 1));
  if (source === 'native') return `${side === 'customer' ? '/api/invoices' : '/api/bills'}/${id}/attachments`;
  if (source === 'smartlife') return `${side === 'customer' ? '/api/smartlife/sales-invoices' : '/api/smartlife/purchases'}/${id}/attachments`;
  return null;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
function realDate(value) {
  if (!DATE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/* Reads ?party=&from=&to= . Returns { party, from, to } or { error } with a message for the user. */
function parseStatementQuery(params) {
  const get = k => (typeof params.get === 'function' ? params.get(k) : params[k]);
  const party = String(get('party') || '').trim();
  if (!party) return { error: 'Choose a party.' };
  if (party.length > 300) return { error: 'The party name is too long.' };
  const from = String(get('from') || '').trim() || null, to = String(get('to') || '').trim() || null;
  if ((from && !realDate(from)) || (to && !realDate(to))) return { error: 'Dates must be written as YYYY-MM-DD.' };
  if (from && to && from > to) return { error: 'The start date is after the end date.' };
  return { party, from, to };
}

const PARTY_PAGE = 20;
function parsePartiesQuery(params) {
  const get = k => (typeof params.get === 'function' ? params.get(k) : params[k]);
  const q = String(get('q') || '').trim().slice(0, 120);
  const page = Math.min(Math.max(parseInt(get('page'), 10) || 1, 1), 100000);
  const size = Math.min(Math.max(parseInt(get('page_size'), 10) || PARTY_PAGE, 1), 100);
  return { q, page, size };
}

function periodLabel(from, to, lang) {
  const ar = lang === 'ar';
  if (from && to) return `${from} → ${to}`;
  if (from) return ar ? `من ${from}` : `From ${from}`;
  if (to) return ar ? `حتى ${to}` : `Until ${to}`;
  return ar ? 'كل التواريخ' : 'All dates';
}

function money(value) {
  return Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/* What a statement covers and what it leaves out, said the same way on screen, in print and in Excel. */
const LIMITATION = [
  'This statement is built from documents and their payments: invoices, returns, credit and debit notes, payments, refunds and applied credits. SmartLife opening balances and manual ledger entries on the party account that are not tied to a document are not included, so no opening balance from SmartLife is shown.',
  'هذا الكشف مبني على المستندات ومدفوعاتها: الفواتير والمرتجعات والإشعارات الدائنة والمدينة والدفعات والاستردادات والأرصدة الدائنة المطبّقة. الأرصدة الافتتاحية في SmartLife والقيود اليدوية على حساب الطرف غير المرتبطة بمستند غير مشمولة، ولذلك لا يظهر رصيد افتتاحي من SmartLife.',
];

module.exports = { SIDES, KIND_LABELS, kindLabel, sourceLabel, raisesBalance, documentHref, attachmentsApi, parseStatementQuery, parsePartiesQuery,
  realDate, periodLabel, money, LIMITATION, PARTY_PAGE };
