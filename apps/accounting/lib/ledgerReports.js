'use strict';

/* Financial reports over the one ledger-report engine (supabase/acc-schema-v33-financial-reports.sql,
   acc_fr_trial_balance): trial balance, income statement, financial position, and the tables the screen, the Excel
   file, the PDF and the print sheet share. Pure: no database, no React. Every figure comes from the engine; nothing is
   estimated. Amounts keep four decimals; debit balances are positive in "net".

   Sign rules (an account's figures are debit - credit):
     revenue-like sections (sales, purchase returns, purchase discounts, other income) are shown credit-positive;
     the others debit-positive. Net result = - (sum of the movement of every revenue and expense account). */

const round4 = v => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Math.round(Number(v) * 10000) / 10000 + 0);
const num = v => (v === null || v === undefined || v === '' ? 0 : Number(v));
/* Exact four-decimal arithmetic: every amount becomes an integer number of 0.0001 (BigInt), so long sums never drift. */
const units = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? 0n : BigInt(Math.round(Number(v) * 10000)));
const fromUnits = u => {
  const neg = u < 0n; const a = neg ? -u : u;
  const text = `${neg ? '-' : ''}${a / 10000n}.${String(a % 10000n).padStart(4, '0')}`;
  return Number(text) + 0;
};
const pos = u => (u > 0n ? u : 0n);
const sum = (list, pick) => fromUnits(list.reduce((a, x) => a + units(pick(x)), 0n));
const ownOpenU = r => units(r.own_opening);
const ownMoveU = r => units(r.own_debit) - units(r.own_credit);
const ownCloseU = r => ownOpenU(r) + ownMoveU(r);

const SECTIONS = {
  assets: { en: 'Assets', ar: 'الأصول', side: 'debit', statement: 'position' },
  liabilities: { en: 'Liabilities', ar: 'الالتزامات', side: 'credit', statement: 'position' },
  equity: { en: 'Equity', ar: 'حقوق الملكية', side: 'credit', statement: 'position' },
  sales: { en: 'Sales', ar: 'المبيعات', side: 'credit', statement: 'income' },
  sales_returns: { en: 'Sales returns', ar: 'مردودات المبيعات', side: 'debit', statement: 'income' },
  sales_discounts: { en: 'Sales discounts', ar: 'الخصم الممنوح', side: 'debit', statement: 'income' },
  cost_of_sales: { en: 'Cost of sales', ar: 'تكلفة المبيعات', side: 'debit', statement: 'income' },
  purchase_returns: { en: 'Purchase returns', ar: 'مردودات المشتريات', side: 'credit', statement: 'income' },
  purchase_discounts: { en: 'Purchase discounts', ar: 'الخصم المكتسب', side: 'credit', statement: 'income' },
  inventory_adjustments: { en: 'Inventory adjustments', ar: 'تسويات مخزنية', side: 'debit', statement: 'income' },
  ga_expenses: { en: 'General and administrative expenses', ar: 'المصاريف الإدارية والعمومية', side: 'debit', statement: 'income' },
  selling_expenses: { en: 'Selling and marketing expenses', ar: 'مصروفات بيعية وتسويقية', side: 'debit', statement: 'income' },
  other_expenses: { en: 'Other expenses', ar: 'مصروفات أخرى', side: 'debit', statement: 'income' },
  other_income: { en: 'Other income', ar: 'إيرادات أخرى', side: 'credit', statement: 'income' },
  unclassified: { en: 'Not classified', ar: 'غير مصنف', side: 'debit', statement: 'none' },
};
const INCOME_ORDER = ['sales', 'sales_returns', 'sales_discounts', 'cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments',
  'ga_expenses', 'selling_expenses', 'other_expenses', 'other_income'];
const PL = new Set(INCOME_ORDER);
const POSITION_ORDER = ['assets', 'liabilities', 'equity'];
const label = (key, lang) => (SECTIONS[key] ? SECTIONS[key][lang === 'ar' ? 'ar' : 'en'] : key);
const credit = section => !!(SECTIONS[section] && SECTIONS[section].side === 'credit');
const signed = (section, debitMinusCredit) => round4(credit(section) ? -num(debitMinusCredit) : num(debitMinusCredit));
const signedU = (section, u) => fromUnits(credit(section) ? -u : u);
const accountName = (row, lang) => (lang === 'ar' ? row.name_ar || row.name : row.name || row.name_ar) || '';
const lineFilters = f => !!(f && (f.branch || f.cost_center));

/* ------------------------------------------------------------------ trial balance */

/* The rows to show: at most maxLevel deep (a heading at that level carries everything below it), without headings
   when showParents is false, and without the descendants of a collapsed heading. Without headings every row shows its
   OWN figures only, so the rows add up to the footer. Totals never change with this: they are the engine's totals. */
function visibleRows(rows, { maxLevel = null, showParents = true, collapsed = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!showParents) {
    return list.filter(r => r.matched).map(r => {
      const o = ownOpenU(r); const c = ownCloseU(r);
      return { ...r, opening: fromUnits(o), opening_debit: fromUnits(pos(o)), opening_credit: fromUnits(pos(-o)),
        debit: round4(r.own_debit), credit: round4(r.own_credit), closing_debit: fromUnits(pos(c)), closing_credit: fromUnits(pos(-c)),
        net: fromUnits(c), has_children: false, _leafAtLevel: false };
    });
  }
  const parentOf = new Map(list.map(r => [r.account_code, r.parent_code]));
  const hidden = code => {
    if (!collapsed || !collapsed.size) return false;
    let p = parentOf.get(code);
    const seen = new Set();
    while (p && !seen.has(p)) { if (collapsed.has(p)) return true; seen.add(p); p = parentOf.get(p); }
    return false;
  };
  return list.filter(r => !(maxLevel && r.level > maxLevel) && !hidden(r.account_code))
    .map(r => ({ ...r, _leafAtLevel: !!(maxLevel && r.level === maxLevel && r.has_children) }));
}

/* Totals of the rows a reader adds up by hand must not double count: only matched accounts carry their own figures. */
function totalsOfOwn(rows) {
  const own = (rows || []).filter(r => r.matched);
  const tot = f => fromUnits(own.reduce((a, r) => a + f(r), 0n));
  return {
    accounts: own.length,
    opening_debit: tot(r => pos(ownOpenU(r))), opening_credit: tot(r => pos(-ownOpenU(r))),
    debit: tot(r => units(r.own_debit)), credit: tot(r => units(r.own_credit)),
    closing_debit: tot(r => pos(ownCloseU(r))), closing_credit: tot(r => pos(-ownCloseU(r))),
    net: tot(ownCloseU),
  };
}

const TB_COLUMNS = lang => {
  const ar = lang === 'ar';
  return [
    { key: 'account_code', label: ar ? 'رقم الحساب' : 'Account No', width: 14 },
    { key: 'account_name', label: ar ? 'اسم الحساب' : 'Name', width: 40, wide: true },
    { key: 'opening_debit', label: ar ? 'افتتاحي مدين' : 'Opening Dr', money: true, numeric: true, width: 16 },
    { key: 'opening_credit', label: ar ? 'افتتاحي دائن' : 'Opening Cr', money: true, numeric: true, width: 16 },
    { key: 'debit', label: ar ? 'حركة مدين' : 'Period Dr', money: true, numeric: true, width: 16 },
    { key: 'credit', label: ar ? 'حركة دائن' : 'Period Cr', money: true, numeric: true, width: 16 },
    { key: 'closing_debit', label: ar ? 'ختامي مدين' : 'Closing Dr', money: true, numeric: true, width: 16 },
    { key: 'closing_credit', label: ar ? 'ختامي دائن' : 'Closing Cr', money: true, numeric: true, width: 16 },
    { key: 'net', label: ar ? 'الصافي' : 'Net', money: true, numeric: true, width: 16 },
  ];
};

function periodText(from, to, lang) {
  return lang === 'ar' ? `من ${from} إلى ${to}` : `${from} to ${to}`;
}

/* Imported entries the engine left out because they are not posted (drafts or an unknown status): never silent. */
function excludedNote(x, lang) {
  if (!x || !Number(x.entries)) return null;
  const nums = (x.entry_numbers || []).slice(0, 12).join(', ');
  return lang === 'ar'
    ? `${x.entries} قيد مستورد غير مرحّل (${(x.statuses || []).join('، ')}) مستبعد: مدين ${x.debit}، دائن ${x.credit}. ${nums}`
    : `${x.entries} imported entries not posted (${(x.statuses || []).join(', ')}) are left out: debit ${x.debit}, credit ${x.credit}. ${nums}`;
}

/* Imported entries whose posting state no evidence confirms: counted in the figures (or left out on request), always
   disclosed. The report does not say they are posted or drafts. */
function unconfirmedNote(x, lang) {
  if (!x || !Number(x.entries)) return null;
  const ar = lang === 'ar';
  if (x.included) {
    return ar ? `يشمل التقرير ${x.entries} قيداً مستورداً لا دليل على حالة ترحيله (مدين ${x.debit}، دائن ${x.credit}).`
      : `The figures include ${x.entries} imported entries whose posting state no evidence confirms (debit ${x.debit}, credit ${x.credit}).`;
  }
  return ar ? `${x.entries} قيداً مستورداً لا دليل على حالة ترحيله مستبعد بطلبك (مدين ${x.debit}، دائن ${x.credit}).`
    : `${x.entries} imported entries whose posting state no evidence confirms are left out on request (debit ${x.debit}, credit ${x.credit}).`;
}

function conflictNote(list, lang) {
  if (!list || !list.length) return null;
  const codes = list.map(c => c.account_code).join(', ');
  return lang === 'ar' ? `حسابات نوعها لا يناسب تصنيف عنوانها، تظهر حسب نوعها حتى يعتمد محاسب استثناءً: ${codes}.`
    : `Accounts whose type does not fit their heading are shown by their type until an accountant approves an exception: ${codes}.`;
}

/* The checks panel. Each check reports what it tested and its numbers. A check that finds nothing does not mean the
   books are right (a wrong figure can pass every check); a check that finds something never hides a figure.
   ok: true = this test found nothing, false = it found something (shown as a warning), null = information only. */
function integrityChecks(d, lang, prefix = '') {
  const ar = lang === 'ar';
  if (!d) return [];
  const c = d.ledger_check || {};
  const p = text => (prefix ? `${prefix}: ${text}` : text);
  const out = [];
  out.push({ key: 'balanced', label: p(ar ? `مجموع المدين = مجموع الدائن في الدفتر الكامل: مدين ${c.total_debit}، دائن ${c.total_credit}` : `Total debit = total credit on the complete ledger: debit ${c.total_debit}, credit ${c.total_credit}`),
    ok: !!c.balanced, value: c.difference });
  const ue = d.uneven_entries || {};
  out.push({ key: 'uneven_entries', label: p(ar ? `قيود غير متوازنة بمفردها: ${num(ue.entries)}` : `Journals that do not balance on their own: ${num(ue.entries)}`),
    ok: !num(ue.entries), value: num(ue.entries) ? ue.difference : null,
    details: (ue.list || []).map(x => `${x.entry_no || x.entry_key} (${x.entry_date}): ${x.difference}`) });
  const ew = d.entries_without_lines || {};
  out.push({ key: 'entries_without_lines', label: p(ar ? `قيود بلا أسطر: ${num(ew.entries)}` : `Journal headers without any line: ${num(ew.entries)}`),
    ok: !num(ew.entries), details: (ew.list || []).map(x => `${x.entry_no} (${x.entry_date})`) });
  out.push({ key: 'represented', label: p(ar ? 'كل سطر يصل إلى صف حساب واحد في التقرير' : 'Every line reaches exactly one account row'),
    ok: !!c.all_lines_represented, value: round4(num(c.total_debit) - num(c.represented_debit)) || null });
  out.push({ key: 'lines_without_account', label: p(ar ? `أسطر بلا رقم حساب: ${num(c.lines_without_account)}` : `Lines without an account number: ${num(c.lines_without_account)}`),
    ok: !num(c.lines_without_account), value: num(c.lines_without_account) ? round4(num(c.lines_without_account_debit) - num(c.lines_without_account_credit)) : null });
  const ex = d.excluded_entries || {};
  out.push({ key: 'excluded', label: p(ar ? `قيود مستوردة مستبعدة (مسودات أو حالة غير معروفة): ${num(ex.entries)}` : `Imported entries left out (drafts or an unknown status): ${num(ex.entries)}`),
    ok: null, details: (ex.entry_numbers || []).slice(0, 50) });
  const un = d.unconfirmed_entries || {};
  out.push({ key: 'unconfirmed', label: p(ar ? `قيود مستوردة لا دليل على حالة ترحيلها: ${num(un.entries)}${un.included === false ? ' (مستبعدة)' : ''}` : `Imported entries whose posting state no evidence confirms: ${num(un.entries)}${un.included === false ? ' (left out)' : ''}`),
    ok: !num(un.entries), value: num(un.entries) ? un.debit : null });
  const cf = d.classification_conflicts || [];
  out.push({ key: 'conflicts', label: p(ar ? `حسابات نوعها لا يناسب عنوانها: ${cf.length}` : `Accounts whose type does not fit their heading: ${cf.length}`),
    ok: !cf.length, details: cf.map(x => `${x.account_code}: ${x.account_type} under ${x.heading_section}, shown as ${x.shown_as}`) });
  const oc = d.opening_check;
  if (oc && oc.applicable) {
    const un2 = oc.unexplained || [];
    out.push({ key: 'opening', label: p(ar ? `الرصيد الافتتاحي ${oc.year_start} مقابل إقفال السنة السابقة: ${un2.length} حساب غير مفسر، فرق حقوق الملكية غير المفسر ${oc.summary.equity_unexplained}`
        : `Opening of ${oc.year_start} against the previous year's closing: ${un2.length} accounts unexplained, equity difference not explained by the result ${oc.summary.equity_unexplained}`),
      ok: !!oc.carries_forward, details: un2.map(x => `${x.account_code}: ${x.difference} (${x.why})`) });
  } else if (oc && !oc.has_opening_entry && oc.has_previous_year) {
    out.push({ key: 'opening', label: p(ar ? 'لا يوجد قيد افتتاحي لهذه السنة رغم وجود سنة سابقة' : 'No opening entry for this year although a previous year exists'), ok: false });
  }
  return out.map(x => ({ ...x, state: x.ok === null ? (ar ? 'معلومة' : 'information') : x.ok ? (ar ? 'لا ملاحظة' : 'nothing found') : (ar ? 'ملاحظة' : 'found') }));
}

function trialBalanceTable(data, lang = 'en', view = {}) {
  const ar = lang === 'ar';
  const rows = visibleRows(data.rows, view).map(r => ({
    ...r, account_name: accountName(r, lang), _indent: view.showParents === false ? 0 : Math.max(0, (r.level || 1) - 1),
    _kind: r.has_children && r.matched === false ? 'heading' : undefined,
  }));
  const t = data.totals || {};
  rows.push({ account_code: '', account_name: ar ? 'الإجمالي (الحسابات المطابقة فقط، دون تكرار)' : 'Total (matched accounts only, no double counting)',
    opening_debit: t.opening_debit, opening_credit: t.opening_credit, debit: t.debit, credit: t.credit,
    closing_debit: t.closing_debit, closing_credit: t.closing_credit, net: t.net, _kind: 'total' });
  return {
    title: ar ? 'ميزان المراجعة' : 'Trial balance',
    period: periodText(data.date_from, data.date_to, lang),
    notes: filterNotes(data.filters, lang),
    warnings: [...(data.warnings || []).map(w => warningText(w, lang)), excludedNote(data.excluded_entries, lang), unconfirmedNote(data.unconfirmed_entries, lang),
      conflictNote(data.classification_conflicts, lang)].filter(Boolean),
    columns: TB_COLUMNS(lang), rows,
    checks: integrityChecks(data, lang),
  };
}

function filterNotes(filters, lang) {
  const f = filters || {};
  const ar = lang === 'ar';
  const out = [];
  if (f.branch) out.push(`${ar ? 'الفرع' : 'Branch'}: ${f.branch}`);
  if (f.cost_center) out.push(`${ar ? 'مركز التكلفة' : 'Cost centre'}: ${f.cost_center}`);
  if (f.account_type) out.push(`${ar ? 'نوع الحساب' : 'Account type'}: ${f.account_type}`);
  if (f.party) out.push(`${ar ? 'الطرف' : 'Party'}: ${f.party}`);
  if (f.search) out.push(`${ar ? 'بحث' : 'Search'}: ${f.search}`);
  if (out.length) out.push(ar ? 'مجموعة مصفّاة: لا يلزم أن يتوازن المدين والدائن فيها.' : 'Filtered subset: its debit and credit need not balance.');
  return out;
}

function warningText(code, lang) {
  const ar = lang === 'ar';
  const t = {
    OPENING_ENTRY_MISSING: ar ? 'لا يوجد قيد افتتاحي لهذه السنة في الدفتر المستورد، بينما توجد سنوات سابقة: الأرصدة الافتتاحية غير مكتملة.'
      : 'The imported ledger has no opening entry for this fiscal year although earlier years exist: opening balances are incomplete.',
    NATIVE_LINES_HAVE_NO_COST_CENTER: ar ? 'قيود الدفاتر هنا لا تحمل مركز تكلفة، فلا تظهر عند التصفية بمركز التكلفة.'
      : 'Lines of the books kept here carry no cost centre and are left out when filtering by cost centre.',
    NATIVE_LINES_HAVE_NO_BRANCH: ar ? 'قيود الدفاتر هنا لا تحمل فرعاً، فلا تظهر عند التصفية بالفرع.'
      : 'Lines of the books kept here carry no branch and are left out when filtering by branch.',
  };
  return t[code] || code;
}

/* ------------------------------------------------------------------ statements: one section's account tree */

/* The rows of one section, current and comparative together (an account present in only one period still shows), each
   with figures rolled up from the matched accounts OF THAT SECTION below it (a descendant mapped to another section is
   never added to this one). pick(row) -> {open, move} in units. */
function sectionTree(section, data, prev, pick) {
  const rowsOf = d => (d ? (d.rows || []) : []);
  const roll = d => {
    const all = rowsOf(d);
    const parentOf = new Map(all.map(r => [r.account_code, r.parent_code]));
    const acc = new Map();
    for (const r of all) {
      if (!r.matched || r.section !== section) continue;
      const v = pick(r);
      const seen = new Set();
      for (let code = r.account_code; code && !seen.has(code); code = parentOf.get(code)) {
        seen.add(code);
        const a = acc.get(code) || { open: 0n, debit: 0n, credit: 0n };
        a.open += v.open; a.debit += v.debit; a.credit += v.credit;
        acc.set(code, a);
      }
    }
    return acc;
  };
  const cur = roll(data); const pre = prev ? roll(prev) : null;
  const meta = new Map(); const parentOf = new Map();
  for (const r of [...rowsOf(prev), ...rowsOf(data)]) {
    parentOf.set(r.account_code, r.parent_code);
    if (r.section === section) meta.set(r.account_code, r);
  }
  const codes = [...meta.keys()].filter(c => cur.has(c) || (pre && pre.has(c))).sort();
  const shown = new Set(codes);
  const nearest = code => {
    const seen = new Set();
    for (let p = parentOf.get(code); p && !seen.has(p); p = parentOf.get(p)) { if (shown.has(p)) return p; seen.add(p); }
    return null;
  };
  const parents = new Map(codes.map(c => [c, nearest(c)]));
  return codes.map(code => {
    const m = meta.get(code); const a = cur.get(code) || { open: 0n, debit: 0n, credit: 0n }; const p = pre ? pre.get(code) : null;
    return { m, a, p, has_children: codes.some(c => parents.get(c) === code), parent_code: parents.get(code) };
  });
}
const pickOwn = r => ({ open: ownOpenU(r), debit: units(r.own_debit), credit: units(r.own_credit) });
const sectionUnits = (data, section, f) => (data || { rows: [] }).rows.filter(r => r.matched && r.section === section).reduce((s, r) => s + f(r), 0n);

/* ------------------------------------------------------------------ income statement */

function incomeStatement(tb, prevTb = null) {
  const amount = (data, key) => (data ? signedU(key, sectionUnits(data, key, ownMoveU)) : null);
  const sections = INCOME_ORDER.map(key => ({
    key, side: SECTIONS[key].side, amount: amount(tb, key), previous: prevTb ? amount(prevTb, key) : null,
    accounts: sectionTree(key, tb, prevTb, pickOwn).map(({ m, a, p, has_children, parent_code }) => ({
      account_code: m.account_code, account_id: m.account_id, name: m.name, name_ar: m.name_ar, level: m.level, parent_code, has_children, section: key,
      matched: !!m.matched, amount: signedU(key, a.debit - a.credit), previous: prevTb ? signedU(key, p ? p.debit - p.credit : 0n) : null,
    })),
  }));
  const unclassifiedOf = data => (data ? data.rows.filter(r => r.matched && r.section === 'unclassified' && (units(r.own_debit) !== 0n || units(r.own_credit) !== 0n)) : []);
  const totals = data => {
    if (!data) return null;
    const a = k => sectionUnits(data, k, ownMoveU) * (credit(k) ? -1n : 1n);
    const netSales = a('sales') - a('sales_returns') - a('sales_discounts');
    const totalCost = a('cost_of_sales') - a('purchase_returns') - a('purchase_discounts') + a('inventory_adjustments');
    const gross = netSales - totalCost;
    const expenses = a('ga_expenses') + a('selling_expenses') + a('other_expenses');
    const net = gross - expenses + a('other_income');
    /* The same result straight from the trial balance: minus the movement of every revenue and expense account. */
    const fromTb = -data.rows.filter(r => r.matched && PL.has(r.section)).reduce((s, r) => s + ownMoveU(r), 0n);
    const unclassified = unclassifiedOf(data).reduce((s, r) => s + ownMoveU(r), 0n);
    const classified = unclassifiedOf(data).length === 0;
    /* No verdict here: the figures, and whether every revenue and expense line has a section (the checks panel shows
       the ledger's own checks beside them). net_result_from_trial_balance is the same rows summed another way. */
    return { net_sales: fromUnits(netSales), total_cost: fromUnits(totalCost), gross_profit: fromUnits(gross), total_expenses: fromUnits(expenses),
      other_income: fromUnits(a('other_income')), net_result: fromUnits(net), net_result_from_trial_balance: fromUnits(fromTb),
      unclassified_movement: fromUnits(unclassified), classified };
  };
  const unclassifiedRows = data => unclassifiedOf(data).map(r => ({ account_code: r.account_code, name: r.name, debit: r.own_debit, credit: r.own_credit }));
  return {
    date_from: tb.date_from, date_to: tb.date_to, filters: tb.filters, warnings: tb.warnings || [], excluded_entries: tb.excluded_entries || null,
    unconfirmed_entries: tb.unconfirmed_entries || null, classification_conflicts: tb.classification_conflicts || [],
    ledger_check: tb.ledger_check || null, previous_ledger_check: prevTb ? prevTb.ledger_check || null : null,
    source: tb, previous_source: prevTb,
    previous_warnings: prevTb ? prevTb.warnings || [] : [],
    previous_period: prevTb ? { date_from: prevTb.date_from, date_to: prevTb.date_to } : null,
    sections, totals: totals(tb), previous_totals: totals(prevTb),
    unclassified_movement: unclassifiedRows(tb), previous_unclassified_movement: prevTb ? unclassifiedRows(prevTb) : [],
  };
}

function incomeStatementTable(is, lang = 'en') {
  const ar = lang === 'ar';
  const cmp = !!is.previous_period;
  const columns = [
    { key: 'account_code', label: ar ? 'رقم الحساب' : 'Account No', width: 14 },
    { key: 'label', label: ar ? 'البند' : 'Item', width: 44, wide: true },
    { key: 'amount', label: periodText(is.date_from, is.date_to, lang), money: true, numeric: true, width: 18 },
  ];
  if (cmp) columns.push({ key: 'previous', label: periodText(is.previous_period.date_from, is.previous_period.date_to, lang), money: true, numeric: true, width: 18 });
  const rows = [];
  const total = (text, key) => rows.push({ label: text, amount: is.totals[key], previous: cmp ? is.previous_totals[key] : null, _kind: 'total' });
  const sectionRows = key => {
    const s = is.sections.find(x => x.key === key);
    rows.push({ label: label(key, lang), amount: s.amount, previous: s.previous, _kind: 'heading' });
    for (const a of s.accounts) rows.push({ account_code: a.account_code, label: lang === 'ar' ? a.name_ar || a.name : a.name, amount: a.amount, previous: a.previous, _indent: a.level });
  };
  ['sales', 'sales_returns', 'sales_discounts'].forEach(sectionRows); total(ar ? 'صافي المبيعات' : 'Net sales', 'net_sales');
  ['cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments'].forEach(sectionRows); total(ar ? 'إجمالي تكلفة المبيعات' : 'Total cost of sales', 'total_cost');
  total(ar ? 'مجمل الربح' : 'Gross profit', 'gross_profit');
  ['ga_expenses', 'selling_expenses', 'other_expenses'].forEach(sectionRows); total(ar ? 'إجمالي المصروفات' : 'Total expenses', 'total_expenses');
  sectionRows('other_income');
  total(ar ? 'صافي الربح / (الخسارة)' : 'Net profit / (loss)', 'net_result');
  const prevU = is.previous_unclassified_movement || [];
  if (is.unclassified_movement.length || prevU.length) {
    rows.push({ label: ar ? 'حركة حسابات غير مصنفة (خارج النتيجة، مدين +)' : 'Movement of accounts not classified (left out of the result, debit +)',
      amount: is.totals.unclassified_movement, previous: cmp ? is.previous_totals.unclassified_movement : null, _kind: 'heading' });
    const codes = [...new Set([...is.unclassified_movement, ...prevU].map(u => u.account_code))].sort();
    for (const code of codes) {
      const c = is.unclassified_movement.find(u => u.account_code === code); const p = prevU.find(u => u.account_code === code);
      rows.push({ account_code: code, label: (c || p).name, _indent: 1,
        amount: c ? round4(num(c.debit) - num(c.credit)) : 0, previous: cmp ? (p ? round4(num(p.debit) - num(p.credit)) : 0) : null,
        debit: c ? c.debit : 0, credit: c ? c.credit : 0 });
    }
  }
  return {
    title: ar ? 'قائمة الدخل' : 'Income statement', period: periodText(is.date_from, is.date_to, lang), notes: filterNotes(is.filters, lang),
    warnings: [...(is.warnings || []).map(w => warningText(w, lang)), ...(is.previous_warnings || []).map(w => `${ar ? 'السنة السابقة' : 'Previous year'}: ${warningText(w, lang)}`),
      excludedNote(is.excluded_entries, lang), unconfirmedNote(is.unconfirmed_entries, lang), conflictNote(is.classification_conflicts, lang)].filter(Boolean), columns, rows,
    checks: [
      { key: 'classified', label: ar ? `حسابات تحركت بلا تصنيف في القوائم: ${is.unclassified_movement.length}` : `Accounts that moved without a statement section: ${is.unclassified_movement.length}`,
        ok: is.totals.classified, value: is.totals.classified ? null : is.totals.unclassified_movement },
      ...integrityChecks(is.source, lang),
      ...(cmp ? [
        { key: 'classified', label: `${ar ? 'السنة السابقة' : 'Previous year'}: ${ar ? 'حسابات تحركت بلا تصنيف' : 'accounts that moved without a statement section'}: ${(is.previous_unclassified_movement || []).length}`,
          ok: is.previous_totals.classified, value: is.previous_totals.classified ? null : is.previous_totals.unclassified_movement },
        ...integrityChecks(is.previous_source, lang, ar ? 'السنة السابقة' : 'Previous year')] : []),
    ],
  };
}

/* ------------------------------------------------------------------ financial position */

function financialPosition(tb, prevTb = null) {
  const matched = data => (data ? (data.rows || []).filter(r => r.matched) : []);
  const sectionTotal = (data, key) => (data ? signedU(key, sectionUnits(data, key, ownCloseU)) : null);
  const result = data => {
    if (!data) return null;
    const pl = matched(data).filter(r => PL.has(r.section));
    return { current_year: fromUnits(-pl.reduce((s, r) => s + ownMoveU(r), 0n)), earlier_years_not_closed: fromUnits(-pl.reduce((s, r) => s + ownOpenU(r), 0n)) };
  };
  const totals = data => {
    if (!data) return null;
    const U = k => sectionUnits(data, k, ownCloseU);
    const a = U('assets'); const l = -U('liabilities'); const e = -U('equity'); const u = U('unclassified');
    const res = -matched(data).filter(r => PL.has(r.section)).reduce((s, r) => s + ownCloseU(r), 0n);
    const bs = matched(data).filter(x => !PL.has(x.section));
    const debitBalances = bs.reduce((s, x) => s + pos(ownCloseU(x)), 0n);
    const creditBalances = bs.reduce((s, x) => s + pos(-ownCloseU(x)), 0n);
    const diff = a + u - (l + e + res);
    /* Each account is shown rounded to four decimals while the ledger keeps more (up to 13 decimals imported): the
       displayed figures may then differ by at most 0.00005 per account. Such a difference is shown, never adjusted, and
       is called rounding only when the complete ledger balances at full precision and it stays within that bound. */
    const accounts = matched(data).length;
    const bound = BigInt(accounts) * 5n;                                        // 0.00005 per account, in 0.00001 steps
    const roundingOnly = diff !== 0n && (diff < 0n ? -diff : diff) * 10n <= bound && !!(data.ledger_check && data.ledger_check.balanced);
    return {
      assets: fromUnits(a), liabilities: fromUnits(l), equity: fromUnits(e), result: fromUnits(res), unclassified_net: fromUnits(u),
      liabilities_equity_result: fromUnits(l + e + res), difference: fromUnits(diff), balanced: diff === 0n, rounding_only: roundingOnly,
      /* As the old ERP prints it: debit balances (plus a loss) against credit balances (plus a profit). */
      debit_side: fromUnits(debitBalances + pos(-res)), credit_side: fromUnits(creditBalances + pos(res)),
    };
  };
  const sectionRows = key => sectionTree(key, tb, prevTb, pickOwn).map(({ m, a, p, has_children, parent_code }) => {
    const close = a.open + a.debit - a.credit;
    return {
      account_code: m.account_code, account_id: m.account_id, name: m.name, name_ar: m.name_ar, level: m.level, parent_code, has_children, matched: !!m.matched, section: key,
      opening_debit: fromUnits(pos(a.open)), opening_credit: fromUnits(pos(-a.open)), debit: fromUnits(a.debit), credit: fromUnits(a.credit),
      closing_debit: fromUnits(pos(close)), closing_credit: fromUnits(pos(-close)), net: fromUnits(close), amount: signedU(key, close),
      previous: prevTb ? signedU(key, p ? p.open + p.debit - p.credit : 0n) : null,
    };
  });
  return {
    as_of: tb.date_to, year_start: tb.date_from, filters: tb.filters, warnings: tb.warnings || [], excluded_entries: tb.excluded_entries || null,
    unconfirmed_entries: tb.unconfirmed_entries || null, classification_conflicts: tb.classification_conflicts || [],
    previous_ledger_check: prevTb ? prevTb.ledger_check || null : null, source: tb, previous_source: prevTb,
    subset: lineFilters(tb.filters),
    previous: prevTb ? { as_of: prevTb.date_to, year_start: prevTb.date_from } : null,
    sections: [...POSITION_ORDER, 'unclassified'].map(key => ({
      key, amount: key === 'unclassified' ? fromUnits(sectionUnits(tb, key, ownCloseU)) : sectionTotal(tb, key),
      previous: prevTb ? (key === 'unclassified' ? fromUnits(sectionUnits(prevTb, key, ownCloseU)) : sectionTotal(prevTb, key)) : null,
      accounts: sectionRows(key),
    })),
    result: result(tb), previous_result: result(prevTb), totals: totals(tb), previous_totals: totals(prevTb),
    ledger_check: tb.ledger_check,
  };
}

function financialPositionTable(fp, lang = 'en', { maxLevel = null } = {}) {
  const ar = lang === 'ar';
  const cmp = !!fp.previous;
  const columns = [
    { key: 'account_code', label: ar ? 'رقم الحساب' : 'Account No', width: 14 },
    { key: 'label', label: ar ? 'البند' : 'Item', width: 40, wide: true },
    { key: 'opening', label: ar ? 'افتتاحي' : 'Opening', money: true, numeric: true, width: 16 },
    { key: 'movement', label: ar ? 'الحركة' : 'Movement', money: true, numeric: true, width: 16 },
    { key: 'closing_debit', label: ar ? 'مدين' : 'Dr', money: true, numeric: true, width: 16 },
    { key: 'closing_credit', label: ar ? 'دائن' : 'Cr', money: true, numeric: true, width: 16 },
    { key: 'amount', label: `${ar ? 'الرصيد في' : 'Balance at'} ${fp.as_of}`, money: true, numeric: true, width: 18 },
  ];
  if (cmp) columns.push({ key: 'previous', label: `${ar ? 'الرصيد في' : 'Balance at'} ${fp.previous.as_of}`, money: true, numeric: true, width: 18 });
  const rows = [];
  for (const s of fp.sections) {
    if (s.key === 'unclassified' && !s.accounts.length) continue;
    rows.push({ label: label(s.key, lang), amount: s.amount, previous: s.previous, _kind: 'heading' });
    for (const a of s.accounts) {
      if (maxLevel && a.level > maxLevel) continue;
      rows.push({ account_code: a.account_code, label: ar ? a.name_ar || a.name : a.name, _indent: a.level,
        opening: signed(s.key, num(a.opening_debit) - num(a.opening_credit)), movement: signed(s.key, num(a.debit) - num(a.credit)),
        closing_debit: a.closing_debit, closing_credit: a.closing_credit, amount: a.amount, previous: a.previous });
    }
  }
  const t = fp.totals; const p = fp.previous_totals || {};
  const pr = fp.previous_result || {};
  rows.push({ label: ar ? 'نتيجة السنة الحالية' : 'Result of the current year', amount: fp.result.current_year, previous: cmp ? pr.current_year : null, _kind: 'total' });
  if (num(fp.result.earlier_years_not_closed) || num(pr.earlier_years_not_closed)) {
    rows.push({ label: ar ? 'نتائج سنوات سابقة غير مقفلة' : 'Results of earlier years not closed', amount: fp.result.earlier_years_not_closed,
      previous: cmp ? pr.earlier_years_not_closed : null, _kind: 'total' });
  }
  rows.push({ label: ar ? 'إجمالي الأصول' : 'Total assets', amount: t.assets, previous: p.assets, _kind: 'total' });
  rows.push({ label: ar ? 'الالتزامات + حقوق الملكية + النتيجة' : 'Liabilities + equity + result', amount: t.liabilities_equity_result, previous: p.liabilities_equity_result, _kind: 'total' });
  return {
    title: ar ? 'قائمة المركز المالي' : 'Financial position', period: `${ar ? 'في' : 'As of'} ${fp.as_of} (${ar ? 'بداية السنة' : 'year start'} ${fp.year_start})`,
    notes: filterNotes(fp.filters, lang),
    warnings: [...(fp.warnings || []).map(w => warningText(w, lang)), excludedNote(fp.excluded_entries, lang), unconfirmedNote(fp.unconfirmed_entries, lang),
      conflictNote(fp.classification_conflicts, lang)].filter(Boolean), columns, rows,
    checks: [
      /* A branch subset holds one side of entries whose other side sits in another branch: the equation is not tested on it. */
      fp.subset
        ? { label: ar ? 'معادلة المركز المالي لا تُختبر على فرع واحد (أطراف القيود في فروع أخرى)' : 'The accounting equation is not tested on a branch subset (entries have sides in other branches)', ok: null }
        : t.rounding_only
          ? { label: ar ? `الأصول + غير المصنف = الالتزامات + حقوق الملكية + النتيجة (فرق ${t.difference} من تقريب أرصدة الحسابات إلى أربع خانات؛ الدفتر متوازن بدقته الكاملة)`
              : `Assets + not classified = liabilities + equity + result (difference ${t.difference} from rounding each account to four decimals; the ledger balances at full precision)`, ok: true, value: t.difference }
          : { label: ar ? 'الأصول + غير المصنف = الالتزامات + حقوق الملكية + النتيجة' : 'Assets + not classified = liabilities + equity + result', ok: t.balanced, value: t.difference },
      ...integrityChecks(fp.source, lang),
      ...(cmp ? integrityChecks(fp.previous_source, lang, ar ? 'السنة السابقة' : 'Previous year') : []),
    ],
  };
}

/* ------------------------------------------------------------------ products */

function productBalancesTable(data, lang = 'en') {
  const ar = lang === 'ar';
  const t = data.totals || {};
  const rows = (data.rows || []).map(r => ({ ...r, name: ar ? r.name_ar || r.name : r.name }));
  rows.push({ code: '', name: ar ? 'الإجمالي' : 'Total', opening_qty: t.opening_qty, qty_in: t.qty_in, qty_out: t.qty_out, current_qty: t.current_qty,
    stock_value: t.stock_value, selling_value: t.selling_value, _kind: 'total' });
  return {
    title: ar ? 'أرصدة المنتجات' : 'Products balances', period: periodText(data.date_from, data.date_to, lang),
    warnings: productWarnings(data, lang),
    columns: [
      { key: 'code', label: ar ? 'الرمز' : 'Code', width: 12 }, { key: 'name', label: ar ? 'الاسم' : 'Name', width: 36, wide: true },
      { key: 'category', label: ar ? 'الفئة' : 'Category', width: 16 }, { key: 'brand', label: ar ? 'العلامة' : 'Brand', width: 12 },
      { key: 'unit', label: ar ? 'الوحدة' : 'Unit', width: 8 },
      { key: 'opening_qty', label: ar ? 'افتتاحي' : 'Opening qty', money: true, numeric: true, width: 12 },
      { key: 'qty_in', label: ar ? 'وارد' : 'In', money: true, numeric: true, width: 12 },
      { key: 'qty_out', label: ar ? 'صادر' : 'Out', money: true, numeric: true, width: 12 },
      { key: 'current_qty', label: ar ? 'الحالي' : 'Current', money: true, numeric: true, width: 12 },
      { key: 'unit_cost', label: ar ? 'تكلفة الوحدة' : 'Unit cost', money: true, numeric: true, width: 12 },
      { key: 'average_cost', label: ar ? 'متوسط التكلفة' : 'Average cost', money: true, numeric: true, width: 12 },
      { key: 'stock_value', label: ar ? 'قيمة المخزون' : 'Stock value', money: true, numeric: true, width: 14 },
      { key: 'selling_value', label: ar ? 'قيمة البيع' : 'Selling value', money: true, numeric: true, width: 14 },
    ],
    rows,
  };
}

function productWarnings(data, lang) {
  const ar = lang === 'ar';
  const s = data.sources || {};
  const out = [];
  if (s.log_missing) {
    const gaps = (s.log_gaps || []).map(g => `${g.operation} ${g.year}`).join(', ');
    out.push(ar ? `سجل حركات المخزون التاريخي غير مستورد بالكامل للفترات: ${gaps || 'غير معروف'}. الكميات هنا تشمل المشتريات والمبيعات ومرتجعاتها من المستندات المستوردة، ولا تشمل أذون الصرف والاستلام والتحويلات الناقصة؛ ليست رصيد المخزون الفعلي.`
      : `The historical stock movement log is not completely imported for: ${gaps || 'unknown periods'}. Quantities include the purchases, sales and their returns of the imported documents, not the missing stock issues, receipts and transfers. They are not stock on hand.`);
  }
  if (s.captured_log_unresolved) out.push(ar ? `${s.captured_log_unresolved} حركة من السجل المستورد لم يُعرف منتجها ولم تُحتسب.` : `${s.captured_log_unresolved} imported log rows name no known product and are not counted.`);
  const t = data.totals || {};
  if (t.sequence_uncertain_products) out.push(ar ? `${t.sequence_uncertain_products} منتج نُقل أكثر من مرة في يوم واحد دون وقت مسجل: ترتيب التحويلات غير معروف، فالقيمة غير معروضة.`
    : `${t.sequence_uncertain_products} products had several transfers on one day without a recorded time: their order is unknown, so no value is shown.`);
  if (s.native_opening_stock_rows) out.push(ar ? `${s.native_opening_stock_rows} حركة رصيد افتتاحي محلية غير محتسبة: تعيد ذكر الرصيد التاريخي.` : `${s.native_opening_stock_rows} native opening-stock rows are not counted: they restate the historical closing.`);
  const nc = s.log_rows_not_counted || {};
  const ncText = ['not_completed', 'transfer_without_counterpart', 'product_unresolved'].filter(k => num(nc[k])).map(k => `${k.replace(/_/g, ' ')} ${nc[k]}`).join(', ');
  if (ncText) out.push(ar ? `حركات من السجل التاريخي غير محتسبة: ${ncText}.` : `Historical log rows not counted: ${ncText}.`);
  if (t.uncosted_products) out.push(ar ? `${t.uncosted_products} منتج استُلمت كميات منه دون تكلفة: متوسط التكلفة والقيمة غير معروفين.` : `${t.uncosted_products} products received quantities without a cost: their average cost and value are unknown.`);
  if (t.stock_value_missing) out.push(ar ? `${t.stock_value_missing} منتج برصيد دون تكلفة متوسطة: قيمتها غير محسوبة.` : `${t.stock_value_missing} products with a quantity have no average cost: their value is not counted.`);
  if (t.selling_value_missing) out.push(ar ? `${t.selling_value_missing} منتج برصيد دون سعر بيع: قيمة البيع غير محسوبة.` : `${t.selling_value_missing} products with a quantity have no selling price: their selling value is not counted.`);
  if (t.negative_products) out.push(ar ? `${t.negative_products} منتج برصيد سالب.` : `${t.negative_products} products have a negative quantity.`);
  return out;
}

function stockCardTable(card, lang = 'en') {
  const ar = lang === 'ar';
  const rows = [{ date: card.date_from, type: ar ? 'رصيد افتتاحي' : 'Opening balance', balance: card.opening_qty, average_cost: card.opening_average_cost, _kind: 'heading' },
    ...(card.lines || []).map(l => ({ ...l, ref: l.doc_ref || l.doc_id || '', branch: l.branch_name || l.branch_id || '' }))];
  return {
    title: `${ar ? 'بطاقة صنف' : 'Stock card'}: ${card.product.code || ''} ${ar ? card.product.name_ar || card.product.name : card.product.name}`,
    period: periodText(card.date_from, card.date_to, lang),
    warnings: [...(card.log_missing ? productWarnings({ sources: { log_missing: true, log_gaps: card.log_gaps } }, lang) : []),
      ...(card.valuation === 'uncosted_receipts' ? [ar ? 'كميات استُلمت دون تكلفة: متوسط التكلفة غير معروف.' : 'Quantities were received without a cost: the average cost is unknown.'] : [])],
    columns: [
      { key: 'date', label: ar ? 'التاريخ' : 'Date', width: 12 }, { key: 'ref', label: ar ? 'المستند' : 'Document', width: 16 },
      { key: 'type', label: ar ? 'النوع' : 'Type', width: 14 }, { key: 'price', label: ar ? 'السعر' : 'Price', money: true, numeric: true, width: 12 },
      { key: 'qty_in', label: ar ? 'وارد' : 'In', money: true, numeric: true, width: 12 }, { key: 'qty_out', label: ar ? 'صادر' : 'Out', money: true, numeric: true, width: 12 },
      { key: 'balance', label: ar ? 'الرصيد' : 'Balance', money: true, numeric: true, width: 12 },
      { key: 'average_cost', label: ar ? 'متوسط التكلفة' : 'Average cost', money: true, numeric: true, width: 12 },
      { key: 'branch', label: ar ? 'الفرع' : 'Branch', width: 12 }, { key: 'created_by', label: ar ? 'بواسطة' : 'Created by', width: 16 },
    ],
    rows,
  };
}

/* Where a stock movement's document opens. */
function movementHref(line) {
  if (!line || !line.doc_id) return null;
  if (line.src === 'smartlife_document') {
    if (line.doc_kind === 'purchase_invoice') return `/smartlife/purchases/${encodeURIComponent(line.doc_id)}/print`;
    if (line.doc_kind === 'sales_invoice') return `/smartlife/sales-invoices/${encodeURIComponent(line.doc_id)}/print`;
  }
  if (line.src === 'native' && line.doc_kind === 'bill') return `/bills/${encodeURIComponent(line.doc_id)}`;
  if (line.src === 'native' && line.doc_kind === 'invoice') return `/invoices/${encodeURIComponent(line.doc_id)}`;
  return null;
}

/* Account statement drill-down (route built by the account-statement work): by chart id, with the number as fallback,
   carrying the report's period and line filters so the statement shows the same lines; a heading asks for the accounts
   below it. */
function statementHref(row, from, to, filters = {}, opts = {}) {
  const id = row.account_id || row.account_code;
  if (!id) return null;
  const q = new URLSearchParams({ from: from || '', to: to || '', code: row.account_code || '' });
  for (const k of ['branch', 'cost_center', 'account_type', 'party', 'search']) if (filters && filters[k]) q.set(k, filters[k]);
  if (filters && filters.exclude_unconfirmed) q.set('exclude_unconfirmed', '1');
  if (row.has_children) q.set('descendants', '1');
  /* only a statement row (income statement, financial position) counts just its own section below it; a trial
     balance heading counts everything below it, so it sends no section */
  if (opts.section && row.section) q.set('section', row.section);
  return `/accounts/${encodeURIComponent(id)}/statement?${q.toString()}`;
}

module.exports = {
  SECTIONS, INCOME_ORDER, POSITION_ORDER, label, signed, round4, units, fromUnits, excludedNote, unconfirmedNote, conflictNote, integrityChecks,
  visibleRows, totalsOfOwn, trialBalanceTable, incomeStatement, incomeStatementTable, financialPosition, financialPositionTable,
  productBalancesTable, stockCardTable, productWarnings, movementHref, statementHref, warningText, filterNotes,
};
