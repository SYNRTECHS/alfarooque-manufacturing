'use client';

/* Shared pieces of the financial reports over the ledger-report engine (GET /api/financial-reports): loading, error
   and empty states, filters, the expandable account table, checks and warnings, and the one export helper. Excel comes
   from the server (the same table builder, lib/ledgerReports.js); PDF and print use lib/reportPdf.js with the table the
   screen shows, so the three never differ. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassSelect, GlassField, GlassInput, GlassBadge, GlassSkeletonRows, toast } from '@/components/glass';
import { exportReportPdf } from '@/lib/reportPdf';
import { useModulePermission } from '@/lib/useModulePermission';

export const useL = lang => (en, ar) => (lang === 'ar' ? ar : en);

/* Money and quantities keep up to four decimals; a missing value is a dash with a label, never 0. */
export function fmt(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}
export function Amount({ value, lang, missing }) {
  const text = fmt(value);
  if (text === null) {
    const label = missing || (lang === 'ar' ? 'غير متوفر' : 'Not available');
    return <span className="text-[color:var(--tx-4)]" title={label} aria-label={label}>—</span>;
  }
  /* Shown to the halala, as the accounting screens do; the stored four-decimal figure stays in the hover text and in exports. */
  const short = Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return <span dir="ltr" title={short !== text ? text : undefined} className={Number(value) < 0 ? 'text-red-700 dark:text-red-300' : ''}>{short}</span>;
}

export async function getJson(url) {
  const r = await fetch(url, { credentials: 'same-origin' });
  const ct = r.headers.get('content-type') || '';
  const body = ct.includes('json') ? await r.json().catch(() => null) : null;
  if (!r.ok) throw new Error((body && body.error) || `The report could not be loaded (${r.status}).`);
  return body;
}
export async function postJson(url, payload) {
  const r = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const ct = r.headers.get('content-type') || '';
  const body = ct.includes('json') ? await r.json().catch(() => null) : null;
  if (!r.ok) throw new Error((body && body.error) || `The request failed (${r.status}).`);
  return body;
}

/* Fetches the report for a query; the latest answer wins. */
export function useReport(query) {
  const [state, setState] = useState({ phase: 'idle', data: null, error: '' });
  const seq = useRef(0);
  const run = useCallback(async () => {
    if (!query) return;
    const id = ++seq.current;
    setState(s => ({ ...s, phase: 'loading', error: '' }));
    try {
      const body = await getJson(`/api/financial-reports?${new URLSearchParams(query).toString()}`);
      if (id === seq.current) setState({ phase: 'ok', data: body.data, error: '' });
    } catch (e) {
      if (id === seq.current) setState({ phase: 'error', data: null, error: e.message });
    }
  }, [query]);
  useEffect(() => { run(); }, [run]);
  return { ...state, reload: run };
}

export function useDimensions() {
  const [dims, setDims] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    getJson('/api/financial-reports?report=dimensions').then(b => setDims(b.data)).catch(e => setError(e.message));
  }, []);
  return { dims, error };
}

export function StateBox({ phase, error, empty, lang, onRetry }) {
  const L = useL(lang);
  if (phase === 'loading') return <div className="p-4" aria-busy="true"><span className="sr-only">{L('Loading…', 'جارٍ التحميل…')}</span><GlassSkeletonRows rows={6} cols={5} /></div>;
  if (phase === 'error') {
    return (
      <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-sm text-red-700 dark:text-red-300 flex flex-wrap items-center justify-between gap-2">
        <span>{error || L('The report could not be loaded.', 'تعذر تحميل التقرير.')}</span>
        {onRetry && <GlassButton size="sm" variant="secondary" onClick={onRetry}>{L('Try again', 'إعادة المحاولة')}</GlassButton>}
      </div>
    );
  }
  if (empty) return <div className="py-10 text-center text-sm text-[color:var(--tx-3)]">{empty}</div>;
  return null;
}

export function Notices({ warnings = [], notes = [] }) {
  if (!warnings.length && !notes.length) return null;
  return (
    <div className="space-y-2">
      {warnings.map((w, i) => <div key={`w${i}`} role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-[color:var(--tx-2)]">{w}</div>)}
      {notes.length > 0 && <div className="text-xs text-[color:var(--tx-3)]">{notes.join(' · ')}</div>}
    </div>
  );
}

/* The checks panel: what each check tested and its numbers. A passing check means only that this test found nothing;
   it never says the books are right. A finding is a warning beside the figures, never a reason to hide them. */
export function Checks({ checks = [], lang }) {
  const L = useL(lang);
  if (!checks.length) return null;
  return (
    <section aria-label={L('Checks', 'التحقق')} className="space-y-1.5 rounded-xl border border-[color:var(--bd)] p-3">
      <h2 className="text-xs font-semibold text-[color:var(--tx-3)]">{L('Checks (a check that finds nothing does not prove the figures are right)', 'التحقق (عدم وجود ملاحظة لا يثبت صحة الأرقام)')}</h2>
      <ul className="space-y-1">
        {checks.map((c, i) => (
          <li key={i} className="text-xs">
            <GlassBadge tone={c.ok === null ? 'neutral' : c.ok ? 'emerald' : 'amber'}>{c.ok === null ? L('info', 'معلومة') : c.ok ? L('nothing found', 'لا ملاحظة') : L('found', 'ملاحظة')}</GlassBadge>{' '}
            <span>{c.label}</span>{c.ok === false && c.value != null ? <span dir="ltr"> ({fmt(c.value) ?? c.value})</span> : null}
            {Array.isArray(c.details) && c.details.length > 0 && (
              <details className="ms-6 mt-1"><summary className="cursor-pointer text-[color:var(--tx-3)]">{L('Details', 'التفاصيل')}</summary>
                <ul className="list-disc ps-5">{c.details.map((d, j) => <li key={j} dir="auto">{String(d)}</li>)}</ul>
              </details>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

/* Fiscal year or a custom range inside it. */
export function PeriodFields({ dims, value, onChange, lang, asOf = false }) {
  const L = useL(lang);
  const years = (dims && dims.fiscal_years) || [];
  const set = patch => onChange({ ...value, ...patch });
  return (
    <>
      <GlassField label={L('Fiscal year', 'السنة المالية')}>
        <GlassSelect value={value.fiscal_year || ''} onChange={e => {
          const y = years.find(x => x.year_start.slice(0, 4) === e.target.value);
          if (!y) return set({ fiscal_year: '' });
          const end = `${Number(y.year_start.slice(0, 4)) + 1}${y.year_start.slice(4)}`;
          const last = new Date(Date.parse(end) - 86400000).toISOString().slice(0, 10);
          set(asOf ? { fiscal_year: e.target.value, as_of: last } : { fiscal_year: e.target.value, from: y.year_start, to: last });
        }}>
          <option value="">{L('Custom', 'مخصص')}</option>
          {years.map(y => <option key={y.year_start} value={y.year_start.slice(0, 4)}>{y.year_start.slice(0, 4)}</option>)}
        </GlassSelect>
      </GlassField>
      {asOf ? (
        <GlassField label={L('As of', 'في تاريخ')}><GlassInput type="date" value={value.as_of || ''} onChange={e => set({ as_of: e.target.value, fiscal_year: '' })} /></GlassField>
      ) : (
        <>
          <GlassField label={L('From', 'من')}><GlassInput type="date" value={value.from || ''} onChange={e => set({ from: e.target.value, fiscal_year: '' })} /></GlassField>
          <GlassField label={L('To', 'إلى')}><GlassInput type="date" value={value.to || ''} onChange={e => set({ to: e.target.value, fiscal_year: '' })} /></GlassField>
        </>
      )}
    </>
  );
}

export function BranchField({ dims, value, onChange, lang, warehouses = false }) {
  const L = useL(lang);
  const list = [...((dims && dims.branches) || []).map(b => ({ id: b.id, name: b.name || (b.id === '0' ? L('No branch', 'بدون فرع') : `${L('Branch', 'فرع')} ${b.id}`) })),
    ...(warehouses ? ((dims && dims.warehouses) || []) : [])];
  return (
    <GlassField label={L('Branch / warehouse', 'الفرع / المستودع')}>
      <GlassSelect value={value || ''} onChange={e => onChange(e.target.value)}>
        <option value="">{L('All', 'الكل')}</option>
        {list.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
      </GlassSelect>
    </GlassField>
  );
}

export function CostCenterField({ dims, value, onChange, lang }) {
  const L = useL(lang);
  return (
    <GlassField label={L('Cost centre', 'مركز التكلفة')}>
      <GlassSelect value={value || ''} onChange={e => onChange(e.target.value)}>
        <option value="">{L('All', 'الكل')}</option>
        {((dims && dims.cost_centers) || []).map(c => <option key={c.number} value={c.number}>{c.number} {c.name || ''}</option>)}
      </GlassSelect>
    </GlassField>
  );
}

export function FilterCard({ children, onApply, lang, busy }) {
  const L = useL(lang);
  return (
    <GlassCard pad className="print:hidden">
      <form onSubmit={e => { e.preventDefault(); onApply(); }} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 items-end">
        {children}
        <div className="flex gap-2"><GlassButton type="submit" loading={busy}>{L('Show', 'عرض')}</GlassButton></div>
      </form>
    </GlassCard>
  );
}

/* One export helper: Excel from the server, PDF / print from the same table on the client. */
export function ExportBar({ table, xlsxQuery, lang, fileName, orientation = 'landscape', disabled }) {
  const L = useL(lang);
  const [busy, setBusy] = useState('');
  /* Excel is refused by the server without Export; the PDF (a download) needs Export and printing needs Print, so a user
     denied either does not get the button. */
  const perm = useModulePermission('financial-reports');
  async function pdf(action) {
    if (!table) return;
    setBusy(action);
    try {
      await exportReportPdf({
        title: table.title, period: table.period, lang, orientation, fileName: `${fileName}.pdf`, action,
        summary: [...(table.notes || []).map(n => ['', n]), ...(table.warnings || []).map(w => [L('Attention', 'تنبيه'), w]),
          ...(table.checks || []).map(c => [c.label, c.ok === null ? L('information', 'معلومة') : c.ok ? L('nothing found', 'لا ملاحظة') : `${L('found', 'ملاحظة')} ${fmt(c.value) || ''}`])],
        columns: table.columns.map(c => ({ key: c.key, header: c.label })),
        rows: table.rows.map(r => Object.fromEntries(table.columns.map((c, i) => {
          const v = r[c.key];
          if (c.money) return [c.key, v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? '' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })];  // printed to the halala; Excel keeps four decimals
          const text = v === null || v === undefined ? '' : String(v);
          return [c.key, c.wide || i === 1 ? `${'  '.repeat(r._indent || 0)}${text}` : text];
        }))),
      });
    } catch (e) { toast(e.message || L('Could not create the PDF.', 'تعذر إنشاء ملف PDF.'), 'red'); }
    finally { setBusy(''); }
  }
  const href = xlsxQuery ? `/api/financial-reports?${new URLSearchParams({ ...xlsxQuery, format: 'xlsx', lang }).toString()}` : null;
  return (
    <div className="flex flex-wrap gap-2 print:hidden">
      {href && perm.export && <a href={disabled ? undefined : href} aria-disabled={disabled} className={disabled ? 'pointer-events-none opacity-50' : ''}><GlassButton variant="secondary" size="sm" disabled={disabled}>{L('Excel', 'إكسل')}</GlassButton></a>}
      {perm.export && <GlassButton variant="secondary" size="sm" disabled={disabled || !table} loading={busy === 'save'} onClick={() => pdf('save')}>PDF</GlassButton>}
      {perm.print && <GlassButton variant="secondary" size="sm" disabled={disabled || !table} loading={busy === 'print'} onClick={() => pdf('print')}>{L('Print', 'طباعة')}</GlassButton>}
    </div>
  );
}

/* Expandable account table: rows carry level, has_children and parent_code. */
export function TreeTable({ columns, rows, collapsed, onToggle, lang, cell, caption }) {
  const L = useL(lang);
  return (
    <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)]">
      <table className="w-full min-w-[720px] text-[13px]">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead className="bg-[color:var(--bg-2,#f8fafc)]">
          <tr>{columns.map(c => <th key={c.key} scope="col" className={`px-2 py-1.5 font-semibold whitespace-nowrap ${c.money ? 'text-end' : 'text-start'}`}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((r, i) => {
            const strong = r._kind === 'total' || r._kind === 'heading' || (r.has_children && r.matched === false);
            const open = !(collapsed && collapsed.has(r.account_code));
            return (
              <tr key={r.account_code || `r${i}`} className={`border-t border-[color:var(--bd)] ${strong ? 'font-semibold bg-[color:var(--bg-2,#f8fafc)]' : ''}`}>
                {columns.map((c, ci) => {
                  if (ci === 1) {
                    return (
                      <td key={c.key} className="px-2 py-1" style={{ paddingInlineStart: `${0.75 + Math.max(0, (r._indent ?? ((r.level || 1) - 1))) * 1}rem` }}>
                        <span className="inline-flex items-center gap-1.5">
                          {r.has_children && onToggle && !r._leafAtLevel
                            ? <button type="button" onClick={() => onToggle(r.account_code)} aria-expanded={open}
                                aria-label={`${open ? L('Collapse', 'طي') : L('Expand', 'توسيع')} ${r.account_code}`}
                                className="inline-flex h-6 w-6 items-center justify-center rounded border border-[color:var(--bd)] text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ac,#0e7490)]">{open ? '−' : '+'}</button>
                            : <span className="inline-block w-6" aria-hidden="true" />}
                          {cell ? cell(r, c) : r[c.key]}
                        </span>
                      </td>
                    );
                  }
                  return <td key={c.key} className={`px-2 py-1 ${c.money ? 'text-end tabular-nums whitespace-nowrap' : 'whitespace-nowrap'}`}>
                    {c.money ? <Amount value={r[c.key]} lang={lang} /> : (cell ? cell(r, c) : r[c.key])}
                  </td>;
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function DrillLink({ href, children }) {
  if (!href) return <>{children}</>;
  return <Link href={href} className="text-[color:var(--ac,#0e7490)] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--ac,#0e7490)] rounded">{children}</Link>;
}

export function today() { return new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10); }
export function currentYear() { return today().slice(0, 4); }
export function yearBounds(year) { return { from: `${year}-01-01`, to: `${year}-12-31` }; }
