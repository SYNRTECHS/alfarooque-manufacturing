'use client';

/* One employee's profile as a printable A4 sheet (/hr/employees/[id]/print). Reads the same API as the profile page,
   so restricted fields are simply absent and printed as "Restricted". */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useLanguage } from '@/lib/i18n';
import { apiJson, HrError, HrLoading, enumLabel, pick, money, todayIso } from './hrUi';

export default function EmployeePrint({ id }) {
  const { lang, setLang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [employee, setEmployee] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    setError(null);
    try { setEmployee((await apiJson(`/api/hr/employees/${encodeURIComponent(id)}`)).employee); } catch (e) { setError(e); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  if (error) return <div className="mx-auto max-w-3xl p-6"><HrError lang={lang} error={error} onRetry={error.status === 404 || error.status === 403 ? null : load} /></div>;
  if (!employee) return <HrLoading lang={lang} />;

  const e = employee;
  const restricted = e.restricted || {};
  const R = L('Restricted', 'مقيّد');
  const v = x => (x === null || x === undefined || x === '' ? '—' : x);
  const sections = [
    [L('Personal', 'البيانات الشخصية'), [
      [L('Full name', 'الاسم الكامل'), e.full_name], [L('Name (Arabic)', 'الاسم بالعربية'), e.full_name_ar],
      [L('Employee number', 'الرقم الوظيفي'), e.employee_number], [L('Category', 'الفئة'), enumLabel('employment_category', e.employment_category, lang)],
      [L('Status', 'الحالة'), enumLabel('status', e.status, lang)], [L('Gender', 'الجنس'), enumLabel('gender', e.gender, lang)],
      [L('Date of birth', 'تاريخ الميلاد'), e.birth_date], [L('Nationality', 'الجنسية'), e.nationality],
      [L('Marital status', 'الحالة الاجتماعية'), enumLabel('marital_status', e.marital_status, lang)], [L('Phone', 'الجوال'), e.phone],
      [L('Email', 'البريد الإلكتروني'), e.email], [L('Address', 'العنوان'), e.address],
    ]],
    [L('Identity', 'الهوية'), restricted.ids ? [[L('ID details', 'بيانات الهوية'), R]] : [
      [L('ID type', 'نوع الهوية'), enumLabel('id_type', e.id_type, lang)], [L('ID number', 'رقم الهوية'), e.id_number], [L('ID expiry', 'انتهاء الهوية'), e.id_expiry],
      [L('Passport number', 'رقم الجواز'), e.passport_number], [L('Passport expiry', 'انتهاء الجواز'), e.passport_expiry],
    ]],
    [L('Job', 'الوظيفة'), [
      [L('Branch', 'الفرع'), pick(lang, e.branch_name, e.branch_name_ar)], [L('Department', 'القسم'), pick(lang, e.department_name, e.department_name_ar)],
      [L('Section', 'الشعبة'), pick(lang, e.section_name, e.section_name_ar)], [L('Job title', 'المسمى الوظيفي'), pick(lang, e.job_title_name, e.job_title_name_ar)],
      [L('Work location', 'موقع العمل'), pick(lang, e.work_location_name, e.work_location_name_ar)], [L('Manager', 'المدير المباشر'), pick(lang, e.manager_name, e.manager_name_ar)],
      [L('Hire date', 'تاريخ التعيين'), e.hire_date], [L('End of probation', 'نهاية فترة التجربة'), e.probation_end],
    ]],
    [L('Contract', 'العقد'), [
      [L('Contract type', 'نوع العقد'), enumLabel('contract_type', e.contract_type, lang)], [L('Contract end', 'نهاية العقد'), e.contract_end],
      ...(e.status === 'terminated' ? [[L('Service ended on', 'انتهت الخدمة في'), e.termination_date], [L('Reason', 'السبب'), e.termination_reason]] : []),
    ]],
    [L('Salary & bank (basic salary only)', 'الراتب والبنك (الراتب الأساسي فقط)'), restricted.salary ? [[L('Salary and bank details', 'بيانات الراتب والبنك'), R]] : [
      [L('Basic salary', 'الراتب الأساسي'), money(e.basic_salary, lang, e.currency)], [L('Bank', 'البنك'), e.bank_name], [L('IBAN', 'الآيبان'), e.iban],
    ]],
  ];

  return (
    <div className="min-h-screen bg-white text-black">
      <div className="mx-auto max-w-3xl p-6 print:p-0">
        <div className="mb-4 flex flex-wrap items-center gap-2 print:hidden">
          <Link href={`/hr/employees/${e.id}`} className="gbtn gbtn-secondary gbtn--sm">{L('Back to the profile', 'العودة إلى الملف')}</Link>
          <button type="button" className="gbtn gbtn-primary gbtn--sm" onClick={() => window.print()}>{L('Print', 'طباعة')}</button>
          <button type="button" className="gbtn gbtn-secondary gbtn--sm" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}>{lang === 'ar' ? 'English' : 'العربية'}</button>
        </div>
        <header className="flex items-center justify-between gap-4 border-b border-black/20 pb-3">
          <div className="flex items-center gap-3">
            <img src="/logo.png" alt="AL FAROOQUE" className="h-12 w-12 object-contain" />
            <div>
              <div className="text-lg font-bold">AL FAROOQUE</div>
              <div className="text-sm">{L('Employee profile', 'ملف الموظف')}</div>
            </div>
          </div>
          <div className="text-end text-xs">
            <div>{L('Printed', 'تاريخ الطباعة')}: <bdi dir="ltr">{todayIso()}</bdi></div>
            <div>{L('Confidential', 'سري')}</div>
          </div>
        </header>
        <h1 className="mt-4 text-xl font-bold">{pick(lang, e.full_name, e.full_name_ar)} <span className="text-sm font-normal">(<bdi dir="ltr">{e.employee_number}</bdi>)</span></h1>
        {sections.map(([title, rows]) => (
          <section key={title} className="mt-4 break-inside-avoid">
            <h2 className="border-b border-black/20 pb-1 text-sm font-bold uppercase tracking-wide">{title}</h2>
            <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2 print:grid-cols-2">
              {rows.map(([label, value]) => (
                <div key={label} className="flex gap-2"><dt className="w-32 shrink-0 text-black/60 sm:w-40">{label}</dt><dd className="min-w-0 break-words">{v(value)}</dd></div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}
