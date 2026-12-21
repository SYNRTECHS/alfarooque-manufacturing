'use client';

/* Journal book (acc_ledger_entry_list, v32): every posted entry of a period in one list, before the cutover and after
   it, searched and paged by the database. Each entry opens in full (components/ledger/LedgerEntryDetail.js), where its
   lines lead to the account statements. Excel / PDF / print go through lib/ledgerExport.js. */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import ListPagination from '@/components/ListPagination';
import { useLanguage } from '@/lib/i18n';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import * as core from '@/lib/ledgerCore';
import { plainText } from '@/lib/plainText';
import { exportLedger } from '@/lib/ledgerExport';

const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const COLUMNS = [
  { key: 'entry_no', en: 'Entry no.', ar: 'رقم القيد' }, { key: 'entry_date', en: 'Date', ar: 'التاريخ' }, { key: 'branch', en: 'Branch', ar: 'الفرع' },
  { key: 'kind', en: 'Type', ar: 'النوع' }, { key: 'mode', en: 'Entry type', ar: 'نوع القيد' },
  { key: 'reference', en: 'Reference', ar: 'المرجع' }, { key: 'description', en: 'Description', ar: 'البيان' },
  { key: 'accounts', en: 'Accounts', ar: 'الحسابات' },
  { key: 'total_debit', en: 'Debit', ar: 'مدين', money: true }, { key: 'total_credit', en: 'Credit', ar: 'دائن', money: true },
];
const modeLabel = (m, lang) => (m === 'manual' ? (lang === 'ar' ? 'يدوي' : 'Manual') : (lang === 'ar' ? 'تلقائي' : 'Auto'));
const two = v => Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/* one line per account of the entry: "code name  Dr 100.00 / Cr 100.00", the same text on screen, in the PDF and in Excel */
// Side and amount come first, joined by a no-break space: a long (Arabic) account name then wraps on its own and never splits "Dr 74.00".
const accountLine = (a, lang) => `${Number(a.debit) ? `${lang === 'ar' ? 'مدين' : 'Dr'} ${two(a.debit)}` : `${lang === 'ar' ? 'دائن' : 'Cr'} ${two(a.credit)}`}  ${a.account_code ? `${a.account_code} ` : ''}${plainText(lang === 'ar' ? a.name_ar || a.name : a.name || a.name_ar) || ''}`.trim();

/* Sum over every fetched entry (the whole filtered period, not the page), in integer units so it foots exactly. */
const fromUnitsSum = (list, key) => core.fromUnits(core.sumUnits(list.map(r => r[key])));

export default function LedgerEntryList() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const router = useRouter();
  const params = useSearchParams();
  const today = todayIso();
  const [from, setFrom] = useState(params.get('from') || `${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(params.get('to') || today);
  const [search, setSearch] = useState(params.get('q') || '');
  const [query, setQuery] = useState(params.get('q') || '');
  const [src, setSrc] = useState(params.get('src') || '');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState('');

  useEffect(() => { const t = setTimeout(() => { setQuery(search.trim()); setPage(1); }, 350); return () => clearTimeout(t); }, [search]);
  const qs = useCallback((extra = {}) => {
    const q = new URLSearchParams({ from, to, ...extra });
    if (query) q.set('q', query); if (src) q.set('src', src);
    return q;
  }, [from, to, query, src]);
  const load = useCallback(async () => {
    setError(null); setData(null);
    router.replace(`/journal-entries/ledger?${qs()}`, { scroll: false });
    try { setData(await voucherRequest(`/api/journal-entries/ledger?${qs({ page: String(page), pageSize: String(pageSize) })}`)); } catch (e) { setError(e); }
  }, [qs, page, pageSize]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  async function doExport(format) {
    setBusy(format);
    try {
      const all = [];
      for (let p = 1; ; p++) {
        const r = await voucherRequest(`/api/journal-entries/ledger?${qs({ page: String(p), pageSize: '250' })}`);
        all.push(...r.rows);
        if (r.rows.length < 250) break;
      }
      await exportLedger({ format, lang, title: L('Journal book', 'دفتر اليومية'), fileName: 'journal-book', period: `${from} to ${to}`, columns: COLUMNS,
        rows: all.map(r => ({ entry_no: r.entry_no || r.entry_key, entry_date: r.entry_date, branch: plainText(r.branch_name) || r.branch_id || '', kind: core.kindLabel(r.entry_kind, lang), mode: modeLabel(r.mode, lang), reference: r.reference || '',
          accounts: (r.accounts || []).map(a => accountLine(a, lang)).join('\n'),
          description: plainText(r.description) || '', total_debit: r.total_debit, total_credit: r.total_credit })),
        totals: [[L('Entries', 'القيود'), String(all.length)], [L('Total debit', 'إجمالي المدين'), core.formatAmount(fromUnitsSum(all, 'total_debit'))], [L('Total credit', 'إجمالي الدائن'), core.formatAmount(fromUnitsSum(all, 'total_credit'))]],
        totalsRows: [{ label: `${L('Total', 'الإجمالي')} (${all.length} ${L('entries', 'قيد')})`, values: { total_debit: fromUnitsSum(all, 'total_debit'), total_credit: fromUnitsSum(all, 'total_credit') } }] });
    } catch (e) { toast(errorText(e, lang) || e.message, 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Journal book', 'دفتر اليومية')}
        description={L('Every posted journal entry of the period, before and after the cutover. Open an entry to see its lines and the account statements.', 'كل القيود المرحّلة في الفترة قبل تاريخ التحول وبعده. افتح القيد لعرض سطوره وكشوف الحسابات.')}
        actions={<>
          <Link href="/journal-entries"><GlassButton variant="secondary">{L('Manual journal entries', 'قيود اليومية اليدوية')}</GlassButton></Link>
          <GlassButton variant="secondary" loading={busy === 'excel'} disabled={!data} onClick={() => doExport('excel')}>Excel</GlassButton>
          <GlassButton variant="secondary" loading={busy === 'pdf'} disabled={!data} onClick={() => doExport('pdf')}>PDF</GlassButton>
          <GlassButton variant="secondary" loading={busy === 'print'} disabled={!data} onClick={() => doExport('print')}>{L('Print', 'طباعة')}</GlassButton>
        </>} />
      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          <label className="block lg:col-span-2"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Search number, reference or description', 'ابحث بالرقم أو المرجع أو البيان')}</span>
            <GlassInput type="search" value={search} onChange={e => setSearch(e.target.value)} maxLength={100} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}</span><GlassInput type="date" value={from} onChange={e => { if (e.target.value) { setFrom(e.target.value); setPage(1); } }} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}</span><GlassInput type="date" value={to} onChange={e => { if (e.target.value) { setTo(e.target.value); setPage(1); } }} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Period', 'الفترة')}</span>
            <GlassSelect value={src} onChange={e => { setSrc(e.target.value); setPage(1); }}>
              <option value="">{L('All entries', 'كل القيود')}</option>
              <option value="imported">{L('Before the cutover', 'قبل تاريخ التحول')}</option>
              <option value="native">{L('From the cutover', 'من تاريخ التحول')}</option>
              <option value="not_counted">{L('Not counted (reversed opening, imported after the cutover)', 'غير محتسبة (افتتاحي معكوس، مستوردة بعد التحول)')}</option>
            </GlassSelect></label>
        </div>
      </GlassCard>
      {data && data.groups && (data.groups.imported_after_cutover || data.groups.reversed_opening) ? (
        <p className="text-xs text-[#a9660a]" role="status">
          {data.groups.imported_after_cutover ? L(`${data.groups.imported_after_cutover} entr(ies) made in the previous system on or after the cutover: listed, not counted in any balance; re-enter them natively. `, `${data.groups.imported_after_cutover} قيد سُجّل في النظام السابق بعد التحول: مدرج وغير محتسب؛ أعد إدخاله. `) : ''}
          {data.groups.reversed_opening ? L(`${data.groups.reversed_opening} reversed opening entr(ies) and reversal(s): listed with their numbers, not counted.`, `${data.groups.reversed_opening} قيد افتتاحي معكوس وعكسه: مدرجة بأرقامها وغير محتسبة.`) : ''}
        </p>
      ) : null}
      <GlassCard>
        {error ? <div className="p-6 text-sm" role="alert"><p>{errorText(error, lang)}</p>{error.status !== 403 && <GlassButton size="sm" variant="secondary" className="mt-3" onClick={load}>{L('Try again', 'حاول مجدداً')}</GlassButton>}</div>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={8} cols={6} /></div>
          : data.rows.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No posted entry in this period.', 'لا توجد قيود مرحّلة في هذه الفترة.')}</p>
          : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-sm">
                  <caption className="sr-only">{L('Journal book', 'دفتر اليومية')}</caption>
                  <thead><tr>{COLUMNS.map(c => <GlassTh key={c.key} className={c.money ? 'text-end' : ''}>{lang === 'ar' ? c.ar : c.en}</GlassTh>)}</tr></thead>
                  <tbody>
                    {data.rows.map(r => (
                      <tr key={`${r.src}:${r.entry_key}`} className="hover:bg-[color:var(--pr-soft)]">
                        <GlassTd><Link href={core.entryHref(r.src, r.entry_key)} dir="ltr" className="font-medium text-[color:var(--pr)] hover:underline">{r.entry_no || r.entry_key}</Link></GlassTd>
                        <GlassTd dir="ltr">{r.entry_date}</GlassTd>
                        <GlassTd className="!whitespace-normal">{plainText(r.branch_name) || r.branch_id || '—'}</GlassTd>
                        <GlassTd>{core.kindLabel(r.entry_kind, lang)}{r.entry_kind === 'opening_balance' && <GlassBadge tone="cyan" className="ms-1">{L('Opening', 'افتتاحي')}</GlassBadge>}
                          {r.grp === 'reversed_opening' && <GlassBadge tone="amber" className="ms-1">{L('Reversed / not counted', 'معكوس / غير محتسب')}</GlassBadge>}
                          {r.grp === 'imported_after_cutover' && <GlassBadge tone="amber" className="ms-1">{L('Imported after cutover: not counted; re-enter natively', 'مستورد بعد التحول: غير محتسب؛ أعد إدخاله')}</GlassBadge>}</GlassTd>
                        <GlassTd><GlassBadge tone={r.mode === 'manual' ? 'emerald' : 'amber'}>{modeLabel(r.mode, lang)}</GlassBadge></GlassTd>
                        <GlassTd dir="ltr">{r.reference || '—'}</GlassTd>
                        <GlassTd className="!whitespace-normal min-w-[200px]">{plainText(r.description) || '—'}</GlassTd>
                        <GlassTd className="!whitespace-normal min-w-[220px] text-xs text-[color:var(--tx-2)]">{(r.accounts || []).map((a, i) => <div key={i}>{accountLine(a, lang)}</div>)}</GlassTd>
                        <GlassTd className="text-end"><span dir="ltr" className="tabular-nums" title={core.formatAmount(r.total_debit)}>{core.formatAmount(r.total_debit, { places: 2 })}</span></GlassTd>
                        <GlassTd className="text-end"><span dir="ltr" className="tabular-nums" title={core.formatAmount(r.total_credit)}>{core.formatAmount(r.total_credit, { places: 2 })}</span></GlassTd>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="px-4 pb-4"><ListPagination page={page} pageSize={pageSize} total={data.total} onPage={setPage} onPageSize={n => { setPageSize(n); setPage(1); }} label={L('entries', 'قيد')} /></div>
            </>
          )}
      </GlassCard>
    </div>
  );
}
