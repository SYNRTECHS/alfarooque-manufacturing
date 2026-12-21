'use strict';

/* Budget against actual as a table definition, read by the screen and the Excel export so they show the same
   columns, rows and totals. Pure. Money columns hold numbers; formatting is the reader's job. */

const M = { money: true, numeric: true };
const L = lang => (en, ar) => (lang === 'ar' ? ar : en);
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

function budgetTable(data, lang) {
  const t = L(lang);
  const ar = lang === 'ar';
  const months = ar ? MONTHS_AR : MONTHS_EN;
  const label = (r) => (ar && r.name_ar) || r.name || t('Not in the chart of accounts', 'غير موجود في دليل الحسابات');
  const typeLabel = { Asset: t('Asset', 'أصول'), Liability: t('Liability', 'التزامات'), Equity: t('Equity', 'حقوق ملكية'), Revenue: t('Revenue', 'إيرادات'), Expense: t('Expense', 'مصروفات') };
  const out = {
    title: `${data.budget.name} — ${t('budget against actual', 'الموازنة مقابل الفعلي')} ${data.budget.fiscal_year}`,
    period: data.ranges.length ? `${data.ranges[0].from} → ${data.ranges[11].to}` : '',
    basis: data.basis === 'native' ? t('Native ledger only', 'الدفتر الأصلي فقط') : t('Imported history and native ledger', 'السجل التاريخي المستورد والدفتر الأصلي'),
    notes: [t('Budget and actual are both in the natural direction of the account (revenue as credit, expense as debit). Variance = actual − budget.',
      'الموازنة والفعلي كلاهما باتجاه الحساب الطبيعي (الإيراد دائن والمصروف مدين). الفرق = الفعلي − الموازنة.')],
    warnings: [],
    columns: [
      { key: 'code', label: t('Account', 'الحساب'), width: 16 },
      { key: 'name', label: t('Name', 'الاسم'), width: 40, wide: true },
      { key: 'type', label: t('Type', 'النوع'), width: 14 },
      { key: 'budget', label: t('Budget', 'الموازنة'), width: 18, ...M },
      { key: 'actual', label: t('Actual', 'الفعلي'), width: 18, ...M },
      { key: 'variance', label: t('Variance', 'الفرق'), width: 18, ...M },
      { key: 'pct', label: t('Variance %', 'نسبة الفرق %'), width: 14, ...M },
      { key: 'verdict', label: t('Result', 'النتيجة'), width: 16 },
    ],
    rows: [],
    sections: [],
  };
  if (data.totals.untyped_accounts) {
    out.warnings.push(t(`${data.totals.untyped_accounts} budgeted account(s) have no account type yet, so they are not in the revenue and expense totals and show no verdict.`,
      `${data.totals.untyped_accounts} حساب في الموازنة بلا نوع حتى الآن، لذا لا يدخل في إجماليات الإيرادات والمصروفات ولا يظهر له حكم.`));
  }
  if (data.totals.not_in_chart) out.warnings.push(t(`${data.totals.not_in_chart} budgeted account number(s) are not in the chart of accounts.`, `${data.totals.not_in_chart} رقم حساب في الموازنة غير موجود في دليل الحسابات.`));
  for (const r of data.rows) {
    out.rows.push({
      code: r.account_code, name: label(r), type: r.account_type ? typeLabel[r.account_type] : t('Not set', 'غير محدد'),
      budget: r.budget_total, actual: r.actual_total, variance: r.variance, pct: r.variance_pct,
      verdict: r.favourable === null ? '' : r.favourable ? t('Favourable', 'مناسب') : t('Unfavourable', 'غير مناسب'),
      _drill: { type: 'ledger', account: r.account_code },
    });
  }
  const tot = data.totals;
  const sumRow = (name, b, a) => ({ code: '', name, type: '', budget: b, actual: a, variance: Math.round((a - b) * 10000) / 10000, pct: b === 0 ? null : Math.round(((a - b) / b) * 10000) / 100, verdict: '', _kind: 'total' });
  out.rows.push(sumRow(t('Total revenue', 'إجمالي الإيرادات'), tot.revenue.budget, tot.revenue.actual));
  out.rows.push(sumRow(t('Total expenses', 'إجمالي المصروفات'), tot.expense.budget, tot.expense.actual));
  out.rows.push(sumRow(t('Net result (revenue − expenses)', 'صافي النتيجة (الإيرادات − المصروفات)'), tot.net.budget, tot.net.actual));
  if (!data.rows.length) out.rows = [{ code: '', name: t('This budget has no lines yet.', 'لا توجد بنود في هذه الموازنة بعد.'), _kind: 'note' }];

  const monthCols = [{ key: 'code', label: t('Account', 'الحساب'), width: 16 }, { key: 'name', label: t('Name', 'الاسم'), width: 32, wide: true },
    ...months.map((m, i) => ({ key: `m${i + 1}`, label: m, width: 14, ...M })), { key: 'total', label: t('Total', 'الإجمالي'), width: 16, ...M }];
  const monthRows = (key, totalKey) => data.rows.map(r => ({ code: r.account_code, name: label(r), ...Object.fromEntries(r[key].map((v, i) => [`m${i + 1}`, v])), total: r[totalKey] }));
  if (data.rows.length) {
    out.sections.push({ title: t('Budget by month', 'الموازنة حسب الشهر'), columns: monthCols, rows: monthRows('budget', 'budget_total') });
    out.sections.push({ title: t('Actual by month', 'الفعلي حسب الشهر'), columns: monthCols, rows: monthRows('actual', 'actual_total') });
  }
  return out;
}

module.exports = { budgetTable };
