'use client';

/* Native posting switches (supabase/acc-schema-v28-posting-switches.sql). An administrator turns each on or off here,
   with a reason that is kept in the audit trail. Turning one on is possible only when the database confirms its
   prerequisites; the screen shows which are met and links to the tab that fixes each one. */

import { useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassTextarea, GlassField, GlassModal, toast } from '@/components/glass';
import { api, useLoad, Notice, errorText, day, moment, keyLabel } from './shared';

const SWITCH_TEXT = {
  native_invoice_issuing_enabled: ['Sales invoice issuing', 'إصدار فواتير المبيعات', 'Sales invoices, their credit and debit notes and refunds post to the ledger and are reported to ZATCA by our own device.', 'تُرحَّل فواتير المبيعات وإشعاراتها الدائنة والمدينة والمبالغ المستردة إلى الدفاتر وتُبلَّغ إلى هيئة الزكاة عبر جهازنا.'],
  native_bill_posting_enabled: ['Purchase invoice posting', 'ترحيل فواتير المشتريات', 'Purchase invoices and their notes post to the ledger, supplier balances and (to a warehouse) stock.', 'تُرحَّل فواتير المشتريات وإشعاراتها إلى الدفاتر وأرصدة الموردين والمخزون عند اختيار مستودع.'],
  native_voucher_posting_enabled: ['Voucher and journal posting', 'ترحيل السندات والقيود', 'Receipt, payment and expense vouchers, cash and bank transfers and manual journal entries post to the ledger.', 'تُرحَّل سندات القبض والصرف والمصروفات والتحويلات النقدية والبنكية والقيود اليدوية إلى الدفاتر.'],
};
const CHECK_TEXT = {
  posting_accounts: ['Posting accounts mapped (active, postable, fitting type)', 'حسابات الترحيل مربوطة (نشطة، تقبل الترحيل، من نوع مناسب)', 'posting'],
  cutover_date: ['Cutover date set', 'تاريخ الانتقال محدد', 'opening'],
  opening_balance: ['Opening balance posted on the cutover date', 'الأرصدة الافتتاحية مرحّلة بتاريخ الانتقال', 'opening'],
  open_period: ['A fiscal period covers today and is open', 'فترة مالية مفتوحة تغطي تاريخ اليوم', 'periods'],
  zatca_production: ['ZATCA production issuance onboarded', 'الربط الإنتاجي مع هيئة الزكاة مكتمل', null],
};

export default function PostingSwitches({ lang, onOpen, onChanged }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload } = useLoad('/switches');
  const [dialog, setDialog] = useState(null);       // { sw, enabled, reason }
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState(null);

  async function confirm() {
    setBusy(true); setDialogError(null);
    try {
      await api('/switches', { method: 'POST', body: { switch: dialog.sw.switch, enabled: dialog.enabled, reason: dialog.reason } });
      toast(dialog.enabled ? L('Switched on.', 'تم التشغيل.') : L('Switched off.', 'تم الإيقاف.'));
      setDialog(null);
      reload();
      if (onChanged) onChanged();
    } catch (e) { setDialogError(e); if (e.status === 409) reload(); } finally { setBusy(false); }
  }

  const detail = c => {
    if (c.key === 'posting_accounts' && Array.isArray(c.detail) && c.detail.length) return L(`Missing or unfit: ${c.detail.map(k => keyLabel(k, lang)).join(', ')}`, `غير مربوطة أو غير مناسبة: ${c.detail.map(k => keyLabel(k, lang)).join('، ')}`);
    if (c.key === 'cutover_date' && c.detail) return day(c.detail);
    if (c.key === 'open_period' && c.detail) return c.detail.period ? `${c.detail.period}${c.detail.closed ? L(' (closed)', ' (مقفلة)') : ''}` : L(`No period covers ${day(c.detail.today)}`, `لا توجد فترة تغطي ${day(c.detail.today)}`);
    if (c.key === 'zatca_production' && !c.ok) return L('Needs the company\'s official ZATCA onboarding (OTP from FATOORA).', 'يتطلب الربط الرسمي للشركة مع هيئة الزكاة (رمز OTP من بوابة فاتورة).');
    return null;
  };

  if (loading && !data) return <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]">{L('Loading the posting switches…', 'جارٍ تحميل مفاتيح الترحيل…')}</p></GlassCard>;
  if (!data) return <Notice tone="error" action={<GlassButton size="sm" variant="secondary" onClick={reload}>{L('Try again', 'أعد المحاولة')}</GlassButton>}>{errorText(error, lang)}</Notice>;

  return (
    <GlassCard pad>
      <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Native posting switches', 'مفاتيح الترحيل المحلي')}</h2>
      <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('Drafts can always be saved. A switch decides whether documents of its kind can be posted to the ledger here. It turns on only when every prerequisite below is met; every change needs a reason and is kept in the audit trail.',
        'يمكن حفظ المسودات دائماً. يحدد كل مفتاح ما إذا كان يمكن ترحيل مستندات نوعه إلى الدفاتر هنا. لا يعمل إلا عند اكتمال كل المتطلبات أدناه، وكل تغيير يحتاج سبباً ويُحفظ في سجل التدقيق.')}</p>
      {error && <div className="mt-2"><Notice tone="error">{L('Could not refresh. Showing the last loaded state.', 'تعذّر التحديث. يُعرض آخر ما تم تحميله.')}</Notice></div>}
      <div className="mt-3 grid grid-cols-1 gap-3 lg:grid-cols-3">
        {(data.switches || []).map(sw => {
          const t = SWITCH_TEXT[sw.switch] || [sw.switch, sw.switch, '', ''];
          return (
            <div key={sw.switch} className="rounded-xl border border-[color:var(--bd)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[color:var(--tx)]">{L(t[0], t[1])}</h3>
                {sw.enabled && sw.ready ? <GlassBadge tone="emerald">{L('On', 'مفعّل')}</GlassBadge>
                  : sw.enabled ? <GlassBadge tone="amber">{L('On, but a prerequisite is no longer met', 'مفعّل، لكن أحد المتطلبات لم يعد مكتملاً')}</GlassBadge>
                    : <GlassBadge tone="neutral">{L('Off: drafts only', 'متوقف: مسودات فقط')}</GlassBadge>}
              </div>
              <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L(t[2], t[3])}</p>
              <ul className="mt-2 space-y-1 text-xs">
                {sw.checks.map(c => {
                  const ct = CHECK_TEXT[c.key] || [c.key, c.key, null];
                  const extra = detail(c);
                  return (
                    <li key={c.key} className="flex items-start gap-2">
                      <span aria-hidden="true" className={c.ok ? 'text-emerald-600' : 'text-amber-600'}>{c.ok ? '✓' : '•'}</span>
                      <span className="text-[color:var(--tx-2)]">
                        <span className="sr-only">{c.ok ? L('Met: ', 'مكتمل: ') : L('Not met: ', 'غير مكتمل: ')}</span>
                        {L(ct[0], ct[1])}{extra ? <span className="text-[color:var(--tx-3)]"> — {extra}</span> : null}
                        {!c.ok && ct[2] && <button type="button" className="ms-2 underline text-[color:var(--pr)]" onClick={() => onOpen(ct[2])} aria-label={L(`Open: ${ct[0]}`, `فتح: ${ct[1]}`)}>{L('Open', 'فتح')}</button>}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {sw.last_change && <p className="mt-2 text-[11px] text-[color:var(--tx-4)]">{L(`Last change ${moment(sw.last_change.at)}: ${sw.last_change.enabled ? 'on' : 'off'} — ${sw.last_change.reason}`, `آخر تغيير ${moment(sw.last_change.at)}: ${sw.last_change.enabled ? 'تشغيل' : 'إيقاف'} — ${sw.last_change.reason}`)}</p>}
              <div className="mt-3">
                {sw.enabled
                  ? <GlassButton size="sm" variant="warning" aria-label={L(`Switch off: ${t[0]}`, `إيقاف: ${t[1]}`)} onClick={() => { setDialogError(null); setDialog({ sw, enabled: false, reason: '' }); }}>{L('Switch off', 'إيقاف')}</GlassButton>
                  : <GlassButton size="sm" variant="primary" disabled={!sw.ready} onClick={() => { setDialogError(null); setDialog({ sw, enabled: true, reason: '' }); }}
                      aria-label={L(`Switch on: ${t[0]}`, `تشغيل: ${t[1]}`)} aria-describedby={!sw.ready ? `${sw.switch}-why` : undefined}>{L('Switch on', 'تشغيل')}</GlassButton>}
                {!sw.enabled && !sw.ready && <p id={`${sw.switch}-why`} className="mt-1 text-[11px] text-[color:var(--tx-3)]">{L('Available when every item above is met.', 'يتاح عند اكتمال كل البنود أعلاه.')}</p>}
              </div>
            </div>
          );
        })}
      </div>

      {dialog && (
        <GlassModal onClose={() => !busy && setDialog(null)}
          title={(dialog.enabled ? L('Switch on: ', 'تشغيل: ') : L('Switch off: ', 'إيقاف: ')) + L(SWITCH_TEXT[dialog.sw.switch][0], SWITCH_TEXT[dialog.sw.switch][1])}
          footer={<>
            <GlassButton variant="secondary" onClick={() => setDialog(null)} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton>
            <GlassButton variant={dialog.enabled ? 'primary' : 'warning'} onClick={confirm} loading={busy} disabled={dialog.reason.trim().length < 5}>
              {dialog.enabled ? L('Switch on', 'تشغيل') : L('Switch off', 'إيقاف')}</GlassButton>
          </>}>
          <div className="space-y-3">
            {dialogError && <Notice tone="error">{errorText(dialogError, lang)}</Notice>}
            <p className="text-sm text-[color:var(--tx-2)]">{dialog.enabled
              ? L('From now on, documents of this kind can be posted here and change the ledger. Posted documents are corrected by reversal or notes, never edited.', 'من الآن يمكن ترحيل مستندات هذا النوع هنا فتؤثر في الدفاتر. تُصحَّح المستندات المرحّلة بالعكس أو بالإشعارات ولا تُعدَّل.')
              : L('Documents of this kind can again only be saved as drafts. Documents already posted stay posted.', 'ستُحفظ مستندات هذا النوع كمسودات فقط. ما رُحِّل منها يبقى مرحّلاً.')}</p>
            <GlassField label={L('Reason (kept in the audit trail, at least 5 characters)', 'السبب (يُحفظ في سجل التدقيق، 5 أحرف على الأقل)')} required>
              <GlassTextarea value={dialog.reason} maxLength={500} onChange={e => setDialog(d => ({ ...d, reason: e.target.value }))} />
            </GlassField>
          </div>
        </GlassModal>
      )}
    </GlassCard>
  );
}
