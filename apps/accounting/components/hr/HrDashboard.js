'use client';

/* HR dashboard (/hr): counts straight from the HR tables (hr_dashboard in supabase/hr-schema-v01-core.sql), filtered by
   date range, branch and department. Nothing is estimated; a figure that does not exist yet is not shown. Salary
   figures need the Salary & Bank Details permission and are basic salary only. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect } from '@/components/glass';
import ListToolbar from '@/components/ListToolbar';
import { useLanguage } from '@/lib/i18n';
import { apiJson, useHrPermissions, useLookups, HrLoading, HrError, HrNoAccess, money, todayIso, pick, enumLabel } from './hrUi';

function Kpi({ label, value, hint }) {
  return (
    <GlassCard pad className="min-w-0">
      <div className="text-xs font-medium text-[color:var(--tx-3)]">{label}</div>
      <div className="mt-1 text-2xl font-bold tabular-nums text-[color:var(--tx)]">{value}</div>
      {hint && <div className="mt-1 text-[11px] text-[color:var(--tx-4)]">{hint}</div>}
    </GlassCard>
  );
}

/* Horizontal bars with the number written beside each label; the bar is decoration (aria-hidden). */
function Bars({ title, caption, rows, empty }) {
  const max = Math.max(1, ...rows.map(r => r.count));
  return (
    <GlassCard pad className="min-w-0">
      <h2 className="text-sm font-semibold text-[color:var(--tx)]">{title}</h2>
      <p className="text-[11px] text-[color:var(--tx-4)]">{caption}</p>
      {rows.length === 0 ? <p className="mt-3 text-sm text-[color:var(--tx-3)]">{empty}</p> : (
        <ul className="mt-3 space-y-2">
          {rows.map(r => (
            <li key={r.key}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="min-w-0 truncate text-[color:var(--tx-2)]">{r.label}</span>
                <span className="tabular-nums font-semibold text-[color:var(--tx)]">{r.count}</span>
              </div>
              <div className="mt-1 h-2 rounded-full bg-[color:var(--bd)]" aria-hidden="true">
                <div className="h-2 rounded-full bg-cyan-500/80" style={{ width: `${Math.round((r.count / max) * 100)}%` }} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </GlassCard>
  );
}

export default function HrDashboard() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perms = useHrPermissions();
  const lookups = useLookups();
  const [filters, setFilters] = useState(() => ({ from: `${todayIso().slice(0, 4)}-01-01`, to: todayIso(), branch: '', department: '' }));
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
    try {
      const body = await apiJson(`/api/hr/dashboard?${params}`);
      if (mine === seq.current) setData(body);
    } catch (e) { if (mine === seq.current) setError(e); }
  }, [filters]);
  useEffect(() => { if (perms.loaded && perms.can('hr_dashboard', 'view')) load(); }, [load, perms.loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!perms.loaded) return <HrLoading lang={lang} />;
  if (perms.error) return <HrError lang={lang} error={{ code: 'UNAVAILABLE', message: 'Could not load your permissions.' }} onRetry={perms.reload} />;
  if (!perms.can('hr_dashboard', 'view')) return <HrNoAccess lang={lang} what={L('the HR dashboard', 'لوحة الموارد البشرية')} />;

  const lk = lookups.data || {};
  const departments = (lk.departments || []).filter(d => !filters.branch || d.branch_id === filters.branch);
  const set = (key, value) => setFilters(f => ({ ...f, [key]: value, ...(key === 'branch' ? { department: '' } : {}) }));
  const unassigned = L('Not assigned', 'غير محدد');
  const exp = data && data.expiring;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Human Resources', 'الموارد البشرية')}</h1>
          <p className="mt-1 text-sm text-[color:var(--tx-3)]">{L('Headcount, organization and expiring contracts and documents, from the HR records.', 'عدد الموظفين والهيكل التنظيمي والعقود والمستندات التي تنتهي قريباً، من سجلات الموارد البشرية.')}</p>
        </div>
        {perms.can('hr_employees', 'view') && <Link href="/hr/employees"><GlassButton variant="secondary">{L('Go to employees', 'الانتقال إلى الموظفين')}</GlassButton></Link>}
      </div>

      <ListToolbar>
        <label className="text-xs text-[color:var(--tx-3)]">{L('From', 'من')}
          <GlassInput type="date" value={filters.from} max={filters.to || undefined} onChange={e => set('from', e.target.value)} className="mt-1" />
        </label>
        <label className="text-xs text-[color:var(--tx-3)]">{L('To', 'إلى')}
          <GlassInput type="date" value={filters.to} min={filters.from || undefined} onChange={e => set('to', e.target.value)} className="mt-1" />
        </label>
        <label className="text-xs text-[color:var(--tx-3)]">{L('Branch', 'الفرع')}
          <GlassSelect value={filters.branch} onChange={e => set('branch', e.target.value)} className="mt-1">
            <option value="">{L('All branches', 'كل الفروع')}</option>
            {(lk.branches || []).map(b => <option key={b.id} value={b.id}>{pick(lang, b.name, b.name_ar)}{b.is_active ? '' : ` (${L('inactive', 'غير نشط')})`}</option>)}
          </GlassSelect>
        </label>
        <label className="text-xs text-[color:var(--tx-3)]">{L('Department', 'القسم')}
          <GlassSelect value={filters.department} onChange={e => set('department', e.target.value)} className="mt-1">
            <option value="">{L('All departments', 'كل الأقسام')}</option>
            {departments.map(d => <option key={d.id} value={d.id}>{pick(lang, d.name, d.name_ar)}{d.is_active ? '' : ` (${L('inactive', 'غير نشط')})`}</option>)}
          </GlassSelect>
        </label>
      </ListToolbar>
      {lookups.error && <HrError lang={lang} error={{ code: lookups.error }} onRetry={lookups.reload} />}

      <HrError lang={lang} error={error} onRetry={load} />
      {!data && !error && <HrLoading lang={lang} />}

      {data && (
        <>
          {data.employees.total === 0 && (
            <GlassCard pad className="text-sm text-[color:var(--tx-3)]">
              {filters.branch || filters.department
                ? L('No employees match these filters.', 'لا يوجد موظفون يطابقون هذه الفلاتر.')
                : L('No employee records yet. Records added under Employees appear here.', 'لا توجد سجلات موظفين بعد. تظهر هنا السجلات المضافة في صفحة الموظفين.')}
            </GlassCard>
          )}

          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <Kpi label={L('Active (all)', 'النشطون (الكل)')} value={data.employees.active} hint={L('employees + volunteers', 'موظفون + متطوعون')} />
            <Kpi label={L('Active employees', 'الموظفون النشطون')} value={data.active_by_category.employee} />
            <Kpi label={L('Active volunteers', 'المتطوعون النشطون')} value={data.active_by_category.volunteer} />
            <Kpi label={L('Inactive', 'غير النشطين')} value={data.employees.inactive} />
            <Kpi label={L('New hires in range', 'التعيينات في الفترة')} value={data.new_hires} hint={<bdi dir="ltr">{data.from} – {data.to}</bdi>} />
            <Kpi label={L('Leavers in range', 'إنهاء الخدمة في الفترة')} value={data.leavers} hint={L(`Terminated records: ${data.employees.terminated}`, `سجلات منتهية الخدمة: ${data.employees.terminated}`)} />
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <Bars title={L('Active headcount by department', 'عدد النشطين حسب القسم')} caption={L('Count of active employees and volunteers', 'عدد الموظفين والمتطوعين النشطين')}
              empty={L('No active employees.', 'لا يوجد موظفون نشطون.')}
              rows={data.per_department.map(r => ({ key: r.id || 'none', label: r.id ? pick(lang, r.name, r.name_ar) : unassigned, count: r.count }))} />
            <Bars title={L('Active headcount by branch', 'عدد النشطين حسب الفرع')} caption={L('Count of active employees and volunteers', 'عدد الموظفين والمتطوعين النشطين')}
              empty={L('No active employees.', 'لا يوجد موظفون نشطون.')}
              rows={data.per_branch.map(r => ({ key: r.id || 'none', label: r.id ? pick(lang, r.name, r.name_ar) : unassigned, count: r.count }))} />
            <Bars title={L('Gender', 'الجنس')} caption={L('Active employees and volunteers, count', 'الموظفون والمتطوعون النشطون، العدد')}
              empty={L('No active employees.', 'لا يوجد موظفون نشطون.')}
              rows={data.gender.map(r => ({ key: r.gender || 'none', label: r.gender ? enumLabel('gender', r.gender, lang) : L('Not recorded', 'غير مسجل'), count: r.count }))} />
            <Bars title={L('Nationality', 'الجنسية')} caption={L('Active employees and volunteers, count (top 8; the rest grouped)', 'الموظفون والمتطوعون النشطون، العدد (أعلى 8 والباقي مجمّع)')}
              empty={L('No active employees.', 'لا يوجد موظفون نشطون.')}
              rows={(() => {
                const top = data.nationality.slice(0, 8).map(r => ({ key: r.nationality || 'none', label: r.nationality || L('Not recorded', 'غير مسجل'), count: r.count }));
                const rest = data.nationality.slice(8).reduce((s, r) => s + r.count, 0);
                return rest ? [...top, { key: 'other', label: L('Other nationalities', 'جنسيات أخرى'), count: rest }] : top;
              })()} />
          </div>

          <div className="grid gap-3 lg:grid-cols-2">
            <GlassCard pad className="min-w-0">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Expiring soon', 'تنتهي قريباً')}</h2>
              <p className="text-[11px] text-[color:var(--tx-4)]">{L(`Counted from today (${data.as_of}) for active employees; documents include company documents when no branch or department is chosen.`, `محسوبة من اليوم (${data.as_of}) للموظفين النشطين؛ تشمل المستندات مستندات الشركة عند عدم اختيار فرع أو قسم.`)}</p>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-[11px] uppercase text-[color:var(--tx-3)]">
                    <th className="py-1.5 text-start font-semibold">{L('Item', 'البند')}</th>
                    <th className="py-1.5 text-end font-semibold">{L('Expired', 'منتهية')}</th>
                    <th className="py-1.5 text-end font-semibold">{L('≤ 30 days', '≤ 30 يوماً')}</th>
                    <th className="py-1.5 text-end font-semibold">{L('≤ 60 days', '≤ 60 يوماً')}</th>
                    <th className="py-1.5 text-end font-semibold">{L('≤ 90 days', '≤ 90 يوماً')}</th>
                  </tr></thead>
                  <tbody>
                    {[['contracts', L('Contracts', 'العقود')], ['documents', L('Documents', 'المستندات')], ['id_documents', L('Iqama / ID', 'الإقامة / الهوية')], ['passports', L('Passports', 'جوازات السفر')]].map(([key, label]) => (
                      <tr key={key} className="border-t border-[color:var(--bd)]">
                        <td className="py-2">{key === 'documents' && perms.can('hr_documents', 'view') ? <Link className="underline" href="/hr/documents?expiry=30">{label}</Link> : label}</td>
                        <td className={'py-2 text-end tabular-nums ' + (exp[key].expired ? 'font-semibold text-red-600 dark:text-red-300' : '')}>{exp[key].expired}</td>
                        <td className={'py-2 text-end tabular-nums ' + (exp[key].d30 ? 'font-semibold text-amber-700 dark:text-amber-300' : '')}>{exp[key].d30}</td>
                        <td className="py-2 text-end tabular-nums">{exp[key].d60}</td>
                        <td className="py-2 text-end tabular-nums">{exp[key].d90}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </GlassCard>

            <GlassCard pad className="min-w-0">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Basic salary (active)', 'الراتب الأساسي (النشطون)')}</h2>
              {data.restricted && data.restricted.salary ? (
                <p className="mt-2 text-sm text-[color:var(--tx-3)]">{L('Salary figures need the Salary & Bank Details permission.', 'أرقام الرواتب تتطلب صلاحية الرواتب والبيانات البنكية.')}</p>
              ) : (
                <>
                  <p className="text-[11px] text-[color:var(--tx-4)]">{L('Basic salary only: allowances and other payroll components are not recorded yet.', 'الراتب الأساسي فقط: البدلات وبقية مكونات الرواتب غير مسجلة بعد.')}</p>
                  {data.salary.by_currency.length === 0 ? <p className="mt-3 text-sm text-[color:var(--tx-3)]">{L('No salaries recorded.', 'لا توجد رواتب مسجلة.')}</p> : (
                    <div className="mt-3 overflow-x-auto">
                      <table className="w-full text-sm">
                        <thead><tr className="text-[11px] uppercase text-[color:var(--tx-3)]">
                          <th className="py-1.5 text-start font-semibold">{L('Currency', 'العملة')}</th>
                          <th className="py-1.5 text-end font-semibold">{L('People', 'الأفراد')}</th>
                          <th className="py-1.5 text-end font-semibold">{L('Total / month', 'الإجمالي / شهر')}</th>
                          <th className="py-1.5 text-end font-semibold">{L('Average', 'المتوسط')}</th>
                          <th className="py-1.5 text-end font-semibold">{L('Highest', 'الأعلى')}</th>
                          <th className="py-1.5 text-end font-semibold">{L('Lowest', 'الأدنى')}</th>
                        </tr></thead>
                        <tbody>
                          {data.salary.by_currency.map(s => (
                            <tr key={s.currency} className="border-t border-[color:var(--bd)]">
                              <td className="py-2">{s.currency}</td>
                              <td className="py-2 text-end tabular-nums">{s.employees}</td>
                              <td className="py-2 text-end tabular-nums whitespace-nowrap">{money(s.total, lang)}</td>
                              <td className="py-2 text-end tabular-nums whitespace-nowrap">{money(s.average, lang)}</td>
                              <td className="py-2 text-end tabular-nums whitespace-nowrap">{money(s.max, lang)}</td>
                              <td className="py-2 text-end tabular-nums whitespace-nowrap">{money(s.min, lang)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {data.salary.employees_without_salary > 0 && <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L(`${data.salary.employees_without_salary} active people have no salary recorded and are not included.`, `${data.salary.employees_without_salary} من النشطين بلا راتب مسجل وغير مشمولين.`)}</p>}
                </>
              )}
            </GlassCard>
          </div>

          <GlassCard pad>
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Organization (active units, company-wide)', 'الهيكل التنظيمي (الوحدات النشطة، على مستوى الشركة)')}</h2>
            <dl className="mt-3 grid grid-cols-2 gap-3 text-sm sm:grid-cols-3 lg:grid-cols-6">
              {[['branches', L('Branches', 'الفروع')], ['departments', L('Departments', 'الأقسام')], ['sections', L('Sections', 'الشعب')], ['job_titles', L('Job titles', 'المسميات')],
                ['work_locations', L('Work locations', 'مواقع العمل')], ['teams', L('Teams', 'الفرق')]].map(([k, label]) => (
                <div key={k}><dt className="text-xs text-[color:var(--tx-3)]">{label}</dt><dd className="text-lg font-semibold tabular-nums">{data.org[k]}</dd></div>
              ))}
            </dl>
            {perms.can('hr_org_structure', 'view') && <Link href="/hr/org" className="mt-3 inline-block text-sm underline">{L('Open organization structure', 'فتح الهيكل التنظيمي')}</Link>}
          </GlassCard>
        </>
      )}
    </div>
  );
}
