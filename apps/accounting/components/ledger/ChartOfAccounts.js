'use client';

/* Chart of accounts (v32): TREE view (default) and TABLE view over acc_chart_of_accounts, built from the real parent
   links at any depth (lib/ledgerCore.js buildTree). Per node its own balance and, for a parent, the total of its
   subtree (own + every child once). Expand / collapse, Expand all / Collapse all, expand to level N, search by number
   or Arabic / English name revealing the ancestors, branch filter, integrity check. A number opens its statement.
   Administrators add, edit, deactivate / restore and delete unused accounts (components/ledger/AccountForm.js). */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, GlassSkeletonRows, GlassTabs, GlassModal, GlassTextarea, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import * as core from '@/lib/ledgerCore';
import { exportLedger } from '@/lib/ledgerExport';
import AccountForm from '@/components/ledger/AccountForm';

const TYPE_AR = { Asset: 'أصول', Liability: 'خصوم', Equity: 'حقوق ملكية', Revenue: 'إيرادات', Expense: 'مصروفات' };
const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);

/* mode 'balances': the Account Balances page (/account-balances): same figures from /api/account-balances under that
   module, table view first, no maintenance; account numbers lead to statements only for users who hold Chart of Accounts. */
export default function ChartOfAccounts({ mode = 'chart' }) {
  const balancesMode = mode === 'balances';
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission('accounts');
  const isAdmin = perm.role === 'admin' && !balancesMode;
  const canStatement = !!perm.view;
  const [view, setView] = useState(balancesMode ? 'table' : 'tree');
  const [asOf, setAsOf] = useState(todayIso());
  const [branch, setBranch] = useState('');
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState('');     // '' all | a type | 'none'
  const [statusFilter, setStatusFilter] = useState(''); // '' all | 'active' | 'inactive'
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [expanded, setExpanded] = useState(new Set());
  const [groupsOpen, setGroupsOpen] = useState(new Set());   // the six type headers start collapsed, as in the reference
  const [selected, setSelected] = useState(null);
  const toggleGroup = d => setGroupsOpen(prev => { const next = new Set(prev); if (next.has(d)) next.delete(d); else next.add(d); return next; });
  const openAllGroups = () => setGroupsOpen(new Set(['1', '2', '3', '4', '5', '6']));
  const [form, setForm] = useState(null);          // { account } | { parentId }
  const [action, setAction] = useState(null);      // { kind: 'deactivate'|'restore'|'delete', account }
  const [integrity, setIntegrity] = useState(null);
  const [busy, setBusy] = useState('');

  /* Saved links and the redirects from the old pages: ?view=table|tree, ?branch=, ?q=, ?as_of= */
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get('view') === 'table' || p.get('view') === 'tree') setView(p.get('view'));
    if (p.get('branch')) setBranch(p.get('branch'));
    if (p.get('q')) setSearch(p.get('q'));
    if (/^\d{4}-\d{2}-\d{2}$/.test(p.get('as_of') || '')) setAsOf(p.get('as_of'));
  }, []);

  const load = useCallback(async () => {
    setError(null);
    try {
      const q = new URLSearchParams({ as_of: asOf }); if (branch) q.set('branch', branch);
      setData(await voucherRequest(`${balancesMode ? '/api/account-balances' : '/api/chart-of-accounts'}?${q}`));
    } catch (e) { setError(e); }
  }, [asOf, branch]);
  useEffect(() => { load(); }, [load]);

  const accounts = useMemo(() => (data ? data.accounts : []), [data]);
  const tree = useMemo(() => core.buildTree(accounts, { figures: core.accountFigures }), [accounts]);
  /* Search and filters keep every level: a match is shown with its ancestors, never cut out of the tree. */
  const hit = useMemo(() => {
    const passes = n => (!typeFilter || (typeFilter === 'none' ? !n.account_type : n.account_type === typeFilter))
      && (!statusFilter || (statusFilter === 'active' ? n.is_active : !n.is_active));
    const base = search.trim() ? core.searchTree(tree.byId, search) : { matches: new Set([...tree.byId.keys()]), expand: new Set() };
    const matches = new Set([...base.matches].filter(id => passes(tree.byId.get(id))));
    const expand = new Set();
    for (const id of matches) for (const a of tree.byId.get(id).path) expand.add(a);
    return { matches, expand };
  }, [tree, search, typeFilter, statusFilter]);
  const searching = search.trim() !== '' || !!typeFilter || !!statusFilter;
  const open = useMemo(() => (searching ? new Set([...expanded, ...hit.expand]) : expanded), [searching, expanded, hit]);
  const rows = useMemo(() => {
    if (view === 'table') {
      const all = [...tree.byId.values()].sort((a, b) => (a.account_code < b.account_code ? -1 : 1));
      return searching ? all.filter(n => hit.matches.has(n.id)) : all;
    }
    return searching ? core.filteredRows(tree.roots, core.keepSet(tree.byId, hit), open) : core.visibleRows(tree.roots, open);
  }, [view, tree, searching, hit, open]);

  const toggle = id => setExpanded(prev => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const name = a => (lang === 'ar' ? a.name_ar || a.name : a.name || a.name_ar);
  const bal = n => (n.children.length ? n.total.balance : n.own.balance);
  const branchName = id => (data?.branches || []).find(b => b.id === id)?.name || id;
  const statementLink = a => core.statementHref(a.account_code, { branch });

  async function runIntegrity() {
    setBusy('integrity');
    try { setIntegrity(await voucherRequest('/api/chart-of-accounts/integrity')); } catch (e) { toast(errorText(e, lang), 'error'); } finally { setBusy(''); }
  }
  async function doExport(format) {
    setBusy(format);
    try {
      const columns = [{ key: 'code', en: 'Number', ar: 'الرقم' }, { key: 'name', en: 'Name', ar: 'الاسم' }, { key: 'name_ar', en: 'Arabic name', ar: 'الاسم العربي' },
        { key: 'level', en: 'Level', ar: 'المستوى' }, { key: 'type', en: 'Type', ar: 'النوع' }, { key: 'parent', en: 'Parent', ar: 'الرئيسي' },
        { key: 'balance', en: 'Balance', ar: 'الرصيد', money: true }, { key: 'status', en: 'Status', ar: 'الحالة' }];
      const all = [...tree.byId.values()].sort((a, b) => (a.account_code < b.account_code ? -1 : 1)).filter(n => !searching || hit.matches.has(n.id));
      await exportLedger({ format, lang, title: L('Chart of Accounts', 'دليل الحسابات'), fileName: 'chart-of-accounts', columns,
        period: asOf, summary: [[L('Balances as of', 'الأرصدة في'), asOf], [L('Branch', 'الفرع'), branch ? branchName(branch) : L('All branches', 'كل الفروع')]],
        rows: all.map(n => ({ code: n.account_code, name: n.name, name_ar: n.name_ar || '', level: n.depth + 1, type: n.account_type ? L(n.account_type, TYPE_AR[n.account_type]) : '',
          parent: n.parent_id ? tree.byId.get(n.parent_id)?.account_code || '' : '', balance: core.fromUnits(bal(n)), status: n.is_active ? L('Active', 'نشط') : L('Inactive', 'غير نشط') })),
        /* Parents show the sum of their children, so only leaf accounts are added: no double counting. Skipped for a search, which lists part of the chart. */
        totalsRows: searching ? [] : [{ label: L('Net of all accounts (leaf accounts only; zero when the books balance)', 'صافي كل الحسابات (الحسابات الفرعية فقط؛ صفر عند توازن الدفاتر)'),
          values: { balance: core.fromUnits([...tree.byId.values()].filter(n => !n.children.length).reduce((t, n) => t + core.toUnits(n.own.balance), 0)) } }] });
    } catch (e) { toast(e.message || L('Could not export.', 'تعذر التصدير.'), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={balancesMode ? L('Account Balances', 'أرصدة الحسابات') : L('Chart of Accounts', 'دليل الحسابات')}
        description={L('Every account with its own balance; a parent shows the total of the accounts below it. Balances include the full history of each account.', 'كل حساب برصيده؛ ويُظهر الحساب الرئيسي مجموع ما تحته. الأرصدة تشمل كامل تاريخ كل حساب.')}
        badge={data && <GlassBadge tone="cyan">{data.accounts.length} {L('accounts', 'حساب')}</GlassBadge>}
        actions={<>
          {isAdmin && <GlassButton onClick={() => setForm({ parentId: '' })}>{L('Add account', 'إضافة حساب')}</GlassButton>}
          {isAdmin && <GlassButton variant="secondary" onClick={runIntegrity} loading={busy === 'integrity'}>{L('Integrity check', 'فحص السلامة')}</GlassButton>}
          <GlassButton variant="secondary" onClick={() => doExport('excel')} loading={busy === 'excel'} disabled={!data}>Excel</GlassButton>
          <GlassButton variant="secondary" onClick={() => doExport('pdf')} loading={busy === 'pdf'} disabled={!data}>PDF</GlassButton>
          <GlassButton variant="secondary" onClick={() => doExport('print')} loading={busy === 'print'} disabled={!data}>{L('Print', 'طباعة')}</GlassButton>
        </>} />

      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-3 items-end">
          <label className="block lg:col-span-2">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Search number or name', 'ابحث بالرقم أو الاسم')}</span>
            <GlassInput type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder={L('e.g. 1101 or cash / النقدية', 'مثال 1101 أو النقدية')} aria-label={L('Search accounts', 'بحث في الحسابات')} />
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Balances as of', 'الأرصدة في')}</span>
            <GlassInput type="date" value={asOf} onChange={e => e.target.value && setAsOf(e.target.value)} />
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Branch', 'الفرع')}</span>
            <GlassSelect value={branch} onChange={e => setBranch(e.target.value)}>
              <option value="">{L('All branches', 'كل الفروع')}</option>
              {(data?.branches || []).map(b => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}
            </GlassSelect>
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Type', 'النوع')}</span>
            <GlassSelect value={typeFilter} onChange={e => setTypeFilter(e.target.value)}>
              <option value="">{L('All types', 'كل الأنواع')}</option>
              {core.ACCOUNT_TYPES.map(t => <option key={t} value={t}>{L(t, TYPE_AR[t])}</option>)}
              <option value="none">{L('Not set', 'غير محدد')}</option>
            </GlassSelect>
          </label>
          <label className="block">
            <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Status', 'الحالة')}</span>
            <GlassSelect value={statusFilter} onChange={e => setStatusFilter(e.target.value)}>
              <option value="">{L('All', 'الكل')}</option><option value="active">{L('Active', 'نشط')}</option><option value="inactive">{L('Inactive', 'غير نشط')}</option>
            </GlassSelect>
          </label>
          <GlassTabs items={[{ value: 'tree', label: L('Tree', 'شجرة') }, { value: 'table', label: L('Table', 'جدول') }]} value={view} onChange={setView} />
        </div>
        {view === 'tree' && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
            <GlassButton size="sm" variant="secondary" onClick={() => { setExpanded(core.expandAll(tree.byId)); openAllGroups(); }}>{L('Expand all', 'توسيع الكل')}</GlassButton>
            <GlassButton size="sm" variant="secondary" onClick={() => { setExpanded(new Set()); setGroupsOpen(new Set()); }}>{L('Collapse all', 'طي الكل')}</GlassButton>
            <span className="text-[color:var(--tx-3)]">{L('Expand to level', 'توسيع حتى المستوى')}</span>
            {Array.from({ length: Math.max(1, tree.maxDepth + 1) }, (_, i) => i + 1).map(n =>
              <GlassButton key={n} size="sm" variant="secondary" onClick={() => { setExpanded(core.expandToLevel(tree.byId, n)); openAllGroups(); }} aria-label={L(`Expand to level ${n}`, `توسيع حتى المستوى ${n}`)}>{n}</GlassButton>)}
          </div>
        )}
        {data?.native_excluded_by_branch && <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('A branch filter shows the historical lines of that branch only: entries from the cutover carry no branch and are left out.', 'تصفية الفرع تُظهر السطور التاريخية لهذا الفرع فقط: القيود منذ التحول بلا فرع ولا تُحتسب.')}</p>}
      </GlassCard>

      {integrity && <IntegrityCard result={integrity} lang={lang} onClose={() => setIntegrity(null)} />}

      <GlassCard>
        {error ? (
          <div className="p-6 text-sm" role="alert">
            <p className="text-[color:var(--tx)]">{errorText(error, lang)}</p>
            {error.status !== 403 && error.code !== 'NOT_INSTALLED' && <GlassButton size="sm" variant="secondary" className="mt-3" onClick={load}>{L('Try again', 'حاول مجدداً')}</GlassButton>}
          </div>
        ) : !data ? (
          <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={8} cols={5} /></div>
        ) : view !== 'tree' && rows.length === 0 ? (
          <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{searching ? L('No account matches this search.', 'لا يوجد حساب مطابق.') : L('The chart has no accounts yet. Import it in Settings > Accounting setup.', 'لا توجد حسابات بعد. استوردها من الإعدادات > إعداد المحاسبة.')}</p>
        ) : view === 'tree' ? (
          <TreePane rows={rows} tree={tree} open={open} toggle={toggle} groupsOpen={groupsOpen} toggleGroup={toggleGroup} searching={searching} hit={hit} name={name} bal={bal} lang={lang}
            isAdmin={isAdmin} canStatement={canStatement} statementLink={statementLink} selected={selected} setSelected={setSelected} setForm={setForm} setAction={setAction} branchName={branchName} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px]">
              <caption className="sr-only">{L('Chart of accounts', 'دليل الحسابات')}</caption>
              <thead><tr>
                <GlassTh>{L('Account', 'الحساب')}</GlassTh>
                {view === 'table' && <GlassTh>{L('Level', 'المستوى')}</GlassTh>}
                {view === 'table' && <GlassTh>{L('Parent', 'الرئيسي')}</GlassTh>}
                {view === 'table' && <GlassTh>{L('Branch', 'الفرع')}</GlassTh>}
                {view === 'table' && <GlassTh>{L('Currency', 'العملة')}</GlassTh>}
                <GlassTh>{L('Type', 'النوع')}</GlassTh>
                <GlassTh className="text-end">{L('Balance', 'الرصيد')}</GlassTh>
                <GlassTh>{L('Status', 'الحالة')}</GlassTh>
                <GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
              </tr></thead>
              <tbody>
                {rows.map(n => (
                  <tr key={n.id} className={'hover:bg-[color:var(--pr-soft)] ' + (searching && hit.matches.has(n.id) ? 'bg-[color:var(--pr-soft)]' : '')}>
                    <GlassTd className="!whitespace-normal">
                      <div className="flex items-center gap-1.5" style={view === 'tree' ? { paddingInlineStart: `${n.depth * 18}px` } : undefined}>
                        {view === 'tree' && (n.children.length ? (
                          <button type="button" onClick={() => toggle(n.id)} aria-expanded={open.has(n.id)} aria-label={(open.has(n.id) ? L('Collapse ', 'طي ') : L('Expand ', 'توسيع ')) + n.account_code}
                            className="h-7 w-7 shrink-0 rounded-md border border-[color:var(--bd-2)] text-xs text-[color:var(--tx-2)] hover:bg-[color:var(--bg-card)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[color:var(--pr)]">
                            {open.has(n.id) ? '−' : '+'}
                          </button>
                        ) : <span className="w-7 shrink-0" aria-hidden="true" />)}
                        {canStatement ? <Link href={statementLink(n)} dir="ltr" className="font-medium text-[color:var(--pr)] hover:underline tabular-nums">{n.account_code}</Link>
                          : <span dir="ltr" className="font-medium tabular-nums">{n.account_code}</span>}
                        <span className={n.children.length ? 'font-semibold text-[color:var(--tx)]' : 'text-[color:var(--tx-2)]'}>{name(n)}</span>
                        {n.children.length > 0 && <span className="text-[11px] text-[color:var(--tx-4)]">({n.descendants})</span>}
                        {(n.orphan || n.cycle) && <GlassBadge tone="red">{n.cycle ? L('Cycle', 'حلقة') : L('Parent missing', 'الرئيسي مفقود')}</GlassBadge>}
                      </div>
                    </GlassTd>
                    {view === 'table' && <GlassTd>{n.depth + 1}</GlassTd>}
                    {view === 'table' && <GlassTd dir="ltr">{n.parent_id ? tree.byId.get(n.parent_id)?.account_code || '—' : '—'}</GlassTd>}
                    {view === 'table' && <GlassTd>{n.branch_id ? branchName(n.branch_id) : L('All branches', 'كل الفروع')}</GlassTd>}
                    {view === 'table' && <GlassTd dir="ltr">{n.currency || 'SAR'}</GlassTd>}
                    <GlassTd>{n.account_type ? L(n.account_type, TYPE_AR[n.account_type]) : <span className="text-[color:var(--tx-4)]">{L('Not set', 'غير محدد')}</span>}</GlassTd>
                    <GlassTd className="text-end"><span dir="ltr" className={'tabular-nums ' + (n.children.length ? 'font-semibold' : '')}>{core.formatAmount(core.fromUnits(bal(n)))}</span></GlassTd>
                    <GlassTd>{n.is_active ? <GlassBadge tone="emerald">{L('Active', 'نشط')}</GlassBadge> : <GlassBadge tone="slate">{L('Inactive', 'غير نشط')}</GlassBadge>}</GlassTd>
                    <GlassTd>
                        <div className="flex gap-1 justify-end">
                          <GlassButton size="sm" variant="ghost" onClick={() => setForm({ account: n, readOnly: true })}>{L('View', 'عرض')}</GlassButton>
                          {canStatement && <Link href={statementLink(n)}><GlassButton size="sm" variant="ghost">{L('Statement', 'كشف')}</GlassButton></Link>}
                          {isAdmin && <>
                          <GlassButton size="sm" variant="ghost" onClick={() => setForm({ parentId: n.id })} aria-label={L(`Add under ${n.account_code}`, `إضافة تحت ${n.account_code}`)}>+</GlassButton>
                          <GlassButton size="sm" variant="ghost" onClick={() => setForm({ account: n })}>{L('Edit', 'تعديل')}</GlassButton>
                          <GlassButton size="sm" variant="ghost" onClick={() => setAction({ kind: n.is_active ? 'deactivate' : 'restore', account: n })}>{n.is_active ? L('Deactivate', 'إيقاف') : L('Restore', 'استعادة')}</GlassButton>
                          {!n.source_system && !n.children.length && !n.own.lines && <GlassButton size="sm" variant="ghost" onClick={() => setAction({ kind: 'delete', account: n })}>{L('Delete', 'حذف')}</GlassButton>}
                          </>}
                        </div>
                    </GlassTd>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && data.not_in_chart.length > 0 && (
          <div className="border-t border-[color:var(--bd-2)] p-4 text-sm">
            <p className="font-medium text-[color:var(--tx)]">{L('Account numbers with ledger lines that are not in the chart', 'أرقام حسابات لها قيود وغير موجودة في الدليل')}</p>
            <ul className="mt-2 flex flex-wrap gap-2">
              {data.not_in_chart.map(r => <li key={r.account_code}><Link className="text-[color:var(--pr)] hover:underline" href={core.statementHref(r.account_code)} dir="ltr">{r.account_code || L('(no number)', '(بلا رقم)')}</Link> <span className="text-[color:var(--tx-3)]">{r.name}</span></li>)}
            </ul>
          </div>
        )}
      </GlassCard>

      {form && <AccountForm account={form.account} parentId={form.parentId} readOnly={!!form.readOnly} accounts={data.accounts} branches={data.branches || []} cutoverDate={data.cutover_date} lang={lang}
        onClose={() => setForm(null)} onSaved={() => { setForm(null); load(); }} />}
      {action && <ActionDialog action={action} lang={lang} onClose={() => setAction(null)} onDone={() => { setAction(null); load(); }} />}
    </div>
  );
}

/* SmartLife-style compact tree (owner reference, 2026-12-20): six type headers above the top accounts (grouped by the
   first digit of the account number: 1 Assets, 2 Liabilities and Equity, 3 Cost of goods sold, 4 Net Sales,
   5 Expenses, 6 Income), dotted nesting guides, a square expand box, "Name #number", "+" to add a child and a pencil to
   edit on the row, and the balance at the end. Clicking a name selects the account and shows its details beside the tree. */
const GROUPS = [['1', 'Assets', 'الأصول'], ['2', 'Liabilities and Equity', 'الخصوم وحقوق الملكية'], ['3', 'Cost of goods sold', 'تكلفة البضاعة المباعة'],
  ['4', 'Net Sales', 'صافي المبيعات'], ['5', 'Expenses', 'المصروفات'], ['6', 'Income', 'الإيرادات']];

function TreePane({ rows, tree, open, toggle, groupsOpen, toggleGroup, searching, hit, name, bal, lang, isAdmin, canStatement, statementLink, selected, setSelected, setForm, setAction, branchName }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const rootOf = n => (n.path.length ? tree.byId.get(n.path[0]) : n);
  const entries = [];
  for (const [digit, en, ar] of GROUPS) {
    const own = rows.filter(n => String(rootOf(n).account_code || '').startsWith(digit));
    const roots = tree.roots.filter(r => String(r.account_code || '').startsWith(digit));
    if (searching && !own.length) continue;
    const total = roots.reduce((t, r) => t + ((r.total && r.total.balance) || 0), 0);
    entries.push({ kind: 'group', digit, label: L(en, ar), total, count: roots.length });
    if (groupsOpen.has(digit) || searching) for (const n of own) entries.push({ kind: 'node', n });
  }
  const sel = selected ? tree.byId.get(selected) : null;
  const guide = depth => Array.from({ length: depth }, (_, i) => <span key={i} aria-hidden="true" className="inline-block w-5 self-stretch border-s border-dotted border-[color:var(--bd-1)]" />);
  const box = (isOpen, onClick, label) => (
    <button type="button" onClick={onClick} aria-expanded={isOpen} aria-label={label}
      className="h-4 w-4 shrink-0 grid place-items-center border border-[color:var(--tx-3)] bg-white text-[11px] leading-none text-[color:var(--tx-2)] hover:border-[color:var(--pr)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[color:var(--pr)]">
      {isOpen ? '−' : '+'}
    </button>);
  const handle = <span aria-hidden="true" className="text-[color:var(--pr)] text-[15px] leading-none select-none">≡</span>;
  return (
    <div className="grid lg:grid-cols-[minmax(0,1fr)_340px] gap-0">
      <div role="tree" aria-label={L('Chart of accounts', 'دليل الحسابات')} className="min-w-0 py-2">
        {entries.map(e => e.kind === 'group' ? (
          <div key={'g' + e.digit} role="treeitem" aria-expanded={groupsOpen.has(e.digit) || searching} className="flex items-center gap-2 py-1.5 ps-3 pe-3 border-b border-dotted border-[color:var(--bd-2)]">
            {box(groupsOpen.has(e.digit) || searching, () => toggleGroup(e.digit), (groupsOpen.has(e.digit) ? L('Collapse ', 'طي ') : L('Expand ', 'توسيع ')) + e.label)}
            {handle}
            <span className="text-[15px] font-semibold text-[color:var(--pr)]">{e.label}</span>
            {isAdmin && <button type="button" onClick={() => setForm({ parentId: '' })} aria-label={L('Add main account', 'إضافة حساب رئيسي')} className="text-[color:var(--tx-3)] hover:text-[color:var(--pr)] text-base leading-none">+</button>}
            <span className="ms-auto text-[11px] text-[color:var(--tx-4)]">{e.count} {L('main accounts', 'حسابات رئيسية')}</span>
            <span dir="ltr" className="tabular-nums text-sm font-semibold w-36 text-end">{core.formatAmount(core.fromUnits(e.total))}</span>
          </div>
        ) : (() => {
          const n = e.n; const isParent = n.children.length > 0; const isOpen = open.has(n.id);
          return (
            <div key={n.id} role="treeitem" aria-level={n.depth + 2} aria-expanded={isParent ? isOpen : undefined} aria-selected={selected === n.id}
              className={'flex items-center gap-1.5 ps-3 pe-3 min-h-[30px] hover:bg-[color:var(--pr-soft)] ' + (selected === n.id ? 'bg-[color:var(--pr-soft)] ' : '') + (searching && hit.matches.has(n.id) ? 'font-medium ' : '')}>
              <span className="inline-flex self-stretch items-center">{guide(n.depth + 1)}</span>
              {isParent ? box(isOpen, () => toggle(n.id), (isOpen ? L('Collapse ', 'طي ') : L('Expand ', 'توسيع ')) + n.account_code) : <span className="w-4 shrink-0" aria-hidden="true" />}
              {handle}
              <button type="button" onClick={() => setSelected(selected === n.id ? null : n.id)}
                className={'text-start text-sm hover:underline ' + (n.is_active ? 'text-[color:var(--pr)]' : 'text-[color:var(--tx-4)] line-through') + (isParent ? ' font-medium' : '')}>
                {name(n)} <span dir="ltr" className="tabular-nums">#{n.account_code}</span>
              </button>
              {!n.is_active && <GlassBadge tone="slate">{L('Inactive', 'غير نشط')}</GlassBadge>}
              {(n.orphan || n.cycle) && <GlassBadge tone="red">{n.cycle ? L('Cycle', 'حلقة') : L('Parent missing', 'الرئيسي مفقود')}</GlassBadge>}
              {isAdmin && <button type="button" onClick={() => setForm({ parentId: n.id })} aria-label={L(`Add under ${n.account_code}`, `إضافة تحت ${n.account_code}`)} className="text-[color:var(--tx-3)] hover:text-[color:var(--pr)] text-base leading-none px-0.5">+</button>}
              {isAdmin && <button type="button" onClick={() => setForm({ account: n })} aria-label={L(`Edit ${n.account_code}`, `تعديل ${n.account_code}`)} className="text-[color:var(--pr)] text-sm leading-none px-0.5">✎</button>}
              <span dir="ltr" className={'ms-auto tabular-nums text-sm w-36 text-end ' + (isParent ? 'font-semibold' : 'text-[color:var(--tx-2)]')}>{core.formatAmount(core.fromUnits(bal(n)))}</span>
            </div>);
        })())}
        {entries.length === 0 && <p className="p-6 text-center text-sm text-[color:var(--tx-3)]">{L('No account matches this search.', 'لا يوجد حساب مطابق.')}</p>}
      </div>
      <aside aria-label={L('Account details', 'تفاصيل الحساب')} className="border-t lg:border-t-0 lg:border-s border-[color:var(--bd-2)] p-4 text-sm">
        {!sel ? <p className="text-[color:var(--tx-3)]">{L('Select an account to see its details.', 'اختر حساباً لعرض تفاصيله.')}</p> : (
          <div className="space-y-3">
            <div>
              <p dir="ltr" className="tabular-nums text-xs text-[color:var(--tx-3)]">#{sel.account_code}</p>
              <h3 className="text-base font-semibold text-[color:var(--tx)]">{name(sel)}</h3>
              {sel.name && sel.name_ar && sel.name !== sel.name_ar && <p className="text-[color:var(--tx-3)]">{lang === 'ar' ? sel.name : sel.name_ar}</p>}
            </div>
            <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-y-1.5">
              <dt className="text-[color:var(--tx-3)]">{L('Type', 'النوع')}</dt><dd>{sel.account_type ? L(sel.account_type, TYPE_AR[sel.account_type]) : L('Not set', 'غير محدد')}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('Main account', 'الحساب الرئيسي')}</dt>
              <dd>{sel.path.length ? sel.path.map(id => tree.byId.get(id)).map(p => <span key={p.id} dir="ltr" className="inline-block me-1">#{p.account_code}</span>) : '—'}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('Branch', 'الفرع')}</dt><dd>{sel.branch_id ? branchName(sel.branch_id) : L('All branches', 'كل الفروع')}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('Currency', 'العملة')}</dt><dd dir="ltr">{sel.currency || 'SAR'}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('Status', 'الحالة')}</dt><dd>{sel.is_active ? L('Active', 'نشط') : L('Inactive', 'غير نشط')}</dd>
              <dt className="text-[color:var(--tx-3)]">{L('Own balance', 'الرصيد')}</dt><dd dir="ltr" className="tabular-nums">{core.formatAmount(core.fromUnits(sel.own.balance))}</dd>
              {sel.children.length > 0 && <><dt className="text-[color:var(--tx-3)]">{L('With sub-accounts', 'مع الفرعية')}</dt><dd dir="ltr" className="tabular-nums font-semibold">{core.formatAmount(core.fromUnits(sel.total.balance))}</dd></>}
              {sel.children.length > 0 && <><dt className="text-[color:var(--tx-3)]">{L('Sub-accounts', 'حسابات فرعية')}</dt><dd className="tabular-nums">{sel.children.length} ({sel.descendants})</dd></>}
              {sel.description && <><dt className="text-[color:var(--tx-3)]">{L('Description', 'الوصف')}</dt><dd>{sel.description}</dd></>}
            </dl>
            <div className="flex flex-wrap gap-2 pt-1">
              <GlassButton size="sm" variant="secondary" onClick={() => setForm({ account: sel, readOnly: true })}>{L('View', 'عرض')}</GlassButton>
              {canStatement && <Link href={statementLink(sel)}><GlassButton size="sm" variant="secondary">{L('Statement', 'كشف الحساب')}</GlassButton></Link>}
              {isAdmin && <GlassButton size="sm" variant="secondary" onClick={() => setForm({ account: sel })}>{L('Edit', 'تعديل')}</GlassButton>}
              {isAdmin && <GlassButton size="sm" variant="secondary" onClick={() => setForm({ parentId: sel.id })}>{L('Add sub-account', 'إضافة حساب فرعي')}</GlassButton>}
              {isAdmin && <GlassButton size="sm" variant="ghost" onClick={() => setAction({ kind: sel.is_active ? 'deactivate' : 'restore', account: sel })}>{sel.is_active ? L('Deactivate', 'إيقاف') : L('Restore', 'استعادة')}</GlassButton>}
            </div>
          </div>)}
      </aside>
    </div>
  );
}

function ActionDialog({ action, lang, onClose, onDone }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const a = action.account;
  const title = { deactivate: L('Deactivate account', 'إيقاف الحساب'), restore: L('Restore account', 'استعادة الحساب'), delete: L('Delete account', 'حذف الحساب') }[action.kind];
  async function go() {
    setBusy(true); setError(null);
    try {
      if (action.kind === 'delete') await voucherRequest(`/api/chart-of-accounts/${a.id}`, 'DELETE', { reason });
      else await voucherRequest(`/api/chart-of-accounts/${a.id}`, 'PATCH', { action: action.kind, reason });
      toast(L('Done.', 'تم.'), 'success'); onDone();
    } catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <GlassModal title={title} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-[color:var(--tx-2)]"><span dir="ltr">{a.account_code}</span> — {(lang === 'ar' && a.name_ar) || a.name}</p>
        {action.kind === 'delete' && <p className="text-sm text-[color:var(--tx-3)]">{L('Only an account created here that nothing refers to can be deleted. This cannot be undone; the deletion is recorded.', 'يمكن حذف حساب أنشئ هنا ولا يشير إليه شيء فقط. لا يمكن التراجع، ويُسجّل الحذف.')}</p>}
        <label className="block">
          <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Reason (required)', 'السبب (مطلوب)')}</span>
          <GlassTextarea value={reason} onChange={e => setReason(e.target.value)} minLength={5} maxLength={500} rows={2} />
        </label>
        {error && <p role="alert" className="text-sm text-[#c2362f]">{errorText(error, lang)}</p>}
        <div className="flex justify-end gap-2">
          <GlassButton variant="secondary" onClick={onClose} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton>
          <GlassButton variant={action.kind === 'delete' ? 'danger' : 'primary'} onClick={go} loading={busy} disabled={reason.trim().length < 5}>{title}</GlassButton>
        </div>
      </div>
    </GlassModal>
  );
}

function IntegrityCard({ result, lang, onClose }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const items = [
    [L('Accounts', 'الحسابات'), result.accounts], [L('Imported from the previous system', 'مستوردة من النظام السابق'), result.imported_accounts],
    [L('Accounts in the source list', 'حسابات قائمة المصدر'), result.source_metadata_available ? result.source_accounts : L('not available', 'غير متاح')],
    [L('Source accounts missing here', 'حسابات المصدر المفقودة هنا'), result.source_missing_in_chart], [L('Duplicate numbers', 'أرقام مكررة'), result.duplicate_numbers],
    [L('Top-level accounts', 'حسابات المستوى الأعلى'), result.roots], [L('Orphans (parent missing)', 'بلا حساب رئيسي'), result.orphans],
    [L('Accounts in cycles', 'حسابات في حلقات'), result.in_cycles], [L('Deepest level', 'أعمق مستوى'), result.max_depth],
    [L('Parent differs from the source', 'الرئيسي يخالف المصدر'), result.parent_mismatches], [L('Headings', 'حسابات رئيسية'), result.headings],
    [L('Without a type', 'بلا نوع'), result.without_type], [L('Ledger numbers not in the chart', 'أرقام في الدفتر خارج الدليل'), `${result.ledger_numbers_not_in_chart} (${result.ledger_lines_not_in_chart} ${L('lines', 'سطر')})`],
  ];
  return (
    <GlassCard pad>
      <div className="flex items-start justify-between gap-3">
        <h2 className="text-base font-semibold text-[color:var(--tx)]">{L('Integrity check', 'فحص السلامة')} {result.ok ? <GlassBadge tone="emerald">{L('Passed', 'سليم')}</GlassBadge> : <GlassBadge tone="amber">{L('Needs attention', 'يحتاج مراجعة')}</GlassBadge>}</h2>
        <GlassButton size="sm" variant="ghost" onClick={onClose} aria-label={L('Close', 'إغلاق')}>×</GlassButton>
      </div>
      <dl className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-2 text-sm">
        {items.map(([k, v]) => <div key={k} className="flex justify-between gap-3 border-b border-[color:var(--bd-2)] py-1"><dt className="text-[color:var(--tx-3)]">{k}</dt><dd className="tabular-nums font-medium">{String(v)}</dd></div>)}
      </dl>
      {(result.failures || []).length > 0 && <p className="mt-3 text-sm text-[#c2362f]" role="alert">{L('Failures', 'إخفاقات')}: {result.failures.join(', ')}</p>}
      {(result.warnings || []).length > 0 && <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('Warnings', 'تنبيهات')}: {result.warnings.join(', ')}</p>}
      {result.parent_mismatch_samples && result.parent_mismatch_samples.length > 0 && (
        <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('Examples', 'أمثلة')}: {result.parent_mismatch_samples.map(s => `${s.account_code} (${s.actual_parent || '—'} → ${s.expected_parent})`).join(', ')}</p>
      )}
    </GlassCard>
  );
}
