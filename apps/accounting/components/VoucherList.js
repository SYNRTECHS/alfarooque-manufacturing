'use client';

/* The list page of every voucher kind (receipts, payments, expenses, …; lib/vouchers.js KINDS): vouchers kept in this
   application's books (drafts, posted, reversed), searched, filtered and paged by the server (lib/vouchersStore.js). Excel
   asks the same API with the same filters, so the file always matches the list. New and edit are full pages
   (components/VoucherEditor.js); each row opens the voucher (components/VoucherDetail.js). Buttons follow the user's
   permission on the module; the server decides again. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import ListPagination from '@/components/ListPagination';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { KINDS, STATUSES } from '@/lib/vouchers';
import { voucherRequest, errorText, money } from '@/lib/voucherClient';

export default function VoucherList({ kind }) {
  const cfg = KINDS[kind];
  /* Columns follow the kind: a party for receipts, payments and expenses; cash/bank for all but journals (a transfer
     shows both accounts); the amount left on account for receipts and payments only. */
  const partyShape = cfg.shape === 'party';
  const hasParty = partyShape || cfg.shape === 'expense';
  const transfer = cfg.shape === 'transfer';
  const hasMoney = cfg.shape !== 'journal';
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);

  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [exporting, setExporting] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    const timer = setTimeout(() => { setQuery(search.trim()); setPage(1); }, 300);
    return () => clearTimeout(timer);
  }, [search]);

  const params = useCallback(extra => {
    const p = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (query) p.set('q', query);
    if (status) p.set('status', status);
    if (from) p.set('from', from);
    if (to) p.set('to', to);
    for (const [k, v] of Object.entries(extra || {})) p.set(k, v);
    return p;
  }, [page, pageSize, query, status, from, to]);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    try {
      const body = await voucherRequest(`${cfg.api}?${params()}`);
      if (mine !== seq.current) return;
      setData(body); setError(null);
    } catch (e) { if (mine === seq.current) setError(e); }
  }, [cfg.api, params]);
  useEffect(() => { load(); }, [load]);

  async function exportExcel() {
    setExporting(true);
    try {
      const res = await fetch(`${cfg.api}?${params({ format: 'xlsx', lang })}`, { credentials: 'same-origin' });
      if (!res.ok || !(res.headers.get('content-type') || '').includes('spreadsheetml')) {
        const body = await res.json().catch(() => ({}));
        const e = new Error(body.error || 'Could not generate the Excel file.'); e.ar = body.error_ar || 'تعذر إنشاء ملف إكسل.'; throw e;
      }
      const url = URL.createObjectURL(await res.blob());
      const a = document.createElement('a'); a.href = url; a.download = `${cfg.file}.xlsx`; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) { toast(errorText(e, lang), 'error'); }
    finally { setExporting(false); }
  }

  const moneyName = (name, nameAr) => (lang === 'ar' && nameAr) || name || <span className="text-[color:var(--tx-4)]">{L('Not chosen', 'غير محدد')}</span>;
  const rows = (data && data.vouchers) || [];
  const total = Number(data && data.total) || 0;
  const caps = data && data.capabilities;
  const filtering = !!(query || status || from || to);

  return (
    <div className="space-y-4">
      <PageHeader
        title={L(cfg.plural.en, cfg.plural.ar)}
        description={L(cfg.ui.about.en, cfg.ui.about.ar)}
        actions={<>
          {perm.export && <GlassButton variant="secondary" onClick={exportExcel} loading={exporting} disabled={!total || exporting}>{L('Excel', 'إكسل')}</GlassButton>}
          {perm.add && <Link href={`${cfg.page}/new`}><GlassButton>{L(cfg.ui.add.en, cfg.ui.add.ar)}</GlassButton></Link>}
        </>}
      />

      {caps && !caps.postingEnabled && (
        <GlassCard pad>
          <p className="text-sm text-[color:var(--tx)]">{L('Posting vouchers is switched off: vouchers can be saved as drafts only. Drafts move no money in the books.', 'ترحيل السندات متوقف: يمكن حفظ السندات كمسودات فقط. المسودات لا تحرّك أي مبلغ في الدفاتر.')}</p>
        </GlassCard>
      )}

      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <label className="block lg:col-span-2">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Search', 'بحث')}</span>
            <GlassInput type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={L('Number, name, reference, journal', 'الرقم أو الاسم أو المرجع أو القيد')} />
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Status', 'الحالة')}</span>
            <GlassSelect value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
              <option value="">{L('All', 'الكل')}</option>
              {Object.entries(STATUSES).map(([k, s]) => <option key={k} value={k}>{L(s.en, s.ar)}</option>)}
            </GlassSelect>
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}</span>
            <GlassInput type="date" value={from} onChange={e => { setFrom(e.target.value); setPage(1); }} />
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}</span>
            <GlassInput type="date" value={to} onChange={e => { setTo(e.target.value); setPage(1); }} />
          </label>
        </div>
      </GlassCard>

      <GlassCard>
        {error ? (
          <div className="p-6 text-sm" role="alert">
            <p className="text-[color:var(--tx)]">{errorText(error, lang)}</p>
            {error.code !== 'NOT_INSTALLED' && error.status !== 403 && <GlassButton variant="secondary" size="sm" className="mt-3" onClick={load}>{L('Try again', 'حاول مجدداً')}</GlassButton>}
          </div>
        ) : !data ? (
          <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={5} cols={6} /></div>
        ) : rows.length === 0 ? (
          <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{filtering ? L('No voucher matches these filters.', 'لا يوجد سند مطابق لهذه المرشحات.') : L(cfg.ui.none.en, cfg.ui.none.ar)}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <caption className="sr-only">{L(cfg.plural.en, cfg.plural.ar)}</caption>
              <thead><tr>
                <GlassTh>{L('Number', 'الرقم')}</GlassTh><GlassTh>{L('Date', 'التاريخ')}</GlassTh>
                {hasParty && <GlassTh>{L(cfg.ui.partyColumn.en, cfg.ui.partyColumn.ar)}</GlassTh>}
                {hasMoney && <GlassTh>{transfer ? L('From → to', 'من ← إلى') : L('Cash / bank', 'النقدية / البنك')}</GlassTh>}
                {!hasParty && !hasMoney && <GlassTh>{L('Reference', 'المرجع')}</GlassTh>}
                <GlassTh className="text-end">{L('Amount', 'المبلغ')}</GlassTh>
                {partyShape && <GlassTh className="text-end">{L('On account', 'تحت الحساب')}</GlassTh>}
                <GlassTh>{L('Status', 'الحالة')}</GlassTh>
              </tr></thead>
              <tbody>
                {rows.map(v => {
                  const s = STATUSES[v.status] || { en: v.status, ar: v.status, tone: 'neutral' };
                  return (
                    <tr key={v.id} className="hover:bg-[color:var(--pr-soft)]">
                      <GlassTd><Link href={`${cfg.page}/${v.id}`} className="font-medium text-[color:var(--pr)] hover:underline" dir="ltr">{v.voucher_number || L('Draft', 'مسودة')}</Link></GlassTd>
                      <GlassTd><span dir="ltr">{String(v.voucher_date || '').slice(0, 10)}</span></GlassTd>
                      {hasParty && <GlassTd className="!whitespace-normal min-w-[160px]">{v.party_name || <span className="text-[color:var(--tx-4)]">{v.counterpart === 'account' ? L('Against accounts', 'مقابل حسابات') : '—'}</span>}</GlassTd>}
                      {hasMoney && <GlassTd className="!whitespace-normal">{moneyName(v.money_account_name, v.money_account_name_ar)}{transfer && <> → {moneyName(v.to_money_account_name, v.to_money_account_name_ar)}</>}</GlassTd>}
                      {!hasParty && !hasMoney && <GlassTd className="!whitespace-normal">{v.reference || '—'}</GlassTd>}
                      <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{money(v.amount)}</span></GlassTd>
                      {partyShape && <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{v.counterpart === 'party' && v.unallocated != null ? money(v.unallocated) : '—'}</span></GlassTd>}
                      <GlassTd><GlassBadge tone={s.tone}>{L(s.en, s.ar)}</GlassBadge></GlassTd>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="px-4 pb-4">
          <ListPagination page={page} pageSize={pageSize} total={total} onPage={setPage} onPageSize={n => { setPageSize(n); setPage(1); }} label={L('vouchers', 'سندات')} />
        </div>
      </GlassCard>
    </div>
  );
}
