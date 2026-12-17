'use client';

/* Employee lists: /hr/employees (all, active by default), /hr/employees/inactive (inactive and terminated) and
   /hr/employees/volunteers. Searched, filtered, sorted and paged by the server (/api/hr/employees); table or card
   grid; Excel export of the same filters through /api/hr/employees/export (salary and ID columns follow the user's
   access). */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, GlassTabs, toast } from '@/components/glass';
import ListToolbar from '@/components/ListToolbar';
import { useLanguage } from '@/lib/i18n';
import { apiJson, useHrPermissions, useLookups, HrLoading, HrError, HrNoAccess, StatusBadge, DateText, enumLabel, pick, errorText } from './hrUi';

const PAGE_SIZES = [25, 50, 100];
const PRESETS = {
  all: { status: 'active', category: '', title: ['Employees', 'الموظفون'], intro: ['Employee and volunteer records. Inactive and terminated people are under their own page.', 'سجلات الموظفين والمتطوعين. غير النشطين ومنتهو الخدمة في صفحتهم الخاصة.'] },
  inactive: { status: 'not_active', category: '', title: ['Inactive & terminated', 'غير النشطين ومنتهو الخدمة'], intro: ['People who are inactive or whose service ended. Their records and history are kept.', 'الأشخاص غير النشطين أو المنتهية خدمتهم. تبقى سجلاتهم وتاريخهم محفوظة.'] },
  volunteers: { status: 'active', category: 'volunteer', title: ['Volunteers', 'المتطوعون'], intro: ['Volunteer records. They are kept like employee records and counted separately.', 'سجلات المتطوعين. تحفظ مثل سجلات الموظفين وتحسب بشكل منفصل.'] },
};

export default function EmployeeList({ preset = 'all' }) {
  const config = PRESETS[preset] || PRESETS.all;
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const T = pair => L(pair[0], pair[1]);
  const perms = useHrPermissions();
  const lookups = useLookups();

  const [search, setSearch] = useState('');
  const [f, setF] = useState({ q: '', status: config.status, category: config.category, branch: '', department: '', section: '', location: '', sort: 'name', dir: 'asc' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [view, setView] = useState('table');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);

  useEffect(() => { try { const v = localStorage.getItem('af-hr-employee-view'); if (v === 'grid' || v === 'table') setView(v); } catch (_) {} }, []);
  useEffect(() => { const t = setTimeout(() => { setF(x => ({ ...x, q: search.trim() })); setPage(1); }, 300); return () => clearTimeout(t); }, [search]);

  const params = useCallback(() => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
    return p;
  }, [f]);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    const p = params();
    p.set('page', String(page)); p.set('pageSize', String(pageSize));
    try {
      const body = await apiJson(`/api/hr/employees?${p}`);
      if (mine === seq.current) setData(body);
    } catch (e) { if (mine === seq.current) setError(e); }
  }, [params, page, pageSize]);
  useEffect(() => { if (perms.loaded && perms.can('hr_employees', 'view')) load(); }, [load, perms.loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  async function exportXlsx() {
    setExporting(true);
    try {
      const p = params(); p.set('lang', lang);
      const res = await fetch(`/api/hr/employees/export?${p}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) { const body = await res.json().catch(() => ({})); const e = new Error(body.error || `HTTP ${res.status}`); e.code = body.code; throw e; }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `employees-${new Date().toISOString().slice(0, 10)}.xlsx`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast(L(`Exported ${res.headers.get('x-row-count') || ''} rows.`, `تم تصدير ${res.headers.get('x-row-count') || ''} صفاً.`), 'success');
    } catch (e) {
      toast(errorText(e instanceof TypeError ? { code: 'NETWORK' } : e, lang), 'error');
    } finally { setExporting(false); }
  }

  if (!perms.loaded) return <HrLoading lang={lang} />;
  if (perms.error) return <HrError lang={lang} error={{ code: 'UNAVAILABLE', message: 'Could not load your permissions.' }} onRetry={perms.reload} />;
  if (!perms.can('hr_employees', 'view')) return <HrNoAccess lang={lang} what={L('employee records', 'سجلات الموظفين')} />;

  const lk = lookups.data || {};
  const set = (key, value) => {
    setPage(1);
    setF(x => {
      const next = { ...x, [key]: value };
      if (key === 'branch') { next.department = ''; next.section = ''; }
      if (key === 'department') next.section = '';
      return next;
    });
  };
  const departments = (lk.departments || []).filter(d => !f.branch || d.branch_id === f.branch);
  const sections = (lk.sections || []).filter(s => !f.department || s.department_id === f.department);
  const option = u => <option key={u.id} value={u.id}>{pick(lang, u.name, u.name_ar)}{u.is_active ? '' : ` (${L('inactive', 'غير نشط')})`}</option>;
  const rows = data ? data.rows : [];
  const total = data ? Number(data.total) || 0 : 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total ? (page - 1) * pageSize + 1 : 0;
  const to = Math.min(page * pageSize, total);
  const filtered = !!(f.q || f.branch || f.department || f.section || f.location || f.status !== config.status || f.category !== config.category);
  const newHref = preset === 'volunteers' ? '/hr/employees/new?category=volunteer' : '/hr/employees/new';
  const unitOf = r => [pick(lang, r.department_name, r.department_name_ar), pick(lang, r.section_name, r.section_name_ar)].filter(Boolean).join(' / ') || '—';
  const setView2 = v => { setView(v); try { localStorage.setItem('af-hr-employee-view', v); } catch (_) {} };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{T(config.title)}</h1>
          <p className="mt-1 max-w-2xl text-sm text-[color:var(--tx-3)]">{T(config.intro)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {perms.can('hr_employees', 'export') && <GlassButton variant="secondary" loading={exporting} onClick={exportXlsx}>{L('Export to Excel', 'تصدير إلى Excel')}</GlassButton>}
          {perms.can('hr_employees', 'add') && <Link href={newHref}><GlassButton>{preset === 'volunteers' ? L('Add volunteer', 'إضافة متطوع') : L('Add employee', 'إضافة موظف')}</GlassButton></Link>}
        </div>
      </div>

      <ListToolbar>
        <GlassInput type="search" placeholder={L('Search name, number, email or phone', 'ابحث بالاسم أو الرقم أو البريد أو الجوال')} aria-label={L('Search', 'بحث')} value={search} onChange={e => setSearch(e.target.value)} />
        <GlassSelect aria-label={L('Status', 'الحالة')} value={f.status} onChange={e => set('status', e.target.value)}>
          {preset === 'inactive' && <option value="not_active">{L('Inactive and terminated', 'غير النشطين ومنتهو الخدمة')}</option>}
          <option value="active">{L('Active', 'نشط')}</option>
          <option value="inactive">{L('Inactive', 'غير نشط')}</option>
          <option value="terminated">{L('Terminated', 'منتهي الخدمة')}</option>
          <option value="all">{L('All statuses', 'كل الحالات')}</option>
        </GlassSelect>
        {preset !== 'volunteers' && (
          <GlassSelect aria-label={L('Category', 'الفئة')} value={f.category} onChange={e => set('category', e.target.value)}>
            <option value="">{L('Employees and volunteers', 'الموظفون والمتطوعون')}</option>
            <option value="employee">{L('Employees only', 'الموظفون فقط')}</option>
            <option value="volunteer">{L('Volunteers only', 'المتطوعون فقط')}</option>
          </GlassSelect>
        )}
        <GlassSelect aria-label={L('Branch', 'الفرع')} value={f.branch} onChange={e => set('branch', e.target.value)}>
          <option value="">{L('All branches', 'كل الفروع')}</option>{(lk.branches || []).map(option)}
        </GlassSelect>
        <GlassSelect aria-label={L('Department', 'القسم')} value={f.department} onChange={e => set('department', e.target.value)}>
          <option value="">{L('All departments', 'كل الأقسام')}</option>{departments.map(option)}
        </GlassSelect>
        <GlassSelect aria-label={L('Section', 'الشعبة')} value={f.section} onChange={e => set('section', e.target.value)}>
          <option value="">{L('All sections', 'كل الشعب')}</option>{sections.map(option)}
        </GlassSelect>
        <GlassSelect aria-label={L('Work location', 'موقع العمل')} value={f.location} onChange={e => set('location', e.target.value)}>
          <option value="">{L('All locations', 'كل المواقع')}</option>{(lk.work_locations || []).map(option)}
        </GlassSelect>
        <GlassSelect aria-label={L('Sort by', 'الترتيب حسب')} value={`${f.sort}:${f.dir}`} onChange={e => { const [s, d] = e.target.value.split(':'); setF(x => ({ ...x, sort: s, dir: d })); setPage(1); }}>
          <option value="name:asc">{L('Name A–Z', 'الاسم أ–ي')}</option>
          <option value="name:desc">{L('Name Z–A', 'الاسم ي–أ')}</option>
          <option value="number:asc">{L('Employee number', 'الرقم الوظيفي')}</option>
          <option value="hire_date:desc">{L('Newest hires first', 'الأحدث تعييناً أولاً')}</option>
          <option value="hire_date:asc">{L('Oldest hires first', 'الأقدم تعييناً أولاً')}</option>
          <option value="department:asc">{L('Department', 'القسم')}</option>
          <option value="created:desc">{L('Recently added', 'المضاف حديثاً')}</option>
        </GlassSelect>
        <div className="overflow-x-auto"><GlassTabs items={[{ value: 'table', label: L('Table', 'جدول') }, { value: 'grid', label: L('Cards', 'بطاقات') }]} value={view} onChange={setView2} /></div>
      </ListToolbar>
      {lookups.error && <HrError lang={lang} error={{ code: lookups.error }} onRetry={lookups.reload} />}

      <HrError lang={lang} error={error} onRetry={load} />
      {data && data.restricted && (data.restricted.salary || data.restricted.ids) && (
        <p className="text-xs text-[color:var(--tx-4)]">{L('Salary, bank and ID details are hidden for your account.', 'بيانات الراتب والبنك والهوية مخفية لحسابك.')}</p>
      )}

      {(rows.length > 0 || !error) && (
        <GlassCard>
          {data === null && !error && <HrLoading lang={lang} />}
          {data && rows.length === 0 && (
            <div className="px-4 py-10 text-center text-sm text-[color:var(--tx-3)]">
              <p>{filtered ? L('No records match these filters.', 'لا توجد سجلات تطابق هذه الفلاتر.') : preset === 'inactive' ? L('No inactive or terminated records.', 'لا توجد سجلات غير نشطة أو منتهية الخدمة.') : preset === 'volunteers' ? L('No volunteers recorded yet.', 'لا يوجد متطوعون مسجلون بعد.') : L('No employees recorded yet.', 'لا يوجد موظفون مسجلون بعد.')}</p>
              {!filtered && preset !== 'inactive' && perms.can('hr_employees', 'add') && <Link href={newHref} className="mt-3 inline-block"><GlassButton>{preset === 'volunteers' ? L('Add volunteer', 'إضافة متطوع') : L('Add employee', 'إضافة موظف')}</GlassButton></Link>}
            </div>
          )}

          {rows.length > 0 && view === 'grid' && (
            <ul className="grid gap-3 p-3 sm:grid-cols-2 xl:grid-cols-3">
              {rows.map(r => (
                <li key={r.id} className="rounded-xl border border-[color:var(--bd)] p-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <Link href={`/hr/employees/${r.id}`} className="block break-words font-semibold text-[color:var(--tx)] hover:underline">{pick(lang, r.full_name, r.full_name_ar)}</Link>
                      <p className="text-xs text-[color:var(--tx-3)]"><bdi dir="ltr">{r.employee_number}</bdi>{r.employment_category === 'volunteer' ? ` · ${enumLabel('employment_category', 'volunteer', lang)}` : ''}</p>
                    </div>
                    <StatusBadge status={r.status} lang={lang} />
                  </div>
                  <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                    <dt className="text-[color:var(--tx-3)]">{L('Job title', 'المسمى')}</dt><dd>{pick(lang, r.job_title_name, r.job_title_name_ar) || '—'}</dd>
                    <dt className="text-[color:var(--tx-3)]">{L('Department', 'القسم')}</dt><dd>{unitOf(r)}</dd>
                    <dt className="text-[color:var(--tx-3)]">{L('Branch', 'الفرع')}</dt><dd>{pick(lang, r.branch_name, r.branch_name_ar) || '—'}</dd>
                    <dt className="text-[color:var(--tx-3)]">{L('Phone', 'الجوال')}</dt><dd><bdi dir="ltr">{r.phone || '—'}</bdi></dd>
                  </dl>
                </li>
              ))}
            </ul>
          )}

          {rows.length > 0 && view === 'table' && (
            <>
              {/* Phones: one card per person; wider screens: the table. */}
              <ul className="divide-y divide-[color:var(--bd)] md:hidden">
                {rows.map(r => (
                  <li key={r.id} className="p-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <Link href={`/hr/employees/${r.id}`} className="break-words text-sm font-semibold text-[color:var(--tx)] hover:underline">{pick(lang, r.full_name, r.full_name_ar)}</Link>
                        <p className="text-xs text-[color:var(--tx-3)]"><bdi dir="ltr">{r.employee_number}</bdi> · {pick(lang, r.job_title_name, r.job_title_name_ar) || '—'}</p>
                        <p className="text-xs text-[color:var(--tx-3)]">{unitOf(r)}</p>
                      </div>
                      <StatusBadge status={r.status} lang={lang} />
                    </div>
                  </li>
                ))}
              </ul>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full text-sm">
                  <thead><tr>
                    <GlassTh>{L('No.', 'الرقم')}</GlassTh><GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Job title', 'المسمى الوظيفي')}</GlassTh>
                    <GlassTh>{L('Department / section', 'القسم / الشعبة')}</GlassTh><GlassTh>{L('Branch', 'الفرع')}</GlassTh>
                    <GlassTh>{L('Category', 'الفئة')}</GlassTh><GlassTh>{L('Hire date', 'تاريخ التعيين')}</GlassTh><GlassTh>{L('Status', 'الحالة')}</GlassTh>
                  </tr></thead>
                  <tbody>
                    {rows.map(r => (
                      <tr key={r.id} className="hover:bg-[color:var(--pr-soft)]">
                        <GlassTd><bdi dir="ltr">{r.employee_number}</bdi></GlassTd>
                        <GlassTd className="max-w-72 !whitespace-normal break-words">
                          <Link href={`/hr/employees/${r.id}`} className="font-medium hover:underline">{pick(lang, r.full_name, r.full_name_ar)}</Link>
                          {r.full_name && r.full_name_ar && <span className="block text-xs text-[color:var(--tx-3)]">{lang === 'ar' ? r.full_name : r.full_name_ar}</span>}
                        </GlassTd>
                        <GlassTd>{pick(lang, r.job_title_name, r.job_title_name_ar) || '—'}</GlassTd>
                        <GlassTd className="max-w-64 !whitespace-normal">{unitOf(r)}</GlassTd>
                        <GlassTd>{pick(lang, r.branch_name, r.branch_name_ar) || '—'}</GlassTd>
                        <GlassTd>{enumLabel('employment_category', r.employment_category, lang)}</GlassTd>
                        <GlassTd><DateText value={r.hire_date} /></GlassTd>
                        <GlassTd><StatusBadge status={r.status} lang={lang} /></GlassTd>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </GlassCard>
      )}

      {total > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-[color:var(--tx-3)]">
          <div className="flex flex-wrap items-center gap-3">
            <span>{L(`Showing ${from}–${to} of ${total}`, `عرض ${from}–${to} من ${total}`)}</span>
            <label className="flex items-center gap-1.5">{L('Rows per page', 'عدد الصفوف')}
              <GlassSelect className="w-20" value={String(pageSize)} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }}>
                {PAGE_SIZES.map(size => <option key={size} value={size}>{size}</option>)}
              </GlassSelect>
            </label>
          </div>
          <div className="flex items-center gap-2">
            <GlassButton variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>{L('Previous', 'السابق')}</GlassButton>
            <span>{L(`Page ${page} of ${pages}`, `صفحة ${page} من ${pages}`)}</span>
            <GlassButton variant="secondary" size="sm" disabled={page >= pages} onClick={() => setPage(p => Math.min(pages, p + 1))}>{L('Next', 'التالي')}</GlassButton>
          </div>
        </div>
      )}
    </div>
  );
}
