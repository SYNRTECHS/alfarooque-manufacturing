'use client';

/* Settings → Integrations. One card per integration with three separate facts: configured, connection verified,
   delivery verified. WhatsApp has its own admin form; secrets are typed in and never shown again. */

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassField, GlassBadge, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';

const fmt = ts => (ts ? String(ts).slice(0, 16).replace('T', ' ') : null);
const STATUS_AR = { sending: 'قيد الإرسال', accepted: 'قبلته ميتا', sent: 'أُرسلت', delivered: 'سُلّمت', read: 'قُرئت', failed: 'فشلت' };

function Fact({ label, value, tone, L }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-[color:var(--bd)] px-3 py-2 text-sm">
      <span className="text-[color:var(--tx-2)]">{label}</span>
      <GlassBadge tone={tone}>{value}</GlassBadge>
    </div>
  );
}

export default function IntegrationsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [list, setList] = useState(null);
  const [wa, setWa] = useState(null);
  const [log, setLog] = useState([]);
  const [form, setForm] = useState({});
  const [fieldErrors, setFieldErrors] = useState({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');

  async function load() {
    setError('');
    try {
      const [a, b] = await Promise.all([fetch('/api/settings/integrations', { credentials: 'same-origin' }), fetch('/api/settings/integrations/whatsapp', { credentials: 'same-origin' })]);
      const ja = await a.json().catch(() => ({})); const jb = await b.json().catch(() => ({}));
      if (!a.ok) throw new Error(ja.error || 'Could not load integrations.');
      setList(ja.integrations);
      if (b.ok) {
        setWa(jb.whatsapp); setLog(jb.log || []);
        setForm({ phone_number_id: jb.whatsapp.phone_number_id || '', waba_id: jb.whatsapp.waba_id || '', app_id: jb.whatsapp.app_id || '',
          graph_version: jb.whatsapp.graph_version, template_name: jb.whatsapp.template_name, template_language: jb.whatsapp.template_language,
          mode: jb.whatsapp.mode, test_recipients: (jb.whatsapp.test_recipients || []).join(', '), access_token: '', app_secret: '', webhook_verify_token: '' });
      } else setWa({ unavailable: jb.error || 'WhatsApp settings are not available.' });
    } catch (e) { setError(e.message); }
  }
  useEffect(() => { load(); }, []);

  const set = k => e => { const v = e.target.value; setForm(f => ({ ...f, [k]: v })); setFieldErrors(fe => ({ ...fe, [k]: undefined })); };

  async function call(method, body, okText) {
    setBusy(method);
    try {
      const r = await fetch('/api/settings/integrations/whatsapp', { method, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setFieldErrors(j.fields || {}); throw new Error(j.error || 'Request failed.'); }
      toast(okText, 'success'); await load();
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(''); }
  }

  if (error) return <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-[color:var(--tx)]">{L('Could not load integrations. ', 'تعذر تحميل التكاملات. ')}<button type="button" className="underline" onClick={load}>{L('Retry', 'إعادة المحاولة')}</button></div>;
  if (!list) return <div className="py-12 text-center text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</div>;

  const yes = (v, en, ar) => (v ? { value: en || L('Yes', 'نعم'), tone: 'success' } : { value: ar || L('No', 'لا'), tone: 'neutral' });
  const webhookUrl = typeof window !== 'undefined' ? `${window.location.origin}/api/webhooks/whatsapp` : '/api/webhooks/whatsapp';

  return (
    <div className="max-w-4xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Integrations', 'التكاملات')}</h1>
        <Link href="/settings"><GlassButton variant="secondary">{L('← Settings', '→ الإعدادات')}</GlassButton></Link>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {list.map(i => (
          <GlassCard key={i.key}>
            <div className="mb-2 flex items-start justify-between gap-2">
              <h2 className="font-semibold text-[color:var(--tx)]">{i.name}</h2>
              {i.not_applicable && <GlassBadge tone="neutral">{L('Not used', 'غير مستخدم')}</GlassBadge>}
            </div>
            <p className="mb-3 text-xs text-[color:var(--tx-3)]">{i.purpose}</p>
            {!i.not_applicable && (
              <div className="space-y-2">
                <Fact L={L} label={L('Configured', 'مُعَدّ')} {...yes(i.configured)} />
                <Fact L={L} label={L('Connection verified', 'تم التحقق من الاتصال')}
                  {...(i.not_tracked?.includes('connection') ? { value: L('Not tracked', 'غير متتبَّع'), tone: 'neutral' } : yes(i.connection_verified_at, fmt(i.connection_verified_at)))} />
                <Fact L={L} label={L('Delivery verified', 'تم التحقق من التسليم')}
                  {...(i.not_tracked?.includes('delivery') ? { value: L('Not tracked', 'غير متتبَّع'), tone: 'neutral' } : yes(i.delivery_verified_at, fmt(i.delivery_verified_at)))} />
                {i.key === 'smartlife' && <Fact L={L} label={L('Last complete sync', 'آخر مزامنة كاملة')} value={fmt(i.last_sync_at) || L('Never', 'أبداً')} tone="info" />}
                {i.key === 'zatca' && <Fact L={L} label={L('Production issuance', 'الإصدار في بيئة الإنتاج')} value={L('Off', 'متوقف')} tone="neutral" />}
                {i.mode && <Fact L={L} label={L('Mode', 'الوضع')} value={i.mode === 'live' ? L('Live', 'مباشر') : L('Test recipients only', 'مستلمو الاختبار فقط')} tone={i.mode === 'live' ? 'info' : 'neutral'} />}
              </div>
            )}
            {i.error && <p role="alert" className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-[color:var(--tx)]">{i.error}</p>}
            {i.key === 'zatca' && <Link href="/settings/integrations/zatca" className="mt-3 inline-block text-sm font-medium text-[color:var(--tx)] underline">{L('Device onboarding and submissions →', 'تسجيل الجهاز والإرسال ←')}</Link>}
          </GlassCard>
        ))}
      </div>

      <GlassCard>
        <h2 id="whatsapp" className="mb-1 text-lg font-semibold text-[color:var(--tx)]">{L('WhatsApp settings', 'إعدادات واتساب')}</h2>
        {wa?.unavailable ? <p role="alert" className="text-sm text-amber-300">{wa.unavailable}</p> : wa && (
          <>
            <p className="mb-4 text-xs text-[color:var(--tx-3)]">
              {L('Use Alfarooque’s own WhatsApp Business account in Meta Business Manager. The message template must be approved in Meta and have three body variables: customer name, invoice number, amount. In test mode only the test recipients below can receive messages.',
                 'استخدم حساب واتساب للأعمال الخاص بالفاروق في مدير أعمال ميتا. يجب أن يكون قالب الرسالة معتمداً في ميتا وأن يحتوي على ثلاثة متغيرات: اسم العميل، رقم الفاتورة، المبلغ. في وضع الاختبار يستقبل الرسائل مستلمو الاختبار أدناه فقط.')}
            </p>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {[['phone_number_id', 'Phone number ID', 'معرّف رقم الهاتف'], ['waba_id', 'WhatsApp Business account ID', 'معرّف حساب واتساب للأعمال'], ['app_id', 'Meta app ID', 'معرّف تطبيق ميتا'],
                ['graph_version', 'Graph API version', 'إصدار Graph API'], ['template_name', 'Approved template name', 'اسم القالب المعتمد'], ['template_language', 'Template language code', 'رمز لغة القالب']].map(([k, en, ar]) => (
                <GlassField key={k} label={L(en, ar)}>
                  <GlassInput value={form[k] || ''} onChange={set(k)} dir="ltr" aria-invalid={!!fieldErrors[k]} />
                  {fieldErrors[k] && <p role="alert" className="mt-1 text-xs text-red-300">{fieldErrors[k]}</p>}
                </GlassField>
              ))}
              {[['access_token', 'Access token', 'رمز الوصول'], ['app_secret', 'App secret (webhook signature)', 'سر التطبيق (توقيع الويب هوك)'], ['webhook_verify_token', 'Webhook verify token', 'رمز التحقق من الويب هوك']].map(([k, en, ar]) => (
                <GlassField key={k} label={`${L(en, ar)} — ${wa.secrets[k] ? L('saved', 'محفوظ') : L('not saved', 'غير محفوظ')}`}>
                  <GlassInput type="password" autoComplete="off" value={form[k] || ''} onChange={set(k)} dir="ltr" placeholder={wa.secrets[k] ? L('Leave empty to keep the saved value', 'اتركه فارغاً للإبقاء على القيمة المحفوظة') : ''} />
                </GlassField>
              ))}
              <GlassField label={L('Mode', 'الوضع')}>
                <GlassSelect value={form.mode} onChange={set('mode')}>
                  <option value="test">{L('Test — designated recipients only', 'اختبار — المستلمون المحددون فقط')}</option>
                  <option value="live">{L('Live — customers', 'مباشر — العملاء')}</option>
                </GlassSelect>
              </GlassField>
              <GlassField label={L('Test recipients (comma separated, with country code)', 'مستلمو الاختبار (مفصولون بفاصلة، مع رمز الدولة)')}>
                <GlassInput value={form.test_recipients || ''} onChange={set('test_recipients')} dir="ltr" aria-invalid={!!fieldErrors.test_recipients} />
                {fieldErrors.test_recipients && <p role="alert" className="mt-1 text-xs text-red-300">{fieldErrors.test_recipients}</p>}
              </GlassField>
            </div>
            <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('Webhook callback URL for Meta:', 'رابط الويب هوك في ميتا:')} <code dir="ltr" className="break-all">{webhookUrl}</code> · {L('Subscribe to the "messages" field.', 'اشترك في الحقل "messages".')}</p>
            <div className="mt-4 flex flex-wrap gap-2">
              <GlassButton onClick={() => call('PUT', form, L('WhatsApp settings saved', 'تم حفظ إعدادات واتساب'))} disabled={!!busy}>{busy === 'PUT' ? L('Saving…', 'جارٍ الحفظ…') : L('Save', 'حفظ')}</GlassButton>
              <GlassButton variant="secondary" onClick={() => call('POST', { action: 'test' }, L('Test finished — see status', 'انتهى الاختبار — راجع الحالة'))} disabled={!!busy || !wa.status.configured}>
                {busy === 'POST' ? L('Testing…', 'جارٍ الاختبار…') : L('Test connection', 'اختبار الاتصال')}
              </GlassButton>
            </div>
            {wa.status.business_phone && <p className="mt-3 text-sm text-[color:var(--tx-2)]">{L('Meta confirmed number', 'الرقم المؤكد من ميتا')}: <span dir="ltr">{wa.status.business_phone}</span>{wa.status.verified_name ? ` · ${wa.status.verified_name}` : ''}</p>}
            {wa.status.last_error && <p role="alert" className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 p-2 text-xs text-[color:var(--tx)]">{wa.status.last_error}</p>}

            <h3 className="mb-2 mt-6 text-sm font-semibold text-[color:var(--tx-2)]">{L('Send log (latest 20)', 'سجل الإرسال (آخر 20)')}</h3>
            {log.length === 0 ? <p className="text-sm text-[color:var(--tx-3)]">{L('Nothing sent yet.', 'لم يُرسل شيء بعد.')}</p> : (
              <div className="overflow-x-auto"><table className="w-full min-w-[36rem] text-sm">
                <thead><tr className="text-start text-xs text-[color:var(--tx-3)]"><th className="p-2 text-start">{L('When', 'الوقت')}</th><th className="p-2 text-start">{L('Recipient', 'المستلم')}</th><th className="p-2 text-start">{L('Status', 'الحالة')}</th><th className="p-2 text-start">{L('Detail', 'التفاصيل')}</th></tr></thead>
                <tbody>{log.map(m => (
                  <tr key={m.id} className="border-t border-[color:var(--bd)]">
                    <td className="p-2">{fmt(m.created_at)}</td><td className="p-2" dir="ltr">{m.recipient}</td>
                    <td className="p-2"><GlassBadge tone={m.status === 'failed' ? 'error' : m.status === 'delivered' || m.status === 'read' ? 'success' : 'info'}>{L(m.status, STATUS_AR[m.status] || m.status)}</GlassBadge></td>
                    <td className="p-2 text-xs">{m.error_message || ''}</td>
                  </tr>))}</tbody>
              </table></div>
            )}
          </>
        )}
      </GlassCard>
    </div>
  );
}
