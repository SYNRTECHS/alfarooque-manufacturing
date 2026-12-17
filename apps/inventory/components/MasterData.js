'use client';

/* Full-page list and full-page form for a simple master table (brands, units). Not a popup: the list is one page,
   Add and Edit are pages of their own with a link back. Rules and column names live in lib/masterData.js behind
   /api/brands and /api/units; this file only shows what those routes answer.

   States: loading (skeleton), failed (message and Try again), empty, no match for the search. A record in use is
   deactivated, never deleted, and can be reactivated from the Inactive view. */

import { useMemo, useState } from 'react';
import Shell from '@/components/Shell';
import { GlassIcon } from '@/components/GlassIcons';
import { useLanguage } from '@/lib/i18n';
import { useLiveData } from '@/lib/useLiveData';
import { GlassBadge, GlassSkeletonRows, GlassInput, GlassSelect, GlassTextarea, GlassField, GlassToast, GlassButton } from '@/components/glass';
import Pagination from '@/components/Pagination';

/* kind -> route, the keys of its answers, and the one field besides the name. */
export const MASTER_KINDS = {
  brands: {
    api: '/api/brands', path: '/brands', many: 'brands', one: 'brand',
    extra: { key: 'description', label: 'common.description', multiline: true },
    text: { title: 'nav.brands', add: 'brands.addBrand', edit: 'brands.editBrand', empty: 'brands.empty', intro: 'brands.intro', namePlaceholder: 'brands.namePlaceholder' },
  },
  units: {
    api: '/api/units', path: '/units', many: 'units', one: 'unit',
    extra: { key: 'symbol', label: 'units.symbol', placeholder: 'units.symbolPlaceholder' },
    text: { title: 'nav.units', add: 'units.addUnit', edit: 'units.editUnit', empty: 'units.empty', intro: 'units.intro', namePlaceholder: 'units.namePlaceholder' },
  },
};

async function readJson(res) {
  const body = await res.text();
  try { return body ? JSON.parse(body) : {}; } catch (_) { return {}; }
}

export function MasterListPage({ kind }) {
  const cfg = MASTER_KINDS[kind];
  const { t } = useLanguage();
  const [showing, setShowing] = useState('active');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [busyId, setBusyId] = useState(null);
  const [toast, setToast] = useState(null);

  const query = showing === 'all' ? '' : `?active=${showing === 'active'}`;
  const { data, error, refresh } = useLiveData(cfg.api + query, 0);
  const rows = data && Array.isArray(data[cfg.many]) ? data[cfg.many] : null;
  const failed = !rows && (error || (data && data.error));

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    if (!rows) return [];
    if (!needle) return rows;
    return rows.filter(r => [r.name, r[cfg.extra.key]].some(v => v && String(v).toLowerCase().includes(needle)));
  }, [rows, search, cfg.extra.key]);
  const paged = filtered.slice((page - 1) * pageSize, page * pageSize);

  async function setActive(row, active) {
    if (!active && !window.confirm(t('common.confirmDeactivate'))) return;
    setBusyId(row.id);
    try {
      const res = active
        ? await fetch(cfg.api, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ id: row.id, is_active: true }) })
        : await fetch(`${cfg.api}?id=${encodeURIComponent(row.id)}`, { method: 'DELETE', credentials: 'same-origin' });
      const body = await readJson(res);
      if (!res.ok) throw new Error(body.error || t('common.saveFailed'));
      setToast({ kind: 'success', text: active ? t('master.reactivated') : t('common.deactivated') });
      refresh();
    } catch (e) {
      setToast({ kind: 'error', text: e.message || t('common.saveFailed') });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <Shell active={cfg.path}>
      <GlassToast toast={toast} onClose={() => setToast(null)} />
      <p className="text-sm text-[color:var(--tx-3)] mb-4 max-w-3xl">{t(cfg.text.intro)}</p>

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="flex-1 min-w-[12rem] max-w-sm">
          <GlassInput value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder={t('master.search')} aria-label={t('master.search')} />
        </div>
        <GlassSelect value={showing} onChange={e => { setShowing(e.target.value); setPage(1); }} className="w-36" aria-label={t('common.status')}
          options={[{ value: 'active', label: t('master.showActive') }, { value: 'inactive', label: t('master.showInactive') }, { value: 'all', label: t('master.showAll') }]} />
        <a href={`${cfg.path}/new`} className="gbtn gbtn-primary ms-auto"><GlassIcon name="plus" size={16} bare />{t(cfg.text.add)}</a>
      </div>

      <div className="glass-card overflow-hidden">
        {!rows && !failed && <GlassSkeletonRows rows={6} cols={3} />}

        {failed && (
          <div className="py-12 px-4 flex flex-col items-center text-center gap-3" role="alert">
            <div className="text-sm text-[color:var(--tx-2)]">{t('master.loadFailed')}</div>
            <div className="text-xs text-[color:var(--tx-3)]">{typeof failed === 'string' ? failed : ''}</div>
            <GlassButton variant="secondary" onClick={refresh}>{t('master.retry')}</GlassButton>
          </div>
        )}

        {rows && (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b border-[color:var(--bd)] bg-[color:var(--bg-card)]">
                  <tr>
                    <th scope="col" className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.name')}</th>
                    <th scope="col" className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t(cfg.extra.label)}</th>
                    <th scope="col" className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.status')}</th>
                    <th scope="col" className="px-4 py-3"><span className="sr-only">{t('common.edit')}</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[color:var(--bd)]">
                  {filtered.length === 0 && (
                    <tr><td colSpan={4} className="px-4 py-10 text-center text-[color:var(--tx-3)]">
                      {rows.length === 0 ? (showing === 'active' ? t(cfg.text.empty) : t('common.noData')) : t('master.noMatch')}
                    </td></tr>
                  )}
                  {paged.map(row => (
                    <tr key={row.id} className="hover:bg-[color:var(--pr-soft)]">
                      <td className="px-4 py-3 font-medium"><a href={`${cfg.path}/${row.id}`} className="hover:underline">{row.name}</a></td>
                      <td className="px-4 py-3 text-[color:var(--tx-3)] max-w-[28rem]"><span className="block truncate" title={row[cfg.extra.key] || ''}>{row[cfg.extra.key] || '—'}</span></td>
                      <td className="px-4 py-3"><GlassBadge tone={row.is_active ? 'emerald' : 'slate'}>{row.is_active ? t('common.active') : t('common.inactive')}</GlassBadge></td>
                      <td className="px-4 py-3">
                        <div className="flex gap-1 justify-end">
                          <a href={`${cfg.path}/${row.id}`} className="gbtn gbtn-ghost gbtn--icon gbtn--sm" title={t('common.edit')} aria-label={`${t('common.edit')}: ${row.name}`}><GlassIcon name="edit" size={15} bare /></a>
                          {row.is_active
                            ? <button onClick={() => setActive(row, false)} disabled={busyId === row.id} className="gbtn gbtn-ghost gbtn--icon gbtn--sm text-red-500" title={t('common.deactivate')} aria-label={`${t('common.deactivate')}: ${row.name}`}><GlassIcon name="trash" size={15} bare /></button>
                            : <button onClick={() => setActive(row, true)} disabled={busyId === row.id} className="gbtn gbtn-ghost gbtn--sm">{t('master.reactivate')}</button>}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination page={page} pageSize={pageSize} total={filtered.length} onPageChange={setPage} onPageSizeChange={s => { setPageSize(s); setPage(1); }} t={t} />
          </>
        )}
      </div>
    </Shell>
  );
}

function FormFrame({ cfg, title, children }) {
  const { t } = useLanguage();
  return (
    <Shell active={cfg.path}>
      <div className="max-w-2xl">
        <a href={cfg.path} className="inline-flex items-center gap-1 text-sm text-[color:var(--tx-3)] hover:text-[color:var(--tx)] mb-4">
          <span aria-hidden="true" className="rtl:rotate-180">←</span>{t('master.back')}
        </a>
        <div className="glass-card glass-card--pad">
          <h2 className="text-base font-semibold mb-5 text-[color:var(--tx)]">{title}</h2>
          {children}
        </div>
      </div>
    </Shell>
  );
}

/* The form itself. `record` is the row being edited, or null for a new one. */
function MasterForm({ cfg, record }) {
  const { t } = useLanguage();
  const [name, setName] = useState(record ? record.name || '' : '');
  const [extra, setExtra] = useState(record ? record[cfg.extra.key] || '' : '');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');

  async function save(event) {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setProblem('');
    try {
      const payload = { name, [cfg.extra.key]: extra };
      if (record) payload.id = record.id;
      const res = await fetch(cfg.api, { method: record ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(payload) });
      const body = await readJson(res);
      if (!res.ok) throw new Error(body.error || t('common.saveFailed'));
      window.location.href = cfg.path;
    } catch (e) {
      setProblem(e.message || t('common.saveFailed'));
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className="space-y-4" noValidate>
      <GlassField label={t('common.name')} required>
        <GlassInput value={name} onChange={e => setName(e.target.value)} placeholder={t(cfg.text.namePlaceholder)} required maxLength={120} autoFocus />
      </GlassField>
      <GlassField label={t(cfg.extra.label)}>
        {cfg.extra.multiline
          ? <GlassTextarea value={extra} onChange={e => setExtra(e.target.value)} rows={3} maxLength={500} />
          : <GlassInput value={extra} onChange={e => setExtra(e.target.value)} placeholder={cfg.extra.placeholder ? t(cfg.extra.placeholder) : ''} maxLength={20} />}
      </GlassField>
      {record && (
        <div className="text-sm text-[color:var(--tx-3)]">
          {t('common.status')}: <GlassBadge tone={record.is_active ? 'emerald' : 'slate'}>{record.is_active ? t('common.active') : t('common.inactive')}</GlassBadge>
        </div>
      )}
      {problem && <div className="text-sm text-red-600 dark:text-red-400" role="alert">{problem}</div>}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        <a href={cfg.path} className="gbtn gbtn-ghost">{t('common.cancel')}</a>
        <GlassButton type="submit" loading={busy} disabled={busy || !name.trim()}>{busy ? t('common.saving') : t('common.save')}</GlassButton>
      </div>
    </form>
  );
}

export function MasterAddPage({ kind }) {
  const cfg = MASTER_KINDS[kind];
  const { t } = useLanguage();
  return <FormFrame cfg={cfg} title={t(cfg.text.add)}><MasterForm cfg={cfg} record={null} /></FormFrame>;
}

/* The record is read from the list route (these tables are small); the form mounts once it is there. */
export function MasterEditPage({ kind, id }) {
  const cfg = MASTER_KINDS[kind];
  const { t } = useLanguage();
  const { data, error, refresh } = useLiveData(cfg.api, 0);
  const rows = data && Array.isArray(data[cfg.many]) ? data[cfg.many] : null;
  const record = rows ? rows.find(r => String(r.id) === String(id)) || null : null;
  const failed = !rows && (error || (data && data.error));

  return (
    <FormFrame cfg={cfg} title={t(cfg.text.edit)}>
      {!rows && !failed && <GlassSkeletonRows rows={3} cols={1} />}
      {failed && (
        <div className="py-6 flex flex-col items-start gap-3" role="alert">
          <div className="text-sm text-[color:var(--tx-2)]">{t('master.loadFailed')}</div>
          <GlassButton variant="secondary" onClick={refresh}>{t('master.retry')}</GlassButton>
        </div>
      )}
      {rows && !record && <div className="py-6 text-sm text-[color:var(--tx-2)]" role="alert">{t('master.notFound')}</div>}
      {record && <MasterForm cfg={cfg} record={record} />}
    </FormFrame>
  );
}
