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
const sum = (list, pick) => round4(list.reduce((a, x) => a + num(pick(x)), 0));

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
const signed = (section, debitMinusCredit) => round4(SECTIONS[section] && SECTIONS[section].side === 'credit' ? -num(debitMinusCredit) : num(debitMinusCredit));
const accountName = (row, lang) => (lang === 'ar' ? row.name_ar || row.name : row.name || row.name_ar) || '';

/* ------------------------------------------------------------------ trial balance */

/* The rows to show: at most maxLevel deep (a heading at that level carries everything below it), without headings
   when showParents is false, and without the descendants of a collapsed heading. Totals never change with this: they
   are the engine's totals over the whole filtered set. */
function visibleRows(rows, { maxLevel = null, showParents = true, collapsed = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const parentOf = new Map(list.map(r => [r.account_code, r.parent_code]));
  const hidden = code => {
    if (!collapsed || !collapsed.size) return false;
    let p = parentOf.get(code);
    const seen = new Set();
    while (p && !seen.has(p)) { if (collapsed.has(p)) return true; seen.add(p); p = parentOf.get(p); }
    return false;
  };
  return list.filter(r => {
    if (!showParents) return r.matched;
    if (maxLevel && r.level > maxLevel) return false;
    return !hidden(r.account_code);
  }).map(r => ({ ...r, _leafAtLevel: !!(maxLevel && r.level === maxLevel && r.has_children) }));
}

/* Totals of the rows a reader adds up by hand must not double count: only matched accounts carry their own figures. */
function totalsOfOwn(rows) {
  const own = (rows || []).filter(r => r.matched);
  const closing = r => num(r.own_opening) + num(r.own_debit) - num(r.own_credit);
  return {
    accounts: own.length,
    opening_debit: sum(own, r => Math.max(num(r.own_opening), 0)), opening_credit: sum(own, r => Math.max(-num(r.own_opening), 0)),
    debit: sum(own, r => r.own_debit), credit: sum(own, r => r.own_credit),
    closing_debit: sum(own, r => Math.max(closing(r), 0)), closing_credit: sum(own, r => Math.max(-closing(r), 0)),
    net: sum(own, closing),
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

function trialBalanceTable(data, lang = 'en', view = {}) {
  const ar = lang === 'ar';
  const rows = visibleRows(data.rows, view).map(r => ({
    ...r, account_name: accountName(r, lang), _indent: Math.max(0, (r.level || 1) - 1), _kind: r.has_children && r.matched === false ? 'heading' : undefined,
  }));
  const t = data.totals || {};
  rows.push({ account_code: '', account_name: ar ? 'الإجمالي (الحسابات المطابقة فقط، دون تكرار)' : 'Total (matched accounts only, no double counting)',
    opening_debit: t.opening_debit, opening_credit: t.opening_credit, debit: t.debit, credit: t.credit,
    closing_debit: t.closing_debit, closing_credit: t.closing_credit, net: t.net, _kind: 'total' });
  const c = data.ledger_check || {};
  return {
    title: ar ? 'ميزان المراجعة' : 'Trial balance',
    period: periodText(data.date_from, data.date_to, lang),
    notes: filterNotes(data.filters, lang),
    warnings: (data.warnings || []).map(w => warningText(w, lang)),
    columns: TB_COLUMNS(lang), rows,
    checks: [
      { label: ar ? 'المدين = الدائن في الدفتر الكامل غير المصفّى (افتتاحي + حركة)' : 'Debit = credit on the complete unfiltered ledger (opening + movement)',
        ok: !!c.balanced, value: c.difference },
    ],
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

/* ------------------------------------------------------------------ income statement */

/* Section totals from the matched accounts' own movement (each line counted once); the expandable rows are the
   section's accounts with their rolled movement. prevTb (the same range a year earlier) is optional. */
function incomeStatement(tb, prevTb = null) {
  const pick = (data, section) => (data ? (data.rows || []).filter(r => r.section === section) : []);
  const ownMove = r => num(r.own_debit) - num(r.own_credit);
  const amount = (data, section) => (data ? signed(section, sum(pick(data, section).filter(r => r.matched), ownMove)) : null);
  const prevBy = new Map(prevTb ? (prevTb.rows || []).map(r => [r.account_code, r]) : []);
  const sections = INCOME_ORDER.map(key => {
    const rows = pick(tb, key);
    const codes = new Set(rows.map(r => r.account_code));
    return {
      key, side: SECTIONS[key].side, amount: amount(tb, key), previous: prevTb ? amount(prevTb, key) : null,
      accounts: rows.map(r => ({
        account_code: r.account_code, account_id: r.account_id, name: r.name, name_ar: r.name_ar, level: r.level,
        parent_code: codes.has(r.parent_code) ? r.parent_code : null, has_children: rows.some(x => x.parent_code === r.account_code),
        matched: r.matched, amount: signed(key, num(r.debit) - num(r.credit)),
        previous: prevBy.has(r.account_code) ? signed(key, num(prevBy.get(r.account_code).debit) - num(prevBy.get(r.account_code).credit)) : (prevTb ? 0 : null),
      })),
    };
  });
  const totals = data => {
    if (!data) return null;
    const a = k => num(amount(data, k));
    const netSales = round4(a('sales') - a('sales_returns') - a('sales_discounts'));
    const totalCost = round4(a('cost_of_sales') - a('purchase_returns') - a('purchase_discounts') + a('inventory_adjustments'));
    const gross = round4(netSales - totalCost);
    const expenses = round4(a('ga_expenses') + a('selling_expenses') + a('other_expenses'));
    const net = round4(gross - expenses + a('other_income'));
    /* The same result straight from the trial balance: minus the movement of every revenue and expense account. */
    const fromTb = round4(-(data.rows || []).filter(r => r.matched && PL.has(r.section)).reduce((s, r) => s + ownMove(r), 0));
    return { net_sales: netSales, total_cost: totalCost, gross_profit: gross, total_expenses: expenses, other_income: round4(a('other_income')),
      net_result: net, net_result_from_trial_balance: fromTb, reconciles: Math.abs(net - fromTb) < 0.00005 };
  };
  const unclassified = (tb.rows || []).filter(r => r.matched && r.section === 'unclassified' && (num(r.own_debit) || num(r.own_credit)));
  return {
    date_from: tb.date_from, date_to: tb.date_to, filters: tb.filters, warnings: tb.warnings || [],
    previous_period: prevTb ? { date_from: prevTb.date_from, date_to: prevTb.date_to } : null,
    sections, totals: totals(tb), previous_totals: totals(prevTb),
    unclassified_movement: unclassified.map(r => ({ account_code: r.account_code, name: r.name, debit: r.own_debit, credit: r.own_credit })),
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
  return {
    title: ar ? 'قائمة الدخل' : 'Income statement', period: periodText(is.date_from, is.date_to, lang), notes: filterNotes(is.filters, lang),
    warnings: (is.warnings || []).map(w => warningText(w, lang)), columns, rows,
    checks: [{ label: ar ? 'صافي النتيجة = نتيجة ميزان المراجعة' : 'Net result = result of the trial balance', ok: is.totals.reconciles,
      value: round4(is.totals.net_result - is.totals.net_result_from_trial_balance) }],
  };
}

/* ------------------------------------------------------------------ financial position */

function financialPosition(tb, prevTb = null) {
  const rows = tb.rows || [];
  const prevBy = new Map(prevTb ? (prevTb.rows || []).map(r => [r.account_code, r]) : []);
  const ownClose = r => num(r.own_opening) + num(r.own_debit) - num(r.own_credit);
  const matched = data => (data ? (data.rows || []).filter(r => r.matched) : []);
  const sectionTotal = (data, key) => (data ? signed(key, sum(matched(data).filter(r => r.section === key), ownClose)) : null);
  const result = data => {
    if (!data) return null;
    const pl = matched(data).filter(r => PL.has(r.section));
    return { current_year: round4(-pl.reduce((s, r) => s + num(r.own_debit) - num(r.own_credit), 0)),
             earlier_years_not_closed: round4(-pl.reduce((s, r) => s + num(r.own_opening), 0)) };
  };
  const unclassified = data => (data ? sum(matched(data).filter(r => r.section === 'unclassified'), ownClose) : null);
  const totals = data => {
    if (!data) return null;
    const a = num(sectionTotal(data, 'assets')); const l = num(sectionTotal(data, 'liabilities')); const e = num(sectionTotal(data, 'equity'));
    const r = result(data); const u = num(unclassified(data));
    const res = num(r.current_year) + num(r.earlier_years_not_closed);
    const bs = matched(data).filter(x => !PL.has(x.section));
    const debitBalances = sum(bs, x => Math.max(ownClose(x), 0));
    const creditBalances = sum(bs, x => Math.max(-ownClose(x), 0));
    return {
      assets: round4(a), liabilities: round4(l), equity: round4(e), result: round4(res), unclassified_net: round4(u),
      liabilities_equity_result: round4(l + e + res),
      difference: round4(a + u - (l + e + res)),
      balanced: Math.abs(a + u - (l + e + res)) < 0.00005,
      /* As the old ERP prints it: debit balances (plus a loss) against credit balances (plus a profit). */
      debit_side: round4(debitBalances + Math.max(-res, 0)), credit_side: round4(creditBalances + Math.max(res, 0)),
    };
  };
  const sectionRows = key => rows.filter(r => r.section === key).map(r => {
    const p = prevBy.get(r.account_code);
    return {
      account_code: r.account_code, account_id: r.account_id, name: r.name, name_ar: r.name_ar, level: r.level, parent_code: r.parent_code,
      has_children: r.has_children, matched: r.matched,
      opening_debit: r.opening_debit, opening_credit: r.opening_credit, debit: r.debit, credit: r.credit,
      closing_debit: r.closing_debit, closing_credit: r.closing_credit, net: r.net, amount: signed(key, r.net),
      previous: p ? signed(key, p.net) : (prevTb ? 0 : null),
    };
  });
  return {
    as_of: tb.date_to, year_start: tb.date_from, filters: tb.filters, warnings: tb.warnings || [],
    previous: prevTb ? { as_of: prevTb.date_to, year_start: prevTb.date_from } : null,
    sections: [...POSITION_ORDER, 'unclassified'].map(key => ({
      key, amount: key === 'unclassified' ? unclassified(tb) : sectionTotal(tb, key),
      previous: prevTb ? (key === 'unclassified' ? unclassified(prevTb) : sectionTotal(prevTb, key)) : null, accounts: sectionRows(key),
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
  rows.push({ label: ar ? 'نتيجة السنة الحالية' : 'Result of the current year', amount: fp.result.current_year, previous: fp.previous_result ? fp.previous_result.current_year : null, _kind: 'total' });
  if (num(fp.result.earlier_years_not_closed)) rows.push({ label: ar ? 'نتائج سنوات سابقة غير مقفلة' : 'Results of earlier years not closed', amount: fp.result.earlier_years_not_closed, previous: fp.previous_result ? fp.previous_result.earlier_years_not_closed : null, _kind: 'total' });
  rows.push({ label: ar ? 'إجمالي الأصول' : 'Total assets', amount: t.assets, previous: p.assets, _kind: 'total' });
  rows.push({ label: ar ? 'الالتزامات + حقوق الملكية + النتيجة' : 'Liabilities + equity + result', amount: t.liabilities_equity_result, previous: p.liabilities_equity_result, _kind: 'total' });
  return {
    title: ar ? 'قائمة المركز المالي' : 'Financial position', period: `${ar ? 'في' : 'As of'} ${fp.as_of} (${ar ? 'بداية السنة' : 'year start'} ${fp.year_start})`,
    notes: filterNotes(fp.filters, lang), warnings: (fp.warnings || []).map(w => warningText(w, lang)), columns, rows,
    checks: [
      { label: ar ? 'الأصول + غير المصنف = الالتزامات + حقوق الملكية + النتيجة' : 'Assets + not classified = liabilities + equity + result', ok: t.balanced, value: t.difference },
      { label: ar ? 'المدين = الدائن في الدفتر الكامل' : 'Debit = credit on the complete ledger', ok: !!(fp.ledger_check && fp.ledger_check.balanced), value: fp.ledger_check && fp.ledger_check.difference },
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
    out.push(ar ? 'سجل حركات المخزون من سمارت لايف (أذون الصرف والاستلام والتحويلات) لم يُستورد بعد: الكميات هنا = المشتريات والمبيعات ومرتجعاتها من المستندات المستوردة فقط، وليست رصيد المخزون الفعلي.'
      : 'The SmartLife stock movement log (stock issues, stock receipts, transfers) is not imported yet: quantities here are the purchases, sales and their returns from the imported documents only. They are not stock on hand.');
  }
  if (s.captured_log_unresolved) out.push(ar ? `${s.captured_log_unresolved} حركة من السجل المستورد لم يُعرف منتجها ولم تُحتسب.` : `${s.captured_log_unresolved} imported log rows name no known product and are not counted.`);
  const t = data.totals || {};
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
    warnings: card.log_missing ? productWarnings({ sources: { log_missing: true } }, lang) : [],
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

/* Account statement drill-down (route built by the account-statement work): by chart id, with the number as fallback. */
function statementHref(row, from, to) {
  const id = row.account_id || row.account_code;
  if (!id) return null;
  const q = new URLSearchParams({ from: from || '', to: to || '', code: row.account_code || '' });
  return `/accounts/${encodeURIComponent(id)}/statement?${q.toString()}`;
}

module.exports = {
  SECTIONS, INCOME_ORDER, POSITION_ORDER, label, signed, round4,
  visibleRows, totalsOfOwn, trialBalanceTable, incomeStatement, incomeStatementTable, financialPosition, financialPositionTable,
  productBalancesTable, stockCardTable, productWarnings, movementHref, statementHref, warningText, filterNotes,
};
