'use client';

/* Pieces shared by the tabs of Settings → Accounting setup: the API call, loading/error states, number formatting and
   the Arabic wording of the refusals the server sends (the server answers in English with a code). */

import { useCallback, useEffect, useState } from 'react';
import { GlassBadge, GlassButton } from '@/components/glass';

const BASE = '/api/settings/accounting';

export async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(BASE + path, {
    method, credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const data = isJson ? await res.json().catch(() => ({})) : {};
  if (!res.ok) {
    const error = new Error(data.error || `Request failed (${res.status})`);
    error.data = data; error.status = res.status; error.code = data.code;
    throw error;
  }
  return data;
}

const ERROR_AR = {
  SOURCE_CHART_EMPTY: 'لم تتم مزامنة قائمة حسابات النظام القديم بعد، فلا يوجد ما يُستورد.',
  ACCOUNT_NOT_FOUND: 'هذا الحساب لم يعد موجوداً.',
  ACCOUNT_NAME_REQUIRED: 'أدخل اسم الحساب.',
  ACCOUNT_NAME_TOO_LONG: 'اسم الحساب طويل جداً (200 حرف كحد أقصى).',
  INVALID_ACCOUNT_TYPE: 'اختر أحد أنواع الحسابات الخمسة.',
  INVALID_PATCH: 'الطلب غير صالح.',
  INVALID_INPUT: 'إحدى القيم غير صالحة (راجع التواريخ والأرقام).',
  ACCOUNT_IS_MAPPED: 'هذا الحساب مستخدم كحساب ترحيل. اربط مفتاح الترحيل بحساب آخر أولاً.',
  ACCOUNT_TYPE_NOT_PLAUSIBLE: 'نوع الحساب لا يناسب مفتاح الترحيل هذا.',
  ACCOUNT_HAS_ENTRIES: 'على هذا الحساب قيود، فلا يمكن تحويله إلى حساب رئيسي.',
  INVALID_POSTING_KEY: 'مفتاح ترحيل غير معروف.',
  ACCOUNT_INACTIVE: 'هذا الحساب غير نشط.',
  ACCOUNT_NOT_POSTABLE: 'هذا حساب رئيسي (تجميعي). اختر حساباً يقبل الترحيل.',
  ACCOUNT_TYPE_MISSING: 'هذا الحساب بلا نوع. حدّد نوعه في دليل الحسابات أولاً.',
  ACCOUNT_ALREADY_MAPPED: 'هذا الحساب مستخدم لمفتاح ترحيل آخر.',
  POSTING_ACCOUNT_IN_USE: 'سبق ترحيل قيود عبر هذا المفتاح. تغيير حسابه الآن يوزّعها على حسابين.',
  TAX_CODE_NOT_FOUND: 'رمز الضريبة لم يعد موجوداً.',
  TAX_CODE_REQUIRED: 'أدخل الرمز (30 حرفاً كحد أقصى).',
  TAX_NAME_REQUIRED: 'أدخل الاسم (120 حرفاً كحد أقصى).',
  INVALID_TAX_RATE: 'النسبة يجب أن تكون رقماً من 0 إلى أقل من 100 وبأربع خانات عشرية كحد أقصى.',
  INVALID_TAX_TYPE: 'اختر نوع الضريبة.',
  TAX_RATE_MUST_BE_ZERO: 'النسبة تكون لرمز ضريبة القيمة المضافة فقط. الأنواع الأخرى نسبتها 0%.',
  TAX_CODE_EXISTS: 'يوجد رمز ضريبة آخر بالرمز نفسه.',
  TAX_CODE_IN_USE: 'هذا الرمز مستخدم في مستندات، فلا يمكن تغيير نسبته أو نوعه. أضف رمزاً جديداً وعطّل هذا.',
  INVALID_YEAR: 'أدخل سنة بين 2000 و2100.',
  PERIOD_OVERLAP: 'توجد فترة مختلفة تغطي جزءاً من تلك السنة. لم يُنشأ شيء.',
  PERIOD_NOT_FOUND: 'هذه الفترة لم تعد موجودة.',
  PERIOD_ALREADY_CLOSED: 'هذه الفترة مقفلة بالفعل.',
  PERIOD_NOT_CLOSED: 'هذه الفترة غير مقفلة.',
  PERIOD_CLOSED: 'هذا التاريخ داخل فترة مقفلة. أعد فتح الفترة أولاً.',
  REASON_REQUIRED: 'أدخل السبب.',
  UNKNOWN_SWITCH: 'مفتاح ترحيل غير معروف.',
  SWITCH_NOT_READY: 'لا يمكن تشغيل هذا المفتاح بعد: أحد المتطلبات غير مكتمل.',
  ACTOR_REQUIRED: 'لا يوجد مستخدم في الجلسة. سجّل الدخول من جديد.',
  SETTINGS_MISSING: 'سجل إعدادات المحاسبة غير موجود. لم يتغيّر شيء.',
  CUTOVER_DATE_REQUIRED: 'اختر تاريخ الانتقال.',
  INVALID_DATE: 'التاريخ غير صالح.',
  INVALID_DATE_RANGE: 'اختر فترة صحيحة (من تاريخ لا يتجاوز تاريخ النهاية).',
  INVALID_FISCAL_YEAR_START: 'بداية السنة المالية في إعدادات المحاسبة ليست شهراً ويوماً صحيحين.',
  OPENING_ALREADY_POSTED: 'الأرصدة الافتتاحية مرحّلة بالفعل. اعكسها قبل تغيير تاريخ الانتقال أو ترحيل غيرها.',
  OPENING_NOT_POSTED: 'لا توجد أرصدة افتتاحية لعكسها.',
  NATIVE_ENTRIES_BEFORE_CUTOVER: 'توجد قيود مرحّلة في هذا التطبيق بتاريخ يسبق تاريخ الانتقال. يجب أن تبدأ الدفاتر هنا من تاريخ الانتقال.',
  CUTOVER_MISMATCH: 'تُرحَّل الأرصدة الافتتاحية لتاريخ الانتقال المحدَّد فقط.',
  SOURCE_YEAR_NOT_OPENED: 'لا يوجد في النظام القديم قيد افتتاحي لتلك السنة المالية، فلا يمكن أخذ أرصدتها. أقفل السنة السابقة في النظام القديم ثم زامن، أو اختر تاريخ انتقال داخل سنة مفتوحة فيه.',
  OPENING_UNMAPPED_ACCOUNTS: 'بعض الحسابات ذات الأرصدة ليس لها حساب صالح هنا. استورد دليل الحسابات أو اجعل تلك الحسابات نشطة وقابلة للترحيل.',
  OPENING_NOT_BALANCED: 'الأرصدة المأخوذة من النظام القديم غير متوازنة، فلم يُرحَّل شيء.',
  NOTHING_TO_POST: 'لا يوجد رصيد يُرحَّل لذلك التاريخ.',
  UNSANCTIONED_ENTRIES: 'توجد قيود بتاريخ الانتقال أو بعده لم تُنشأ عبر وظائف الترحيل. راجعها أولاً.',
  STALE_PREVIEW: 'تغيّرت الأرصدة منذ عرض هذه المعاينة. راجع المعاينة الجديدة ثم أكّد مرة أخرى.',
  CONFIRMATION_REQUIRED: 'اكتب عبارة التأكيد كما هي معروضة.',
  UNBALANCED_JOURNAL: 'القيد غير متوازن، فلم يُرحَّل شيء.',
  ACCOUNT_ALREADY_TYPED: 'أحد هذه الحسابات له نوع بالفعل. أعد تحميل القائمة؛ النوع المحدَّد يُغيَّر من دليل الحسابات.',
  SOURCE_META_INVALID: 'الملف ليس دليل حسابات SmartLife: كل صف يحتاج رقم حساب وأحد أقسام SmartLife الستة.',
  SOURCE_META_DUPLICATE: 'رقم حساب مكرر في الملف.',
  ACCOUNT_CODE_INVALID: 'أدخل رقم الحساب: حروف وأرقام ونقاط وشرطات، 40 خانة كحد أقصى.',
  ACCOUNT_CODE_EXISTS: 'يوجد حساب بهذا الرقم.',
  PARENT_NOT_FOUND: 'الحساب الرئيسي لم يعد موجوداً.',
  SETUP_FAILED: 'تعذّر إتمام الطلب. لم يتغيّر شيء.',
  NO_CONFIG: 'اتصال قاعدة البيانات غير مهيأ.',
};

export function errorText(error, lang) {
  if (!error) return '';
  if (error.status === 403) return lang === 'ar' ? 'هذه الصفحة للمدير فقط.' : 'Only an administrator can use this page.';
  if (error.status === 401) return lang === 'ar' ? 'انتهت الجلسة. سجّل الدخول من جديد.' : 'Your session has ended. Sign in again.';
  const base = lang === 'ar' ? (ERROR_AR[error.code] || 'تعذّر إتمام الطلب.') : (error.message || 'The request could not be completed.');
  const detail = error.data && error.data.detail ? ` (${error.data.detail})` : '';
  return base + (lang === 'ar' ? '' : detail);
}

/* Loads one endpoint; always ends in data or an error, never an endless spinner. */
export function useLoad(path, { skip } = {}) {
  const [state, setState] = useState({ data: null, error: null, loading: !skip });
  const load = useCallback(() => {
    if (skip || !path) return Promise.resolve();
    setState(s => ({ ...s, loading: true, error: null }));
    return api(path)
      .then(data => { setState({ data, error: null, loading: false }); return data; })
      .catch(error => { setState(s => ({ data: s.data, error, loading: false })); });
  }, [path, skip]);
  useEffect(() => { load(); }, [load]);
  const setData = useCallback(data => setState({ data, error: null, loading: false }), []);
  return { ...state, reload: load, setData };
}

export const money = value => (value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? '—'
  : Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
/* Up to four decimals, for differences smaller than one halala. */
export const exact = value => (value === null || value === undefined || !Number.isFinite(Number(value)) ? '—'
  : Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 }));
export const count = value => (Number.isFinite(Number(value)) ? Number(value).toLocaleString('en-US') : '—');
export const day = value => (value ? String(value).slice(0, 10) : '—');
export const moment = value => (value ? String(value).slice(0, 16).replace('T', ' ') : '—');

export function Notice({ tone = 'info', children, action, role }) {
  const cls = tone === 'error' ? 'border-red-500/40 bg-red-500/10' : tone === 'warn' ? 'border-amber-500/40 bg-amber-500/10'
    : tone === 'good' ? 'border-emerald-500/40 bg-emerald-500/10' : 'border-[color:var(--bd-2)] bg-[color:var(--bg-card)]';
  return (
    <div role={role || (tone === 'error' ? 'alert' : 'status')} className={`rounded-xl border p-3 text-sm text-[color:var(--tx)] ${cls}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 leading-relaxed">{children}</div>
        {action}
      </div>
    </div>
  );
}

export function LoadState({ loading, error, lang, onRetry, children }) {
  if (loading && !error) {
    return <p role="status" aria-live="polite" className="py-10 text-center text-sm text-[color:var(--tx-3)]">{lang === 'ar' ? 'جارٍ التحميل…' : 'Loading…'}</p>;
  }
  if (error) {
    return (
      <Notice tone="error" action={onRetry && <GlassButton size="sm" variant="secondary" onClick={onRetry}>{lang === 'ar' ? 'إعادة المحاولة' : 'Retry'}</GlassButton>}>
        {errorText(error, lang)}
      </Notice>
    );
  }
  return children;
}

export function Stat({ label, value, tone, ltr = true }) {
  return (
    <div className="rounded-xl border border-[color:var(--bd-2)] bg-[color:var(--bg-card)] px-3 py-2 min-w-0">
      <div className="text-xs text-[color:var(--tx-3)]">{label}</div>
      <div className="mt-0.5 flex items-center gap-2">
        <span className="text-lg font-semibold tabular-nums text-[color:var(--tx)] break-all" dir={ltr ? 'ltr' : undefined}>{value}</span>
        {tone && <GlassBadge tone={tone.tone}>{tone.text}</GlassBadge>}
      </div>
    </div>
  );
}

/* A table that scrolls sideways inside its card on a narrow screen instead of breaking the page. */
export function TableWrap({ caption, children }) {
  return (
    <div className="overflow-x-auto rounded-xl border border-[color:var(--bd-2)]" tabIndex={0} role="region" aria-label={caption}>
      <table className="w-full min-w-[640px] border-collapse">
        <caption className="sr-only">{caption}</caption>
        {children}
      </table>
    </div>
  );
}

export function Pager({ page, pages, onPage, lang, total }) {
  if (pages <= 1) return null;
  return (
    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-sm text-[color:var(--tx-3)]">
      <span dir="ltr">{count(total)}</span>
      <div className="flex items-center gap-2">
        <GlassButton size="sm" variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>{lang === 'ar' ? 'السابق' : 'Previous'}</GlassButton>
        <span className="tabular-nums" dir="ltr">{page} / {pages}</span>
        <GlassButton size="sm" variant="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>{lang === 'ar' ? 'التالي' : 'Next'}</GlassButton>
      </div>
    </div>
  );
}

export const TYPE_LABEL = {
  Asset: ['Asset', 'أصول'], Liability: ['Liability', 'التزامات'], Equity: ['Equity', 'حقوق ملكية'], Revenue: ['Revenue', 'إيرادات'], Expense: ['Expense', 'مصروفات'],
};
export const KEY_LABEL = {
  sales: ['Sales', 'المبيعات'], output_vat: ['Output VAT', 'ضريبة المخرجات'], receivables: ['Receivables', 'الذمم المدينة'], purchases: ['Purchases', 'المشتريات'],
  input_vat: ['Input VAT', 'ضريبة المدخلات'], payables: ['Payables', 'الذمم الدائنة'], inventory: ['Inventory', 'المخزون'], cash: ['Cash', 'الصندوق'], bank: ['Bank', 'البنك'],
};
export const keyLabel = (key, lang) => (KEY_LABEL[key] ? KEY_LABEL[key][lang === 'ar' ? 1 : 0] : key);
/* SmartLife's six sections, worded for the reader. The value itself is SmartLife's own text and is never translated back. */
const SECTION_AR = { assets: 'الأصول', liabilities: 'الالتزامات', 'cost of goods sold': 'تكلفة البضاعة المباعة', 'net sales': 'صافي المبيعات', expenses: 'المصروفات', income: 'الإيرادات' };
export const sectionLabel = (section, lang) => (!section ? '' : lang === 'ar' ? (SECTION_AR[String(section).trim().toLowerCase()] || section) : section);
export const typeLabel = (type, lang) => (type && TYPE_LABEL[type] ? TYPE_LABEL[type][lang === 'ar' ? 1 : 0] : (lang === 'ar' ? 'غير محدد' : 'Not set'));
export const accountName = (account, lang) => (account ? ((lang === 'ar' && account.name_ar) || account.name || '') : '');

/* Search box + list for choosing one account out of several hundred. `accounts` are already the allowed ones. */
export function AccountPicker({ accounts, value, onChange, lang, label, id }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const matches = (q ? accounts.filter(a => a.account_code.toLowerCase().includes(q) || (a.name || '').toLowerCase().includes(q) || (a.name_ar || '').includes(query.trim())) : accounts).slice(0, 60);
  const selected = accounts.find(a => a.id === value);
  const options = selected && !matches.some(a => a.id === selected.id) ? [selected, ...matches] : matches;
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      <label className="block">
        <span className="mb-1.5 block text-[12px] font-medium text-[color:var(--tx-3)]">{lang === 'ar' ? 'بحث برقم الحساب أو اسمه' : 'Search by number or name'}</span>
        <input className="ginput" type="search" value={query} onChange={e => setQuery(e.target.value)} autoComplete="off" />
      </label>
      <label className="block" htmlFor={id}>
        <span className="mb-1.5 block text-[12px] font-medium text-[color:var(--tx-3)]">{label}</span>
        <select id={id} className="ginput" value={value || ''} onChange={e => onChange(e.target.value)}>
          <option value="">{lang === 'ar' ? 'اختر حساباً…' : 'Choose an account…'}</option>
          {options.map(a => <option key={a.id} value={a.id}>{a.account_code} — {accountName(a, lang)}</option>)}
        </select>
        {accounts.length > options.length && (
          <span className="mt-1 block text-xs text-[color:var(--tx-4)]">
            {lang === 'ar' ? `يظهر ${options.length} من ${accounts.length}. اكتب في البحث لتضييق القائمة.` : `Showing ${options.length} of ${accounts.length}. Type in the search box to narrow the list.`}
          </span>
        )}
      </label>
    </div>
  );
}
