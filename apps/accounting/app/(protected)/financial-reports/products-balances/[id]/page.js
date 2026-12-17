'use client';

/* Stock card of one product (acc_fr_stock_card, migration v33): the opening quantity at the first day, then every
   movement with its date and time, document (opening the document where it exists here), type, price, in, out, running
   balance, moving average cost, branch and who created it ("—" where the source does not record it). */

import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'next/navigation';
import PageHeader from '@/components/PageHeader';
import { GlassCard, GlassField, GlassInput } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { stockCardTable } from '@/lib/ledgerReports';
import { useL, useReport, useDimensions, StateBox, Notices, BranchField, FilterCard, ExportBar, Amount, DrillLink, today } from '@/components/FinancialReportKit';

const TYPES = {
  purchase: ['Purchase', 'شراء'], purchase_return: ['Purchase return', 'مرتجع شراء'], sale: ['Sale', 'بيع'], sale_return: ['Sales return', 'مرتجع بيع'],
  stock_receipt: ['Stock receipt', 'استلام مخزني'], stock_issue: ['Stock issue', 'صرف مخزني'], transfer_in: ['Transfer in', 'تحويل وارد'], transfer_out: ['Transfer out', 'تحويل صادر'],
  receipt: ['Receipt', 'استلام'], issue: ['Issue', 'صرف'], adjustment_in: ['Adjustment in', 'تسوية زيادة'], adjustment_out: ['Adjustment out', 'تسوية نقص'],
  return_in: ['Return in', 'مرتجع وارد'], return_out: ['Return out', 'مرتجع صادر'],
};

export default function StockCardPage() {
  const { id } = useParams();
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [form, setForm] = useState(null);
  const [query, setQuery] = useState(null);

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search);
    const f = { from: sp.get('from') || `${today().slice(0, 4)}-01-01`, to: sp.get('to') || today(), branch: sp.get('branch') || '' };
    setForm(f);
    setQuery({ report: 'stock-card', product: String(id), from: f.from, to: f.to, ...(f.branch ? { branch: f.branch } : {}) });
  }, [id]);
  const { phase, data, error, reload } = useReport(query);
  const table = useMemo(() => (data ? stockCardTable(data, lang) : null), [data, lang]);
  const typeLabel = t => (TYPES[t] ? TYPES[t][lang === 'ar' ? 1 : 0] : t);
  const p = data && data.product;

  return (
    <div className="space-y-4">
      <PageHeader title={p ? `${L('Stock card', 'بطاقة صنف')}: ${p.code || ''} ${lang === 'ar' ? p.name_ar || p.name : p.name}` : L('Stock card', 'بطاقة صنف')}
        description={<DrillLink href="/financial-reports/products-balances">{L('Back to products balances', 'العودة إلى أرصدة المنتجات')}</DrillLink>}
        actions={<ExportBar table={table && { ...table, rows: table.rows.map(r => ({ ...r, type: typeLabel(r.type) })) }} lang={lang} fileName={`stock-card-${p ? p.code || id : id}`} disabled={!data} xlsxQuery={query || undefined} />} />

      {form && (
        <FilterCard lang={lang} busy={phase === 'loading'} onApply={() => setQuery({ report: 'stock-card', product: String(id), from: form.from, to: form.to, ...(form.branch ? { branch: form.branch } : {}) })}>
          <GlassField label={L('From', 'من')}><GlassInput type="date" value={form.from} onChange={e => setForm({ ...form, from: e.target.value })} /></GlassField>
          <GlassField label={L('To', 'إلى')}><GlassInput type="date" value={form.to} onChange={e => setForm({ ...form, to: e.target.value })} /></GlassField>
          <BranchField dims={dims} value={form.branch} onChange={v => setForm({ ...form, branch: v })} lang={lang} warehouses />
        </FilterCard>
      )}

      <GlassCard pad className="space-y-3">
        <StateBox phase={phase} error={error} lang={lang} onRetry={reload}
          empty={phase === 'ok' && data && !data.lines.length ? L('No movement in this period.', 'لا توجد حركة في هذه الفترة.') : null} />
        {phase === 'ok' && data && (
          <>
            <Notices warnings={table.warnings} />
            <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              {[[L('Opening quantity', 'الكمية الافتتاحية'), data.opening_qty], [L('Opening average cost', 'متوسط التكلفة الافتتاحي'), data.opening_average_cost],
                [L('Closing quantity', 'الكمية الختامية'), data.closing_qty], [L('Closing average cost', 'متوسط التكلفة الختامي'), data.closing_average_cost]]
                .map(([k, v]) => <div key={k}><dt className="text-xs text-[color:var(--tx-3)]">{k}</dt><dd className="tabular-nums"><Amount value={v} lang={lang} /></dd></div>)}
            </dl>
            {data.lines.length > 0 && (
              <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)]">
                <table className="w-full min-w-[960px] text-sm">
                  <caption className="sr-only">{table.title}</caption>
                  <thead className="bg-[color:var(--bg-2,#f8fafc)]"><tr>
                    {[L('Date / time', 'التاريخ / الوقت'), L('Document', 'المستند'), L('Type', 'النوع'), L('Price', 'السعر'), L('In', 'وارد'), L('Out', 'صادر'),
                      L('Balance', 'الرصيد'), L('Average cost', 'متوسط التكلفة'), L('Branch', 'الفرع'), L('Created by', 'بواسطة')]
                      .map((h, i) => <th key={h} scope="col" className={`px-3 py-2 font-semibold whitespace-nowrap ${i >= 3 && i <= 7 ? 'text-end' : 'text-start'}`}>{h}</th>)}
                  </tr></thead>
                  <tbody>
                    {data.lines.map(l => (
                      <tr key={`${l.src}:${l.key}`} className="border-t border-[color:var(--bd)]">
                        <td className="px-3 py-1.5 whitespace-nowrap tabular-nums" dir="ltr">{l.at ? String(l.at).replace('T', ' ').slice(0, 16) : l.date}</td>
                        <td className="px-3 py-1.5 whitespace-nowrap"><DrillLink href={l.href}>{l.doc_ref || l.doc_id || '—'}</DrillLink></td>
                        <td className="px-3 py-1.5 whitespace-nowrap">{typeLabel(l.type)}</td>
                        {['price', 'qty_in', 'qty_out', 'balance', 'average_cost'].map(k => <td key={k} className="px-3 py-1.5 text-end tabular-nums"><Amount value={k === 'qty_in' || k === 'qty_out' ? (Number(l[k]) || null) : l[k]} lang={lang} missing={k.startsWith('qty') ? ' ' : undefined} /></td>)}
                        <td className="px-3 py-1.5 whitespace-nowrap">{l.branch_name || l.branch_id || '—'}</td>
                        <td className="px-3 py-1.5 whitespace-nowrap">{l.created_by || <span className="text-[color:var(--tx-4)]" title={L('Not recorded by the source', 'غير مسجل في المصدر')}>—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </GlassCard>
    </div>
  );
}
