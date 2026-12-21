'use client';

/* Settings -> Audit history: who did what and when, across documents, ledger, vouchers, posting switches, accounting
   setup and permissions. Read only. Filter by source, dates and text; export the shown rows with the same Excel / PDF /
   print helper as the ledger pages. */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { exportLedger } from '@/lib/ledgerExport';

const COLUMNS = [
  { key: 'at', en: 'When', ar: 'الوقت' }, { key: 'source_label', en: 'Area', ar: 'المجال' }, { key: 'actor', en: 'By', ar: 'بواسطة' },
  { key: 'action', en: 'Action', ar: 'الإجراء' }, { key: 'ref', en: 'Reference', ar: 'المرجع' }, { key: 'detail', en: 'Detail', ar: 'التفاصيل' },
];
const stamp = at => (at ? String(at).replace('T', ' ').slice(0, 19) : '');

export default function AuditHistoryPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [source, setSource] = useState('all');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  useEffect(() => { const t = setTimeout(() => { setQuery(search.trim()); setPage(1); }, 350); return () => clearTimeout(t); }, [search]);
  const url = useCallback((p, size) => {
    const q = new URLSearchParams({ source, page: String(p), pageSize: String(size) });
    if (from) q.set('from', from); if (to) q.set('to', to); if (query) q.set('q', query);
    return `/api/settings/audit?${q}`;
  }, [source, from, to, query]);
  const get = async u => {
    const r = await fetch(u, { credentials: 'same-origin', cache: 'no-store' });
    const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
    if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
    return b;
  };
  useEffect(() => {
    let live = true; setData(null); setError('');
    get(url(page, 50)).then(b => live && setData(b)).catch(e => live && setError(e.message));
    return () => { live = false; };
  }, [url, page]);

  const label = r => (data && data.sources[r.source] ? data.sources[r.source][lang === 'ar' ? 'ar' : 'en'] : r.source);

  async function doExport(format) {
    setBusy(format);
    try {
      const rows = [];
      for (let p = 1; p <= 40; p++) { const b = await get(url(p, 200)); rows.push(...b.rows); if (!b.has_more) break; }
      await exportLedger({ format, lang, title: L('Audit history', 'سجل التدقيق'), fileName: 'audit-history', columns: COLUMNS, orientation: 'landscape',
        period: [from, to].filter(Boolean).join(' → ') || undefined,
        rows: rows.map(r => ({ at: stamp(r.at), source_label: data.sources[r.source][lang === 'ar' ? 'ar' : 'en'], actor: r.actor, action: r.action, ref: r.ref, detail: r.detail })),
        totals: [[L('Entries', 'السجلات'), String(rows.length)]] });
    } catch (e) { toast(e.message || L('Could not export.', 'تعذر التصدير.'), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Audit history', 'سجل التدقيق')}
        description={L('Who changed what and when: documents, ledger, vouchers, posting switches, accounting setup and permissions. Read only.', 'من غيّر ماذا ومتى: المستندات والدفتر والسندات ومفاتيح الترحيل وإعداد المحاسبة والصلاحيات. للقراءة فقط.')}
        actions={<>
          <GlassButton variant="secondary" disabled={!data} loading={busy === 'excel'} onClick={() => doExport('excel')}>Excel</GlassButton>
          <GlassButton variant="secondary" disabled={!data} loading={busy === 'pdf'} onClick={() => doExport('pdf')}>PDF</GlassButton>
          <GlassButton variant="secondary" disabled={!data} loading={busy === 'print'} onClick={() => doExport('print')}>{L('Print', 'طباعة')}</GlassButton>
        </>} />
      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Area', 'المجال')}</span>
            <GlassSelect value={source} onChange={e => { setSource(e.target.value); setPage(1); }}>
              <option value="all">{L('All areas', 'كل المجالات')}</option>
              {data && Object.entries(data.sources).map(([k, v]) => <option key={k} value={k}>{lang === 'ar' ? v.ar : v.en}</option>)}
            </GlassSelect></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}</span><GlassInput type="date" value={from} onChange={e => { setFrom(e.target.value); setPage(1); }} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}</span><GlassInput type="date" value={to} onChange={e => { setTo(e.target.value); setPage(1); }} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Search', 'بحث')}</span><GlassInput value={search} onChange={e => setSearch(e.target.value)} placeholder={L('Person, action, reference', 'الشخص أو الإجراء أو المرجع')} /></label>
        </div>
      </GlassCard>
      <GlassCard>
        {error ? <p role="alert" className="p-6 text-sm">{error}</p>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={8} cols={6} /></div>
          : data.rows.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No audit records match.', 'لا توجد سجلات تدقيق مطابقة.')}</p>
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-start">{COLUMNS.map(c => <th key={c.key} className="px-3 py-2 text-start font-semibold whitespace-nowrap">{lang === 'ar' ? c.ar : c.en}</th>)}</tr></thead>
                <tbody>{data.rows.map((r, i) => (
                  <tr key={`${r.source}-${r.at}-${i}`} className="border-t border-[color:var(--bd)] align-top">
                    <td className="px-3 py-1.5 whitespace-nowrap tabular-nums" dir="ltr">{stamp(r.at)}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{label(r)}</td>
                    <td className="px-3 py-1.5">{r.actor || '—'}</td>
                    <td className="px-3 py-1.5">{r.action}</td>
                    <td className="px-3 py-1.5 break-all" dir="ltr">{r.ref}</td>
                    <td className="px-3 py-1.5 max-w-[34rem] break-words">{r.detail}</td>
                  </tr>))}</tbody>
              </table>
              <div className="flex items-center justify-between p-3">
                <GlassButton size="sm" variant="secondary" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>{L('Previous', 'السابق')}</GlassButton>
                <span className="text-xs text-[color:var(--tx-3)]">{L('Page', 'صفحة')} {page}</span>
                <GlassButton size="sm" variant="secondary" disabled={!data.has_more} onClick={() => setPage(p => p + 1)}>{L('Next', 'التالي')}</GlassButton>
              </div>
            </div>
          )}
      </GlassCard>
    </div>
  );
}
