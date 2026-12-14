'use strict';

/* Receivables and payables ageing: the arithmetic. Pure: no database, no server module, so the page, the API and the
   Excel export build the same rows from the same function.

   Source of every figure: the open documents returned by the read-only database function acc_report_aging
   (supabase/acc-schema-v23-native-reports.sql), which reads the register view acc_document_register (v19) and keeps
   the rows it counts in totals (in_totals) whose balance, rounded to halalas, is not zero. Those are the same rows the
   customer and supplier statements (acc_party_statement, acc_statement_parties) add up, so the total here is the
   total there. Nothing in this file changes an amount: it only places it in a column.

   Rules
     owed       the register's balance of the document (native: total + adjustments − paid; imported: SmartLife's own
                balance − the settlements recorded here), in whole halalas.
     buckets    only an amount still owed (> 0) is aged. Overdue days run from the due date; a document without a due
                date is aged from its document date (aged_from says which). A document with neither date cannot be
                aged and goes to "No date".
                  days <= 0 Not due | 1–30 | 31–60 | 61–90 | over 90
     credits    a negative balance (a return or an overpayment not yet refunded or applied) is never netted into a
                bucket. It is shown beside the buckets, as lib/balanceBreakdown.js defines it for every screen:
                  balance = owed + credits      (the figure the statement and the register report)
     parties    grouped like the statements: by the name trimmed and lower-cased.
     order      largest total owed first, then name.
   Money is summed in integer halalas; a figure leaves this file as SAR with two decimals. */

const { SIDES: STATEMENT_SIDES, documentHref, realDate } = require('./partyStatement');

const SIDES = {
  customer: { docType: 'sale', module: 'customers', api: '/api/smartlife/customers/ageing', page: '/smartlife/customers/ageing',
    statement: STATEMENT_SIDES.customer.page, title: ['Receivables ageing', 'أعمار الذمم المدينة'], party: ['Customer', 'العميل'],
    parties: ['customers', 'عملاء'], file: 'receivables-ageing' },
  supplier: { docType: 'purchase', module: 'suppliers', api: '/api/smartlife/suppliers/ageing', page: '/smartlife/suppliers/ageing',
    statement: STATEMENT_SIDES.supplier.page, title: ['Payables ageing', 'أعمار الذمم الدائنة'], party: ['Supplier', 'المورد'],
    parties: ['suppliers', 'موردين'], file: 'payables-ageing' },
};
const SIDE_OF_DOC_TYPE = { sale: 'customer', purchase: 'supplier' };

const AGE_BUCKETS = ['not_due', 'd1_30', 'd31_60', 'd61_90', 'd90_plus'];
const OVERDUE_BUCKETS = ['d1_30', 'd31_60', 'd61_90', 'd90_plus'];
const UNDATED = 'undated';
const CREDIT = 'credit';
const BUCKET_LABELS = {
  not_due: ['Not due', 'غير مستحق'], d1_30: ['1–30 days', '1–30 يوماً'], d31_60: ['31–60 days', '31–60 يوماً'],
  d61_90: ['61–90 days', '61–90 يوماً'], d90_plus: ['Over 90 days', 'أكثر من 90 يوماً'], undated: ['No date', 'بلا تاريخ'],
  credit: ['Credit', 'رصيد دائن'],
};
const bucketLabel = (bucket, lang) => (BUCKET_LABELS[bucket] || [bucket, bucket])[lang === 'ar' ? 1 : 0];

/* ---------------------------------------------------------------- money */
/* A decimal amount as whole halalas, rounded half away from zero (as PostgreSQL round() does). Read digit by digit
   from the decimal text, so no binary fraction is ever added up. Empty means zero. */
function toHalalas(value) {
  if (value === null || value === undefined || value === '') return 0;
  let text = typeof value === 'number' ? String(value) : String(value).trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) {
    const number = Number(text);
    if (text === '' || !Number.isFinite(number)) throw new TypeError(`Not an amount: ${value}`);
    text = number.toFixed(8);                                            // exponent notation
    if (!/^-?\d+\.\d+$/.test(text)) throw new RangeError(`Amount out of range: ${value}`);
  }
  const negative = text.startsWith('-');
  const [whole, fraction = ''] = (negative ? text.slice(1) : text).split('.');
  let halalas = BigInt(whole) * 100n + BigInt(`${fraction}00`.slice(0, 2));
  if (fraction.length > 2 && fraction[2] >= '5') halalas += 1n;
  const out = Number(negative ? -halalas : halalas);
  if (!Number.isSafeInteger(out)) throw new RangeError(`Amount out of range: ${value}`);
  return out === 0 ? 0 : out;
}
const fromHalalas = halalas => (halalas === 0 ? 0 : halalas / 100);
function formatHalalas(halalas) {
  const abs = Math.abs(halalas);
  return `${halalas < 0 ? '-' : ''}${Math.trunc(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}
function money(value) {
  return Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/* ---------------------------------------------------------------- age */
function dayNumber(iso) {
  const text = String(iso || '').slice(0, 10);
  if (!realDate(text)) return null;
  return Date.UTC(Number(text.slice(0, 4)), Number(text.slice(5, 7)) - 1, Number(text.slice(8, 10))) / 86400000;
}
const bucketOfDays = days => (days <= 0 ? 'not_due' : days <= 30 ? 'd1_30' : days <= 60 ? 'd31_60' : days <= 90 ? 'd61_90' : 'd90_plus');

/* Where an amount still owed stands on the as-of date. aged_from: 'due' | 'document' | null (no usable date). */
function ageOf(doc, asOf) {
  const at = dayNumber(asOf);
  const due = dayNumber(doc && doc.due_date);
  const dated = dayNumber(doc && doc.doc_date);
  const from = due !== null ? 'due' : dated !== null ? 'document' : null;
  if (at === null || from === null) return { aged_from: null, days: null, bucket: UNDATED };
  const days = at - (from === 'due' ? due : dated);
  return { aged_from: from, days, bucket: bucketOfDays(days) };
}

/* ---------------------------------------------------------------- report */
const text = v => (v === null || v === undefined ? '' : String(v));
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const amountOrNull = v => (v === null || v === undefined || v === '' ? null : fromHalalas(toHalalas(v)));

/* The totals of a set of party rows, re-added in halalas. */
function totalsOf(parties) {
  const sum = key => parties.reduce((total, party) => total + toHalalas(party[key]), 0);
  const out = { parties: parties.length };
  for (const key of ['documents', 'credit_documents', 'aged_from_document', 'undated_documents']) out[key] = parties.reduce((t, p) => t + p[key], 0);
  out.unnamed_documents = parties.filter(p => p.party_key === '').reduce((t, p) => t + p.documents + p.credit_documents, 0);
  let owed = 0; let overdue = 0;
  for (const bucket of [...AGE_BUCKETS, UNDATED]) {
    const h = sum(bucket);
    out[bucket] = fromHalalas(h);
    owed += h;
    if (OVERDUE_BUCKETS.includes(bucket)) overdue += h;
  }
  const credits = sum('credits');
  return { ...out, overdue: fromHalalas(overdue), owed: fromHalalas(owed), credits: fromHalalas(credits), balance: fromHalalas(owed + credits) };
}

/* raw = what acc_report_aging returns: { side: 'sale' | 'purchase', as_of, cutover_date, documents: [...] }. */
function buildAgeing(raw) {
  const side = SIDE_OF_DOC_TYPE[raw && raw.side];
  if (!side) throw new TypeError('Unknown ageing side.');
  const asOf = text(raw.as_of).slice(0, 10);
  if (!realDate(asOf)) throw new TypeError('The as-of date is not valid.');

  const groups = new Map();
  for (const d of raw.documents || []) {
    const owedH = toHalalas(d.balance);
    if (owedH === 0) continue;
    /* lower(btrim(party)) as acc_party_statement and acc_statement_parties key a party: btrim removes spaces only. */
    const name = text(d.party).replace(/^ +| +$/g, '');
    const key = name.toLowerCase();
    if (!groups.has(key)) groups.set(key, { names: new Map(), docs: [] });
    const group = groups.get(key);
    group.names.set(name, (group.names.get(name) || 0) + 1);
    const age = owedH > 0 ? ageOf(d, asOf) : { aged_from: null, days: null, bucket: CREDIT };
    group.docs.push({
      doc_key: text(d.doc_key), source: text(d.source), number: text(d.number),
      doc_date: d.doc_date ? text(d.doc_date).slice(0, 10) : null, due_date: d.due_date ? text(d.due_date).slice(0, 10) : null,
      aged_from: age.aged_from, days: age.days, days_overdue: age.days === null ? null : Math.max(age.days, 0), bucket: age.bucket,
      total: amountOrNull(d.total_amount), paid: amountOrNull(d.paid_amount), owed: fromHalalas(owedH),
      href: documentHref(side, d.doc_key), _h: owedH,
    });
  }

  const parties = [];
  for (const [key, group] of groups) {
    /* The name as most of the party's documents write it; on a tie the first in plain text order (the statements'
       party list does the same). */
    const name = [...group.names.entries()].sort((a, b) => b[1] - a[1] || byText(a[0], b[0]))[0][0];
    const h = { owed: 0, credits: 0 };
    for (const bucket of [...AGE_BUCKETS, UNDATED]) h[bucket] = 0;
    const row = { party: name, party_key: key, documents: 0, credit_documents: 0, aged_from_document: 0, undated_documents: 0 };
    for (const doc of group.docs) {
      if (doc._h > 0) {
        h[doc.bucket] += doc._h; h.owed += doc._h; row.documents++;
        if (doc.aged_from === 'document') row.aged_from_document++;
        if (doc.bucket === UNDATED) row.undated_documents++;
      } else { h.credits += doc._h; row.credit_documents++; }
    }
    for (const bucket of [...AGE_BUCKETS, UNDATED]) row[bucket] = fromHalalas(h[bucket]);
    row.overdue = fromHalalas(OVERDUE_BUCKETS.reduce((t, b) => t + h[b], 0));
    row.owed = fromHalalas(h.owed); row.credits = fromHalalas(h.credits); row.balance = fromHalalas(h.owed + h.credits);
    row.docs = group.docs
      .sort((a, b) => byText(a.doc_date || '', b.doc_date || '') || byText(a.number, b.number) || byText(a.doc_key, b.doc_key))
      .map(({ _h, ...doc }) => doc);
    row._owed = h.owed;
    parties.push(row);
  }
  parties.sort((a, b) => b._owed - a._owed || byText(a.party_key, b.party_key));
  const rows = parties.map(({ _owed, ...row }) => row);
  const totals = totalsOf(rows);
  return {
    side, as_of: asOf, cutover_date: raw.cutover_date || null, q: '',
    buckets: totals[UNDATED] !== 0 ? [...AGE_BUCKETS, UNDATED] : [...AGE_BUCKETS],
    has_credits: totals.credit_documents > 0,
    parties: rows, totals, all: totals,
  };
}

/* The parties whose name contains q (trimmed, case-insensitive: the rule of the statements' party search), with the
   totals of those parties. `all` keeps the totals of every party, and the columns stay those of the whole report. */
function filterAgeing(report, q) {
  const needle = text(q).trim().toLowerCase().slice(0, 120);
  if (!needle) return { ...report, q: '' };
  const parties = report.parties.filter(p => p.party_key.includes(needle));
  return { ...report, q: needle, parties, totals: totalsOf(parties) };
}

/* ---------------------------------------------------------------- request */
/* Reads ?as_of=&q= . as_of is null when absent (the server then uses today in the company's time zone). */
function parseAgeingQuery(params) {
  const get = k => (typeof params.get === 'function' ? params.get(k) : params[k]);
  const asOf = text(get('as_of')).trim() || null;
  if (asOf && !realDate(asOf)) return { error: 'The date must be written as YYYY-MM-DD.' };
  return { as_of: asOf, q: text(get('q')).trim().slice(0, 120) };
}

/* ---------------------------------------------------------------- what the report covers, in words */
/* One sentence per source limit, only where it applies. The screen and the Excel file print the same list. */
function ageingNotes(report, lang) {
  const t = (en, ar) => (lang === 'ar' ? ar : en);
  const all = report.all;
  const notes = [
    report.cutover_date
      ? t(`Documents counted: SmartLife documents dated before ${report.cutover_date} and Alfarooque documents posted on or after it, the same rule as the statements.`,
        `المستندات المحتسبة: مستندات SmartLife المؤرخة قبل ${report.cutover_date} ومستندات الفاروق المرحّلة في هذا التاريخ أو بعده، وهي قاعدة الكشوف نفسها.`)
      : t('Documents counted: SmartLife documents only (no cutover date is set), the same rule as the statements.',
        'المستندات المحتسبة: مستندات SmartLife فقط (لم يُحدد تاريخ التحويل)، وهي قاعدة الكشوف نفسها.'),
    t('Amounts owed are as they stand now: the as-of date sets the age of each document and leaves out documents dated after it, but it does not undo payments recorded after it.',
      'المبالغ المستحقة كما هي الآن: تاريخ «كما في» يحدد عمر كل مستند ويستبعد المستندات المؤرخة بعده، لكنه لا يلغي المدفوعات المسجلة بعده.'),
    t('Like the statements, this report is built from documents and their payments; SmartLife opening balances and manual ledger entries that are not tied to a document are not included.',
      'هذا التقرير، مثل الكشوف، مبني على المستندات ومدفوعاتها؛ الأرصدة الافتتاحية في SmartLife والقيود اليدوية غير المرتبطة بمستند غير مشمولة.'),
  ];
  if (all.aged_from_document > 0) {
    notes.push(t(`${all.aged_from_document} open document(s) have no due date and are aged from their document date.`,
      `${all.aged_from_document} مستند مفتوح بلا تاريخ استحقاق، ويُحسب عمره من تاريخ المستند.`));
  }
  if (all.undated_documents > 0) {
    notes.push(t(`${all.undated_documents} open document(s) have neither a due date nor a document date; they cannot be aged and are in the "No date" column.`,
      `${all.undated_documents} مستند مفتوح بلا تاريخ استحقاق وبلا تاريخ مستند؛ لا يمكن حساب عمره ويظهر في عمود «بلا تاريخ».`));
  }
  if (all.credit_documents > 0) {
    notes.push(t(`${all.credit_documents} document(s) carry a credit balance (a return or an overpayment not yet refunded or applied): it is shown in the Credits column and is not deducted from any age column. Balance = Total owed + Credits, the figure the statement shows.`,
      `${all.credit_documents} مستند برصيد دائن (مرتجع أو دفعة زائدة لم تُرد أو تُطبَّق): يظهر في عمود الأرصدة الدائنة ولا يُخصم من أي عمود عمري. الرصيد = إجمالي المستحق + الأرصدة الدائنة، وهو الرقم الظاهر في الكشف.`));
  }
  if (all.unnamed_documents > 0) {
    notes.push(t(`${all.unnamed_documents} document(s) have no party name: they are listed under "(no name)" and belong to no statement.`,
      `${all.unnamed_documents} مستند بلا اسم طرف: يظهر تحت «(بلا اسم)» ولا يتبع أي كشف.`));
  }
  return notes;
}

/* ---------------------------------------------------------------- one table for the Excel file */
/* The rows the screen shows, in the shape lib/reportExcel.js buildTableWorkbook writes: the party rows with their
   total, then every open document behind them. */
function ageingTable(report, lang) {
  const t = (en, ar) => (lang === 'ar' ? ar : en);
  const cfg = SIDES[report.side];
  const M = { money: true, numeric: true };
  const noName = t('(no name)', '(بلا اسم)');
  const partyLabel = cfg.party[lang === 'ar' ? 1 : 0];
  const bucketColumns = report.buckets.map(b => ({ key: b, label: bucketLabel(b, lang), width: 15, ...M }));
  const creditColumns = report.has_credits
    ? [{ key: 'credits', label: t('Credits', 'أرصدة دائنة'), width: 15, ...M }, { key: 'balance', label: t('Balance', 'الرصيد'), width: 16, ...M }] : [];
  const columns = [
    { key: 'party', label: partyLabel, width: 40, wide: true }, { key: 'documents', label: t('Open documents', 'المستندات المفتوحة'), width: 12, numeric: true },
    ...bucketColumns, { key: 'owed', label: t('Total owed', 'إجمالي المستحق'), width: 16, ...M }, ...creditColumns,
  ];
  const pick = (row, keys) => Object.fromEntries(keys.map(k => [k, row[k]]));
  const moneyKeys = [...report.buckets, 'owed', ...(report.has_credits ? ['credits', 'balance'] : [])];
  const rows = report.parties.map(p => ({ party: p.party || noName, documents: p.documents + p.credit_documents, ...pick(p, moneyKeys) }));
  rows.push({ party: t('Total', 'الإجمالي'), documents: report.totals.documents + report.totals.credit_documents, ...pick(report.totals, moneyKeys), _kind: 'total' });
  const agedFrom = { due: t('Due date', 'تاريخ الاستحقاق'), document: t('Document date', 'تاريخ المستند') };
  const notes = ageingNotes(report, lang);
  if (report.q) {
    notes.unshift(t(`Search "${report.q}": ${report.totals.parties} of ${report.all.parties} parties. Balance of all parties: ${money(report.all.balance)}.`,
      `بحث «${report.q}»: ${report.totals.parties} من ${report.all.parties} طرفاً. رصيد كل الأطراف: ${money(report.all.balance)}.`));
  }
  return {
    key: cfg.file, title: cfg.title[lang === 'ar' ? 1 : 0], period: `${t('As of', 'كما في')} ${report.as_of}`, basis: '', notes, warnings: [],
    columns, rows, empty: report.parties.length === 0,
    sections: [{
      key: 'documents', title: t('Open documents', 'المستندات المفتوحة'),
      columns: [
        { key: 'party', label: partyLabel, width: 36, wide: true }, { key: 'number', label: t('Document', 'المستند'), width: 18 },
        { key: 'source', label: t('Source', 'المصدر'), width: 12 }, { key: 'doc_date', label: t('Date', 'التاريخ'), width: 12 },
        { key: 'due_date', label: t('Due date', 'تاريخ الاستحقاق'), width: 14 },
        { key: 'total', label: t('Total', 'الإجمالي'), width: 15, ...M }, { key: 'paid', label: t('Paid', 'المدفوع'), width: 15, ...M },
        { key: 'owed', label: t('Owed', 'المستحق'), width: 15, ...M },
        { key: 'days_overdue', label: t('Days overdue', 'أيام التأخير'), width: 12, numeric: true },
        { key: 'aged_from', label: t('Aged from', 'العمر من'), width: 16 }, { key: 'bucket', label: t('Age', 'العمر'), width: 16 },
      ],
      rows: report.parties.flatMap(p => p.docs.map(d => ({
        party: p.party || noName, number: d.number, source: d.source === 'native' ? t('Alfarooque', 'الفاروق') : d.source === 'smartlife' ? 'SmartLife' : d.source,
        doc_date: d.doc_date || '', due_date: d.due_date || '', total: d.total, paid: d.paid, owed: d.owed,
        days_overdue: d.days_overdue, aged_from: d.aged_from ? agedFrom[d.aged_from] : '', bucket: bucketLabel(d.bucket, lang),
      }))),
    }],
  };
}

module.exports = {
  SIDES, AGE_BUCKETS, OVERDUE_BUCKETS, UNDATED, CREDIT, BUCKET_LABELS, bucketLabel,
  toHalalas, fromHalalas, formatHalalas, money, dayNumber, bucketOfDays, ageOf,
  buildAgeing, filterAgeing, totalsOf, parseAgeingQuery, ageingNotes, ageingTable,
};
