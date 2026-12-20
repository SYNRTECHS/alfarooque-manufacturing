'use client';

/* Income statement over the ledger-report engine (migration v33): sections from the account headings (sales, returns,
   discounts, cost of sales, purchase returns and discounts, stock adjustments, expenses, other income), the period's
   movement of each account, reconciled with the trial balance. Optional comparison with the same range a year
   earlier. Every account opens its statement. */

import { useMemo, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { GlassCard } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { incomeStatementTable, label, statementHref } from '@/lib/ledgerReports';
import { useL, useReport, useDimensions, StateBox, Notices, Checks, PeriodFields, BranchField, CostCenterField, FilterCard, ExportBar, Amount, DrillLink, currentYear } from '@/components/FinancialReportKit';

const GROUPS = [
  { sections: ['sales', 'sales_returns', 'sales_discounts'], total: 'net_sales', en: 'Net sales', ar: 'صافي المبيعات' },
  { sections: ['cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments'], total: 'total_cost', en: 'Total cost of sales', ar: 'إجمالي تكلفة المبيعات' },
  { sections: [], total: 'gross_profit', en: 'Gross profit', ar: 'مجمل الربح' },
  { sections: ['ga_expenses', 'selling_expenses', 'other_expenses'], total: 'total_expenses', en: 'Total expenses', ar: 'إجمالي المصروفات' },
  { sections: ['other_income'], total: null },
  { sections: [], total: 'net_result', en: 'Net profit / (loss)', ar: 'صافي الربح / (الخسارة)' },
];

export default function IncomeStatementPage() {
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [form, setForm] = useState({ fiscal_year: currentYear(), from: '', to: '', branch: '', cost_center: '', compare: true });
  const [query, setQuery] = useState({ report: 'income-statement', fiscal_year: currentYear(), compare: 'previous_year' });
  const [open, setOpen] = useState(() => new Set());
  const { phase, data, error, reload } = useReport(query);
  const table = useMemo(() => (data ? incomeStatementTable(data, lang) : null), [data, lang]);
  const cmp = !!(data && data.previous_period);

  function apply() {
    const q = { report: 'income-statement' };
    for (const k of ['fiscal_year', 'from', 'to', 'branch', 'cost_center']) if (form[k]) q[k] = form[k];
    if (form.compare) q.compare = 'previous_year';
    if (form.exclude_unconfirmed) q.exclude_unconfirmed = 'true';
    setQuery(q);
  }
  const toggle = key => setOpen(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
  const head = cmp ? 'grid-cols-[1fr_auto_auto]' : 'grid-cols-[1fr_auto]';

  const Line = ({ text, amount, prev, strong, button }) => (
    <div className={`grid ${head} items-center gap-3 px-3 py-1.5 ${strong ? 'font-semibold border-t border-[color:var(--bd)] bg-[color:var(--bg-2,#f8fafc)]' : ''}`}>
      <div className="min-w-0">{button || text}</div>
      <div className="w-32 text-end tabular-nums sm:w-40"><Amount value={amount} lang={lang} /></div>
      {cmp && <div className="w-32 text-end tabular-nums text-[color:var(--tx-3)] sm:w-40"><Amount value={prev} lang={lang} /></div>}
    </div>
  );

  return (
    <div className="space-y-4">
      <PageHeader title={L('Income statement', 'قائمة الدخل')}
        description={L('Revenue, cost of sales and expenses of the period from the stored ledger, classified by the account headings.',
          'الإيرادات وتكلفة المبيعات والمصروفات للفترة من الدفتر المخزن، مصنفة حسب الحسابات الرئيسية.')}
        actions={<ExportBar table={table} lang={lang} orientation="portrait" fileName={`income-statement-${data ? `${data.date_from}_${data.date_to}` : ''}`} disabled={!data} xlsxQuery={query} />} />

      <FilterCard onApply={apply} lang={lang} busy={phase === 'loading'}>
        <PeriodFields dims={dims} value={form} onChange={setForm} lang={lang} />
        <BranchField dims={dims} value={form.branch} onChange={v => setForm({ ...form, branch: v })} lang={lang} />
        <CostCenterField dims={dims} value={form.cost_center} onChange={v => setForm({ ...form, cost_center: v })} lang={lang} />
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={form.compare} onChange={e => setForm({ ...form, compare: e.target.checked })} />{L('Compare with the previous year', 'مقارنة بالسنة السابقة')}</label>
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={!!form.exclude_unconfirmed} onChange={e => setForm({ ...form, exclude_unconfirmed: e.target.checked })} />{L('Leave out entries whose posting is not confirmed', 'استبعاد قيود لم تؤكد حالة ترحيلها')}</label>
      </FilterCard>

      <GlassCard pad className="space-y-3">
        <StateBox phase={phase} error={error} lang={lang} onRetry={reload} />
        {phase === 'ok' && data && (
          <>
            <Notices warnings={table.warnings} notes={table.notes} />
            {data.compare_unavailable && <Notices warnings={[L('The same range a year earlier is not in the ledger, so there is no comparison.', 'الفترة نفسها من السنة السابقة غير موجودة في الدفتر، فلا توجد مقارنة.')]} />}
            <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)] text-sm">
              <div className={`grid ${head} gap-3 px-3 py-2 font-semibold bg-[color:var(--bg-2,#f8fafc)]`}>
                <div>{L('Item', 'البند')}</div>
                <div className="w-32 text-end sm:w-40" dir="ltr">{data.date_from} → {data.date_to}</div>
                {cmp && <div className="w-32 text-end sm:w-40" dir="ltr">{data.previous_period.date_from} → {data.previous_period.date_to}</div>}
              </div>
              {GROUPS.map((g, gi) => (
                <div key={gi}>
                  {g.sections.map(key => {
                    const s = data.sections.find(x => x.key === key);
                    const isOpen = open.has(key);
                    return (
                      <div key={key}>
                        <Line amount={s.amount} prev={s.previous}
                          button={<button type="button" onClick={() => toggle(key)} aria-expanded={isOpen} disabled={!s.accounts.length}
                            className="inline-flex items-center gap-2 text-start focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ac,#0e7490)] rounded">
                            <span aria-hidden="true" className="inline-flex h-5 w-5 items-center justify-center rounded border border-[color:var(--bd)] text-xs">{s.accounts.length ? (isOpen ? '−' : '+') : ''}</span>
                            {label(key, lang)}</button>} />
                        {isOpen && s.accounts.map(a => (
                          <div key={a.account_code} className={`grid ${head} gap-3 px-3 py-1 text-[13px] text-[color:var(--tx-2)]`} style={{ paddingInlineStart: `${1.5 + a.level * 0.75}rem` }}>
                            <div className="min-w-0 truncate"><span className="tabular-nums text-[color:var(--tx-3)]" dir="ltr">{a.account_code}</span>{' '}
                              <DrillLink href={statementHref(a, data.date_from, data.date_to, data.filters, { section: true })}>{lang === 'ar' ? a.name_ar || a.name : a.name}</DrillLink></div>
                            <div className="w-32 text-end tabular-nums sm:w-40"><Amount value={a.amount} lang={lang} /></div>
                            {cmp && <div className="w-32 text-end tabular-nums sm:w-40"><Amount value={a.previous} lang={lang} /></div>}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                  {g.total && <Line strong text={L(g.en, g.ar)} amount={data.totals[g.total]} prev={cmp ? data.previous_totals[g.total] : null} />}
                </div>
              ))}
            </div>
            {data.unclassified_movement.length > 0 && <Notices warnings={[L(`Accounts without a statement section moved in this period; this statement leaves them out: ${data.unclassified_movement.map(a => a.account_code).join(', ')}.`,
              `حسابات بلا تصنيف تحركت في الفترة ولم تدخل في هذه القائمة: ${data.unclassified_movement.map(a => a.account_code).join('، ')}.`)]} />}
            {(data.previous_unclassified_movement || []).length > 0 && <Notices warnings={[L(`Previous year: accounts without a statement section moved and are left out: ${data.previous_unclassified_movement.map(a => a.account_code).join(', ')}.`,
              `السنة السابقة: حسابات بلا تصنيف تحركت ولم تدخل في القائمة: ${data.previous_unclassified_movement.map(a => a.account_code).join('، ')}.`)]} />}
            <Checks lang={lang} checks={table.checks} />
          </>
        )}
      </GlassCard>
    </div>
  );
}
