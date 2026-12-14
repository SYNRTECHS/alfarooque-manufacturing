'use client';

/* The Customers page and the Suppliers page: the editable master (public.customers / qt_suppliers, the rows QuotePro
   and Projects use), searched and paged by the server (/api/customers, /api/suppliers; lib/partyMaster.js).
   Adding and editing are full pages (components/PartyMasterForm.js). The read-only SmartLife lists stay reachable as
   "History from SmartLife". Buttons follow the user's permission on the module; the server decides. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, toast } from '@/components/glass';
import ListToolbar from '@/components/ListToolbar';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { documentRequest } from '@/lib/documentActions';
import { PARTY_UI, REQUEST_ERROR_UI } from '@/lib/partyMasterUi';

const PAGE_SIZES = [25, 50, 100];

export default function PartyMasterList({ kind }) {
  const ui = PARTY_UI[kind];
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const T = pair => L(pair[0], pair[1]);
  const perm = useModulePermission(ui.module);

  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');                 // the search text the list was last asked for (debounced)
  const [status, setStatus] = useState('active');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [data, setData] = useState(null);                 // null = first load
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState('');
  const seq = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => { setQuery(search.trim()); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize), status });
    if (query) params.set('q', query);
    try {
      const res = await fetch(`${ui.api}?${params}`, { credentials: 'same-origin', cache: 'no-store' });
      const body = await res.json().catch(() => null);
      if (mine !== seq.current) return;
      if (!res.ok || !body || !Array.isArray(body.parties)) { setError((body && body.error) || `HTTP ${res.status}`); return; }
      setData(body); setError('');
    } catch (_) { if (mine === seq.current) setError('network'); }
  }, [ui.api, page, pageSize, status, query]);
  useEffect(() => { load(); }, [load]);

  async function changeStatus(party, activate) {
    if (!activate && !confirm(T(ui.confirmDeactivate))) return;
    setBusyId(party.id);
    try {
      if (activate) await documentRequest(`${ui.api}/${party.id}?action=reactivate`, 'PATCH', { updated_at: party.updated_at });
      else await documentRequest(`${ui.api}/${party.id}?updated_at=${encodeURIComponent(party.updated_at)}`, 'DELETE');
      toast(T(activate ? ui.reactivated : ui.deactivated), 'success');
    } catch (e) {
      toast(REQUEST_ERROR_UI[e.code] ? T(REQUEST_ERROR_UI[e.code]) : e.message, 'error');
    } finally { setBusyId(''); load(); }
  }

  const rows = data ? data.parties : [];
  const total = data ? Number(data.total) || 0 : 0;
  const loading = data === null && !error;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total ? (page - 1) * pageSize + 1 : 0;
  const to = Math.min(page * pageSize, total);
  const place = party => party[ui.place] || '—';
  const secondName = party => (party.name_en && party.name_ar ? (party.name === party.name_en ? party.name_ar : party.name_en) : '');
  const statusBadge = party => (party.status === 'inactive'
    ? <GlassBadge tone="slate">{L('Inactive', 'موقوف')}</GlassBadge>
    : <GlassBadge tone="emerald">{L('Active', 'نشط')}</GlassBadge>);
  const actions = party => (
    <div className="flex flex-wrap gap-1.5">
      <Link href={`${ui.base}/${party.id}`}><GlassButton variant="secondary" size="sm">{perm.edit ? L('Edit', 'تعديل') : L('View', 'عرض')}</GlassButton></Link>
      {perm.delete && party.status !== 'inactive' && <GlassButton variant="danger" size="sm" data-permission-action="delete" disabled={busyId === party.id} onClick={() => changeStatus(party, false)} aria-label={`${L('Deactivate', 'إيقاف')} — ${party.name}`}>{L('Deactivate', 'إيقاف')}</GlassButton>}
      {perm.delete && party.status === 'inactive' && <GlassButton variant="secondary" size="sm" data-permission-action="delete" disabled={busyId === party.id} onClick={() => changeStatus(party, true)} aria-label={`${L('Reactivate', 'إعادة التفعيل')} — ${party.name}`}>{L('Reactivate', 'إعادة التفعيل')}</GlassButton>}
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{T(ui.title)}</h1>
          <p className="mt-1 max-w-2xl text-sm text-[color:var(--tx-3)]">{T(ui.intro)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link href={ui.history}><GlassButton variant="secondary">{L('History from SmartLife', 'السجل من سمارت لايف')}</GlassButton></Link>
          <Link href={ui.statements}><GlassButton variant="secondary">{T(ui.statementsLabel)}</GlassButton></Link>
          {perm.add && <Link href={`${ui.base}/new`}><GlassButton>{T(ui.add)}</GlassButton></Link>}
        </div>
      </div>

      {/* .list-toolbar: full-width controls on a phone, one compact row from 768px (globals.css). */}
      <ListToolbar>
        <GlassInput type="search" placeholder={T(ui.search)} aria-label={L('Search', 'بحث')} value={search} onChange={e => setSearch(e.target.value)} />
        <GlassSelect aria-label={L('Status', 'الحالة')} value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
          <option value="active">{L('Active', 'نشط')}</option>
          <option value="inactive">{L('Inactive', 'موقوف')}</option>
          <option value="all">{L('All', 'الكل')}</option>
        </GlassSelect>
      </ListToolbar>

      {error && (
        <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
          {T(ui.loadError)}<button type="button" className="underline" onClick={load}>{L('Retry', 'إعادة المحاولة')}</button>
        </div>
      )}

      {/* After a failed first load only the message above is shown, not an empty box. */}
      {(rows.length > 0 || !error) && <GlassCard>
        {loading && <p role="status" className="py-10 text-center text-sm text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</p>}
        {!loading && !error && !rows.length && (
          <div className="py-10 px-4 text-center text-sm text-[color:var(--tx-3)]">
            <p>{query || status !== 'active' ? T(ui.noMatch) : T(ui.empty)}</p>
            {perm.add && !query && status === 'active' && <Link href={`${ui.base}/new`} className="mt-3 inline-block"><GlassButton>{T(ui.add)}</GlassButton></Link>}
          </div>
        )}

        {/* Phones: one card per party. */}
        {rows.length > 0 && (
          <ul className="divide-y divide-[color:var(--bd)] md:hidden">
            {rows.map(party => (
              <li key={party.id} className="p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="break-words text-sm font-semibold text-[color:var(--tx)]">{party.name || '—'}</p>
                    {secondName(party) && <p className="break-words text-xs text-[color:var(--tx-3)]">{secondName(party)}</p>}
                  </div>
                  {statusBadge(party)}
                </div>
                <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                  <dt className="text-[color:var(--tx-3)]">{L('VAT number', 'الرقم الضريبي')}</dt><dd className="text-[color:var(--tx)]"><bdi dir="ltr">{party.vat_number || '—'}</bdi></dd>
                  <dt className="text-[color:var(--tx-3)]">{L('Phone', 'الجوال')}</dt><dd className="text-[color:var(--tx)]"><bdi dir="ltr">{party.phone || '—'}</bdi></dd>
                  <dt className="text-[color:var(--tx-3)]">{L('Email', 'البريد الإلكتروني')}</dt><dd className="break-all text-[color:var(--tx)]"><bdi dir="ltr">{party.email || '—'}</bdi></dd>
                  <dt className="text-[color:var(--tx-3)]">{ui.place === 'city' ? L('City', 'المدينة') : L('Country', 'الدولة')}</dt><dd className="text-[color:var(--tx)]">{place(party)}</dd>
                </dl>
                <div className="mt-3">{actions(party)}</div>
              </li>
            ))}
          </ul>
        )}

        {/* Wider screens: a table. */}
        {rows.length > 0 && (
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-sm">
              <thead>
                <tr>
                  <GlassTh>{L('Name', 'الاسم')}</GlassTh>
                  <GlassTh>{L('VAT number', 'الرقم الضريبي')}</GlassTh>
                  <GlassTh>{L('Phone', 'الجوال')}</GlassTh>
                  <GlassTh>{L('Email', 'البريد الإلكتروني')}</GlassTh>
                  <GlassTh>{ui.place === 'city' ? L('City', 'المدينة') : L('Country', 'الدولة')}</GlassTh>
                  <GlassTh>{L('Status', 'الحالة')}</GlassTh>
                  <GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                </tr>
              </thead>
              <tbody>
                {rows.map(party => (
                  <tr key={party.id} className="hover:bg-[color:var(--pr-soft)]">
                    <GlassTd className="max-w-72 !whitespace-normal break-words">
                      <span className="font-medium">{party.name || '—'}</span>
                      {secondName(party) && <span className="block text-xs text-[color:var(--tx-3)]">{secondName(party)}</span>}
                    </GlassTd>
                    {/* Numbers and addresses read left to right in both languages; the cell keeps the table's alignment. */}
                    <GlassTd className="tabular-nums"><bdi dir="ltr">{party.vat_number || '—'}</bdi></GlassTd>
                    <GlassTd><bdi dir="ltr">{party.phone || '—'}</bdi></GlassTd>
                    <GlassTd className="max-w-56 truncate"><bdi dir="ltr">{party.email || '—'}</bdi></GlassTd>
                    <GlassTd>{place(party)}</GlassTd>
                    <GlassTd>{statusBadge(party)}</GlassTd>
                    <GlassTd>{actions(party)}</GlassTd>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>}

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
