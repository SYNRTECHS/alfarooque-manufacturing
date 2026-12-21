'use client';

/* Financial reports of the books kept here ("native") and, where it makes sense, together with the imported SmartLife
   ledger ("combined"), from GET /api/reports/books. The table on screen, the Excel file and the print sheet come from
   the same definition (lib/bookReportTables.js), so they cannot differ. Every figure that has something behind it opens
   it: an account opens its ledger, a ledger line opens its entry and document, a cash-flow line opens its entries. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassSelect, GlassField, GlassInput, GlassModal, GlassBadge, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { REPORTS, reportTable, entryLinesTable } from '@/lib/bookReportTables';

const today = () => new Date().toISOString().slice(0, 10);
const yearStart = () => `${new Date().getFullYear()}-01-01`;
const fmt = v => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

async function getJson(url) {
  const r = await fetch(url, { credentials: 'same-origin' });
  const ct = r.headers.get('content-type') || '';
  const body = ct.includes('json') ? await r.json() : null;
  if (!r.ok) throw new Error((body && body.error) || `The report could not be loaded (${r.status}).`);
  return body;
}

function ReportTable({ table, onDrill, lang }) {
  if (!table || !table.columns) return null;
  return (
    <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)]">
      <table className="w-full text-sm">
        <thead className="bg-[color:var(--bg-2,#f8fafc)]">
          <tr>{table.columns.map(c => <th key={c.key} className={`px-3 py-2 font-semibold whitespace-nowrap ${c.numeric ? 'text-end' : 'text-start'}`}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {table.rows.map((row, i) => {
            const strong = row._kind === 'total' || row._kind === 'heading';
            return (
              <tr key={i} className={`border-t border-[color:var(--bd)] ${strong ? 'font-semibold bg-[color:var(--bg-2,#f8fafc)]' : ''}`}>
                {table.columns.map((c, ci) => {
                  const raw = row[c.key];
                  const text = c.money ? fmt(raw) : raw === null || raw === undefined ? '' : String(raw);
                  const drill = ci === 0 || (c.money && raw) ? row._drill : null;
                  const pad = ci === 1 || (ci === 0 && !table.columns[1]?.wide) ? { paddingInlineStart: `${0.75 + (row._indent || 0) * 0.75}rem` } : undefined;
                  return (
                    <td key={c.key} style={pad} className={`px-3 py-1.5 ${c.numeric ? 'text-end tabular-nums whitespace-nowrap' : ''}`} dir={c.numeric ? 'ltr' : undefined}>
                      {drill && text ? (
                        drill.type === 'href' && drill.href
                          ? <Link className="text-[color:var(--ac,#0e7490)] hover:underline" href={drill.href}>{text}</Link>
                          : <button type="button" className="text-[color:var(--ac,#0e7490)] hover:underline print:no-underline" onClick={() => onDrill(drill)}
                              aria-label={lang === 'ar' ? `فتح التفاصيل: ${text}` : `Open details: ${text}`}>{text}</button>
                      ) : text}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function BooksReportsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [report, setReport] = useState('trial-balance');
  const [basis, setBasis] = useState('native');
  const [from, setFrom] = useState(yearStart());
  const [to, setTo] = useState(today());
  const [asOf, setAsOf] = useState(today());
  const [ageBy, setAgeBy] = useState('document');   // imported documents carry no due date, so the age is counted from the document date unless the user picks the due date
  const [account, setAccount] = useState('');
  const [accounts, setAccounts] = useState([]);
  const [state, setState] = useState({ phase: 'idle', data: null, error: '' });
  const [detail, setDetail] = useState(null);
  const def = REPORTS[report];

  useEffect(() => {
    getJson('/api/reports/books?report=accounts').then(r => setAccounts(r.accounts || [])).catch(() => setAccounts([]));
  }, []);

  const query = useCallback(() => {
    const p = new URLSearchParams({ report });
    if (def.bases.length) p.set('basis', basis);
    if (def.range) { p.set('from', from); p.set('to', to); }
    if (def.asOf) p.set('as_of', asOf);
    if (report.startsWith('aging-')) p.set('age_by', ageBy);
    if (def.account) p.set('account', account);
    return p;
  }, [report, basis, from, to, asOf, ageBy, account, def]);

  const run = useCallback(async () => {
    if (def.account && !account) { setState({ phase: 'idle', data: null, error: '' }); return; }
    setState(s => ({ ...s, phase: 'loading', error: '' }));
    try {
      const body = await getJson(`/api/reports/books?${query()}`);
      setState({ phase: 'ready', data: body.data, error: '' });
    } catch (e) { setState({ phase: 'error', data: null, error: e.message }); }
  }, [query, def, account]);

  useEffect(() => { run(); }, [run]);

  const table = useMemo(() => {
    if (state.phase !== 'ready' || !state.data) return null;
    try { return reportTable(report, state.data, lang); } catch (e) { return { error: e.message }; }
  }, [state, report, lang]);

  async function openDrill(drill) {
    if (drill.type === 'ledger') { setAccount(drill.account); setReport('ledger'); return; }
    if (drill.type === 'party') {
      const side = report === 'aging-payables' ? 'suppliers' : 'customers';
      window.location.href = `/smartlife/${side}/statement?party=${encodeURIComponent(drill.party || '')}`;
      return;
    }
    const p = new URLSearchParams({ from, to });
    if (def.bases.length) p.set('basis', basis);
    let url; let make;
    if (drill.type === 'entry') { url = `/api/reports/books?report=entry&src=${encodeURIComponent(drill.src)}&key=${encodeURIComponent(drill.key)}`; make = 'entry'; }
    else if (drill.type === 'cash') { url = `/api/reports/books?report=cash-lines&account=${encodeURIComponent(drill.account)}&${p}`; make = 'lines'; }
    else if (drill.type === 'cost-center') { url = `/api/reports/books?report=cost-center-lines&number=${encodeURIComponent(drill.number)}&${p}`; make = 'lines'; }
    else return;
    setDetail({ loading: true });
    try {
      const body = await getJson(url);
      if (make === 'entry') {
        const e = body.entry || {};
        const lines = (body.lines || []).map(l => ({ ...l, entry_date: e.entry_date, entry_no: e.entry_no, entry_kind: e.entry_kind, src: e.src, entry_key: e.entry_key }));
        setDetail({ title: `${L('Entry', 'القيد')} ${e.entry_no || ''} · ${e.entry_date || ''}`, note: e.description || '', table: entryLinesTable(lines, lang), document: body.document });
      } else {
        const lines = Array.isArray(body) ? body : body.lines || [];
        setDetail({ title: drill.type === 'cash' ? L('Entries behind this cash-flow line', 'القيود خلف بند التدفق النقدي') : L('Cost centre lines', 'بنود مركز التكلفة'),
          table: entryLinesTable(lines, lang, { signed: drill.type === 'cash' }) });
      }
    } catch (e) { setDetail(null); toast(e.message, 'error'); }
  }

  const excelHref = `/api/reports/books?${query()}&format=xlsx&lang=${lang}`;

  return (
    <div className="space-y-4" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="flex flex-wrap items-end justify-between gap-3 print:hidden">
        <div>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Financial reports of the books', 'التقارير المالية للدفاتر')}</h1>
          <p className="text-sm text-slate-500">{L('Books kept in Alfarooque Accounting, alone or together with the imported SmartLife ledger.', 'الدفاتر الممسوكة في محاسبة الفاروق، وحدها أو مع دفتر SmartLife المستورد.')}</p>
        </div>
        <div className="flex gap-2">
          <GlassButton variant="secondary" onClick={() => window.print()} disabled={!table || table.error}>{L('Print / PDF', 'طباعة / PDF')}</GlassButton>
          <a href={excelHref} className={!table || table.error ? 'pointer-events-none opacity-50' : ''}><GlassButton variant="secondary">{L('Excel', 'إكسل')}</GlassButton></a>
        </div>
      </div>

      <GlassCard className="print:hidden">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <GlassField label={L('Report', 'التقرير')}>
            <GlassSelect value={report} onChange={e => setReport(e.target.value)}>
              {Object.entries(REPORTS).map(([k, r]) => <option key={k} value={k}>{lang === 'ar' ? r.ar : r.en}</option>)}
            </GlassSelect>
          </GlassField>
          {def.bases.length > 0 && (
            <GlassField label={L('Basis', 'الأساس')}>
              <GlassSelect value={basis} onChange={e => setBasis(e.target.value)}>
                <option value="native">{L('Books kept here only', 'الدفاتر الممسوكة هنا فقط')}</option>
                <option value="combined">{L('Combined with imported SmartLife ledger', 'مع دفتر SmartLife المستورد')}</option>
              </GlassSelect>
            </GlassField>
          )}
          {def.range && (<>
            <GlassField label={L('From', 'من')}><GlassInput type="date" value={from} onChange={e => setFrom(e.target.value)} /></GlassField>
            <GlassField label={L('To', 'إلى')}><GlassInput type="date" value={to} onChange={e => setTo(e.target.value)} /></GlassField>
          </>)}
          {def.asOf && <GlassField label={L('As of', 'كما في')}><GlassInput type="date" value={asOf} onChange={e => setAsOf(e.target.value)} /></GlassField>}
          {report.startsWith('aging-') && (
            <GlassField label={L('Age by', 'العمر حسب')}>
              <GlassSelect value={ageBy} onChange={e => setAgeBy(e.target.value)}>
                <option value="due">{L('Due date', 'تاريخ الاستحقاق')}</option>
                <option value="document">{L('Document date', 'تاريخ المستند')}</option>
              </GlassSelect>
            </GlassField>
          )}
          {def.account && (
            <GlassField label={L('Account', 'الحساب')}>
              <GlassSelect value={account} onChange={e => setAccount(e.target.value)}>
                <option value="">{L('Choose an account', 'اختر حساباً')}</option>
                {accounts.map(a => <option key={a.account_code} value={a.account_code}>{a.account_code} {lang === 'ar' && a.name_ar ? a.name_ar : a.name || a.account_name || ''}</option>)}
              </GlassSelect>
            </GlassField>
          )}
        </div>
      </GlassCard>

      {state.phase === 'loading' && <GlassCard><p className="text-sm text-slate-500">{L('Loading…', 'جارٍ التحميل…')}</p></GlassCard>}
      {state.phase === 'error' && (
        <GlassCard><p className="text-sm text-red-600" role="alert">{state.error}</p><GlassButton variant="secondary" onClick={run} className="mt-2">{L('Try again', 'إعادة المحاولة')}</GlassButton></GlassCard>
      )}
      {def.account && !account && state.phase !== 'loading' && <GlassCard><p className="text-sm text-slate-500">{L('Choose an account to open its ledger.', 'اختر حساباً لفتح دفتر أستاذه.')}</p></GlassCard>}

      {table && table.error && <GlassCard><p className="text-sm text-red-600" role="alert">{table.error}</p></GlassCard>}
      {table && !table.error && (
        <GlassCard>
          <div className="mb-3">
            <h2 className="text-lg font-bold">{table.title}</h2>
            <p className="text-sm text-slate-500">{[table.period, table.basis].filter(Boolean).join(' · ')}</p>
          </div>
          {(table.warnings || []).map((w, i) => <p key={`w${i}`} className="mb-2 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">{w}</p>)}
          {(table.checks || []).length > 0 && (
            <div className="mb-3 flex flex-wrap gap-2">
              {table.checks.map((c, i) => {
                /* The checks are exact. A difference below half a halala cannot be shown in SAR and comes from the
                   imported ledger's precision (SmartLife keeps up to 13 decimals): shown as a notice, not a failure. */
                const subHalala = !c.ok && Math.abs(Number(c.value) || 0) < 0.005;
                return (
                  <GlassBadge key={i} tone={c.ok ? 'emerald' : subHalala ? 'amber' : 'red'}>
                    {c.label}
                    {c.ok ? '' : subHalala
                      ? ` · ${L('differs by', 'فرق')} ${Number(c.value)} ${L('(below one halala, from the decimals kept by SmartLife)', '(أقل من هللة، من الكسور العشرية في SmartLife)')}`
                      : ` · ${L('difference', 'فرق')} ${fmt(c.value)}`}
                  </GlassBadge>
                );
              })}
            </div>
          )}
          {table.empty
            ? <p className="text-sm text-slate-500">{L('Nothing to show for this period yet.', 'لا يوجد ما يُعرض لهذه الفترة بعد.')}</p>
            : <ReportTable table={table} onDrill={openDrill} lang={lang} />}
          {(table.sections || []).map(s => (
            <div key={s.key} className="mt-5">
              <h3 className="mb-2 font-semibold">{s.title}</h3>
              {s.rows.length ? <ReportTable table={s} onDrill={openDrill} lang={lang} /> : <p className="text-sm text-slate-500">{L('None.', 'لا يوجد.')}</p>}
            </div>
          ))}
          {(table.missing || []).length > 0 && (
            <div className="mt-4 text-sm text-slate-600"><p className="font-semibold">{L('Not available:', 'غير متاح:')}</p><ul className="list-disc ps-5">{table.missing.map((m, i) => <li key={i}>{m}</li>)}</ul></div>
          )}
          {(table.notes || []).length > 0 && <ul className="mt-4 list-disc space-y-1 ps-5 text-xs text-slate-500">{table.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
        </GlassCard>
      )}

      {detail && (
        <GlassModal open onClose={() => setDetail(null)} title={detail.title || L('Details', 'التفاصيل')} size="xl">
          {detail.loading ? <p className="text-sm text-slate-500">{L('Loading…', 'جارٍ التحميل…')}</p> : (
            <div className="space-y-3">
              {detail.note && <p className="text-sm text-slate-600">{detail.note}</p>}
              {detail.document && detail.document.href && (
                <p className="text-sm"><Link className="text-[color:var(--ac,#0e7490)] hover:underline" href={detail.document.href}>{L('Open the document', 'فتح المستند')} {detail.document.number || ''}</Link></p>
              )}
              <ReportTable table={detail.table} onDrill={d => (d.type === 'entry' ? openDrill(d) : null)} lang={lang} />
            </div>
          )}
        </GlassModal>
      )}
    </div>
  );
}
