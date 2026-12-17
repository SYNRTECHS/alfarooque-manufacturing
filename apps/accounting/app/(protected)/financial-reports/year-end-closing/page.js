'use client';

/* Year-end closing (migration v33). The preview shows the one entry that would move every revenue and expense
   account's balance into the chosen equity account; nothing is posted until an accountant with the Post permission
   approves exactly that preview. A closing is reopened only with a reason, by posting its reverse; both are audited.
   Years still in the imported SmartLife ledger are closed by SmartLife's own next-year opening entry and are shown as
   preview only. */

import { useEffect, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { GlassCard, GlassButton, GlassSelect, GlassField, GlassInput, GlassModal, GlassBadge, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { useL, useDimensions, getJson, postJson, StateBox, Amount, currentYear } from '@/components/FinancialReportKit';

const BLOCKERS = {
  YEAR_KEPT_IN_SMARTLIFE: ['This year is in the imported SmartLife ledger. SmartLife closed it through the next year\'s opening entry; only years of the books kept here are closed here.', 'هذه السنة في دفتر سمارت لايف المستورد، وقد أقفلها سمارت لايف بقيد افتتاح السنة التالية؛ تُقفل هنا سنوات الدفاتر المحفوظة هنا فقط.'],
  UNCLASSIFIED_ACCOUNTS: ['Accounts with a balance have no statement section: classify them before closing.', 'حسابات لها رصيد بلا تصنيف في القوائم: صنفها قبل الإقفال.'],
  NOTHING_TO_CLOSE: ['No revenue or expense account has a balance.', 'لا يوجد رصيد في حسابات الإيرادات والمصروفات.'],
  ALREADY_CLOSED: ['This year is already closed. Reopen it first to close it again.', 'هذه السنة مقفلة بالفعل. أعد فتحها أولاً.'],
  PERIOD_CLOSED: ['The period of the year\'s last day is closed.', 'الفترة التي تضم آخر يوم في السنة مقفلة.'],
};

export default function YearEndClosingPage() {
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [year, setYear] = useState(String(Number(currentYear()) - 1));
  const [equity, setEquity] = useState('');
  const [preview, setPreview] = useState({ phase: 'idle', data: null, error: '' });
  const [list, setList] = useState({ phase: 'loading', data: null, error: '' });
  const [confirm, setConfirm] = useState(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);

  const loadList = () => getJson('/api/financial-reports?report=closings').then(b => setList({ phase: 'ok', data: b.data, error: '' }))
    .catch(e => setList({ phase: 'error', data: null, error: e.message }));
  useEffect(() => { loadList(); }, []);

  async function runPreview() {
    if (!equity) { toast(L('Choose the equity account first.', 'اختر حساب حقوق الملكية أولاً.'), 'amber'); return; }
    setPreview({ phase: 'loading', data: null, error: '' });
    try {
      const b = await getJson(`/api/financial-reports?${new URLSearchParams({ report: 'closing-preview', fiscal_year: year, equity_account: equity })}`);
      setPreview({ phase: 'ok', data: b.data, error: '' });
    } catch (e) { setPreview({ phase: 'error', data: null, error: e.message }); }
  }
  async function submit() {
    setBusy(true);
    try {
      const payload = confirm.kind === 'approve'
        ? { action: 'approve', fiscal_year: Number(confirm.year), equity_account: equity, preview_hash: preview.data.preview_hash, note: text }
        : { action: 'reopen', fiscal_year: Number(confirm.year), reason: text };
      const b = await postJson('/api/financial-reports', payload);
      setList({ phase: 'ok', data: b.closings, error: '' });
      toast(confirm.kind === 'approve' ? L('The closing entry was posted.', 'تم ترحيل قيد الإقفال.') : L('The year was reopened.', 'تمت إعادة فتح السنة.'), 'emerald');
      setConfirm(null); setText('');
      if (preview.data) runPreview();
    } catch (e) { toast(e.message, 'red'); }
    finally { setBusy(false); }
  }

  const years = (dims && dims.fiscal_years) || [];
  const d = preview.data;
  return (
    <div className="space-y-4">
      <PageHeader title={L('Year-end closing', 'إقفال السنة المالية')}
        description={L('Preview the entry that closes revenue and expenses into equity. Nothing is posted until an authorized accountant approves it.',
          'معاينة القيد الذي يقفل الإيرادات والمصروفات في حقوق الملكية. لا يُرحَّل شيء قبل موافقة محاسب مخول.')} />

      <GlassCard pad>
        <form onSubmit={e => { e.preventDefault(); runPreview(); }} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
          <GlassField label={L('Fiscal year', 'السنة المالية')}>
            <GlassSelect value={year} onChange={e => { setYear(e.target.value); setPreview({ phase: 'idle', data: null, error: '' }); }}>
              {[...new Set([...years.map(y => y.year_start.slice(0, 4)), currentYear()])].sort().map(y => <option key={y} value={y}>{y}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Equity account that receives the result', 'حساب حقوق الملكية الذي يستقبل النتيجة')}>
            <GlassSelect value={equity} onChange={e => { setEquity(e.target.value); setPreview({ phase: 'idle', data: null, error: '' }); }}>
              <option value="">{L('Choose…', 'اختر…')}</option>
              {((dims && dims.equity_accounts) || []).map(a => <option key={a.account_code} value={a.account_code}>{a.account_code} {lang === 'ar' ? a.name_ar || a.name : a.name}</option>)}
            </GlassSelect>
          </GlassField>
          <div><GlassButton type="submit" loading={preview.phase === 'loading'}>{L('Preview', 'معاينة')}</GlassButton></div>
        </form>
      </GlassCard>

      {preview.phase !== 'idle' && (
        <GlassCard pad className="space-y-3">
          <StateBox phase={preview.phase} error={preview.error} lang={lang} onRetry={runPreview} />
          {d && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm">{L('Closing entry dated', 'قيد الإقفال بتاريخ')} <span dir="ltr">{d.year_end}</span> · {L('Result', 'النتيجة')} <Amount value={d.net_result} lang={lang} /></div>
                <GlassBadge tone={d.can_post ? 'emerald' : 'amber'}>{d.can_post ? L('Ready for approval', 'جاهز للموافقة') : L('Preview only', 'معاينة فقط')}</GlassBadge>
              </div>
              {d.blockers.length > 0 && (
                <ul className="space-y-1">
                  {d.blockers.map((b, i) => <li key={i} role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
                    {(BLOCKERS[b.code] ? BLOCKERS[b.code][lang === 'ar' ? 1 : 0] : b.code)}{b.accounts ? ` (${b.accounts.join(', ')})` : ''}</li>)}
                </ul>
              )}
              <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)]">
                <table className="w-full min-w-[560px] text-sm">
                  <caption className="sr-only">{L('Closing entry lines', 'أسطر قيد الإقفال')}</caption>
                  <thead className="bg-[color:var(--bg-2,#f8fafc)]"><tr>
                    <th scope="col" className="px-3 py-2 text-start">{L('Account No', 'رقم الحساب')}</th><th scope="col" className="px-3 py-2 text-start">{L('Name', 'الاسم')}</th>
                    <th scope="col" className="px-3 py-2 text-end">{L('Debit', 'مدين')}</th><th scope="col" className="px-3 py-2 text-end">{L('Credit', 'دائن')}</th></tr></thead>
                  <tbody>
                    {d.lines.map(l => <tr key={l.account_code} className={`border-t border-[color:var(--bd)] ${l.equity ? 'font-semibold' : ''}`}>
                      <td className="px-3 py-1.5 tabular-nums" dir="ltr">{l.account_code}</td><td className="px-3 py-1.5">{l.name}</td>
                      <td className="px-3 py-1.5 text-end tabular-nums"><Amount value={l.debit} lang={lang} /></td><td className="px-3 py-1.5 text-end tabular-nums"><Amount value={l.credit} lang={lang} /></td></tr>)}
                    <tr className="border-t border-[color:var(--bd)] font-semibold bg-[color:var(--bg-2,#f8fafc)]"><td className="px-3 py-1.5" colSpan={2}>{L('Total', 'الإجمالي')}</td>
                      <td className="px-3 py-1.5 text-end tabular-nums"><Amount value={d.total_debit} lang={lang} /></td><td className="px-3 py-1.5 text-end tabular-nums"><Amount value={d.total_credit} lang={lang} /></td></tr>
                  </tbody>
                </table>
              </div>
              <GlassButton disabled={!d.can_post} onClick={() => { setText(''); setConfirm({ kind: 'approve', year: d.fiscal_year }); }}>{L('Approve and post the closing', 'الموافقة وترحيل الإقفال')}</GlassButton>
            </>
          )}
        </GlassCard>
      )}

      <GlassCard pad className="space-y-3">
        <h2 className="text-sm font-semibold">{L('Closings and audit', 'عمليات الإقفال وسجل التدقيق')}</h2>
        <StateBox phase={list.phase === 'loading' ? 'loading' : list.phase} error={list.error} lang={lang} onRetry={loadList}
          empty={list.phase === 'ok' && !list.data.closings.length ? L('No year has been closed here.', 'لم تُقفل أي سنة هنا.') : null} />
        {list.phase === 'ok' && list.data.closings.length > 0 && (
          <ul className="space-y-2">
            {list.data.closings.map(c => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:var(--bd)] p-3 text-sm">
                <div>
                  <div className="font-semibold">{c.fiscal_year} · <GlassBadge tone={c.status === 'posted' ? 'emerald' : 'neutral'}>{c.status === 'posted' ? L('Closed', 'مقفلة') : L('Reopened', 'أعيد فتحها')}</GlassBadge></div>
                  <div className="text-xs text-[color:var(--tx-3)]">{c.entry_no} · {c.equity_account_code} {c.equity_account_name} · {L('Result', 'النتيجة')} <Amount value={c.net_result} lang={lang} /></div>
                  <div className="text-xs text-[color:var(--tx-3)]">{L('Approved by', 'وافق')} {c.approved_by || '—'} · <span dir="ltr">{String(c.approved_at).slice(0, 16)}</span>{c.reopen_reason ? ` · ${L('Reopened', 'أعيد فتحها')}: ${c.reopen_reason}` : ''}</div>
                </div>
                {c.status === 'posted' && <GlassButton size="sm" variant="secondary" onClick={() => { setText(''); setConfirm({ kind: 'reopen', year: c.fiscal_year }); }}>{L('Reopen', 'إعادة فتح')}</GlassButton>}
              </li>
            ))}
          </ul>
        )}
        {list.phase === 'ok' && list.data.audit.length > 0 && (
          <details className="text-xs"><summary className="cursor-pointer">{L('Audit trail', 'سجل التدقيق')}</summary>
            <ul className="mt-2 space-y-1">{list.data.audit.map((a, i) => <li key={i}><span dir="ltr">{String(a.at).slice(0, 19)}</span> · {a.fiscal_year} · {a.action} · {a.actor || '—'}</li>)}</ul>
          </details>
        )}
      </GlassCard>

      {confirm && (
        <GlassModal title={confirm.kind === 'approve' ? L(`Approve the closing of ${confirm.year}`, `الموافقة على إقفال ${confirm.year}`) : L(`Reopen ${confirm.year}`, `إعادة فتح ${confirm.year}`)}
          onClose={() => !busy && setConfirm(null)}
          footer={<><GlassButton variant="secondary" onClick={() => setConfirm(null)} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton>
            <GlassButton onClick={submit} loading={busy} disabled={confirm.kind === 'reopen' && !text.trim()}>{confirm.kind === 'approve' ? L('Post the closing entry', 'ترحيل قيد الإقفال') : L('Post the reversal', 'ترحيل العكس')}</GlassButton></>}>
          <p className="text-sm mb-3">{confirm.kind === 'approve'
            ? L('One journal entry will be posted on the last day of the year with the lines of the preview. It can be undone only by an audited reopen.', 'سيُرحَّل قيد واحد في آخر يوم من السنة بأسطر المعاينة، ولا يُلغى إلا بإعادة فتح مدققة.')
            : L('The exact reverse of the closing entry will be posted on the same date. Give the reason.', 'سيُرحَّل عكس قيد الإقفال تماماً في التاريخ نفسه. اذكر السبب.')}</p>
          <GlassField label={confirm.kind === 'approve' ? L('Note (optional)', 'ملاحظة (اختياري)') : L('Reason', 'السبب')} required={confirm.kind === 'reopen'}>
            <GlassInput value={text} maxLength={500} onChange={e => setText(e.target.value)} />
          </GlassField>
        </GlassModal>
      )}
    </div>
  );
}
