'use strict';

/* Financial reports of the books: ONE table definition per report, read by the screen, the Excel export and the
   PDF / print sheet, so the three can never show different columns, rows or totals. Pure: takes what lib/bookReports.js
   built and a language, returns
     { title, period, basis, notes[], warnings[], columns[], rows[], sections[]? }
   A row may carry _kind ('heading' | 'total' | 'check' | 'note'), _indent and _drill (what opens behind the figure:
   { type: 'ledger', account } | { type: 'entry', src, key } | { type: 'cash', account } | { type: 'cost-center', number }
   | { type: 'party', party } | { type: 'href', href }). Money columns hold numbers; formatting is the reader's job. */

const { scopeNotes, basisLabel, entryKindLabel } = require('./bookReports');

const TYPE_AR = { Asset: 'أصول', Liability: 'التزامات', Equity: 'حقوق ملكية', Revenue: 'إيرادات', Expense: 'مصروفات' };
const M = { money: true, numeric: true };
const L = lang => (en, ar) => (lang === 'ar' ? ar : en);
const nameOf = (row, lang) => (lang === 'ar' && (row.name_ar || row.account_name_ar)) || row.name || row.account_name || '';
const period = (from, to) => (from && to ? `${from} → ${to}` : from || to || '');

const REPORTS = {
  'trial-balance': { en: 'Trial balance', ar: 'ميزان المراجعة', bases: ['native', 'combined'], range: true },
  ledger: { en: 'General ledger', ar: 'دفتر الأستاذ العام', bases: ['native', 'combined'], range: true, account: true },
  statements: { en: 'Income statement and financial position', ar: 'قائمة الدخل والمركز المالي', bases: ['native', 'combined'], range: true },
  'cash-flow': { en: 'Cash flow statement', ar: 'قائمة التدفقات النقدية', bases: ['native', 'combined'], range: true },
  'aging-receivables': { en: 'Receivables aging', ar: 'أعمار الذمم المدينة', bases: [], asOf: true },
  'aging-payables': { en: 'Payables aging', ar: 'أعمار الذمم الدائنة', bases: [], asOf: true },
  'vat-check': { en: 'VAT against the ledger', ar: 'مطابقة الضريبة مع الدفتر', bases: [], range: true },
  'cost-centers': { en: 'Cost centres', ar: 'مراكز التكلفة', bases: [], range: true },
  inventory: { en: 'Inventory value', ar: 'قيمة المخزون', bases: [], asOf: true },
  'reconcile-payables': { en: 'Payables: ledger against open documents', ar: 'الذمم الدائنة: الدفتر مقابل المستندات المفتوحة', bases: [], asOf: true },
  'allocation-payables': { en: 'Payables: proposed allocations', ar: 'الذمم الدائنة: التخصيصات المقترحة', bases: [], asOf: true },
  'allocation-receivables': { en: 'Receivables: proposed allocations', ar: 'الذمم المدينة: التخصيصات المقترحة', bases: [], asOf: true },
  'reconcile-receivables': { en: 'Receivables: ledger against open documents', ar: 'الذمم المدينة: الدفتر مقابل المستندات المفتوحة', bases: [], asOf: true },
  'vat-return': { en: 'VAT return (from the ledger)', ar: 'الإقرار الضريبي (من الدفتر)', bases: ['native', 'combined'], range: true },
  'partners-current': { en: "Partners' current accounts", ar: 'جاري الشركاء', bases: ['native', 'combined'], range: true },
  'profit-distribution': { en: 'Profit and loss distribution', ar: 'توزيع الأرباح والخسائر', bases: ['native', 'combined'], range: true },
  depreciation: { en: 'Depreciation of assets', ar: 'إهلاك الأصول', bases: ['native', 'combined'], range: true },
};
const reportTitle = (key, lang) => (REPORTS[key] ? REPORTS[key][lang === 'ar' ? 'ar' : 'en'] : key);

function head(key, data, lang, periodText) {
  return { key, title: reportTitle(key, lang), period: periodText, basis: basisLabel(data.scope, lang), notes: scopeNotes(data.scope, lang), warnings: [] };
}

/* ---------------------------------------------------------------- trial balance */
function trialBalanceTable(tb, lang) {
  const t = L(lang);
  const out = head('trial-balance', tb, lang, period(tb.date_from, tb.date_to));
  out.columns = [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 42, wide: true },
    { key: 'type', label: t('Type', 'النوع'), width: 13 },
    { key: 'opening_debit', label: t('Opening debit', 'افتتاحي مدين'), width: 17, ...M }, { key: 'opening_credit', label: t('Opening credit', 'افتتاحي دائن'), width: 17, ...M },
    { key: 'debit', label: t('Debit', 'مدين'), width: 17, ...M }, { key: 'credit', label: t('Credit', 'دائن'), width: 17, ...M },
    { key: 'closing_debit', label: t('Closing debit', 'ختامي مدين'), width: 17, ...M }, { key: 'closing_credit', label: t('Closing credit', 'ختامي دائن'), width: 17, ...M },
  ];
  const money = ['opening_debit', 'opening_credit', 'debit', 'credit', 'closing_debit', 'closing_credit'];
  out.rows = (tb.rows || []).filter(r => money.some(k => r[k] !== 0)).map(r => {
    const own = r.own_opening !== 0 || r.own_debit !== 0 || r.own_credit !== 0;
    return {
      code: String(r.account_code), name: nameOf(r, lang), type: r.account_type ? (lang === 'ar' ? TYPE_AR[r.account_type] : r.account_type) : (r.in_chart === false ? t('not in the chart', 'ليس في الدليل') : ''),
      ...Object.fromEntries(money.map(k => [k, r[k]])),
      _indent: Math.min(r.level || 0, 8), _kind: own ? undefined : 'heading',
      _drill: own ? { type: 'ledger', account: String(r.account_code) } : undefined,
    };
  });
  out.rows.push({ code: '', name: t('Total (each account once)', 'الإجمالي (كل حساب مرة واحدة)'), type: '', ...Object.fromEntries(money.map(k => [k, tb.totals[k]])), _kind: 'total' });
  out.checks = [
    { label: t('Opening debit = opening credit', 'الافتتاحي: مدين = دائن'), ok: tb.differences.opening === 0, value: tb.differences.opening },
    { label: t('Movement debit = movement credit', 'الحركة: مدين = دائن'), ok: tb.differences.movement === 0, value: tb.differences.movement },
    { label: t('Closing debit = closing credit', 'الختامي: مدين = دائن'), ok: tb.differences.closing === 0, value: tb.differences.closing },
  ];
  if (tb.not_in_chart) out.warnings.push(t(`${tb.not_in_chart} imported account number(s) with figures are not in the chart of accounts kept here; they are listed with the name the imported ledger gives them and have no type.`,
    `${tb.not_in_chart} رقم حساب مستورد له أرصدة غير موجود في دليل الحسابات هنا؛ يظهر بالاسم الوارد في الدفتر المستورد وبلا نوع.`));
  out.empty = tb.totals.accounts_with_figures === 0;
  return out;
}

/* ---------------------------------------------------------------- general ledger */
function ledgerTable(gl, lang) {
  const t = L(lang);
  const a = gl.account || {};
  const out = head('ledger', gl, lang, period(gl.date_from, gl.date_to));
  out.title = `${reportTitle('ledger', lang)} — ${a.account_code || ''} ${nameOf(a, lang)}`.trim();
  out.columns = [
    { key: 'date', label: t('Date', 'التاريخ'), width: 12 }, { key: 'entry_no', label: t('Entry', 'القيد'), width: 16 },
    { key: 'kind', label: t('Type', 'النوع'), width: 22 }, { key: 'reference', label: t('Reference', 'المرجع'), width: 14 },
    { key: 'description', label: t('Description', 'البيان'), width: 40, wide: true },
    { key: 'debit', label: t('Debit', 'مدين'), width: 16, ...M }, { key: 'credit', label: t('Credit', 'دائن'), width: 16, ...M },
    { key: 'balance', label: t('Balance', 'الرصيد'), width: 17, ...M },
  ];
  out.rows = [
    { date: gl.date_from, entry_no: '', kind: '', reference: '', description: t('Opening balance', 'الرصيد الافتتاحي'), debit: null, credit: null, balance: gl.opening, _kind: 'total' },
    ...gl.lines.map(l => ({
      date: l.entry_date, entry_no: l.entry_no || '', kind: entryKindLabel(l.entry_kind, lang), reference: l.reference || '', description: l.description || '',
      debit: l.debit || null, credit: l.credit || null, balance: l.balance, _drill: { type: 'entry', src: l.src, key: l.entry_key },
    })),
    { date: gl.date_to, entry_no: '', kind: '', reference: '', description: t('Closing balance', 'الرصيد الختامي'), debit: gl.totals.debit, credit: gl.totals.credit, balance: gl.totals.closing, _kind: 'total' },
  ];
  if (a.in_chart === false) out.warnings.push(t('This account number is in the imported ledger but not in the chart of accounts kept here.', 'رقم الحساب هذا موجود في الدفتر المستورد وليس في دليل الحسابات هنا.'));
  out.empty = gl.lines.length === 0 && gl.opening === 0;
  return out;
}

/* ---------------------------------------------------------------- statements */
function statementsTable(s, lang) {
  const t = L(lang);
  const out = head('statements', s, lang, period(s.date_from, s.date_to));
  out.columns = [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'line', label: t('Line', 'البند'), width: 52, wide: true },
    { key: 'amount', label: t('Amount (SAR)', 'المبلغ (ريال)'), width: 20, ...M },
  ];
  const lines = list => list.map(l => ({ code: l.account_code, line: nameOf(l, lang), amount: l.amount, _indent: 1, _drill: { type: 'ledger', account: String(l.account_code) } }));
  const headRow = text => ({ code: '', line: text, amount: null, _kind: 'heading' });
  const total = (text, amount) => ({ code: '', line: text, amount, _kind: 'total' });
  const p = s.position; const i = s.income;
  out.rows = [
    headRow(`${t('Income statement', 'قائمة الدخل')} — ${period(s.date_from, s.date_to)}`),
    headRow(t('Revenue', 'الإيرادات')), ...lines(i.revenue), total(t('Total revenue', 'إجمالي الإيرادات'), i.total_revenue),
    headRow(t('Expenses', 'المصروفات')), ...lines(i.expenses), total(t('Total expenses', 'إجمالي المصروفات'), i.total_expenses),
    total(t('Result for the period (revenue − expenses)', 'نتيجة الفترة (الإيرادات − المصروفات)'), i.result),
    headRow(`${t('Financial position', 'المركز المالي')} — ${s.date_to}`),
    headRow(t('Assets', 'الأصول')), ...lines(p.assets), total(t('Total assets', 'إجمالي الأصول'), p.total_assets),
    headRow(t('Liabilities', 'الالتزامات')), ...lines(p.liabilities), total(t('Total liabilities', 'إجمالي الالتزامات'), p.total_liabilities),
    headRow(t('Equity (accounts as posted, retained earnings included)', 'حقوق الملكية (الحسابات كما هي مرحّلة، ومنها الأرباح المبقاة)')), ...lines(p.equity),
    total(t('Total equity accounts', 'إجمالي حسابات حقوق الملكية'), p.total_equity),
    headRow(t('Result not yet closed to equity', 'نتيجة لم تُقفل بعد في حقوق الملكية')),
  ];
  if (s.treatment) {
    out.rows.push(
      { code: '', line: t(`Result of earlier fiscal years still in the revenue and expense accounts (before ${s.treatment.fiscal_year_start})`, `نتيجة سنوات مالية سابقة ما زالت في حسابات الإيرادات والمصروفات (قبل ${s.treatment.fiscal_year_start})`), amount: s.treatment.prior_years_result_not_closed, _indent: 1 },
      { code: '', line: t(`Result of the current fiscal year, ${s.treatment.fiscal_year_start} → ${s.date_to}`, `نتيجة السنة المالية الحالية، ${s.treatment.fiscal_year_start} → ${s.date_to}`), amount: s.treatment.current_year_result, _indent: 1 });
  }
  out.rows.push(
    { code: '', line: t(`of which brought forward into the period (before ${s.date_from})`, `منها مرحّل إلى الفترة (قبل ${s.date_from})`), amount: p.result_brought_forward, _indent: 2 },
    { code: '', line: t('of which result for the period', 'منها نتيجة الفترة'), amount: p.period_result, _indent: 2 },
    total(t('Result not yet closed to equity', 'نتيجة لم تُقفل بعد في حقوق الملكية'), p.result_not_closed),
    total(t('Liabilities + equity + result not yet closed', 'الالتزامات + حقوق الملكية + النتيجة غير المقفلة'), p.total_liabilities_and_equity));
  if (!s.complete) {
    out.rows.push(headRow(t('Accounts without a type (in neither statement)', 'حسابات بلا نوع (ليست في أي من القائمتين)')),
      ...s.untyped.accounts.map(l => ({ code: l.account_code, line: nameOf(l, lang), amount: l.amount, _indent: 1, _drill: { type: 'ledger', account: String(l.account_code) } })),
      total(t('Net balance of accounts without a type', 'صافي أرصدة الحسابات بلا نوع'), s.untyped.net_balance));
  }
  out.rows.push({ code: '', line: t('Check: assets + untyped − liabilities − equity − result not yet closed', 'التحقق: الأصول + غير المصنّف − الالتزامات − حقوق الملكية − النتيجة غير المقفلة'), amount: s.difference, _kind: 'check' });
  out.checks = [
    { label: t('Assets = liabilities + equity (with the result not yet closed)', 'الأصول = الالتزامات + حقوق الملكية (مع النتيجة غير المقفلة)'), ok: s.balanced && s.complete, value: s.difference,
      note: !s.complete ? t('holds only together with the accounts without a type', 'يتحقق فقط مع الحسابات بلا نوع') : undefined },
    { label: t('Trial balance balanced', 'ميزان المراجعة متوازن'), ok: s.trial_balance_balanced },
  ];
  if (s.treatment) out.checks.push({ label: t('Earlier years + current year = result not yet closed', 'السنوات السابقة + السنة الحالية = النتيجة غير المقفلة'), ok: s.treatment.agrees, value: s.treatment.difference });
  if (!s.complete) {
    out.warnings.push(t(`The statements are incomplete: ${s.untyped_count} account(s) with figures have no type (net balance ${s.untyped.net_balance.toFixed(2)}), so they are in neither statement. Nothing is guessed: set their type in Settings → Accounting setup → Chart of accounts.`,
      `القوائم غير مكتملة: ${s.untyped_count} حساباً لها أرصدة بلا نوع (صافي الرصيد ${s.untyped.net_balance.toFixed(2)})، فلا تظهر في أي من القائمتين. لا يُخمَّن شيء: حدّد نوعها من الإعدادات ← إعداد المحاسبة ← دليل الحسابات.`));
  }
  if (s.untyped_in_chart) out.notes.push(t(`${s.untyped_in_chart} postable account(s) of the chart have no type yet (with or without figures).`, `${s.untyped_in_chart} حساباً قابلاً للترحيل في الدليل بلا نوع حتى الآن (بأرصدة أو بدونها).`));
  out.notes.push(t('Neither ledger posts a closing entry, so the result stays in the revenue and expense accounts and is shown beside equity instead of inside it. SmartLife carries a closed year into equity through its next year-opening entry.',
    'لا يوجد قيد إقفال في أي من الدفترين، فتبقى النتيجة في حسابات الإيرادات والمصروفات وتُعرض بجانب حقوق الملكية لا ضمنها. SmartLife يرحّل السنة المقفلة إلى حقوق الملكية عبر القيد الافتتاحي للسنة التالية.'));
  out.empty = s.accounts_with_figures === 0;
  return out;
}

/* ---------------------------------------------------------------- cash flow */
const EVIDENCE = {
  opening_balance_entry: ['opening-balance entry', 'قيد الأرصدة الافتتاحية'],
  'posting_role:receivables': ['posting role: receivables', 'دور الترحيل: الذمم المدينة'], 'posting_role:payables': ['posting role: payables', 'دور الترحيل: الذمم الدائنة'],
  'posting_role:sales': ['posting role: sales', 'دور الترحيل: المبيعات'], 'posting_role:purchases': ['posting role: purchases', 'دور الترحيل: المشتريات'],
  'posting_role:inventory': ['posting role: inventory', 'دور الترحيل: المخزون'], 'posting_role:output_vat': ['posting role: output VAT', 'دور الترحيل: ضريبة المخرجات'],
  'posting_role:input_vat': ['posting role: input VAT', 'دور الترحيل: ضريبة المدخلات'],
  'account_type:Revenue': ['account type: revenue', 'نوع الحساب: إيرادات'], 'account_type:Expense': ['account type: expense', 'نوع الحساب: مصروفات'],
  'account_type:Equity': ['account type: equity', 'نوع الحساب: حقوق ملكية'],
  not_in_chart: ['account not in the chart kept here', 'الحساب ليس في الدليل هنا'], no_account_type: ['account has no type', 'الحساب بلا نوع'],
  asset_or_liability_without_role: ['asset or liability account without a posting role', 'حساب أصول أو التزامات بلا دور ترحيل'],
};
const SECTION_LABEL = {
  operating: ['Operating activities', 'الأنشطة التشغيلية'], financing: ['Financing activities', 'الأنشطة التمويلية'],
  unclassified: ['Not classified (no evidence of the activity)', 'غير مصنّف (لا دليل على نوع النشاط)'],
  opening_journal: ['Opening balance (not a flow of the period)', 'الأرصدة الافتتاحية (ليست تدفقاً للفترة)'],
};
function cashFlowTable(cf, lang) {
  const t = L(lang); const ix = lang === 'ar' ? 1 : 0;
  const out = head('cash-flow', cf, lang, period(cf.date_from, cf.date_to));
  out.columns = [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'line', label: t('Line', 'البند'), width: 48, wide: true },
    { key: 'evidence', label: t('Classified by', 'أساس التصنيف'), width: 34 }, { key: 'entries', label: t('Entries', 'القيود'), width: 9, numeric: true },
    { key: 'amount', label: t('Cash in / (out)', 'نقد وارد / (صادر)'), width: 20, ...M },
  ];
  out.notes.push(t('Direct method: every line is the other side of an entry that moved a cash or bank account. Cash and bank accounts are the accounts mapped to the Cash and Bank posting roles'
    + (cf.cash_root ? `, and every account numbered under ${cf.cash_root}.` : '. An account that holds cash but is not mapped is treated as any other account.'),
    'الطريقة المباشرة: كل بند هو الطرف الآخر لقيد حرّك حساب نقد أو بنك. حسابات النقد والبنوك هي الحسابات المربوطة بدوري الترحيل «النقد» و«البنك»'
    + (cf.cash_root ? `، وكل حساب رقمه تحت ${cf.cash_root}.` : '. الحساب الذي يحمل نقداً وليس مربوطاً يُعامل كأي حساب آخر.')));
  if (!cf.available) {
    out.columns = [{ key: 'line', label: t('Cash flow statement', 'قائمة التدفقات النقدية'), width: 80, wide: true }];
    out.rows = [];
    out.unavailable = t('Not available: no account is mapped to the Cash or Bank posting role, so there is no evidence of which accounts are cash. Map them in Settings → Accounting setup → Posting accounts.',
      'غير متاحة: لا يوجد حساب مربوط بدور الترحيل «النقد» أو «البنك»، فلا دليل على أي الحسابات نقد. اربطها من الإعدادات ← إعداد المحاسبة ← حسابات الترحيل.');
    return out;
  }
  const rows = [{ code: '', line: t(`Opening cash, ${cf.date_from}`, `النقد أول الفترة، ${cf.date_from}`), evidence: '', entries: null, amount: cf.opening_cash, _kind: 'total' }];
  for (const section of ['operating', 'financing', 'unclassified', 'opening_journal']) {
    const cats = cf.categories.filter(c => c.section === section);
    if (!cats.length) continue;
    rows.push({ code: '', line: SECTION_LABEL[section][ix], evidence: '', entries: null, amount: null, _kind: 'heading' });
    for (const c of cats) {
      if (section === 'operating' || section === 'financing') rows.push({ code: '', line: c.label[ix], evidence: '', entries: null, amount: c.total, _indent: 1, _kind: 'subtotal' });
      for (const f of c.lines) {
        const why = EVIDENCE[f.evidence || f.reason] || ['', ''];
        rows.push({ code: f.account_code, line: `${nameOf(f, lang)}${f.src === 'imported' ? t(' (SmartLife)', ' (SmartLife)') : ''}`, evidence: why[ix], entries: f.entries,
          amount: f.amount, _indent: 2, _drill: { type: 'cash', account: String(f.account_code) } });
      }
    }
    rows.push({ code: '', line: `${t('Total', 'إجمالي')} — ${SECTION_LABEL[section][ix]}`, evidence: '', entries: null, amount: cf.sections[section], _kind: 'total' });
  }
  rows.push(
    { code: '', line: t('Net movement of cash (all lines above)', 'صافي حركة النقد (كل البنود أعلاه)'), evidence: '', entries: null, amount: cf.net_movement, _kind: 'total' },
    { code: '', line: t(`Closing cash, ${cf.date_to}`, `النقد آخر الفترة، ${cf.date_to}`), evidence: '', entries: null, amount: cf.closing_cash, _kind: 'total' },
    { code: '', line: t('Check: opening cash + net movement − closing cash', 'التحقق: النقد أول الفترة + صافي الحركة − النقد آخر الفترة'), evidence: '', entries: null, amount: cf.difference, _kind: 'check' },
    { code: '', line: t('Cash and bank accounts', 'حسابات النقد والبنوك'), evidence: '', entries: null, amount: null, _kind: 'heading' },
    ...cf.cash_accounts.map(a => ({ code: a.account_code, line: `${nameOf(a, lang)} — ${t('opening', 'افتتاحي')} ${a.opening.toFixed(2)}`, evidence: a.roles ? `${t('posting role', 'دور الترحيل')}: ${a.roles}` : t(`under ${cf.cash_root}`, `تحت ${cf.cash_root}`),
      entries: null, amount: a.closing, _indent: 1, _drill: { type: 'ledger', account: String(a.account_code) } })));
  out.rows = rows;
  out.checks = [{ label: t('Opening cash + net movement = closing cash', 'النقد أول الفترة + صافي الحركة = النقد آخر الفترة'), ok: cf.identity_holds, value: cf.difference }];
  if (cf.unclassified_count) out.warnings.push(t(`${cf.unclassified_count} line(s) are not classified: their account has no posting role and its type does not say which activity the cash belongs to. They are shown as they are, not forced into a category.`,
    `${cf.unclassified_count} بند غير مصنّف: حسابه بلا دور ترحيل ونوعه لا يحدّد النشاط الذي يخصّه النقد. يُعرض كما هو ولا يُجبر على فئة.`));
  if (cf.cash_only_entries.entries) out.notes.push(t(`${cf.cash_only_entries.entries} entry(ies) move cash only between cash and bank accounts (turnover ${cf.cash_only_entries.turnover.toFixed(2)}); they change no total.`,
    `${cf.cash_only_entries.entries} قيداً يحرّك النقد بين حسابات النقد والبنوك فقط (حركة ${cf.cash_only_entries.turnover.toFixed(2)})؛ لا تغيّر أي إجمالي.`));
  out.empty = cf.categories.length === 0 && cf.opening_cash === 0 && cf.closing_cash === 0;
  return out;
}

/* ---------------------------------------------------------------- aging */
const BUCKET_LABEL = {
  not_due: ['Not yet due', 'غير مستحق'], d0_30: ['0–30 days', '0–30 يوماً'], d1_30: ['1–30 days', '1–30 يوماً'], d31_60: ['31–60 days', '31–60 يوماً'],
  d61_90: ['61–90 days', '61–90 يوماً'], d90_plus: ['Over 90 days', 'أكثر من 90 يوماً'], no_date: ['No due date', 'بلا تاريخ استحقاق'],
};
function agingTable(ag, lang) {
  const t = L(lang); const ix = lang === 'ar' ? 1 : 0;
  const sale = ag.side === 'sale';
  const key = sale ? 'aging-receivables' : 'aging-payables';
  const out = { key, title: reportTitle(key, lang), period: `${t('As of', 'كما في')} ${ag.as_of}`, basis: '', notes: [], warnings: [] };
  out.notes.push(t('Open documents only. A payment or advance recorded in the ledger but not allocated to a document is not netted here, so this total can differ from the ledger balance of the party accounts. The report "ledger against open documents" shows both, party by party.',
    'المستندات المفتوحة فقط. الدفعة أو السلفة المسجلة في الدفتر دون تخصيصها لمستند لا تُخصم هنا، فقد يختلف هذا الإجمالي عن رصيد حسابات الأطراف في الدفتر. يعرض تقرير «الدفتر مقابل المستندات المفتوحة» الاثنين لكل طرف.'));
  const bucketLabel = b => (b === 'no_date' && ag.age_by === 'document' ? t('No document date', 'بلا تاريخ مستند') : BUCKET_LABEL[b][ix]);
  out.columns = [
    { key: 'party', label: sale ? t('Customer', 'العميل') : t('Supplier', 'المورّد'), width: 40, wide: true },
    { key: 'documents', label: t('Documents', 'المستندات'), width: 11, numeric: true },
    ...ag.buckets.map(b => ({ key: b, label: bucketLabel(b), width: 16, ...M })),
    { key: 'gross', label: t('Open (gross)', 'المفتوح (إجمالي)'), width: 17, ...M },
    { key: 'credits', label: t('Credits', 'أرصدة دائنة'), width: 16, ...M }, { key: 'net', label: t('Net', 'الصافي'), width: 17, ...M },
  ];
  out.rows = ag.parties.map(p => ({ ...p, party: p.party || t('(no name)', '(بلا اسم)'), _drill: { type: 'party', party: p.party } }));
  out.rows.push({ party: t('Total', 'الإجمالي'), documents: ag.documents.length, ...Object.fromEntries(ag.buckets.map(b => [b, ag.totals[b]])),
    gross: ag.totals.gross, credits: ag.totals.credits, net: ag.totals.net, _kind: 'total' });
  out.sections = [{
    key: 'documents', title: t('Open documents', 'المستندات المفتوحة'),
    columns: [
      { key: 'party', label: sale ? t('Customer', 'العميل') : t('Supplier', 'المورّد'), width: 36, wide: true }, { key: 'number', label: t('Document', 'المستند'), width: 18 },
      { key: 'source', label: t('Source', 'المصدر'), width: 12 }, { key: 'doc_date', label: t('Date', 'التاريخ'), width: 12 }, { key: 'due_date', label: t('Due', 'الاستحقاق'), width: 12 },
      { key: 'days', label: t('Days', 'الأيام'), width: 8, numeric: true }, { key: 'bucket', label: t('Age', 'العمر'), width: 16 },
      { key: 'total_amount', label: t('Total', 'الإجمالي'), width: 16, ...M }, { key: 'paid_amount', label: t('Paid', 'المدفوع'), width: 16, ...M },
      { key: 'balance', label: t('Open', 'المفتوح'), width: 16, ...M },
    ],
    rows: ag.documents.map(d => ({ party: d.party || '', party_key: d.party || '', number: d.number || '', source: d.source === 'native' ? t('Native', 'محلي') : 'SmartLife',
      doc_date: d.doc_date || '', due_date: d.due_date || '', days: d.days, bucket: d.bucket === 'credit' ? t('Credit', 'رصيد دائن') : bucketLabel(d.bucket),
      total_amount: Number(d.total_amount), paid_amount: Number(d.paid_amount), balance: d.balance, _drill: { type: 'href', href: d.href } })),
  }];
  out.notes.push(t('Documents that count in totals (imported before the cutover date, native from it), net of payments, credit notes and the settlements recorded here. Balances are as they stand now: the as-of date sets each document\'s age and leaves out documents dated after it; it does not undo later payments.',
    'المستندات المحتسبة في الإجماليات (المستوردة قبل تاريخ الانتقال والمحلية من تاريخه)، بعد المدفوعات والإشعارات الدائنة والتسويات المسجّلة هنا. الأرصدة كما هي الآن: تاريخ «كما في» يحدّد عمر كل مستند ويستبعد ما بعده، ولا يلغي مدفوعات لاحقة.'));
  out.notes.push(ag.age_by === 'document' ? t('Age is counted from the document date.', 'العمر محسوب من تاريخ المستند.') : t('Age is counted from the due date.', 'العمر محسوب من تاريخ الاستحقاق.'));
  out.notes.push(t('A credit (a return or an overpayment not yet refunded or applied) is shown in its own column and is never netted into an age bucket.', 'الرصيد الدائن (مرتجع أو دفعة زائدة لم تُرد أو تُطبَّق) يظهر في عمود خاص ولا يُخصم من أي فئة عمرية.'));
  if (ag.age_by === 'due' && ag.documents_without_due_date) {
    out.warnings.push(t(`${ag.documents_without_due_date} open document(s) have no due date, so their age by due date is not available; they are in the "No due date" column. Imported SmartLife documents carry no due date. Choose "Age by document date" to age them from their date.`,
      `${ag.documents_without_due_date} مستنداً مفتوحاً بلا تاريخ استحقاق، فعمرها حسب الاستحقاق غير متاح؛ تظهر في عمود «بلا تاريخ استحقاق». مستندات SmartLife المستوردة لا تحمل تاريخ استحقاق. اختر «العمر حسب تاريخ المستند» لاحتساب عمرها من تاريخها.`));
  }
  out.empty = ag.documents.length === 0;
  return out;
}

/* ---------------------------------------------------------------- VAT check */
function vatCheckTable(v, lang) {
  const t = L(lang);
  const out = { key: 'vat-check', title: reportTitle('vat-check', lang), period: period(v.date_from, v.date_to), basis: t('Basis: books kept here only', 'الأساس: الدفاتر الممسوكة هنا فقط'), notes: [], warnings: [] };
  out.columns = [
    { key: 'line', label: t('Line', 'البند'), width: 46, wide: true }, { key: 'documents', label: t('Native documents', 'المستندات المحلية'), width: 20, ...M },
    { key: 'ledger', label: t('Native ledger', 'الدفتر المحلي'), width: 20, ...M }, { key: 'difference', label: t('Difference', 'الفرق'), width: 16, ...M },
  ];
  if (!v.available) {
    out.rows = [];
    out.unavailable = t('Not available: no cutover date is set, so native documents count in no total and there is no native VAT to prove.', 'غير متاح: لم يُحدَّد تاريخ انتقال، فلا تُحتسب المستندات المحلية في أي إجمالي ولا توجد ضريبة محلية للمطابقة.');
    return out;
  }
  const acct = a => (a ? `${a.account_code} ${nameOf(a, lang)}` : t('not mapped', 'غير مربوط'));
  out.rows = [
    { line: `${t('Output VAT (sales)', 'ضريبة المخرجات (المبيعات)')} — ${acct(v.output_account)}`, documents: v.output.documents, ledger: v.output.ledger, difference: v.output.difference,
      _drill: v.output_account ? { type: 'ledger', account: String(v.output_account.account_code) } : undefined },
    { line: `${t('Input VAT (purchases)', 'ضريبة المدخلات (المشتريات)')} — ${acct(v.input_account)}`, documents: v.input.documents, ledger: v.input.ledger, difference: v.input.difference,
      _drill: v.input_account ? { type: 'ledger', account: String(v.input_account.account_code) } : undefined },
    { line: t('Net VAT (output − input)', 'صافي الضريبة (المخرجات − المدخلات)'), documents: v.net.documents, ledger: v.net.ledger, difference: v.net.difference, _kind: 'total' },
  ];
  out.checks = [{ label: t('VAT of the native documents = movement of the VAT accounts', 'ضريبة المستندات المحلية = حركة حسابات الضريبة'), ok: v.agrees, value: v.net.difference }];
  out.notes.push(t(`Native documents dated ${v.counted_from} → ${v.date_to} (the cutover date is ${v.cutover_date}): posted invoices and bills, their reversals on the reversal date, and their credit and debit notes. Ledger: movement of the VAT accounts in entries of the same dates; the opening-balance entry is not a movement.`,
    `المستندات المحلية بتاريخ ${v.counted_from} → ${v.date_to} (تاريخ الانتقال ${v.cutover_date}): الفواتير المرحّلة وعكسها في تاريخ العكس وإشعاراتها الدائنة والمدينة. الدفتر: حركة حسابات الضريبة في قيود التواريخ نفسها؛ قيد الأرصدة الافتتاحية ليس حركة.`));
  if (v.same_account) out.notes.push(t('Output and input VAT share one account, so each side is taken from the entries the sales / purchase documents posted and the account is compared net.', 'ضريبة المخرجات والمدخلات على حساب واحد، فيؤخذ كل طرف من قيود مستندات المبيعات / المشتريات ويُقارن الحساب بالصافي.'));
  if (v.other_entries.count) out.warnings.push(t(`${v.other_entries.count} other entry(ies) (not posted by an invoice, bill or note) moved the VAT accounts by ${v.other_entries.net_credit.toFixed(2)} net credit. Open the account's ledger to see them.`,
    `${v.other_entries.count} قيداً آخر (ليس من فاتورة أو إشعار) حرّك حسابات الضريبة بصافي دائن ${v.other_entries.net_credit.toFixed(2)}. افتح دفتر الحساب لعرضها.`));
  /* Input VAT of expense vouchers (v25) is part of the input side; when it could not be read the report says so. */
  if (v.expenses && v.expenses.available) {
    if (v.expenses.rows) out.notes.push(t(`Input VAT includes ${v.expenses.documents.toFixed(2)} from ${v.expenses.rows} expense voucher row(s) (posted expenses on their date, reversals on the reversal date).`,
      `تشمل ضريبة المدخلات ${v.expenses.documents.toFixed(2)} من ${v.expenses.rows} سطر سندات مصروفات (المصروفات المرحّلة بتاريخها وعكسها بتاريخ العكس).`));
  } else if (v.expenses && v.expenses.installed === false) {
    out.notes.push(t('Expense vouchers are not installed in this database, so there is no expense VAT to include.', 'سندات المصروفات غير مثبتة في قاعدة البيانات هذه، فلا توجد ضريبة مصروفات لإدراجها.'));
  } else if (v.expenses) {
    out.warnings.push(t('The input VAT of expense vouchers could not be read: the input side above is invoices and bills only.', 'تعذرت قراءة ضريبة مدخلات سندات المصروفات: جانب المدخلات أعلاه للفواتير فقط.'));
  }
  out.empty = v.output.rows === 0 && v.input.rows === 0 && v.other_entries.count === 0;
  return out;
}

/* ---------------------------------------------------------------- cost centres */
function costCentersTable(cc, lang) {
  const t = L(lang);
  const out = { key: 'cost-centers', title: reportTitle('cost-centers', lang), period: period(cc.date_from, cc.date_to), basis: t('Basis: imported SmartLife ledger only', 'الأساس: دفتر SmartLife المستورد فقط'), notes: [], warnings: [] };
  out.columns = [
    { key: 'number', label: t('Cost centre', 'مركز التكلفة'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 40, wide: true },
    { key: 'lines', label: t('Lines', 'السطور'), width: 10, numeric: true },
    { key: 'debit', label: t('Debit', 'مدين'), width: 18, ...M }, { key: 'credit', label: t('Credit', 'دائن'), width: 18, ...M }, { key: 'net', label: t('Net (debit − credit)', 'الصافي (مدين − دائن)'), width: 20, ...M },
  ];
  out.rows = cc.rows.map(r => ({ number: r.number || '—', name: r.unassigned ? t('Lines without a cost centre', 'سطور بلا مركز تكلفة') : (r.name || ''), lines: r.lines, debit: r.debit, credit: r.credit, net: r.net,
    _kind: r.unassigned ? 'note' : undefined, _drill: { type: 'cost-center', number: r.number || '' } }));
  out.rows.push({ number: '', name: t('Total movement of the period', 'إجمالي حركة الفترة'), lines: cc.totals.lines, debit: cc.totals.debit, credit: cc.totals.credit, net: Math.round((cc.totals.debit - cc.totals.credit) * 10000) / 10000, _kind: 'total' });
  out.notes.push(cc.imported_to
    ? t(`Imported SmartLife lines dated ${cc.date_from} → ${cc.imported_to}, year-opening entries left out.`, `سطور SmartLife المستوردة بتاريخ ${cc.date_from} → ${cc.imported_to}، بدون القيود الافتتاحية للسنوات.`)
    : t('The period starts on or after the cutover date: no imported line is in it.', 'الفترة تبدأ في تاريخ الانتقال أو بعده: لا يوجد فيها سطر مستورد.'));
  out.warnings.push(t(`Native entries: not available by cost centre. The ledger kept here does not record a cost centre on a journal line${cc.native.lines_in_period ? ` (${cc.native.lines_in_period} native line(s) in this period are therefore not in this report)` : ''}.`,
    `القيود المحلية: غير متاحة حسب مركز التكلفة. الدفتر الممسوك هنا لا يسجّل مركز تكلفة على سطر القيد${cc.native.lines_in_period ? ` (${cc.native.lines_in_period} سطراً محلياً في هذه الفترة غير مشمول لذلك)` : ''}.`));
  out.empty = cc.rows.length === 0;
  return out;
}

/* ---------------------------------------------------------------- inventory */
const MISSING = {
  NO_INVENTORY_ACCOUNT: ['No account is mapped to the Inventory posting role, so the ledger\'s stock balance cannot be identified.', 'لا يوجد حساب مربوط بدور الترحيل «المخزون»، فلا يمكن تحديد رصيد المخزون في الدفتر.'],
  INVENTORY_TABLES_MISSING: ['The Inventory application\'s stock table is not in this database.', 'جدول مخزون تطبيق المخزون غير موجود في قاعدة البيانات هذه.'],
  NO_STOCK_ROWS: ['The Inventory application holds no stock quantity.', 'تطبيق المخزون لا يحمل أي كمية مخزون.'],
  STOCK_ROWS_WITHOUT_COST: ['Some stock rows have a quantity but no average cost, so quantity × cost understates the stock.', 'بعض صفوف المخزون لها كمية بلا متوسط تكلفة، فحاصل الكمية × التكلفة أقل من المخزون.'],
  NEGATIVE_STOCK: ['Some stock rows have a negative quantity.', 'بعض صفوف المخزون كميتها سالبة.'],
  SOURCE_PRODUCT_BALANCES_NOT_CAPTURED: ['SmartLife\'s own product balances (quantities and values) were not captured in this database.', 'أرصدة الأصناف في SmartLife (الكميات والقيم) لم تُحفظ في قاعدة البيانات هذه.'],
  NO_PERPETUAL_INVENTORY_POSTING: ['Postings made here do not move the inventory account: a purchase bill debits Purchases and a stock movement changes quantities only. After the cutover the ledger balance stays at the opening figure until a stock adjustment is posted.',
    'الترحيل هنا لا يحرّك حساب المخزون: فاتورة المشتريات تُحمَّل على المشتريات وحركة المخزون تغيّر الكميات فقط. بعد الانتقال يبقى رصيد الدفتر عند الرقم الافتتاحي حتى تُرحَّل تسوية مخزون.'],
  STOCK_IS_CURRENT_ONLY: ['The Inventory application keeps current quantities only; its figure is as of now, not as of the date chosen.', 'تطبيق المخزون يحتفظ بالكميات الحالية فقط؛ رقمه كما هو الآن لا كما في التاريخ المختار.'],
};
function inventoryTable(inv, lang) {
  const t = L(lang); const ix = lang === 'ar' ? 1 : 0;
  const out = { key: 'inventory', title: reportTitle('inventory', lang), period: `${t('As of', 'كما في')} ${inv.as_of}`, basis: '', notes: [], warnings: [] };
  out.columns = [
    { key: 'line', label: t('Figure', 'الرقم'), width: 60, wide: true }, { key: 'date', label: t('Date', 'التاريخ'), width: 14 },
    { key: 'amount', label: t('Amount (SAR)', 'المبلغ (ريال)'), width: 20, ...M }, { key: 'status', label: t('Status', 'الحالة'), width: 34 },
  ];
  const na = reason => ({ amount: null, status: `${t('Not available', 'غير متاح')}: ${reason}` });
  const acct = inv.account ? `${inv.account.account_code} ${nameOf(inv.account, lang)}` : '';
  const drill = inv.account ? { type: 'ledger', account: String(inv.account.account_code) } : undefined;
  const rows = [];
  const ledger = (label, fig, date, basis) => {
    if (!inv.account) return rows.push({ line: label, date, ...na(t('no account is mapped to the Inventory posting role', 'لا حساب مربوط بدور «المخزون»')) });
    if (!fig || fig.available === false) return rows.push({ line: label, date, ...na(t('the ledger cannot be read for that date', 'تعذّرت قراءة الدفتر لذلك التاريخ')) });
    rows.push({ line: `${label} — ${acct}`, date, amount: fig.own, status: t('Ledger balance', 'رصيد الدفتر'), _drill: drill ? { ...drill, basis } : undefined });
    if (fig.with_accounts_below !== fig.own) rows.push({ line: t('…with the accounts numbered below it', '…مع الحسابات المرقّمة تحته'), date, amount: fig.with_accounts_below, status: t('Ledger balance', 'رصيد الدفتر'), _indent: 1 });
    return null;
  };
  if (inv.cutover_date) ledger(t('SmartLife ledger, last day before the cutover', 'دفتر SmartLife، آخر يوم قبل الانتقال'), inv.ledger_before_cutover, inv.ledger_before_cutover ? inv.ledger_before_cutover.date : '', 'combined');
  ledger(t('Combined basis', 'الأساس المجمّع'), inv.ledger_combined, inv.as_of, 'combined');
  ledger(t('Books kept here', 'الدفاتر الممسوكة هنا'), inv.ledger_native, inv.as_of, 'native');
  const s = inv.stock_now || {};
  if (!s.available) rows.push({ line: t('Inventory application: quantity × average cost', 'تطبيق المخزون: الكمية × متوسط التكلفة'), date: '', ...na(MISSING.INVENTORY_TABLES_MISSING[ix]) });
  else if (!Number(s.rows_with_stock)) rows.push({ line: t('Inventory application: quantity × average cost', 'تطبيق المخزون: الكمية × متوسط التكلفة'), date: '', ...na(MISSING.NO_STOCK_ROWS[ix]) });
  else rows.push({ line: t(`Inventory application: quantity × average cost (${s.rows_with_stock} stock row(s), ${s.rows_without_cost} without cost, ${s.rows_negative} negative)`,
    `تطبيق المخزون: الكمية × متوسط التكلفة (${s.rows_with_stock} صف مخزون، ${s.rows_without_cost} بلا تكلفة، ${s.rows_negative} سالب)`),
    date: s.last_updated ? String(s.last_updated).slice(0, 10) : '', amount: s.value,
    status: s.reliable ? t('As recorded now; not reconciled to the ledger', 'كما هو مسجّل الآن؛ غير مطابق مع الدفتر') : t('Incomplete: see what is missing', 'غير مكتمل: انظر النواقص') });
  const src = inv.source_product_balances || {};
  rows.push({ line: t('SmartLife product balances (stock quantities and values)', 'أرصدة الأصناف في SmartLife (كميات وقيم المخزون)'), date: src.synced_at ? String(src.synced_at).slice(0, 10) : '',
    ...(Number(src.records) ? { amount: null, status: t(`${src.records} record(s) captured; not valued here`, `${src.records} سجلاً محفوظاً؛ غير مقيَّم هنا`) } : na(MISSING.SOURCE_PRODUCT_BALANCES_NOT_CAPTURED[ix])) });
  out.rows = rows;
  out.unavailableNote = t('A stock valuation that agrees with the books is not available from the data present. The figures above are what the database holds, each with its source and date; none is computed to fill the gap.',
    'تقييم مخزون مطابق للدفاتر غير متاح من البيانات الموجودة. الأرقام أعلاه هي ما تحمله قاعدة البيانات، كل رقم بمصدره وتاريخه؛ لا يُحسب أي رقم لسدّ النقص.');
  out.warnings.push(out.unavailableNote);
  out.missing = inv.missing.map(code => (MISSING[code] || [code, code])[ix]);
  out.empty = false;
  return out;
}

/* ---------------------------------------------------------------- drill-down lists */
function entryLinesTable(lines, lang, { title, signed } = {}) {
  const t = L(lang);
  const columns = [
    { key: 'date', label: t('Date', 'التاريخ'), width: 12 }, { key: 'entry_no', label: t('Entry', 'القيد'), width: 16 }, { key: 'kind', label: t('Type', 'النوع'), width: 22 },
    ...(signed ? [] : [{ key: 'account', label: t('Account', 'الحساب'), width: 30, wide: true }]),
    { key: 'description', label: t('Description', 'البيان'), width: 40, wide: true },
    ...(signed ? [{ key: 'amount', label: t('Cash in / (out)', 'نقد وارد / (صادر)'), width: 18, ...M }]
      : [{ key: 'debit', label: t('Debit', 'مدين'), width: 16, ...M }, { key: 'credit', label: t('Credit', 'دائن'), width: 16, ...M }]),
  ];
  const rows = (lines || []).map(l => ({
    date: l.entry_date, entry_no: l.entry_no || '', kind: entryKindLabel(l.entry_kind, lang), account: [l.account_code, l.account_name].filter(Boolean).join(' '),
    description: l.description || '', amount: Number(l.amount), debit: Number(l.debit) || null, credit: Number(l.credit) || null,
    _drill: { type: 'entry', src: l.src, key: l.entry_key },
  }));
  return { title: title || '', columns, rows };
}

/* ---------------------------------------------------------------- payables / receivables: ledger against documents */
function partyReconciliationTable(data, lang) {
  const t = L(lang);
  const pay = data.side === 'payables';
  const key = pay ? 'reconcile-payables' : 'reconcile-receivables';
  const out = { key, title: reportTitle(key, lang), period: data.as_of || '', basis: t('Ledger (imported history and native) against the open documents of the register', 'الدفتر (السجل المستورد والأصلي) مقابل المستندات المفتوحة في السجل'), notes: [], warnings: [] };
  out.notes.push(pay
    ? t('Ledger = what the ledger says is owed to each supplier account (credit balance positive). Documents = the open purchase invoices of the register, net of returns and credit notes. Difference = ledger − documents.',
        'الدفتر = ما يقوله الدفتر أنه مستحق لكل حساب مورد (الرصيد الدائن موجب). المستندات = فواتير الشراء المفتوحة في السجل صافية من المرتجعات والإشعارات. الفرق = الدفتر − المستندات.')
    : t('Ledger = what the ledger says each customer account owes (debit balance positive). Documents = the open sales invoices of the register, net of returns and credit notes. Difference = ledger − documents.',
        'الدفتر = ما يقوله الدفتر أن كل حساب عميل مدين به (الرصيد المدين موجب). المستندات = فواتير البيع المفتوحة في السجل صافية من المرتجعات والإشعارات. الفرق = الدفتر − المستندات.'));
  out.notes.push(t('A difference is not an error by itself: a payment or advance that was recorded in the ledger but never allocated to an invoice leaves the invoice open here while the ledger already shows it settled. Allocating it is an accounting decision; nothing is adjusted by this report.',
    'الفرق ليس خطأ بحد ذاته: دفعة أو سلفة سُجلت في الدفتر دون تخصيصها لفاتورة تبقي الفاتورة مفتوحة هنا بينما يظهرها الدفتر مسددة. التخصيص قرار محاسبي ولا يعدّل هذا التقرير شيئاً.'));
  out.columns = [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 44, wide: true },
    { key: 'ledger_owed', label: t('Ledger', 'الدفتر'), width: 17, ...M }, { key: 'docs_gross', label: t('Open documents', 'المستندات المفتوحة'), width: 17, ...M },
    { key: 'docs_credits', label: t('Credits and returns', 'الدائن والمرتجعات'), width: 17, ...M }, { key: 'docs_net', label: t('Documents net', 'صافي المستندات'), width: 17, ...M },
    { key: 'difference', label: t('Difference', 'الفرق'), width: 17, ...M }, { key: 'doc_count', label: t('Documents', 'المستندات'), width: 11, numeric: true },
  ];
  out.rows = (data.rows || []).map(r => ({ code: r.account_code || '', name: r.account_code ? ((lang === 'ar' && r.name_ar) || r.name || t('Not in the chart of accounts', 'غير موجود في دليل الحسابات'))
    : t('Documents with no account number (native documents or no link)', 'مستندات بلا رقم حساب (مستندات أصلية أو بلا ربط)'),
    ledger_owed: r.ledger_owed, docs_gross: r.docs_gross, docs_credits: r.docs_credits, docs_net: r.docs_net, difference: r.difference, doc_count: r.doc_count,
    _drill: r.account_code ? { type: 'ledger', account: r.account_code } : undefined }));
  const x = data.totals || {};
  out.rows.push({ code: '', name: t('Total', 'الإجمالي'), ledger_owed: x.ledger_owed, docs_gross: x.docs_gross, docs_credits: x.docs_credits, docs_net: x.docs_net, difference: x.difference, doc_count: x.documents, _kind: 'total' });
  if (x.parties_with_difference) out.warnings.push(t(`${x.parties_with_difference} of ${x.parties} parties differ between the ledger and the documents.`, `${x.parties_with_difference} من ${x.parties} طرفاً بينها فرق بين الدفتر والمستندات.`));
  if (x.documents_without_account) out.warnings.push(t(`${x.documents_without_account} document(s) have no account number and are shown in one line.`, `${x.documents_without_account} مستند بلا رقم حساب ويظهر في سطر واحد.`));
  return out;
}

/* ---------------------------------------------------------------- proposed allocations (nothing is allocated here) */
function allocationProposalsTable(data, lang) {
  const t = L(lang);
  const pay = data.side === 'payables';
  const key = pay ? 'allocation-payables' : 'allocation-receivables';
  const out = { key, title: reportTitle(key, lang), period: data.as_of || '', basis: t('Proposals only: nothing is allocated, adjusted or posted by this report', 'اقتراحات فقط: لا يخصّص هذا التقرير ولا يعدّل ولا يرحّل شيئاً'), notes: [], warnings: [] };
  out.notes.push(t('"Reference": SmartLife linked payment vouchers to the document by its number and they add up to more than the document shows as paid; the vouchers are listed. "Ledger, oldest first": the ledger balance of the account is lower than its open documents by an amount no linked voucher explains; the difference is matched to the oldest documents first and must be confirmed against the vouchers before it is allocated.',
    '«مرجع»: ربط SmartLife سندات دفع بالمستند برقمه ومجموعها أكبر من المدفوع الظاهر على المستند؛ والسندات مدرجة. «الدفتر، الأقدم أولاً»: رصيد الحساب في الدفتر أقل من مستنداته المفتوحة بمبلغ لا يفسّره سند مرتبط؛ يُطابَق الفرق مع أقدم المستندات ويجب تأكيده مع السندات قبل التخصيص.'));
  const basisLabel = { reference: t('Reference', 'مرجع'), ledger_fifo: t('Ledger, oldest first', 'الدفتر، الأقدم أولاً') };
  const confLabel = { exact_reference: t('Exact (vouchers)', 'مؤكد (سندات)'), exact_fifo: t('Exact', 'مطابق'), full_document_fifo: t('Whole document', 'مستند كامل'), partial_fifo: t('Part of a document', 'جزء من مستند') };
  out.columns = [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 38, wide: true },
    { key: 'document', label: t('Document', 'المستند'), width: 14 }, { key: 'date', label: t('Date', 'التاريخ'), width: 12 },
    { key: 'balance', label: t('Open balance', 'الرصيد المفتوح'), width: 16, ...M }, { key: 'proposed', label: t('Proposed allocation', 'التخصيص المقترح'), width: 16, ...M },
    { key: 'remaining', label: t('Open after', 'المتبقي'), width: 14, ...M }, { key: 'basis', label: t('Basis', 'الأساس'), width: 18 },
    { key: 'confidence', label: t('Confidence', 'درجة الثقة'), width: 18 }, { key: 'evidence', label: t('Evidence', 'الدليل'), width: 50 },
  ];
  out.rows = (data.proposals || []).map(p => ({ code: p.account_code || '', name: (lang === 'ar' && p.name_ar) || p.name || '', document: p.document_number, date: String(p.document_date || '').slice(0, 10),
    balance: p.document_balance, proposed: p.proposed, remaining: p.remaining_after, basis: basisLabel[p.basis] || p.basis, confidence: confLabel[p.confidence] || p.confidence, evidence: p.evidence || '',
    _drill: p.account_code ? { type: 'ledger', account: p.account_code } : undefined }));
  const x = data.totals || {};
  out.rows.push({ code: '', name: t('Total proposed', 'إجمالي المقترح'), document: '', date: '', balance: null, proposed: x.proposed, remaining: null, basis: '', confidence: '', evidence: `${x.proposals || 0}`, _kind: 'total' });
  if (!(data.proposals || []).length) out.rows = [{ code: '', name: t('No allocation can be proposed from the figures.', 'لا يمكن اقتراح تخصيص من الأرقام.'), _kind: 'note' }];
  const why = { advance_held_no_documents: t('Advance held, no open document', 'دفعة مقدمة بلا مستند مفتوح'), ledger_higher_than_documents: t('Ledger higher than the documents', 'الدفتر أعلى من المستندات'),
    more_than_open_documents: t('More than the open documents', 'أكبر من المستندات المفتوحة'), no_account_number: t('Documents with no account number', 'مستندات بلا رقم حساب') };
  if ((data.skipped || []).length) out.sections = [{ title: t('Parties with no proposal', 'أطراف بلا اقتراح'), columns: [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 38, wide: true }, { key: 'reason', label: t('Reason', 'السبب'), width: 34 },
    { key: 'amount', label: t('Amount', 'المبلغ'), width: 16, ...M }],
    rows: data.skipped.map(s => ({ code: s.account_code || '', name: (lang === 'ar' && s.name_ar) || s.name || '', reason: why[s.reason] || s.reason, amount: s.amount == null ? null : s.amount })) }];
  return out;
}

/* ---------------------------------------------------------------- reports read straight off the ledger's account groups
   Partners' current accounts, profit and loss distribution and depreciation of assets. Each is a group of accounts of
   the trial balance: opening, debit, credit and closing, every account once, with the group's own heading row as the
   total (a heading already includes its sub-accounts, so nothing is added twice). No share percentage, bonus or
   depreciation charge is computed here that is not already posted in the ledger. */
const GROUP_SIDES = { credit: (r, k) => (Number(r[`${k}_credit`]) || 0) - (Number(r[`${k}_debit`]) || 0), debit: (r, k) => (Number(r[`${k}_debit`]) || 0) - (Number(r[`${k}_credit`]) || 0) };
const r4g = v => Math.round((Number(v) || 0) * 10000) / 10000;
function groupTable(key, tb, lang, groups, { warnings = [], extraRows = [], checks = [] } = {}) {
  const t = L(lang);
  const out = head(key, tb, lang, period(tb.date_from, tb.date_to));
  out.columns = [
    { key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 44, wide: true },
    { key: 'opening', label: t('Opening balance', 'الرصيد الافتتاحي'), width: 18, ...M },
    { key: 'debit', label: t('Debit', 'مدين'), width: 17, ...M }, { key: 'credit', label: t('Credit', 'دائن'), width: 17, ...M },
    { key: 'closing', label: t('Closing balance', 'الرصيد الختامي'), width: 18, ...M },
  ];
  out.rows = [];
  out.warnings.push(...warnings);
  const all = tb.rows || [];
  for (const g of groups) {
    const side = GROUP_SIDES[g.side];
    const inGroup = all.filter(r => String(r.account_code).startsWith(g.head));
    out.rows.push({ code: '', name: `${g.label[lang === 'ar' ? 1 : 0]} (${g.side === 'credit' ? t('credit balances positive', 'الدائن موجب') : t('debit balances positive', 'المدين موجب')})`, _kind: 'heading' });
    const shown = inGroup.filter(r => ['opening_debit', 'opening_credit', 'debit', 'credit', 'closing_debit', 'closing_credit'].some(k => Number(r[k]) !== 0));
    for (const r of shown) {
      const isHead = String(r.account_code) === g.head;
      out.rows.push({ code: String(r.account_code), name: nameOf(r, lang), opening: r4g(side(r, 'opening')), debit: Number(r.debit) || 0, credit: Number(r.credit) || 0, closing: r4g(side(r, 'closing')),
        _indent: isHead ? 0 : Math.max(1, (r.level || 0) - ((inGroup[0] && inGroup[0].level) || 0)), _kind: isHead ? 'total' : undefined, _drill: { type: 'ledger', account: String(r.account_code) } });
    }
    if (!shown.length) out.rows.push({ code: '', name: t('No account of this group has figures in the period.', 'لا توجد أرصدة أو حركة لحسابات هذه المجموعة في الفترة.'), _kind: 'note' });
    g.after && out.rows.push(...g.after(inGroup.find(r => String(r.account_code) === g.head), side));
  }
  out.rows.push(...extraRows);
  out.checks = checks;
  out.empty = false;
  return out;
}

function partnersCurrentTable(tb, lang) {
  const t = L(lang);
  return groupTable('partners-current', tb, lang, [{ head: '20102', side: 'credit', label: ['Partners / owners current accounts (account 20102 and below)', 'جاري الشركاء / الملاك (الحساب 20102 وما تحته)'] }], {
    warnings: [t('Figures are the balances and movements posted on the current-account accounts. A profit share or bonus appears only once it is posted to a partner account; none is computed here, and the share percentages are not stored in this ledger.',
      'الأرقام هي الأرصدة والحركات المرحّلة على حسابات الجاري. لا يظهر نصيب الأرباح أو المكافأة إلا بعد ترحيله إلى حساب الشريك؛ ولا يُحتسب شيء هنا، ونسب الشركاء غير محفوظة في هذا الدفتر.')] });
}

function profitDistributionTable(tb, lang) {
  const t = L(lang);
  const out = groupTable('profit-distribution', tb, lang, [
    { head: '20102002', side: 'credit', label: ['Reserves (20102002)', 'الاحتياطيات (20102002)'] },
    { head: '20102003', side: 'credit', label: ['Retained profits and losses / distributions (20102003)', 'الأرباح والخسائر المبقاة والتوزيعات (20102003)'] },
    { head: '5010114', side: 'debit', label: ['Management bonus (5010114)', 'مكافأة الإدارة (5010114)'] },
  ], { warnings: [t('Net result of the period is the ledger result (revenue − expenses). Reserves, distributions and bonus are shown as posted; nothing is distributed or allocated by this report.',
    'نتيجة الفترة هي نتيجة الدفتر (الإيرادات − المصروفات). الاحتياطيات والتوزيعات والمكافأة كما هي مرحّلة؛ ولا يوزّع هذا التقرير شيئاً.')] });
  out.rows.unshift({ code: '', name: t('Net result of the period (revenue − expenses; a loss is negative)', 'نتيجة الفترة (الإيرادات − المصروفات؛ الخسارة بالسالب)'), opening: null, debit: null, credit: null, closing: r4g(tb.income_result), _kind: 'total' });
  return out;
}

function depreciationTable(tb, lang) {
  const t = L(lang);
  const find = code => (tb.rows || []).find(r => String(r.account_code) === code);
  const cost = find('10102'), acc = find('20201');
  const nbv = cost && acc ? r4g(GROUP_SIDES.debit(cost, 'closing') - GROUP_SIDES.credit(acc, 'closing')) : null;
  return groupTable('depreciation', tb, lang, [
    { head: '10102', side: 'debit', label: ['Property, plant and equipment at cost (10102)', 'الممتلكات والآلات والمعدات بالتكلفة (10102)'] },
    { head: '20201', side: 'credit', label: ['Accumulated depreciation (20201)', 'مجمع الإهلاك (20201)'] },
    { head: '50301', side: 'debit', label: ['Depreciation expense (50301)', 'مصروف الإهلاك (50301)'] },
  ], {
    warnings: [t('There is no fixed-asset register in the imported ledger or in SmartLife, so this report shows the posted figures of the ledger accounts, not a per-asset schedule.', 'لا يوجد سجل أصول ثابتة في الدفتر المستورد ولا في SmartLife، لذا يعرض التقرير أرقام الحسابات المرحّلة وليس جدولاً لكل أصل.')],
    extraRows: [{ code: '', name: t('Net book value at the end (cost − accumulated depreciation)', 'صافي القيمة الدفترية في النهاية (التكلفة − مجمع الإهلاك)'), opening: null, debit: null, credit: null, closing: nbv, _kind: 'total' }],
  });
}

/* VAT return: one row per month; payable = output − input (a negative figure is a refund / carry-forward). */
function vatReturnTable(v, lang) {
  const t = L(lang);
  const out = head('vat-return', v, lang, period(v.date_from, v.date_to));
  out.columns = [
    { key: 'month', label: t('Month', 'الشهر'), width: 14 },
    { key: 'output_vat', label: t(`Output VAT (${v.output_code})`, `ضريبة المبيعات (${v.output_code})`), width: 22, ...M },
    { key: 'input_vat', label: t(`Input VAT (${v.input_code})`, `ضريبة المشتريات (${v.input_code})`), width: 22, ...M },
    { key: 'net', label: t('Payable / (refundable)', 'المستحق / (المستردّ)'), width: 22, ...M },
  ];
  const sum = k => Math.round(v.months.reduce((s, m) => s + (Number(m[k]) || 0), 0) * 10000) / 10000;
  out.rows = v.months.map(m => ({ month: m.month, output_vat: m.output_vat, input_vat: m.input_vat, net: Math.round((m.output_vat - m.input_vat) * 10000) / 10000,
    _drill: { type: 'ledger', account: v.output_code } }));
  out.rows.push({ month: t('Total', 'الإجمالي'), output_vat: sum('output_vat'), input_vat: sum('input_vat'), net: Math.round((sum('output_vat') - sum('input_vat')) * 10000) / 10000, _kind: 'total' });
  out.warnings.push(t('Taken from the movement of the VAT accounts in the ledger. The tax return filed from SmartLife also counts document-level bases; compare the two before filing.', 'مأخوذ من حركة حسابات الضريبة في الدفتر. الإقرار المقدم من SmartLife يعتمد أيضاً على أساس المستندات؛ قارن بينهما قبل التقديم.'));
  out.empty = false;
  return out;
}

const TABLES = {
  'vat-return': vatReturnTable,
  'reconcile-payables': partyReconciliationTable, 'reconcile-receivables': partyReconciliationTable,
  'allocation-payables': allocationProposalsTable, 'allocation-receivables': allocationProposalsTable,
  'partners-current': partnersCurrentTable, 'profit-distribution': profitDistributionTable, depreciation: depreciationTable,
  'trial-balance': trialBalanceTable, ledger: ledgerTable, statements: statementsTable, 'cash-flow': cashFlowTable,
  'aging-receivables': agingTable, 'aging-payables': agingTable, 'vat-check': vatCheckTable, 'cost-centers': costCentersTable, inventory: inventoryTable,
};
function reportTable(key, data, lang = 'en') {
  const build = TABLES[key];
  if (!build) throw new Error(`Unknown report: ${key}`);
  return build(data, lang === 'ar' ? 'ar' : 'en');
}

module.exports = { REPORTS, reportTitle, reportTable, entryLinesTable, BUCKET_LABEL };
