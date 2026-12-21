'use client';

/* Account statement for any account, SmartLife-era and native lines combined in date order
   (acc_ledger_account_statement, v32): fiscal year or from/to, branch, opening (previous) balance from every earlier
   line under SmartLife's year-opening rule, a running balance, page and filtered totals, configurable columns, column
   filters and sorting, and Excel / PDF / print of the filtered rows through lib/ledgerExport.js. A heading includes the
   accounts below it. A SmartLife year-opening entry inside the period is shown as one row that restates the balance. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import * as core from '@/lib/ledgerCore';
import { exportLedger } from '@/lib/ledgerExport';
import StatementTable from '@/components/ledger/StatementTable';

const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const COLS_KEY = 'af.accounting.statement.columns';

export default function AccountStatement() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const router = useRouter();
  const params = useSearchParams();
  const today = todayIso();
  const [account, setAccount] = useState(params.get('account') || '');
  const [from, setFrom] = useState(params.get('from') || `${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(params.get('to') || today);
  const [branch, setBranch] = useState(params.get('branch') || '');
  const [children, setChildren] = useState(params.get('children') || '');
  const [accounts, setAccounts] = useState(null);
  const [branches, setBranches] = useState([]);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState('');
  const [visible, setVisible] = useState(core.DEFAULT_STATEMENT_COLUMNS);
  const [showCols, setShowCols] = useState(false);
  const [table, setTable] = useState({ filters: {}, sort: null, page: 1, pageSize: 100 });

  useEffect(() => {
    try { const saved = JSON.parse(localStorage.getItem(COLS_KEY) || 'null'); if (Array.isArray(saved) && saved.length) setVisible(saved); } catch (_) { /* default columns */ }
    voucherRequest(`/api/chart-of-accounts?as_of=${today}`).then(r => { setAccounts(r.accounts); setBranches(r.branches || []); }).catch(() => setAccounts([]));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const saveCols = next => { setVisible(next); try { localStorage.setItem(COLS_KEY, JSON.stringify(next)); } catch (_) { /* private mode */ } };

  const load = useCallback(async () => {
    if (!account) return;
    setLoading(true); setError(null);
    const q = new URLSearchParams({ account, from, to }); if (branch) q.set('branch', branch); if (children) q.set('children', children);
    router.replace(`/chart-of-accounts/statement?${q}`, { scroll: false });
    try { setData(await voucherRequest(`/api/chart-of-accounts/statement?${q}`)); setTable(t => ({ ...t, page: 1 })); }
    catch (e) { setError(e); setData(null); }
    finally { setLoading(false); }
  }, [account, from, to, branch, children]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(load, 350); return () => clearTimeout(t); }, [load]);   // typing a number loads once

  /* Cost-centre filter: lines of one centre (or lines with none). Opening and closing balances stay those of the whole
     account, because a balance is not split by cost centre in the books; the page says so while a centre is chosen. */
  const [costCentre, setCostCentre] = useState('');
  const costCentres = useMemo(() => {
    const m = new Map(); let none = false;
    for (const r of (data ? data.rows : [])) { if (r.cost_center_number) m.set(r.cost_center_number, r.cost_center_name || ''); else if (!r.reset) none = true; }
    return { list: [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)), none };
  }, [data]);
  const sourceRows = useMemo(() => !data ? [] : !costCentre ? data.rows : data.rows.filter(r => !r.reset && (costCentre === '__none' ? !r.cost_center_number : r.cost_center_number === costCentre)), [data, costCentre]);
  useEffect(() => { setCostCentre(''); }, [account]);
  const view = useMemo(() => core.statementView(sourceRows, { ...table, lang }), [sourceRows, table, lang]);
  const years = core.fiscalYears('2024-09-30', today);
  const chosen = accounts && accounts.find(a => a.account_code === account);
  const title = data ? `${data.account.account_code} — ${(lang === 'ar' && data.account.name_ar) || data.account.name || ''}` : L('Account statement', 'كشف حساب');

  async function doExport(format) {
    if (!data) return;
    setBusy(format);
    try {
      const all = core.statementView(sourceRows, { ...table, page: 1, pageSize: 50000, lang });
      const cols = core.STATEMENT_COLUMNS.filter(c => visible.includes(c.key));
      await exportLedger({ format, lang, title: `${L('Account statement', 'كشف حساب')} ${title}`, fileName: `statement-${data.account.account_code}`, period: `${data.date_from} to ${data.date_to}`,
        columns: cols, rows: all.rows.map(r => Object.fromEntries(cols.map(c => [c.key, c.money ? r[c.key] : core.cellText(r, c.key, lang)]))),
        summary: [[L('Opening balance', 'الرصيد السابق'), core.formatAmount(data.opening)], [L('Branch', 'الفرع'), branch || L('All branches', 'كل الفروع')]],
        totalsRows: [
          { label: L('Opening balance', 'الرصيد السابق'), values: { balance: Number(data.opening) } },
          { label: `${L('Movement total', 'إجمالي الحركة')} (${all.total} ${L('lines', 'سطر')})`, values: { debit: Number(all.filteredTotals.debit), credit: Number(all.filteredTotals.credit) } },
          { label: L('Closing balance', 'الرصيد الختامي'), values: { balance: Number(data.closing) } }],
        totals: [[L('Debit', 'مدين'), core.formatAmount(all.filteredTotals.debit)], [L('Credit', 'دائن'), core.formatAmount(all.filteredTotals.credit)], [L('Closing balance', 'الرصيد الختامي'), core.formatAmount(data.closing)]] });
    } catch (e) { toast(e.message || L('Could not export.', 'تعذر التصدير.'), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Account statement', 'كشف حساب')} description={data ? title : L('Choose an account and a period.', 'اختر حساباً وفترة.')}
        badge={data && !data.account.in_chart && <GlassBadge tone="amber">{L('Not in the chart', 'خارج الدليل')}</GlassBadge>}
        actions={<>
          <Link href="/chart-of-accounts"><GlassButton variant="secondary">{L('Chart of accounts', 'دليل الحسابات')}</GlassButton></Link>
          <GlassButton variant="secondary" onClick={() => setShowCols(s => !s)} aria-expanded={showCols}>{L('Columns', 'الأعمدة')}</GlassButton>
          <GlassButton variant="secondary" onClick={() => doExport('excel')} loading={busy === 'excel'} disabled={!data}>Excel</GlassButton>
          <GlassButton variant="secondary" onClick={() => doExport('pdf')} loading={busy === 'pdf'} disabled={!data}>PDF</GlassButton>
          <GlassButton variant="secondary" onClick={() => doExport('print')} loading={busy === 'print'} disabled={!data}>{L('Print', 'طباعة')}</GlassButton>
        </>} />

      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-3 items-end">
          <label className="block lg:col-span-2">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Account', 'الحساب')}</span>
            <GlassInput list="af-statement-accounts" dir="ltr" value={account} onChange={e => setAccount(e.target.value.split(' ')[0])} placeholder={L('Account number', 'رقم الحساب')} />
            <datalist id="af-statement-accounts">{(accounts || []).map(a => <option key={a.id} value={a.account_code}>{(lang === 'ar' && a.name_ar) || a.name}</option>)}</datalist>
            {chosen && <span className="block mt-1 text-xs text-[color:var(--tx-3)]">{(lang === 'ar' && chosen.name_ar) || chosen.name}</span>}
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Fiscal year', 'السنة المالية')}</span>
            <GlassSelect value={years.find(y => y.from === from && y.to === to)?.year || ''} onChange={e => { const y = years.find(x => String(x.year) === e.target.value); if (y) { setFrom(y.from); setTo(y.to); } }}>
              <option value="">{L('Custom period', 'فترة مخصصة')}</option>
              {years.map(y => <option key={y.year} value={y.year}>{y.year}</option>)}
            </GlassSelect>
          </label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}</span><GlassInput type="date" value={from} onChange={e => e.target.value && setFrom(e.target.value)} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}</span><GlassInput type="date" value={to} onChange={e => e.target.value && setTo(e.target.value)} /></label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Cost centre', 'مركز التكلفة')}</span>
            <GlassSelect value={costCentre} onChange={e => { setCostCentre(e.target.value); setTable(t => ({ ...t, page: 1 })); }} disabled={!data}>
              <option value="">{L('All cost centres', 'كل مراكز التكلفة')}</option>
              {costCentres.list.map(([code, name]) => <option key={code} value={code}>{code} {name}</option>)}
              {costCentres.none && <option value="__none">{L('No cost centre', 'بلا مركز تكلفة')}</option>}
            </GlassSelect>
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Branch', 'الفرع')}</span>
            <GlassSelect value={branch} onChange={e => setBranch(e.target.value)}>
              <option value="">{L('All branches', 'كل الفروع')}</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}
            </GlassSelect>
          </label>
        </div>
        {chosen && !chosen.is_postable && (
          <label className="mt-3 flex items-center gap-2 text-sm text-[color:var(--tx-2)]">
            <input type="checkbox" checked={children !== 'false'} onChange={e => setChildren(e.target.checked ? '' : 'false')} /> {L('Include the accounts below this heading', 'تضمين الحسابات التابعة')}
          </label>
        )}
        {showCols && (
          <fieldset className="mt-3 flex flex-wrap gap-3 text-sm">
            <legend className="sr-only">{L('Visible columns', 'الأعمدة الظاهرة')}</legend>
            {core.STATEMENT_COLUMNS.map(c => (
              <label key={c.key} className="flex items-center gap-1.5">
                <input type="checkbox" checked={visible.includes(c.key)} onChange={e => saveCols(e.target.checked ? core.STATEMENT_COLUMNS.map(x => x.key).filter(k => k === c.key || visible.includes(k)) : visible.filter(k => k !== c.key))} />
                {lang === 'ar' ? c.ar : c.en}
              </label>
            ))}
            <GlassButton size="sm" variant="secondary" onClick={() => saveCols(core.DEFAULT_STATEMENT_COLUMNS)}>{L('Default columns', 'الأعمدة الافتراضية')}</GlassButton>
          </fieldset>
        )}
      </GlassCard>

      {data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[[L('Opening balance', 'الرصيد السابق'), data.opening], [L('Debit', 'مدين'), view.filteredTotals.debit], [L('Credit', 'دائن'), view.filteredTotals.credit], [L('Closing balance', 'الرصيد الختامي'), data.closing]].map(([k, v]) => (
            <GlassCard key={k} pad><p className="text-xs text-[color:var(--tx-3)]">{k}</p><p dir="ltr" className="mt-1 text-lg font-semibold tabular-nums text-[color:var(--tx)]">{core.formatAmount(v)}</p></GlassCard>
          ))}
        </div>
      )}
      {data && costCentre && <p className="text-xs text-[color:var(--tx-3)]">{L('Cost-centre view: the lines and the debit and credit totals are those of the chosen centre; the opening and closing balances are those of the whole account.', 'عرض مركز التكلفة: السطور وإجمالي المدين والدائن للمركز المختار؛ أما الرصيد السابق والختامي فللحساب كاملاً.')}</p>}
      {data && (data.native_excluded_by_branch || data.include_children || data.cutover_date) && (
        <p className="text-xs text-[color:var(--tx-3)]">
          {data.include_children && L(`Includes ${data.codes.length} accounts below this heading. `, `يشمل ${data.codes.length} حساباً تابعاً. `)}
          {data.cutover_date && L(`Historical lines are used before the cutover (${data.cutover_date}), the opening and new entries from it. `, `تُستخدم السطور التاريخية قبل تاريخ التحول (${data.cutover_date}) والرصيد الافتتاحي والقيود الجديدة بعده. `)}
          {data.native_excluded_by_branch && L('Native entries carry no branch and are not in a branch statement.', 'القيود المحلية بلا فرع ولا تظهر في كشف الفرع.')}
        </p>
      )}

      {data && core.toUnits(data.closing) !== core.toUnits(data.balance_at_end) && (
        <p role="alert" className="text-sm text-[#c2362f]">{L(`The closing balance differs from the balance rule (${core.formatAmount(data.balance_at_end)}). Report this to the administrator.`, `الرصيد الختامي يختلف عن قاعدة الرصيد (${core.formatAmount(data.balance_at_end)}). أبلغ المسؤول.`)}</p>
      )}
      <GlassCard>
        {!account ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('Choose an account to see its statement.', 'اختر حساباً لعرض كشفه.')}</p>
          : error ? (
            <div className="p-6 text-sm" role="alert"><p>{errorText(error, lang)}</p>{error.status !== 403 && error.status !== 404 && <GlassButton size="sm" variant="secondary" className="mt-3" onClick={load}>{L('Try again', 'حاول مجدداً')}</GlassButton>}</div>
          ) : loading || !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={8} cols={7} /></div>
          : data.rows.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No movement in this period. The closing balance equals the opening balance.', 'لا توجد حركة في هذه الفترة. الرصيد الختامي يساوي الرصيد السابق.')}</p>
          : <StatementTable view={view} columns={core.STATEMENT_COLUMNS} visible={visible} lang={lang} label={title} state={table} setState={setTable} />}
      </GlassCard>
    </div>
  );
}
