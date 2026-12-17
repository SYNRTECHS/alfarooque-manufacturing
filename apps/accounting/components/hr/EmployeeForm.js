'use client';

/* Employee page: /hr/employees/new (create) and /hr/employees/[id] (profile and edit), full page with tabs:
   personal, job, contract, salary & bank (only with the Salary & Bank Details permission), documents, history.
   Saves send only the fields that changed (the database keeps the rest) with the record's updated_at, so a change made
   meanwhile by someone else is refused instead of overwritten. Status (inactive, terminated, active again) is a
   separate action with a date and a reason, written to the history. Nothing is ever deleted. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassTextarea, GlassTabs, GlassModal, GlassField, GlassBadge, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import EmployeePicker from './EmployeePicker';
import HrDocuments from './HrDocuments';
import {
  apiJson, newKey, useHrPermissions, useLookups, HrLoading, HrError, HrNoAccess, StatusBadge, DateText, Restricted,
  enumLabel, pick, unitName, errorText, fieldErrorText, fieldErrorsOf, money, todayIso, ENUMS,
} from './hrUi';

const TEXT = ['employee_number', 'full_name', 'full_name_ar', 'nationality', 'id_number', 'passport_number', 'phone', 'email', 'address', 'bank_name', 'iban', 'notes', 'currency'];
const OTHER = ['employment_category', 'gender', 'marital_status', 'id_type', 'contract_type', 'birth_date', 'id_expiry', 'passport_expiry', 'hire_date',
  'probation_end', 'contract_end', 'branch_id', 'department_id', 'section_id', 'job_title_id', 'work_location_id', 'manager_id', 'basic_salary', 'platform_user_email'];
const FIELDS = [...TEXT, ...OTHER];
const FIELD_TAB = {
  employee_number: 'personal', full_name: 'personal', full_name_ar: 'personal', employment_category: 'personal', gender: 'personal', birth_date: 'personal',
  nationality: 'personal', marital_status: 'personal', phone: 'personal', email: 'personal', address: 'personal', id_type: 'personal', id_number: 'personal',
  id_expiry: 'personal', passport_number: 'personal', passport_expiry: 'personal', platform_user_email: 'personal',
  branch_id: 'job', department_id: 'job', section_id: 'job', job_title_id: 'job', work_location_id: 'job', manager_id: 'job', hire_date: 'job', probation_end: 'job',
  contract_type: 'contract', contract_end: 'contract', notes: 'contract', custom_fields: 'contract',
  basic_salary: 'salary', currency: 'salary', bank_name: 'salary', iban: 'salary',
};

function toForm(e) {
  const form = {};
  for (const k of FIELDS) form[k] = e && e[k] !== null && e[k] !== undefined ? String(e[k]) : '';
  if (!form.currency) form.currency = 'SAR';
  if (!form.employment_category) form.employment_category = 'employee';
  form.custom = Object.entries((e && e.custom_fields) || {}).map(([k, v]) => ({ k, v: v === null ? '' : String(v) }));
  return form;
}
const customObject = rows => Object.fromEntries(rows.filter(r => r.k.trim()).map(r => [r.k.trim(), r.v]));

export default function EmployeeForm({ id }) {
  const creating = !id;
  const router = useRouter();
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perms = useHrPermissions();
  const lookups = useLookups();
  const [employee, setEmployee] = useState(null);
  const [form, setForm] = useState(() => toForm(null));
  const [loadError, setLoadError] = useState(null);
  const [saveError, setSaveError] = useState(null);
  const [saving, setSaving] = useState(false);
  const [tab, setTab] = useState('personal');
  const [change, setChange] = useState({ effective_date: '', change_reason: '' });
  const [statusModal, setStatusModal] = useState(null);
  const [key] = useState(newKey);

  const load = useCallback(async () => {
    if (creating) return;
    setLoadError(null);
    try {
      const body = await apiJson(`/api/hr/employees/${encodeURIComponent(id)}`);
      setEmployee(body.employee); setForm(toForm(body.employee));
    } catch (e) { setLoadError(e); }
  }, [creating, id]);
  useEffect(() => { if (perms.loaded && perms.can('hr_employees', 'view')) load(); }, [load, perms.loaded]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!creating || typeof window === 'undefined') return;
    if (new URLSearchParams(window.location.search).get('category') === 'volunteer') setForm(f => ({ ...f, employment_category: 'volunteer', contract_type: 'volunteer' }));
  }, [creating]);

  const original = useMemo(() => toForm(employee), [employee]);
  const lk = lookups.data || {};

  if (!perms.loaded) return <HrLoading lang={lang} />;
  if (perms.error) return <HrError lang={lang} error={{ code: 'UNAVAILABLE', message: 'Could not load your permissions.' }} onRetry={perms.reload} />;
  if (!perms.can('hr_employees', creating ? 'add' : 'view')) return <HrNoAccess lang={lang} what={creating ? L('adding employees', 'إضافة الموظفين') : L('employee records', 'سجلات الموظفين')} />;
  if (!creating && loadError) return <div className="space-y-3"><HrError lang={lang} error={loadError} onRetry={loadError.status === 404 ? null : load} /><Link className="underline text-sm" href="/hr/employees">{L('Back to employees', 'العودة إلى الموظفين')}</Link></div>;
  if (!creating && !employee) return <HrLoading lang={lang} />;

  const restricted = (employee && employee.restricted) || { salary: !perms.can('hr_salary', 'view'), ids: false };
  const canWrite = creating ? perms.can('hr_employees', 'add') : perms.can('hr_employees', 'edit');
  const salaryVisible = creating ? perms.can('hr_salary', 'view') : !restricted.salary;
  const salaryWritable = canWrite && perms.can('hr_salary', 'view') && perms.can('hr_salary', 'edit');
  const idsVisible = creating || !restricted.ids;
  const errors = fieldErrorsOf(saveError);
  const set = (k, v) => setForm(f => {
    const next = { ...f, [k]: v };
    if (k === 'branch_id') { const d = (lk.departments || []).find(x => x.id === f.department_id); if (d && d.branch_id && d.branch_id !== v) { next.department_id = ''; next.section_id = ''; } }
    if (k === 'department_id') {
      const d = (lk.departments || []).find(x => x.id === v);
      if (d && d.branch_id) next.branch_id = d.branch_id;
      const s = (lk.sections || []).find(x => x.id === f.section_id);
      if (s && s.department_id !== v) next.section_id = '';
    }
    return next;
  });

  /* Only what changed is sent; '' clears a value. */
  function payload() {
    const out = {};
    for (const k of FIELDS) {
      if (k === 'platform_user_email' && !perms.admin) continue;
      if (['basic_salary', 'currency', 'bank_name', 'iban'].includes(k) && !salaryWritable) continue;
      if (creating ? form[k] !== '' : form[k] !== original[k]) out[k] = form[k];
    }
    const custom = customObject(form.custom);
    if (creating ? Object.keys(custom).length : JSON.stringify(custom) !== JSON.stringify(customObject(original.custom))) out.custom_fields = custom;
    return out;
  }
  const dirty = !creating && employee && Object.keys(payload()).length > 0;

  async function save(e) {
    e.preventDefault();
    setSaveError(null);
    const body = payload();
    if (!form.full_name.trim()) { setSaveError({ code: 'VALIDATION', fields: { full_name: 'REQUIRED' }, message: '' }); setTab('personal'); return; }
    if (!creating && !Object.keys(body).length) { toast(L('Nothing to save.', 'لا يوجد ما يحفظ.'), 'neutral'); return; }
    setSaving(true);
    try {
      if (creating) {
        const result = await apiJson('/api/hr/employees', { method: 'POST', body: { ...body, idempotency_key: key } });
        toast(L('Employee record created.', 'تم إنشاء سجل الموظف.'), 'success');
        router.replace(`/hr/employees/${result.employee.id}`);
        return;
      }
      const result = await apiJson(`/api/hr/employees/${id}`, { method: 'PATCH', body: { ...body, ...change, updated_at: employee.updated_at } });
      setEmployee(result.employee); setForm(toForm(result.employee)); setChange({ effective_date: '', change_reason: '' });
      toast(L('Saved.', 'تم الحفظ.'), 'success');
    } catch (err) {
      setSaveError(err);
      const field = Object.keys(fieldErrorsOf(err))[0];
      if (field && FIELD_TAB[field]) setTab(FIELD_TAB[field]);
    } finally { setSaving(false); }
  }

  async function setPhoto(documentId) {
    try {
      const result = await apiJson(`/api/hr/employees/${id}`, { method: 'PATCH', body: { photo_document_id: documentId, updated_at: employee.updated_at } });
      setEmployee(result.employee); setForm(toForm(result.employee));
      toast(L('Photo set.', 'تم تعيين الصورة.'), 'success');
    } catch (err) { toast(errorText(err, lang), 'error'); }
  }

  /* ── field renderers (plain functions, not components, so inputs keep focus) ── */
  const err = k => errors[k] && <span role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-300">{fieldErrorText(errors[k], lang)}</span>;
  const text = (k, label, opts = {}) => (
    <GlassField label={label} required={opts.required} className={opts.wide ? 'sm:col-span-2' : ''}>
      <GlassInput value={form[k]} readOnly={!canWrite || opts.readOnly} dir={opts.dir} type={opts.type || 'text'} maxLength={opts.max || 200} placeholder={opts.placeholder}
        onChange={e => set(k, e.target.value)} aria-invalid={!!errors[k]} />{err(k)}
    </GlassField>
  );
  const date = (k, label) => (
    <GlassField label={label}><GlassInput type="date" value={form[k]} readOnly={!canWrite} onChange={e => set(k, e.target.value)} aria-invalid={!!errors[k]} />{err(k)}</GlassField>
  );
  const choice = (k, label, group, opts = {}) => (
    <GlassField label={label}>
      <GlassSelect value={form[k]} disabled={!canWrite} onChange={e => set(k, e.target.value)} aria-invalid={!!errors[k]}>
        {!opts.noBlank && <option value="">{L('Not set', 'غير محدد')}</option>}
        {ENUMS[group].map(v => <option key={v} value={v}>{enumLabel(group, v, lang)}</option>)}
      </GlassSelect>{err(k)}
    </GlassField>
  );
  const unit = (k, label, list) => (
    <GlassField label={label}>
      <GlassSelect value={form[k]} disabled={!canWrite} onChange={e => set(k, e.target.value)} aria-invalid={!!errors[k]}>
        <option value="">{L('Not set', 'غير محدد')}</option>
        {list.filter(u => u.is_active || u.id === form[k] || u.id === original[k]).map(u => <option key={u.id} value={u.id}>{pick(lang, u.name, u.name_ar)}{u.is_active ? '' : ` (${L('inactive', 'غير نشط')})`}</option>)}
      </GlassSelect>{err(k)}
    </GlassField>
  );

  const tabs = [
    { value: 'personal', label: L('Personal', 'البيانات الشخصية') },
    { value: 'job', label: L('Job', 'الوظيفة') },
    { value: 'contract', label: L('Contract', 'العقد') },
    ...(salaryVisible ? [{ value: 'salary', label: L('Salary & bank', 'الراتب والبنك') }] : []),
    ...(!creating && perms.can('hr_documents', 'view') ? [{ value: 'documents', label: L('Documents', 'المستندات') }] : []),
    ...(!creating ? [{ value: 'history', label: L('History', 'السجل') }] : []),
  ];
  const departments = (lk.departments || []).filter(d => !form.branch_id || !d.branch_id || d.branch_id === form.branch_id);
  const sections = (lk.sections || []).filter(s => form.department_id && s.department_id === form.department_id);
  const showFormButtons = canWrite && !['documents', 'history'].includes(tab);
  const name = employee ? pick(lang, employee.full_name, employee.full_name_ar) : L('New employee record', 'سجل موظف جديد');

  return (
    <div className="space-y-4">
      <Link href={employee && employee.status !== 'active' ? '/hr/employees/inactive' : '/hr/employees'} className="text-sm underline print:hidden">{L('Back to employees', 'العودة إلى الموظفين')}</Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {employee && employee.photo_document_id && perms.can('hr_documents', 'view') && (
            <img src={`/api/hr/documents/${employee.photo_document_id}/file?inline=1`} alt={L(`Photo of ${employee.full_name}`, `صورة ${employee.full_name}`)} className="h-14 w-14 rounded-xl object-cover" />
          )}
          <div className="min-w-0">
            <h1 className="break-words text-2xl font-bold text-[color:var(--tx)]">{name}</h1>
            {employee && (
              <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-[color:var(--tx-3)]">
                <bdi dir="ltr">{employee.employee_number}</bdi>
                <StatusBadge status={employee.status} lang={lang} />
                <GlassBadge tone={employee.employment_category === 'volunteer' ? 'violet' : 'neutral'}>{enumLabel('employment_category', employee.employment_category, lang)}</GlassBadge>
                {employee.job_title_name && <span>{pick(lang, employee.job_title_name, employee.job_title_name_ar)}</span>}
              </div>
            )}
          </div>
        </div>
        {employee && (
          <div className="flex flex-wrap gap-2">
            <Link href={`/hr/employees/${employee.id}/print`}><GlassButton variant="secondary">{L('Print profile', 'طباعة الملف')}</GlassButton></Link>
            {perms.can('hr_employees', 'delete') && employee.status === 'active' && <>
              <GlassButton variant="secondary" onClick={() => setStatusModal({ status: 'inactive' })}>{L('Set inactive', 'جعله غير نشط')}</GlassButton>
              <GlassButton variant="danger" onClick={() => setStatusModal({ status: 'terminated' })}>{L('End service', 'إنهاء الخدمة')}</GlassButton>
            </>}
            {perms.can('hr_employees', 'delete') && employee.status !== 'active' && <GlassButton variant="secondary" onClick={() => setStatusModal({ status: 'active' })}>{L('Reactivate', 'إعادة التفعيل')}</GlassButton>}
          </div>
        )}
      </div>

      {lookups.error && <HrError lang={lang} error={{ code: lookups.error }} onRetry={lookups.reload} />}
      {saveError && (saveError.code === 'STALE'
        ? <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm"><span className="flex-1">{errorText(saveError, lang)}</span><GlassButton size="sm" variant="secondary" onClick={() => { setSaveError(null); load(); }}>{L('Reload', 'إعادة التحميل')}</GlassButton></div>
        : <HrError lang={lang} error={Object.keys(errors).length ? { code: 'VALIDATION', message: L('Some fields are not valid. They are marked below.', 'بعض الحقول غير صحيحة وهي موضحة أدناه.') } : saveError} />)}
      {!canWrite && !creating && <p className="text-xs text-[color:var(--tx-4)]">{L('Read only: your account cannot change employee records.', 'للعرض فقط: لا يمكن لحسابك تعديل سجلات الموظفين.')}</p>}

      <div className="max-w-full overflow-x-auto"><GlassTabs items={tabs} value={tab} onChange={setTab} /></div>

      <form onSubmit={save} className="space-y-4" noValidate>
        {tab === 'personal' && (
          <GlassCard pad className="grid gap-3 sm:grid-cols-2">
            {text('full_name', L('Full name (English)', 'الاسم الكامل (بالإنجليزية)'), { required: true })}
            {text('full_name_ar', L('Full name (Arabic)', 'الاسم الكامل (بالعربية)'), { dir: 'rtl' })}
            {text('employee_number', L('Employee number', 'الرقم الوظيفي'), { dir: 'ltr', max: 40, placeholder: creating ? L('Generated when empty', 'يولد تلقائياً إذا ترك فارغاً') : undefined })}
            {choice('employment_category', L('Category', 'الفئة'), 'employment_category', { noBlank: true })}
            {choice('gender', L('Gender', 'الجنس'), 'gender')}
            {date('birth_date', L('Date of birth', 'تاريخ الميلاد'))}
            {text('nationality', L('Nationality', 'الجنسية'), { max: 80 })}
            {choice('marital_status', L('Marital status', 'الحالة الاجتماعية'), 'marital_status')}
            {text('phone', L('Phone', 'الجوال'), { dir: 'ltr', max: 40, type: 'tel' })}
            {text('email', L('Email', 'البريد الإلكتروني'), { dir: 'ltr', type: 'email' })}
            {text('address', L('Address', 'العنوان'), { wide: true, max: 500 })}
            <div className="sm:col-span-2 mt-2 border-t border-[color:var(--bd)] pt-3 text-sm font-semibold">{L('Identity', 'الهوية')}</div>
            {idsVisible ? <>
              {choice('id_type', L('ID type', 'نوع الهوية'), 'id_type')}
              {text('id_number', L('ID number', 'رقم الهوية'), { dir: 'ltr', max: 40 })}
              {date('id_expiry', L('ID expiry', 'انتهاء الهوية'))}
              {text('passport_number', L('Passport number', 'رقم الجواز'), { dir: 'ltr', max: 40 })}
              {date('passport_expiry', L('Passport expiry', 'انتهاء الجواز'))}
            </> : <p className="sm:col-span-2 text-sm"><Restricted lang={lang} /> <span className="text-xs text-[color:var(--tx-3)]">{L('ID details need Edit on Employees or View on Salary & Bank Details.', 'بيانات الهوية تتطلب تعديل الموظفين أو عرض الرواتب والبيانات البنكية.')}</span></p>}
            {perms.admin && <>
              <div className="sm:col-span-2 mt-2 border-t border-[color:var(--bd)] pt-3 text-sm font-semibold">{L('Linked login (administrators only)', 'الحساب المرتبط (للمسؤولين فقط)')}</div>
              {text('platform_user_email', L('Login email of an existing user (optional)', 'بريد دخول مستخدم موجود (اختياري)'), { dir: 'ltr', type: 'email', wide: true })}
              <p className="sm:col-span-2 -mt-1 text-xs text-[color:var(--tx-3)]">{L('An employee is not a login. Linking only lets that existing user read their own record; no account is created.', 'الموظف ليس حساب دخول. الربط يتيح لمستخدم موجود قراءة سجله فقط، ولا ينشئ أي حساب.')}</p>
            </>}
          </GlassCard>
        )}

        {tab === 'job' && (
          <GlassCard pad className="grid gap-3 sm:grid-cols-2">
            {unit('branch_id', L('Branch', 'الفرع'), lk.branches || [])}
            {unit('department_id', L('Department', 'القسم'), departments)}
            {unit('section_id', L('Section', 'الشعبة'), sections)}
            {unit('job_title_id', L('Job title', 'المسمى الوظيفي'), lk.job_titles || [])}
            {unit('work_location_id', L('Work location', 'موقع العمل'), lk.work_locations || [])}
            <GlassField label={L('Manager', 'المدير المباشر')}>
              <EmployeePicker lang={lang} disabled={!canWrite} value={form.manager_id} exclude={id ? [id] : []}
                label={form.manager_id === original.manager_id && employee ? pick(lang, employee.manager_name, employee.manager_name_ar) : form.manager_label}
                onChange={r => setForm(f => ({ ...f, manager_id: r ? r.id : '', manager_label: r ? pick(lang, r.full_name, r.full_name_ar) : '' }))} />{err('manager_id')}
            </GlassField>
            {date('hire_date', L('Hire date', 'تاريخ التعيين'))}
            {date('probation_end', L('End of probation', 'نهاية فترة التجربة'))}
            {!creating && canWrite && <>
              <div className="sm:col-span-2 mt-2 border-t border-[color:var(--bd)] pt-3 text-xs text-[color:var(--tx-3)]">{L('A transfer, job, manager, contract or salary change is written to the history with this date and reason.', 'يسجل النقل أو تغيير الوظيفة أو المدير أو العقد أو الراتب في السجل بهذا التاريخ والسبب.')}</div>
              <GlassField label={L('Effective date of the change', 'تاريخ سريان التغيير')}><GlassInput type="date" value={change.effective_date} onChange={e => setChange(c => ({ ...c, effective_date: e.target.value }))} /></GlassField>
              <GlassField label={L('Reason (optional)', 'السبب (اختياري)')}><GlassInput maxLength={500} value={change.change_reason} onChange={e => setChange(c => ({ ...c, change_reason: e.target.value }))} /></GlassField>
            </>}
          </GlassCard>
        )}

        {tab === 'contract' && (
          <GlassCard pad className="grid gap-3 sm:grid-cols-2">
            {choice('contract_type', L('Contract type', 'نوع العقد'), 'contract_type')}
            {date('contract_end', L('Contract end', 'نهاية العقد'))}
            {employee && employee.status === 'terminated' && (
              <div className="sm:col-span-2 rounded-xl border border-[color:var(--bd)] p-3 text-sm">
                <div><span className="text-[color:var(--tx-3)]">{L('Service ended on', 'انتهت الخدمة في')}: </span><DateText value={employee.termination_date} /></div>
                <div><span className="text-[color:var(--tx-3)]">{L('Reason', 'السبب')}: </span>{employee.termination_reason || '—'}</div>
              </div>
            )}
            <GlassField label={L('HR notes (not shown to the employee)', 'ملاحظات الموارد البشرية (لا تظهر للموظف)')} className="sm:col-span-2">
              <GlassTextarea rows={3} maxLength={4000} value={form.notes} readOnly={!canWrite} onChange={e => set('notes', e.target.value)} />{err('notes')}
            </GlassField>
            <div className="sm:col-span-2">
              <div className="mb-1.5 text-[12px] font-medium text-[color:var(--tx-3)]">{L('Other details', 'تفاصيل أخرى')}</div>
              {form.custom.length === 0 && <p className="text-xs text-[color:var(--tx-4)]">{L('None recorded.', 'لا شيء مسجل.')}</p>}
              <div className="space-y-2">
                {form.custom.map((row, i) => (
                  <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2">
                    <GlassInput aria-label={L('Detail name', 'اسم التفصيل')} value={row.k} readOnly={!canWrite} maxLength={60} onChange={e => setForm(f => ({ ...f, custom: f.custom.map((r, j) => (j === i ? { ...r, k: e.target.value } : r)) }))} />
                    <GlassInput aria-label={L('Value', 'القيمة')} value={row.v} readOnly={!canWrite} maxLength={500} onChange={e => setForm(f => ({ ...f, custom: f.custom.map((r, j) => (j === i ? { ...r, v: e.target.value } : r)) }))} />
                    {canWrite && <GlassButton variant="minimal" size="sm" aria-label={L('Take this detail out', 'حذف هذا التفصيل')} onClick={() => setForm(f => ({ ...f, custom: f.custom.filter((_, j) => j !== i) }))}>×</GlassButton>}
                  </div>
                ))}
              </div>
              {canWrite && form.custom.length < 50 && <GlassButton variant="secondary" size="sm" className="mt-2" onClick={() => setForm(f => ({ ...f, custom: [...f.custom, { k: '', v: '' }] }))}>{L('Another detail', 'تفصيل آخر')}</GlassButton>}
              {err('custom_fields')}
            </div>
          </GlassCard>
        )}

        {tab === 'salary' && salaryVisible && (
          <GlassCard pad className="grid gap-3 sm:grid-cols-2">
            <p className="sm:col-span-2 text-xs text-[color:var(--tx-3)]">{L('Basic monthly salary only. Allowances and other payroll components are not recorded yet.', 'الراتب الأساسي الشهري فقط. البدلات وبقية مكونات الرواتب غير مسجلة بعد.')}</p>
            {salaryWritable ? <>
              {text('basic_salary', L('Basic salary', 'الراتب الأساسي'), { dir: 'ltr', type: 'number', max: 20 })}
              {text('currency', L('Currency', 'العملة'), { dir: 'ltr', max: 3 })}
              {text('bank_name', L('Bank', 'البنك'), { max: 120 })}
              {text('iban', L('IBAN', 'الآيبان'), { dir: 'ltr', max: 40, placeholder: 'SA00 0000 0000 0000 0000 0000' })}
            </> : <dl className="sm:col-span-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              <dt className="text-[color:var(--tx-3)]">{L('Basic salary', 'الراتب الأساسي')}</dt><dd className="tabular-nums">{money(employee && employee.basic_salary, lang, employee && employee.currency)}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('Bank', 'البنك')}</dt><dd>{(employee && employee.bank_name) || '—'}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('IBAN', 'الآيبان')}</dt><dd><bdi dir="ltr">{(employee && employee.iban) || '—'}</bdi></dd>
            </dl>}
          </GlassCard>
        )}

        {showFormButtons && (
          <div className="flex flex-wrap items-center justify-end gap-2">
            {dirty && <span className="text-xs text-[color:var(--tx-3)]">{L('Unsaved changes', 'تغييرات غير محفوظة')}</span>}
            {!creating && dirty && <GlassButton variant="secondary" onClick={() => { setForm(toForm(employee)); setSaveError(null); }}>{L('Discard changes', 'تجاهل التغييرات')}</GlassButton>}
            <GlassButton type="submit" loading={saving}>{creating ? L('Save', 'حفظ') : L('Save changes', 'حفظ التغييرات')}</GlassButton>
          </div>
        )}
      </form>

      {tab === 'documents' && employee && <HrDocuments employeeId={employee.id} embedded photoId={employee.photo_document_id} canSetPhoto={perms.can('hr_employees', 'edit')} onPhoto={setPhoto} />}
      {tab === 'history' && employee && <EmployeeHistory id={employee.id} lang={lang} lookups={lk} />}

      {statusModal && employee && <StatusModal lang={lang} employee={employee} target={statusModal.status} onClose={() => setStatusModal(null)}
        onDone={updated => { setStatusModal(null); setEmployee(updated); setForm(toForm(updated)); }} />}
    </div>
  );
}

function StatusModal({ lang, employee, target, onClose, onDone }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(todayIso());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const title = target === 'terminated' ? L('End service', 'إنهاء الخدمة') : target === 'inactive' ? L('Set inactive', 'جعله غير نشط') : L('Reactivate', 'إعادة التفعيل');
  async function submit(e) {
    e.preventDefault();
    if (target === 'terminated' && !reason.trim()) { setError({ code: 'REASON_REQUIRED', message: 'A reason is required to terminate an employee.' }); return; }
    setBusy(true); setError(null);
    try {
      const result = await apiJson(`/api/hr/employees/${employee.id}/status`, { method: 'POST', body: { status: target, reason, effective_date: date } });
      toast(L('Status changed.', 'تم تغيير الحالة.'), 'success');
      onDone(result.employee);
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <GlassModal title={`${title}: ${pick(lang, employee.full_name, employee.full_name_ar)}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3">
        {error && <HrError lang={lang} error={error} />}
        <p className="text-sm text-[color:var(--tx-3)]">{target === 'terminated'
          ? L('The record and its history are kept; the person no longer counts as active.', 'يبقى السجل وتاريخه محفوظين؛ ولا يحسب الشخص ضمن النشطين.')
          : target === 'inactive' ? L('The person no longer counts as active. You can reactivate them later.', 'لا يحسب الشخص ضمن النشطين، ويمكن إعادة تفعيله لاحقاً.')
            : L('The person counts as active again; an end-of-service date is cleared.', 'يعود الشخص نشطاً، ويمسح تاريخ إنهاء الخدمة.')}</p>
        <GlassField label={L('Effective date', 'تاريخ السريان')}><GlassInput type="date" required value={date} onChange={e => setDate(e.target.value)} /></GlassField>
        <GlassField label={target === 'terminated' ? L('Reason', 'السبب') : L('Reason (optional)', 'السبب (اختياري)')} required={target === 'terminated'}>
          <GlassTextarea rows={2} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} />
        </GlassField>
        <div className="flex justify-end gap-2">
          <GlassButton variant="secondary" onClick={onClose}>{L('Cancel', 'إلغاء')}</GlassButton>
          <GlassButton type="submit" variant={target === 'terminated' ? 'danger' : 'primary'} loading={busy}>{title}</GlassButton>
        </div>
      </form>
    </GlassModal>
  );
}

function EmployeeHistory({ id, lang, lookups }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    setError(null);
    try { setData(await apiJson(`/api/hr/employees/${id}/history`)); } catch (e) { setError(e); }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  if (error) return <HrError lang={lang} error={error} onRetry={load} />;
  if (!data) return <HrLoading lang={lang} />;
  if (!data.history.length) return <GlassCard pad className="text-sm text-[color:var(--tx-3)]">{L('No history yet.', 'لا يوجد سجل بعد.')}</GlassCard>;

  const LIST = { branch_id: 'branches', department_id: 'departments', section_id: 'sections', job_title_id: 'job_titles', work_location_id: 'work_locations' };
  const FIELD = { branch_id: ['Branch', 'الفرع'], department_id: ['Department', 'القسم'], section_id: ['Section', 'الشعبة'], job_title_id: ['Job title', 'المسمى'],
    work_location_id: ['Work location', 'موقع العمل'], manager_id: ['Manager', 'المدير'], basic_salary: ['Basic salary', 'الراتب الأساسي'], currency: ['Currency', 'العملة'],
    status: ['Status', 'الحالة'], termination_date: ['End of service', 'إنهاء الخدمة'], termination_reason: ['Reason', 'السبب'], contract_type: ['Contract', 'العقد'],
    contract_end: ['Contract end', 'نهاية العقد'], hire_date: ['Hire date', 'تاريخ التعيين'], employee_number: ['Number', 'الرقم'], employment_category: ['Category', 'الفئة'] };
  const show = (k, v) => {
    if (v === null || v === undefined || v === '') return '—';
    if (LIST[k]) return unitName(lookups[LIST[k]], v, lang) || L('(unknown)', '(غير معروف)');
    if (k === 'manager_id') { const p = data.people[v]; return p ? pick(lang, p.full_name, p.full_name_ar) : L('(unknown)', '(غير معروف)'); }
    if (k === 'basic_salary') return money(v, lang);
    if (k === 'status') return enumLabel('status', v, lang);
    if (k === 'contract_type') return enumLabel('contract_type', v, lang);
    if (k === 'employment_category') return enumLabel('employment_category', v, lang);
    return String(v);
  };
  return (
    <GlassCard>
      <ol className="divide-y divide-[color:var(--bd)]">
        {data.history.map(h => {
          const keys = [...new Set([...Object.keys(h.before || {}), ...Object.keys(h.after || {})])].filter(k => FIELD[k]);
          return (
            <li key={h.id} className="p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold">{enumLabel('change_type', h.change_type, lang)}</span>
                <span className="text-xs text-[color:var(--tx-3)]">{L('Effective', 'سريان')} <DateText value={h.effective_date} />{h.actor_name ? ` · ${h.actor_name}` : ''}</span>
              </div>
              {h.restricted ? <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('Amounts are restricted for your account.', 'المبالغ مقيدة لحسابك.')}</p> : (
                <ul className="mt-1.5 space-y-0.5 text-xs">
                  {keys.filter(k => h.change_type === 'hire' ? h.after && h.after[k] !== null && h.after[k] !== undefined : true).map(k => (
                    <li key={k}><span className="text-[color:var(--tx-3)]">{L(FIELD[k][0], FIELD[k][1])}: </span>
                      {h.change_type !== 'hire' && <><span className="line-through decoration-[color:var(--tx-4)]">{show(k, h.before && h.before[k])}</span> → </>}
                      <span className="font-medium">{show(k, h.after && h.after[k])}</span></li>
                  ))}
                </ul>
              )}
              {h.reason && <p className="mt-1 text-xs text-[color:var(--tx-2)]">{L('Reason', 'السبب')}: {h.reason}</p>}
            </li>
          );
        })}
      </ol>
    </GlassCard>
  );
}
