'use client';

/* Settings -> Approvals. Rules say which vouchers must be approved before they are posted: by kind, from an amount,
   and by someone other than the person who prepared them. Below, the drafts a rule applies to, with what each still
   needs. Administrators only; the server checks it again. A rule is enforced where vouchers are posted. */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSkeletonRows, GlassBadge, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

const API = '/api/settings/approvals';
const money = v => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
async function call(url, options) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options });
  const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}
const send = (method, body) => call(API, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const PAGE_OF = { bill: id => `/bills/${id}`, journal: id => `/journal-entries/${id}`, receipt: id => `/receipts/${id}`, payment: id => `/payments/${id}` };

export default function ApprovalsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [edit, setEdit] = useState({});   // kind -> { min_amount, require_other_person, is_active }
  const [busy, setBusy] = useState('');

  const load = useCallback(() => {
    setError('');
    call(API).then(d => {
      setData(d);
      setEdit(Object.fromEntries(d.rules.map(r => [r.kind, r.rule ? { min_amount: String(r.rule.min_amount), require_other_person: r.rule.require_other_person, is_active: r.rule.is_active }
        : { min_amount: '0', require_other_person: true, is_active: false }])));
    }).catch(e => setError(e.message));
  }, []);
  useEffect(load, [load]);

  async function saveRule(kind) {
    setBusy(kind);
    try { await send('PUT', { kind, ...edit[kind] }); toast(L('Rule saved.', 'تم حفظ القاعدة.'), 'success'); load(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  async function approve(row) {
    const note = window.prompt(L('Note for the approval (optional):', 'ملاحظة للاعتماد (اختياري):'));
    if (note === null) return;
    setBusy(row.id);
    try { await send('POST', { voucher_id: row.id, kind: row.kind, expected_version: row.version, note }); toast(L('Approved.', 'تم الاعتماد.'), 'success'); load(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  const kindLabel = k => { const r = data && data.rules.find(x => x.kind === k); return r ? (lang === 'ar' ? r.ar : r.en) : k; };
  const needLabel = { pending: L('Waiting for approval', 'بانتظار الاعتماد'), stale: L('Changed after approval', 'تغيّر بعد الاعتماد'), other_person: L('Approved by the preparer: another approver needed', 'اعتمده المُعِدّ: يلزم معتمد آخر'), approved: L('Approved', 'معتمد') };
  const tone = { pending: 'neutral', stale: 'neutral', other_person: 'neutral', approved: 'success' };

  return (
    <div className="space-y-4">
      <PageHeader title={L('Approvals', 'الاعتمادات')}
        description={L('Choose which vouchers need approval before they are posted. Approvers are administrators; the person who prepared a voucher cannot approve it when the rule asks for another person.', 'حدد السندات التي تحتاج إلى اعتماد قبل الترحيل. المعتمدون هم المسؤولون؛ ولا يمكن لمُعِدّ السند اعتماده عندما تشترط القاعدة شخصاً آخر.')} />
      <GlassCard>
        {error ? <p role="alert" className="p-6 text-sm">{error}</p> : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={5} cols={5} /></div> : (
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr>{[L('Voucher kind', 'نوع السند'), L('Approval needed from amount', 'يلزم الاعتماد من مبلغ'), L('Another person must approve', 'يلزم معتمد آخر'), L('Rule active', 'القاعدة مفعّلة'), ''].map((h, i) => <th key={i} className="px-3 py-2 text-start font-semibold">{h}</th>)}</tr></thead>
            <tbody>{data.rules.map(r => edit[r.kind] && (
              <tr key={r.kind} className="border-t border-[color:var(--bd)]">
                <td className="px-3 py-2">{lang === 'ar' ? r.ar : r.en}</td>
                <td className="px-3 py-2 max-w-[10rem]"><GlassInput inputMode="decimal" dir="ltr" aria-label={`${r.en} minimum amount`} value={edit[r.kind].min_amount} onChange={e => setEdit({ ...edit, [r.kind]: { ...edit[r.kind], min_amount: e.target.value } })} /></td>
                <td className="px-3 py-2"><input type="checkbox" aria-label={`${r.en} another person`} checked={edit[r.kind].require_other_person} onChange={e => setEdit({ ...edit, [r.kind]: { ...edit[r.kind], require_other_person: e.target.checked } })} /></td>
                <td className="px-3 py-2"><input type="checkbox" aria-label={`${r.en} active`} checked={edit[r.kind].is_active} onChange={e => setEdit({ ...edit, [r.kind]: { ...edit[r.kind], is_active: e.target.checked } })} /></td>
                <td className="px-3 py-2 text-end"><GlassButton size="sm" loading={busy === r.kind} onClick={() => saveRule(r.kind)}>{L('Save', 'حفظ')}</GlassButton></td>
              </tr>))}</tbody>
          </table></div>)}
      </GlassCard>
      <GlassCard>
        <h2 className="px-4 pt-3 text-sm font-semibold">{L('Drafts that need approval', 'المسودات التي تحتاج إلى اعتماد')}</h2>
        {!data ? null : data.queue.length === 0 ? <p className="p-6 text-sm text-[color:var(--tx-3)]">{L('No draft voucher is covered by an active rule.', 'لا توجد مسودة سند تغطيها قاعدة مفعّلة.')}</p> : (
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr>{[L('Date', 'التاريخ'), L('Kind', 'النوع'), L('Party / reference', 'الطرف / المرجع'), L('Amount', 'المبلغ'), L('Status', 'الحالة'), ''].map((h, i) => <th key={i} className={`px-3 py-2 font-semibold ${i === 3 ? 'text-end' : 'text-start'}`}>{h}</th>)}</tr></thead>
            <tbody>{data.queue.map(q => (
              <tr key={q.id} className="border-t border-[color:var(--bd)]">
                <td className="px-3 py-1.5 tabular-nums" dir="ltr">{q.voucher_date}</td><td className="px-3 py-1.5">{kindLabel(q.kind)}</td>
                <td className="px-3 py-1.5">{[q.party_name, q.reference].filter(Boolean).join(' — ') || '—'}</td>
                <td className="px-3 py-1.5 text-end tabular-nums" dir="ltr">{money(q.amount)}</td>
                <td className="px-3 py-1.5"><GlassBadge tone={tone[q.need]}>{needLabel[q.need]}</GlassBadge></td>
                <td className="px-3 py-1.5 text-end whitespace-nowrap">
                  {PAGE_OF[q.kind] && <a className="underline me-3" href={PAGE_OF[q.kind](q.id)}>{L('Open', 'فتح')}</a>}
                  {q.need !== 'approved' && <GlassButton size="sm" loading={busy === q.id} onClick={() => approve(q)}>{L('Approve', 'اعتماد')}</GlassButton>}
                </td>
              </tr>))}</tbody>
          </table></div>)}
      </GlassCard>
    </div>
  );
}
