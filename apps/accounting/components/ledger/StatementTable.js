'use client';

/* The statement table shared by the account and cost-centre statements: configurable columns, a filter under every
   column, sorting by any column, pages, and two totals lines (this page and every filtered row). Rows come from the
   database already in date order with their running balance (lib/ledgerCore.js statementView does the rest). An entry
   number opens the journal entry. */

import Link from 'next/link';
import { GlassTh, GlassTd, GlassInput, GlassButton, GlassBadge } from '@/components/glass';
import ListPagination from '@/components/ListPagination';
import * as core from '@/lib/ledgerCore';

/* Controlled: the page holds { filters, sort, page, pageSize } (so its exports use exactly the filtered rows) and
   passes the view it computed with core.statementView. */
export default function StatementTable({ view, columns, visible, lang, label, state, setState }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { filters, sort, pageSize } = state;
  const setFilters = fn => setState(s => ({ ...s, filters: fn(s.filters), page: 1 }));
  const setPage = page => setState(s => ({ ...s, page }));
  const cols = columns.filter(c => visible.includes(c.key));
  const sortBy = key => setState(s => ({ ...s, page: 1, sort: s.sort && s.sort.key === key ? (s.sort.dir === 'asc' ? { key, dir: 'desc' } : null) : { key, dir: 'asc' } }));
  const totalCell = (c, t) => (c.money && c.key in t ? core.formatAmount(t[c.key]) : '');

  const cell = (row, c) => {
    if (c.key === 'entry_no') return <Link href={core.entryHref(row.src, row.entry_key)} className="font-medium text-[color:var(--pr)] hover:underline" dir="ltr">{row.entry_no || row.entry_key}</Link>;
    if (c.key === 'entry_kind') return <span className="inline-flex items-center gap-1">{core.cellText(row, 'entry_kind', lang)}{row.src === 'imported' && <GlassBadge tone="slate">SmartLife</GlassBadge>}</span>;
    if (c.money) return <span dir="ltr" className={'tabular-nums ' + (c.key === 'balance' || c.key === 'running' ? 'font-medium' : '')}>{core.formatAmount(row[c.key], { blankZero: c.key !== 'balance' && c.key !== 'running' })}</span>;
    if (c.key === 'entry_date') return <span dir="ltr" className="tabular-nums">{row.entry_date}</span>;
    return core.cellText(row, c.key, lang) || <span className="text-[color:var(--tx-4)]">—</span>;
  };

  return (
    <>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-sm">
          <caption className="sr-only">{label}</caption>
          <thead>
            <tr>{cols.map(c => (
              <GlassTh key={c.key} className={c.money ? 'text-end' : ''} aria-sort={sort && sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                <button type="button" onClick={() => sortBy(c.key)} className="inline-flex items-center gap-1 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-[color:var(--pr)] rounded">
                  {lang === 'ar' ? c.ar : c.en}{sort && sort.key === c.key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}
                </button>
              </GlassTh>))}
            </tr>
            <tr className="print:hidden">{cols.map(c => (
              <th key={c.key} className="px-2 pb-2 font-normal">
                {c.key === 'balance' || c.key === 'running' ? null : (
                  <GlassInput value={filters[c.key] || ''} onChange={e => { const v = e.target.value; setFilters(f => ({ ...f, [c.key]: v })); }}
                    className="!h-8 !text-xs" aria-label={L(`Filter ${c.en}`, `تصفية ${c.ar}`)} placeholder={L('Filter', 'تصفية')} />
                )}
              </th>))}
            </tr>
          </thead>
          <tbody>
            {view.rows.length === 0 ? (
              <tr><td colSpan={cols.length} className="p-6 text-center text-[color:var(--tx-3)]">{L('No line matches.', 'لا توجد سطور مطابقة.')}</td></tr>
            ) : view.rows.map(row => (
              <tr key={`${row.seq}-${row.line_key || row.entry_key}`} className={row.reset ? 'bg-[color:var(--pr-soft)]' : 'hover:bg-[color:var(--pr-soft)]'}>
                {cols.map(c => <GlassTd key={c.key} className={(c.money ? 'text-end ' : '') + (['description', 'notes', 'account', 'cost_center'].includes(c.key) ? '!whitespace-normal min-w-[160px]' : '')}>{cell(row, c)}</GlassTd>)}
              </tr>
            ))}
          </tbody>
          <tfoot className="text-[color:var(--tx)]">
            <tr className="border-t border-[color:var(--bd-2)]">
              {cols.map((c, i) => <GlassTd key={c.key} className={(c.money ? 'text-end ' : '') + 'font-medium'}>{i === 0 ? L('Page total', 'إجمالي الصفحة') : <span dir="ltr" className="tabular-nums">{totalCell(c, view.pageTotals)}</span>}</GlassTd>)}
            </tr>
            <tr>
              {cols.map((c, i) => <GlassTd key={c.key} className={(c.money ? 'text-end ' : '') + 'font-semibold'}>{i === 0 ? L(`Total (${view.total} lines)`, `الإجمالي (${view.total} سطر)`) : <span dir="ltr" className="tabular-nums">{totalCell(c, view.filteredTotals)}</span>}</GlassTd>)}
            </tr>
          </tfoot>
        </table>
      </div>
      <div className="px-4 pb-4">
        <ListPagination page={view.page} pageSize={pageSize} total={view.total} onPage={setPage} onPageSize={n => setState(s => ({ ...s, pageSize: n, page: 1 }))} label={L('lines', 'سطر')} />
        {Object.values(filters).some(v => String(v || '').trim()) && <GlassButton size="sm" variant="secondary" className="mt-2" onClick={() => setFilters(() => ({}))}>{L('Clear filters', 'مسح التصفية')}</GlassButton>}
      </div>
    </>
  );
}
