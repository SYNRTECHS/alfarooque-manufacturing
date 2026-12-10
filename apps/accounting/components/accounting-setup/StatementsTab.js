'use client';

/* Income statement and financial position of the books kept in this app (posted native entries only), built from the
   native trial balance. Accounts without a type are listed separately and mark the statements incomplete. */

import { useEffect, useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassField } from '@/components/glass';
import { api, LoadState, Notice, TableWrap, money, exact, day, accountName } from './shared';

function Section({ title, lines, total, totalLabel, lang }) {
  return (
    <TableWrap caption={title}>
      <thead><tr className="text-xs text-[color:var(--tx-3)]"><th scope="col" className="px-2 py-1.5 text-start">{title}</th><th scope="col" className="px-2 py-1.5 text-end">SAR</th></tr></thead>
      <tbody>
        {lines.length === 0 && <tr><td colSpan={2} className="px-2 py-2 text-sm text-[color:var(--tx-3)]">{lang === 'ar' ? 'لا توجد أرصدة' : 'No balances'}</td></tr>}
        {lines.map(l => (
          <tr key={l.account_id} className="border-t border-white/10">
            <td className="px-2 py-1.5"><span className="font-mono text-xs text-[color:var(--tx-3)]" dir="ltr">{l.account_code}</span> <span>{accountName(l, lang)}</span></td>
            <td className="px-2 py-1.5 text-end tabular-nums" dir="ltr">{money(l.amount)}</td>
          </tr>
        ))}
        <tr className="border-t border-white/20 font-semibold">
          <th scope="row" className="px-2 py-1.5 text-start">{totalLabel}</th><td className="px-2 py-1.5 text-end tabular-nums" dir="ltr">{money(total)}</td>
        </tr>
      </tbody>
    </TableWrap>
  );
}

export default function StatementsTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [range, setRange] = useState({ from: '', to: '' });
  const [state, setState] = useState({ data: null, error: null, loading: true });

  function load(from, to) {
    setState(s => ({ ...s, loading: true, error: null }));
    const query = from && to ? `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : '';
    return api(`/statements${query}`)
      .then(data => { setState({ data, error: null, loading: false }); setRange({ from: data.date_from, to: data.date_to }); })
      .catch(error => setState(s => ({ data: s.data, error, loading: false })));
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const s = state.data;
  const valid = range.from && range.to && range.from <= range.to;
  const Row = ({ label, value, strong }) => (
    <div className={`flex items-baseline justify-between gap-3 border-t border-white/10 px-2 py-1.5 text-sm ${strong ? 'font-semibold' : ''}`}>
      <span>{label}</span><span className="tabular-nums" dir="ltr">{money(value)}</span>
    </div>
  );

  return (
    <div className="space-y-4">
      <GlassCard pad>
        <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Statements of the books kept here', 'قوائم الدفاتر الممسوكة هنا')}</h2>
        <p className="mt-1 text-xs text-[color:var(--tx-3)]">
          {L('Only entries posted in this app, from the native trial balance. The income statement covers the period; the financial position is at the last date. SmartLife history before the cutover is in the SmartLife reports.',
             'القيود المرحّلة في هذا التطبيق فقط، من ميزان المراجعة. قائمة الدخل للفترة، والمركز المالي في التاريخ الأخير. تاريخ SmartLife قبل الانتقال موجود في تقارير SmartLife.')}
        </p>
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); if (valid) load(range.from, range.to); }}>
          <GlassField label={L('From', 'من')}><GlassInput type="date" dir="ltr" value={range.from} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} /></GlassField>
          <GlassField label={L('To', 'إلى')}><GlassInput type="date" dir="ltr" value={range.to} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} /></GlassField>
          <GlassButton type="submit" disabled={!valid || state.loading}>{L('Show', 'عرض')}</GlassButton>
        </form>
        {s && state.error && <div className="mt-3"><Notice tone="error">{L('Could not load that range. Showing the last loaded statements.', 'تعذّر تحميل تلك الفترة. تُعرض آخر قوائم تم تحميلها.')}</Notice></div>}
      </GlassCard>

      <LoadState loading={state.loading && !s} error={!s ? state.error : null} lang={lang} onRetry={() => load(range.from, range.to)}>
        {s && s.accounts_with_figures === 0 && (
          <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]">{L('No entries are posted in this app for this period yet.', 'لا توجد قيود مرحّلة في هذا التطبيق لهذه الفترة بعد.')}</p></GlassCard>
        )}
        {s && s.accounts_with_figures > 0 && (
          <>
            {!s.complete && (
              <Notice tone="warn">
                {L(`${s.untyped.accounts.length} account(s) with figures have no type, so they are in neither statement (net balance ${exact(s.untyped.net_balance)}). Set their type in Chart of accounts.`,
                   `${s.untyped.accounts.length} حساباً لها أرصدة بلا نوع، فلا تظهر في أي من القائمتين (صافي الرصيد ${exact(s.untyped.net_balance)}). حدّد نوعها في دليل الحسابات.`)}
                <span className="mt-1 block font-mono text-xs" dir="ltr">{s.untyped.accounts.slice(0, 30).map(a => a.account_code).join(', ')}{s.untyped.accounts.length > 30 ? ' …' : ''}</span>
              </Notice>
            )}
            <GlassCard pad>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Income statement', 'قائمة الدخل')} <span className="font-normal text-[color:var(--tx-3)]" dir="ltr">{day(s.date_from)} → {day(s.date_to)}</span></h2>
                <GlassBadge tone={s.income.result >= 0 ? 'emerald' : 'red'}>{s.income.result >= 0 ? L('Profit', 'ربح') : L('Loss', 'خسارة')}</GlassBadge>
              </div>
              <div className="mt-3 grid gap-4 lg:grid-cols-2">
                <Section title={L('Revenue', 'الإيرادات')} lines={s.income.revenue} total={s.income.total_revenue} totalLabel={L('Total revenue', 'إجمالي الإيرادات')} lang={lang} />
                <Section title={L('Expenses', 'المصروفات')} lines={s.income.expenses} total={s.income.total_expenses} totalLabel={L('Total expenses', 'إجمالي المصروفات')} lang={lang} />
              </div>
              <div className="mt-3"><Row strong label={L('Result for the period', 'نتيجة الفترة')} value={s.income.result} /></div>
            </GlassCard>

            <GlassCard pad>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Financial position', 'المركز المالي')} <span className="font-normal text-[color:var(--tx-3)]" dir="ltr">{day(s.date_to)}</span></h2>
                {Math.abs(s.difference) < 0.00005 ? <GlassBadge tone="emerald">{L('Balanced', 'متوازن')}</GlassBadge> : <GlassBadge tone="red">{L('Difference', 'فرق')} <span dir="ltr">{exact(s.difference)}</span></GlassBadge>}
              </div>
              <div className="mt-3 grid gap-4 lg:grid-cols-2">
                <Section title={L('Assets', 'الأصول')} lines={s.position.assets} total={s.position.total_assets} totalLabel={L('Total assets', 'إجمالي الأصول')} lang={lang} />
                <div className="space-y-4">
                  <Section title={L('Liabilities', 'الالتزامات')} lines={s.position.liabilities} total={s.position.total_liabilities} totalLabel={L('Total liabilities', 'إجمالي الالتزامات')} lang={lang} />
                  <Section title={L('Equity', 'حقوق الملكية')} lines={s.position.equity} total={s.position.total_equity} totalLabel={L('Total equity', 'إجمالي حقوق الملكية')} lang={lang} />
                  <div>
                    <Row label={L('Result brought forward by the opening balance', 'نتيجة مرحّلة من الرصيد الافتتاحي')} value={s.position.result_brought_forward} />
                    <Row label={L('Result for the period', 'نتيجة الفترة')} value={s.position.period_result} />
                    <Row strong label={L('Result not yet closed to equity', 'نتيجة لم تُقفل بعد في حقوق الملكية')} value={s.position.result_not_closed} />
                    <Row strong label={L('Liabilities, equity and result', 'الالتزامات وحقوق الملكية والنتيجة')} value={s.position.total_liabilities_and_equity} />
                  </div>
                </div>
              </div>
            </GlassCard>
          </>
        )}
      </LoadState>
    </div>
  );
}
