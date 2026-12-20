'use client';

/* Recurring journal entries (v32): templates with a schedule (daily / weekly / monthly / quarterly / yearly, every N),
   balanced lines, an optional end date or number of runs. Drafts are generated only when someone presses Generate:
   one draft per due occurrence, never twice, never posted. List, add, edit, pause and resume. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, GlassModal, GlassField, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import { FREQUENCIES, formatAmount, sumUnits, fromUnits } from '@/lib/ledgerCore';

const FREQ_AR = { daily: 'يومي', weekly: 'أسبوعي', monthly: 'شهري', quarterly: 'ربع سنوي', yearly: 'سنوي' };
const STATUS = { active: ['Active', 'نشط', 'emerald'], paused: ['Paused', 'متوقف', 'amber'], ended: ['Ended', 'منتهٍ', 'slate'] };
const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const nextDate = t => {
  const step = { daily: [0, 1], weekly: [0, 7], monthly: [1, 0], quarterly: [3, 0], yearly: [12, 0] }[t.frequency];
  const n = t.runs_done * (t.interval_count || 1);
  const d = new Date(`${t.start_date}T00:00:00Z`);
  if (step[0]) { const day = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + step[0] * n); const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(day, last)); }
  else d.setUTCDate(d.getUTCDate() + step[1] * n);
  return d.toISOString().slice(0, 10);
};

export default function RecurringJournals() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission('journals');
  const [data, setData] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState('');
  const [asOf, setAsOf] = useState(todayIso());

  const load = useCallback(async () => {
    setError(null);
    try { setData(await voucherRequest('/api/journal-entries/recurring')); } catch (e) { setError(e); }
  }, []);
  useEffect(() => { load(); voucherRequest(`/api/chart-of-accounts?as_of=${todayIso()}`).then(r => setAccounts(r.accounts.filter(a => a.is_active && a.is_postable))).catch(() => setAccounts([])); }, [load]);
  const accountName = useMemo(() => Object.fromEntries(accounts.map(a => [a.id, `${a.account_code} ${(lang === 'ar' && a.name_ar) || a.name}`])), [accounts, lang]);

  async function act(t, action) {
    setBusy(`${action}:${t.id}`);
    try {
      const r = await voucherRequest(`/api/journal-entries/recurring/${t.id}`, 'POST', { action, as_of: asOf });
      if (action === 'generate') toast(r.generated.length ? L(`${r.generated.length} draft(s) created.`, `أنشئت ${r.generated.length} مسودة.`) : L('Nothing is due.', 'لا شيء مستحق.'), r.generated.length ? 'success' : 'neutral');
      load();
    } catch (e) { toast(errorText(e, lang), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Recurring journal entries', 'قيود اليومية المتكررة')}
        description={L('Templates create draft journal entries when you press Generate. Nothing runs by itself and nothing is posted automatically.', 'القوالب تنشئ مسودات قيود عند الضغط على "إنشاء". لا شيء يعمل تلقائياً ولا يُرحّل شيء تلقائياً.')}
        actions={<>
          <Link href="/journal-entries"><GlassButton variant="secondary">{L('Journal entries', 'قيود اليومية')}</GlassButton></Link>
          {perm.add && <GlassButton onClick={() => setEditing({})}>{L('New template', 'قالب جديد')}</GlassButton>}
        </>} />
      <GlassCard pad>
        <label className="block max-w-xs">
          <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Generate drafts due up to', 'إنشاء المسودات المستحقة حتى')}</span>
          <GlassInput type="date" value={asOf} onChange={e => e.target.value && setAsOf(e.target.value)} />
        </label>
      </GlassCard>
      <GlassCard>
        {error ? <div className="p-6 text-sm" role="alert">{errorText(error, lang)}</div>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={4} cols={6} /></div>
          : data.templates.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No recurring template yet.', 'لا توجد قوالب متكررة بعد.')}</p>
          : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px] text-sm">
                <caption className="sr-only">{L('Recurring templates', 'القوالب المتكررة')}</caption>
                <thead><tr>
                  <GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Schedule', 'الجدول')}</GlassTh><GlassTh className="text-end">{L('Amount', 'المبلغ')}</GlassTh>
                  <GlassTh>{L('Runs', 'المرات')}</GlassTh><GlassTh>{L('Next', 'التالي')}</GlassTh><GlassTh>{L('Status', 'الحالة')}</GlassTh><GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                </tr></thead>
                <tbody>
                  {data.templates.map(t => {
                    const runs = data.runs.filter(r => r.template_id === t.id);
                    const s = STATUS[t.status];
                    return (
                      <tr key={t.id} className="align-top">
                        <GlassTd className="!whitespace-normal"><p className="font-medium">{t.name}</p>{t.description && <p className="text-xs text-[color:var(--tx-3)]">{t.description}</p>}
                          {runs.length > 0 && <p className="mt-1 text-xs">{runs.slice(0, 3).map(r => r.voucher_id ? <Link key={r.occurrence} className="me-2 text-[color:var(--pr)] hover:underline" href={`/journal-entries/${r.voucher_id}`} dir="ltr">{r.run_date}</Link> : <span key={r.occurrence} className="me-2" dir="ltr">{r.run_date}</span>)}</p>}</GlassTd>
                        <GlassTd>{L(`Every ${t.interval_count > 1 ? `${t.interval_count} ` : ''}${t.frequency}`, `${FREQ_AR[t.frequency]}${t.interval_count > 1 ? ` كل ${t.interval_count}` : ''}`)}<span className="block text-xs text-[color:var(--tx-4)]" dir="ltr">{t.start_date}{t.end_date ? ` → ${t.end_date}` : ''}</span></GlassTd>
                        <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{formatAmount(fromUnits(sumUnits(t.lines.map(l => l.debit))))}</span></GlassTd>
                        <GlassTd>{t.runs_done}{t.max_runs ? ` / ${t.max_runs}` : ''}</GlassTd>
                        <GlassTd dir="ltr">{t.status === 'ended' ? '—' : nextDate(t)}</GlassTd>
                        <GlassTd><GlassBadge tone={s[2]}>{L(s[0], s[1])}</GlassBadge></GlassTd>
                        <GlassTd>
                          <div className="flex flex-wrap gap-1 justify-end">
                            {t.status === 'active' && perm.add && <GlassButton size="sm" loading={busy === `generate:${t.id}`} disabled={!!busy} onClick={() => act(t, 'generate')}>{L('Generate', 'إنشاء')}</GlassButton>}
                            {t.status !== 'ended' && perm.edit && <GlassButton size="sm" variant="secondary" disabled={!!busy} onClick={() => act(t, t.status === 'active' ? 'pause' : 'resume')}>{t.status === 'active' ? L('Pause', 'إيقاف') : L('Resume', 'استئناف')}</GlassButton>}
                            {perm.edit && <GlassButton size="sm" variant="secondary" disabled={!!busy} onClick={() => setEditing(t)}>{L('Edit', 'تعديل')}</GlassButton>}
                          </div>
                        </GlassTd>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
      </GlassCard>
      {editing && <TemplateForm template={editing} accounts={accounts} accountName={accountName} lang={lang} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function TemplateForm({ template, accounts, lang, onClose, onSaved }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const editing = !!template.id;
  const locked = editing && template.runs_done > 0;
  const [form, setForm] = useState({
    name: template.name || '', description: template.description || '', reference: template.reference || '', frequency: template.frequency || 'monthly',
    interval_count: template.interval_count || 1, start_date: template.start_date || todayIso(), end_date: template.end_date || '', max_runs: template.max_runs || '',
    lines: (template.lines || [{ account_id: '', debit: '', credit: '' }, { account_id: '', debit: '', credit: '' }]).map(l => ({ account_id: l.account_id || '', debit: l.debit ? String(l.debit) : '', credit: l.credit ? String(l.credit) : '', description: l.description || '' })),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const setLine = (i, k, v) => setForm(f => ({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)) }));
  const dr = sumUnits(form.lines.map(l => l.debit || 0)); const cr = sumUnits(form.lines.map(l => l.credit || 0));
  async function submit(e) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await voucherRequest('/api/journal-entries/recurring', 'POST', { ...form, id: template.id, expected_version: template.version, max_runs: form.max_runs || null, end_date: form.end_date || null });
      toast(L('Template saved.', 'تم حفظ القالب.'), 'success'); onSaved();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <GlassModal title={editing ? L('Edit template', 'تعديل القالب') : L('New recurring template', 'قالب متكرر جديد')} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <GlassField label={L('Name', 'الاسم')} required><GlassInput value={form.name} onChange={e => set('name', e.target.value)} required maxLength={120} /></GlassField>
          <GlassField label={L('Reference', 'المرجع')}><GlassInput value={form.reference} onChange={e => set('reference', e.target.value)} maxLength={120} /></GlassField>
          <GlassField label={L('Description', 'الوصف')}><GlassInput value={form.description} onChange={e => set('description', e.target.value)} maxLength={500} /></GlassField>
          <GlassField label={L('Frequency', 'التكرار')}><GlassSelect value={form.frequency} onChange={e => set('frequency', e.target.value)} disabled={locked}>{FREQUENCIES.map(f => <option key={f} value={f}>{L(f, FREQ_AR[f])}</option>)}</GlassSelect></GlassField>
          <GlassField label={L('Every', 'كل')}><GlassInput type="number" min={1} max={12} value={form.interval_count} onChange={e => set('interval_count', Number(e.target.value))} disabled={locked} /></GlassField>
          <GlassField label={L('First date', 'التاريخ الأول')} required><GlassInput type="date" value={form.start_date} onChange={e => set('start_date', e.target.value)} disabled={locked} required /></GlassField>
          <GlassField label={L('End date (optional)', 'تاريخ الانتهاء (اختياري)')}><GlassInput type="date" value={form.end_date} onChange={e => set('end_date', e.target.value)} /></GlassField>
          <GlassField label={L('Number of runs (optional)', 'عدد المرات (اختياري)')}><GlassInput type="number" min={1} max={1000} value={form.max_runs} onChange={e => set('max_runs', e.target.value)} /></GlassField>
        </div>
        {locked && <p className="text-xs text-[color:var(--tx-3)]">{L('Drafts were already generated: the first date, frequency and interval are fixed.', 'أنشئت مسودات بالفعل: التاريخ الأول والتكرار والفاصل ثابتة.')}</p>}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-sm">
            <thead><tr><GlassTh>{L('Account', 'الحساب')}</GlassTh><GlassTh>{L('Description', 'البيان')}</GlassTh><GlassTh className="text-end">{L('Debit', 'مدين')}</GlassTh><GlassTh className="text-end">{L('Credit', 'دائن')}</GlassTh><GlassTh><span className="sr-only">{L('Remove', 'حذف')}</span></GlassTh></tr></thead>
            <tbody>{form.lines.map((l, i) => (
              <tr key={i}>
                <GlassTd><GlassSelect value={l.account_id} onChange={e => setLine(i, 'account_id', e.target.value)} aria-label={L('Account', 'الحساب')}><option value="">{L('Choose', 'اختر')}</option>{accounts.map(a => <option key={a.id} value={a.id}>{a.account_code} — {(lang === 'ar' && a.name_ar) || a.name}</option>)}</GlassSelect></GlassTd>
                <GlassTd><GlassInput value={l.description} onChange={e => setLine(i, 'description', e.target.value)} aria-label={L('Description', 'البيان')} /></GlassTd>
                <GlassTd><GlassInput dir="ltr" inputMode="decimal" value={l.debit} onChange={e => setLine(i, 'debit', e.target.value)} className="text-end" aria-label={L('Debit', 'مدين')} /></GlassTd>
                <GlassTd><GlassInput dir="ltr" inputMode="decimal" value={l.credit} onChange={e => setLine(i, 'credit', e.target.value)} className="text-end" aria-label={L('Credit', 'دائن')} /></GlassTd>
                <GlassTd>{form.lines.length > 2 && <GlassButton size="sm" variant="minimal" onClick={() => setForm(f => ({ ...f, lines: f.lines.filter((_, j) => j !== i) }))} aria-label={L('Remove line', 'حذف السطر')}>×</GlassButton>}</GlassTd>
              </tr>))}
            </tbody>
            <tfoot><tr><GlassTd colSpan={2}><GlassButton size="sm" variant="secondary" onClick={() => setForm(f => ({ ...f, lines: [...f.lines, { account_id: '', debit: '', credit: '', description: '' }] }))}>{L('Add line', 'إضافة سطر')}</GlassButton></GlassTd>
              <GlassTd className="text-end font-semibold"><span dir="ltr">{formatAmount(fromUnits(dr))}</span></GlassTd><GlassTd className="text-end font-semibold"><span dir="ltr">{formatAmount(fromUnits(cr))}</span></GlassTd><GlassTd /></tr></tfoot>
          </table>
        </div>
        {dr !== cr && <p className="text-sm text-[#a9660a]">{L('Debit and credit must be equal.', 'يجب أن يتساوى المدين والدائن.')}</p>}
        {error && <p role="alert" className="text-sm text-[#c2362f]">{errorText(error, lang)}</p>}
        <div className="flex justify-end gap-2"><GlassButton variant="secondary" onClick={onClose} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton><GlassButton type="submit" loading={busy} disabled={dr !== cr || dr === 0}>{L('Save', 'حفظ')}</GlassButton></div>
      </form>
    </GlassModal>
  );
}
