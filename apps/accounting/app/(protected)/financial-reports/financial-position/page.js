'use client';

/* Financial position (balance sheet) over the ledger-report engine (migration v33): every balance-sheet account's
   opening at the fiscal year start, its movement and its closing at the chosen date, grouped by the account headings,
   with the year's result (revenue and expenses not yet closed) so that assets = liabilities + equity + result. Level
   selection and expand / collapse; an optional comparison with the same date a year earlier. Every account opens
   its statement. */

import { useMemo, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { GlassCard, GlassSelect, GlassField } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { financialPositionTable, label, statementHref, visibleRows, signed } from '@/lib/ledgerReports';
import { useL, useReport, useDimensions, StateBox, Notices, Checks, PeriodFields, BranchField, FilterCard, ExportBar, TreeTable, DrillLink, Amount, currentYear } from '@/components/FinancialReportKit';

export default function FinancialPositionPage() {
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [form, setForm] = useState({ fiscal_year: currentYear(), as_of: '', branch: '', compare: true });
  const [query, setQuery] = useState({ report: 'financial-position', fiscal_year: currentYear(), compare: 'previous_year' });
  const [level, setLevel] = useState('2');
  const [collapsed, setCollapsed] = useState(() => new Set());
  const { phase, data, error, reload } = useReport(query);
  const table = useMemo(() => (data ? financialPositionTable(data, lang, { maxLevel: Number(level) || null }) : null), [data, lang, level]);
  const cmp = !!(data && data.previous);
  const maxLevel = (dims && dims.max_level) || 6;

  function apply() {
    const q = { report: 'financial-position' };
    if (form.as_of) q.as_of = form.as_of; else if (form.fiscal_year) q.fiscal_year = form.fiscal_year;
    if (form.branch) q.branch = form.branch;
    if (form.compare) q.compare = 'previous_year';
    if (form.exclude_unconfirmed) q.exclude_unconfirmed = 'true';
    setCollapsed(new Set());
    setQuery(q);
  }
  const toggle = code => setCollapsed(s => { const n = new Set(s); if (n.has(code)) n.delete(code); else n.add(code); return n; });
  const columns = [
    { key: 'account_code', label: L('Account No', 'رقم الحساب') },
    { key: 'name', label: L('Account', 'الحساب') },
    { key: 'opening', label: L('Opening', 'افتتاحي'), money: true },
    { key: 'movement', label: L('Movement', 'الحركة'), money: true },
    { key: 'closing_debit', label: L('Dr', 'مدين'), money: true },
    { key: 'closing_credit', label: L('Cr', 'دائن'), money: true },
    { key: 'amount', label: `${L('Balance', 'الرصيد')} ${data ? data.as_of : ''}`, money: true },
    ...(cmp ? [{ key: 'previous', label: `${L('Balance', 'الرصيد')} ${data.previous.as_of}`, money: true }] : []),
  ];
  const t = data && data.totals;
  const p = data && data.previous_totals;

  return (
    <div className="space-y-4">
      <PageHeader title={L('Financial position', 'المركز المالي')}
        description={L('Assets, liabilities and equity at a date from the stored ledger, with the result of the year not yet closed.',
          'الأصول والالتزامات وحقوق الملكية في تاريخ معين من الدفتر المخزن، مع نتيجة السنة غير المقفلة.')}
        actions={<ExportBar table={table} lang={lang} fileName={`financial-position-${data ? data.as_of : ''}`} disabled={!data} xlsxQuery={{ ...query, level }} />} />

      <FilterCard onApply={apply} lang={lang} busy={phase === 'loading'}>
        <PeriodFields dims={dims} value={form} onChange={setForm} lang={lang} asOf />
        <BranchField dims={dims} value={form.branch} onChange={v => setForm({ ...form, branch: v })} lang={lang} />
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={form.compare} onChange={e => setForm({ ...form, compare: e.target.checked })} />{L('Compare with the previous year', 'مقارنة بالسنة السابقة')}</label>
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={!!form.exclude_unconfirmed} onChange={e => setForm({ ...form, exclude_unconfirmed: e.target.checked })} />{L('Leave out entries whose posting is not confirmed', 'استبعاد قيود لم تؤكد حالة ترحيلها')}</label>
      </FilterCard>

      <GlassCard pad className="space-y-3">
        <div className="flex flex-wrap items-end gap-3 print:hidden">
          <GlassField label={L('Level', 'المستوى')}>
            <GlassSelect value={level} onChange={e => setLevel(e.target.value)} className="w-36">
              <option value="">{L('All levels', 'كل المستويات')}</option>
              {Array.from({ length: maxLevel }, (_, i) => i + 1).map(n => <option key={n} value={n}>{L(`Level ${n}`, `المستوى ${n}`)}</option>)}
            </GlassSelect>
          </GlassField>
          {data && <div className="text-xs text-[color:var(--tx-3)] pb-2">{L('Fiscal year start', 'بداية السنة المالية')} {data.year_start} · {L('as of', 'في')} {data.as_of}</div>}
        </div>
        <StateBox phase={phase} error={error} lang={lang} onRetry={reload} />
        {phase === 'ok' && data && (
          <>
            <Notices warnings={table.warnings} notes={table.notes} />
            {data.compare_unavailable && <Notices warnings={[L('The same date a year earlier is not in the ledger, so there is no comparison.', 'التاريخ نفسه من السنة السابقة غير موجود في الدفتر، فلا توجد مقارنة.')]} />}
            {data.sections.filter(s => s.key !== 'unclassified' || s.accounts.length).map(s => {
              const rows = visibleRows(s.accounts, { maxLevel: Number(level) || null, collapsed }).map(a => ({
                ...a, opening: signed(s.key, Number(a.opening_debit) - Number(a.opening_credit)), movement: signed(s.key, Number(a.debit) - Number(a.credit)),
              }));
              return (
                <section key={s.key} aria-labelledby={`fp-${s.key}`} className="space-y-2">
                  <h2 id={`fp-${s.key}`} className="flex flex-wrap items-baseline justify-between gap-2 text-sm font-semibold">
                    <span>{label(s.key, lang)}</span>
                    <span className="tabular-nums"><Amount value={s.amount} lang={lang} />{cmp && <span className="ms-3 text-[color:var(--tx-3)]"><Amount value={s.previous} lang={lang} /></span>}</span>
                  </h2>
                  {rows.length > 0 && <TreeTable lang={lang} columns={columns} rows={rows} collapsed={collapsed} onToggle={toggle} caption={label(s.key, lang)}
                    cell={(r, col) => (col.key === 'name'
                      ? <DrillLink href={statementHref(r, data.year_start, data.as_of, data.filters, { section: true })}>{lang === 'ar' ? r.name_ar || r.name : r.name}</DrillLink>
                      : r[col.key])} />}
                </section>
              );
            })}
            <dl className="grid grid-cols-1 gap-2 rounded-xl border border-[color:var(--bd)] p-3 text-sm sm:grid-cols-2">
              {[
                [L('Total assets', 'إجمالي الأصول'), t.assets, p && p.assets],
                [L('Total liabilities', 'إجمالي الالتزامات'), t.liabilities, p && p.liabilities],
                [L('Total equity', 'إجمالي حقوق الملكية'), t.equity, p && p.equity],
                [L('Result of the current year (profit +, loss −)', 'نتيجة السنة الحالية (ربح +، خسارة −)'), data.result.current_year, data.previous_result && data.previous_result.current_year],
                ...(Number(data.result.earlier_years_not_closed) || Number(data.previous_result && data.previous_result.earlier_years_not_closed) ? [[L('Results of earlier years not closed', 'نتائج سنوات سابقة غير مقفلة'), data.result.earlier_years_not_closed, data.previous_result && data.previous_result.earlier_years_not_closed]] : []),
                ...(Number(t.unclassified_net) ? [[L('Not classified (debit +)', 'غير مصنف (مدين +)'), t.unclassified_net, p && p.unclassified_net]] : []),
                [L('Liabilities + equity + result', 'الالتزامات + حقوق الملكية + النتيجة'), t.liabilities_equity_result, p && p.liabilities_equity_result],
                [L('Debit balances (+ loss) / credit balances (+ profit)', 'الأرصدة المدينة (+ الخسارة) / الأرصدة الدائنة (+ الربح)'), null, null, `${t.debit_side} / ${t.credit_side}`],
              ].map(([k, v, pv, text], i) => (
                <div key={i} className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{k}</dt>
                  <dd className="tabular-nums text-end" dir="ltr">{text || <><Amount value={v} lang={lang} />{cmp && pv !== undefined && <span className="ms-3 text-[color:var(--tx-3)]"><Amount value={pv} lang={lang} /></span>}</>}</dd></div>
              ))}
            </dl>
            <Checks lang={lang} checks={table.checks} />
          </>
        )}
      </GlassCard>
    </div>
  );
}
