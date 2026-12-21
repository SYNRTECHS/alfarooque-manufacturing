'use client';

/* Settings -> Document numbering. Shows the prefix, the last number used and the next number of every document type
   for a year. A prefix (sales invoice, purchase invoice, journal) can be changed for new numbers; a counter can only be
   raised, with a reason, never lowered, so a number is never issued twice. Administrators only change things; the
   server checks it again. */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

const API = '/api/settings/numbering';
async function call(url, options) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options });
  const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}
const send = (method, body) => call(API, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export default function NumberingPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [prefixes, setPrefixes] = useState({});
  const [raise, setRaise] = useState(null);   // { doc_type, last_no, reason }
  const [busy, setBusy] = useState('');

  const load = useCallback(() => {
    setError(''); setData(null);
    call(`${API}?year=${encodeURIComponent(year)}`).then(d => { setData(d); setPrefixes(Object.fromEntries(d.rows.filter(r => r.editable).map(r => [r.setting, r.prefix]))); }).catch(e => setError(e.message));
  }, [year]);
  useEffect(load, [load]);

  const changed = data && data.rows.filter(r => r.editable && prefixes[r.setting] !== r.prefix).map(r => r.setting);
  async function savePrefixes() {
    setBusy('prefix');
    try { await send('PATCH', Object.fromEntries(changed.map(k => [k, prefixes[k]]))); toast(L('Prefixes saved. They apply to new numbers only.', 'تم حفظ البادئات. تسري على الأرقام الجديدة فقط.'), 'success'); load(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  async function raiseCounter(e) {
    e.preventDefault(); setBusy('raise');
    try { await send('POST', { doc_type: raise.doc_type, year: Number(year), last_no: Number(raise.last_no), reason: raise.reason }); toast(L('Counter raised.', 'تم رفع العداد.'), 'success'); setRaise(null); load(); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Document numbering', 'ترقيم المستندات')}
        description={L('Numbers are issued without gaps as PREFIX-YEAR-00001. A counter can only be raised, never lowered.', 'تُصدر الأرقام بلا فجوات بصيغة البادئة-السنة-00001. يمكن رفع العداد فقط ولا يمكن خفضه.')} />
      <GlassCard pad>
        <label className="block max-w-[10rem]"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Year', 'السنة')}</span>
          <GlassInput type="number" min="2000" max="2100" value={year} onChange={e => setYear(e.target.value)} /></label>
      </GlassCard>
      <GlassCard>
        {error ? <p role="alert" className="p-6 text-sm">{error}</p>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={8} cols={5} /></div> : (
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead><tr>{[L('Document', 'المستند'), L('Prefix', 'البادئة'), L('Last number used', 'آخر رقم مستخدم'), L('Next number', 'الرقم التالي'), L('Other years', 'سنوات أخرى'), ''].map((h, i) => <th key={i} className="px-3 py-2 text-start font-semibold">{h}</th>)}</tr></thead>
              <tbody>{data.rows.map(r => (
                <tr key={r.doc_type} className="border-t border-[color:var(--bd)] align-top">
                  <td className="px-3 py-2">{lang === 'ar' ? r.ar : r.en}</td>
                  <td className="px-3 py-2 min-w-[8rem]">{r.editable
                    ? <GlassInput dir="ltr" value={prefixes[r.setting] || ''} maxLength={12} aria-label={`${r.en} prefix`} onChange={e => setPrefixes(p => ({ ...p, [r.setting]: e.target.value }))} />
                    : <span dir="ltr">{r.prefix || L('Set in the database', 'محددة في قاعدة البيانات')}</span>}</td>
                  <td className="px-3 py-2 tabular-nums" dir="ltr">{r.last_no || L('none yet', 'لا يوجد')}</td>
                  <td className="px-3 py-2 tabular-nums" dir="ltr">{r.next_number || '—'}</td>
                  <td className="px-3 py-2 text-xs text-[color:var(--tx-3)]" dir="ltr">{r.years.filter(y => String(y.year) !== String(data.year)).map(y => `${y.year}: ${y.last_no}`).join('  ') || '—'}</td>
                  <td className="px-3 py-2 text-end"><GlassButton size="sm" variant="secondary" onClick={() => setRaise({ doc_type: r.doc_type, last_no: String(r.last_no + 1), reason: '' })}>{L('Raise counter', 'رفع العداد')}</GlassButton></td>
                </tr>))}</tbody>
            </table>
              {changed.length > 0 && <div className="p-3 border-t border-[color:var(--bd)] flex items-center gap-3">
                <GlassButton onClick={savePrefixes} loading={busy === 'prefix'}>{L('Save prefixes', 'حفظ البادئات')}</GlassButton>
                <span className="text-xs text-[color:var(--tx-3)]">{L('A new prefix applies to new numbers only; issued numbers do not change.', 'البادئة الجديدة تسري على الأرقام الجديدة فقط؛ لا تتغير الأرقام الصادرة.')}</span></div>}
            </div>)}
      </GlassCard>
      {raise && (
        <GlassCard pad>
          <form onSubmit={raiseCounter} className="grid grid-cols-1 sm:grid-cols-[10rem_1fr_auto_auto] gap-3 items-end">
            <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Last number used', 'آخر رقم مستخدم')}</span>
              <GlassInput type="number" min="1" dir="ltr" value={raise.last_no} onChange={e => setRaise({ ...raise, last_no: e.target.value })} required /></label>
            <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Reason', 'السبب')}</span>
              <GlassInput value={raise.reason} maxLength={500} onChange={e => setRaise({ ...raise, reason: e.target.value })} required /></label>
            <GlassButton type="submit" loading={busy === 'raise'}>{L('Raise', 'رفع')}</GlassButton>
            <GlassButton type="button" variant="secondary" onClick={() => setRaise(null)}>{L('Cancel', 'إلغاء')}</GlassButton>
          </form>
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('The next number issued will be one above this. The change is written to the audit history and cannot be undone.', 'سيكون الرقم التالي أعلى بواحد. يُسجل التغيير في سجل التدقيق ولا يمكن التراجع عنه.')}</p>
        </GlassCard>)}
    </div>
  );
}
