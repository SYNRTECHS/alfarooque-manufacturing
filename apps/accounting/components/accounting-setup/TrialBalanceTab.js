'use client';

/* Trial balance of the books kept in this app (posted native entries only): opening, movement and closing per account,
   heading totals, whether it balances, and an Excel export of the same rows. */

import { useEffect, useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassField, GlassTh, GlassTd } from '@/components/glass';
import { api, LoadState, Notice, Stat, TableWrap, money, count, day, accountName } from './shared';

const COLUMNS = ['opening_debit', 'opening_credit', 'debit', 'credit', 'closing_debit', 'closing_credit'];

export default function TrialBalanceTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [range, setRange] = useState({ from: '', to: '' });
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const [showAll, setShowAll] = useState(false);

  function load(from, to) {
    setState(s => ({ ...s, loading: true, error: null }));
    const query = from && to ? `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : '';
    return api(`/trial-balance${query}`)
      .then(data => { setState({ data, error: null, loading: false }); setRange({ from: data.date_from, to: data.date_to }); })
      .catch(error => setState(s => ({ data: s.data, error, loading: false })));
  }
  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const tb = state.data;
  const rows = tb ? tb.rows.filter(r => showAll || COLUMNS.some(k => Number(r[k]) !== 0)) : [];
  const cell = v => (Number(v) ? money(v) : '');
  const valid = range.from && range.to && range.from <= range.to;
  const exportHref = tb ? `/api/settings/accounting/trial-balance?from=${tb.date_from}&to=${tb.date_to}&format=xlsx&lang=${lang === 'ar' ? 'ar' : 'en'}` : '#';

  return (
    <div className="space-y-4">
      <GlassCard pad>
        <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Trial balance of the books kept here', 'ميزان مراجعة الدفاتر الممسوكة هنا')}</h2>
        <p className="mt-1 text-xs text-[color:var(--tx-3)]">
          {L('Only entries posted in this app. Opening is everything before the first date; when the statement starts on the cutover date, the opening-balance entry is shown as opening. A heading shows the total of the accounts below it. SmartLife history before the cutover is not in this statement.',
            'القيود المرحّلة في هذا التطبيق فقط. الرصيد الافتتاحي هو كل ما سبق تاريخ البداية؛ وإذا بدأ الكشف من تاريخ الانتقال يظهر قيد الأرصدة الافتتاحية كرصيد افتتاحي. الحساب الرئيسي يعرض مجموع ما تحته. سجل SmartLife قبل الانتقال ليس ضمن هذا الكشف.')}
        </p>
        <form className="mt-3 flex flex-wrap items-end gap-3" onSubmit={e => { e.preventDefault(); if (valid) load(range.from, range.to); }}>
          <GlassField label={L('From', 'من')}><GlassInput type="date" dir="ltr" value={range.from} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} /></GlassField>
          <GlassField label={L('To', 'إلى')}><GlassInput type="date" dir="ltr" value={range.to} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} /></GlassField>
          <GlassButton type="submit" loading={state.loading && !!tb} disabled={!valid || state.loading}>{L('Show', 'عرض')}</GlassButton>
          {tb && <a className="gbtn gbtn-secondary" href={exportHref} download>{L('Export to Excel', 'تصدير إلى Excel')}</a>}
        </form>
        {range.from && range.to && range.from > range.to && <p role="alert" className="mt-2 text-xs text-[color:var(--tx-2)]">{L('The first date must not be after the last date.', 'تاريخ البداية يجب ألا يتجاوز تاريخ النهاية.')}</p>}
        {tb && state.error && <div className="mt-3"><Notice tone="error">{L('Could not load that range. Showing the last loaded statement.', 'تعذّر تحميل تلك الفترة. يُعرض آخر كشف تم تحميله.')}</Notice></div>}
      </GlassCard>

      <LoadState loading={state.loading && !tb} error={!tb ? state.error : null} lang={lang} onRetry={() => load(range.from, range.to)}>
        {tb && (
          <GlassCard pad>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]"><span dir="ltr">{day(tb.date_from)} → {day(tb.date_to)}</span></h2>
              {tb.balanced ? <GlassBadge tone="emerald">{L('Balanced', 'متوازن')}</GlassBadge> : <GlassBadge tone="red">{L('Not balanced', 'غير متوازن')}</GlassBadge>}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
              <Stat label={L('Opening debit', 'افتتاحي مدين')} value={money(tb.totals.opening_debit)} />
              <Stat label={L('Movement debit', 'حركة مدين')} value={money(tb.totals.debit)} />
              <Stat label={L('Closing debit', 'ختامي مدين')} value={money(tb.totals.closing_debit)} />
              <Stat label={L('Opening credit', 'افتتاحي دائن')} value={money(tb.totals.opening_credit)} />
              <Stat label={L('Movement credit', 'حركة دائن')} value={money(tb.totals.credit)} />
              <Stat label={L('Closing credit', 'ختامي دائن')} value={money(tb.totals.closing_credit)} />
            </div>
            <label className="mt-3 flex items-center gap-2 text-sm text-[color:var(--tx-2)]">
              <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
              <span>{L('Also show accounts with no figures', 'اعرض أيضاً الحسابات التي لا أرقام لها')}</span>
            </label>
            <div className="mt-3">
              {rows.length === 0 ? (
                <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">
                  {tb.rows.length === 0 ? L('There are no accounts yet. Import the chart of accounts.', 'لا توجد حسابات بعد. استورد دليل الحسابات.')
                    : L('Nothing has been posted in this app up to that date.', 'لم يُرحَّل شيء في هذا التطبيق حتى ذلك التاريخ.')}
                </p>
              ) : (
                <TableWrap caption={L('Trial balance', 'ميزان المراجعة')}>
                  <thead><tr>
                    <GlassTh>{L('Number', 'الرقم')}</GlassTh><GlassTh>{L('Account', 'الحساب')}</GlassTh>
                    <GlassTh className="!text-end">{L('Opening Dr', 'افتتاحي مدين')}</GlassTh><GlassTh className="!text-end">{L('Opening Cr', 'افتتاحي دائن')}</GlassTh>
                    <GlassTh className="!text-end">{L('Debit', 'مدين')}</GlassTh><GlassTh className="!text-end">{L('Credit', 'دائن')}</GlassTh>
                    <GlassTh className="!text-end">{L('Closing Dr', 'ختامي مدين')}</GlassTh><GlassTh className="!text-end">{L('Closing Cr', 'ختامي دائن')}</GlassTh>
                  </tr></thead>
                  <tbody>
                    {rows.map(r => (
                      <tr key={r.account_id}>
                        <GlassTd><span dir="ltr" className="tabular-nums">{r.account_code}</span></GlassTd>
                        <GlassTd className="!whitespace-normal min-w-[200px]">
                          <span style={{ paddingInlineStart: `${Math.min(r.level, 6) * 14}px` }} className={`block ${r.is_postable ? '' : 'font-semibold'}`}>{accountName(r, lang)}</span>
                        </GlassTd>
                        {COLUMNS.map(k => <GlassTd key={k} className="!text-end"><span dir="ltr" className="tabular-nums">{cell(r[k])}</span></GlassTd>)}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot><tr>
                    <GlassTd colSpan={2} className="font-semibold">{L('Total (each account once)', 'الإجمالي (كل حساب مرة واحدة)')}</GlassTd>
                    {COLUMNS.map(k => <GlassTd key={k} className="!text-end font-semibold"><span dir="ltr" className="tabular-nums">{money(tb.totals[k])}</span></GlassTd>)}
                  </tr></tfoot>
                </TableWrap>
              )}
              <p className="mt-2 text-xs text-[color:var(--tx-4)]" dir="ltr">{count(rows.length)} / {count(tb.rows.length)}</p>
            </div>
          </GlassCard>
        )}
      </LoadState>
    </div>
  );
}
