'use client';

import { useState, useCallback } from 'react';
import Shell from '@/components/Shell';
import { GlassIcon } from '@/components/GlassIcons';
import { useLanguage } from '@/lib/i18n';
import { useLiveData } from '@/lib/useLiveData';
import { GlassModal, GlassInput, GlassSelect, GlassToast, GlassButton } from '@/components/glass';

export default function SettingsPage() {
  const { t, lang, setLang } = useLanguage();
  const [activeTab, setActiveTab] = useState('users');
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState({});
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);

  const { data: rolesData } = useLiveData('/api/roles', 0);
  const { data: catData, error: catError, mutate: mutateCats } = useLiveData('/api/categories?active=true', 0);
  const { data: unitData, error: unitError, mutate: mutateUnits } = useLiveData('/api/units?active=true', 0);
  const { data: brandData, error: brandError, mutate: mutateBrands } = useLiveData('/api/brands?active=true', 0);

  /* Loading, failed (with Try again), empty: a failed or unfinished request never shows as "no data". */
  function stateRow(data, error, retry, count, colSpan) {
    if (error) return (
      <tr><td colSpan={colSpan} className="px-4 py-8 text-center" role="alert">
        <div className="text-sm text-[color:var(--tx-2)]">{t('master.loadFailed')}</div>
        <GlassButton variant="secondary" className="mt-3" onClick={retry}>{t('master.retry')}</GlassButton>
      </td></tr>
    );
    if (!data) return <tr><td colSpan={colSpan} className="px-4 py-8 text-center text-[color:var(--tx-3)]" aria-busy="true">{t('common.loading')}</td></tr>;
    if (count === 0) return <tr><td colSpan={colSpan} className="px-4 py-8 text-center text-[color:var(--tx-3)]">{t('common.noData')}</td></tr>;
    return null;
  }

  const myRole = rolesData?.my_role || 'readonly';
  const categories = catData?.categories || [];
  const units = unitData?.units || [];
  const brands = brandData?.brands || [];

  const saveItem = useCallback(async (endpoint, mutateFn) => {
    setBusy(true);
    try {
      const method = form.id ? 'PUT' : 'POST';
      /* The master routes take the id in the body (PUT) and in the query (DELETE); /api/<kind>/<id> does not exist. */
      const url = endpoint;
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ id: form.id, name: form.name, description: form.description, symbol: form.symbol }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('common.saveFailed'));
      setToast({ kind: 'success', text: form.id ? t('common.updated') : t('common.created') });
      setModal(null); setForm({});
      mutateFn();
    } catch (e) {
      setToast({ kind: 'error', text: e.message });
    } finally { setBusy(false); }
  }, [form, t]);

  const deleteItem = useCallback(async (endpoint, id, mutateFn) => {
    if (!confirm(t('common.confirmDelete'))) return;
    setBusy(true);
    try {
      const res = await fetch(`${endpoint}?id=${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || t('common.saveFailed'));
      setToast({ kind: 'success', text: t('common.deleted') });
      mutateFn();
    } catch (e) {
      setToast({ kind: 'error', text: e.message });
    } finally { setBusy(false); }
  }, [t]);

  const tabs = [
    { key: 'users', label: t('settings.userRoles') },
    { key: 'categories', label: t('nav.categories') },
    { key: 'units', label: t('nav.units') },
    { key: 'brands', label: t('nav.brands') },
    { key: 'general', label: t('settings.general') },
  ];

  return (
    <Shell active="/settings">
      <GlassToast toast={toast} onClose={() => setToast(null)} />

      <div className="flex gap-1 p-1 glass-card rounded-lg mb-6 w-fit">
        {tabs.map(tab => (
          <button key={tab.key} onClick={() => setActiveTab(tab.key)}
            className={`px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${activeTab === tab.key ? 'bg-[color:var(--pr)] text-white' : 'text-[color:var(--tx-3)] hover:text-[color:var(--tx)]'}`}>
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'users' && (
        /* This tab used to edit inv_user_roles. Access is decided by the shared permission tables (app_permissions and
           role permissions) on the Users page; nothing reads inv_user_roles any more, and the old table here could not
           be saved (it sent `role`, the route expects `inv_role`). It now points to the page that works. */
        <div className="glass-card glass-card--pad max-w-xl">
          <div className="text-sm font-semibold mb-2">{t('settings.userRoles')}</div>
          <p className="text-sm text-[color:var(--tx-3)] mb-4">{t('settings.usersMoved')}</p>
          <a href="/users" className="gbtn gbtn-primary">{t('settings.openUsers')}</a>
        </div>
      )}

      {activeTab === 'categories' && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button onClick={() => { setForm({}); setModal('category'); }} className="gbtn gbtn-primary">
              <GlassIcon name="plus" size={16} bare />{t('categories.addCategory')}
            </button>
          </div>
          <div className="glass-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-[color:var(--bd)] bg-[color:var(--bg-card)]">
                  <tr>
                    <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.name')}</th>
                    <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.description')}</th>
                    <th className="px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[color:var(--bd)]">
                  {stateRow(catData, catError, mutateCats, categories.length, 3)}
                  {categories.map(c => (
                    <tr key={c.id} className="hover:bg-[color:var(--pr-soft)] transition-colors">
                      <td className="px-4 py-3 font-medium">{c.name}</td>
                      <td className="px-4 py-3 text-[color:var(--tx-3)]">{c.description || '—'}</td>
                      <td className="px-4 py-3">
                        <div className="flex gap-1 justify-end">
                          <button onClick={() => { setForm(c); setModal('category'); }} className="gbtn gbtn-ghost gbtn--sm gbtn--icon"><GlassIcon name="edit" size={14} bare /></button>
                          <button onClick={() => deleteItem('/api/categories', c.id, mutateCats)} className="gbtn gbtn-ghost gbtn--sm gbtn--icon text-red-500"><GlassIcon name="trash" size={14} bare /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'units' && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button onClick={() => { setForm({}); setModal('unit'); }} className="gbtn gbtn-primary">
              <GlassIcon name="plus" size={16} bare />{t('units.addUnit')}
            </button>
          </div>
          <div className="glass-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-[color:var(--bd)] bg-[color:var(--bg-card)]">
                  <tr>
                    <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.name')}</th>
                    <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('units.symbol')}</th>
                    <th className="px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[color:var(--bd)]">
                  {stateRow(unitData, unitError, mutateUnits, units.length, 3)}
                  {units.map(u => (
                    <tr key={u.id} className="hover:bg-[color:var(--pr-soft)] transition-colors">
                      <td className="px-4 py-3 font-medium">{u.name}</td>
                      <td className="px-4 py-3 text-[color:var(--tx-3)]">{u.symbol || '—'}</td>
                      <td className="px-4 py-3">
                        <div className="flex gap-1 justify-end">
                          <button onClick={() => { setForm(u); setModal('unit'); }} className="gbtn gbtn-ghost gbtn--sm gbtn--icon"><GlassIcon name="edit" size={14} bare /></button>
                          <button onClick={() => deleteItem('/api/units', u.id, mutateUnits)} className="gbtn gbtn-ghost gbtn--sm gbtn--icon text-red-500"><GlassIcon name="trash" size={14} bare /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'brands' && (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button onClick={() => { setForm({}); setModal('brand'); }} className="gbtn gbtn-primary">
              <GlassIcon name="plus" size={16} bare />{t('brands.addBrand')}
            </button>
          </div>
          <div className="glass-card overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-[color:var(--bd)] bg-[color:var(--bg-card)]">
                  <tr>
                    <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.name')}</th>
                    <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.description')}</th>
                    <th className="px-4 py-3"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[color:var(--bd)]">
                  {stateRow(brandData, brandError, mutateBrands, brands.length, 3)}
                  {brands.map(b => (
                    <tr key={b.id} className="hover:bg-[color:var(--pr-soft)] transition-colors">
                      <td className="px-4 py-3 font-medium">{b.name}</td>
                      <td className="px-4 py-3 text-[color:var(--tx-3)]">{b.description || '—'}</td>
                      <td className="px-4 py-3">
                        <div className="flex gap-1 justify-end">
                          <button onClick={() => { setForm(b); setModal('brand'); }} className="gbtn gbtn-ghost gbtn--sm gbtn--icon"><GlassIcon name="edit" size={14} bare /></button>
                          <button onClick={() => deleteItem('/api/brands', b.id, mutateBrands)} className="gbtn gbtn-ghost gbtn--sm gbtn--icon text-red-500"><GlassIcon name="trash" size={14} bare /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {activeTab === 'general' && (
        <div className="max-w-md space-y-6">
          <div className="glass-card glass-card--pad">
            <div className="text-sm font-semibold mb-4">{t('settings.language')}</div>
            <GlassSelect
              value={lang}
              onChange={e => setLang(e.target.value)}
              options={[{ value: 'en', label: 'English' }, { value: 'ar', label: 'العربية' }]}
            />
          </div>
          <div className="glass-card glass-card--pad">
            <div className="text-sm font-semibold mb-2">{t('settings.appInfo')}</div>
            <div className="space-y-1 text-sm text-[color:var(--tx-3)]">
              <div className="flex justify-between"><span>{t('settings.appName')}</span><span className="text-[color:var(--tx)]">AL FAROOQUE Inventory</span></div>
              <div className="flex justify-between"><span>{t('settings.version')}</span><span className="text-[color:var(--tx)]">1.0.0</span></div>
              <div className="flex justify-between"><span>{t('settings.yourRole')}</span><span className="text-[color:var(--pr)] font-medium">{myRole}</span></div>
            </div>
          </div>
        </div>
      )}

      {modal === 'category' && (
        <GlassModal title={form.id ? t('common.edit') : t('categories.addCategory')} onClose={() => { setModal(null); setForm({}); }}>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.name')} *</label>
              <GlassInput value={form.name || ''} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            </div>
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.description')}</label>
              <GlassInput value={form.description || ''} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button onClick={() => { setModal(null); setForm({}); }} className="gbtn gbtn-ghost">{t('common.cancel')}</button>
            <button onClick={() => saveItem('/api/categories', mutateCats)} disabled={busy || !form.name} className="gbtn gbtn-primary">{busy ? t('common.saving') : t('common.save')}</button>
          </div>
        </GlassModal>
      )}

      {modal === 'unit' && (
        <GlassModal title={form.id ? t('common.edit') : t('units.addUnit')} onClose={() => { setModal(null); setForm({}); }}>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.name')} *</label>
              <GlassInput value={form.name || ''} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            </div>
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('units.symbol')}</label>
              <GlassInput value={form.symbol || ''} onChange={e => setForm(f => ({ ...f, symbol: e.target.value }))} placeholder="kg, pcs, m²" />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button onClick={() => { setModal(null); setForm({}); }} className="gbtn gbtn-ghost">{t('common.cancel')}</button>
            <button onClick={() => saveItem('/api/units', mutateUnits)} disabled={busy || !form.name} className="gbtn gbtn-primary">{busy ? t('common.saving') : t('common.save')}</button>
          </div>
        </GlassModal>
      )}

      {modal === 'brand' && (
        <GlassModal title={form.id ? t('common.edit') : t('brands.addBrand')} onClose={() => { setModal(null); setForm({}); }}>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.name')} *</label>
              <GlassInput value={form.name || ''} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            </div>
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.description')}</label>
              <GlassInput value={form.description || ''} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
            </div>
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button onClick={() => { setModal(null); setForm({}); }} className="gbtn gbtn-ghost">{t('common.cancel')}</button>
            <button onClick={() => saveItem('/api/brands', mutateBrands)} disabled={busy || !form.name} className="gbtn gbtn-primary">{busy ? t('common.saving') : t('common.save')}</button>
          </div>
        </GlassModal>
      )}
    </Shell>
  );
}
