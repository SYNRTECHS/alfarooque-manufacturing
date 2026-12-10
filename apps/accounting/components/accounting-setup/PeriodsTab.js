'use client';

/* Fiscal periods: create a year's twelve periods, close a period (nothing can then be posted with a date inside it)
   and reopen it. Closing and reopening need a reason and are audited. */

import { useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassTextarea, GlassField, GlassModal, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, TableWrap, day, moment, errorText } from './shared';

export default function PeriodsTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload, setData } = useLoad('/periods');
  const [year, setYear] = useState('');
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [dialog, setDialog] = useState(null);   // { period, action, reason }
  const [dialogError, setDialogError] = useState(null);

  const defaultYear = data ? String(data.today).slice(0, 4) : '';
  const chosenYear = year || defaultYear;

  async function createYear() {
    setBusy(true); setActionError(null);
    try {
      const done = await api('/periods', { method: 'POST', body: { action: 'create_year', year: Number(chosenYear) } });
      setData(done);
      toast(done.result.created ? L(`${done.result.created} periods created`, `أُنشئت ${done.result.created} فترة`) : L('That year already has its periods', 'فترات تلك السنة موجودة بالفعل'), 'success');
    } catch (e) { setActionError(e); }
    finally { setBusy(false); }
  }

  async function confirm() {
    setBusy(true); setDialogError(null);
    try {
      const done = await api('/periods', { method: 'POST', body: { action: dialog.action, id: dialog.period.id, reason: dialog.reason } });
      setData(done);
      toast(dialog.action === 'close' ? L('Period closed', 'تم إقفال الفترة') : L('Period reopened', 'تمت إعادة فتح الفترة'), 'success');
      setDialog(null);
    } catch (e) { setDialogError(e); }
    finally { setBusy(false); }
  }

  const periods = (data && data.periods) || [];
  return (
    <LoadState loading={loading && !data} error={!data ? error : null} lang={lang} onRetry={reload}>
      {data && (
        <div className="space-y-4">
          <GlassCard pad>
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Create a fiscal year', 'إنشاء سنة مالية')}</h2>
            <p className="mt-1 text-xs text-[color:var(--tx-3)]">
              {L(`Twelve monthly periods starting on ${data.fiscal_year_start} (month-day, from Accounting Settings). Periods that already exist are kept.`,
                `اثنتا عشرة فترة شهرية تبدأ في ${data.fiscal_year_start} (شهر-يوم، من إعدادات المحاسبة). الفترات الموجودة تبقى كما هي.`)}
            </p>
            <div className="mt-3 flex flex-wrap items-end gap-3">
              <GlassField label={L('Year', 'السنة')} className="w-32">
                <GlassInput dir="ltr" inputMode="numeric" maxLength={4} value={chosenYear} onChange={e => setYear(e.target.value.replace(/\D/g, ''))} />
              </GlassField>
              <GlassButton onClick={createYear} loading={busy && !dialog} disabled={busy || !/^\d{4}$/.test(chosenYear)}>{L('Create periods', 'إنشاء الفترات')}</GlassButton>
            </div>
            {actionError && <div className="mt-3"><Notice tone="error">{errorText(actionError, lang)}</Notice></div>}
          </GlassCard>

          <GlassCard pad>
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Periods', 'الفترات')}</h2>
            <p className="mt-1 text-xs text-[color:var(--tx-3)]">
              {L('A closed period refuses every posting dated inside it: bills, invoices, payments, credit notes, reversals and the opening balance. Documents already posted are not changed.',
                'الفترة المقفلة ترفض كل ترحيل بتاريخ داخلها: الفواتير والدفعات والإشعارات والعكوس والأرصدة الافتتاحية. المستندات المرحّلة سابقاً لا تتغير.')}
            </p>
            <div className="mt-3">
              {periods.length === 0 ? (
                <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No periods yet, so no date is locked. Create a fiscal year above.', 'لا توجد فترات بعد، فلا يوجد تاريخ مقفل. أنشئ سنة مالية أعلاه.')}</p>
              ) : (
                <TableWrap caption={L('Fiscal periods', 'الفترات المالية')}>
                  <thead><tr>
                    <GlassTh>{L('Period', 'الفترة')}</GlassTh><GlassTh>{L('From', 'من')}</GlassTh><GlassTh>{L('To', 'إلى')}</GlassTh><GlassTh>{L('Status', 'الحالة')}</GlassTh>
                    <GlassTh>{L('Last change', 'آخر تغيير')}</GlassTh><GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                  </tr></thead>
                  <tbody>
                    {periods.map(p => {
                      const current = data.today >= p.start_date && data.today <= p.end_date;
                      const hasCutover = data.cutover_date && data.cutover_date >= p.start_date && data.cutover_date <= p.end_date;
                      return (
                        <tr key={p.id}>
                          <GlassTd><span dir="ltr">{p.name}</span></GlassTd>
                          <GlassTd><span dir="ltr" className="tabular-nums">{day(p.start_date)}</span></GlassTd>
                          <GlassTd><span dir="ltr" className="tabular-nums">{day(p.end_date)}</span></GlassTd>
                          <GlassTd>
                            <span className="flex flex-wrap gap-1">
                              {p.is_closed ? <GlassBadge tone="red">{L('Closed', 'مقفلة')}</GlassBadge> : <GlassBadge tone="emerald">{L('Open', 'مفتوحة')}</GlassBadge>}
                              {current && <GlassBadge tone="cyan">{L('Today', 'اليوم')}</GlassBadge>}
                              {hasCutover && <GlassBadge tone="neutral">{L('Cutover', 'الانتقال')}</GlassBadge>}
                            </span>
                          </GlassTd>
                          <GlassTd className="!whitespace-normal min-w-[180px] text-xs">
                            {p.is_closed && p.closed_at ? <>{L('Closed ', 'أُقفلت ')}<span dir="ltr">{moment(p.closed_at)}</span>: <bdi>{p.close_reason}</bdi></>
                              : p.reopened_at ? <>{L('Reopened ', 'أُعيد فتحها ')}<span dir="ltr">{moment(p.reopened_at)}</span>: <bdi>{p.reopen_reason}</bdi></> : '—'}
                          </GlassTd>
                          <GlassTd>
                            <GlassButton size="sm" variant={p.is_closed ? 'secondary' : 'warning'} disabled={busy}
                              onClick={() => { setDialogError(null); setDialog({ period: p, action: p.is_closed ? 'reopen' : 'close', reason: '' }); }}
                              aria-label={p.is_closed ? L(`Reopen period ${p.name}`, `إعادة فتح الفترة ${p.name}`) : L(`Close period ${p.name}`, `إقفال الفترة ${p.name}`)}>
                              {p.is_closed ? L('Reopen', 'إعادة فتح') : L('Close', 'إقفال')}</GlassButton>
                          </GlassTd>
                        </tr>
                      );
                    })}
                  </tbody>
                </TableWrap>
              )}
            </div>
          </GlassCard>

          {dialog && (
            <GlassModal onClose={() => !busy && setDialog(null)}
              title={<span>{dialog.action === 'close' ? L('Close period', 'إقفال الفترة') : L('Reopen period', 'إعادة فتح الفترة')} <span dir="ltr">{dialog.period.name}</span></span>}
              footer={<>
                <GlassButton variant="secondary" onClick={() => setDialog(null)} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton>
                <GlassButton variant={dialog.action === 'close' ? 'warning' : 'primary'} onClick={confirm} loading={busy} disabled={!dialog.reason.trim()}>
                  {dialog.action === 'close' ? L('Close period', 'إقفال الفترة') : L('Reopen period', 'إعادة فتح الفترة')}</GlassButton>
              </>}>
              <div className="space-y-3">
                {dialogError && <Notice tone="error">{errorText(dialogError, lang)}</Notice>}
                <p className="text-sm text-[color:var(--tx-2)]">
                  {dialog.action === 'close'
                    ? L(`Nothing can be posted with a date from ${day(dialog.period.start_date)} to ${day(dialog.period.end_date)} until the period is reopened.`, `لن يُرحَّل شيء بتاريخ من ${day(dialog.period.start_date)} إلى ${day(dialog.period.end_date)} حتى يُعاد فتح الفترة.`)
                    : L(`Postings dated from ${day(dialog.period.start_date)} to ${day(dialog.period.end_date)} will be accepted again.`, `سيُقبل الترحيل بتاريخ من ${day(dialog.period.start_date)} إلى ${day(dialog.period.end_date)} من جديد.`)}
                </p>
                <GlassField label={L('Reason (kept in the audit trail)', 'السبب (يُحفظ في سجل التدقيق)')} required>
                  <GlassTextarea value={dialog.reason} maxLength={500} onChange={e => setDialog(d => ({ ...d, reason: e.target.value }))} />
                </GlassField>
              </div>
            </GlassModal>
          )}
        </div>
      )}
    </LoadState>
  );
}
