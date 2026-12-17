'use client';

/* Shared pieces of the Human Resources pages: permissions, lookups, requests, labels (English and Arabic) and the
   loading / error / restricted states. Pages decide what to offer from the permissions; the server decides what is
   allowed (lib/hrRoutes.js), so a button shown by mistake still gets a 403. */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { GlassButton, GlassBadge } from '@/components/glass';
import hrAccess from '@/lib/hrAccess';

export const { LABELS, ENUMS, ORG_KINDS, ORG_PARENT, ID_DOC_TYPES } = hrAccess;
export const HR_MODULES = hrAccess.HR_MODULES;

/* ── Requests ─────────────────────────────────────────────────────────────────────────────────────────────────── */
export async function apiJson(url, { method = 'GET', body, headers = {} } = {}) {
  let response;
  try {
    response = await fetch(url, {
      method, credentials: 'same-origin', cache: 'no-store',
      headers: body === undefined ? headers : { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (_) {
    const error = new Error('network'); error.code = 'NETWORK'; throw error;
  }
  const type = response.headers.get('content-type') || '';
  const payload = type.includes('application/json') ? await response.json().catch(() => null) : null;
  if (!response.ok || !payload) {
    const error = new Error((payload && payload.error) || `HTTP ${response.status}`);
    error.status = response.status;
    error.code = (payload && payload.code) || (response.status === 403 ? 'FORBIDDEN' : 'HTTP');
    error.field = payload && payload.field;
    error.fields = payload && payload.fields;
    throw error;
  }
  return payload;
}

export function newKey() {
  try { return crypto.randomUUID(); } catch (_) { return `k-${Date.now()}-${Math.random().toString(36).slice(2)}`; }
}

/* ── Permissions (one request per page load, shared by every component on the page) ───────────────────────────── */
let permissionsRequest = null;
function loadPermissions() {
  if (!permissionsRequest) {
    permissionsRequest = apiJson('/api/my-permissions').catch(error => { permissionsRequest = null; throw error; });
  }
  return permissionsRequest;
}
const NO_ACTIONS = { view: false, add: false, edit: false, delete: false, export: false, print: false };

export function useHrPermissions() {
  const [state, setState] = useState({ loaded: false, error: false, role: '', modules: {} });
  const load = useCallback(() => {
    setState(s => ({ ...s, error: false }));
    loadPermissions().then(body => {
      const modules = {};
      for (const id of HR_MODULES) {
        const row = (body.modules || []).find(m => m.id === id) || {};
        const a = row.actions || row.permission || {};
        modules[id] = { ...NO_ACTIONS, ...Object.fromEntries(Object.keys(NO_ACTIONS).map(k => [k, !!a[k]])) };
      }
      setState({ loaded: true, error: false, role: body.role || '', modules });
    }).catch(() => setState({ loaded: true, error: true, role: '', modules: {} }));
  }, []);
  useEffect(() => { load(); }, [load]);
  const can = (module, action) => !!(state.modules[module] && state.modules[module][action]);
  return { ...state, can, admin: state.role === 'admin', reload: load };
}

/* ── Lookups (organization units) ─────────────────────────────────────────────────────────────────────────────── */
let lookupsRequest = null;
export function invalidateLookups() { lookupsRequest = null; }
export function useLookups() {
  const [state, setState] = useState({ data: null, error: '' });
  const load = useCallback(() => {
    if (!lookupsRequest) lookupsRequest = apiJson('/api/hr/lookups').catch(error => { lookupsRequest = null; throw error; });
    setState(s => ({ ...s, error: '' }));
    lookupsRequest.then(data => setState({ data, error: '' })).catch(error => setState({ data: null, error: error.code || 'HTTP' }));
  }, []);
  useEffect(() => { load(); }, [load]);
  return { ...state, reload: load };
}

export function unitName(list, id, lang) {
  if (!id) return '';
  const unit = (list || []).find(u => u.id === id);
  if (!unit) return '';
  return (lang === 'ar' ? unit.name_ar || unit.name : unit.name || unit.name_ar) || '';
}
export const pick = (lang, en, ar) => (lang === 'ar' ? ar || en : en || ar) || '';

/* ── Labels ───────────────────────────────────────────────────────────────────────────────────────────────────── */
export function enumLabel(group, value, lang) {
  if (!value) return '';
  const hit = LABELS[group] && LABELS[group][value];
  if (hit) return hit[lang === 'ar' ? 1 : 0];
  const extra = EXTRA_LABELS[group] && EXTRA_LABELS[group][value];
  return extra ? extra[lang === 'ar' ? 1 : 0] : value;
}
const EXTRA_LABELS = {
  marital_status: { single: ['Single', 'أعزب'], married: ['Married', 'متزوج'], divorced: ['Divorced', 'مطلق'], widowed: ['Widowed', 'أرمل'] },
  doc_type: {
    iqama: ['Iqama', 'إقامة'], national_id: ['National ID', 'هوية وطنية'], passport: ['Passport', 'جواز سفر'], visa: ['Visa', 'تأشيرة'],
    work_permit: ['Work permit', 'رخصة عمل'], contract: ['Contract', 'عقد'], certificate: ['Certificate', 'شهادة'], license: ['Licence', 'رخصة'],
    medical: ['Medical', 'طبي'], insurance: ['Insurance', 'تأمين'], photo: ['Photo', 'صورة'], company_registration: ['Company registration', 'سجل تجاري'], other: ['Other', 'أخرى'],
  },
  org_kind: { branch: ['Branches', 'الفروع'], department: ['Departments', 'الأقسام'], section: ['Sections', 'الشعب'], job_title: ['Job titles', 'المسميات الوظيفية'],
    work_location: ['Work locations', 'مواقع العمل'], team: ['Teams', 'الفرق'] },
  org_kind_one: { branch: ['Branch', 'فرع'], department: ['Department', 'قسم'], section: ['Section', 'شعبة'], job_title: ['Job title', 'مسمى وظيفي'],
    work_location: ['Work location', 'موقع عمل'], team: ['Team', 'فريق'] },
  change_type: { hire: ['Hired', 'تعيين'], transfer: ['Transfer', 'نقل'], job_change: ['Job change', 'تغيير الوظيفة'], salary: ['Salary change', 'تغيير الراتب'],
    status: ['Status change', 'تغيير الحالة'], manager: ['Manager change', 'تغيير المدير'], contract: ['Contract change', 'تغيير العقد'] },
};

const ERROR_AR = {
  NETWORK: 'تعذر الاتصال بالخادم. تحقق من الاتصال وأعد المحاولة.',
  FORBIDDEN: 'ليست لديك صلاحية لهذا الإجراء.',
  NOT_FOUND: 'غير موجود.',
  NOT_LINKED: 'حسابك غير مرتبط بسجل موظف. اطلب من الموارد البشرية ربطه.',
  VALIDATION: 'بعض الحقول غير صحيحة.',
  NAME_REQUIRED: 'الاسم مطلوب.',
  NUMBER_REQUIRED: 'الرقم الوظيفي مطلوب.',
  INVALID_VALUE: 'إحدى القيم غير صحيحة.',
  INVALID_ENUM: 'أحد الاختيارات غير مسموح.',
  INVALID_EMAIL: 'البريد الإلكتروني غير صحيح.',
  INVALID_IBAN: 'رقم الآيبان غير صحيح.',
  INVALID_DATES: 'ترتيب التواريخ غير ممكن.',
  INVALID_REFERENCE: 'أحد السجلات المختارة غير موجود.',
  INACTIVE_REFERENCE: 'إحدى الوحدات أو المدير المختار غير نشط. اختر وحدة نشطة.',
  DEPARTMENT_BRANCH_MISMATCH: 'القسم يتبع فرعاً آخر.',
  SECTION_DEPARTMENT_MISMATCH: 'الشعبة تتبع قسماً آخر (أو لم يتم اختيار قسم).',
  MANAGER_SELF: 'لا يمكن أن يكون الموظف مديراً لنفسه.',
  MANAGER_CYCLE: 'هذا المدير يتبع الموظف (مباشرة أو بشكل غير مباشر).',
  DUPLICATE_NUMBER: 'يوجد موظف آخر بنفس الرقم الوظيفي.',
  DUPLICATE_LOGIN: 'هذا الحساب مرتبط بموظف آخر.',
  DUPLICATE_CODE: 'هذا الرمز مستخدم لوحدة أخرى.',
  STALE: 'قام شخص آخر بتعديل هذا السجل. أعد تحميله ثم طبّق تعديلك.',
  REASON_REQUIRED: 'السبب مطلوب لإنهاء خدمة الموظف.',
  UNIT_IN_USE: 'لا يزال هناك موظفون أو وحدات نشطة تابعة لهذه الوحدة. انقلهم أولاً.',
  PARENT_REQUIRED: 'اختر القسم الذي تتبعه هذه الشعبة.',
  ONE_LEAD: 'يمكن أن يكون للفريق قائد واحد فقط.',
  PHOTO_IN_USE: 'هذا المستند صورة موظف ويجب أن يبقى صورة لنفس الموظف.',
  FILE_TOO_LARGE: 'حجم الملف أكبر من 4 ميجابايت.',
  FILE_TYPE_NOT_ALLOWED: 'نوع الملف غير مسموح.',
  FILE_TYPE_MISMATCH: 'محتوى الملف لا يطابق نوعه.',
  FILE_EMPTY: 'الملف فارغ.',
  NO_FILE: 'اختر ملفاً.',
  UNAVAILABLE: 'تعذر التحقق من الصلاحيات. أعد المحاولة.',
  INTERNAL: 'تعذر إتمام الطلب. أعد المحاولة.',
};
export function errorText(error, lang) {
  if (!error) return '';
  if (error.code === 'NETWORK') return lang === 'ar' ? ERROR_AR.NETWORK : 'Could not reach the server. Check the connection and try again.';
  if (lang === 'ar') return ERROR_AR[error.code] || 'تعذر إتمام الطلب. أعد المحاولة.';
  return error.message && !/^HTTP \d+$/.test(error.message) ? error.message : 'The request could not be completed. Please try again.';
}
const FIELD_ERRORS = {
  REQUIRED: ['Required.', 'مطلوب.'], INVALID_DATE: ['Not a valid date.', 'تاريخ غير صحيح.'], INVALID_ENUM: ['Not an allowed option.', 'خيار غير مسموح.'],
  INVALID_REFERENCE: ['Not found.', 'غير موجود.'], INVALID_VALUE: ['Not a valid value.', 'قيمة غير صحيحة.'], INVALID_EMAIL: ['Not a valid email.', 'بريد غير صحيح.'],
  INVALID_IBAN: ['Not a valid IBAN.', 'آيبان غير صحيح.'], TOO_LONG: ['Too long.', 'طويل جداً.'],
};
export function fieldErrorText(code, lang) {
  if (!code) return '';
  const hit = FIELD_ERRORS[code];
  return hit ? hit[lang === 'ar' ? 1 : 0] : (lang === 'ar' ? 'قيمة غير صحيحة.' : 'Not valid.');
}
/* Field errors of a failed save: from `fields`, or the single field a database code named. */
export function fieldErrorsOf(error) {
  if (!error) return {};
  if (error.fields) return error.fields;
  if (error.field) return { [error.field]: error.code === 'NAME_REQUIRED' || error.code === 'NUMBER_REQUIRED' ? 'REQUIRED' : 'INVALID_VALUE' };
  return {};
}

/* ── States ───────────────────────────────────────────────────────────────────────────────────────────────────── */
export function HrLoading({ lang }) {
  return <p role="status" className="py-10 text-center text-sm text-[color:var(--tx-3)]">{lang === 'ar' ? 'جارٍ التحميل…' : 'Loading…'}</p>;
}

export function HrError({ lang, error, onRetry }) {
  if (!error) return null;
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
      <span className="flex-1 min-w-0">{typeof error === 'string' ? error : errorText(error, lang)}</span>
      {onRetry && <GlassButton variant="secondary" size="sm" onClick={onRetry}>{lang === 'ar' ? 'إعادة المحاولة' : 'Retry'}</GlassButton>}
    </div>
  );
}

/* A page the user has no permission for: says so plainly and offers a way out. */
export function HrNoAccess({ lang, what }) {
  return (
    <div className="glass-card glass-card--pad space-y-3 text-sm">
      <h1 className="text-xl font-bold text-[color:var(--tx)]">{lang === 'ar' ? 'لا توجد صلاحية' : 'No permission'}</h1>
      <p className="text-[color:var(--tx-3)]">{lang === 'ar'
        ? `ليست لديك صلاحية عرض ${what || 'هذه الصفحة'}. اطلب من مسؤول النظام منحك الصلاحية من الإعدادات > المستخدمون والصلاحيات.`
        : `You do not have permission to view ${what || 'this page'}. Ask an administrator to grant it in Settings > Users & Permissions.`}</p>
      <Link href="/hr" className="underline">{lang === 'ar' ? 'لوحة الموارد البشرية' : 'HR dashboard'}</Link>
    </div>
  );
}

export function StatusBadge({ status, lang }) {
  const tone = status === 'active' ? 'emerald' : status === 'terminated' ? 'red' : 'slate';
  return <GlassBadge tone={tone}>{enumLabel('status', status, lang)}</GlassBadge>;
}

export function Restricted({ lang }) {
  return <span className="text-xs text-[color:var(--tx-4)]">{lang === 'ar' ? 'مقيّد' : 'Restricted'}</span>;
}

/* Dates are stored as YYYY-MM-DD and shown as such, left to right in both languages (no time-zone shift). */
export function DateText({ value }) {
  return value ? <bdi dir="ltr" className="tabular-nums">{String(value).slice(0, 10)}</bdi> : <span>—</span>;
}

export function money(value, lang, currency) {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const text = n.toLocaleString(lang === 'ar' ? 'ar-SA-u-nu-latn' : 'en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return currency ? `${text} ${currency}` : text;
}

export function todayIso() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
