'use client';

/* Settings -> Data export. An administrator downloads a dataset of the accounting books as CSV or Excel for their own
   archive. Every download is logged. This is an export of business data, not a database backup: backups of the
   database itself are kept by the database service and are not controlled from this application. */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

const API = '/api/settings/export';
const stamp = at => (at ? String(at).replace('T', ' ').slice(0, 19) : '');

export default function DataExportPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [cat, setCat] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState({ dataset: '', from: '', to: '', format: 'csv' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    fetch(API, { credentials: 'same-origin', cache: 'no-store' }).then(async r => {
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      setCat(b);
    }).catch(e => setError(e.message));
  }, []);
  useEffect(load, [load]);
  const ds = cat && cat.datasets.find(d => d.key === form.dataset);

  async function download(e) {
    e.preventDefault(); setBusy(true);
    try {
      const q = new URLSearchParams({ dataset: form.dataset, format: form.format });
      if (ds && ds.dated) { if (form.from) q.set('from', form.from); if (form.to) q.set('to', form.to); }
      const r = await fetch(`${API}?${q}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) { const b = await r.json().catch(() => ({})); throw new Error(b.error || `HTTP ${r.status}`); }
      const name = ((r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/) || [])[1] || `${form.dataset}.${form.format}`;
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
      toast(L(`Downloaded ${r.headers.get('x-row-count') || ''} rows.`, `تم تنزيل ${r.headers.get('x-row-count') || ''} سجل.`), 'success'); load();
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Data export', 'تصدير البيانات')}
        description={L('Download accounting data as CSV or Excel for your own archive. Every download is logged. This is not a database backup: those are kept by the database service.', 'نزّل البيانات المحاسبية بصيغة CSV أو Excel لأرشيفك الخاص. يُسجل كل تنزيل. هذا ليس نسخة احتياطية لقاعدة البيانات؛ فهذه تحتفظ بها خدمة قاعدة البيانات.')} />
      <GlassCard pad>
        {error ? <p role="alert" className="text-sm">{error}</p> : !cat ? <div role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={3} cols={4} /></div> : (
          <form onSubmit={download} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
            <label className="block lg:col-span-2"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Dataset', 'مجموعة البيانات')}</span>
              <GlassSelect value={form.dataset} onChange={e => setForm({ ...form, dataset: e.target.value })} required>
                <option value="">{L('Choose…', 'اختر…')}</option>{cat.datasets.map(d => <option key={d.key} value={d.key}>{lang === 'ar' ? d.ar : d.en}</option>)}
              </GlassSelect></label>
            {ds && ds.dated && <>
              <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}{ds.range_required ? ' *' : ''}</span>
                <GlassInput type="date" value={form.from} required={ds.range_required} onChange={e => setForm({ ...form, from: e.target.value })} /></label>
              <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}{ds.range_required ? ' *' : ''}</span>
                <GlassInput type="date" value={form.to} required={ds.range_required} onChange={e => setForm({ ...form, to: e.target.value })} /></label></>}
            <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Format', 'الصيغة')}</span>
              <GlassSelect value={form.format} onChange={e => setForm({ ...form, format: e.target.value })}><option value="csv">CSV</option><option value="xlsx">Excel</option></GlassSelect></label>
            <GlassButton type="submit" loading={busy} disabled={!form.dataset}>{L('Download', 'تنزيل')}</GlassButton>
          </form>)}
        {cat && <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L(`Limits: ${cat.limits.csv_rows.toLocaleString('en-US')} rows for CSV, ${cat.limits.xlsx_rows.toLocaleString('en-US')} for Excel, ${cat.limits.range_days} days for the ledger lines. Over the limit the download is refused, never cut short.`, `الحدود: ${cat.limits.csv_rows.toLocaleString('en-US')} صفاً لـ CSV و${cat.limits.xlsx_rows.toLocaleString('en-US')} لـ Excel و${cat.limits.range_days} يوماً لبنود الدفتر. عند تجاوز الحد يُرفض التنزيل ولا يُقطع.`)}</p>}
      </GlassCard>
      <GlassCard>
        <h2 className="px-4 pt-3 text-sm font-semibold">{L('Latest downloads', 'آخر التنزيلات')}</h2>
        {!cat ? null : cat.recent.length === 0 ? <p className="p-6 text-sm text-[color:var(--tx-3)]">{L('Nothing downloaded yet.', 'لم يتم تنزيل شيء بعد.')}</p> : (
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr>{[L('When', 'الوقت'), L('Dataset', 'مجموعة البيانات'), L('Format', 'الصيغة'), L('Rows', 'السجلات'), L('Filter', 'التصفية')].map((h, i) => <th key={i} className="px-3 py-2 text-start font-semibold">{h}</th>)}</tr></thead>
            <tbody>{cat.recent.map((r, i) => {
              const d = cat.datasets.find(x => x.key === r.dataset);
              return <tr key={i} className="border-t border-[color:var(--bd)]"><td className="px-3 py-1.5 tabular-nums" dir="ltr">{stamp(r.at)}</td><td className="px-3 py-1.5">{d ? (lang === 'ar' ? d.ar : d.en) : r.dataset}</td>
                <td className="px-3 py-1.5">{r.format}</td><td className="px-3 py-1.5 tabular-nums">{r.row_count}</td><td className="px-3 py-1.5" dir="ltr">{[r.params && r.params.from, r.params && r.params.to].filter(Boolean).join(' → ') || '—'}</td></tr>;
            })}</tbody>
          </table></div>)}
      </GlassCard>
    </div>
  );
}
