'use client';

/* Trial balance over the ledger-report engine (acc_fr_trial_balance, migration v33): the imported SmartLife ledger
   before the cutover date and the books kept here after it, posted entries only. Opening balances are computed from
   the stored ledger (the fiscal year's opening entry plus the movement before the first day). Totals add each account
   once; the checks panel (ledger balance, each journal, lines and headers, conflicts, unconfirmed entries) is computed on
   the complete unfiltered ledger and never declares the books correct. */

import { useMemo, useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { GlassCard, GlassSelect, GlassField, GlassInput } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { trialBalanceTable, visibleRows, statementHref } from '@/lib/ledgerReports';
import { useL, useReport, useDimensions, StateBox, Notices, Checks, PeriodFields, BranchField, CostCenterField, FilterCard, ExportBar, TreeTable, DrillLink, Amount, currentYear } from '@/components/FinancialReportKit';

export default function TrialBalancePage() {
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [form, setForm] = useState({ fiscal_year: currentYear(), from: '', to: '', branch: '', cost_center: '', account_type: '', party: '', search: '', include_zero: false, exclude_unconfirmed: false });
  const [query, setQuery] = useState({ report: 'trial-balance', fiscal_year: currentYear() });
  const [level, setLevel] = useState('');
  const [showParents, setShowParents] = useState(true);
  const [collapsed, setCollapsed] = useState(() => new Set());
  const { phase, data, error, reload } = useReport(query);

  function apply() {
    const q = { report: 'trial-balance' };
    if (form.fiscal_year) q.fiscal_year = form.fiscal_year;
    if (form.from) q.from = form.from;
    if (form.to) q.to = form.to;
    for (const k of ['branch', 'cost_center', 'account_type', 'party', 'search']) if (form[k]) q[k] = form[k];
    if (form.include_zero) q.include_zero = 'true';
    if (form.exclude_unconfirmed) q.exclude_unconfirmed = 'true';
    setCollapsed(new Set());
    setQuery(q);
  }
  const view = { maxLevel: Number(level) || null, showParents, collapsed };
  const rows = useMemo(() => (data ? visibleRows(data.rows, view) : []), [data, level, showParents, collapsed]); // eslint-disable-line react-hooks/exhaustive-deps
  const table = useMemo(() => (data ? trialBalanceTable(data, lang, { maxLevel: Number(level) || null, showParents, collapsed }) : null), [data, lang, level, showParents, collapsed]);
  const maxLevel = (data && data.max_level) || (dims && dims.max_level) || 1;
  const toggle = code => setCollapsed(s => { const n = new Set(s); if (n.has(code)) n.delete(code); else n.add(code); return n; });
  const t = data && data.totals;
  const c = data && data.ledger_check;

  return (
    <div className="space-y-4">
      <PageHeader title={L('Trial balance', 'ميزان المراجعة')}
        description={L('Opening, period movement and closing per account from the stored ledger: the previous system before the cutover date, the books kept here after it.',
          'الرصيد الافتتاحي والحركة والرصيد الختامي لكل حساب من الدفتر المخزن: سمارت لايف قبل تاريخ التحويل، والدفاتر هنا بعده.')}
        actions={<ExportBar table={table} lang={lang} fileName={`trial-balance-${data ? `${data.date_from}_${data.date_to}` : ''}`} disabled={!data}
          xlsxQuery={{ ...query, level: level || '', show_parents: String(showParents) }} />} />

      <FilterCard onApply={apply} lang={lang} busy={phase === 'loading'}>
        <PeriodFields dims={dims} value={form} onChange={setForm} lang={lang} />
        <BranchField dims={dims} value={form.branch} onChange={v => setForm({ ...form, branch: v })} lang={lang} />
        <CostCenterField dims={dims} value={form.cost_center} onChange={v => setForm({ ...form, cost_center: v })} lang={lang} />
        <GlassField label={L('Account type', 'نوع الحساب')}>
          <GlassSelect value={form.account_type} onChange={e => setForm({ ...form, account_type: e.target.value })}>
            <option value="">{L('All', 'الكل')}</option>
            {[['Asset', 'أصول'], ['Liability', 'التزامات'], ['Equity', 'حقوق ملكية'], ['Revenue', 'إيرادات'], ['Expense', 'مصروفات'], ['untyped', 'بدون نوع']]
              .map(([v, ar]) => <option key={v} value={v}>{lang === 'ar' ? ar : v === 'untyped' ? 'No type yet' : v}</option>)}
          </GlassSelect>
        </GlassField>
        <GlassField label={L('Accounts', 'الحسابات')}>
          <GlassSelect value={form.party} onChange={e => setForm({ ...form, party: e.target.value })}>
            <option value="">{L('All accounts', 'كل الحسابات')}</option>
            <option value="customer">{L('Customers', 'العملاء')}</option>
            <option value="supplier">{L('Suppliers', 'الموردون')}</option>
          </GlassSelect>
        </GlassField>
        <GlassField label={L('Search', 'بحث')}><GlassInput value={form.search} maxLength={100} onChange={e => setForm({ ...form, search: e.target.value })} placeholder={L('Number or name', 'الرقم أو الاسم')} /></GlassField>
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={form.include_zero} onChange={e => setForm({ ...form, include_zero: e.target.checked })} />{L('Zero-balance accounts', 'الحسابات الصفرية')}</label>
        <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={form.exclude_unconfirmed} onChange={e => setForm({ ...form, exclude_unconfirmed: e.target.checked })} />{L('Leave out entries whose posting is not confirmed', 'استبعاد قيود لم تؤكد حالة ترحيلها')}</label>
      </FilterCard>

      <GlassCard pad className="space-y-3">
        <div className="flex flex-wrap items-end gap-3 print:hidden">
          <GlassField label={L('Level', 'المستوى')}>
            <div role="group" aria-label={L('Level', 'المستوى')} className="flex gap-1">
              {[['', L('All', 'الكل')], ...Array.from({ length: maxLevel }, (_, i) => [String(i + 1), String(i + 1)])].map(([v, label]) => (
                <button key={v || 'all'} type="button" aria-pressed={level === v} onClick={() => setLevel(v)}
                  className={`h-9 min-w-9 rounded-lg border px-2 text-sm font-medium ${level === v ? 'bg-[color:var(--brand,#2563eb)] text-white border-transparent' : 'border-[color:var(--line,#d1d5db)] bg-white text-[color:var(--tx-2,#334155)]'}`}>{label}</button>
              ))}
            </div>
          </GlassField>
          <label className="flex items-center gap-2 text-sm pb-2"><input type="checkbox" checked={showParents} onChange={e => setShowParents(e.target.checked)} />{L('Show parent accounts', 'إظهار الحسابات الرئيسية')}</label>
          {data && <div className="text-xs text-[color:var(--tx-3)] pb-2">{data.date_from} → {data.date_to} · {L(`${t.accounts} accounts`, `${t.accounts} حساب`)}</div>}
        </div>
        <StateBox phase={phase} error={error} lang={lang} onRetry={reload}
          empty={phase === 'ok' && data && !data.rows.length ? L('No account has figures for these filters.', 'لا توجد أرصدة لهذه المرشحات.') : null} />
        {phase === 'ok' && data && (
          <>
            <Notices warnings={table.warnings} notes={table.notes} />
            {data.rows.length > 0 && (
              <TreeTable lang={lang} columns={table.columns} rows={[...rows, table.rows[table.rows.length - 1]]} collapsed={collapsed} onToggle={showParents ? toggle : null}
                caption={table.title}
                cell={(r, col) => {
                  if (col.key === 'account_name') {
                    const name = lang === 'ar' ? r.name_ar || r.name : r.name || r.name_ar;
                    return r._kind === 'total' ? r.account_name : <DrillLink href={r.account_code ? statementHref(r, data.date_from, data.date_to, data.filters) : null}>{name}</DrillLink>;
                  }
                  return r[col.key];
                }} />
            )}
            <Checks lang={lang} checks={table.checks} />
            {c && (
              <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-3">
                <div><dt className="text-[color:var(--tx-3)]">{L('Complete ledger: opening Dr / Cr', 'الدفتر الكامل: افتتاحي مدين / دائن')}</dt><dd><Amount value={c.opening_debit} /> / <Amount value={c.opening_credit} /></dd></div>
                <div><dt className="text-[color:var(--tx-3)]">{L('Complete ledger: movement Dr / Cr', 'الدفتر الكامل: حركة مدين / دائن')}</dt><dd><Amount value={c.movement_debit} /> / <Amount value={c.movement_credit} /></dd></div>
                <div><dt className="text-[color:var(--tx-3)]">{L('Complete ledger: total Dr / Cr', 'الدفتر الكامل: إجمالي مدين / دائن')}</dt><dd><Amount value={c.total_debit} /> / <Amount value={c.total_credit} /></dd></div>
              </dl>
            )}
          </>
        )}
      </GlassCard>
    </div>
  );
}
