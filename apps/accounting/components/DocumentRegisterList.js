'use client';

/* The one list behind Sales Invoices and Purchase Invoices: native Alfarooque documents and imported SmartLife history
   together, filtered, sorted and paged by the server (/api/invoices/register, /api/bills/register). Print and PDF walk
   the same API under the same filters, so the export always matches the list.

   Filters live in the URL query, so a bookmark or a link from the dashboard reopens the same view. Rows link by id
   (doc_key), never by number. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useLiveData } from '@/lib/useLiveData';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassModal, GlassField, toast, GlassTh, GlassTd } from '@/components/glass';
import { exportReportPdf } from '@/lib/reportPdf';
import DateFilter, { dateFilterLabel } from '@/components/DateFilter';
import { resolveDateRange } from '@/lib/resolveDateRange';
import ListPagination from '@/components/ListPagination';
import { useLanguage } from '@/lib/i18n';
import { documentRequest, newIdempotencyKey } from '@/lib/documentActions';

const STATUSES = ['Draft', 'Posted', 'Unpaid', 'Partially Paid', 'Paid', 'Reversed'];
const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', Unpaid: 'غير مدفوعة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };
const SORTS = [
  ['date:desc', 'Newest first', 'الأحدث أولاً'], ['date:asc', 'Oldest first', 'الأقدم أولاً'],
  ['number:asc', 'Number A–Z', 'الرقم تصاعدياً'], ['number:desc', 'Number Z–A', 'الرقم تنازلياً'],
  ['total:desc', 'Highest total', 'الأعلى إجمالاً'], ['total:asc', 'Lowest total', 'الأقل إجمالاً'],
  ['party:asc', 'Party A–Z', 'الطرف أبجدياً'],
];
/* Why a listed document is or is not in dashboard, VAT and report totals (acc_document_register.totals_reason). */
const REASONS = {
  counted: ['Counted', 'محتسبة'],
  reversed: ['Not counted: reversed by its credit note (nets to zero)', 'غير محتسبة: عُكست بإشعار دائن (صافيها صفر)'],
  draft: ['Not counted: draft', 'غير محتسبة: مسودة'],
  native_no_cutover: ['Not counted: no cutover date set', 'غير محتسبة: لم يُحدد تاريخ التحويل'],
  native_before_cutover: ['Not counted: dated before cutover', 'غير محتسبة: قبل تاريخ التحويل'],
  imported_after_cutover: ['Not counted: imported, dated on/after cutover', 'غير محتسبة: مستوردة بعد تاريخ التحويل'],
};

function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Reversed' ? 'error' : s === 'Draft' ? 'neutral' : 'info'; }
function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

/* Settling an imported SmartLife document here after the cutover (supabase/acc-schema-v19-source-settlements.sql).
   The register row says what was settled here (settlement_state); the dialog below asks the server what is open and
   whether a settlement may be recorded, so the reasons shown are the server's own. */
const SETTLEMENT_STATE = {
  partial: ['Part settled here', 'مسدد جزئياً هنا', 'cyan'],
  settled: ['Settled here', 'مسدد هنا', 'emerald'],
  over_settled: ['Over-settled — review', 'تسوية زائدة — راجع', 'red'],
};
const SETTLEMENT_KIND = {
  receipt: ['Receipt', 'قبض'], payment: ['Payment', 'دفعة'],
  credit_payout: ['Credit paid out', 'صرف رصيد دائن'], credit_receipt: ['Credit received', 'استلام رصيد دائن'],
};
const AMOUNT_RE = /^\d{1,13}(\.\d{1,2})?$/;
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
/* What the row action does, from the sign of what is still open: [English, Arabic]. */
function settleActionLabel(sale, open) {
  if (open > 0) return sale ? ['Receive', 'قبض'] : ['Pay', 'دفع'];
  if (open < 0) return sale ? ['Pay out credit', 'صرف الرصيد الدائن'] : ['Receive credit', 'استلام الرصيد الدائن'];
  return ['Settlements', 'التسويات'];
}

function SettlementDialog({ row, sale, lang, onClose, onChanged }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const api = `/api/smartlife/${sale ? 'sales-invoices' : 'purchases'}/${encodeURIComponent(row.external_id)}/settlements`;
  /* Each settlement's voucher page: …/settlements/<payment id>/voucher (components/PaymentVoucher.js). */
  const voucherBase = `/smartlife/${sale ? 'sales-invoices' : 'purchases'}/${encodeURIComponent(row.external_id)}/settlements`;
  const [info, setInfo] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [form, setForm] = useState({ amount: '', date: localToday(), account_key: 'bank', reference: '', note: '' });
  const [key, setKey] = useState(() => newIdempotencyKey());
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [reversing, setReversing] = useState(null); // { id, reason }

  const apply = useCallback(next => {
    setInfo(next);
    setForm(f => ({ ...f, amount: next.can_settle ? next.max_amount : '' }));
  }, []);
  const load = useCallback(async () => {
    setLoadError('');
    try { apply(await documentRequest(api, 'GET')); }
    catch (e) { setLoadError(e.message || L('Could not load this document.', 'تعذر تحميل هذا المستند.')); }
  }, [api, apply]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const mayRecord = !!info?.permissions?.record;
  const open = Number(info?.open_amount || 0);
  const credit = open < 0;
  const canRecord = !!info?.can_settle && mayRecord;
  const amountText = String(form.amount).trim();
  const amountProblem = !canRecord || !amountText ? ''
    : !AMOUNT_RE.test(amountText) || Number(amountText) <= 0 ? L('Enter an amount above zero with at most 2 decimals.', 'أدخل مبلغاً أكبر من صفر بخانتين عشريتين على الأكثر.')
      : Number(amountText) > Number(info.max_amount) ? L(`The most that can be recorded is ${fmt(info.max_amount)}.`, `أقصى مبلغ يمكن تسجيله هو ${fmt(info.max_amount)}.`)
        : info.cutover_date && form.date && form.date < info.cutover_date ? L(`The date cannot be before the cutover date (${info.cutover_date}).`, `لا يمكن أن يسبق التاريخ تاريخ التحويل (${info.cutover_date}).`) : '';
  const verb = !info ? ['', ''] : credit ? (sale ? ['Pay out', 'صرف'] : ['Receive back', 'استلام']) : (sale ? ['Record receipt', 'تسجيل قبض'] : ['Record payment', 'تسجيل دفعة']);
  const blockedText = info?.blocked ? L(info.blocked.message, info.blocked.message_ar || info.blocked.message) : '';

  async function record(e) {
    e.preventDefault();
    if (!canRecord || busy || amountProblem || !amountText) return;
    setBusy(true); setFormError('');
    try {
      const r = await documentRequest(api, 'POST', { amount: amountText, date: form.date, account_key: form.account_key, reference: form.reference, note: form.note }, key);
      toast(`${r.payment?.payment_number || ''} ${L('recorded', 'تم التسجيل')}`.trim(), 'success');
      setKey(newIdempotencyKey());
      setForm(f => ({ ...f, reference: '', note: '' }));
      if (r.settlement) apply({ ...r.settlement, permissions: info.permissions, opening_balance_posted: info.opening_balance_posted }); else await load();
      onChanged();
    } catch (err) {
      /* The same key is kept: if the first request did reach the server, the retry returns that settlement. */
      setFormError(err.message || L('The settlement could not be recorded.', 'تعذر تسجيل التسوية.'));
      if (err.status === 409) load();
    } finally { setBusy(false); }
  }

  async function reverse() {
    if (!reversing || !reversing.reason.trim() || busy) return;
    setBusy(true); setFormError('');
    try {
      const r = await documentRequest(`${api}/${encodeURIComponent(reversing.id)}/reverse`, 'POST', { reason: reversing.reason.trim() });
      toast(`${r.payment?.payment_number || ''} ${L('reversed', 'تم العكس')}`.trim(), 'success');
      setReversing(null);
      if (r.settlement) apply({ ...r.settlement, permissions: info.permissions, opening_balance_posted: info.opening_balance_posted }); else await load();
      onChanged();
    } catch (err) { setFormError(err.message || L('The settlement could not be reversed.', 'تعذر عكس التسوية.')); }
    finally { setBusy(false); }
  }

  const figure = (label, value, strong) => (
    <div className="rounded-xl border border-[color:var(--bd)] p-2.5">
      <div className="text-[11px] text-[color:var(--tx-3)]">{label}</div>
      <div className={`tabular-nums ${strong ? 'text-base font-semibold text-[color:var(--tx)]' : 'text-sm text-[color:var(--tx)]'}`} dir="ltr">{value}</div>
    </div>
  );
  const title = `${L('SmartLife', 'سمارت لايف')} ${sale ? L('sales invoice', 'فاتورة مبيعات') : L('purchase invoice', 'فاتورة مشتريات')} ${row.number || row.external_id}`;

  return (
    <GlassModal title={title} onClose={onClose} footer={
      <div className="flex w-full flex-wrap justify-end gap-2">
        <GlassButton variant="secondary" onClick={onClose}>{L('Close', 'إغلاق')}</GlassButton>
        {canRecord && <GlassButton type="submit" form="source-settlement-form" disabled={busy || !amountText || !!amountProblem}>{busy ? L('Saving…', 'جارٍ الحفظ…') : L(verb[0], verb[1])}</GlassButton>}
      </div>}>
      {!info && !loadError && <p role="status" className="py-6 text-center text-sm text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</p>}
      {loadError && <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">{loadError} <button type="button" className="underline" onClick={load}>{L('Retry', 'إعادة المحاولة')}</button></div>}
      {info && (
        <div className="grid gap-4">
          <p className="text-xs text-[color:var(--tx-3)]">{info.document.party || '—'} · <span dir="ltr">{info.document.date || '—'}</span></p>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {figure(L('Total', 'الإجمالي'), `${info.document.currency} ${fmt(info.document.total_amount)}`)}
            {figure(L('Paid in SmartLife', 'المدفوع في سمارت لايف'), fmt(info.document.smartlife_paid_amount))}
            {figure(L('Recorded here', 'المسجل هنا'), fmt(info.settled_amount))}
            {figure(credit ? (sale ? L('Credit owed to the customer', 'رصيد دائن للعميل') : L('Credit owed by the supplier', 'رصيد دائن على المورد')) : L('Open amount', 'المبلغ المفتوح'), fmt(Math.abs(open)), true)}
          </div>

          {info.over_settled && <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">{blockedText}</div>}
          {!info.over_settled && info.blocked && <div role="status" className="rounded-xl border border-[color:var(--bd)] p-3 text-sm text-[color:var(--tx)]">{blockedText}</div>}
          {info.can_settle && !mayRecord && <div role="status" className="rounded-xl border border-[color:var(--bd)] p-3 text-sm text-[color:var(--tx)]">{L('You can view this document, but recording money needs the Record payment permission.', 'يمكنك عرض هذا المستند، لكن تسجيل المبالغ يتطلب صلاحية تسجيل الدفعات.')}</div>}
          {info.can_settle && info.opening_balance_posted === false && <p className="text-xs text-[color:var(--tx-3)]">{L('Opening balances have not been posted yet. Until they are, the ledger\'s receivables and payables do not hold the balance being settled.', 'لم تُرحَّل الأرصدة الافتتاحية بعد. إلى أن تُرحَّل لا تتضمن ذمم الأستاذ الرصيد الجاري تسويته.')}</p>}

          {canRecord && (
            <form id="source-settlement-form" onSubmit={record} className="grid gap-3" noValidate>
              <p className="text-xs text-[color:var(--tx-3)]">{credit
                ? (sale ? L('Pays the customer\'s credit out: cash or bank goes down, receivables go up towards zero.', 'يصرف الرصيد الدائن للعميل: ينقص النقد أو البنك وترتفع الذمم المدينة نحو الصفر.')
                  : L('Receives the supplier\'s credit back: cash or bank goes up, payables go up towards zero.', 'يستلم الرصيد الدائن من المورد: يزيد النقد أو البنك وترتفع الذمم الدائنة نحو الصفر.'))
                : (sale ? L('Receives money against this invoice: cash or bank goes up, receivables go down. Sales and VAT do not change.', 'يقبض مبلغاً مقابل هذه الفاتورة: يزيد النقد أو البنك وتنقص الذمم المدينة. لا تتغير المبيعات ولا الضريبة.')
                  : L('Pays this invoice: payables go down, cash or bank goes down. Purchases and VAT do not change.', 'يدفع هذه الفاتورة: تنقص الذمم الدائنة وينقص النقد أو البنك. لا تتغير المشتريات ولا الضريبة.'))}</p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <GlassField label={L(`Amount (up to ${fmt(info.max_amount)})`, `المبلغ (حتى ${fmt(info.max_amount)})`)} required>
                  <GlassInput autoFocus inputMode="decimal" dir="ltr" value={form.amount} aria-invalid={!!amountProblem} aria-describedby={amountProblem ? 'source-settlement-problem' : undefined}
                    onChange={e => setForm(f => ({ ...f, amount: e.target.value }))} />
                </GlassField>
                <GlassField label={L('Date', 'التاريخ')} required>
                  <GlassInput type="date" dir="ltr" value={form.date} min={info.cutover_date || undefined} onChange={e => setForm(f => ({ ...f, date: e.target.value }))} />
                </GlassField>
                <GlassField label={credit === sale ? L('Paid from', 'يُدفع من') : L('Received in', 'يُستلم في')} required>
                  <GlassSelect value={form.account_key} onChange={e => setForm(f => ({ ...f, account_key: e.target.value }))}>
                    <option value="bank">{L('Bank', 'البنك')}</option>
                    <option value="cash">{L('Cash', 'النقد')}</option>
                  </GlassSelect>
                </GlassField>
                <GlassField label={L('Reference', 'المرجع')}>
                  <GlassInput maxLength={120} value={form.reference} onChange={e => setForm(f => ({ ...f, reference: e.target.value }))} />
                </GlassField>
                <GlassField label={L('Note', 'ملاحظة')} className="sm:col-span-2">
                  <GlassInput maxLength={500} value={form.note} onChange={e => setForm(f => ({ ...f, note: e.target.value }))} />
                </GlassField>
              </div>
              {amountProblem && <p id="source-settlement-problem" role="alert" className="text-xs text-[#c2362f] dark:text-[#fca5a5]">{amountProblem}</p>}
            </form>
          )}
          {formError && <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">{formError}</div>}

          <section aria-label={L('Recorded here', 'المسجل هنا')}>
            <h3 className="mb-2 text-sm font-semibold text-[color:var(--tx)]">{L('Recorded here', 'المسجل هنا')}</h3>
            {!info.settlements.length && <p className="text-sm text-[color:var(--tx-3)]">{L('Nothing has been recorded here for this document.', 'لم يُسجَّل شيء هنا لهذا المستند.')}</p>}
            <ul className="grid gap-2">
              {info.settlements.map(s => {
                const kind = SETTLEMENT_KIND[s.kind] || [s.kind, s.kind];
                return (
                  <li key={s.id} className="rounded-xl border border-[color:var(--bd)] p-2.5 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="font-mono text-[color:var(--tx)]" dir="ltr">{s.number}</span>
                      <span className="tabular-nums text-[color:var(--tx)]" dir="ltr">{fmt(s.amount)}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[color:var(--tx-3)]">
                      <span>{L(kind[0], kind[1])}</span>
                      <span dir="ltr">{s.date}</span>
                      <span>{s.account_key === 'cash' ? L('Cash', 'النقد') : L('Bank', 'البنك')}</span>
                      {s.reference && <span className="break-all">{s.reference}</span>}
                      <GlassBadge tone={s.reversed ? 'red' : 'emerald'}>{s.reversed ? L('Reversed', 'معكوس') : L('In force', 'سارٍ')}</GlassBadge>
                      {/* The receipt or payment voucher of this settlement (View is enough). A reversed one prints marked REVERSED. */}
                      <span className="ms-auto flex flex-wrap items-center gap-2">
                        <a href={`${voucherBase}/${encodeURIComponent(s.id)}/voucher`} target="_blank" rel="noopener noreferrer"
                          className="rounded-lg border border-[color:var(--bd)] px-3 py-1.5 text-xs font-medium text-[color:var(--tx)] hover:bg-[color:var(--pr-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                          aria-label={L(`Print voucher ${s.number}`, `طباعة السند ${s.number}`)}>{L('Voucher', 'السند')}</a>
                        {/* A settlement made by a receipt or payment voucher (v25) is reversed through its voucher only. */}
                        {s.voucher && s.voucher.href && (
                          <a href={s.voucher.href} className="rounded-lg border border-[color:var(--bd)] px-3 py-1.5 text-xs font-medium text-[color:var(--pr)] hover:bg-[color:var(--pr-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                            aria-label={L(`Open voucher ${s.voucher.number || ''}`, `فتح السند ${s.voucher.number || ''}`)}>{L('Open voucher', 'فتح السند')}</a>
                        )}
                        {!s.voucher && !s.reversed && info.permissions?.reverse && reversing?.id !== s.id && (
                          <GlassButton variant="secondary" disabled={busy} onClick={() => setReversing({ id: s.id, reason: '' })}
                            aria-label={L(`Reverse ${s.number}`, `عكس ${s.number}`)}>{L('Reverse', 'عكس')}</GlassButton>
                        )}
                      </span>
                    </div>
                    {s.note && <div className="mt-1 break-words text-xs text-[color:var(--tx-3)]">{s.note}</div>}
                    {s.reversed && s.reversal_reason && <div className="mt-1 break-words text-xs text-[color:var(--tx-3)]">{L('Reason: ', 'السبب: ')}{s.reversal_reason}</div>}
                    {reversing?.id === s.id && (
                      <div className="mt-2 grid gap-2">
                        <GlassField label={L(`Reason for reversing ${s.number}`, `سبب عكس ${s.number}`)} required>
                          <GlassInput autoFocus maxLength={500} value={reversing.reason} onChange={e => setReversing(r => ({ ...r, reason: e.target.value }))}
                            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); reverse(); } }} />
                        </GlassField>
                        <div className="flex flex-wrap justify-end gap-2">
                          <GlassButton variant="secondary" disabled={busy} onClick={() => setReversing(null)}>{L('Cancel', 'إلغاء')}</GlassButton>
                          <GlassButton variant="danger" disabled={busy || !reversing.reason.trim()} onClick={reverse}>{busy ? L('Reversing…', 'جارٍ العكس…') : L('Reverse settlement', 'عكس التسوية')}</GlassButton>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </div>
      )}
    </GlassModal>
  );
}

function initialFilters() {
  if (typeof window === 'undefined') return {};
  const q = new URLSearchParams(window.location.search);
  return {
    search: q.get('search') || '', status: q.get('status') || '', source: q.get('source') || '',
    inTotals: q.get('inTotals') || '', sort: q.get('sort') && q.get('dir') ? `${q.get('sort')}:${q.get('dir')}` : 'date:desc',
    page: Math.max(1, parseInt(q.get('page') || '1', 10) || 1), pageSize: parseInt(q.get('pageSize') || '25', 10) || 25,
    dateFrom: q.get('dateFrom') || '', dateTo: q.get('dateTo') || '',
  };
}

export default function DocumentRegisterList({ kind, reloadToken = 0, renderNativeActions, onCapabilities, canExport = false, canCorrect = false }) {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const sale = kind === 'sale';
  const api = sale ? '/api/invoices/register' : '/api/bills/register';
  const partyLabel = sale ? L('Customer', 'العميل') : L('Supplier', 'المورد');

  const [ready, setReady] = useState(false);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [source, setSource] = useState('');
  const [inTotals, setInTotals] = useState('');
  const [sort, setSort] = useState('date:desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [dateFilter, setDateFilter] = useState({ preset: 'all', from: null, to: null });
  const [reportBusy, setReportBusy] = useState('');
  const [correcting, setCorrecting] = useState(null); // { row, field, value, reason }
  const [savingCorrection, setSavingCorrection] = useState(false);
  const [settling, setSettling] = useState(null); // the imported row whose settlement dialog is open

  /* Read the bookmark / deep-link filters once on mount. */
  useEffect(() => {
    const f = initialFilters();
    setSearch(f.search); setStatus(f.status); setSource(f.source); setInTotals(f.inTotals); setSort(f.sort);
    setPage(f.page); setPageSize(f.pageSize);
    if (f.dateFrom || f.dateTo) setDateFilter({ preset: 'custom', from: f.dateFrom || null, to: f.dateTo || null });
    setReady(true);
  }, []);

  const { from: dateFrom, to: dateTo } = resolveDateRange(dateFilter);
  const params = useMemo(() => {
    const [sortKey, dir] = sort.split(':');
    const p = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort: sortKey, dir });
    if (search.trim()) p.set('search', search.trim());
    if (status) p.set('status', status);
    if (source) p.set('source', source);
    if (inTotals) p.set('inTotals', inTotals);
    if (dateFrom) p.set('dateFrom', dateFrom);
    if (dateTo) p.set('dateTo', dateTo);
    return p;
  }, [page, pageSize, sort, search, status, source, inTotals, dateFrom, dateTo]);

  /* Keep the address bar in step so the current view can be bookmarked or shared. */
  useEffect(() => {
    if (!ready) return;
    const p = new URLSearchParams(params);
    if (p.get('page') === '1') p.delete('page');
    if (p.get('pageSize') === '25') p.delete('pageSize');
    if (p.get('sort') === 'date' && p.get('dir') === 'desc') { p.delete('sort'); p.delete('dir'); }
    const qs = p.toString();
    window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : ''));
  }, [params, ready]);

  const { data, error, refresh } = useLiveData(ready ? `${api}?${params}` : null, 15000);
  useEffect(() => { if (reloadToken) refresh(); }, [reloadToken]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (data?.capabilities && onCapabilities) onCapabilities(data.capabilities); }, [data?.capabilities]); // eslint-disable-line react-hooks/exhaustive-deps

  const rows = data?.documents || [];
  const total = Number(data?.total) || 0;
  const cutover = data?.cutover_date || null;
  const loading = ready && !data && !error;

  async function fetchAll() {
    const all = [];
    for (let p = 1; p <= 200; p += 1) {
      const qp = new URLSearchParams(params); qp.set('page', String(p)); qp.set('pageSize', '500'); qp.set('purpose', 'export');
      const res = await fetch(`${api}?${qp}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || 'Could not load the documents for the report.');
      const batch = Array.isArray(body.documents) ? body.documents : [];
      all.push(...batch);
      if (batch.length < 500 || all.length >= Number(body.total || 0)) break;
    }
    return all;
  }

  async function runReport(action) {
    setReportBusy(action);
    try {
      const all = await fetchAll();
      const title = (sale ? 'Sales Invoices' : 'Purchase Invoices')
        + (source ? ` — Source: ${source === 'native' ? 'Alfarooque' : 'SmartLife (imported)'}` : '')
        + (status ? ` — ${status}` : '')
        + (dateFilter.preset !== 'all' ? ` — Period: ${dateFilterLabel(dateFilter, t, lang)}` : '')
        + (search.trim() ? ` — Search: "${search.trim()}"` : '');
      const rows = all.map(r => ({
        ...r, numberText: r.number || 'Draft', totalText: `${r.currency || 'SAR'} ${fmt(r.total_amount)}`,
        balanceText: fmt(r.balance_amount), sourceText: r.source === 'native' ? 'Alfarooque' : 'SmartLife',
        totalsText: r.in_totals ? 'Yes' : 'No',
      }));
      if (action === 'excel') {
        /* Same filtered rows as Print/PDF; amounts as numbers so Excel can total them. Headers, sheet name and the
           status/source/totals words follow the selected language, as the on-screen table does. */
        const response = await fetch('/api/export/xlsx', {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sheetName: sale ? L('Sales Invoices', 'فواتير المبيعات') : L('Purchase Invoices', 'فواتير المشتريات'),
            filename: sale ? 'sales-invoices.xlsx' : 'purchase-invoices.xlsx', rtl: lang === 'ar',
            columns: [
              { key: 'numberText', header: L('Number', 'الرقم') }, { key: 'party', header: partyLabel }, { key: 'doc_date', header: L('Date', 'التاريخ') },
              { key: 'currency', header: L('Currency', 'العملة') }, { key: 'total', header: L('Total', 'الإجمالي') }, { key: 'balance', header: L('Balance', 'المتبقي') },
              { key: 'status', header: L('Status', 'الحالة') }, { key: 'sourceText', header: L('Source', 'المصدر') }, { key: 'totalsText', header: L('In totals', 'ضمن الإجماليات') },
            ],
            rows: rows.map(r => ({ numberText: r.number || L('Draft', 'مسودة'), party: r.party, doc_date: r.doc_date, currency: r.currency || 'SAR',
              total: Number(r.total_amount || 0), balance: Number(r.balance_amount || 0), status: L(r.status, STATUS_AR[r.status] || r.status),
              sourceText: r.source === 'native' ? L('Alfarooque', 'الفاروق') : L('SmartLife', 'سمارت لايف'), totalsText: r.in_totals ? L('Yes', 'نعم') : L('No', 'لا') })),
          }),
        });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not generate the Excel file.');
        const url = URL.createObjectURL(await response.blob());
        const a = document.createElement('a'); a.href = url; a.download = sale ? 'sales-invoices.xlsx' : 'purchase-invoices.xlsx'; a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return;
      }
      await exportReportPdf({
        title,
        columns: [
          { key: 'numberText', header: 'Number' }, { key: 'party', header: sale ? 'Customer' : 'Supplier' },
          { key: 'doc_date', header: 'Date' }, { key: 'totalText', header: 'Total' }, { key: 'balanceText', header: 'Balance' },
          { key: 'status', header: 'Status' }, { key: 'sourceText', header: 'Source' }, { key: 'totalsText', header: 'In totals' },
        ],
        rows,
        totals: [['Documents exported', String(all.length)]],
        fileName: sale ? 'sales-invoices.pdf' : 'purchase-invoices.pdf', action,
      });
    } catch (e) { toast(e.message || 'Could not generate report.', 'error'); }
    finally { setReportBusy(''); }
  }

  const reset = fn => v => { fn(v); setPage(1); };

  /* Local correction of an imported document (party shown, due date, note). Stored beside the SmartLife record, never
     in it; amounts and status cannot be corrected, so totals do not change. An empty value withdraws the correction. */
  async function saveCorrection() {
    const c = correcting;
    setSavingCorrection(true);
    try {
      const res = await fetch(`${api}/corrections`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ external_id: c.row.external_id, field: c.field, value: c.value.trim() ? c.value.trim() : null, reason: c.reason }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      toast(body.withdrawn ? L('Correction withdrawn.', 'تم سحب التصحيح.') : L('Correction saved. SmartLife is unchanged.', 'تم حفظ التصحيح. لم يتغير سمارت لايف.'), 'success');
      setCorrecting(null); refresh();
    } catch (e) { toast(e.message, 'error'); }
    finally { setSavingCorrection(false); }
  }

  return (
    <GlassCard>
      <div className="mb-3 rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">
        {cutover
          ? L(`Totals rule: SmartLife documents dated before ${cutover} and posted Alfarooque documents dated from ${cutover} count in dashboard, VAT and report totals. The Totals column shows why any other document is listed but not counted.`,
              `قاعدة الإجماليات: تُحتسب مستندات سمارت لايف المؤرخة قبل ${cutover} ومستندات الفاروق المرحّلة اعتباراً من ${cutover} في لوحة التحكم والضريبة والتقارير. يوضح عمود الإجماليات سبب عدم احتساب أي مستند آخر.`)
          : L('Totals rule: no cutover date is set, so dashboard, VAT and report totals use SmartLife documents only. Alfarooque documents are listed but not counted until a cutover date is approved.',
              'قاعدة الإجماليات: لم يُحدد تاريخ التحويل، لذا تعتمد لوحة التحكم والضريبة والتقارير على مستندات سمارت لايف فقط. تظهر مستندات الفاروق دون احتسابها حتى يُعتمد تاريخ التحويل.')}
        {' '}
        {cutover
          ? (sale ? L(`Money against an open SmartLife invoice dated before ${cutover} is received here (Receive), and a customer credit is paid out here.`, `تُقبض هنا المبالغ مقابل فواتير سمارت لايف المفتوحة المؤرخة قبل ${cutover} (قبض)، ويُصرف هنا الرصيد الدائن للعميل.`)
            : L(`An open SmartLife purchase invoice dated before ${cutover} is paid here (Pay), and a supplier credit is received here.`, `تُدفع هنا فواتير مشتريات سمارت لايف المفتوحة المؤرخة قبل ${cutover} (دفع)، ويُستلم هنا الرصيد الدائن من المورد.`))
          : L('No cutover date is set: payments against SmartLife documents are still recorded in SmartLife, not here.', 'لم يُحدد تاريخ التحويل: ما زالت المدفوعات على مستندات سمارت لايف تُسجَّل في سمارت لايف وليس هنا.')}
      </div>

      <div className="mb-4 flex flex-wrap gap-3">
        <GlassInput placeholder={L(`Search number or ${sale ? 'customer' : 'supplier'}…`, sale ? 'ابحث بالرقم أو العميل…' : 'ابحث بالرقم أو المورد…')} aria-label={L('Search', 'بحث')}
          value={search} onChange={e => reset(setSearch)(e.target.value)} className="min-w-48 flex-1" />
        <GlassSelect aria-label={L('Status', 'الحالة')} value={status} onChange={e => reset(setStatus)(e.target.value)}>
          <option value="">{L('All statuses', 'كل الحالات')}</option>
          {STATUSES.map(s => <option key={s} value={s}>{L(s, STATUS_AR[s])}</option>)}
        </GlassSelect>
        <GlassSelect aria-label={L('Source', 'المصدر')} value={source} onChange={e => reset(setSource)(e.target.value)}>
          <option value="">{L('All sources', 'كل المصادر')}</option>
          <option value="native">{L('Alfarooque', 'الفاروق')}</option>
          <option value="smartlife">{L('SmartLife (imported)', 'سمارت لايف (مستوردة)')}</option>
        </GlassSelect>
        <GlassSelect aria-label={L('In totals', 'ضمن الإجماليات')} value={inTotals} onChange={e => reset(setInTotals)(e.target.value)}>
          <option value="">{L('Counted or not', 'محتسبة أو لا')}</option>
          <option value="yes">{L('Counted in totals', 'محتسبة في الإجماليات')}</option>
          <option value="no">{L('Not counted', 'غير محتسبة')}</option>
        </GlassSelect>
        <GlassSelect aria-label={L('Sort', 'الترتيب')} value={sort} onChange={e => reset(setSort)(e.target.value)}>
          {SORTS.map(([v, en, ar]) => <option key={v} value={v}>{L(en, ar)}</option>)}
        </GlassSelect>
        <DateFilter value={dateFilter} onChange={v => reset(setDateFilter)(v)} t={t} lang={lang} />
        {canExport && <GlassButton variant="secondary" onClick={() => runReport('print')} disabled={!total || !!reportBusy}>{reportBusy === 'print' ? L('Preparing…', 'جارٍ التحضير…') : L('Print', 'طباعة')}</GlassButton>}
        {canExport && <GlassButton variant="secondary" onClick={() => runReport('save')} disabled={!total || !!reportBusy}>{reportBusy === 'save' ? L('Generating…', 'جارٍ الإنشاء…') : L('Download PDF', 'تنزيل PDF')}</GlassButton>}
        {canExport && <GlassButton variant="secondary" onClick={() => runReport('excel')} disabled={!total || !!reportBusy}>{reportBusy === 'excel' ? L('Generating…', 'جارٍ الإنشاء…') : L('Excel', 'إكسل')}</GlassButton>}
      </div>

      {error && <div role="alert" className="mb-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">{L('Could not load the documents. ', 'تعذر تحميل المستندات. ')}<button type="button" className="underline" onClick={refresh}>{L('Retry', 'إعادة المحاولة')}</button></div>}

      <div className="overflow-x-auto"><table className="w-full min-w-[56rem] text-sm">
        <thead>
          <tr className="border-b border-[color:var(--bd)]">
            <GlassTh>{L('Number', 'الرقم')}</GlassTh>
            <GlassTh>{partyLabel}</GlassTh>
            <GlassTh>{L('Date', 'التاريخ')}</GlassTh>
            <GlassTh className="text-end">{L('Total', 'الإجمالي')}</GlassTh>
            <GlassTh className="text-end">{L('Balance', 'المتبقي')}</GlassTh>
            <GlassTh>{L('Status', 'الحالة')}</GlassTh>
            <GlassTh>{L('Source', 'المصدر')}</GlassTh>
            <GlassTh>{L('Totals', 'الإجماليات')}</GlassTh>
            <GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
          </tr>
        </thead>
        <tbody>
          {rows.map(r => {
            const reason = REASONS[r.totals_reason] || [r.totals_reason, r.totals_reason];
            const native = r.source === 'native';
            /* Imported rows: what was settled here, and whether money can be recorded against the row here. The
               register carries settlement_state only once migration v19 is applied. */
            const settledHere = !native && SETTLEMENT_STATE[r.settlement_state];
            const openAmount = Number(r.balance_amount || 0);
            const settleable = !native && r.settlement_state !== undefined && r.settlement_state !== null && !!cutover
              && (openAmount !== 0 || r.settlement_state !== 'none');
            const afterCutover = settleable && (!r.doc_date || r.doc_date >= cutover) && r.settlement_state === 'none';
            const settleLabel = settleActionLabel(sale, openAmount);
            return (
              <tr key={r.doc_key} className="border-b border-[color:var(--bd)] hover:bg-[color:var(--pr-soft)]">
                <GlassTd className="font-mono"><Link className="hover:underline" href={r.href}>{r.number || L('Draft', 'مسودة')}</Link>{r.reversal_number && <div className="text-[11px] text-[color:var(--tx-3)]">{L('Credit note', 'إشعار دائن')} {r.reversal_number}</div>}</GlassTd>
                <GlassTd className="max-w-64 truncate" title={r.source_party ? L(`SmartLife: ${r.source_party}`, `سمارت لايف: ${r.source_party}`) : (r.party || '')}>
                  {r.party || '—'}
                  {r.corrected && <GlassBadge tone={r.correction_conflict ? 'error' : 'info'} className="ms-1" title={r.local_note || ''}>{r.correction_conflict ? L('Source changed', 'تغيّر المصدر') : L('Corrected', 'مصحح')}</GlassBadge>}
                </GlassTd>
                <GlassTd className="whitespace-nowrap">{r.doc_date || '—'}</GlassTd>
                <GlassTd className="whitespace-nowrap text-end tabular-nums" dir="ltr">{r.currency || 'SAR'} {fmt(r.total_amount)}</GlassTd>
                <GlassTd className="whitespace-nowrap text-end tabular-nums" dir="ltr">{fmt(r.balance_amount)}</GlassTd>
                <GlassTd>
                  <GlassBadge tone={statusTone(r.status)}>{L(r.status, STATUS_AR[r.status] || r.status)}</GlassBadge>
                  {settledHere && <GlassBadge tone={settledHere[2]} className="ms-1"
                    title={L(`Balance in SmartLife ${fmt(r.source_balance_amount)}; recorded here ${fmt(r.settled_amount)}`, `الرصيد في سمارت لايف ${fmt(r.source_balance_amount)}؛ المسجل هنا ${fmt(r.settled_amount)}`)}>{L(settledHere[0], settledHere[1])}</GlassBadge>}
                </GlassTd>
                <GlassTd><GlassBadge tone={native ? 'success' : 'neutral'}>{native ? L('Alfarooque', 'الفاروق') : L('SmartLife', 'سمارت لايف')}</GlassBadge></GlassTd>
                <GlassTd className="text-xs" title={L(reason[0], reason[1])}><span className={r.in_totals ? '' : 'text-[color:var(--tx-3)]'}>{L(reason[0], reason[1])}</span></GlassTd>
                <GlassTd>
                  <div className="flex flex-wrap gap-1">
                    <Link href={r.href}><GlassButton variant="secondary" size="sm">{native ? L('View', 'عرض') : L('View · PDF', 'عرض · PDF')}</GlassButton></Link>
                    {native && renderNativeActions && renderNativeActions({ ...r, id: r.native_id })}
                    {settleable && !afterCutover && <GlassButton variant="secondary" size="sm" onClick={() => setSettling(r)}
                      aria-label={`${L(settleLabel[0], settleLabel[1])} — ${r.number || r.external_id}`}>{L(settleLabel[0], settleLabel[1])}</GlassButton>}
                    {afterCutover && <GlassButton variant="secondary" size="sm" disabled
                      title={L('Dated on or after the cutover: not part of the balances brought over, so it cannot be settled here.', 'مؤرخ في تاريخ التحويل أو بعده: ليس ضمن الأرصدة المنقولة، فلا يمكن تسويته هنا.')}>{L(settleLabel[0], settleLabel[1])}</GlassButton>}
                    {!native && canCorrect && <GlassButton variant="secondary" size="sm" onClick={() => setCorrecting({ row: r, field: 'party_name', value: '', reason: '' })}>{L('Correct', 'تصحيح')}</GlassButton>}
                  </div>
                </GlassTd>
              </tr>
            );
          })}
          {loading && <tr><td colSpan={9} className="py-8 text-center text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</td></tr>}
          {!loading && !error && !rows.length && <tr><td colSpan={9} className="py-8 text-center text-[color:var(--tx-3)]">{L('No documents match these filters.', 'لا توجد مستندات تطابق عوامل التصفية.')}</td></tr>}
        </tbody>
      </table></div>

      {correcting && (
        <GlassModal title={L(`Local correction — ${correcting.row.number}`, `تصحيح محلي — ${correcting.row.number}`)} onClose={() => setCorrecting(null)} footer={
          <div className="flex justify-end gap-2">
            <GlassButton variant="secondary" onClick={() => setCorrecting(null)}>{L('Cancel', 'إلغاء')}</GlassButton>
            <GlassButton onClick={saveCorrection} disabled={savingCorrection || !correcting.reason.trim()}>{savingCorrection ? L('Saving…', 'جارٍ الحفظ…') : L('Save correction', 'حفظ التصحيح')}</GlassButton>
          </div>}>
          <p className="mb-3 text-xs text-[color:var(--tx-3)]">{L('This changes only what Alfarooque shows. The SmartLife record, its amounts and the totals stay as imported. If SmartLife later changes the same field, the list marks it "Source changed".', 'يغيّر هذا ما يعرضه نظام الفاروق فقط. يبقى سجل سمارت لايف ومبالغه والإجماليات كما استُوردت. إذا غيّر سمارت لايف الحقل نفسه لاحقاً تُعلَّم القائمة بـ "تغيّر المصدر".')}</p>
          <div className="grid gap-3">
            <GlassField label={L('Field', 'الحقل')}>
              <GlassSelect value={correcting.field} onChange={e => setCorrecting(c => ({ ...c, field: e.target.value }))}>
                <option value="party_name">{partyLabel}</option>
                <option value="due_date">{L('Due date', 'تاريخ الاستحقاق')}</option>
                <option value="note">{L('Note', 'ملاحظة')}</option>
              </GlassSelect>
            </GlassField>
            <GlassField label={L('Corrected value (leave empty to withdraw)', 'القيمة المصححة (اتركها فارغة للسحب)')}>
              <GlassInput type={correcting.field === 'due_date' ? 'date' : 'text'} value={correcting.value} onChange={e => setCorrecting(c => ({ ...c, value: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Reason', 'السبب')} required>
              <GlassInput value={correcting.reason} onChange={e => setCorrecting(c => ({ ...c, reason: e.target.value }))} />
            </GlassField>
          </div>
        </GlassModal>
      )}

      {settling && <SettlementDialog row={settling} sale={sale} lang={lang} onClose={() => setSettling(null)} onChanged={refresh} />}

      <ListPagination page={page} pageSize={pageSize} total={total} onPage={setPage} onPageSize={v => { setPageSize(v); setPage(1); }} label={L('documents', 'مستند')} />
    </GlassCard>
  );
}
