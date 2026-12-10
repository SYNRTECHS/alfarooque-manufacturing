'use client';

/* Replaces the previous dashboard implementation, which queried acc_invoices/
   acc_bills/acc_bank_accounts/acc_journal_entries/acc_expenses — tables that
   have always had zero rows in this deployment (the local accounting ledger
   was never populated; SmartLife became the real source of truth instead).
   This version is powered entirely by /api/dashboard/summary, which reads
   the real synced SmartERP snapshot (erp_financial_source_records) plus
   AL FAROOQUE's own local Purchase Request records. No fabricated numbers. */

import { useState } from 'react';
import Link from 'next/link';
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

function Kpi({ label, value, tone, sub, href }) {
  const card = (
    <GlassCard frosted className="p-4 relative overflow-hidden">
      <span className="absolute inset-y-0 start-0 w-[3px]" style={{ background: KPI_ACCENT[tone] || KPI_ACCENT.default }} aria-hidden="true" />
      <div className="ps-2">
        <div className="text-xs text-[color:var(--tx-3)]">{label}</div>
        <div className={`mt-1 text-xl font-bold ${tone === 'danger' ? 'text-red-500' : tone === 'success' ? 'text-emerald-500' : 'text-[color:var(--tx)]'}`}>{value}</div>
        {sub && <div className="mt-1 text-[11px] text-[color:var(--tx-3)]">{sub}</div>}
      </div>
    </GlassCard>
  );
  return href ? <Link href={href} className="block rounded-2xl focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400">{card}</Link> : card;
}

export default function DashboardPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [month, setMonth] = useState('all');
  const [year, setYear] = useState('all');
  const { data, error, loading, refresh } = useLiveData(`/api/dashboard/summary?month=${month}&year=${year}`, 60000);
  const ledger = useLiveData('/api/smartlife/income-statement', 300000);
  const pl = ledger.data?.sections;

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
          <Kpi label={L('Sales less purchases (incl. VAT)', 'المبيعات ناقص المشتريات (شامل الضريبة)')} value={money(k.salesLessPurchases)}
            sub={L('Documents of the period. Not gross profit: see the ledger figures below.', 'مستندات الفترة. ليس إجمالي الربح: انظر أرقام الدفتر أدناه.')} />
          <Kpi label={L('Receivables (gross)', 'الذمم المدينة (إجمالي)')} value={money(k.receivables)}
            sub={`${L('Customer credits', 'أرصدة دائنة للعملاء')} ${money(k.customerCredits)} · ${L('Net', 'الصافي')} ${money(k.netReceivables)}`} />
          <Kpi label={L('Payables (gross)', 'الذمم الدائنة (إجمالي)')} value={money(k.payables)}
            sub={`${L('Supplier credits', 'أرصدة مدينة للموردين')} ${money(k.supplierCredits)} · ${L('Net', 'الصافي')} ${money(k.netPayables)}`} />
          <Kpi label={L('Customers', 'العملاء')} value={String(k.customerCount || 0)} />
          <Kpi label={L('Suppliers', 'الموردون')} value={String(k.supplierCount || 0)} />
          <Kpi label={L('Products', 'المنتجات')} value={String(k.productCount || 0)} />
        </div>

        <GlassCard className="p-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold">{L('Profit and loss from the ledger', 'الأرباح والخسائر من الدفتر')}</h3>
            <Link href="/smartlife/income-statement" className="text-xs underline text-[color:var(--tx-2)]">{L('Open income statement', 'فتح قائمة الدخل')}</Link>
          </div>
          <p className="mt-1 text-[11px] text-[color:var(--tx-3)]">
            {L('SmartLife account balances as last synchronized; not narrowed by the month and year above. Amounts exclude VAT. Cost of sales is the purchases accounts (301 less 302 and 303); a change in stock is in it only where SmartLife posted one.',
               'أرصدة حسابات SmartLife حسب آخر مزامنة؛ لا تتأثر باختيار الشهر والسنة أعلاه. المبالغ دون الضريبة. تكلفة المبيعات هي حسابات المشتريات (301 ناقص 302 و303)، ولا تتضمن تغير المخزون إلا حيث رحّله SmartLife.')}
            {ledger.data?.lastSyncedAt ? ` ${L('Last synchronized', 'آخر مزامنة')}: ${String(ledger.data.lastSyncedAt).slice(0, 16).replace('T', ' ')}` : ''}
          </p>
          {ledger.error && <p role="alert" className="mt-3 text-sm text-red-700 dark:text-red-300">{L('Ledger figures could not be loaded.', 'تعذر تحميل أرقام الدفتر.')}</p>}
          {ledger.loading && !ledger.data && <p className="mt-3 text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p>}
          {pl && ledger.data && !ledger.data.complete && <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">{L('Some ledger accounts are missing from the synchronized balances, so the totals below are incomplete.', 'بعض حسابات الدفتر غير موجودة في الأرصدة المتزامنة، لذا فالإجماليات أدناه غير مكتملة.')}</p>}
          {pl && (
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Kpi href="/smartlife/income-statement" label={L('Revenue (net sales)', 'الإيرادات (صافي المبيعات)')} value={money(pl.sales.netSales)} />
              <Kpi href="/smartlife/income-statement" label={L('Cost of sales', 'تكلفة المبيعات')} value={money(pl.salesCost.salesCost)} />
              <Kpi href="/smartlife/income-statement" label={L('Gross profit', 'إجمالي الربح')} value={money(pl.totalProfit)} tone={pl.totalProfit >= 0 ? 'success' : 'danger'} />
              <Kpi href="/smartlife/income-statement" label={L('Operating expenses', 'المصاريف التشغيلية')} value={money(pl.expenses.totalExpenses)} />
              <Kpi href="/smartlife/income-statement" label={L('Other income', 'إيرادات أخرى')} value={money(pl.income.totalIncome)} />
              <Kpi href="/smartlife/income-statement" label={L('Net profit', 'صافي الربح')} value={money(pl.netProfitLoss)} tone={pl.netProfitLoss >= 0 ? 'success' : 'danger'} />
            </div>
          )}
        </GlassCard>

        <div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-[color:var(--tx-3)]">
          {L('Not on this dashboard yet: cash and bank balances and inventory value (see Account Balances), and top products.', 'غير موجود في هذه اللوحة بعد: أرصدة النقد والبنك وقيمة المخزون (انظر أرصدة الحسابات)، وأعلى المنتجات.')}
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
            <h3 className="mb-3 text-sm font-semibold">{L('Sales less purchases, by period', 'المبيعات ناقص المشتريات حسب الفترة')}</h3>
            {!trend.length ? <div className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No data for this period.', 'لا توجد بيانات لهذه الفترة.')}</div> : (
              <ResponsiveContainer width="100%" height={260}>
                <LineChart data={trend}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                  <XAxis dataKey="period" fontSize={12} />
                  <YAxis fontSize={12} />
                  <Tooltip formatter={v => money(v)} />
                  <Line type="monotone" dataKey="difference" name={L('Sales less purchases', 'المبيعات ناقص المشتريات')} stroke="#10b981" strokeWidth={2} dot={false} />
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
