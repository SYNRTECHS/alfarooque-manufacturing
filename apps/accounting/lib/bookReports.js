'use strict';

/* Financial reports of the books: the arithmetic. Pure functions over what the read-only functions of
   supabase/acc-schema-v23-native-reports.sql return; nothing here reads a database or rounds a posted figure.

   Two bases, decided in the database (acc_report_window) and only described here:
     native    the ledger kept in this app, its opening-balance entry included;
     combined  the imported SmartLife ledger before the cutover date + the native ledger from it, WITHOUT the
               opening-balance entry (that entry restates the imported balances: one or the other, never both).

   Amounts keep the ledger's four decimals. Sums are rounded to four decimals only to remove floating-point dust; the
   screen formats to two. A check that fails is reported with its difference, never adjusted. */

const { financialStatements } = require('./nativeStatements');

const n = v => Number(v) || 0;
const clean = v => (v === 0 ? 0 : v);                                   // -0 -> 0
const r4 = v => clean(Math.round(n(v) * 10000) / 10000);
const r2 = v => clean(Math.round((n(v) + Number.EPSILON) * 100) / 100);
const ZERO = 0.00005;
const isZero = v => Math.abs(n(v)) < ZERO;
const sum = (list, pick) => r4(list.reduce((s, x) => s + n(pick(x)), 0));

/* ---------------------------------------------------------------- what an entry is, in words */
const ENTRY_KINDS = {
  invoice: ['Sales invoice', 'فاتورة مبيعات'], invoice_reversal: ['Sales invoice reversed', 'عكس فاتورة مبيعات'],
  invoice_credit_note: ['Sales credit note', 'إشعار دائن مبيعات'], invoice_debit_note: ['Sales debit note', 'إشعار مدين مبيعات'],
  bill: ['Purchase bill', 'فاتورة مشتريات'], bill_reversal: ['Purchase bill reversed', 'عكس فاتورة مشتريات'],
  bill_credit_note: ['Purchase credit note', 'إشعار دائن مشتريات'], bill_debit_note: ['Purchase debit note', 'إشعار مدين مشتريات'],
  payment: ['Receipt / payment', 'سند قبض / صرف'], refund: ['Refund', 'استرداد'], payment_reversal: ['Voucher reversed', 'عكس سند'],
  opening_balance: ['Opening balance', 'أرصدة افتتاحية'], opening_balance_reversal: ['Opening balance reversed', 'عكس الأرصدة الافتتاحية'],
  manual: ['Journal entry', 'قيد يومية'],
  // vouchers kept here (v25); receipt and payment vouchers post as 'payment' / 'payment_reversal' above
  expense: ['Expense', 'مصروف'], expense_reversal: ['Expense reversed', 'عكس مصروف'],
  transfer: ['Transfer between cash and bank', 'تحويل بين النقدية والبنوك'], transfer_reversal: ['Transfer reversed', 'عكس تحويل'],
  manual_journal: ['Manual journal entry', 'قيد يومية يدوي'], manual_journal_reversal: ['Manual journal entry reversed', 'عكس قيد يومية يدوي'],
  // the imported ledger's own entry types
  sales: ['Sales (SmartLife)', 'مبيعات (SmartLife)'], purchases: ['Purchase (SmartLife)', 'مشتريات (SmartLife)'],
  return_sales: ['Sales return (SmartLife)', 'مرتجع مبيعات (SmartLife)'], return_purchases: ['Purchase return (SmartLife)', 'مرتجع مشتريات (SmartLife)'],
  receipt: ['Payment voucher (SmartLife)', 'سند صرف (SmartLife)'], catch_receipt: ['Receipt voucher (SmartLife)', 'سند قبض (SmartLife)'],
  open_dailymove: ['Year opening (SmartLife)', 'قيد افتتاحي (SmartLife)'], stock_supply_orders: ['Stock supply order (SmartLife)', 'أمر توريد مخزني (SmartLife)'],
  stock_exchange_orders: ['Stock issue order (SmartLife)', 'أمر صرف مخزني (SmartLife)'], transfers: ['Transfer (SmartLife)', 'تحويل (SmartLife)'],
  unknown: ['Entry', 'قيد'],
};
function entryKindLabel(kind, lang) {
  const hit = ENTRY_KINDS[kind];
  return hit ? hit[lang === 'ar' ? 1 : 0] : String(kind || (lang === 'ar' ? 'قيد' : 'Entry'));
}

/* ---------------------------------------------------------------- trial balance */
/* raw = acc_report_trial_balance(): one row per account with its OWN opening / debit / credit. Adds the level of each
   account, the totals of every heading (its own figures plus the accounts below it, by parent_id) and the totals,
   in the shape of acc_native_trial_balance (v18), so the existing statements and Excel sheet read it unchanged. */
function buildTrialBalance(raw) {
  const source = (raw && raw.rows) || [];
  const byId = new Map(source.filter(r => r.account_id).map(r => [r.account_id, r]));
  const keyOf = r => r.account_id || `code:${r.account_code}`;
  const rolled = new Map(source.map(r => [keyOf(r), { opening: 0, debit: 0, credit: 0 }]));
  const levelOf = r => {
    let depth = 0; let cur = r; const seen = new Set();
    while (cur && cur.parent_id && byId.has(cur.parent_id) && !seen.has(cur.parent_id) && depth < 30) { seen.add(cur.parent_id); cur = byId.get(cur.parent_id); depth++; }
    return depth;
  };
  for (const r of source) {
    const o = n(r.own_opening); const d = n(r.own_debit); const c = n(r.own_credit);
    if (!o && !d && !c) continue;
    let cur = r; const seen = new Set(); let guard = 0;
    while (cur) {
      const t = rolled.get(keyOf(cur)); t.opening += o; t.debit += d; t.credit += c;
      if (!cur.parent_id || seen.has(cur.parent_id) || guard++ >= 30) break;
      seen.add(cur.parent_id); cur = byId.get(cur.parent_id);
    }
  }
  const rows = source.map(r => {
    const t = rolled.get(keyOf(r));
    const closing = t.opening + t.debit - t.credit;
    return {
      ...r, key: keyOf(r), level: levelOf(r),
      own_opening: r4(r.own_opening), own_debit: r4(r.own_debit), own_credit: r4(r.own_credit),
      own_closing: r4(n(r.own_opening) + n(r.own_debit) - n(r.own_credit)),
      opening_debit: r4(Math.max(t.opening, 0)), opening_credit: r4(Math.max(-t.opening, 0)), debit: r4(t.debit), credit: r4(t.credit),
      closing_debit: r4(Math.max(closing, 0)), closing_credit: r4(Math.max(-closing, 0)),
    };
  }).filter(row => row.is_active !== false || row.opening_debit || row.opening_credit || row.debit || row.credit);
  const own = rows.filter(r => r.own_opening || r.own_debit || r.own_credit);
  const totals = {
    opening_debit: sum(own, r => Math.max(r.own_opening, 0)), opening_credit: sum(own, r => Math.max(-r.own_opening, 0)),
    debit: sum(own, r => r.own_debit), credit: sum(own, r => r.own_credit),
    closing_debit: sum(own, r => Math.max(r.own_closing, 0)), closing_credit: sum(own, r => Math.max(-r.own_closing, 0)),
    accounts_with_figures: own.length,
  };
  return {
    date_from: raw.date_from, date_to: raw.date_to, basis: raw.basis, scope: raw.scope || null, cutover_date: raw.cutover_date || null,
    roles: raw.roles || {}, rows, totals,
    balanced: isZero(totals.opening_debit - totals.opening_credit) && isZero(totals.debit - totals.credit) && isZero(totals.closing_debit - totals.closing_credit),
    differences: {
      opening: r4(totals.opening_debit - totals.opening_credit), movement: r4(totals.debit - totals.credit),
      closing: r4(totals.closing_debit - totals.closing_credit),
    },
    not_in_chart: rows.filter(r => r.in_chart === false).length,
  };
}

/* ---------------------------------------------------------------- statements */
/* Income statement and financial position from a trial balance of the period (lib/nativeStatements.js does the
   arithmetic), plus how the result sits in equity.

   Neither ledger posts a closing entry: SmartLife closes a year through its next year-opening entry, and the books
   kept here have no closing entry yet. So the result is in the revenue and expense accounts, not inside an equity
   account, and it is shown beside equity in two parts that a trial balance from the first day of the fiscal year
   (yearTb) separates:
     prior_years_result_not_closed   what those accounts already held on the first day of the fiscal year;
     current_year_result             their movement from that day to the last date of the statement.
   Their sum must be the "result not yet closed" of the position; the difference is reported. An account without a type
   is in neither statement: the statements are then marked incomplete, with how many accounts and their net balance. */
function buildStatements(periodTb, yearTb) {
  const s = financialStatements(periodTb);
  const isPl = r => r.account_type === 'Revenue' || r.account_type === 'Expense';
  let treatment = null;
  if (yearTb) {
    const pl = (yearTb.rows || []).filter(isPl);
    const prior = r4(-pl.reduce((t, r) => t + n(r.own_opening), 0));
    const current = r4(-pl.reduce((t, r) => t + n(r.own_debit) - n(r.own_credit), 0));
    treatment = {
      fiscal_year_start: yearTb.date_from, prior_years_result_not_closed: prior, current_year_result: current,
      total: r4(prior + current), difference: r4(prior + current - s.position.result_not_closed),
      agrees: isZero(prior + current - s.position.result_not_closed),
    };
  }
  const chartUntyped = (periodTb.rows || []).filter(r => r.in_chart !== false && !r.account_type && r.is_postable !== false).length;
  return {
    ...s, basis: periodTb.basis, scope: periodTb.scope || null, cutover_date: periodTb.cutover_date || null,
    balanced: isZero(s.difference), treatment,
    untyped_count: s.untyped.accounts.length, untyped_in_chart: chartUntyped,
    not_in_chart: (periodTb.rows || []).filter(r => r.in_chart === false && (n(r.own_opening) || n(r.own_debit) || n(r.own_credit))).length,
  };
}

/* The same income statement laid out the way SmartLife's own report (and the dashboard that shows it) groups the
   accounts: by the first three digits of the account number. `side` is the side each group normally carries, taken
   from SmartLife's chart; the amount is positive on that side, as SmartLife prints it. Period movement only.
   Used to prove the dashboard's ledger figures against the ledger. */
const SMARTLIFE_PL_ROOTS = {
  sales: ['401', 'credit'], salesReturns: ['402', 'debit'], salesDiscount: ['403', 'debit'],
  purchases: ['301', 'debit'], purchaseReturns: ['302', 'credit'], purchaseDiscount: ['303', 'credit'],
  gaExpenses: ['501', 'debit'], sellingMarketing: ['502', 'debit'], otherExpenses: ['503', 'debit'],
  operatingIncome: ['601', 'credit'], otherIncome: ['602', 'credit'],
};
function smartlifeIncomeSections(tb) {
  const rows = (tb && tb.rows) || [];
  const amount = key => {
    const [root, side] = SMARTLIFE_PL_ROOTS[key];
    const net = rows.filter(r => String(r.account_code).startsWith(root)).reduce((t, r) => t + n(r.own_debit) - n(r.own_credit), 0);
    return r4(side === 'debit' ? net : -net);
  };
  const a = Object.fromEntries(Object.keys(SMARTLIFE_PL_ROOTS).map(k => [k, amount(k)]));
  const netSales = r4(a.sales - a.salesReturns - a.salesDiscount);
  const salesCost = r4(a.purchases - a.purchaseReturns - a.purchaseDiscount);
  const totalProfit = r4(netSales - salesCost);
  const totalExpenses = r4(a.gaExpenses + a.sellingMarketing + a.otherExpenses);
  const totalIncome = r4(a.operatingIncome + a.otherIncome);
  return { amounts: a, netSales, salesCost, totalProfit, totalExpenses, totalIncome, netProfitLoss: r4(totalProfit - totalExpenses + totalIncome) };
}

/* ---------------------------------------------------------------- general ledger of one account */
function buildAccountLedger(raw) {
  let balance = n(raw.opening);
  let debit = 0; let credit = 0;
  const lines = (raw.lines || []).map((l, index) => {
    debit += n(l.debit); credit += n(l.credit); balance += n(l.debit) - n(l.credit);
    return { ...l, index, debit: r4(l.debit), credit: r4(l.credit), balance: r4(balance) };
  });
  return {
    date_from: raw.date_from, date_to: raw.date_to, basis: raw.basis, scope: raw.scope || null, account: raw.account,
    opening: r4(raw.opening), lines,
    totals: { lines: lines.length, debit: r4(debit), credit: r4(credit), closing: r4(n(raw.opening) + debit - credit) },
  };
}

/* ---------------------------------------------------------------- journal listing (Daily Move) of the native entries */
/* Rows in the shape of the SmartLife Daily Move (lib/ledgerReportDefs.js), so the same table, Excel and PDF serve both.
   The running balance accumulates debit - credit in posting order; totals use the unrounded figures. */
function buildJournal(raw, { sort = 'entry', direction = 'asc', lang = 'en' } = {}) {
  let running = 0; let debit = 0; let credit = 0;
  const rows = (raw.lines || []).map((l, index) => {
    const d = n(l.debit); const c = n(l.credit);
    debit += d; credit += c; running += d - c;
    return {
      __seq: index, transaction_id: l.entry_key, src: 'native', entry_key: l.entry_key,
      date: l.entry_date, time: null, document_number: l.entry_no, reference_number: l.reference,
      transaction_type: entryKindLabel(l.entry_kind, lang), entry_kind: l.entry_kind,
      account_number: l.account_code, account_name: l.account_name, description: l.description, cost_center: null,
      debit: d ? r2(d) : null, credit: c ? r2(c) : null, amount: r2(d || c), balance: r2(running), branch_name: null, currency: 'SAR',
    };
  });
  const pick = {
    entry: r => r.__seq, reference: r => r.reference_number || '', date: r => r.date || '', account_number: r => r.account_number || '',
    account_name: r => r.account_name || '', type: r => r.transaction_type || '', debit: r => n(r.debit), credit: r => n(r.credit), amount: r => n(r.amount),
  }[sort] || (r => r.__seq);
  const sign = String(direction).toLowerCase() === 'desc' ? -1 : 1;
  const sorted = rows.slice().sort((a, b) => {
    const av = pick(a); const bv = pick(b);
    const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
    return (cmp || (a.__seq - b.__seq)) * sign;
  }).map(({ __seq, ...rest }) => rest);
  return {
    available: true, basis: 'native', statusLabel: 'Native books', records: sorted,
    totals: { rows: sorted.length, entries: n(raw.entries), debit: r2(debit), credit: r2(credit), net: r2(debit - credit) },
    exact: { debit: r4(debit), credit: r4(credit) },
    formula: 'Entries posted in this app, the opening-balance entry included. Net = Total Debit − Total Credit; the running balance accumulates (debit − credit) in posting order.',
    cutover_date: raw.cutover_date || null,
  };
}

/* ---------------------------------------------------------------- cash flow, direct method */
/* A flow is classified ONLY with evidence: the posting role of the counterpart account, or its account type.
   An asset or liability account without a posting role could be operating, investing or financing: it stays
   unclassified, with its account shown. Cash that the opening-balance entry brings into the books is not a flow of the
   period; it has its own line so that opening + lines = closing still holds. */
const CASH_CATEGORIES = [
  { key: 'customers', section: 'operating', label: ['Received from customers', 'المحصّل من العملاء'] },
  { key: 'suppliers', section: 'operating', label: ['Paid to suppliers', 'المدفوع للموردين'] },
  { key: 'cash_sales', section: 'operating', label: ['Sales settled in cash', 'مبيعات نقدية'] },
  { key: 'cash_purchases', section: 'operating', label: ['Purchases and stock paid in cash', 'مشتريات ومخزون نقداً'] },
  { key: 'vat', section: 'operating', label: ['VAT', 'ضريبة القيمة المضافة'] },
  { key: 'other_income', section: 'operating', label: ['Other income received', 'إيرادات أخرى محصّلة'] },
  { key: 'expenses', section: 'operating', label: ['Expenses paid', 'مصروفات مدفوعة'] },
  { key: 'owners', section: 'financing', label: ['Owners and equity accounts', 'الملاك وحسابات حقوق الملكية'] },
  { key: 'unclassified', section: 'unclassified', label: ['Not classified', 'غير مصنّف'] },
  { key: 'opening_journal', section: 'opening_journal', label: ['Cash brought in by the opening-balance entry', 'نقد أدخله قيد الأرصدة الافتتاحية'] },
];
const CASH_SECTIONS = ['operating', 'financing', 'unclassified', 'opening_journal'];

function classifyCashFlow(flow) {
  if (flow.opening_journal) return { category: 'opening_journal', evidence: 'opening_balance_entry' };
  const roles = Array.isArray(flow.roles) ? flow.roles : [];
  const role = key => roles.includes(key);
  if (role('receivables')) return { category: 'customers', evidence: 'posting_role:receivables' };
  if (role('payables')) return { category: 'suppliers', evidence: 'posting_role:payables' };
  if (role('sales')) return { category: 'cash_sales', evidence: 'posting_role:sales' };
  if (role('purchases')) return { category: 'cash_purchases', evidence: 'posting_role:purchases' };
  if (role('inventory')) return { category: 'cash_purchases', evidence: 'posting_role:inventory' };
  if (role('output_vat') || role('input_vat')) return { category: 'vat', evidence: `posting_role:${role('output_vat') ? 'output_vat' : 'input_vat'}` };
  if (flow.account_type === 'Revenue') return { category: 'other_income', evidence: 'account_type:Revenue' };
  if (flow.account_type === 'Expense') return { category: 'expenses', evidence: 'account_type:Expense' };
  if (flow.account_type === 'Equity') return { category: 'owners', evidence: 'account_type:Equity' };
  if (flow.in_chart === false) return { category: 'unclassified', evidence: null, reason: 'not_in_chart' };
  if (!flow.account_type) return { category: 'unclassified', evidence: null, reason: 'no_account_type' };
  return { category: 'unclassified', evidence: null, reason: 'asset_or_liability_without_role' };
}

function buildCashFlow(raw) {
  const accounts = (raw.cash_accounts || []).map(a => ({ ...a, opening: r4(a.opening), debit: r4(a.debit), credit: r4(a.credit), closing: r4(a.closing) }));
  const base = { date_from: raw.date_from, date_to: raw.date_to, basis: raw.basis, scope: raw.scope || null,
    cash_accounts: accounts, cash_root: raw.cash_root || null, cash_headings: raw.cash_headings || [] };
  if (!n(raw.cash_accounts_mapped)) {
    return { ...base, available: false, reason: 'NO_CASH_ACCOUNTS_MAPPED' };
  }
  const flows = (raw.flows || []).map(f => ({ ...f, amount: r4(f.amount), ...classifyCashFlow(f) })).filter(f => f.amount !== 0 || f.entries);
  const byCategory = CASH_CATEGORIES.map(c => {
    const lines = flows.filter(f => f.category === c.key);
    return { key: c.key, section: c.section, label: c.label, lines, total: sum(lines, f => f.amount) };
  }).filter(c => c.lines.length);
  const sectionTotal = key => sum(byCategory.filter(c => c.section === key), c => c.total);
  const opening = sum(accounts, a => a.opening);
  const closing = sum(accounts, a => a.closing);
  const net = sum(flows, f => f.amount);
  return {
    ...base, available: true, categories: byCategory,
    sections: Object.fromEntries(CASH_SECTIONS.map(k => [k, sectionTotal(k)])),
    opening_cash: opening, net_movement: net, closing_cash: closing, cash_account_movement: r4(closing - opening),
    difference: r4(opening + net - closing), identity_holds: isZero(opening + net - closing),
    cash_only_entries: { entries: n(raw.cash_only_entries && raw.cash_only_entries.entries), turnover: r4(raw.cash_only_entries && raw.cash_only_entries.turnover),
      net: r4(raw.cash_only_entries && raw.cash_only_entries.net) },
    unclassified_count: flows.filter(f => f.category === 'unclassified').length,
  };
}

/* ---------------------------------------------------------------- native receipt / payment vouchers */
/* Rows in the shape of the SmartLife receipt reports: the two posted sides of the voucher's own journal entry, the
   documents it settles, and whether it was reversed. A reversed voucher is listed and marked; totals count live ones. */
function buildPayments(raw, { sort = 'entry', direction = 'asc' } = {}) {
  const join = (list, key) => (list || []).map(a => a[key]).filter(Boolean).join(' / ') || null;
  const rows = (raw.payments || []).map((p, index) => {
    const docs = (p.documents || []).map(d => ({ ...d, amount: r4(d.amount),
      href: d.kind === 'invoice' ? `/invoices/${d.id}` : d.kind === 'bill' ? `/bills/${d.id}`
        : `/smartlife/${d.record_type === 'sales_invoice' ? 'sales-invoices' : 'purchases'}/${encodeURIComponent(d.external_id)}/print` }));
    return {
      __seq: index, receipt_id: null, payment_id: p.id, src: 'native', entry_key: p.entry_key,
      receipt_number: p.payment_number, reference: p.reference, date: p.payment_date,
      debit_account_number: join(p.debit_accounts, 'code'), debit_account: join(p.debit_accounts, 'name'),
      credit_account_number: join(p.credit_accounts, 'code'), credit_account: join(p.credit_accounts, 'name'),
      party: p.party_name, documents: docs, documents_text: docs.map(d => d.number).filter(Boolean).join(', ') || null,
      description: [p.party_name, docs.map(d => d.number).filter(Boolean).join(', ')].filter(Boolean).join(' — ') || p.entry_description || null,
      method: p.account_key, purpose: p.purpose, journal_number: p.journal_number,
      amount: r2(p.amount), amount_raw: n(p.amount), currency: p.currency || 'SAR',
      status: p.reversed ? 'Reversed' : 'Posted', reversed: !!p.reversed, reversal_reason: p.reversal_reason || null,
    };
  });
  const pick = { entry: r => r.__seq, reference: r => r.reference || '', date: r => r.date || '', account_name: r => r.debit_account || '', amount: r => r.amount_raw }[sort] || (r => r.__seq);
  const sign = String(direction).toLowerCase() === 'desc' ? -1 : 1;
  const sorted = rows.slice().sort((a, b) => {
    const av = pick(a); const bv = pick(b);
    const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: 'base' });
    return (cmp || (a.__seq - b.__seq)) * sign;
  });
  const live = sorted.filter(r => !r.reversed);
  const reversed = sorted.filter(r => r.reversed);
  return {
    available: true, basis: 'native', statusLabel: 'Native books', direction: raw.direction,
    records: sorted.map(({ __seq, amount_raw, ...rest }) => rest),
    totals: { rows: live.length, amount: r2(live.reduce((t, r) => t + r.amount_raw, 0)), reversed_rows: reversed.length, reversed_amount: r2(reversed.reduce((t, r) => t + r.amount_raw, 0)) },
    formula: 'Vouchers recorded in this app and posted to its ledger. The two accounts are the posted sides of the voucher\'s own journal entry. A reversed voucher is listed and marked; the totals count the others.',
    cutover_date: raw.cutover_date || null,
  };
}

/* ---------------------------------------------------------------- receivables / payables aging */
/* Open documents of the register, by age on the as-of date. Positive balances go into the age buckets; a negative
   balance (a credit: a return or an overpayment not yet refunded or applied) is never netted into a bucket and is
   shown in its own column. gross / credits / net are the same definition as lib/balanceBreakdown.js, so the total is
   the register's open total for the same documents.
   ageBy 'due' ages from the due date (a document without one goes to "no due date"); 'document' ages from the
   document date. */
const AGING_BUCKETS = {
  due: ['not_due', 'd1_30', 'd31_60', 'd61_90', 'd90_plus', 'no_date'],
  document: ['d0_30', 'd31_60', 'd61_90', 'd90_plus', 'no_date'],
};
const dayNumber = iso => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000 : null; };
function agingBucket(doc, asOf, ageBy = 'due') {
  const basis = dayNumber(ageBy === 'document' ? doc.doc_date : doc.due_date);
  const at = dayNumber(asOf);
  if (basis === null || at === null) return { bucket: 'no_date', days: null };
  const days = Math.round(at - basis);
  if (ageBy === 'document') return { bucket: days <= 30 ? 'd0_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus', days };
  return { bucket: days <= 0 ? 'not_due' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus', days };
}
function buildAging(raw, { ageBy = 'due' } = {}) {
  const mode = ageBy === 'document' ? 'document' : 'due';
  const buckets = AGING_BUCKETS[mode];
  const blank = () => Object.fromEntries(buckets.map(b => [b, 0]));
  const sale = raw.side === 'sale';
  const parties = new Map();
  const total = { ...blank(), gross: 0, credits: 0, net: 0, open_count: 0, credit_count: 0 };
  const documents = (raw.documents || []).map(d => {
    const balance = r2(d.balance);
    const { bucket, days } = agingBucket(d, raw.as_of, mode);
    const href = d.source === 'native' ? `/${sale ? 'invoices' : 'bills'}/${d.native_id}`
      : `/smartlife/${sale ? 'sales-invoices' : 'purchases'}/${encodeURIComponent(d.external_id)}/print`;
    return { ...d, balance, bucket: balance > 0 ? bucket : 'credit', days, href };
  }).filter(d => d.balance !== 0);
  for (const d of documents) {
    const name = d.party || '';
    if (!parties.has(name)) parties.set(name, { party: name, ...blank(), gross: 0, credits: 0, net: 0, documents: 0 });
    const p = parties.get(name);
    p.documents++;
    if (d.balance > 0) { p[d.bucket] += d.balance; p.gross += d.balance; total[d.bucket] += d.balance; total.gross += d.balance; total.open_count++; }
    else { p.credits += d.balance; total.credits += d.balance; total.credit_count++; }
  }
  const fix = o => { for (const k of [...buckets, 'gross', 'credits']) o[k] = r2(o[k]); o.net = r2(o.gross + o.credits); return o; };
  return {
    side: raw.side, as_of: raw.as_of, age_by: mode, buckets, cutover_date: raw.cutover_date || null,
    parties: [...parties.values()].map(fix).sort((a, b) => b.net - a.net || a.party.localeCompare(b.party)),
    documents, totals: fix(total),
    documents_without_due_date: documents.filter(d => d.balance > 0 && !d.due_date).length,
  };
}

/* ---------------------------------------------------------------- VAT: documents against the VAT accounts */
/* expenses: acc_report_voucher_vat (v25), the input VAT of expense vouchers, which reaches the ledger without a bill.
   It joins the input side's documents; with one shared VAT account the expense entries (by_source kind expense /
   expense_reversal) join the input side's ledger and leave the "other entries". Absent or unavailable: the check is
   the documents and bills alone, as before, and says so (expenses.available false). */
function buildVatCheck(raw, expenses = null) {
  if (!raw || raw.available === false) return { available: false, reason: (raw && raw.reason) || 'NOT_AVAILABLE', date_from: raw && raw.date_from, date_to: raw && raw.date_to, cutover_date: null };
  const d = raw.documents || {}; const l = raw.ledger || {};
  const same = !!raw.same_account;
  const ev = expenses && expenses.available !== false && expenses.documents ? expenses : null;
  /* Only when the expense documents were read are the expense entries moved to the input side; otherwise the check is
     exactly what it was before vouchers, and the report warns that the expenses are not included. */
  const expenseMoves = ev ? (l.by_source || []).filter(s => s.kind === 'expense' || s.kind === 'expense_reversal') : [];
  const expenseLedger = sum(expenseMoves, s => n(s.debit) - n(s.credit));
  const expenseEntries = expenseMoves.reduce((c, s) => c + n(s.entries), 0);
  const expenseDocs = ev ? r4(ev.documents.input_vat) : 0;
  const outDocs = r4(d.output_vat); const inDocs = r4(n(d.input_vat) + expenseDocs);
  /* One shared VAT account cannot tell the two sides apart by account: each side is then taken from the entries the
     sales / purchase documents (and expenses) posted, and the account as a whole is compared net. */
  const outLedger = r4(same ? l.output_from_sales_documents : l.output_account_movement);
  const inLedger = r4(same ? n(l.input_from_purchase_documents) + expenseLedger : l.input_account_movement);
  const netDocs = r4(outDocs - inDocs);
  const netLedger = r4(same ? n(l.output_account_movement) : n(l.output_account_movement) - n(l.input_account_movement));
  return {
    available: true, date_from: raw.date_from, date_to: raw.date_to, counted_from: raw.counted_from, cutover_date: raw.cutover_date,
    same_account: same, output_account: raw.output_account || null, input_account: raw.input_account || null,
    output: { documents: outDocs, ledger: outLedger, difference: r4(outDocs - outLedger), rows: n(d.output_rows), net_amount: r4(d.output_net) },
    input: { documents: inDocs, ledger: inLedger, difference: r4(inDocs - inLedger), rows: n(d.input_rows) + (ev ? n(ev.documents.input_rows) : 0),
      net_amount: r4(n(d.input_net) + (ev ? n(ev.documents.input_net) : 0)) },
    net: { documents: netDocs, ledger: netLedger, difference: r4(netDocs - netLedger) },
    /* Expense entries are counted on the input side now, not among the other entries. */
    other_entries: { count: n(l.other_entries) - expenseEntries, net_credit: r4(n(l.other_entries_net_credit) + expenseLedger) },
    expenses: ev ? { available: true, documents: expenseDocs, ledger: r4(ev.ledger && ev.ledger.input_account_movement), rows: n(ev.documents.input_rows) }
      : { available: false, reason: (expenses && expenses.reason) || 'NOT_AVAILABLE', ...(expenses && expenses.installed === false ? { installed: false } : {}) },
    by_source: l.by_source || [],
    agrees: isZero(outDocs - outLedger) && isZero(inDocs - inLedger) && isZero(netDocs - netLedger),
  };
}

/* ---------------------------------------------------------------- cost centres */
function buildCostCenters(raw) {
  const rows = (raw.imported || []).map(r => ({ ...r, debit: r4(r.debit), credit: r4(r.credit), net: r4(r.net), lines: n(r.lines), unassigned: !r.number }));
  return {
    date_from: raw.date_from, date_to: raw.date_to, cutover_date: raw.cutover_date || null, imported_to: raw.imported_to || null,
    rows, assigned: rows.filter(r => !r.unassigned), unassigned: rows.find(r => r.unassigned) || null,
    totals: { debit: sum(rows, r => r.debit), credit: sum(rows, r => r.credit), lines: rows.reduce((t, r) => t + r.lines, 0) },
    native: raw.native || { available: false, reason: 'NATIVE_LINES_HAVE_NO_COST_CENTRE' },
  };
}

/* ---------------------------------------------------------------- inventory: what is known, what is missing */
/* Nothing is valued here. The figures are read; `missing` lists why a stock valuation that agrees with the books
   cannot be given from the data present. The Inventory application's quantity x average cost is offered as a figure
   only when every stocked row has a cost and no quantity is negative, and always as "now" (it keeps no history). */
function buildInventory(raw, { today } = {}) {
  const missing = [];
  const stock = raw.stock_now || { available: false, reason: 'INVENTORY_TABLES_MISSING' };
  if (!raw.account) missing.push('NO_INVENTORY_ACCOUNT');
  if (!stock.available) missing.push('INVENTORY_TABLES_MISSING');
  else {
    if (!n(stock.rows_with_stock)) missing.push('NO_STOCK_ROWS');
    if (n(stock.rows_without_cost)) missing.push('STOCK_ROWS_WITHOUT_COST');
    if (n(stock.rows_negative)) missing.push('NEGATIVE_STOCK');
  }
  const source = raw.source_product_balances || {};
  if (!n(source.records)) missing.push('SOURCE_PRODUCT_BALANCES_NOT_CAPTURED');
  /* Posting a purchase bill debits Purchases, and a stock movement changes quantities only: no native posting moves
     the inventory account, so after the cutover its balance is the opening figure until an adjustment is posted. */
  missing.push('NO_PERPETUAL_INVENTORY_POSTING');
  const stockReliable = !!stock.available && n(stock.rows_with_stock) > 0 && !n(stock.rows_without_cost) && !n(stock.rows_negative);
  const asOfIsToday = !today || raw.as_of === today;
  if (!asOfIsToday) missing.push('STOCK_IS_CURRENT_ONLY');
  const fig = o => (o && o.available !== false ? { ...o, own: r4(o.own), with_accounts_below: r4(o.with_accounts_below) } : o || null);
  return {
    as_of: raw.as_of, cutover_date: raw.cutover_date || null, account: raw.account || null,
    ledger_native: fig(raw.ledger_native), ledger_combined: fig(raw.ledger_combined), ledger_before_cutover: fig(raw.ledger_before_cutover),
    stock_now: stock.available ? { ...stock, value: r4(stock.value), reliable: stockReliable } : stock,
    source_product_balances: source,
    valuation_available: false,           // a valuation that agrees with the books is never claimed from these data
    missing,
  };
}

/* ---------------------------------------------------------------- the basis, in words */
/* scope = acc_report_window(). One sentence per part, with its dates. */
function scopeNotes(scope, lang = 'en') {
  if (!scope) return [];
  const ar = lang === 'ar';
  const span = p => (p.from && p.to ? (p.from > p.to ? null : `${p.from} → ${p.to}`) : p.to ? (ar ? `حتى ${p.to}` : `up to ${p.to}`) : null);
  const out = [];
  for (const p of scope.parts || []) {
    const when = span(p);
    if (p.from && p.to && p.from > p.to) continue;      // an empty part (the period starts on the first day of the year)
    const source = p.source === 'imported' ? (ar ? 'دفتر SmartLife المستورد' : 'Imported SmartLife ledger') : (ar ? 'الدفاتر الممسوكة هنا' : 'Books kept here');
    const role = p.role === 'opening' ? (ar ? 'رصيد افتتاحي' : 'opening balance') : (ar ? 'حركة' : 'movement');
    let extra = '';
    if (p.year_opening_entries) extra = ar ? ' (القيد الافتتاحي لتلك السنة المالية + حركتها قبل الفترة)' : ' (that fiscal year\'s opening entry + its movement before the period)';
    if (p.source === 'native' && p.opening_journal === 'left out') extra = ar ? ' (بدون قيد الأرصدة الافتتاحية)' : ' (without the opening-balance entry)';
    if (p.source === 'native' && scope.basis === 'native' && p.role === 'opening') extra = ar ? ' (يشمل قيد الأرصدة الافتتاحية)' : ' (includes the opening-balance entry)';
    out.push(`${source} — ${role}${when ? `: ${when}` : ''}${extra}`);
  }
  return out;
}
function basisLabel(scope, lang = 'en') {
  const ar = lang === 'ar';
  if (!scope) return '';
  if (scope.basis === 'native') return ar ? 'الأساس: الدفاتر الممسوكة هنا فقط' : 'Basis: books kept here only';
  const mode = {
    imported_only: ar ? 'لا يوجد تاريخ انتقال: دفتر SmartLife المستورد فقط' : 'no cutover date: imported SmartLife ledger only',
    before_cutover: ar ? 'قبل تاريخ الانتقال: دفتر SmartLife المستورد فقط' : 'before the cutover date: imported SmartLife ledger only',
    crossing: ar ? 'SmartLife قبل تاريخ الانتقال + الدفاتر هنا من تاريخه' : 'SmartLife before the cutover date + books kept here from it',
    after_cutover: ar ? 'أرصدة SmartLife حتى اليوم السابق للانتقال + الدفاتر هنا من تاريخه' : 'SmartLife balances up to the day before the cutover + books kept here from it',
  }[scope.mode] || '';
  return `${ar ? 'الأساس: مجمّع' : 'Basis: combined'} — ${mode}${scope.cutover_date ? ` (${ar ? 'تاريخ الانتقال' : 'cutover'} ${scope.cutover_date})` : ''}`;
}

module.exports = {
  r2, r4, isZero, entryKindLabel, ENTRY_KINDS,
  buildTrialBalance, buildStatements, smartlifeIncomeSections, SMARTLIFE_PL_ROOTS,
  buildAccountLedger, buildJournal,
  classifyCashFlow, buildCashFlow, CASH_CATEGORIES, CASH_SECTIONS,
  buildPayments, agingBucket, buildAging, AGING_BUCKETS,
  buildVatCheck, buildCostCenters, buildInventory, scopeNotes, basisLabel,
};
