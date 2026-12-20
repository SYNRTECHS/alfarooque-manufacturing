'use client';

/* Products balances over the shared inventory backend (acc_fr_product_balances, migration v33): the products of
   inv_products with their movements from the native stock log, the captured SmartLife stock log (once imported) and
   the item lines of the imported purchase and sales documents. Opening, in, out, current quantity, card cost, moving
   average cost, stock value and selling value; a missing cost or price is shown as missing, never as 0. Each code
   opens the product's stock card. */

import { useMemo, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { GlassCard, GlassSelect, GlassField, GlassInput, GlassButton } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { productBalancesTable } from '@/lib/ledgerReports';
import { useL, useReport, useDimensions, StateBox, Notices, PeriodFields, BranchField, FilterCard, ExportBar, Amount, DrillLink, currentYear } from '@/components/FinancialReportKit';

const PAGE = 100;

export default function ProductsBalancesPage() {
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [form, setForm] = useState({ fiscal_year: currentYear(), from: '', to: '', branch: '', category: '', brand: '', unit: '', category_type: '', search: '', non_zero: true });
  const [query, setQuery] = useState({ report: 'products-balances', fiscal_year: currentYear(), non_zero: 'true' });
  const [page, setPage] = useState(0);
  const { phase, data, error, reload } = useReport(query);
  const table = useMemo(() => (data ? productBalancesTable(data, lang) : null), [data, lang]);

  function apply() {
    const q = { report: 'products-balances' };
    for (const k of ['fiscal_year', 'from', 'to', 'branch', 'category', 'brand', 'unit', 'category_type', 'search']) if (form[k]) q[k] = form[k];
    if (form.non_zero) q.non_zero = 'true';
    setPage(0);
    setQuery(q);
  }
  const rows = data ? data.rows : [];
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const shown = rows.slice(page * PAGE, (page + 1) * PAGE);
  const t = data && data.totals;
  const cardQuery = data ? `from=${data.date_from}&to=${data.date_to}${data.filters.branch ? `&branch=${encodeURIComponent(data.filters.branch)}` : ''}` : '';
  const sel = (key, list, labelOf) => (
    <GlassSelect value={form[key]} onChange={e => setForm({ ...form, [key]: e.target.value })}>
      <option value="">{L('All', 'الكل')}</option>
      {(list || []).map(x => <option key={x.id} value={x.id}>{labelOf(x)}</option>)}
    </GlassSelect>
  );
  const categoryTypes = [...new Set(((dims && dims.categories) || []).map(c => c.type).filter(Boolean))];
  const cols = table ? table.columns : [];

  return (
    <div className="space-y-4">
      <PageHeader title={L('Products balances', 'أرصدة المنتجات')}
        description={L('Quantity and value per product from the stock movements and the imported purchase and sales documents.',
          'الكمية والقيمة لكل منتج من حركات المخزون ومستندات الشراء والبيع المستوردة.')}
        actions={<ExportBar table={table} lang={lang} fileName={`products-balances-${data ? `${data.date_from}_${data.date_to}` : ''}`} disabled={!data} xlsxQuery={query} />} />

      <FilterCard onApply={apply} lang={lang} busy={phase === 'loading'}>
        <PeriodFields dims={dims} value={form} onChange={setForm} lang={lang} />
        <BranchField dims={dims} value={form.branch} onChange={v => setForm({ ...form, branch: v })} lang={lang} warehouses />
        <GlassField label={L('Category', 'الفئة')}>{sel('category', dims && dims.categories, c => (lang === 'ar' ? c.name_ar || c.name : c.name))}</GlassField>
        <GlassField label={L('Type', 'النوع')}>
          <GlassSelect value={form.category_type} onChange={e => setForm({ ...form, category_type: e.target.value })}>
            <option value="">{L('All', 'الكل')}</option>
            {categoryTypes.map(x => <option key={x} value={x}>{x}</option>)}
          </GlassSelect>
        </GlassField>
        <GlassField label={L('Brand', 'العلامة')}>{sel('brand', dims && dims.brands, b => b.name)}</GlassField>
        <GlassField label={L('Unit', 'الوحدة')}>{sel('unit', dims && dims.units, u => u.name)}</GlassField>
        <GlassField label={L('Search', 'بحث')}><GlassInput value={form.search} maxLength={100} onChange={e => setForm({ ...form, search: e.target.value })} placeholder={L('Code or name', 'الرمز أو الاسم')} /></GlassField>
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={form.non_zero} onChange={e => setForm({ ...form, non_zero: e.target.checked })} />{L('Only products with movement or stock', 'المنتجات ذات الحركة أو الرصيد فقط')}</label>
      </FilterCard>

      <GlassCard pad className="space-y-3">
        <StateBox phase={phase} error={error} lang={lang} onRetry={reload}
          empty={phase === 'ok' && data && !rows.length ? L('No product matches these filters.', 'لا توجد منتجات مطابقة.') : null} />
        {phase === 'ok' && data && (
          <>
            <Notices warnings={table.warnings} />
            <p className="text-xs text-[color:var(--tx-3)]">{L('Product type is not stored for the imported items; the Type filter uses the category type.', 'نوع المنتج غير مخزن للأصناف المستوردة؛ مرشح النوع يستخدم نوع الفئة.')}</p>
            {rows.length > 0 && (
              <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)]">
                <table className="w-full min-w-[1100px] text-sm">
                  <caption className="sr-only">{table.title}</caption>
                  <thead className="bg-[color:var(--bg-2,#f8fafc)]"><tr>{cols.map(c => <th key={c.key} scope="col" className={`px-3 py-2 font-semibold whitespace-nowrap ${c.money ? 'text-end' : 'text-start'}`}>{c.label}</th>)}</tr></thead>
                  <tbody>
                    {shown.map(r => (
                      <tr key={r.product_id} className="border-t border-[color:var(--bd)]">
                        {cols.map(c => (
                          <td key={c.key} className={`px-3 py-1.5 ${c.money ? 'text-end tabular-nums whitespace-nowrap' : ''}`}>
                            {c.key === 'code' ? <DrillLink href={`/financial-reports/products-balances/${r.product_id}?${cardQuery}`}>{r.code || L('(no code)', '(بدون رمز)')}</DrillLink>
                              : c.key === 'name' ? (lang === 'ar' ? r.name_ar || r.name : r.name)
                              : c.money ? <Amount value={r[c.key]} lang={lang} missing={c.key === 'selling_value' || c.key === 'unit_cost' ? L('Not set', 'غير محدد') : undefined} />
                              : (r[c.key] || <span className="text-[color:var(--tx-4)]">—</span>)}
                          </td>
                        ))}
                      </tr>
                    ))}
                    <tr className="border-t border-[color:var(--bd)] font-semibold bg-[color:var(--bg-2,#f8fafc)]">
                      <td className="px-3 py-1.5" colSpan={5}>{L(`Total (${t.products} products, all pages)`, `الإجمالي (${t.products} منتج، كل الصفحات)`)}</td>
                      {['opening_qty', 'qty_in', 'qty_out', 'current_qty'].map(k => <td key={k} className="px-3 py-1.5 text-end tabular-nums"><Amount value={t[k]} lang={lang} /></td>)}
                      <td /><td />
                      <td className="px-3 py-1.5 text-end tabular-nums"><Amount value={t.stock_value} lang={lang} /></td>
                      <td className="px-3 py-1.5 text-end tabular-nums"><Amount value={t.selling_value} lang={lang} /></td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
            {pages > 1 && (
              <nav className="flex items-center justify-between gap-2 text-sm print:hidden" aria-label={L('Pages', 'الصفحات')}>
                <GlassButton size="sm" variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>{L('Previous', 'السابق')}</GlassButton>
                <span>{L(`Page ${page + 1} of ${pages}`, `صفحة ${page + 1} من ${pages}`)}</span>
                <GlassButton size="sm" variant="secondary" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>{L('Next', 'التالي')}</GlassButton>
              </nav>
            )}
          </>
        )}
      </GlassCard>
    </div>
  );
}
