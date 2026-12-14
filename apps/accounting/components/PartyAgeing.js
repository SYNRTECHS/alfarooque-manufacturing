'use client';

/* Receivables or payables ageing: every open document of each party on a date, by days overdue. One component for
   both sides (side = 'customer' | 'supplier'). A calculated report: nothing is added or edited here.
   Figures: GET /api/smartlife/<customers|suppliers>/ageing (lib/ageingRoutes.js), which reads the register through the
   database function acc_report_aging (migration v23). The rows, the buckets and the totals are built by lib/ageing.js,
   the same function the Excel export uses; the search narrows those rows with the same function, so the screen, the
   print and the workbook cannot differ. Each party opens its statement; each document opens itself. */

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';
import { INVOICE_COMPANY } from '@/lib/invoiceCompany';
import { SIDES, bucketLabel, filterAgeing, ageingNotes, money } from '@/lib/ageing';

/* Print: the report only. The navigation, the top bar and the screen controls are left out; the company header
   (hidden on screen) takes their place. */
const PRINT_CSS = `
@media print {
  @page { size: A4 landscape; margin: 10mm; }
  html, body { background: #fff !important; }
  .af-sidebar, .af-topbar, [role="status"].sticky { display: none !important; }
  main { overflow: visible !important; padding: 0 !important; }
  .age-root, .age-root * { color: #000 !important; }
  .age-root .glass-card { background: #fff !important; border: 0 !important; box-shadow: none !important; backdrop-filter: none !important; padding: 0 !important; }
  .age-root .age-scroll { overflow: visible !important; }
  .age-root table { min-width: 0 !important; width: 100% !important; font-size: 9px; border-collapse: collapse; }
  .age-root th, .age-root td { padding: 2px 4px !important; border-bottom: 1px solid #bbb !important; }
  .age-root thead { display: table-header-group; }
  .age-root tr { break-inside: avoid; }
  .age-root a { text-decoration: none !important; }
}`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

async function readJson(res) {
  return (res.headers.get('content-type') || '').includes('application/json') ? res.json().catch(() => null) : null;
}

export default function PartyAgeing({ side }) {
  const cfg = SIDES[side];
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const T = pair => pair[lang === 'ar' ? 1 : 0];
  const perm = useModulePermission(cfg.module);

  const [ready, setReady] = useState(false);
  const [asOf, setAsOf] = useState('');            // '' = today, as the server reads the company's clock
  const [dateInput, setDateInput] = useState('');
  const [search, setSearch] = useState('');
  const [state, setState] = useState({ loading: true, error: '', data: null });
  const [open, setOpen] = useState({});
  const [exporting, setExporting] = useState(false);
  /* Set after mounting so the server-rendered and the browser copy never disagree around midnight. */
  const [printed, setPrinted] = useState('');
  useEffect(() => { setPrinted(new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10)); }, []);

  /* The address carries the date and the search, so a report can be reloaded or sent as a link. */
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const date = p.get('as_of') || '';
    if (DATE.test(date)) { setAsOf(date); setDateInput(date); }
    setSearch((p.get('q') || '').slice(0, 120));
    setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const p = new URLSearchParams();
    if (asOf) p.set('as_of', asOf);
    if (search.trim()) p.set('q', search.trim());
    const next = `${window.location.pathname}${p.toString() ? `?${p}` : ''}`;
    if (next !== window.location.pathname + window.location.search) window.history.replaceState(null, '', next);
  }, [ready, asOf, search]);

  const load = useCallback(() => {
    let live = true;
    setState(s => ({ ...s, loading: true, error: '' }));
    fetch(`${cfg.api}${asOf ? `?as_of=${encodeURIComponent(asOf)}` : ''}`, { credentials: 'same-origin', cache: 'no-store' })
      .then(async res => {
        const body = await readJson(res);
        if (!res.ok || !body || !body.ageing) {
          throw new Error(res.status === 403 ? L('You do not have permission to view this report.', 'ليست لديك صلاحية عرض هذا التقرير.')
            : (body && body.error) || L('The report could not be loaded.', 'تعذر تحميل التقرير.'));
        }
        if (!live) return;
        setState({ loading: false, error: '', data: body.ageing });
        setDateInput(current => current || body.ageing.as_of);
      })
      .catch(e => { if (live) setState({ loading: false, error: e.message, data: null }); });
    return () => { live = false; };
  }, [asOf, cfg.api]); // eslint-disable-line react-hooks/exhaustive-deps
  const [attempt, setAttempt] = useState(0);
  useEffect(() => { if (ready) return load(); return undefined; }, [ready, load, attempt]);

  const onDate = e => {
    const value = e.target.value;
    setDateInput(value);
    if (DATE.test(value)) { setOpen({}); setAsOf(value); }
  };

  /* The search narrows the rows already loaded, with the function the Excel export applies on the server. */
  const report = useMemo(() => (state.data ? filterAgeing(state.data, search) : null), [state.data, search]);
  const notes = useMemo(() => (report ? ageingNotes(report, lang) : []), [report, lang]);

  async function exportExcel() {
    if (!report) return;
    setExporting(true);
    try {
      const p = new URLSearchParams({ as_of: report.as_of, format: 'xlsx', lang });
      if (report.q) p.set('q', report.q);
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

  const denied = perm.loaded && !perm.view;
  const hasRows = !!(report && report.parties.length);
  const buckets = report ? report.buckets : [];
  const credits = !!(report && report.has_credits);
  const columnCount = 4 + buckets.length + (credits ? 2 : 0);
  const allOpen = hasRows && report.parties.every(p => open[p.party_key]);
  const toggleAll = () => setOpen(allOpen ? {} : Object.fromEntries(report.parties.map(p => [p.party_key, true])));
  const num = 'px-2 py-2 text-end tabular-nums whitespace-nowrap';
  const noName = L('(no name)', '(بلا اسم)');
  const sourceName = source => (source === 'native' ? L('Alfarooque', 'الفاروق') : source === 'smartlife' ? 'SmartLife' : source);

  return (
    <div className="age-root space-y-5">
      {/* Raw CSS: React would escape the quotes in a text child and the server and browser copies would differ. */}
      <style dangerouslySetInnerHTML={{ __html: PRINT_CSS }} />
      <PageHeader
        title={T(cfg.title)}
        description={side === 'customer'
          ? L('What each customer still owes on a date, by days overdue. Calculated from the open documents; nothing is entered here.', 'ما يزال مستحقاً على كل عميل في تاريخ محدد، حسب أيام التأخير. محسوب من المستندات المفتوحة ولا يُدخل هنا شيء.')
          : L('What is still owed to each supplier on a date, by days overdue. Calculated from the open documents; nothing is entered here.', 'ما يزال مستحقاً لكل مورد في تاريخ محدد، حسب أيام التأخير. محسوب من المستندات المفتوحة ولا يُدخل هنا شيء.')}
        actions={hasRows && !state.loading && !state.error && (<>
          {perm.print && <GlassButton variant="secondary" onClick={() => window.print()}>{L('Print', 'طباعة')}</GlassButton>}
          {perm.export && <GlassButton variant="secondary" onClick={exportExcel} disabled={exporting} loading={exporting}>{L('Excel', 'Excel')}</GlassButton>}
        </>)}
      />

      {/* Print header: company, report title and date. */}
      <div className="hidden print:block border-b border-black pb-3">
        <div className="flex justify-between gap-4">
          <div>
            <p className="font-bold">{INVOICE_COMPANY.name_en}</p>
            <p dir="rtl">{INVOICE_COMPANY.name_ar}</p>
            <p className="text-xs">VAT {INVOICE_COMPANY.vat_number} · CR {INVOICE_COMPANY.cr_number}</p>
          </div>
          <div className="text-end">
            <p className="font-bold">{cfg.title[0]} / {cfg.title[1]}</p>
            {report && <p className="text-xs">{L('As of', 'كما في')} <span dir="ltr">{report.as_of}</span></p>}
            {report && report.q && <p className="text-xs" dir="auto">{L('Search', 'بحث')}: {report.q}</p>}
            <p className="text-xs">{L('Printed', 'طُبع')} <span dir="ltr">{printed}</span> · SAR</p>
          </div>
        </div>
      </div>

      {denied && (
        <GlassCard><p role="alert" className="text-sm text-[color:var(--tx)]">{L('You do not have permission to view this report.', 'ليست لديك صلاحية عرض هذا التقرير.')}</p></GlassCard>
      )}

      {!denied && (
        <GlassCard className="print:hidden">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:items-end">
            <label className="text-xs text-[color:var(--tx-3)]" htmlFor="age-as-of">{L('As of', 'كما في')}
              <GlassInput id="age-as-of" type="date" value={dateInput} onChange={onDate} className="mt-1" dir="ltr" />
            </label>
            <label className="text-xs text-[color:var(--tx-3)]" htmlFor="age-search">{side === 'customer' ? L('Find a customer by name', 'ابحث عن عميل بالاسم') : L('Find a supplier by name', 'ابحث عن مورد بالاسم')}
              <GlassInput id="age-search" type="search" value={search} onChange={e => setSearch(e.target.value.slice(0, 120))} className="mt-1" autoComplete="off" />
            </label>
          </div>
        </GlassCard>
      )}

      {!denied && state.loading && <GlassCard><p className="py-8 text-center text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p></GlassCard>}
      {!denied && !state.loading && state.error && (
        <GlassCard>
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color:var(--bd)] bg-[color:var(--bg-2)] p-3 text-sm font-medium text-[color:var(--tx)]">
            <span>{state.error}</span>
            <GlassButton size="sm" variant="secondary" onClick={() => setAttempt(n => n + 1)}>{L('Try again', 'إعادة المحاولة')}</GlassButton>
          </div>
        </GlassCard>
      )}

      {!denied && !state.loading && !state.error && report && (<>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          {[
            [L('Total owed', 'إجمالي المستحق'), report.totals.owed, L(`${report.totals.documents} open documents`, `${report.totals.documents} مستند مفتوح`)],
            [L('Not due', 'غير مستحق'), report.totals.not_due, ''],
            [L('Overdue', 'متأخر'), report.totals.overdue, L('1 day or more', 'يوم واحد أو أكثر')],
            ...(credits ? [
              [L('Credits', 'أرصدة دائنة'), report.totals.credits, L(`${report.totals.credit_documents} documents, not aged`, `${report.totals.credit_documents} مستند، بلا عمر`)],
              [L('Balance', 'الرصيد'), report.totals.balance, L('total owed + credits, as in the statements', 'إجمالي المستحق + الأرصدة الدائنة، كما في الكشوف')],
            ] : [[L('Parties', 'الأطراف'), null, '', report.totals.parties]]),
          ].map(([label, value, hint, count]) => (
            <GlassCard key={label}>
              <p className="text-xs text-[color:var(--tx-3)]">{label}</p>
              <p className="mt-1 text-lg font-semibold tabular-nums text-[color:var(--tx)]"><span dir="ltr">{value === null ? Number(count).toLocaleString('en-US') : money(value)}</span></p>
              {hint && <p className="text-[11px] text-[color:var(--tx-3)]">{hint}</p>}
            </GlassCard>
          ))}
        </div>

        <GlassCard>
          {report.q && (
            <p className="mb-3 text-xs text-[color:var(--tx-3)]" role="status">
              {L(`Showing ${report.totals.parties} of ${report.all.parties} parties. Balance of all parties: `, `المعروض ${report.totals.parties} من ${report.all.parties} طرفاً. رصيد كل الأطراف: `)}
              <span dir="ltr" className="tabular-nums">{money(report.all.balance)}</span>
            </p>
          )}

          {!hasRows && (
            <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">
              {report.q ? L('No party with an open document matches this search.', 'لا يوجد طرف له مستند مفتوح يطابق هذا البحث.')
                : L(`No open documents on ${report.as_of}.`, `لا توجد مستندات مفتوحة في ${report.as_of}.`)}
            </p>
          )}

          {hasRows && (<>
            <div className="mb-2 flex justify-end print:hidden">
              <GlassButton size="sm" variant="secondary" onClick={toggleAll} aria-pressed={allOpen}>{allOpen ? L('Hide all documents', 'إخفاء كل المستندات') : L('Show all documents', 'إظهار كل المستندات')}</GlassButton>
            </div>
            <div className="age-scroll overflow-x-auto">
              <table className="w-full min-w-[920px] text-sm">
                <caption className="sr-only">{T(cfg.title)}, {L('as of', 'كما في')} {report.as_of}</caption>
                <thead><tr className="bg-[color:var(--bg-2)] text-xs text-[color:var(--tx-3)]">
                  <th scope="col" className="px-2 py-2 text-start">{T(cfg.party)}</th>
                  <th scope="col" className="px-2 py-2 text-end">{L('Documents', 'المستندات')}</th>
                  {buckets.map(b => <th key={b} scope="col" className="px-2 py-2 text-end whitespace-nowrap">{bucketLabel(b, lang)}</th>)}
                  <th scope="col" className="px-2 py-2 text-end whitespace-nowrap">{L('Total owed', 'إجمالي المستحق')}</th>
                  {credits && <th scope="col" className="px-2 py-2 text-end">{L('Credits', 'أرصدة دائنة')}</th>}
                  {credits && <th scope="col" className="px-2 py-2 text-end">{L('Balance', 'الرصيد')}</th>}
                  <th scope="col" className="px-2 py-2 print:hidden"><span className="sr-only">{L('Statement', 'الكشف')}</span></th>
                </tr></thead>
                <tbody>
                  {report.parties.map((p, index) => {
                    const shown = !!open[p.party_key];
                    const panel = `age-docs-${index}`;
                    return (
                      <Fragment key={p.party_key || '(no name)'}>
                        <tr className="border-t border-[color:var(--bd)] align-top">
                          <th scope="row" className="px-2 py-2 text-start font-medium">
                            <button type="button" onClick={() => setOpen(o => ({ ...o, [p.party_key]: !shown }))} aria-expanded={shown} aria-controls={panel}
                              className="flex w-full items-start gap-2 text-start text-[color:var(--tx)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[color:var(--pr)]">
                              <span aria-hidden="true" className={'mt-0.5 inline-block w-3 shrink-0 text-[color:var(--tx-3)] transition-transform print:hidden ' + (shown ? 'rotate-90' : 'rtl:rotate-180')}>›</span>
                              <span className="min-w-0 break-words" dir="auto">{p.party || noName}</span>
                            </button>
                          </th>
                          <td className={num} dir="ltr">{p.documents + p.credit_documents}</td>
                          {buckets.map(b => <td key={b} className={num} dir="ltr">{p[b] ? money(p[b]) : ''}</td>)}
                          <td className={`${num} font-semibold`} dir="ltr">{money(p.owed)}</td>
                          {credits && <td className={num} dir="ltr">{p.credits ? money(p.credits) : ''}</td>}
                          {credits && <td className={`${num} font-semibold`} dir="ltr">{money(p.balance)}</td>}
                          <td className="px-2 py-2 text-end whitespace-nowrap print:hidden">
                            {p.party_key && <Link className="text-[color:var(--pr)] underline" href={`${cfg.statement}?party=${encodeURIComponent(p.party)}`}
                              aria-label={L(`Statement of ${p.party}`, `كشف حساب ${p.party}`)}>{L('Statement', 'الكشف')}</Link>}
                          </td>
                        </tr>
                        {shown && (
                          <tr id={panel} className="border-t border-[color:var(--bd)] bg-[color:var(--bg-2)]">
                            <td colSpan={columnCount} className="px-2 py-2">
                              <table className="w-full text-xs">
                                <caption className="sr-only">{L(`Open documents of ${p.party || noName}`, `المستندات المفتوحة لـ ${p.party || noName}`)}</caption>
                                <thead><tr className="text-[color:var(--tx-3)]">
                                  <th scope="col" className="px-2 py-1 text-start">{L('Document', 'المستند')}</th>
                                  <th scope="col" className="px-2 py-1 text-start">{L('Date', 'التاريخ')}</th>
                                  <th scope="col" className="px-2 py-1 text-start">{L('Due date', 'تاريخ الاستحقاق')}</th>
                                  <th scope="col" className="px-2 py-1 text-end">{L('Total', 'الإجمالي')}</th>
                                  <th scope="col" className="px-2 py-1 text-end">{L('Paid', 'المدفوع')}</th>
                                  <th scope="col" className="px-2 py-1 text-end">{L('Owed', 'المستحق')}</th>
                                  <th scope="col" className="px-2 py-1 text-end">{L('Days overdue', 'أيام التأخير')}</th>
                                  <th scope="col" className="px-2 py-1 text-start">{L('Age', 'العمر')}</th>
                                </tr></thead>
                                <tbody>
                                  {p.docs.map(d => (
                                    <tr key={d.doc_key} className="border-t border-[color:var(--bd)] align-top text-[color:var(--tx)]">
                                      <td className="px-2 py-1" dir="ltr">
                                        {d.href ? <Link className="text-[color:var(--pr)] underline" href={d.href} target={d.source === 'smartlife' ? '_blank' : undefined}>{d.number || L('Open document', 'فتح المستند')}</Link> : (d.number || L('Not available', 'غير متاح'))}
                                        <div className="text-[11px] text-[color:var(--tx-3)]">{sourceName(d.source)}</div>
                                      </td>
                                      <td className="px-2 py-1 whitespace-nowrap tabular-nums" dir="ltr">{d.doc_date || <span className="text-[color:var(--tx-3)]">{L('No date', 'بلا تاريخ')}</span>}</td>
                                      <td className="px-2 py-1">
                                        {d.due_date ? <span className="whitespace-nowrap tabular-nums" dir="ltr">{d.due_date}</span> : <span className="text-[color:var(--tx-3)]">{L('No due date', 'بلا تاريخ استحقاق')}</span>}
                                        {d.aged_from === 'document' && <div className="text-[11px] text-[color:var(--tx-3)]">{L('aged from the document date', 'العمر من تاريخ المستند')}</div>}
                                      </td>
                                      <td className="px-2 py-1 text-end tabular-nums whitespace-nowrap" dir="ltr">{d.total === null ? L('Not available', 'غير متاح') : money(d.total)}</td>
                                      <td className="px-2 py-1 text-end tabular-nums whitespace-nowrap" dir="ltr">{d.paid === null ? L('Not available', 'غير متاح') : money(d.paid)}</td>
                                      <td className="px-2 py-1 text-end tabular-nums whitespace-nowrap font-semibold" dir="ltr">{money(d.owed)}</td>
                                      <td className="px-2 py-1 text-end tabular-nums whitespace-nowrap" dir="ltr">{d.days_overdue ? d.days_overdue : ''}</td>
                                      <td className="px-2 py-1 whitespace-nowrap">{bucketLabel(d.bucket, lang)}</td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-[color:var(--bd)] bg-[color:var(--bg-2)] font-semibold text-[color:var(--tx)]">
                    <th scope="row" className="px-2 py-2 text-start">{report.q ? L('Total of the parties shown', 'إجمالي الأطراف المعروضة') : L('Total', 'الإجمالي')}</th>
                    <td className={num} dir="ltr">{report.totals.documents + report.totals.credit_documents}</td>
                    {buckets.map(b => <td key={b} className={num} dir="ltr">{money(report.totals[b])}</td>)}
                    <td className={num} dir="ltr">{money(report.totals.owed)}</td>
                    {credits && <td className={num} dir="ltr">{money(report.totals.credits)}</td>}
                    {credits && <td className={num} dir="ltr">{money(report.totals.balance)}</td>}
                    <td className="print:hidden" />
                  </tr>
                </tfoot>
              </table>
            </div>
          </>)}

          <ul className="mt-4 list-disc space-y-1 ps-5 text-xs text-[color:var(--tx-3)]" role="note">
            {notes.map((note, i) => <li key={i}>{note}</li>)}
          </ul>
        </GlassCard>
      </>)}
    </div>
  );
}
