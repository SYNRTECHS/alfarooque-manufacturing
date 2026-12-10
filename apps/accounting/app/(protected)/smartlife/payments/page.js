'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassBadge, GlassTabs } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

/* Payments: SmartLife's payment history as imported through Settings → Data import. Two views of the same money:
   payment rows (the part of a voucher allocated to one invoice) and vouchers (the cash or bank movement, with its
   ledger entry). Read-only; the figures are SmartLife's own and carry no posting here. */

const API = '/api/smartlife/payments/history';
const money = v => Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const when = v => String(v || '').slice(0, 16).replace('T', ' ');

export default function PaymentHistoryPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [view, setView] = useState('payments');
  const [filters, setFilters] = useState({ q: '', kind: '', linked: '', from: '', to: '' });
  const [applied, setApplied] = useState(filters);
  const [page, setPage] = useState(1);
  const [state, setState] = useState({ loading: true, error: '', rows: [], total: 0, pageSize: 50 });

  useEffect(() => {
    let live = true;
    setState(s => ({ ...s, loading: true, error: '' }));
    const params = new URLSearchParams({ view, page: String(page) });
    for (const [k, v] of Object.entries(applied)) if (v) params.set(k, v);
    fetch(`${API}?${params}`, { credentials: 'same-origin' })
      .then(async res => {
        const body = (res.headers.get('content-type') || '').includes('application/json') ? await res.json().catch(() => ({})) : {};
        if (!res.ok) throw new Error(body.error || L('Payment history could not be loaded.', 'تعذر تحميل سجل المدفوعات.'));
        if (live) setState({ loading: false, error: '', rows: body.rows || [], total: body.total_rows || 0, pageSize: body.page_size || 50 });
      })
      .catch(e => { if (live) setState(s => ({ ...s, loading: false, error: e.message, rows: [] })); });
    return () => { live = false; };
  }, [view, page, applied]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = key => e => setFilters(f => ({ ...f, [key]: e.target.value }));
  const apply = e => { e.preventDefault(); setPage(1); setApplied(filters); };
  const switchView = v => { setView(v); setPage(1); const cleared = { ...filters, kind: '' }; setFilters(cleared); setApplied(cleared); };
  const pages = Math.max(1, Math.ceil(state.total / state.pageSize));
  const docHref = r => (r.document_external_id ? (r.doc_type === 'invoice' ? `/smartlife/sales-invoices/${r.document_external_id}/print` : `/smartlife/purchases/${r.document_external_id}/print`) : null);
  const kindLabel = k => ({ received: L('Received', 'قبض'), sent: L('Paid out', 'صرف'), returned: L('Refund', 'مرتجع'), receipt: L('Receipt voucher', 'سند قبض'), payment: L('Payment voucher', 'سند صرف') }[k] || k);
  const kindTone = k => ({ received: 'emerald', receipt: 'emerald', sent: 'cyan', payment: 'cyan', returned: 'amber' }[k] || 'neutral');

  return (
    <div className="space-y-5">
      <PageHeader
        title={L('Payments', 'المدفوعات')}
        description={L('SmartLife payment history, imported from its payments report and vouchers. Read-only.', 'سجل مدفوعات SmartLife المستورد من تقرير الدفعات والسندات. للعرض فقط.')}
        actions={<Link href="/settings/data-import"><GlassButton variant="secondary">{L('Import', 'استيراد')}</GlassButton></Link>}
      />

      <GlassTabs value={view} onChange={switchView} items={[{ value: 'payments', label: L('Payment rows', 'أسطر الدفعات') }, { value: 'vouchers', label: L('Vouchers', 'السندات') }]} />

      <GlassCard>
        <form onSubmit={apply} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6" role="search">
          <label className="lg:col-span-2 text-xs text-[color:var(--tx-3)]">{L('Search party, reference or voucher number', 'بحث بالطرف أو المرجع أو رقم السند')}
            <GlassInput value={filters.q} onChange={set('q')} className="mt-1" />
          </label>
          <label className="text-xs text-[color:var(--tx-3)]">{L('Type', 'النوع')}
            <GlassSelect value={filters.kind} onChange={set('kind')} className="mt-1">
              <option value="">{L('All', 'الكل')}</option>
              {(view === 'payments' ? ['received', 'sent', 'returned'] : ['receipt', 'payment']).map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}
            </GlassSelect>
          </label>
          <label className="text-xs text-[color:var(--tx-3)]">{L('Document link', 'ربط المستند')}
            <GlassSelect value={filters.linked} onChange={set('linked')} className="mt-1">
              <option value="">{L('All', 'الكل')}</option><option value="yes">{L('Linked', 'مرتبط')}</option><option value="no">{L('Not linked', 'غير مرتبط')}</option>
            </GlassSelect>
          </label>
          <label className="text-xs text-[color:var(--tx-3)]">{L('From', 'من')}<GlassInput type="date" value={filters.from} onChange={set('from')} className="mt-1" dir="ltr" /></label>
          <label className="text-xs text-[color:var(--tx-3)]">{L('To', 'إلى')}<GlassInput type="date" value={filters.to} onChange={set('to')} className="mt-1" dir="ltr" /></label>
          <div className="sm:col-span-2 lg:col-span-6"><GlassButton type="submit">{L('Apply', 'تطبيق')}</GlassButton></div>
        </form>
      </GlassCard>

      <GlassCard>
        {state.loading && <p className="py-8 text-center text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p>}
        {!state.loading && state.error && <p role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">{state.error}</p>}
        {!state.loading && !state.error && state.rows.length === 0 && (
          <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">
            {state.total === 0 && !Object.values(applied).some(Boolean)
              ? L('No payment history has been imported. An administrator can import it in Settings → Data import.', 'لم يُستورد سجل مدفوعات. يستطيع المدير استيراده من الإعدادات ← استيراد البيانات.')
              : L('No rows match these filters.', 'لا توجد أسطر مطابقة لهذه الفلاتر.')}
          </p>
        )}
        {!state.loading && !state.error && state.rows.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px] text-sm">
              <caption className="sr-only">{view === 'payments' ? L('Payment rows', 'أسطر الدفعات') : L('Vouchers', 'السندات')}</caption>
              <thead><tr className="text-xs text-[color:var(--tx-3)]">
                <th scope="col" className="px-2 py-2 text-start">{L('Date', 'التاريخ')}</th>
                <th scope="col" className="px-2 py-2 text-start">{L('Type', 'النوع')}</th>
                <th scope="col" className="px-2 py-2 text-start">{L('Voucher #', 'رقم السند')}</th>
                <th scope="col" className="px-2 py-2 text-start">{view === 'payments' ? L('Document', 'المستند') : L('Reference', 'المرجع')}</th>
                <th scope="col" className="px-2 py-2 text-start">{L('Party', 'الطرف')}</th>
                <th scope="col" className="px-2 py-2 text-start">{view === 'payments' ? L('Method', 'طريقة الدفع') : L('Cash / bank account', 'حساب النقد / البنك')}</th>
                <th scope="col" className="px-2 py-2 text-end">{L('Amount', 'المبلغ')}</th>
              </tr></thead>
              <tbody>{state.rows.map(r => {
                const kind = view === 'payments' ? r.payment_kind : r.voucher_kind;
                const href = docHref(r);
                return (
                  <tr key={r.external_id} className="border-t border-white/10 align-top">
                    <td className="px-2 py-2 whitespace-nowrap tabular-nums" dir="ltr">{when(view === 'payments' ? r.payment_date : r.voucher_date)}</td>
                    <td className="px-2 py-2"><GlassBadge tone={kindTone(kind)}>{kindLabel(kind)}</GlassBadge></td>
                    <td className="px-2 py-2 tabular-nums" dir="ltr">{r.voucher_number || '—'}</td>
                    <td className="px-2 py-2" dir="ltr">
                      {view === 'payments'
                        ? <>{href ? <Link className="underline" href={href} target="_blank">{r.doc_type === 'invoice' ? 'S' : 'P'}-{r.document_reference}</Link> : <span>{r.doc_type === 'invoice' ? 'S' : 'P'}-{r.document_reference}</span>}
                            {!r.document_external_id && <span className="ms-1 text-xs text-amber-300">{L('(document not imported)', '(المستند غير مستورد)')}</span>}</>
                        : <>{r.reference || '—'}{href && <Link className="ms-1 underline" href={href} target="_blank">{L('open', 'فتح')}</Link>}
                            {r.journal_entry_id && <span className="ms-1 text-xs text-[color:var(--tx-4)]">{L('entry', 'قيد')} {r.journal_entry_id}</span>}</>}
                    </td>
                    <td className="px-2 py-2">{(view === 'payments' ? r.party_name : r.party_account_name) || '—'}
                      {(r.note || r.notes) && <div className="text-xs text-[color:var(--tx-4)] whitespace-pre-line">{r.note || r.notes}</div>}</td>
                    <td className="px-2 py-2">{(view === 'payments' ? r.payment_method : r.cash_account_name) || <span className="text-[color:var(--tx-4)]">{L('Not recorded', 'غير مسجل')}</span>}</td>
                    <td className={`px-2 py-2 text-end tabular-nums whitespace-nowrap ${Number(r.amount) < 0 ? 'text-amber-300' : ''}`} dir="ltr">{money(r.amount)}</td>
                  </tr>
                );
              })}</tbody>
            </table>
          </div>
        )}
        {!state.loading && !state.error && state.total > 0 && (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-[color:var(--tx-3)]">
            <span dir="ltr">{((page - 1) * state.pageSize + 1).toLocaleString('en-US')}–{Math.min(page * state.pageSize, state.total).toLocaleString('en-US')} / {state.total.toLocaleString('en-US')}</span>
            <div className="flex gap-2">
              <GlassButton variant="secondary" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>{L('Previous', 'السابق')}</GlassButton>
              <GlassButton variant="secondary" disabled={page >= pages} onClick={() => setPage(p => p + 1)}>{L('Next', 'التالي')}</GlassButton>
            </div>
          </div>
        )}
      </GlassCard>
    </div>
  );
}
