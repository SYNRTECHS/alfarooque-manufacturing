'use client';

/* Organization structure (/hr/org): branches, departments (in a branch), sections (in a department), job titles, work
   locations and teams (with members). List, add, edit, activate and deactivate; nothing is deleted. Deactivating is
   refused by the database while active employees or active units still belong to the unit. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassModal, GlassField, GlassTabs, GlassBadge, GlassTh, GlassTd, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import EmployeePicker from './EmployeePicker';
import { apiJson, useHrPermissions, useLookups, invalidateLookups, HrLoading, HrError, HrNoAccess, StatusBadge, enumLabel, pick, errorText, fieldErrorText, fieldErrorsOf, ORG_KINDS, ORG_PARENT } from './hrUi';

const PARENT_KIND = { department: 'branch', section: 'department', team: 'department' };
const LOOKUP_KEY = { branch: 'branches', department: 'departments' };

function UnitModal({ lang, kind, unit, parents, onClose, onSaved }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const parentKey = ORG_PARENT[kind];
  const [form, setForm] = useState({ name: unit ? unit.name : '', name_ar: unit ? unit.name_ar || '' : '', code: unit ? unit.code || '' : '', parent: unit && parentKey ? unit[parentKey] || '' : '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const errors = fieldErrorsOf(error);
  async function save(e) {
    e.preventDefault();
    setBusy(true); setError(null);
    const body = { name: form.name, name_ar: form.name_ar, code: form.code, ...(parentKey ? { [parentKey]: form.parent || null } : {}) };
    try {
      if (unit) await apiJson(`/api/hr/org/${kind}/${unit.id}`, { method: 'PATCH', body: { ...body, updated_at: unit.updated_at } });
      else await apiJson(`/api/hr/org/${kind}`, { method: 'POST', body });
      toast(L('Saved.', 'تم الحفظ.'), 'success');
      onSaved();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  const err = k => errors[k] && <span role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-300">{fieldErrorText(errors[k], lang)}</span>;
  return (
    <GlassModal title={`${unit ? L('Change', 'تعديل') : L('New', 'جديد')}: ${enumLabel('org_kind_one', kind, lang)}`} onClose={onClose}>
      <form onSubmit={save} className="space-y-3">
        {error && <HrError lang={lang} error={error} />}
        <GlassField label={L('Name (English)', 'الاسم (بالإنجليزية)')} required><GlassInput required maxLength={200} value={form.name} onChange={e => setForm(x => ({ ...x, name: e.target.value }))} />{err('name')}</GlassField>
        <GlassField label={L('Name (Arabic)', 'الاسم (بالعربية)')}><GlassInput dir="rtl" maxLength={200} value={form.name_ar} onChange={e => setForm(x => ({ ...x, name_ar: e.target.value }))} />{err('name_ar')}</GlassField>
        <GlassField label={L('Code (optional, unique)', 'الرمز (اختياري، فريد)')}><GlassInput dir="ltr" maxLength={40} value={form.code} onChange={e => setForm(x => ({ ...x, code: e.target.value }))} />{err('code')}</GlassField>
        {parentKey && (
          <GlassField label={enumLabel('org_kind_one', PARENT_KIND[kind], lang)} required={kind === 'section'}>
            <GlassSelect value={form.parent} required={kind === 'section'} onChange={e => setForm(x => ({ ...x, parent: e.target.value }))}>
              <option value="">{kind === 'section' ? L('Choose…', 'اختر…') : L('None', 'بدون')}</option>
              {parents.filter(p => p.is_active || p.id === form.parent).map(p => <option key={p.id} value={p.id}>{pick(lang, p.name, p.name_ar)}{p.is_active ? '' : ` (${L('inactive', 'غير نشط')})`}</option>)}
            </GlassSelect>{err(parentKey)}
          </GlassField>
        )}
        <div className="flex justify-end gap-2">
          <GlassButton variant="secondary" onClick={onClose}>{L('Cancel', 'إلغاء')}</GlassButton>
          <GlassButton type="submit" loading={busy}>{L('Save unit', 'حفظ الوحدة')}</GlassButton>
        </div>
      </form>
    </GlassModal>
  );
}

function MembersModal({ lang, team, canPick, onClose, onSaved }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [members, setMembers] = useState(() => (team.members || []).map(m => ({ employee_id: m.employee_id, role: m.role, label: pick(lang, m.full_name, m.full_name_ar), number: m.employee_number, status: m.status })));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function save() {
    setBusy(true); setError(null);
    try {
      await apiJson(`/api/hr/org/team/${team.id}/members`, { method: 'PUT', body: { members: members.map(m => ({ employee_id: m.employee_id, role: m.role })) } });
      toast(L('Team members saved.', 'تم حفظ أعضاء الفريق.'), 'success');
      onSaved();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }
  return (
    <GlassModal title={`${L('Members', 'الأعضاء')}: ${pick(lang, team.name, team.name_ar)}`} onClose={onClose} wide>
      <div className="space-y-3">
        {error && <HrError lang={lang} error={error} />}
        {members.length === 0 ? <p className="text-sm text-[color:var(--tx-3)]">{L('No members yet.', 'لا يوجد أعضاء بعد.')}</p> : (
          <ul className="divide-y divide-[color:var(--bd)] rounded-xl border border-[color:var(--bd)]">
            {members.map(m => (
              <li key={m.employee_id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                <span className="min-w-0">{m.label} <span className="text-xs text-[color:var(--tx-3)]"><bdi dir="ltr">{m.number}</bdi></span>{m.status && m.status !== 'active' && <span className="ms-1 text-xs text-[color:var(--tx-4)]">({enumLabel('status', m.status, lang)})</span>}</span>
                <span className="flex items-center gap-2">
                  <label className="flex items-center gap-1.5 text-xs">
                    <input type="radio" name="team-lead" checked={m.role === 'lead'} onChange={() => setMembers(list => list.map(x => ({ ...x, role: x.employee_id === m.employee_id ? 'lead' : 'member' })))} />
                    {L('Lead', 'قائد')}
                  </label>
                  <GlassButton variant="minimal" size="sm" onClick={() => setMembers(list => list.filter(x => x.employee_id !== m.employee_id))} aria-label={`${L('Take off the team', 'إخراج من الفريق')} — ${m.label}`}>×</GlassButton>
                </span>
              </li>
            ))}
          </ul>
        )}
        {members.some(m => m.role === 'lead') && <GlassButton variant="minimal" size="sm" onClick={() => setMembers(list => list.map(x => ({ ...x, role: 'member' })))}>{L('No lead', 'بدون قائد')}</GlassButton>}
        {canPick ? (
          <GlassField label={L('Put an employee on the team', 'ضم موظف إلى الفريق')}>
            <EmployeePicker lang={lang} exclude={members.map(m => m.employee_id)} onChange={r => r && setMembers(list => [...list, { employee_id: r.id, role: 'member', label: pick(lang, r.full_name, r.full_name_ar), number: r.employee_number, status: r.status }])} />
          </GlassField>
        ) : <p className="text-xs text-[color:var(--tx-3)]">{L('Choosing people needs View on Employees.', 'اختيار الأشخاص يتطلب صلاحية عرض الموظفين.')}</p>}
        <div className="flex justify-end gap-2">
          <GlassButton variant="secondary" onClick={onClose}>{L('Cancel', 'إلغاء')}</GlassButton>
          <GlassButton loading={busy} onClick={save}>{L('Save members', 'حفظ الأعضاء')}</GlassButton>
        </div>
      </div>
    </GlassModal>
  );
}

export default function OrgStructure() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perms = useHrPermissions();
  const lookups = useLookups();
  const [kind, setKind] = useState('branch');
  const [showInactive, setShowInactive] = useState(false);
  const [units, setUnits] = useState(null);
  const [error, setError] = useState(null);
  const [modal, setModal] = useState(null);
  const [busyId, setBusyId] = useState('');
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null); setUnits(null);
    try {
      const body = await apiJson(`/api/hr/org/${kind}`);
      if (mine === seq.current) setUnits(body.units || []);
    } catch (e) { if (mine === seq.current) setError(e); }
  }, [kind]);
  useEffect(() => { if (perms.loaded && perms.can('hr_org_structure', 'view')) load(); }, [load, perms.loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  function refresh() { invalidateLookups(); lookups.reload(); load(); }

  async function toggle(unit) {
    setBusyId(unit.id);
    try {
      await apiJson(`/api/hr/org/${kind}/${unit.id}?action=${unit.is_active ? 'deactivate' : 'activate'}`, { method: 'PATCH', body: { updated_at: unit.updated_at } });
      toast(unit.is_active ? L('Deactivated.', 'تم الإيقاف.') : L('Activated.', 'تم التفعيل.'), 'success');
      refresh();
    } catch (e) { toast(errorText(e, lang), 'error'); } finally { setBusyId(''); }
  }

  if (!perms.loaded) return <HrLoading lang={lang} />;
  if (perms.error) return <HrError lang={lang} error={{ code: 'UNAVAILABLE', message: 'Could not load your permissions.' }} onRetry={perms.reload} />;
  if (!perms.can('hr_org_structure', 'view')) return <HrNoAccess lang={lang} what={L('the organization structure', 'الهيكل التنظيمي')} />;

  const parentList = PARENT_KIND[kind] ? ((lookups.data || {})[LOOKUP_KEY[PARENT_KIND[kind]]] || []) : [];
  const shown = (units || []).filter(u => showInactive || u.is_active);
  const canAdd = perms.can('hr_org_structure', 'add');
  const canEdit = perms.can('hr_org_structure', 'edit');
  const canToggle = perms.can('hr_org_structure', 'delete');
  const countLabel = kind === 'team' ? L('Members', 'الأعضاء') : L('Active people', 'النشطون');
  const countOf = u => (kind === 'team' ? (u.members || []).length : Number(u.active_employees) || 0);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Organization structure', 'الهيكل التنظيمي')}</h1>
          <p className="mt-1 max-w-2xl text-sm text-[color:var(--tx-3)]">{L('Units are deactivated, never deleted, so past records keep their names.', 'توقف الوحدات ولا تحذف، لتبقى أسماؤها في السجلات السابقة.')}</p>
        </div>
        {canAdd && <GlassButton onClick={() => setModal({ type: 'unit', unit: null })}>{L('Add', 'إضافة')} {enumLabel('org_kind_one', kind, lang)}</GlassButton>}
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="max-w-full overflow-x-auto">
          <GlassTabs items={ORG_KINDS.map(k => ({ value: k, label: enumLabel('org_kind', k, lang) }))} value={kind} onChange={k => { setKind(k); setModal(null); }} />
        </div>
        <label className="flex items-center gap-2 text-sm text-[color:var(--tx-2)]">
          <input type="checkbox" checked={showInactive} onChange={e => setShowInactive(e.target.checked)} />{L('Show inactive', 'عرض غير النشطة')}
        </label>
      </div>

      <HrError lang={lang} error={error} onRetry={load} />
      {!error && (
        <GlassCard>
          {units === null && <HrLoading lang={lang} />}
          {units && shown.length === 0 && <p className="px-4 py-10 text-center text-sm text-[color:var(--tx-3)]">{(units.length ? L('No active units of this kind. Tick “Show inactive” to see the others.', 'لا توجد وحدات نشطة من هذا النوع. اختر "عرض غير النشطة" لرؤية البقية.') : L('Nothing recorded yet.', 'لا يوجد شيء مسجل بعد.'))}</p>}
          {shown.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr>
                  <GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Code', 'الرمز')}</GlassTh>
                  {PARENT_KIND[kind] && <GlassTh>{enumLabel('org_kind_one', PARENT_KIND[kind], lang)}</GlassTh>}
                  <GlassTh className="text-end">{countLabel}</GlassTh><GlassTh>{L('Status', 'الحالة')}</GlassTh>
                  <GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                </tr></thead>
                <tbody>
                  {shown.map(u => (
                    <tr key={u.id} className="hover:bg-[color:var(--pr-soft)]">
                      <GlassTd className="max-w-72 !whitespace-normal break-words"><span className="font-medium">{pick(lang, u.name, u.name_ar)}</span>
                        {u.name && u.name_ar && <span className="block text-xs text-[color:var(--tx-3)]">{lang === 'ar' ? u.name : u.name_ar}</span>}</GlassTd>
                      <GlassTd><bdi dir="ltr">{u.code || '—'}</bdi></GlassTd>
                      {PARENT_KIND[kind] && <GlassTd>{pick(lang, u.parent_name, u.parent_name_ar) || '—'}</GlassTd>}
                      <GlassTd className="text-end tabular-nums">{countOf(u)}</GlassTd>
                      <GlassTd><StatusBadge status={u.is_active ? 'active' : 'inactive'} lang={lang} /></GlassTd>
                      <GlassTd>
                        <div className="flex flex-wrap gap-1.5">
                          {canEdit && <GlassButton variant="secondary" size="sm" onClick={() => setModal({ type: 'unit', unit: u })} aria-label={`${L('Edit', 'تعديل')} — ${u.name}`}>{L('Edit', 'تعديل')}</GlassButton>}
                          {kind === 'team' && canEdit && <GlassButton variant="secondary" size="sm" onClick={() => setModal({ type: 'members', unit: u })}>{L('Members', 'الأعضاء')}</GlassButton>}
                          {canToggle && <GlassButton variant={u.is_active ? 'danger' : 'secondary'} size="sm" disabled={busyId === u.id} onClick={() => toggle(u)}
                            aria-label={`${u.is_active ? L('Deactivate', 'إيقاف') : L('Activate', 'تفعيل')} — ${u.name}`}>{u.is_active ? L('Deactivate', 'إيقاف') : L('Activate', 'تفعيل')}</GlassButton>}
                        </div>
                      </GlassTd>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {kind === 'team' && shown.some(u => (u.members || []).length) && (
            <div className="border-t border-[color:var(--bd)] p-4 text-xs text-[color:var(--tx-3)]">
              {shown.filter(u => (u.members || []).length).map(u => (
                <p key={u.id}><span className="font-medium text-[color:var(--tx-2)]">{pick(lang, u.name, u.name_ar)}:</span> {u.members.map(m => `${pick(lang, m.full_name, m.full_name_ar)}${m.role === 'lead' ? ` (${L('lead', 'قائد')})` : ''}`).join(lang === 'ar' ? '، ' : ', ')}</p>
              ))}
            </div>
          )}
        </GlassCard>
      )}

      {modal && modal.type === 'unit' && <UnitModal lang={lang} kind={kind} unit={modal.unit} parents={parentList} onClose={() => setModal(null)} onSaved={() => { setModal(null); refresh(); }} />}
      {modal && modal.type === 'members' && <MembersModal lang={lang} team={modal.unit} canPick={perms.can('hr_employees', 'view')} onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />}
    </div>
  );
}
