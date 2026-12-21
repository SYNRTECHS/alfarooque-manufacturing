'use client';

/* Cost-centre statement (acc_cost_center_statement, v32): every ledger line of the centre (and the centres below it)
   in date order, SmartLife-era and native, with entry, date, branch, reference, description, account, expenses,
   income and a running result; totals and profit / loss. Lines on accounts that are neither revenue nor expense are
   listed with their debit and credit but never enter the result. Entry numbers open the journal entry and the source
   document is linked from there. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { GlassCard, GlassButton, GlassInput, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import * as core from '@/lib/ledgerCore';
import { exportLedger } from '@/lib/ledgerExport';
import StatementTable from '@/components/ledger/StatementTable';

const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const COLUMNS = [
  { key: 'entry_no', en: 'Entry no.', ar: 'رقم القيد' }, { key: 'entry_date', en: 'Date', ar: 'التاريخ' }, { key: 'branch_name', en: 'Branch', ar: 'الفرع' },
  { key: 'reference', en: 'Reference', ar: 'المرجع' }, { key: 'description', en: 'Description', ar: 'البيان' }, { key: 'account', en: 'Account', ar: 'الحساب' },
  { key: 'cost_center', en: 'Cost centre', ar: 'مركز التكلفة' },
  { key: 'expense', en: 'Expenses', ar: 'المصروفات', money: true }, { key: 'income', en: 'Income', ar: 'الإيرادات', money: true },
  { key: 'running', en: 'Running result', ar: 'النتيجة التراكمية', money: true },
];

export default function CostCenterStatement() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const router = useRouter();
  const params = useSearchParams();
  const today = todayIso();
  const [code, setCode] = useState(params.get('code') || '');
  const [from, setFrom] = useState(params.get('from') || `${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(params.get('to') || today);
  const branch = params.get('branch') || '';
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState('');
  const [table, setTable] = useState({ filters: {}, sort: null, page: 1, pageSize: 100 });

  const load = useCallback(async () => {
    if (!code) return;
    setError(null); setData(null);
    const q = new URLSearchParams({ code, from, to }); if (branch) q.set('branch', branch);
    router.replace(`/cost-centers/statement?${q}`, { scroll: false });
    try { setData(await voucherRequest(`/api/cost-centers/statement?${q}`)); } catch (e) { setError(e); }
  }, [code, from, to, branch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setTimeout(load, 350); return () => clearTimeout(t); }, [load]);
  const view = useMemo(() => core.statementView(data ? data.rows : [], { ...table, lang }), [data, table, lang]);
  const cc = data && data.cost_center;
  const title = cc ? `${cc.code} — ${(lang === 'ar' && cc.name_ar) || cc.name || ''}` : L('Cost-centre statement', 'كشف مركز التكلفة');

  async function doExport(format) {
    setBusy(format);
    try {
      const all = core.statementView(data.rows, { ...table, page: 1, pageSize: 50000, lang });
      await exportLedger({ format, lang, title: `${L('Cost-centre statement', 'كشف مركز التكلفة')} ${title}`, fileName: `cost-centre-${cc.code}`, period: `${data.date_from} to ${data.date_to}`,
        columns: COLUMNS, rows: all.rows.map(r => Object.fromEntries(COLUMNS.map(c => [c.key, c.money ? r[c.key] : core.cellText(r, c.key, lang)]))),
        totalsRows: [{ label: `${L('Total', 'الإجمالي')} (${all.total} ${L('lines', 'سطر')})`, values: { expense: Number(all.filteredTotals.expense), income: Number(all.filteredTotals.income), running: core.fromUnits(core.toUnits(all.filteredTotals.income) - core.toUnits(all.filteredTotals.expense)) } }],
        totals: [[L('Expenses', 'المصروفات'), core.formatAmount(data.totals.expenses)], [L('Income', 'الإيرادات'), core.formatAmount(data.totals.income)], [L('Profit / loss', 'الربح / الخسارة'), core.formatAmount(data.totals.profit_loss)]] });
    } catch (e) { toast(e.message || L('Could not export.', 'تعذر التصدير.'), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Cost-centre statement', 'كشف مركز التكلفة')} description={cc ? title : L('Choose a cost centre and a period.', 'اختر مركزاً وفترة.')}
        actions={<>
          <Link href="/cost-centers"><GlassButton variant="secondary">{L('Cost centres', 'مراكز التكلفة')}</GlassButton></Link>
          <GlassButton variant="secondary" disabled={!data} loading={busy === 'excel'} onClick={() => doExport('excel')}>Excel</GlassButton>
          <GlassButton variant="secondary" disabled={!data} loading={busy === 'pdf'} onClick={() => doExport('pdf')}>PDF</GlassButton>
          <GlassButton variant="secondary" disabled={!data} loading={busy === 'print'} onClick={() => doExport('print')}>{L('Print', 'طباعة')}</GlassButton>
        </>} />
      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Cost centre code', 'رمز المركز')}</span><GlassInput dir="ltr" value={code} onChange={e => setCode(e.target.value.trim())} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}</span><GlassInput type="date" value={from} onChange={e => e.target.value && setFrom(e.target.value)} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}</span><GlassInput type="date" value={to} onChange={e => e.target.value && setTo(e.target.value)} /></label>
        </div>
      </GlassCard>
      {data && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {[[L('Expenses', 'المصروفات'), data.totals.expenses], [L('Income', 'الإيرادات'), data.totals.income], [L('Profit / loss', 'الربح / الخسارة'), data.totals.profit_loss], [L('Lines', 'السطور'), null]].map(([k, v]) => (
            <GlassCard key={k} pad><p className="text-xs text-[color:var(--tx-3)]">{k}</p><p dir="ltr" className="mt-1 text-lg font-semibold tabular-nums">{v === null ? data.totals.lines : core.formatAmount(v)}</p></GlassCard>
          ))}
        </div>
      )}
      {data && (data.totals.untyped_lines > 0 || core.toUnits(data.totals.other_debit) || core.toUnits(data.totals.other_credit)) ? (
        <p className="text-xs text-[color:var(--tx-3)]">{L(`Lines on balance-sheet or untyped accounts are listed but not in the result (debit ${core.formatAmount(data.totals.other_debit)}, credit ${core.formatAmount(data.totals.other_credit)}; ${data.totals.untyped_lines} on accounts without a type).`,
          `السطور على حسابات الميزانية أو بلا نوع معروضة لكنها خارج النتيجة (مدين ${core.formatAmount(data.totals.other_debit)}، دائن ${core.formatAmount(data.totals.other_credit)}؛ ${data.totals.untyped_lines} على حسابات بلا نوع).`)}</p>
      ) : null}
      {data && data.totals.voucher_lines > 0 && (
        <p className="text-xs text-[color:var(--tx-3)]">{L(`${data.totals.voucher_lines} native line(s) take their cost centre from the voucher line: native posting does not carry the cost centre to the ledger line yet.`, `${data.totals.voucher_lines} سطر محلي يأخذ مركز التكلفة من سطر السند: الترحيل المحلي لا ينقل المركز إلى سطر القيد بعد.`)}</p>
      )}
      {data && data.native_without_cost_center && data.native_without_cost_center.lines > 0 && (
        <p className="text-xs text-[#a9660a]" role="status">{L(`${data.native_without_cost_center.lines} native revenue/expense line(s) of the period carry no cost centre (debit ${core.formatAmount(data.native_without_cost_center.debit)}, credit ${core.formatAmount(data.native_without_cost_center.credit)}) and are in no cost-centre statement.`, `${data.native_without_cost_center.lines} سطر محلي للإيرادات/المصروفات في الفترة بلا مركز تكلفة (مدين ${core.formatAmount(data.native_without_cost_center.debit)}، دائن ${core.formatAmount(data.native_without_cost_center.credit)}) ولا تظهر في أي كشف مركز.`)}</p>
      )}
      {data && data.native_excluded_by_branch && <p className="text-xs text-[color:var(--tx-3)]">{L('Native lines carry no branch and are not in a branch statement.', 'السطور المحلية بلا فرع ولا تظهر في كشف الفرع.')}</p>}
      <GlassCard>
        {!code ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('Choose a cost centre.', 'اختر مركز تكلفة.')}</p>
          : error ? <div className="p-6 text-sm" role="alert">{errorText(error, lang)}</div>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={7} /></div>
          : data.rows.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No line carries this cost centre in the period.', 'لا توجد سطور على هذا المركز في الفترة.')}</p>
          : <StatementTable view={view} columns={COLUMNS} visible={COLUMNS.map(c => c.key)} lang={lang} label={title} state={table} setState={setTable} />}
      </GlassCard>
    </div>
  );
}
