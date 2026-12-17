'use client';

import { useState, useCallback, useEffect } from 'react';
import Shell from '@/components/Shell';
import { GlassIcon } from '@/components/GlassIcons';
import { useLanguage } from '@/lib/i18n';
import { useLiveData } from '@/lib/useLiveData';
import { GlassModal, GlassInput, GlassSelect, GlassTextarea, GlassToast, GlassButton } from '@/components/glass';
import Pagination from '@/components/Pagination';

export default function CategoriesPage() {
  const { t, lang } = useLanguage();
  const [modal, setModal] = useState(null);
  const [activeTab, setActiveTab] = useState('categories');
  const [form, setForm] = useState({});
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [reportBusy, setReportBusy] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  /* Delete deactivates (a row in use cannot be removed). 'inactive' lists the deactivated rows so they can be
     brought back. */
  const [showing, setShowing] = useState('active');
  const activeQuery = `?active=${showing === 'active'}`;

  /* Each tab is its own list — resetting to page 1 on tab switch avoids
     landing on an out-of-range page carried over from a different tab. */
  useEffect(() => { setPage(1); }, [activeTab]);

  const { data: catData, error: catError, mutate: mutateCats } = useLiveData('/api/categories' + activeQuery, 0);
  const { data: subData, error: subError, mutate: mutateSubs } = useLiveData('/api/subcategories' + activeQuery, 0);
  const { data: unitData, error: unitError, mutate: mutateUnits } = useLiveData('/api/units' + activeQuery, 0);

  /* Loading, failed (with Try again), empty: a failed or unfinished request never shows as "no data". */
  function stateRow(data, error, retry, count, colSpan) {
    if (error) return (
      <tr><td colSpan={colSpan} className="px-4 py-8 text-center" role="alert">
        <div className="text-sm text-[color:var(--tx-2)]">{t('master.loadFailed')}</div>
        <GlassButton variant="secondary" className="mt-3" onClick={retry}>{t('master.retry')}</GlassButton>
      </td></tr>
    );
    if (!data) return <tr><td colSpan={colSpan} className="px-4 py-8 text-center text-[color:var(--tx-3)]" aria-busy="true">{t('categories.loading')}</td></tr>;
    if (count === 0) return <tr><td colSpan={colSpan} className="px-4 py-8 text-center text-[color:var(--tx-3)]">{t('common.noData')}</td></tr>;
    return null;
  }

  const categories = catData?.categories || [];
  const subcategories = subData?.subcategories || [];
  const units = unitData?.units || [];

  const catOptions = [{ value: '', label: t('common.selectCategory') }, ...categories.map(c => ({ value: c.id, label: c.name }))];

  async function runReport(action) {
    setReportBusy(action);
    try {
      const { exportReportPdf } = await import('@/lib/reportPdf');
      const cfg = activeTab === 'categories'
        ? { title: t('cats.categoriesTab'), columns: [{ key: 'name', header: t('common.name') }, { key: 'description', header: t('common.description') }],
            rows: categories.map(c => ({ name: c.name || '—', description: c.description || '—' })), fileName: 'categories-report.pdf' }
        : activeTab === 'subcategories'
        ? { title: t('cats.subcategoriesTab'), columns: [{ key: 'name', header: t('common.name') }, { key: 'category', header: t('common.category') }, { key: 'description', header: t('common.description') }],
            rows: subcategories.map(s => ({ name: s.name || '—', category: s.inv_categories?.name || '—', description: s.description || '—' })), fileName: 'subcategories-report.pdf' }
        : { title: t('cats.unitsTab'), columns: [{ key: 'name', header: t('common.name') }, { key: 'symbol', header: t('units.symbol') }],
            rows: units.map(u => ({ name: u.name || '—', symbol: u.symbol || '—' })), fileName: 'units-report.pdf' };
      await exportReportPdf({ ...cfg, lang, action });
    } catch (e) { setToast({ kind: 'error', text: e.message || 'Could not generate report.' }); }
    finally { setReportBusy(''); }
  }

  const activeRows = activeTab === 'categories' ? categories : activeTab === 'subcategories' ? subcategories : units;
  const pagedRows = activeRows.slice((page - 1) * pageSize, page * pageSize);

  function open(type, item = {}) { setForm({ _type: type, ...item }); setModal(type); }
  function closeModal() { setModal(null); setForm({}); }

  const save = useCallback(async () => {
    setBusy(true);
    try {
      const { _type, id } = form;
      const payload = { name: form.name };
      if (_type === 'category') payload.description = form.description || '';
      if (_type === 'subcategory') { payload.description = form.description || ''; payload.category_id = form.category_id; }
      if (_type === 'unit') payload.symbol = form.symbol || '';
      const isEdit = !!id;
      let url, method;
      if (_type === 'category') {
        url = isEdit ? '/api/categories' : '/api/categories';
        method = isEdit ? 'PUT' : 'POST';
        if (isEdit) payload.id = id;
      } else if (_type === 'subcategory') {
        url = '/api/subcategories';
        method = isEdit ? 'PUT' : 'POST';
        if (isEdit) payload.id = id;
      } else {
        url = '/api/units';
        method = isEdit ? 'PUT' : 'POST';
        if (isEdit) payload.id = id;
      }
      const res = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(payload) });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || t('common.saveFailed'));
      setToast({ kind: 'success', text: isEdit ? t('common.updated') : t('common.created') });
      closeModal();
      mutateCats(); mutateSubs(); mutateUnits();
    } catch (e) {
      setToast({ kind: 'error', text: e.message });
    } finally {
      setBusy(false);
    }
  }, [form, mutateCats, mutateSubs, mutateUnits, t]);

  const deleteItem = useCallback(async (type, id) => {
    if (!confirm(t('common.confirmDeactivate'))) return;
    const url = type === 'category' ? `/api/categories?id=${id}` : type === 'subcategory' ? `/api/subcategories?id=${id}` : `/api/units?id=${id}`;
    const res = await fetch(url, { method: 'DELETE', credentials: 'same-origin' });
    if (res.ok) { setToast({ kind: 'success', text: t('common.deactivated') }); mutateCats(); mutateSubs(); mutateUnits(); }
    else { const d = await res.json().catch(() => ({})); setToast({ kind: 'error', text: d.error || t('common.saveFailed') }); }
  }, [mutateCats, mutateSubs, mutateUnits, t]);

  const reactivate = useCallback(async (type, id) => {
    const url = type === 'category' ? '/api/categories' : type === 'subcategory' ? '/api/subcategories' : '/api/units';
    const res = await fetch(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ id, is_active: true }) });
    if (res.ok) { setToast({ kind: 'success', text: t('master.reactivated') }); mutateCats(); mutateSubs(); mutateUnits(); }
    else { const d = await res.json().catch(() => ({})); setToast({ kind: 'error', text: d.error || t('common.saveFailed') }); }
  }, [mutateCats, mutateSubs, mutateUnits, t]);

  return (
    <Shell active="/categories">
      <GlassToast toast={toast} onClose={() => setToast(null)} />
      <div className="gtabs grid grid-cols-3 max-w-xs mb-6">
        {['categories', 'subcategories', 'units'].map(tab => (
          <button key={tab} onClick={() => setActiveTab(tab)} className={'gtab' + (activeTab === tab ? ' active' : '')}>
            {tab === 'categories' ? t('cats.categoriesTab') : tab === 'subcategories' ? t('cats.subcategoriesTab') : t('cats.unitsTab')}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap justify-end items-center gap-2 mb-4">
        <label className="flex items-center gap-2 text-sm text-[color:var(--tx-3)] me-auto">
          <span>{t('common.status')}</span>
          <GlassSelect value={showing} onChange={e => { setShowing(e.target.value); setPage(1); }} className="w-36"
            options={[{ value: 'active', label: t('common.active') }, { value: 'inactive', label: t('common.inactive') }]} />
        </label>
        <GlassButton variant="secondary" onClick={() => runReport('print')} disabled={!activeRows.length || !!reportBusy}>{reportBusy === 'print' ? '…' : t('materials.print')}</GlassButton>
        <GlassButton variant="secondary" onClick={() => runReport('save')} disabled={!activeRows.length || !!reportBusy}>{reportBusy === 'save' ? '…' : t('materials.downloadPdf')}</GlassButton>
      </div>

      {activeTab === 'categories' && (
        <>
          <div className="flex justify-end mb-4">
            <button onClick={() => open('category')} className="gbtn gbtn-primary"><GlassIcon name="plus" size={16} bare />{t('cats.addCategory')}</button>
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
                {pagedRows.map(c => (
                  <tr key={c.id} className="hover:bg-[color:var(--pr-soft)]">
                    <td className="px-4 py-3 font-medium">{c.name}</td>
                    <td className="px-4 py-3 text-[color:var(--tx-3)]">{c.description || '—'}</td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1 justify-end">
                        <button onClick={() => open('category', c)} className="gbtn gbtn-ghost gbtn--icon gbtn--sm"><GlassIcon name="edit" size={15} bare /></button>
                        {showing === 'active'
                          ? <button onClick={() => deleteItem('category', c.id)} className="gbtn gbtn-ghost gbtn--icon gbtn--sm text-red-500" title={t('common.deactivate')} aria-label={t('common.deactivate')}><GlassIcon name="trash" size={15} bare /></button>
                          : <button onClick={() => reactivate('category', c.id)} className="gbtn gbtn-ghost gbtn--sm">{t('master.reactivate')}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <Pagination page={page} pageSize={pageSize} total={categories.length} onPageChange={setPage} onPageSizeChange={s => { setPageSize(s); setPage(1); }} t={t} />
          </div>
        </>
      )}

      {activeTab === 'subcategories' && (
        <>
          <div className="flex justify-end mb-4">
            <button onClick={() => open('subcategory')} className="gbtn gbtn-primary"><GlassIcon name="plus" size={16} bare />{t('cats.addSubcategory')}</button>
          </div>
          <div className="glass-card overflow-hidden">
            <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-[color:var(--bd)] bg-[color:var(--bg-card)]">
                <tr>
                  <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.name')}</th>
                  <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.category')}</th>
                  <th className="text-start px-4 py-3 font-medium text-[color:var(--tx-3)]">{t('common.description')}</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[color:var(--bd)]">
                {stateRow(subData, subError, mutateSubs, subcategories.length, 4)}
                {pagedRows.map(s => (
                  <tr key={s.id} className="hover:bg-[color:var(--pr-soft)]">
                    <td className="px-4 py-3 font-medium">{s.name}</td>
                    <td className="px-4 py-3 text-[color:var(--tx-3)]">{s.inv_categories?.name || '—'}</td>
                    <td className="px-4 py-3 text-[color:var(--tx-3)]">{s.description || '—'}</td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1 justify-end">
                        <button onClick={() => open('subcategory', { ...s, category_id: s.category_id })} className="gbtn gbtn-ghost gbtn--icon gbtn--sm"><GlassIcon name="edit" size={15} bare /></button>
                        {showing === 'active'
                          ? <button onClick={() => deleteItem('subcategory', s.id)} className="gbtn gbtn-ghost gbtn--icon gbtn--sm text-red-500" title={t('common.deactivate')} aria-label={t('common.deactivate')}><GlassIcon name="trash" size={15} bare /></button>
                          : <button onClick={() => reactivate('subcategory', s.id)} className="gbtn gbtn-ghost gbtn--sm">{t('master.reactivate')}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <Pagination page={page} pageSize={pageSize} total={subcategories.length} onPageChange={setPage} onPageSizeChange={s => { setPageSize(s); setPage(1); }} t={t} />
          </div>
        </>
      )}

      {activeTab === 'units' && (
        <>
          <div className="flex justify-end mb-4">
            <button onClick={() => open('unit')} className="gbtn gbtn-primary"><GlassIcon name="plus" size={16} bare />{t('cats.addUnit')}</button>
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
                {pagedRows.map(u => (
                  <tr key={u.id} className="hover:bg-[color:var(--pr-soft)]">
                    <td className="px-4 py-3 font-medium">{u.name}</td>
                    <td className="px-4 py-3 text-[color:var(--tx-3)]">{u.symbol || '—'}</td>
                    <td className="px-4 py-3">
                      <div className="flex gap-1 justify-end">
                        <button onClick={() => open('unit', u)} className="gbtn gbtn-ghost gbtn--icon gbtn--sm"><GlassIcon name="edit" size={15} bare /></button>
                        {showing === 'active'
                          ? <button onClick={() => deleteItem('unit', u.id)} className="gbtn gbtn-ghost gbtn--icon gbtn--sm text-red-500" title={t('common.deactivate')} aria-label={t('common.deactivate')}><GlassIcon name="trash" size={15} bare /></button>
                          : <button onClick={() => reactivate('unit', u.id)} className="gbtn gbtn-ghost gbtn--sm">{t('master.reactivate')}</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <Pagination page={page} pageSize={pageSize} total={units.length} onPageChange={setPage} onPageSizeChange={s => { setPageSize(s); setPage(1); }} t={t} />
          </div>
        </>
      )}

      {modal && (
        <GlassModal title={
          modal === 'category' ? (form.id ? t('cats.editCategory') : t('cats.addCategory')) :
          modal === 'subcategory' ? (form.id ? t('cats.editSubcategory') : t('cats.addSubcategory')) :
          (form.id ? t('cats.editUnit') : t('cats.addUnit'))
        } onClose={closeModal}>
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.name')} *</label>
              <GlassInput value={form.name || ''} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} />
            </div>
            {modal === 'category' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.description')}</label>
                  <GlassTextarea value={form.description || ''} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} rows={2} />
                </div>
              </>
            )}
            {modal === 'subcategory' && (
              <>
                <div>
                  <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.category')} *</label>
                  <GlassSelect value={form.category_id || ''} onChange={e => setForm(f => ({ ...f, category_id: e.target.value }))} options={catOptions} />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('common.description')}</label>
                  <GlassTextarea value={form.description || ''} onChange={e => setForm(f => ({ ...f, description: e.target.value }))} rows={2} />
                </div>
              </>
            )}
            {modal === 'unit' && (
              <div>
                <label className="block text-xs font-medium text-[color:var(--tx-3)] mb-1">{t('units.symbol')}</label>
                <GlassInput value={form.symbol || ''} onChange={e => setForm(f => ({ ...f, symbol: e.target.value }))} placeholder="kg, m, pcs..." />
              </div>
            )}
          </div>
          <div className="flex justify-end gap-2 mt-4">
            <button onClick={closeModal} className="gbtn gbtn-ghost">{t('common.cancel')}</button>
            <button onClick={save} disabled={busy || !form.name} className="gbtn gbtn-primary">{busy ? t('common.saving') : t('common.save')}</button>
          </div>
        </GlassModal>
      )}
    </Shell>
  );
}
