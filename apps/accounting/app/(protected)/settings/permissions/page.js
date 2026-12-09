'use client';

/* Settings -> Accounting Users & Permissions. An administrator picks a user and edits a module x action matrix.
   Each row shows whether it follows the user's role (inherited) or a per-user override; "Use role" drops the
   override. Nothing is saved until Save; Cancel restores the loaded values. The server (app/api/settings/permissions)
   enforces every rule shown here and audits each change. */

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassSelect, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';

const ACTIONS = [
  ['view', 'View', 'عرض'], ['add', 'Add', 'إضافة'], ['edit', 'Edit', 'تعديل'], ['delete', 'Delete', 'حذف'],
  ['post', 'Post / Issue', 'ترحيل / إصدار'], ['reverse', 'Reverse / Void', 'عكس / إلغاء'], ['payment', 'Record payment', 'تسجيل دفعة'],
  ['print', 'Print', 'طباعة'], ['export', 'Export', 'تصدير'], ['manage', 'Manage settings', 'إدارة الإعدادات'],
];
const MODULE_AR = {
  'sales-invoices': 'فواتير المبيعات', purchases: 'فواتير المشتريات', customers: 'العملاء', suppliers: 'الموردون', products: 'المنتجات',
  warehouses: 'المستودعات', inventory: 'المخزون', payments: 'المدفوعات', receipts: 'المقبوضات', journals: 'القيود اليومية',
  accounts: 'دليل الحسابات', 'financial-reports': 'التقارير المالية', vat: 'ضريبة القيمة المضافة', sync: 'مزامنة سمارت لايف', settings: 'الإعدادات',
  dashboard: 'لوحة التحكم', 'account-balances': 'أرصدة الحسابات', 'cost-centers': 'مراكز التكلفة', expenses: 'المصروفات',
  'purchase-requests': 'طلبات الشراء', categories: 'الفئات', users: 'المستخدمون والأدوار',
};
const SOURCE = {
  user_override: ['Override', 'استثناء', 'info'], saved_role: ['Role (saved)', 'الدور (محفوظ)', 'neutral'],
  role_default: ['Role (default)', 'الدور (افتراضي)', 'neutral'], admin: ['Administrator', 'مسؤول', 'success'],
};

export default function PermissionsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [users, setUsers] = useState(null);
  const [userId, setUserId] = useState('');
  const [loaded, setLoaded] = useState(null);   // server response for the selected user
  const [draft, setDraft] = useState({});       // moduleId -> {action: bool} | null (null = use role)
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch('/api/settings/permissions', { credentials: 'same-origin', cache: 'no-store' })
      .then(async r => { const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`); return b; })
      .then(b => setUsers(b.users || []))
      .catch(e => { setUsers([]); setError(e.message); });
  }, []);

  async function load(id) {
    setUserId(id); setLoaded(null); setDraft({}); setError('');
    if (!id) return;
    try {
      const r = await fetch(`/api/settings/permissions?user_id=${encodeURIComponent(id)}`, { credentials: 'same-origin', cache: 'no-store' });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      setLoaded(b);
      setDraft(Object.fromEntries(b.modules.map(m => [m.id, m.override ? { ...m.override } : null])));
    } catch (e) { setError(e.message); }
  }

  const rows = loaded?.modules || [];
  const changed = useMemo(() => rows.filter(m => JSON.stringify(draft[m.id] ?? null) !== JSON.stringify(m.override ?? null)).map(m => m.id), [rows, draft]);
  const editable = !!loaded?.editable;

  function toggle(m, action) {
    setDraft(d => {
      const current = d[m.id] ? { ...d[m.id] } : { ...m.inherited };
      current[action] = !current[action];
      if (action === 'view' && !current.view) for (const [a] of ACTIONS) current[a] = false;   // nothing without View
      if (action !== 'view' && current[action]) current.view = true;
      return { ...d, [m.id]: current };
    });
  }

  async function save() {
    setSaving(true);
    try {
      const overrides = Object.fromEntries(changed.map(id => [id, draft[id] ?? null]));
      const r = await fetch('/api/settings/permissions', {
        method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ user_id: userId, version: loaded.version, overrides }),
      });
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
      toast(L(`Saved ${b.changed} module(s). Applies on the user's next action.`, `تم حفظ ${b.changed} وحدة. يسري عند الإجراء التالي للمستخدم.`), 'success');
      await load(userId);
    } catch (e) { toast(e.message, 'error'); }
    finally { setSaving(false); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Accounting Users & Permissions', 'مستخدمو المحاسبة والصلاحيات')}</h1>
        <Link href="/users"><GlassButton variant="secondary" size="sm">{L('Users & roles', 'المستخدمون والأدوار')}</GlassButton></Link>
      </div>
      <p className="text-xs text-[color:var(--tx-3)]">{L('A user follows their Accounting role unless a module has an override. Administrators always have full access. Access to the application and the role itself are set under Users. Every change is recorded in the audit log.', 'يتبع المستخدم دوره في المحاسبة ما لم يكن للوحدة استثناء. للمسؤولين صلاحية كاملة دائماً. يُحدَّد الوصول إلى التطبيق والدور من صفحة المستخدمين. يُسجَّل كل تغيير في سجل التدقيق.')}</p>

      <GlassCard>
        <label className="flex flex-wrap items-center gap-3 text-sm text-[color:var(--tx-2)]">{L('User', 'المستخدم')}
          <GlassSelect value={userId} onChange={e => load(e.target.value)} disabled={!users}>
            <option value="">{users ? L('Select a user…', 'اختر مستخدماً…') : L('Loading…', 'جارٍ التحميل…')}</option>
            {(users || []).map(u => <option key={u.id} value={u.id}>{u.full_name || u.email} · {u.email} · {u.admin ? L('administrator', 'مسؤول') : u.role}{u.self ? L(' (you)', ' (أنت)') : ''}{u.active ? '' : L(' · inactive', ' · غير نشط')}</option>)}
          </GlassSelect>
        </label>
        {error && <p role="alert" className="mt-3 text-sm text-red-500">{error}</p>}
      </GlassCard>

      {loaded && (
        <GlassCard>
          {loaded.read_only_reason && <p className="mb-3 rounded-xl border border-[color:var(--bd)] p-3 text-sm text-[color:var(--tx-2)]">{L(loaded.read_only_reason, loaded.user.admin ? 'للمسؤولين صلاحية كاملة دائماً.' : 'لا يمكنك تغيير صلاحياتك.')}</p>}
          <div className="overflow-x-auto">
            <table className="w-full min-w-[64rem] text-sm">
              <thead>
                <tr className="border-b border-[color:var(--bd)] text-[11px] uppercase text-[color:var(--tx-3)]">
                  <th className="sticky start-0 bg-[color:var(--bg)] p-2 text-start">{L('Module', 'الوحدة')}</th>
                  {ACTIONS.map(([a, en, ar]) => <th key={a} className="p-2 text-center">{L(en, ar)}</th>)}
                  <th className="p-2 text-start">{L('Source', 'المصدر')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(m => {
                  const values = draft[m.id] || (loaded.user.admin ? m.effective : m.inherited);
                  const isOverride = !!draft[m.id];
                  const src = loaded.user.admin ? SOURCE.admin : isOverride ? SOURCE.user_override : SOURCE[m.source] || SOURCE.role_default;
                  const dirty = changed.includes(m.id);
                  return (
                    <tr key={m.id} className={`border-b border-[color:var(--bd)] ${dirty ? 'bg-[color:var(--pr-soft)]' : ''}`}>
                      <th scope="row" className="sticky start-0 bg-[color:var(--bg)] p-2 text-start font-medium text-[color:var(--tx)]">{L(m.label, MODULE_AR[m.id] || m.label)}</th>
                      {ACTIONS.map(([a, en, ar]) => (
                        <td key={a} className="p-2 text-center">
                          <input type="checkbox" className="h-4 w-4 accent-cyan-600" checked={!!values[a]} disabled={!editable || saving}
                            onChange={() => toggle(m, a)} aria-label={`${L(m.label, MODULE_AR[m.id] || m.label)}: ${L(en, ar)}`} />
                        </td>
                      ))}
                      <td className="whitespace-nowrap p-2">
                        <GlassBadge tone={src[2]}>{L(src[0], src[1])}</GlassBadge>
                        {editable && isOverride && <button type="button" className="ms-2 text-xs underline text-[color:var(--tx-3)]" onClick={() => setDraft(d => ({ ...d, [m.id]: null }))}>{L('Use role', 'اتباع الدور')}</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {editable && (
            <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
              <span className="me-auto text-xs text-[color:var(--tx-3)]">{changed.length ? L(`${changed.length} unsaved change(s)`, `${changed.length} تغييرات غير محفوظة`) : L('No unsaved changes', 'لا توجد تغييرات غير محفوظة')}</span>
              <GlassButton variant="secondary" disabled={!changed.length || saving} onClick={() => setDraft(Object.fromEntries(rows.map(m => [m.id, m.override ? { ...m.override } : null])))}>{L('Cancel', 'إلغاء')}</GlassButton>
              <GlassButton disabled={!changed.length || saving} onClick={save}>{saving ? L('Saving…', 'جارٍ الحفظ…') : L('Save', 'حفظ')}</GlassButton>
            </div>
          )}
        </GlassCard>
      )}
    </div>
  );
}
