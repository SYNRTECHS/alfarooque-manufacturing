'use client';

/* Settings → Integrations → ZATCA (Fatoora, Phase 2). Administrators only (middleware + API).
   Shows real state only: the active environment, how far each device has got with onboarding, its certificates,
   why production issuing is off, and the prepared documents with their sending state. Where something is not
   configured the page says so. Keys, secrets and the one-time password are never shown or kept in the page. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassField, GlassBadge, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';

const API = '/api/settings/integrations/zatca';
const ENVIRONMENTS = ['sandbox', 'simulation', 'production'];
const ENV_LABEL = { sandbox: ['Sandbox (developer portal)', 'بيئة التجربة (بوابة المطورين)'], simulation: ['Simulation', 'بيئة المحاكاة'], production: ['Production', 'بيئة الإنتاج'] };
const STEPS = [
  ['Device fields saved', 'حفظ بيانات الجهاز'], ['CSR generated', 'إنشاء طلب الشهادة (CSR)'], ['Compliance CSID received', 'استلام شهادة الامتثال (CSID)'],
  ['Compliance check passed', 'اجتياز فحص الامتثال'], ['Production CSID received', 'استلام شهادة الإنتاج (CSID)'],
];
const FIELDS = [
  ['common_name', 'Device name', 'اسم الجهاز', 'e.g. AF-ACC-HQ-01'], ['organization_unit_name', 'Branch name', 'اسم الفرع', ''],
  ['egs_solution_name', 'Solution name', 'اسم الحل', ''], ['egs_model', 'Model or version', 'الطراز أو الإصدار', ''],
  ['egs_serial', 'Device serial number', 'الرقم التسلسلي للجهاز', ''], ['industry_business_category', 'Business category', 'نشاط المنشأة', ''],
];
const STATUS = {
  queued: ['Queued', 'في الانتظار', 'neutral'], submitted: ['Sending', 'قيد الإرسال', 'cyan'], accepted: ['Accepted', 'مقبول', 'emerald'],
  accepted_with_warnings: ['Accepted with warnings', 'مقبول مع تحذيرات', 'amber'], rejected: ['Rejected', 'مرفوض', 'red'], failed: ['Failed — will retry', 'فشل — ستُعاد المحاولة', 'amber'],
};
const MODE = { reporting: ['Reporting', 'إشعار'], clearance: ['Clearance', 'اعتماد'], compliance: ['Compliance sample', 'عينة امتثال'] };
const DOC = { invoice: ['Invoice', 'فاتورة'], credit_note: ['Credit note', 'إشعار دائن'], debit_note: ['Debit note', 'إشعار مدين'] };
const PAGE = 20;

const fmt = ts => (ts ? String(ts).slice(0, 16).replace('T', ' ') : null);

/* "5h 12m" from milliseconds (absolute value). */
function span(ms) {
  const minutes = Math.floor(Math.abs(ms) / 60000);
  const h = Math.floor(minutes / 60); const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function Row({ label, children }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-[color:var(--bd)] px-3 py-2 text-sm">
      <span className="text-[color:var(--tx-2)]">{label}</span>
      <span className="min-w-0 break-words text-end text-[color:var(--tx)]">{children}</span>
    </div>
  );
}

function Certificate({ facts, L }) {
  if (!facts) return <GlassBadge tone="neutral">{L('No certificate', 'لا توجد شهادة')}</GlassBadge>;
  if (facts.unreadable) return <GlassBadge tone="red">{L('Stored certificate cannot be read', 'تعذرت قراءة الشهادة المحفوظة')}</GlassBadge>;
  return (
    <dl className="grid grid-cols-1 gap-1 text-xs text-[color:var(--tx-2)] sm:grid-cols-[auto,1fr] sm:gap-x-3">
      <dt className="font-medium">{L('Subject', 'صاحب الشهادة')}</dt><dd dir="ltr" className="break-all text-start">{facts.subject}</dd>
      <dt className="font-medium">{L('Serial number', 'الرقم التسلسلي')}</dt><dd dir="ltr" className="break-all text-start">{facts.serial_number}</dd>
      <dt className="font-medium">{L('Valid until', 'صالحة حتى')}</dt>
      <dd dir="ltr" className="text-start">{fmt(facts.valid_to)} UTC {facts.expired && <GlassBadge tone="red" className="ms-1">{L('Expired', 'منتهية')}</GlassBadge>}</dd>
    </dl>
  );
}

export default function ZatcaSettingsPage() {
  const { lang } = useLanguage();
  const L = useCallback((en, ar) => (lang === 'ar' ? ar : en), [lang]);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [env, setEnv] = useState(null);
  const [form, setForm] = useState({});
  const [fieldErrors, setFieldErrors] = useState({});
  const [otp, setOtp] = useState('');
  const [busy, setBusy] = useState('');
  const [list, setList] = useState(null);
  const [listError, setListError] = useState('');
  const [filters, setFilters] = useState({ status: '', mode: '', q: '' });
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [tick, setTick] = useState(() => Date.now());

  const read = useCallback(async (url, init) => {
    const r = await fetch(url, { credentials: 'same-origin', ...init });
    const isJson = (r.headers.get('content-type') || '').includes('application/json');
    const j = isJson ? await r.json().catch(() => ({})) : {};
    if (!r.ok) { const e = new Error(j.error || L('The request failed.', 'تعذر تنفيذ الطلب.')); e.body = j; throw e; }
    return j;
  }, [L]);

  const load = useCallback(async () => {
    setError('');
    try {
      const j = await read(API);
      setData(j.zatca);
      setEnv(current => current || j.zatca.active_environment);
    } catch (e) { setError(e.message); }
  }, [read]);

  const loadList = useCallback(async () => {
    setListError('');
    try {
      const p = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
      for (const [k, v] of Object.entries(filters)) if (v) p.set(k, v);
      setList(await read(`${API}/submissions?${p}`));
      setTick(Date.now());
    } catch (e) { setListError(e.message); }
  }, [read, filters, offset]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { loadList(); }, [loadList]);
  useEffect(() => { const t = setInterval(() => setTick(Date.now()), 30000); return () => clearInterval(t); }, []);
  // The number box filters after a short pause instead of on every key.
  useEffect(() => {
    const q = search.trim();
    const t = setTimeout(() => { setFilters(f => (f.q === q ? f : { ...f, q })); setOffset(o => (q ? 0 : o)); }, 350);
    return () => clearTimeout(t);
  }, [search]);

  const device = data && env ? data.devices[env] : null;
  useEffect(() => { if (device) { setForm({ ...device.device_fields }); setFieldErrors({}); setOtp(''); } }, [device && device.environment, device && device.updated_at]); // eslint-disable-line react-hooks/exhaustive-deps

  async function act(key, body, okText, method = 'POST') {
    setBusy(key);
    try {
      const j = await read(API, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      toast(okText, 'success');
      await Promise.all([load(), loadList()]);
      return j;
    } catch (e) {
      if (e.body?.fields) setFieldErrors(e.body.fields);
      toast(e.message, 'error');
      await load();
      return null;
    } finally { setBusy(''); }
  }

  async function send(id) {
    setBusy(`send:${id}`);
    try {
      const j = await read(`${API}/submissions/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'retry' }) });
      if (j.sent) toast(L('Sent. See the status column.', 'تم الإرسال. راجع عمود الحالة.'), 'success');
      else toast(j.reason === 'not onboarded' ? L('Not sent: the device is not onboarded.', 'لم يُرسل: الجهاز غير مسجَّل.') : `${L('Not sent', 'لم يُرسل')}: ${j.reason}`, 'neutral');
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(''); await Promise.all([load(), loadList()]); }
  }

  async function sendDue() {
    setBusy('due');
    try {
      const j = await read(`${API}/submissions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'process_due' }) });
      const sent = (j.results || []).filter(r => r.sent).length;
      toast(L(`${sent} of ${j.considered} due document(s) sent.`, `أُرسل ${sent} من ${j.considered} مستند مستحق.`), sent ? 'success' : 'neutral');
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(''); await Promise.all([load(), loadList()]); }
  }

  const stepsDone = useMemo(() => {
    if (!device) return [];
    const fieldsSaved = FIELDS.every(([k]) => device.device_fields[k]) && !!device.device_fields.invoice_type;
    return [fieldsSaved, device.step >= 1, device.step >= 2, device.step >= 3, device.step >= 4];
  }, [device]);

  if (error && !data) {
    return (
      <div role="alert" className="max-w-3xl rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-[color:var(--tx)]">
        {L('Could not load the ZATCA settings. ', 'تعذر تحميل إعدادات هيئة الزكاة. ')}{error}{' '}
        <button type="button" className="underline" onClick={load}>{L('Retry', 'إعادة المحاولة')}</button>
      </div>
    );
  }
  if (!data || !device) return <div role="status" className="py-12 text-center text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</div>;

  const active = data.active_environment;
  const envName = e => L(...ENV_LABEL[e]);
  const hasCsid = device.step >= 2;
  const results = device.compliance_results;

  return (
    <div className="max-w-5xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('ZATCA e-invoicing (Fatoora)', 'الفوترة الإلكترونية (فاتورة)')}</h1>
        <Link href="/settings/integrations"><GlassButton variant="secondary">{L('← Integrations', '→ التكاملات')}</GlassButton></Link>
      </div>

      {/* ---- overall status ---- */}
      <GlassCard pad>
        <h2 className="mb-3 text-lg font-semibold text-[color:var(--tx)]">{L('Status', 'الحالة')}</h2>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          <Row label={L('Active environment', 'البيئة النشطة')}><GlassBadge tone="cyan">{envName(active)}</GlassBadge></Row>
          <Row label={L('Onboarding of the active device', 'تسجيل الجهاز النشط')}>
            {data.devices[active].step >= 4 ? <GlassBadge tone="emerald">{L('Onboarded', 'مسجَّل')}</GlassBadge>
              : <GlassBadge tone="neutral">{data.devices[active].step === 0 ? L('Not started', 'لم يبدأ') : `${L('Step', 'الخطوة')} ${data.devices[active].step + 1} / 5`}</GlassBadge>}
          </Row>
          <Row label={L('Production issuing', 'الإصدار في بيئة الإنتاج')}>
            <GlassBadge tone={data.production.issuing ? 'emerald' : 'neutral'}>{data.production.issuing ? L('On', 'يعمل') : L('Off', 'متوقف')}</GlassBadge>
          </Row>
          <Row label={L('Seller on documents', 'البائع في المستندات')}>
            {data.seller.name || <GlassBadge tone="amber">{L('Company name not set', 'اسم الشركة غير محدد')}</GlassBadge>}
          </Row>
          <Row label={L('VAT number', 'الرقم الضريبي')}>
            {data.seller.vat_number ? <span dir="ltr">{data.seller.vat_number}</span> : <GlassBadge tone="amber">{L('Not set', 'غير محدد')}</GlassBadge>}
          </Row>
          <Row label={L('National address', 'العنوان الوطني')}>
            <GlassBadge tone={data.seller.address_complete ? 'emerald' : 'amber'}>{data.seller.address_complete ? L('Complete', 'مكتمل') : L('Incomplete', 'غير مكتمل')}</GlassBadge>
          </Row>
        </div>
        {!data.production.issuing && (
          <div className="mt-3 rounded-lg border border-[color:var(--bd)] p-3 text-sm text-[color:var(--tx-2)]">
            <p className="mb-1 font-medium text-[color:var(--tx)]">{L('Why production issuing is off', 'سبب توقف الإصدار في بيئة الإنتاج')}</p>
            <ul className="list-disc space-y-0.5 ps-5">{data.production.reasons.map(r => <li key={r.code}>{L(r.en, r.ar)}</li>)}</ul>
          </div>
        )}
        {(data.test.database_is_test || data.test.labelled_copy) && (
          <p role="status" className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-[color:var(--tx)]">
            {L('Test database: nothing is ever sent to ZATCA from here.', 'قاعدة بيانات اختبار: لا يُرسل أي شيء إلى هيئة الزكاة من هنا.')}{' '}
            {data.test.uses_local_stand_in ? L('Requests go to a local stand-in on this machine.', 'تذهب الطلبات إلى بديل محلي على هذا الجهاز.') : L('No local stand-in is configured, so requests are refused.', 'لا يوجد بديل محلي مُعَدّ، لذلك تُرفض الطلبات.')}
          </p>
        )}
        {!data.seller.address_complete || !data.seller.name || !data.seller.vat_number ? (
          <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('Company name, VAT number and the national address are set in ', 'يُحدَّد اسم الشركة والرقم الضريبي والعنوان الوطني في ')}<Link className="underline" href="/settings">{L('Settings', 'الإعدادات')}</Link>.</p>
        ) : null}
      </GlassCard>

      {/* ---- device / onboarding ---- */}
      <GlassCard pad>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-[color:var(--tx)]">{L('Device onboarding', 'تسجيل الجهاز')}</h2>
          <div className="flex flex-wrap items-center gap-2">
            <label className="text-xs text-[color:var(--tx-3)]" htmlFor="zatca-env">{L('Environment', 'البيئة')}</label>
            <GlassSelect id="zatca-env" className="!w-auto" value={env} onChange={e => setEnv(e.target.value)}>
              {ENVIRONMENTS.map(e => <option key={e} value={e}>{envName(e)}{e === active ? ` — ${L('active', 'نشطة')}` : ''}</option>)}
            </GlassSelect>
            {env !== active && (
              <GlassButton variant="secondary" size="sm" disabled={!!busy} loading={busy === 'switch'}
                onClick={() => act('switch', { action: 'switch_environment', environment: env }, L('Active environment changed', 'تم تغيير البيئة النشطة'))}>
                {L('Make active', 'اجعلها نشطة')}
              </GlassButton>
            )}
          </div>
        </div>

        <ol className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5" aria-label={L('Onboarding steps', 'خطوات التسجيل')}>
          {STEPS.map(([en, ar], i) => (
            <li key={en} className="flex items-center justify-between gap-2 rounded-lg border border-[color:var(--bd)] px-3 py-2 text-xs text-[color:var(--tx-2)]">
              <span>{i + 1}. {L(en, ar)}</span>
              <GlassBadge tone={stepsDone[i] ? 'emerald' : 'neutral'}>{stepsDone[i] ? L('Done', 'تم') : L('Pending', 'لم يتم')}</GlassBadge>
            </li>
          ))}
        </ol>

        {/* 1. fields */}
        <h3 className="mb-2 text-sm font-semibold text-[color:var(--tx-2)]">{L('1. Device fields', '1. بيانات الجهاز')}</h3>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {FIELDS.map(([k, en, ar, hint]) => (
            <GlassField key={k} label={L(en, ar)} required>
              <GlassInput value={form[k] || ''} placeholder={hint} dir="auto" aria-invalid={!!fieldErrors[k]}
                onChange={e => { const v = e.target.value; setForm(f => ({ ...f, [k]: v })); setFieldErrors(fe => ({ ...fe, [k]: undefined })); }} />
              {fieldErrors[k] && <span role="alert" className="mt-1 block text-xs text-red-400">{fieldErrors[k]}</span>}
            </GlassField>
          ))}
          <GlassField label={L('Document types this device issues', 'أنواع المستندات التي يصدرها الجهاز')} required>
            <GlassSelect value={form.invoice_type || ''} onChange={e => setForm(f => ({ ...f, invoice_type: e.target.value }))} aria-invalid={!!fieldErrors.invoice_type}>
              <option value="">{L('Choose…', 'اختر…')}</option>
              <option value="1100">{L('Standard (B2B) and simplified (B2C)', 'ضريبية (للمنشآت) ومبسطة (للأفراد)')}</option>
              <option value="1000">{L('Standard (B2B) only', 'ضريبية (للمنشآت) فقط')}</option>
              <option value="0100">{L('Simplified (B2C) only', 'مبسطة (للأفراد) فقط')}</option>
            </GlassSelect>
            {fieldErrors.invoice_type && <span role="alert" className="mt-1 block text-xs text-red-400">{fieldErrors.invoice_type}</span>}
          </GlassField>
        </div>
        <p className="mt-2 text-xs text-[color:var(--tx-3)]">
          {L('For a VAT-group member, enter its 10-digit TIN as the branch name. Letters, digits, spaces and hyphens only.', 'لعضو المجموعة الضريبية أدخل الرقم المميز (10 أرقام) في اسم الفرع. أحرف وأرقام ومسافات وشرطات فقط.')}
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <GlassButton disabled={!!busy} loading={busy === 'save'} onClick={() => act('save', { environment: env, ...form }, L('Device fields saved', 'تم حفظ بيانات الجهاز'), 'PUT')}>{L('Save fields', 'حفظ البيانات')}</GlassButton>
        </div>

        {/* 2. CSR */}
        <h3 className="mb-2 mt-6 text-sm font-semibold text-[color:var(--tx-2)]">{L('2. Certificate signing request (CSR)', '2. طلب توقيع الشهادة (CSR)')}</h3>
        {device.missing_for_csr.length > 0 && (
          <div role="status" className="mb-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-[color:var(--tx)]">
            <p className="mb-1 font-medium">{L('Still needed before a CSR can be generated:', 'مطلوب قبل إنشاء طلب الشهادة:')}</p>
            <ul className="list-disc ps-5 text-xs">
              {device.missing_for_csr.map(m => <li key={m.field}>{L(m.en, m.ar)} <span className="text-[color:var(--tx-3)]">({m.where === 'settings' ? L('Settings', 'الإعدادات') : L('device fields above — save them', 'بيانات الجهاز أعلاه — احفظها')})</span></li>)}
            </ul>
          </div>
        )}
        {device.csr ? (
          <div className="space-y-2">
            <Row label={L('CSR', 'طلب الشهادة')}><GlassBadge tone="emerald">{L('Generated', 'تم الإنشاء')}</GlassBadge></Row>
            <Row label={L('Built for', 'أُنشئ لـ')}><span dir="ltr">{device.csr.subject?.organizationName} · {device.csr.subject?.organizationIdentifier} · {device.csr.subject?.commonName}</span></Row>
            {!device.csr.matches_current_fields && <p role="status" className="text-xs text-amber-400">{L('Settings or device fields changed after this CSR was generated. The CSR still carries the old values.', 'تغيّرت الإعدادات أو بيانات الجهاز بعد إنشاء هذا الطلب، وما زال يحمل القيم القديمة.')}</p>}
          </div>
        ) : <Row label={L('CSR', 'طلب الشهادة')}><GlassBadge tone="neutral">{L('Not generated', 'لم يُنشأ')}</GlassBadge></Row>}
        <div className="mt-3 flex flex-wrap gap-2">
          <GlassButton variant="secondary" disabled={!!busy || device.missing_for_csr.length > 0} loading={busy === 'csr'}
            onClick={() => {
              if (hasCsid && !window.confirm(L('This device already has a CSID. A new CSR discards its key and certificates, and onboarding starts again. Continue?', 'لهذا الجهاز شهادة بالفعل. إنشاء طلب جديد يحذف مفتاحه وشهاداته ويبدأ التسجيل من جديد. هل تريد المتابعة؟'))) return;
              act('csr', { action: 'generate_csr', environment: env, confirm_reset: hasCsid }, L('CSR generated', 'تم إنشاء طلب الشهادة'));
            }}>
            {device.csr ? L('Generate a new CSR', 'إنشاء طلب جديد') : L('Generate CSR', 'إنشاء طلب الشهادة')}
          </GlassButton>
        </div>

        {/* 3. compliance CSID */}
        <h3 className="mb-2 mt-6 text-sm font-semibold text-[color:var(--tx-2)]">{L('3. Compliance CSID', '3. شهادة الامتثال (CSID)')}</h3>
        <div className="mb-3"><Certificate facts={device.compliance_certificate} L={L} /></div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,16rem),auto] sm:items-end">
          <GlassField label={L('One-time password (OTP) from the Fatoora portal', 'رمز التحقق (OTP) من بوابة فاتورة')}>
            <GlassInput value={otp} onChange={e => setOtp(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={6} dir="ltr" placeholder="000000" disabled={!device.csr} />
          </GlassField>
          <GlassButton variant="secondary" disabled={!!busy || !device.csr || otp.trim().length !== 6} loading={busy === 'otp'}
            onClick={async () => { const code = otp; setOtp(''); await act('otp', { action: 'compliance_csid', environment: env, otp: code }, L('Compliance CSID received', 'تم استلام شهادة الامتثال')); }}>
            {L('Request compliance CSID', 'طلب شهادة الامتثال')}
          </GlassButton>
        </div>
        <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('The OTP is valid for about one hour and for one device. It is sent to ZATCA once and is not stored.', 'الرمز صالح لنحو ساعة ولجهاز واحد. يُرسل إلى الهيئة مرة واحدة ولا يُحفظ.')}</p>

        {/* 4. compliance check */}
        <h3 className="mb-2 mt-6 text-sm font-semibold text-[color:var(--tx-2)]">{L('4. Compliance check', '4. فحص الامتثال')}</h3>
        <p className="mb-2 text-xs text-[color:var(--tx-3)]">
          {L('Sends sample documents (an invoice, a credit note and a debit note for each document type; 100.00 + 15% VAT, addressed to the placeholder buyer number of ZATCA’s own samples) to ZATCA’s compliance check. They are samples, not sales, and never enter the books.',
             'يرسل مستندات نموذجية (فاتورة وإشعار دائن وإشعار مدين لكل نوع؛ 100.00 + ضريبة 15%، موجهة إلى رقم المشتري التجريبي في عينات الهيئة) إلى فحص الامتثال لدى الهيئة. هي عينات وليست مبيعات ولا تدخل الدفاتر.')}
        </p>
        {results ? (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[30rem] text-sm">
              <caption className="mb-1 text-start text-xs text-[color:var(--tx-3)]">{L('Last run', 'آخر تشغيل')}: <span dir="ltr">{fmt(results.at)} UTC</span> · {results.passed ? L('passed', 'ناجح') : L('not passed', 'غير ناجح')}</caption>
              <thead><tr className="text-xs text-[color:var(--tx-3)]"><th className="p-2 text-start">{L('Sample', 'العينة')}</th><th className="p-2 text-start">{L('Result', 'النتيجة')}</th><th className="p-2 text-start">{L('Findings', 'الملاحظات')}</th></tr></thead>
              <tbody>{results.documents.map(d => (
                <tr key={d.label} className="border-t border-[color:var(--bd)]">
                  <td className="p-2" dir="ltr">{d.number}</td>
                  <td className="p-2"><GlassBadge tone={(STATUS[d.status] || STATUS.failed)[2]}>{L(...(STATUS[d.status] || [d.status, d.status]))}</GlassBadge></td>
                  <td className="p-2 text-xs">{[...d.errors, ...d.warnings].map(f => `${f.code}${f.message ? `: ${f.message}` : ''}`).join(' · ') || d.error || L('None', 'لا يوجد')}</td>
                </tr>))}</tbody>
            </table>
            {results.documents.length < results.expected && <p className="mt-1 text-xs text-amber-400">{L(`Stopped after ${results.documents.length} of ${results.expected} samples.`, `توقف بعد ${results.documents.length} من ${results.expected} عينات.`)}</p>}
          </div>
        ) : <p className="text-sm text-[color:var(--tx-3)]">{L('Not run yet.', 'لم يُشغَّل بعد.')}</p>}
        <div className="mt-3 flex flex-wrap gap-2">
          <GlassButton variant="secondary" disabled={!!busy || device.step < 2} loading={busy === 'checks'}
            onClick={() => act('checks', { action: 'compliance_checks', environment: env }, L('Compliance check finished — see the results', 'انتهى فحص الامتثال — راجع النتائج'))}>
            {L('Run compliance check', 'تشغيل فحص الامتثال')}
          </GlassButton>
        </div>

        {/* 5. production CSID */}
        <h3 className="mb-2 mt-6 text-sm font-semibold text-[color:var(--tx-2)]">{L('5. Production CSID (signing certificate of this environment)', '5. شهادة الإنتاج (شهادة التوقيع لهذه البيئة)')}</h3>
        <div className="mb-3"><Certificate facts={device.certificate} L={L} /></div>
        <div className="flex flex-wrap gap-2">
          <GlassButton variant="secondary" disabled={!!busy || device.step < 3} loading={busy === 'pcsid'}
            onClick={() => act('pcsid', { action: 'production_csid', environment: env }, L('Production CSID received', 'تم استلام شهادة الإنتاج'))}>
            {L('Request production CSID', 'طلب شهادة الإنتاج')}
          </GlassButton>
        </div>
        {device.last_error && <p role="alert" className="mt-4 rounded-lg border border-red-500/40 bg-red-500/10 p-2 text-xs text-[color:var(--tx)]">{L('Last problem', 'آخر مشكلة')}: {device.last_error}</p>}
      </GlassCard>

      {/* ---- submissions ---- */}
      <GlassCard pad>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-[color:var(--tx)]">{L('Prepared documents', 'المستندات المجهَّزة')}</h2>
          <GlassButton variant="secondary" size="sm" disabled={!!busy} loading={busy === 'due'} onClick={sendDue}>{L('Send what is due', 'إرسال المستحق')}</GlassButton>
        </div>
        <p className="mb-3 text-xs text-[color:var(--tx-3)]">
          {L('A document appears here after it is prepared (signed) from its invoice page. Simplified documents must reach ZATCA within 24 hours of issue; standard documents must be cleared before they are shared. A rejected document is never sent again as it is.',
             'يظهر المستند هنا بعد تجهيزه (توقيعه) من صفحة الفاتورة. يجب أن تصل المستندات المبسطة إلى الهيئة خلال 24 ساعة من الإصدار، وأن تُعتمد المستندات الضريبية قبل مشاركتها. المستند المرفوض لا يُرسل مرة أخرى كما هو.')}
        </p>
        {list?.deadlines && (
          <div className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
            <Row label={L('Open simplified documents', 'مستندات مبسطة مفتوحة')}>{list.deadlines.open.length}</Row>
            <Row label={L('Past the 24-hour limit', 'تجاوزت مهلة 24 ساعة')}><GlassBadge tone={list.deadlines.overdue_count ? 'red' : 'neutral'}>{list.deadlines.overdue_count}</GlassBadge></Row>
            <Row label={L('Last counter (ICV)', 'آخر عدّاد (ICV)')}>{data.chain.last_icv || L('None yet', 'لا يوجد بعد')}</Row>
          </div>
        )}
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <GlassField label={L('Status', 'الحالة')}>
            <GlassSelect value={filters.status} onChange={e => { setOffset(0); setFilters(f => ({ ...f, status: e.target.value })); }}>
              <option value="">{L('All', 'الكل')}</option>
              {Object.entries(STATUS).map(([k, [en, ar]]) => <option key={k} value={k}>{L(en, ar)}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Kind', 'النوع')}>
            <GlassSelect value={filters.mode} onChange={e => { setOffset(0); setFilters(f => ({ ...f, mode: e.target.value })); }}>
              <option value="">{L('All', 'الكل')}</option>
              {Object.entries(MODE).map(([k, [en, ar]]) => <option key={k} value={k}>{L(en, ar)}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Document number', 'رقم المستند')}>
            <GlassInput value={search} dir="ltr" onChange={e => setSearch(e.target.value)} />
          </GlassField>
        </div>

        {listError ? (
          <div role="alert" className="rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">{listError} <button type="button" className="underline" onClick={loadList}>{L('Retry', 'إعادة المحاولة')}</button></div>
        ) : !list ? (
          <div role="status" className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</div>
        ) : list.submissions.length === 0 ? (
          <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{filters.status || filters.mode || filters.q ? L('No document matches these filters.', 'لا يوجد مستند يطابق هذه التصفية.') : L('No document has been prepared yet.', 'لم يُجهَّز أي مستند بعد.')}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[52rem] text-sm">
              <caption className="sr-only">{L('Prepared ZATCA documents', 'مستندات الهيئة المجهَّزة')}</caption>
              <thead><tr className="text-xs text-[color:var(--tx-3)]">
                {[['Document', 'المستند'], ['Kind', 'النوع'], ['ICV', 'العدّاد'], ['Status', 'الحالة'], ['24-hour limit', 'مهلة 24 ساعة'], ['Detail', 'التفاصيل'], ['Actions', 'إجراءات']].map(([en, ar]) => <th key={en} scope="col" className="p-2 text-start">{L(en, ar)}</th>)}
              </tr></thead>
              <tbody>{list.submissions.map(s => {
                const st = STATUS[s.status] || [s.status, s.status, 'neutral'];
                const left = s.deadline ? new Date(s.deadline.deadline_at).getTime() - tick : null;
                const canSend = s.mode !== 'compliance' && (s.status === 'queued' || s.status === 'failed');
                const cleared = s.mode === 'clearance' && (s.status === 'accepted' || s.status === 'accepted_with_warnings');
                return (
                  <tr key={s.id} className="border-t border-[color:var(--bd)] align-top">
                    <td className="p-2"><span dir="ltr" className="font-medium text-[color:var(--tx)]">{s.document_number}</span><br /><span className="text-xs text-[color:var(--tx-3)]">{L(...(DOC[s.document_type] || [s.document_type, s.document_type]))} · {envName(s.environment)}</span></td>
                    <td className="p-2">{L(...(MODE[s.mode] || [s.mode, s.mode]))}</td>
                    <td className="p-2" dir="ltr">{s.icv}</td>
                    <td className="p-2"><GlassBadge tone={st[2]}>{L(st[0], st[1])}</GlassBadge>{s.attempt_count > 0 && <span className="ms-1 text-xs text-[color:var(--tx-3)]">×{s.attempt_count}</span>}</td>
                    <td className="p-2 text-xs">
                      {left === null ? <span className="text-[color:var(--tx-3)]">{s.mode === 'reporting' ? L('Closed', 'مغلق') : L('Not applicable', 'لا ينطبق')}</span>
                        : left < 0 ? <GlassBadge tone="red">{L(`Overdue by ${span(left)}`, `متأخر ${span(left)}`)}</GlassBadge>
                          : <GlassBadge tone={left < 4 * 3600000 ? 'amber' : 'neutral'}>{L(`${span(left)} left`, `باقي ${span(left)}`)}</GlassBadge>}
                    </td>
                    <td className="max-w-[16rem] break-words p-2 text-xs text-[color:var(--tx-2)]">
                      {s.last_error === 'not onboarded' ? L('Not sent: the device is not onboarded.', 'لم يُرسل: الجهاز غير مسجَّل.') : s.last_error || ''}
                      {s.status === 'failed' && s.next_attempt_at && <span className="block text-[color:var(--tx-3)]">{L('Next automatic attempt after', 'المحاولة التلقائية التالية بعد')} <span dir="ltr">{fmt(s.next_attempt_at)} UTC</span></span>}
                      {s.status === 'failed' && !s.next_attempt_at && <span className="block text-[color:var(--tx-3)]">{L('Automatic attempts used up.', 'استُنفدت المحاولات التلقائية.')}</span>}
                    </td>
                    <td className="p-2">
                      <div className="flex flex-wrap gap-1.5">
                        {canSend && <GlassButton size="sm" variant="secondary" disabled={!!busy} loading={busy === `send:${s.id}`} onClick={() => send(s.id)} aria-label={`${s.status === 'failed' ? L('Retry', 'إعادة المحاولة') : L('Send', 'إرسال')} ${s.document_number}`}>{s.status === 'failed' ? L('Retry', 'إعادة المحاولة') : L('Send', 'إرسال')}</GlassButton>}
                        <a className="gbtn gbtn-secondary gbtn--sm" href={`${API}/submissions/${s.id}/xml?kind=signed`} aria-label={`${L('Download signed XML', 'تنزيل XML الموقّع')} ${s.document_number}`}>{L('Signed XML', 'XML الموقّع')}</a>
                        {cleared && <a className="gbtn gbtn-secondary gbtn--sm" href={`${API}/submissions/${s.id}/xml?kind=cleared`} aria-label={`${L('Download cleared XML', 'تنزيل XML المعتمد')} ${s.document_number}`}>{L('Cleared XML', 'XML المعتمد')}</a>}
                      </div>
                    </td>
                  </tr>);
              })}</tbody>
            </table>
          </div>
        )}
        {list && list.total > PAGE && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-xs text-[color:var(--tx-3)]">
            <span>{offset + 1}–{Math.min(offset + PAGE, list.total)} / {list.total}</span>
            <div className="flex gap-2">
              <GlassButton size="sm" variant="secondary" disabled={offset === 0} onClick={() => setOffset(o => Math.max(0, o - PAGE))}>{L('Previous', 'السابق')}</GlassButton>
              <GlassButton size="sm" variant="secondary" disabled={offset + PAGE >= list.total} onClick={() => setOffset(o => o + PAGE)}>{L('Next', 'التالي')}</GlassButton>
            </div>
          </div>
        )}
      </GlassCard>
    </div>
  );
}
