'use client';

/* Replaces the previous dashboard implementation, which queried acc_invoices/
   acc_bills/acc_bank_accounts/acc_journal_entries/acc_expenses — tables that
   have always had zero rows in this deployment (the local accounting ledger
   was never populated; SmartLife became the real source of truth instead).
   This version is powered entirely by /api/dashboard/summary, which reads
   the real synced SmartERP snapshot (erp_financial_source_records) plus
   AL FAROOQUE's own local Purchase Request records. No fabricated numbers. */

import { useState } from 'react';
import { useLiveData } from '@/lib/useLiveData';
import { GlassCard, GlassButton, GlassSelect } from '@/components/glass';
import { LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from 'recharts';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MONTHS_AR = ['يناير','فبراير','مارس','أبريل','مايو','يونيو','يوليو','أغسطس','سبتمبر','أكتوبر','نوفمبر','ديسمبر'];

function money(value, currency = 'SAR') {
  return `${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

const KPI_ACCENT = { success: '#10b981', danger: '#ef4444', default: 'var(--pr)' };

function Kpi({ label, value, tone, sub }) {
  return (
    <GlassCard frosted className="p-4 relative overflow-hidden">
      <span className="absolute inset-y-0 start-0 w-[3px]" style={{ background: KPI_ACCENT[tone] || KPI_ACCENT.default }} aria-hidden="true" />
      <div className="ps-2">
        <div className="text-xs text-[color:var(--tx-3)]">{label}</div>
        <div className={`mt-1 text-xl font-bold ${tone === 'danger' ? 'text-red-500' : tone === 'success' ? 'text-emerald-500' : 'text-[color:var(--tx)]'}`}>{value}</div>
        {sub && <div className="mt-1 text-[11px] text-[color:var(--tx-3)]">{sub}</div>}
      </div>
    </GlassCard>
  );
}

export default function DashboardPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [month, setMonth] = useState('all');
  const [year, setYear] = useState('all');
  const { data, error, loading, refresh } = useLiveData(`/api/dashboard/summary?month=${month}&year=${year}`, 60000);

  const k = data?.kpis || {};
  const pr = data?.purchaseRequests || {};
  const trend = data?.trend || [];

  return (
    <div className="space-y-4">
      <PageHeader title={L('Dashboard', 'لوحة التحكم')} description={L('Totals follow the cutover rule: imported SmartLife history before the cutover date, posted Alfarooque documents from it.', 'تتبع الإجماليات قاعدة التحويل: سجل سمارت لايف المستورد قبل تاريخ التحويل، ومستندات الفاروق المرحّلة منه.')} actions={
        <div className="flex flex-wrap items-center gap-2">
          <GlassSelect value={month} onChange={e => setMonth(e.target.value)}>
            <option value="all">{L('All months', 'كل الشهور')}</option>
            {MONTHS.map((m, i) => <option key={m} value={m}>{lang === 'ar' ? MONTHS_AR[i] : m}</option>)}
          </GlassSelect>
          <GlassSelect value={year} onChange={e => setYear(e.target.value)}>
            <option value="all">{L('All years', 'كل السنوات')}</option>
            {(data?.availableYears || []).map(y => <option key={y} value={y}>{y}</option>)}
          </GlassSelect>
          <GlassButton variant="secondary" onClick={() => refresh?.()}>{L('Refresh', 'تحديث')}</GlassButton>
        </div>} />

      {error && <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-700 dark:text-red-300">{L('Could not load dashboard data.', 'تعذر تحميل بيانات لوحة التحكم.')}</div>}
      {loading && !data && <div className="py-12 text-center text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</div>}

      {data && <>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Kpi label={L('Sales Revenue', 'إيرادات المبيعات')} value={money(k.salesRevenue)} />
          <Kpi label={L('Actual Purchase Cost', 'تكلفة المشتريات الفعلية')} value={money(k.purchaseActualCost)} />
          <Kpi label={L('Gross Profit', 'إجمالي الربح')} value={money(k.grossProfit)} tone={k.grossProfit >= 0 ? 'success' : 'danger'} />
          <Kpi label={L('Receivables (gross)', 'الذمم المدينة (إجمالي)')} value={money(k.receivables)}
            sub={`${L('Customer credits', 'أرصدة دائنة للعملاء')} ${money(k.customerCredits)} · ${L('Net', 'الصافي')} ${money(k.netReceivables)}`} />
          <Kpi label={L('Payables (gross)', 'الذمم الدائنة (إجمالي)')} value={money(k.payables)}
            sub={`${L('Supplier credits', 'أرصدة مدينة للموردين')} ${money(k.supplierCredits)} · ${L('Net', 'الصافي')} ${money(k.netPayables)}`} />
          <Kpi label={L('Customers', 'العملاء')} value={String(k.customerCount || 0)} />
          <Kpi label={L('Suppliers', 'الموردون')} value={String(k.supplierCount || 0)} />
          <Kpi label={L('Products', 'المنتجات')} value={String(k.productCount || 0)} />
        </div>

        <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-[color:var(--tx-3)]">
          {L('Not available yet — no real data source: Expenses, Net Profit (requires Expenses), Cash/Bank balance, Top Products (needs per-product line-item aggregation).', 'غير متاح بعد — لا يوجد مصدر بيانات فعلي: المصروفات، صافي الربح (يتطلب المصروفات)، رصيد النقد/البنك، أعلى المنتجات (يتطلب تجميع البنود لكل منتج).')}
        </div>

        <div>
          <h3 className="mb-2 text-xs font-semibold uppercase text-[color:var(--tx-3)]">{L('Requested / planned purchasing — not actual cost, shown separately', 'المشتريات المطلوبة / المخططة — ليست تكلفة فعلية، تُعرض منفصلة')}</h3>
          <div className="grid gap-3 sm:grid-cols-3">
            <Kpi label={L('Purchase Requests', 'طلبات الشراء')} value={String(pr.count || 0)} />
            <Kpi label={L('Estimated (known amount)', 'المقدّر (مبلغ معروف)')} value={money(pr.estimatedKnownTotal)} />
            <Kpi label={L('Requests without amount', 'طلبات بلا مبلغ')} value={String(pr.unknownCount || 0)} />
          </div>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <GlassCard className="p-4 min-w-0">
            <h3 className="mb-3 text-sm font-semibold">{L('Sales vs Purchases', 'المبيعات مقابل المشتريات')} {year === 'all' ? L('(by year)', '(حسب السنة)') : L(`(by month, ${year})`, `(حسب الشهر، ${year})`)}</h3>
            {!trend.length ? <div className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No data for this period.', 'لا توجد بيانات لهذه الفترة.')}</div> : (
              <ResponsiveContainer width="100%" height={260}>
                <BarChart data={trend}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                  <XAxis dataKey="period" fontSize={12} />
                  <YAxis fontSize={12} />
                  <Tooltip formatter={v => money(v)} />
                  <Legend />
                  <Bar dataKey="sales" name={L('Sales', 'المبيعات')} fill="#2563EB" />
                  <Bar dataKey="purchases" name={L('Purchases', 'المشتريات')} fill="#f59e0b" />
                </BarChart>
              </ResponsiveContainer>
            )}
          </GlassCard>
          <GlassCard className="p-4 min-w-0">
            <h3 className="mb-3 text-sm font-semibold">{L('Profit Trend', 'اتجاه الربح')}</h3>
            {!trend.length ? <div className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No data for this period.', 'لا توجد بيانات لهذه الفترة.')}</div> : (
              <ResponsiveContainer width="100%" height={260}>
                <LineChart data={trend}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                  <XAxis dataKey="period" fontSize={12} />
                  <YAxis fontSize={12} />
                  <Tooltip formatter={v => money(v)} />
                  <Line type="monotone" dataKey="profit" name={L('Profit', 'الربح')} stroke="#10b981" strokeWidth={2} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            )}
          </GlassCard>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <GlassCard className="p-4 min-w-0">
            <h3 className="mb-3 text-sm font-semibold">{L('Top Customers', 'أعلى العملاء')}</h3>
            {!(data.topCustomers || []).length ? <div className="text-sm text-[color:var(--tx-3)]">{L('No data.', 'لا توجد بيانات.')}</div> : (
              <ul className="space-y-2">{data.topCustomers.map(c => <li key={c.name} className="flex justify-between gap-3 text-sm"><span className="min-w-0 truncate">{c.name}</span><span className="shrink-0 font-medium" dir="ltr">{money(c.total)}</span></li>)}</ul>
            )}
          </GlassCard>
          <GlassCard className="p-4 min-w-0">
            <h3 className="mb-3 text-sm font-semibold">{L('Top Suppliers', 'أعلى الموردين')}</h3>
            {!(data.topSuppliers || []).length ? <div className="text-sm text-[color:var(--tx-3)]">{L('No data.', 'لا توجد بيانات.')}</div> : (
              <ul className="space-y-2">{data.topSuppliers.map(s => <li key={s.name} className="flex justify-between gap-3 text-sm"><span className="min-w-0 truncate">{s.name}</span><span className="shrink-0 font-medium" dir="ltr">{money(s.total)}</span></li>)}</ul>
            )}
          </GlassCard>
        </div>

        <div className="grid gap-4 lg:grid-cols-2">
          <GlassCard className="p-4 min-w-0">
            <h3 className="mb-3 text-sm font-semibold">{L('Recent Sales', 'أحدث المبيعات')}</h3>
            {!(data.recentSales || []).length ? <div className="text-sm text-[color:var(--tx-3)]">{L('No sales in this period.', 'لا توجد مبيعات في هذه الفترة.')}</div> : (
              <div className="space-y-2">{data.recentSales.map((s, i) => <div key={i} className="flex items-center justify-between gap-3 text-sm border-b border-[color:var(--bd)] pb-2"><div className="min-w-0"><div className="font-medium">{s.reference}</div><div className="truncate text-xs text-[color:var(--tx-3)]">{s.party} · {s.date}</div></div><span className="shrink-0 font-medium" dir="ltr">{money(s.total, s.currency)}</span></div>)}</div>
            )}
          </GlassCard>
          <GlassCard className="p-4 min-w-0">
            <h3 className="mb-3 text-sm font-semibold">{L('Recent Purchases', 'أحدث المشتريات')}</h3>
            {!(data.recentPurchases || []).length ? <div className="text-sm text-[color:var(--tx-3)]">{L('No purchases in this period.', 'لا توجد مشتريات في هذه الفترة.')}</div> : (
              <div className="space-y-2">{data.recentPurchases.map((s, i) => <div key={i} className="flex items-center justify-between gap-3 text-sm border-b border-[color:var(--bd)] pb-2"><div className="min-w-0"><div className="font-medium">{s.reference}</div><div className="truncate text-xs text-[color:var(--tx-3)]">{s.party} · {s.date}</div></div><span className="shrink-0 font-medium" dir="ltr">{money(s.total, s.currency)}</span></div>)}</div>
            )}
          </GlassCard>
        </div>
      </>}
    </div>
  );
}
