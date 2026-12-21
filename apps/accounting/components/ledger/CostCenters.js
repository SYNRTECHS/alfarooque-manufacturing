'use client';

/* Cost centres (v32 master over acc_cost_centers): tree and table with each centre's expenses, income and result for a
   period (SmartLife-era lines and any native line that carries a centre), branch filter, search, add / edit / archive /
   restore, import of SmartLife's list (administrators) or of a CSV file (code, name, name_ar, parent_code), and export.
   A code opens the cost-centre statement. Numbers that appear on ledger lines but are not in the master are listed
   too, never hidden. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassTh, GlassTd, GlassTabs, GlassModal, GlassField, GlassTextarea, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import * as core from '@/lib/ledgerCore';
import { exportLedger } from '@/lib/ledgerExport';

const TYPE_AR = { department: 'قسم', project: 'مشروع', warehouse: 'مستودع', other: 'أخرى' };
const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const figures = n => ({ expenses: core.toUnits(n.expenses), income: core.toUnits(n.income), lines: Number(n.lines || 0) });

export default function CostCenters() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission('cost-centers');
  const isAdmin = perm.role === 'admin';
  const today = todayIso();
  const [from, setFrom] = useState(`${today.slice(0, 4)}-01-01`);
  const [to, setTo] = useState(today);
  const [branch, setBranch] = useState('');
  const [branches, setBranches] = useState([]);
  const [search, setSearch] = useState('');
  const [view, setView] = useState('tree');
  const [showArchived, setShowArchived] = useState(false);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [expanded, setExpanded] = useState(new Set());
  const [editing, setEditing] = useState(null);
  const [archiving, setArchiving] = useState(null);
  const [busy, setBusy] = useState('');
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const q = new URLSearchParams({ from, to }); if (branch) q.set('branch', branch);
      setData(await voucherRequest(`/api/cost-centers?${q}`));
    } catch (e) { setError(e); }
  }, [from, to, branch]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { voucherRequest(`/api/chart-of-accounts?as_of=${today}`).then(r => setBranches(r.branches || [])).catch(() => {}); }, [today]);

  const items = useMemo(() => (data ? data.cost_centers.filter(c => showArchived || !c.archived).map(c => ({ ...c, id: c.id || `line:${c.code}`, account_code: c.code })) : []), [data, showArchived]);
  const tree = useMemo(() => core.buildTree(items, { figures }), [items]);
  useEffect(() => { if (data && expanded.size === 0) setExpanded(core.expandToLevel(tree.byId, 2)); }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  const hit = useMemo(() => core.searchTree(tree.byId, search, ['code', 'name', 'name_ar']), [tree, search]);
  const searching = search.trim() !== '';
  const open = useMemo(() => (searching ? new Set([...expanded, ...hit.expand]) : expanded), [searching, expanded, hit]);
  const rows = useMemo(() => {
    if (view === 'table') { const all = [...tree.byId.values()].sort((a, b) => (a.code < b.code ? -1 : 1)); return searching ? all.filter(n => hit.matches.has(n.id)) : all; }
    return searching ? core.filteredRows(tree.roots, core.keepSet(tree.byId, hit), open) : core.visibleRows(tree.roots, open);
  }, [view, tree, searching, hit, open]);
  const toggle = id => setExpanded(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const name = c => (lang === 'ar' ? c.name_ar || c.name : c.name || c.name_ar);
  const stmtHref = c => `/cost-centers/statement?${new URLSearchParams({ code: c.code, from, to, ...(branch ? { branch } : {}) })}`;

  async function importHistoricalList() {
    setBusy('import');
    try { const r = await voucherRequest('/api/cost-centers', 'POST', { action: 'import' }); toast(L(`Imported: ${r.created} new, ${r.linked_existing} linked, ${r.parents_derived} parents derived.`, `تم الاستيراد: ${r.created} جديد، ${r.linked_existing} مربوط، ${r.parents_derived} رئيسي مشتق.`), 'success'); load(); }
    catch (e) { toast(errorText(e, lang), 'error'); } finally { setBusy(''); }
  }
  async function importCsv(file) {
    if (!file) return;
    setBusy('csv');
    try {
      const text = await file.text();
      const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      const head = lines.shift().split(',').map(h => h.trim().toLowerCase());
      const col = k => head.indexOf(k);
      if (col('code') < 0 || col('name') < 0) throw new Error(L('The file needs the columns code and name (optional name_ar, parent_code).', 'يحتاج الملف عمودي code و name (واختيارياً name_ar و parent_code).'));
      const known = new Map((data?.cost_centers || []).filter(c => c.id).map(c => [c.code, c.id]));
      let made = 0; const failed = [];
      for (const line of lines) {
        const cells = line.split(',').map(c => c.trim());
        const code = cells[col('code')]; const parentCode = col('parent_code') >= 0 ? cells[col('parent_code')] : '';
        if (known.has(code)) { failed.push(`${code}: ${L('exists', 'موجود')}`); continue; }
        try {
          const r = await voucherRequest('/api/cost-centers', 'POST', { code, name: cells[col('name')], name_ar: col('name_ar') >= 0 ? cells[col('name_ar')] : '', parent_id: parentCode ? known.get(parentCode) || null : null });
          known.set(code, r.cost_center.id); made++;
        } catch (e) { failed.push(`${code}: ${errorText(e, lang)}`); }
      }
      toast(L(`${made} created${failed.length ? `, ${failed.length} skipped (${failed.slice(0, 3).join('; ')})` : ''}.`, `أنشئ ${made}${failed.length ? `، وتخطي ${failed.length}` : ''}.`), failed.length ? 'warning' : 'success', 8000);
      load();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); if (fileRef.current) fileRef.current.value = ''; }
  }
  async function doExport(format) {
    setBusy(format);
    try {
      const cols = [{ key: 'code', en: 'Code', ar: 'الرمز' }, { key: 'name', en: 'Name', ar: 'الاسم' }, { key: 'name_ar', en: 'Arabic name', ar: 'الاسم العربي' },
        { key: 'parent', en: 'Parent', ar: 'الرئيسي' }, { key: 'expenses', en: 'Expenses', ar: 'المصروفات', money: true }, { key: 'income', en: 'Income', ar: 'الإيرادات', money: true },
        { key: 'result', en: 'Profit / loss', ar: 'الربح / الخسارة', money: true }, { key: 'status', en: 'Status', ar: 'الحالة' }];
      const all = [...tree.byId.values()].sort((a, b) => (a.code < b.code ? -1 : 1));
      await exportLedger({ format, lang, title: L('Cost centres', 'مراكز التكلفة'), fileName: 'cost-centres', columns: cols, period: `${from} to ${to}`,
        rows: all.map(n => ({ code: n.code, name: n.name || '', name_ar: n.name_ar || '', parent: n.parent_id ? tree.byId.get(n.parent_id)?.code || '' : '',
          expenses: core.fromUnits(n.total.expenses), income: core.fromUnits(n.total.income), result: core.fromUnits(n.total.income - n.total.expenses),
          status: !n.in_master ? L('Not in master', 'خارج القائمة') : n.archived ? L('Archived', 'مؤرشف') : L('Active', 'نشط') })),
        /* Every centre's figures already include its children, so only top-level centres are added: no double counting. */
        totalsRows: (() => {
          const top = all.filter(n => !n.parent_id || !tree.byId.has(n.parent_id));
          const exp = top.reduce((t, n) => t + n.total.expenses, 0), inc = top.reduce((t, n) => t + n.total.income, 0);
          return [{ label: L('Total (top-level centres; children are inside their parents)', 'الإجمالي (المراكز الرئيسية؛ الفرعية ضمن الرئيسي)'), values: { expenses: core.fromUnits(exp), income: core.fromUnits(inc), result: core.fromUnits(inc - exp) } }];
        })() });
    } catch (e) { toast(e.message || L('Could not export.', 'تعذر التصدير.'), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <PageHeader title={L('Cost centres', 'مراكز التكلفة')}
        description={L('Expenses and income by cost centre for the period; a parent shows its whole subtree. Profit or loss counts revenue and expense accounts only.', 'المصروفات والإيرادات لكل مركز في الفترة؛ ويُظهر المركز الرئيسي مجموع ما تحته. الربح أو الخسارة من حسابات الإيرادات والمصروفات فقط.')}
        badge={data && <GlassBadge tone="cyan">{data.cost_centers.filter(c => c.in_master).length} {L('in master', 'في القائمة')}</GlassBadge>}
        actions={<>
          {perm.add && <GlassButton onClick={() => setEditing({})}>{L('Add cost centre', 'إضافة مركز')}</GlassButton>}
          {isAdmin && <GlassButton variant="secondary" loading={busy === 'import'} onClick={importHistoricalList}>{L('Import historical list', 'استيراد القائمة التاريخية')}</GlassButton>}
          {perm.add && <GlassButton variant="secondary" loading={busy === 'csv'} onClick={() => fileRef.current && fileRef.current.click()}>{L('Import CSV', 'استيراد CSV')}</GlassButton>}
          <input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={e => importCsv(e.target.files[0])} aria-label={L('CSV file', 'ملف CSV')} />
          <GlassButton variant="secondary" loading={busy === 'excel'} disabled={!data} onClick={() => doExport('excel')}>Excel</GlassButton>
          <GlassButton variant="secondary" loading={busy === 'pdf'} disabled={!data} onClick={() => doExport('pdf')}>PDF</GlassButton>
          <GlassButton variant="secondary" loading={busy === 'print'} disabled={!data} onClick={() => doExport('print')}>{L('Print', 'طباعة')}</GlassButton>
        </>} />
      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
          <label className="block lg:col-span-2"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Search code or name', 'ابحث بالرمز أو الاسم')}</span><GlassInput type="search" value={search} onChange={e => setSearch(e.target.value)} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('From', 'من')}</span><GlassInput type="date" value={from} onChange={e => e.target.value && setFrom(e.target.value)} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('To', 'إلى')}</span><GlassInput type="date" value={to} onChange={e => e.target.value && setTo(e.target.value)} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Branch', 'الفرع')}</span>
            <GlassSelect value={branch} onChange={e => setBranch(e.target.value)}><option value="">{L('All branches', 'كل الفروع')}</option>{branches.map(b => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}</GlassSelect></label>
          <GlassTabs items={[{ value: 'tree', label: L('Tree', 'شجرة') }, { value: 'table', label: L('Table', 'جدول') }]} value={view} onChange={setView} />
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-sm">
          {view === 'tree' && <><GlassButton size="sm" variant="secondary" onClick={() => setExpanded(core.expandAll(tree.byId))}>{L('Expand all', 'توسيع الكل')}</GlassButton>
            <GlassButton size="sm" variant="secondary" onClick={() => setExpanded(new Set())}>{L('Collapse all', 'طي الكل')}</GlassButton></>}
          <label className="flex items-center gap-2 text-[color:var(--tx-2)]"><input type="checkbox" checked={showArchived} onChange={e => setShowArchived(e.target.checked)} /> {L('Show archived', 'إظهار المؤرشفة')}</label>
        </div>
      </GlassCard>
      <GlassCard>
        {error ? <div className="p-6 text-sm" role="alert"><p>{errorText(error, lang)}</p>{error.status !== 403 && <GlassButton size="sm" variant="secondary" className="mt-3" onClick={load}>{L('Try again', 'حاول مجدداً')}</GlassButton>}</div>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={6} /></div>
          : rows.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{searching ? L('No cost centre matches.', 'لا يوجد مركز مطابق.') : L('No cost centre yet. Add one or import a list.', 'لا توجد مراكز بعد. أضف مركزاً أو استورد قائمة.')}</p>
          : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <caption className="sr-only">{L('Cost centres', 'مراكز التكلفة')}</caption>
                <thead><tr><GlassTh>{L('Cost centre', 'المركز')}</GlassTh><GlassTh>{L('Type', 'النوع')}</GlassTh><GlassTh className="text-end">{L('Expenses', 'المصروفات')}</GlassTh>
                  <GlassTh className="text-end">{L('Income', 'الإيرادات')}</GlassTh><GlassTh className="text-end">{L('Profit / loss', 'الربح / الخسارة')}</GlassTh><GlassTh>{L('Status', 'الحالة')}</GlassTh><GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh></tr></thead>
                <tbody>
                  {rows.map(n => (
                    <tr key={n.id} className="hover:bg-[color:var(--pr-soft)]">
                      <GlassTd className="!whitespace-normal">
                        <div className="flex items-center gap-1.5" style={view === 'tree' ? { paddingInlineStart: `${n.depth * 18}px` } : undefined}>
                          {view === 'tree' && (n.children.length ? <button type="button" onClick={() => toggle(n.id)} aria-expanded={open.has(n.id)} aria-label={(open.has(n.id) ? L('Collapse ', 'طي ') : L('Expand ', 'توسيع ')) + n.code}
                            className="h-7 w-7 shrink-0 rounded-md border border-[color:var(--bd-2)] text-xs">{open.has(n.id) ? '−' : '+'}</button> : <span className="w-7 shrink-0" aria-hidden="true" />)}
                          <Link href={stmtHref(n)} dir="ltr" className="font-medium text-[color:var(--pr)] hover:underline">{n.code}</Link>
                          <span>{name(n)}</span>
                          {!n.in_master && <GlassBadge tone="amber">{L('Only on ledger lines', 'في القيود فقط')}</GlassBadge>}
                        </div>
                      </GlassTd>
                      <GlassTd>{n.cc_type ? L(n.cc_type, TYPE_AR[n.cc_type]) : '—'}</GlassTd>
                      <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{core.formatAmount(core.fromUnits(n.total.expenses))}</span></GlassTd>
                      <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{core.formatAmount(core.fromUnits(n.total.income))}</span></GlassTd>
                      <GlassTd className="text-end"><span dir="ltr" className="tabular-nums font-medium">{core.formatAmount(core.fromUnits(n.total.income - n.total.expenses))}</span></GlassTd>
                      <GlassTd>{n.archived ? <GlassBadge tone="slate">{L('Archived', 'مؤرشف')}</GlassBadge> : n.in_master ? <GlassBadge tone="emerald">{L('Active', 'نشط')}</GlassBadge> : '—'}</GlassTd>
                      <GlassTd><div className="flex gap-1 justify-end">
                        {n.in_master && perm.add && !n.archived && <GlassButton size="sm" variant="ghost" onClick={() => setEditing({ parent_id: n.id })} aria-label={L(`Add under ${n.code}`, `إضافة تحت ${n.code}`)}>+</GlassButton>}
                        {n.in_master && perm.edit && <GlassButton size="sm" variant="ghost" onClick={() => setEditing(n)}>{L('Edit', 'تعديل')}</GlassButton>}
                        {n.in_master && perm.edit && <GlassButton size="sm" variant="ghost" onClick={() => setArchiving(n)}>{n.archived ? L('Restore', 'استعادة') : L('Archive', 'أرشفة')}</GlassButton>}
                      </div></GlassTd>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        {data?.native_excluded_by_branch && <p className="px-4 pb-4 text-xs text-[color:var(--tx-3)]">{L('A branch filter counts the historical lines of that branch only.', 'تصفية الفرع تحتسب السطور التاريخية لهذا الفرع فقط.')}</p>}
      </GlassCard>
      {editing && <CostCenterForm center={editing} centers={data ? data.cost_centers.filter(c => c.in_master) : []} branches={branches} lang={lang} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {archiving && <ArchiveDialog center={archiving} lang={lang} onClose={() => setArchiving(null)} onDone={() => { setArchiving(null); load(); }} />}
    </div>
  );
}

function CostCenterForm({ center, centers, branches, lang, onClose, onSaved }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const editing = !!center.id && center.in_master;
  const [form, setForm] = useState({ code: center.code || '', name: center.name || '', name_ar: center.name_ar || '', parent_id: center.parent_id || '',
    branch_id: center.branch_id || '', cc_type: center.cc_type || 'other', description: center.description || '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [mapHistory, setMapHistory] = useState(false);   // the code already carries imported history (administrator mapping)
  const [reason, setReason] = useState('');
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  async function submit(e) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      await voucherRequest('/api/cost-centers', 'POST', { ...form, parent_id: form.parent_id || null, branch_id: form.branch_id || null, ...(editing ? { id: center.id, expected_updated_at: center.updated_at } : {}),
        ...(mapHistory ? { map_history: true, reason } : {}) });
      toast(L('Cost centre saved.', 'تم حفظ المركز.'), 'success'); onSaved();
    } catch (err) { if (err.code === 'COST_CENTER_CODE_HAS_HISTORY') setMapHistory(true); setError(err); } finally { setBusy(false); }
  }
  return (
    <GlassModal title={editing ? L('Edit cost centre', 'تعديل المركز') : L('Add cost centre', 'إضافة مركز')} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <GlassField label={L('Code', 'الرمز')} required><GlassInput dir="ltr" value={form.code} onChange={e => set('code', e.target.value)} required maxLength={40} disabled={editing && center.source_system} /></GlassField>
          <GlassField label={L('Parent', 'المركز الرئيسي')}><GlassSelect value={form.parent_id} onChange={e => set('parent_id', e.target.value)}><option value="">{L('None (top level)', 'لا يوجد')}</option>{centers.filter(c => c.id !== center.id && !c.archived).map(c => <option key={c.id} value={c.id}>{c.code} — {(lang === 'ar' && c.name_ar) || c.name}</option>)}</GlassSelect></GlassField>
          <GlassField label={L('Name (Arabic)', 'الاسم (عربي)')}><GlassInput dir="rtl" value={form.name_ar} onChange={e => set('name_ar', e.target.value)} maxLength={200} /></GlassField>
          <GlassField label={L('Name (English)', 'الاسم (إنجليزي)')} required><GlassInput value={form.name} onChange={e => set('name', e.target.value)} required maxLength={200} /></GlassField>
          <GlassField label={L('Type', 'النوع')}><GlassSelect value={form.cc_type} onChange={e => set('cc_type', e.target.value)}>{core.COST_CENTER_TYPES.map(t => <option key={t} value={t}>{L(t, TYPE_AR[t])}</option>)}</GlassSelect></GlassField>
          <GlassField label={L('Branch', 'الفرع')}><GlassSelect value={form.branch_id} onChange={e => set('branch_id', e.target.value)}><option value="">{L('All branches', 'كل الفروع')}</option>{branches.map(b => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}</GlassSelect></GlassField>
        </div>
        <GlassField label={L('Description', 'الوصف')}><GlassTextarea rows={2} value={form.description} onChange={e => set('description', e.target.value)} maxLength={1000} /></GlassField>
        {mapHistory && <GlassField label={L('Reason for giving this code\'s history to the centre (administrators)', 'سبب ربط حركات هذا الرمز بالمركز (للمسؤولين)')} required><GlassTextarea rows={2} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} /></GlassField>}
        {error && <p role="alert" className="text-sm text-[#c2362f]">{errorText(error, lang)}</p>}
        <div className="flex justify-end gap-2"><GlassButton variant="secondary" onClick={onClose} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton><GlassButton type="submit" loading={busy}>{L('Save', 'حفظ')}</GlassButton></div>
      </form>
    </GlassModal>
  );
}

function ArchiveDialog({ center, lang, onClose, onDone }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const archive = !center.archived;
  async function go() {
    setBusy(true); setError(null);
    try { await voucherRequest('/api/cost-centers', 'POST', { action: archive ? 'archive' : 'restore', id: center.id, reason }); toast(L('Done.', 'تم.'), 'success'); onDone(); }
    catch (e) { setError(e); } finally { setBusy(false); }
  }
  return (
    <GlassModal title={archive ? L('Archive cost centre', 'أرشفة المركز') : L('Restore cost centre', 'استعادة المركز')} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm"><span dir="ltr">{center.code}</span> — {(lang === 'ar' && center.name_ar) || center.name}</p>
        <GlassField label={L('Reason (required)', 'السبب (مطلوب)')}><GlassTextarea rows={2} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} /></GlassField>
        {error && <p role="alert" className="text-sm text-[#c2362f]">{errorText(error, lang)}</p>}
        <div className="flex justify-end gap-2"><GlassButton variant="secondary" onClick={onClose} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton><GlassButton loading={busy} disabled={reason.trim().length < 5} onClick={go}>{archive ? L('Archive', 'أرشفة') : L('Restore', 'استعادة')}</GlassButton></div>
      </div>
    </GlassModal>
  );
}
