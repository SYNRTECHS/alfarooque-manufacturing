'use client';

/* Customer or supplier account statement: pick a party, choose a period, read the lines with their running balance,
   print it or take it to Excel. One component for both sides (side = 'customer' | 'supplier').
   Every figure comes from the database function acc_party_statement (migration v16): the page adds nothing up itself
   and shows what the statement leaves out. Each line opens its document; a document's files open from the same row. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassBadge, GlassModal, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import DocumentAttachments from '@/components/DocumentAttachments';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';
import { INVOICE_COMPANY } from '@/lib/invoiceCompany';
import { SIDES, kindLabel, sourceLabel, documentHref, attachmentsApi, periodLabel, money, LIMITATION } from '@/lib/partyStatement';

const DOCUMENT_KINDS = ['invoice', 'bill', 'return'];
const KIND_TONE = { invoice: 'cyan', bill: 'cyan', return: 'amber', reversal: 'amber', credit_note: 'amber', debit_note: 'cyan', payment: 'emerald', refund: 'amber', credit_applied: 'neutral', difference: 'red' };

/* Print: the statement only. The navigation, the top bar and the screen controls are left out; the company header
   and the party block (hidden on screen) take their place. */
const PRINT_CSS = `
@media print {
  @page { size: A4; margin: 12mm; }
  html, body { background: #fff !important; }
  .af-sidebar, .af-topbar, [role="status"].sticky { display: none !important; }
  main { overflow: visible !important; padding: 0 !important; }
  .stmt-root, .stmt-root * { color: #000 !important; }
  .stmt-root .glass-card { background: #fff !important; border: 0 !important; box-shadow: none !important; backdrop-filter: none !important; padding: 0 !important; }
  .stmt-root .stmt-scroll { overflow: visible !important; }
  .stmt-root table { min-width: 0 !important; width: 100% !important; font-size: 10px; border-collapse: collapse; }
  .stmt-root th, .stmt-root td { padding: 3px 4px !important; border-bottom: 1px solid #bbb !important; }
  .stmt-root thead { display: table-header-group; }
  .stmt-root tr { break-inside: avoid; }
  .stmt-root a { text-decoration: none !important; }
  .stmt-root .gbadge { border: 0 !important; background: none !important; padding: 0 !important; }
}`;

async function readJson(res) {
  return (res.headers.get('content-type') || '').includes('application/json') ? res.json().catch(() => null) : null;
}

export default function PartyStatement({ side }) {
  const cfg = SIDES[side];
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const T = pair => pair[lang === 'ar' ? 1 : 0];
  const perm = useModulePermission(cfg.module);
  const docPerm = useModulePermission(side === 'customer' ? 'sales-invoices' : 'purchases');

  const [party, setParty] = useState('');
  const [range, setRange] = useState({ from: '', to: '' });
  const [applied, setApplied] = useState({ from: '', to: '' });
  const [ready, setReady] = useState(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [list, setList] = useState({ loading: true, error: '', rows: [], total: 0, pageSize: 20, sideParties: 0, unnamed: 0 });
  const [state, setState] = useState({ loading: false, error: '', data: null });
  const [exporting, setExporting] = useState(false);
  const [files, setFiles] = useState(null);
  const searchTimer = useRef(null);
  const [query, setQuery] = useState('');
  const [reload, setReload] = useState(0);
  /* Set after mounting so the server-rendered and the browser copy never disagree around midnight. */
  const [today, setToday] = useState('');
  useEffect(() => { setToday(new Date().toISOString().slice(0, 10)); }, []);

  /* The address carries the party and the period, so a statement can be reloaded or sent as a link. */
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const from = p.get('from') || '', to = p.get('to') || '';
    setParty(p.get('party') || ''); setRange({ from, to }); setApplied({ from, to }); setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const p = new URLSearchParams();
    if (party) p.set('party', party);
    if (applied.from) p.set('from', applied.from);
    if (applied.to) p.set('to', applied.to);
    const next = `${window.location.pathname}${p.toString() ? `?${p}` : ''}`;
    if (next !== window.location.pathname + window.location.search) window.history.replaceState(null, '', next);
  }, [ready, party, applied]);

  /* Party picker. */
  useEffect(() => {
    if (!ready || party) return undefined;
    let live = true;
    setList(s => ({ ...s, loading: true, error: '' }));
    const p = new URLSearchParams({ page: String(page) });
    if (query) p.set('q', query);
    fetch(`${cfg.api}/parties?${p}`, { credentials: 'same-origin', cache: 'no-store' })
      .then(async res => {
        const body = await readJson(res);
        if (!res.ok || !body) throw new Error(res.status === 403 ? L('You do not have permission to view these statements.', 'ليست لديك صلاحية عرض هذه الكشوف.') : (body && body.error) || L('The party list could not be loaded.', 'تعذر تحميل قائمة الأطراف.'));
        if (live) setList({ loading: false, error: '', rows: body.rows || [], total: body.total || 0, pageSize: body.page_size || 20, sideParties: body.side_parties || 0, unnamed: body.unnamed_documents || 0 });
      })
      .catch(e => { if (live) setList(s => ({ ...s, loading: false, error: e.message, rows: [], total: 0 })); });
    return () => { live = false; };
  }, [ready, party, page, query, reload, cfg.api]); // eslint-disable-line react-hooks/exhaustive-deps

  const onSearch = e => {
    const value = e.target.value;
    setSearch(value);
    clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => { setPage(1); setQuery(value.trim()); }, 300);
  };
  useEffect(() => () => clearTimeout(searchTimer.current), []);

  /* Statement. */
  const load = useCallback(() => {
    if (!party) { setState({ loading: false, error: '', data: null }); return undefined; }
    let live = true;
    setState(s => ({ ...s, loading: true, error: '' }));
    const p = new URLSearchParams({ party });
    if (applied.from) p.set('from', applied.from);
    if (applied.to) p.set('to', applied.to);
    fetch(`${cfg.api}?${p}`, { credentials: 'same-origin', cache: 'no-store' })
      .then(async res => {
        const body = await readJson(res);
        if (!res.ok || !body || !body.statement) throw new Error(res.status === 403 ? L('You do not have permission to view these statements.', 'ليست لديك صلاحية عرض هذه الكشوف.') : (body && body.error) || L('The statement could not be loaded.', 'تعذر تحميل الكشف.'));
        if (live) setState({ loading: false, error: '', data: body.statement });
      })
      .catch(e => { if (live) setState({ loading: false, error: e.message, data: null }); });
    return () => { live = false; };
  }, [party, applied, cfg.api]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (ready) return load(); return undefined; }, [ready, load]);

  const applyRange = e => {
    e.preventDefault();
    if (range.from && range.to && range.from > range.to) { toast(L('The start date is after the end date.', 'تاريخ البداية بعد تاريخ النهاية.'), 'error'); return; }
    setApplied(range);
  };
  const clearRange = () => { setRange({ from: '', to: '' }); setApplied({ from: '', to: '' }); };
  const choose = name => { setParty(name); setState({ loading: true, error: '', data: null }); };
  const change = () => { setParty(''); setState({ loading: false, error: '', data: null }); };

  async function exportExcel() {
    setExporting(true);
    try {
      const p = new URLSearchParams({ party, format: 'xlsx', lang });
      if (applied.from) p.set('from', applied.from);
      if (applied.to) p.set('to', applied.to);
      const res = await fetch(`${cfg.api}?${p}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok || !(res.headers.get('content-type') || '').includes('spreadsheetml')) {
        const body = await readJson(res);
        throw new Error((body && body.error) || L('The Excel file could not be created.', 'تعذر إنشاء ملف Excel.'));
      }
      const name = ((res.headers.get('content-disposition') || '').match(/filename="([^"]+)"/) || [])[1] || `${cfg.file}.xlsx`;
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url; link.download = name;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (e) { toast(e.message, 'error'); }
    finally { setExporting(false); }
  }

  const s = state.data;
  const pages = Math.max(1, Math.ceil(list.total / list.pageSize));
  const hasLines = !!(s && s.found && s.lines.length);
  /* A negative balance means the money is owed the other way round. */
  const balanceNote = v => (Number(v) < 0 ? (side === 'customer' ? L('customer in credit', 'للعميل رصيد دائن') : L('supplier owes us', 'مستحق لنا على المورد')) : '');

  return (
    <div className="stmt-root space-y-5">
      {/* Raw CSS: React would escape the quotes in a text child and the server and browser copies would differ. */}
      <style dangerouslySetInnerHTML={{ __html: PRINT_CSS }} />
      <PageHeader
        title={T(cfg.titlePlural)}
        description={L('By documents and their payments: invoices, returns, credit and debit notes, payments, refunds and applied credits, with a running balance.',
          'حسب المستندات ومدفوعاتها: الفواتير والمرتجعات والإشعارات الدائنة والمدينة والدفعات والاستردادات والأرصدة المطبّقة، مع رصيد جارٍ.')}
        actions={hasLines && (<>
          {perm.print && <GlassButton variant="secondary" onClick={() => window.print()}>{L('Print', 'طباعة')}</GlassButton>}
          {perm.export && <GlassButton variant="secondary" onClick={exportExcel} disabled={exporting} loading={exporting}>{L('Excel', 'Excel')}</GlassButton>}
        </>)}
      />

      {/* Print header: company, statement title, party and period. */}
      <div className="hidden print:block border-b border-black pb-3">
        <div className="flex justify-between gap-4">
          <div>
            <p className="font-bold">{INVOICE_COMPANY.name_en}</p>
            <p dir="rtl">{INVOICE_COMPANY.name_ar}</p>
            <p className="text-xs">{INVOICE_COMPANY.address_en} · VAT {INVOICE_COMPANY.vat_number} · CR {INVOICE_COMPANY.cr_number}</p>
            <p className="text-xs">{INVOICE_COMPANY.phone}{INVOICE_COMPANY.email ? ` · ${INVOICE_COMPANY.email}` : ''}</p>
          </div>
          <div className="text-end">
            <p className="font-bold">{cfg.title[0]} / {cfg.title[1]}</p>
            {s && <p dir="auto">{s.party}</p>}
            {s && <p className="text-xs" dir="ltr">{periodLabel(s.from, s.to, 'en')}</p>}
            <p className="text-xs">{L('Printed', 'طُبع')} <span dir="ltr">{today}</span> · SAR</p>
          </div>
        </div>
      </div>

      {perm.loaded && !perm.view && (
        <GlassCard><p role="alert" className="text-sm text-[color:var(--tx)]">{L('You do not have permission to view these statements.', 'ليست لديك صلاحية عرض هذه الكشوف.')}</p></GlassCard>
      )}

      {/* Party */}
      {ready && !party && (
        <GlassCard className="print:hidden">
          <label className="block text-xs text-[color:var(--tx-3)]" htmlFor="stmt-party-search">{side === 'customer' ? L('Find a customer by name', 'ابحث عن عميل بالاسم') : L('Find a supplier by name', 'ابحث عن مورد بالاسم')}</label>
          <GlassInput id="stmt-party-search" type="search" value={search} onChange={onSearch} className="mt-1" autoComplete="off" />
          <div className="mt-3" aria-live="polite">
            {list.loading && <p className="py-6 text-center text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p>}
            {!list.loading && list.error && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
                <span>{list.error}</span>
                <GlassButton size="sm" variant="secondary" onClick={() => setReload(n => n + 1)}>{L('Try again', 'إعادة المحاولة')}</GlassButton>
              </div>
            )}
            {!list.loading && !list.error && list.rows.length === 0 && (
              <p className="py-6 text-center text-sm text-[color:var(--tx-3)]">
                {query ? L('No party matches this search.', 'لا يوجد طرف مطابق لهذا البحث.')
                  : side === 'customer' ? L('No customer has a document in the totals yet.', 'لا يوجد عميل له مستند ضمن الإجماليات بعد.') : L('No supplier has a document in the totals yet.', 'لا يوجد مورد له مستند ضمن الإجماليات بعد.')}
              </p>
            )}
            {!list.loading && !list.error && list.rows.length > 0 && (
              <ul className="divide-y divide-[color:var(--bd)]">
                {list.rows.map(row => (
                  <li key={row.party_key}>
                    <button type="button" onClick={() => choose(row.party)}
                      className="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-lg px-2 py-3 text-start hover:bg-[color:var(--bg-card)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-500">
                      <span className="min-w-0 break-words text-sm font-medium text-[color:var(--tx)]" dir="auto">{row.party}</span>
                      <span className="flex items-center gap-3 text-xs text-[color:var(--tx-3)]">
                        <span>{L(`${row.documents} documents`, `${row.documents} مستند`)}</span>
                        <span className="tabular-nums font-medium text-[color:var(--tx-2)]" dir="ltr">{money(row.balance)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!list.loading && !list.error && list.total > 0 && (
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-[color:var(--tx-3)]">
                <span dir="ltr">{((page - 1) * list.pageSize + 1).toLocaleString('en-US')}–{Math.min(page * list.pageSize, list.total).toLocaleString('en-US')} / {list.total.toLocaleString('en-US')}</span>
                <div className="flex gap-2">
                  <GlassButton variant="secondary" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>{L('Previous', 'السابق')}</GlassButton>
                  <GlassButton variant="secondary" disabled={page >= pages} onClick={() => setPage(p => p + 1)}>{L('Next', 'التالي')}</GlassButton>
                </div>
              </div>
            )}
            {!list.loading && !list.error && list.unnamed > 0 && (
              <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L(`${list.unnamed} documents have no party name and are not in any statement.`, `${list.unnamed} مستند بلا اسم طرف وغير مشمول في أي كشف.`)}</p>
            )}
          </div>
        </GlassCard>
      )}

      {party && (
        <GlassCard className="print:hidden">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs text-[color:var(--tx-3)]">{T(cfg.party)}</p>
              <p className="break-words text-lg font-semibold text-[color:var(--tx)]" dir="auto">{(s && s.party) || party}</p>
            </div>
            <GlassButton variant="secondary" onClick={change}>{side === 'customer' ? L('Choose another customer', 'اختيار عميل آخر') : L('Choose another supplier', 'اختيار مورد آخر')}</GlassButton>
          </div>
          <form onSubmit={applyRange} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-[1fr_1fr_auto_auto] sm:items-end">
            <label className="text-xs text-[color:var(--tx-3)]">{L('From', 'من')}<GlassInput type="date" value={range.from} max={range.to || undefined} onChange={e => setRange(r => ({ ...r, from: e.target.value }))} className="mt-1" dir="ltr" /></label>
            <label className="text-xs text-[color:var(--tx-3)]">{L('To', 'إلى')}<GlassInput type="date" value={range.to} min={range.from || undefined} onChange={e => setRange(r => ({ ...r, to: e.target.value }))} className="mt-1" dir="ltr" /></label>
            <GlassButton type="submit">{L('Apply', 'تطبيق')}</GlassButton>
            <GlassButton variant="secondary" onClick={clearRange} disabled={!applied.from && !applied.to && !range.from && !range.to}>{L('All dates', 'كل التواريخ')}</GlassButton>
          </form>
        </GlassCard>
      )}

      {party && state.loading && <GlassCard><p className="py-8 text-center text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p></GlassCard>}
      {party && !state.loading && state.error && (
        <GlassCard>
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
            <span>{state.error}</span>
            <GlassButton size="sm" variant="secondary" onClick={load}>{L('Try again', 'إعادة المحاولة')}</GlassButton>
          </div>
        </GlassCard>
      )}
      {party && !state.loading && !state.error && s && !s.found && (
        <GlassCard><p className="py-8 text-center text-sm text-[color:var(--tx-3)]">
          {L('No document in the totals carries exactly this party name. Choose the party from the list.', 'لا يوجد مستند ضمن الإجماليات بهذا الاسم تماماً. اختر الطرف من القائمة.')}
        </p></GlassCard>
      )}

      {party && !state.loading && !state.error && s && s.found && (<>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[
            [L('Opening balance', 'الرصيد الافتتاحي'), s.opening_balance, s.from ? L(`before ${s.from}`, `قبل ${s.from}`) : L('no start date', 'بلا تاريخ بداية')],
            [L('Debits', 'مدين'), s.total_debit, ''],
            [L('Credits', 'دائن'), s.total_credit, ''],
            [L('Closing balance', 'الرصيد الختامي'), s.closing_balance, balanceNote(s.closing_balance) || (s.to ? L(`at ${s.to}`, `في ${s.to}`) : '')],
          ].map(([label, value, hint]) => (
            <GlassCard key={label}>
              <p className="text-xs text-[color:var(--tx-3)]">{label}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-[color:var(--tx)]"><span dir="ltr">{money(value)}</span></p>
              {hint && <p className="text-[11px] text-[color:var(--tx-4)]">{hint}</p>}
            </GlassCard>
          ))}
        </div>

        {/* Advances on account (receipt or payment vouchers not allocated to a document, v25): beside the statement, not
            in its lines, because the statement is built from documents. Documents balance (all dates) less advances = net. */}
        {s.advances && s.advances.available === false && (
          <GlassCard pad><p className="text-xs text-[color:var(--tx)]" role="note">{L('Advances on account could not be loaded. The statement above is by documents only.', 'تعذر تحميل الدفعات المقدمة تحت الحساب. الكشف أعلاه بحسب المستندات فقط.')}</p></GlassCard>
        )}
        {s.advances && s.advances.available && s.advances.total !== 0 && (
          <GlassCard pad data-advances="yes">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{side === 'customer' ? L('Advances received on account', 'دفعات مقدمة مستلمة تحت الحساب') : L('Advances paid on account', 'دفعات مقدمة مدفوعة تحت الحساب')}</h2>
            <p className="mt-1 text-xs text-[color:var(--tx-3)]">{side === 'customer'
              ? L('Receipt vouchers of this customer not yet allocated to an invoice. They are owed back to the customer or will settle later invoices.', 'سندات قبض لهذا العميل لم تُخصص بعد لفاتورة. هي مستحقة للعميل أو ستسدد فواتير لاحقة.')
              : L('Payment vouchers to this supplier not yet allocated to an invoice. The supplier owes them back or they will settle later invoices.', 'سندات صرف لهذا المورد لم تُخصص بعد لفاتورة. هي مستحقة على المورد أو ستسدد فواتير لاحقة.')}</p>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[420px] text-sm">
                <thead><tr className="text-xs text-[color:var(--tx-3)]">
                  <th scope="col" className="px-2 py-1 text-start">{L('Voucher', 'السند')}</th><th scope="col" className="px-2 py-1 text-start">{L('Date', 'التاريخ')}</th>
                  <th scope="col" className="px-2 py-1 text-end">{L('Amount', 'المبلغ')}</th><th scope="col" className="px-2 py-1 text-end">{L('On account', 'تحت الحساب')}</th>
                </tr></thead>
                <tbody>
                  {s.advances.vouchers.map(a => (
                    <tr key={a.voucher_id} className="border-t border-[color:var(--bd)]">
                      <td className="px-2 py-1"><a className="text-[color:var(--pr)] hover:underline print:no-underline" dir="ltr" href={`${a.kind === 'receipt' ? '/receipts' : '/payments'}/${a.voucher_id}`}>{a.voucher_number}</a></td>
                      <td className="px-2 py-1" dir="ltr">{String(a.voucher_date || '').slice(0, 10)}</td>
                      <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{money(a.amount)}</td>
                      <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{money(a.unallocated)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <dl className="mt-2 grid gap-1 text-sm">
              <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Documents balance (all dates)', 'رصيد المستندات (كل التواريخ)')}</dt><dd className="tabular-nums" dir="ltr">{money(s.advances.documents_balance)}</dd></div>
              <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Less advances on account', 'ناقص الدفعات المقدمة تحت الحساب')}</dt><dd className="tabular-nums" dir="ltr">{money(s.advances.total)}</dd></div>
              <div className="flex justify-between gap-3 border-t border-[color:var(--bd)] pt-1 font-semibold"><dt>{L('Net balance', 'صافي الرصيد')}{balanceNote(s.advances.net_balance) ? ` (${balanceNote(s.advances.net_balance)})` : ''}</dt><dd className="tabular-nums" dir="ltr">{money(s.advances.net_balance)}</dd></div>
            </dl>
          </GlassCard>
        )}

        {/* Internal notes about how the statement was built: on screen only, never on the printed statement a customer receives. */}
        <GlassCard className="print:hidden">
          <div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-[color:var(--tx)]" role="note">
            <p>{T(LIMITATION)}</p>
            <p>{s.cutover_date
              ? L(`Documents counted: SmartLife documents dated before ${s.cutover_date} and Alfarooque documents posted on or after it — the same rule as the dashboard and the reports.`, `المستندات المحتسبة: مستندات SmartLife المؤرخة قبل ${s.cutover_date} ومستندات الفاروق المرحّلة في هذا التاريخ أو بعده، وهي القاعدة نفسها في لوحة المعلومات والتقارير.`)
              : L('Documents counted: SmartLife documents only (no cutover date is set) — the same rule as the dashboard and the reports.', 'المستندات المحتسبة: مستندات SmartLife فقط (لم يُحدد تاريخ التحويل)، وهي القاعدة نفسها في لوحة المعلومات والتقارير.')}</p>
            {s.difference_lines > 0 && <p>{L(`${s.difference_lines} line(s) marked “difference”: the document records a settled amount that the imported payment history does not show (or the reverse). The payment date is not known, so the line is shown on the document date.`, `${s.difference_lines} سطر بعلامة «فرق»: المستند يسجل مبلغاً مسدداً لا يظهر في سجل المدفوعات المستورد (أو العكس). تاريخ الدفع غير معروف، لذلك يظهر السطر بتاريخ المستند.`)}</p>}
            {s.unlinked_payments && s.unlinked_payments.count > 0 && <p>{L(`${s.unlinked_payments.count} imported payment row(s) in this party’s name, total ${money(s.unlinked_payments.amount)}, are not linked to a document and are not in this statement.`, `${s.unlinked_payments.count} سطر دفعات مستورد باسم هذا الطرف بإجمالي ${money(s.unlinked_payments.amount)} غير مرتبط بمستند وغير مشمول في هذا الكشف.`)}</p>}
            {(s.from || s.to) && Number(s.current_balance) !== Number(s.closing_balance) && <p>{L(`Balance for all dates: ${money(s.current_balance)}.`, `الرصيد لكل التواريخ: ${money(s.current_balance)}.`)}</p>}
          </div>

          {s.lines.length === 0 && <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No lines in this period. The opening and closing balance above still apply.', 'لا توجد أسطر في هذه الفترة. الرصيد الافتتاحي والختامي أعلاه ساريان.')}</p>}
          {s.lines.length > 0 && (
            <div className="stmt-scroll mt-4 overflow-x-auto">
              <table className="w-full min-w-[860px] text-sm">
                <caption className="sr-only">{T(cfg.title)}: {s.party}, {periodLabel(s.from, s.to, lang)}</caption>
                <thead><tr className="text-xs text-[color:var(--tx-3)]">
                  <th scope="col" className="px-2 py-2 text-start">{L('Date', 'التاريخ')}</th>
                  <th scope="col" className="px-2 py-2 text-start">{L('Type', 'النوع')}</th>
                  <th scope="col" className="px-2 py-2 text-start">{L('Document / reference', 'المستند / المرجع')}</th>
                  <th scope="col" className="px-2 py-2 text-start">{L('Description', 'البيان')}</th>
                  <th scope="col" className="px-2 py-2 text-end">{L('Debit', 'مدين')}</th>
                  <th scope="col" className="px-2 py-2 text-end">{L('Credit', 'دائن')}</th>
                  <th scope="col" className="px-2 py-2 text-end">{T(cfg.balance)}</th>
                  <th scope="col" className="px-2 py-2 print:hidden"><span className="sr-only">{L('Files', 'الملفات')}</span></th>
                </tr></thead>
                <tbody>
                  <tr className="border-t border-white/10 italic text-[color:var(--tx-2)]">
                    <td className="px-2 py-2 whitespace-nowrap tabular-nums" dir="ltr">{s.from || ''}</td>
                    <td className="px-2 py-2" colSpan={5}>{L('Opening balance', 'الرصيد الافتتاحي')}</td>
                    <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap" dir="ltr">{money(s.opening_balance)}</td>
                    <td className="print:hidden" />
                  </tr>
                  {s.lines.map(line => {
                    const href = documentHref(side, line.doc_key);
                    const fileApi = DOCUMENT_KINDS.includes(line.kind) ? attachmentsApi(side, line.doc_key) : null;
                    const isDoc = DOCUMENT_KINDS.includes(line.kind);
                    return (
                      <tr key={line.n} className="border-t border-white/10 align-top">
                        <td className="px-2 py-2 whitespace-nowrap tabular-nums" dir="ltr">{line.date || <span className="text-[color:var(--tx-4)]">{L('No date', 'بلا تاريخ')}</span>}</td>
                        <td className="px-2 py-2">
                          <GlassBadge tone={KIND_TONE[line.kind] || 'neutral'}>{T(kindLabel(side, line))}</GlassBadge>
                          <div className="mt-0.5 text-[11px] text-[color:var(--tx-4)]">{T(sourceLabel(line.source))}</div>
                        </td>
                        <td className="px-2 py-2" dir="ltr">
                          {href ? <Link className="underline" href={href} target={line.source === 'smartlife' ? '_blank' : undefined}>{line.doc_number || L('Open document', 'فتح المستند')}</Link> : (line.doc_number || '—')}
                          {!isDoc && line.reference && line.reference !== line.doc_number && <div className="text-xs text-[color:var(--tx-3)]">{line.reference}</div>}
                        </td>
                        <td className="px-2 py-2 text-[color:var(--tx-2)]" dir="auto">
                          {[line.description, line.method].filter(Boolean).join(' · ') || ''}
                          {line.source_amount !== null && line.source_amount !== undefined && Math.round(Number(line.source_amount) * 10000) % 100 !== 0 && (
                            <div className="text-[11px] text-[color:var(--tx-4)]" dir="ltr">{L('source amount', 'المبلغ في المصدر')} {Number(line.source_amount).toFixed(4)}</div>
                          )}
                        </td>
                        <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap" dir="ltr">{Number(line.debit) ? money(line.debit) : ''}</td>
                        <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap" dir="ltr">{Number(line.credit) ? money(line.credit) : ''}</td>
                        <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap font-medium" dir="ltr">{money(line.balance)}</td>
                        <td className="px-2 py-1 text-end print:hidden">
                          {fileApi && docPerm.view && (
                            <GlassButton size="sm" variant="secondary" onClick={() => setFiles({ api: fileApi, source: line.source, number: line.doc_number })}
                              aria-label={L(`Files of ${line.doc_number || 'this document'}`, `ملفات ${line.doc_number || 'هذا المستند'}`)}>{L('Files', 'الملفات')}</GlassButton>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-white/20 font-semibold">
                    <td className="px-2 py-2" colSpan={4}>{L('Totals', 'الإجمالي')} · {L(`${s.line_count} lines`, `${s.line_count} سطر`)}</td>
                    <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap" dir="ltr">{money(s.total_debit)}</td>
                    <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap" dir="ltr">{money(s.total_credit)}</td>
                    <td className="px-2 py-2" /><td className="print:hidden" />
                  </tr>
                  <tr className="font-semibold">
                    <td className="px-2 py-2 whitespace-nowrap tabular-nums" dir="ltr">{s.to || ''}</td>
                    <td className="px-2 py-2" colSpan={5}>{L('Closing balance', 'الرصيد الختامي')}{balanceNote(s.closing_balance) ? ` (${balanceNote(s.closing_balance)})` : ''}</td>
                    <td className="px-2 py-2 text-end tabular-nums whitespace-nowrap" dir="ltr">{money(s.closing_balance)}</td>
                    <td className="print:hidden" />
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </GlassCard>
      </>)}

      {files && (
        <GlassModal wide title={`${L('Files', 'الملفات')} · ${files.number || ''}`} onClose={() => setFiles(null)}>
          <DocumentAttachments bare api={files.api} source={files.source} moduleId={side === 'customer' ? 'sales-invoices' : 'purchases'} />
        </GlassModal>
      )}
    </div>
  );
}
