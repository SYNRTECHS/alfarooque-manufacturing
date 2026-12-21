'use client';

/* Reports -> Budgets. A budget is one plan for one fiscal year: an amount per account per month, entered in the
   account's natural direction (revenue as credit, expense as debit). A draft can be edited; an administrator approves,
   closes or reopens it. "Budget against actual" reads the ledger month by month and states its own limits: accounts
   without a type set get no verdict, and nothing is estimated. */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassSkeletonRows, GlassBadge, GlassTabs, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { exportLedger } from '@/lib/ledgerExport';
import { budgetTable } from '@/lib/budgetTables';

const API = '/api/reports/budgets';
const money = v => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const TONE = { draft: 'neutral', approved: 'success', closed: 'neutral' };

async function call(url, options) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options });
  const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}
const send = (method, body) => call(API, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export default function BudgetsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState('');
  const [form, setForm] = useState({ name: '', fiscal_year: String(new Date().getFullYear()) });
  const [busy, setBusy] = useState('');

  const load = useCallback(() => { setError(''); call(API).then(setList).catch(e => setError(e.message)); }, []);
  useEffect(load, [load]);

  async function create(e) {
    e.preventDefault(); setBusy('create');
    try { const { budget } = await send('POST', { name: form.name, fiscal_year: Number(form.fiscal_year) }); setForm(f => ({ ...f, name: '' })); load(); setOpenId(budget.id); }
    catch (err) { toast(err.message, 'error'); } finally { setBusy(''); }
  }

  if (openId) return <Editor id={openId} L={L} lang={lang} onBack={() => { setOpenId(''); load(); }} />;
  return (
    <div className="space-y-4">
      <PageHeader title={L('Budgets', 'الموازنات')}
        description={L('Plan revenue and expenses by account and month, then compare the plan with the ledger.', 'خطط الإيرادات والمصروفات حسب الحساب والشهر، ثم قارن الخطة بالدفتر.')} />
      <GlassCard pad>
        <form onSubmit={create} className="grid grid-cols-1 sm:grid-cols-[1fr_9rem_auto] gap-3 items-end">
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('New budget name', 'اسم الموازنة الجديدة')}</span>
            <GlassInput value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} required maxLength={120} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Fiscal year', 'السنة المالية')}</span>
            <GlassInput type="number" min="2000" max="2100" value={form.fiscal_year} onChange={e => setForm({ ...form, fiscal_year: e.target.value })} required /></label>
          <GlassButton type="submit" loading={busy === 'create'}>{L('Create draft', 'إنشاء مسودة')}</GlassButton>
        </form>
      </GlassCard>
      <GlassCard>
        {error ? <p role="alert" className="p-6 text-sm">{error}</p>
          : !list ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={4} cols={5} /></div>
          : list.budgets.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No budgets yet. Create the first one above.', 'لا توجد موازنات بعد. أنشئ الأولى أعلاه.')}</p>
          : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr>{[L('Name', 'الاسم'), L('Fiscal year', 'السنة المالية'), L('Status', 'الحالة'), L('Lines', 'البنود'), ''].map((h, i) => <th key={i} className="px-3 py-2 text-start font-semibold">{h}</th>)}</tr></thead>
                <tbody>{list.budgets.map(x => (
                  <tr key={x.id} className="border-t border-[color:var(--bd)]">
                    <td className="px-3 py-2">{x.name}</td><td className="px-3 py-2 tabular-nums">{x.fiscal_year}</td>
                    <td className="px-3 py-2"><GlassBadge tone={TONE[x.status]}>{{ draft: L('Draft', 'مسودة'), approved: L('Approved', 'معتمدة'), closed: L('Closed', 'مغلقة') }[x.status]}</GlassBadge></td>
                    <td className="px-3 py-2 tabular-nums">{x.line_count}</td>
                    <td className="px-3 py-2 text-end"><GlassButton size="sm" variant="secondary" onClick={() => setOpenId(x.id)}>{L('Open', 'فتح')}</GlassButton></td>
                  </tr>))}</tbody>
              </table>
            </div>
          )}
      </GlassCard>
    </div>
  );
}

function Editor({ id, L, lang, onBack }) {
  const [tab, setTab] = useState('plan');
  const [budget, setBudget] = useState(null);
  const [rows, setRows] = useState([]);                 // [{ code, cells: [12 strings] }]
  const [chart, setChart] = useState([]);
  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState('');
  const [pick, setPick] = useState('');
  const [pickText, setPickText] = useState('');
  const [basis, setBasis] = useState('combined');
  const [actual, setActual] = useState(null);

  const months = lang === 'ar' ? MONTHS_AR : MONTHS;
  const names = useMemo(() => new Map(chart.map(a => [String(a.account_code), a])), [chart]);
  const nameOf = code => { const a = names.get(code); return a ? ((lang === 'ar' && a.name_ar) || a.name) : L('Not in the chart of accounts', 'غير موجود في دليل الحسابات'); };

  const load = useCallback(async () => {
    setError('');
    try {
      const [b, c] = await Promise.all([call(`${API}?id=${id}`), call('/api/reports/books?report=accounts')]);
      setBudget(b.budget); setChart(c.accounts || []);
      const map = new Map();
      for (const l of b.lines) { if (!map.has(l.account_code)) map.set(l.account_code, Array(12).fill('')); map.get(l.account_code)[l.period - 1] = String(l.amount); }
      setRows([...map].map(([code, cells]) => ({ code, cells }))); setDirty(false);
    } catch (e) { setError(e.message); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const loadActual = useCallback(async () => {
    setActual(null); setError('');
    try { setActual(await call(`${API}?id=${id}&view=actual&basis=${basis}`)); } catch (e) { setError(e.message); }
  }, [id, basis]);
  useEffect(() => { if (tab === 'actual') loadActual(); }, [tab, loadActual]);

  const editable = budget && budget.status === 'draft';
  const setCell = (ri, mi, v) => { setRows(rs => rs.map((r, i) => (i === ri ? { ...r, cells: r.cells.map((c, j) => (j === mi ? v : c)) } : r))); setDirty(true); };
  const addAccount = () => {
    const code = pick.trim();
    if (!code) return;
    if (rows.some(r => r.code === code)) { toast(L('That account is already in the budget.', 'هذا الحساب موجود في الموازنة بالفعل.'), 'error'); return; }
    setRows(rs => [...rs, { code, cells: Array(12).fill('') }]); setPick(''); setPickText(''); setDirty(true);
  };
  const fill = (ri, mi) => { const v = rows[ri].cells[mi]; setRows(rs => rs.map((r, i) => (i === ri ? { ...r, cells: r.cells.map(() => v) } : r))); setDirty(true); };

  async function save() {
    setBusy('save');
    try { await send('PUT', { id, lines: rows.map(r => ({ account_code: r.code, amounts: r.cells })) }); toast(L('Budget saved.', 'تم حفظ الموازنة.'), 'success'); await load(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  async function move(status) {
    let reason;
    if (status === 'draft') { reason = window.prompt(L('Reason for reopening this approved budget:', 'سبب إعادة فتح هذه الموازنة المعتمدة:')); if (!reason) return; }
    if (status === 'approved' && dirty && !window.confirm(L('There are unsaved changes. Approve the saved version?', 'توجد تغييرات غير محفوظة. هل تعتمد النسخة المحفوظة؟'))) return;
    setBusy(status);
    try { await send('PATCH', { id, status, reason }); await load(); } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  async function del() {
    if (!window.confirm(L('Delete this draft budget and all its lines? This cannot be undone.', 'حذف مسودة الموازنة وكل بنودها؟ لا يمكن التراجع.'))) return;
    setBusy('delete');
    try { await call(`${API}?id=${id}`, { method: 'DELETE' }); onBack(); } catch (e) { toast(e.message, 'error'); setBusy(''); }
  }

  const table = actual ? budgetTable(actual, lang) : null;
  async function doExport(format) {
    if (!table) return;
    if (format === 'excel') { window.location.href = `${API}?id=${id}&view=actual&basis=${basis}&format=xlsx&lang=${lang}`; return; }
    setBusy(format);
    try {
      await exportLedger({ format, lang, title: table.title, fileName: `budget-${budget.fiscal_year}`, orientation: 'landscape', period: table.period,
        columns: table.columns.map(c => ({ key: c.key, en: c.label, ar: c.label, money: !!c.money })),
        rows: table.rows.map(r => Object.fromEntries(table.columns.map(c => [c.key, r[c.key] == null ? '' : r[c.key]]))) });
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }

  if (error && !budget) return <div className="space-y-4"><GlassButton variant="secondary" onClick={onBack}>{L('Back', 'رجوع')}</GlassButton><p role="alert" className="text-sm">{error}</p></div>;
  if (!budget) return <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={6} /></div>;

  const candidates = chart.filter(a => a.is_postable && !rows.some(r => r.code === String(a.account_code))
    && (!pickText || `${a.account_code} ${a.name} ${a.name_ar || ''}`.toLowerCase().includes(pickText.toLowerCase()))).slice(0, 60);
  const statusLabel = { draft: L('Draft', 'مسودة'), approved: L('Approved', 'معتمدة'), closed: L('Closed', 'مغلقة') }[budget.status];

  return (
    <div className="space-y-4">
      <PageHeader title={`${budget.name} — ${budget.fiscal_year}`}
        description={L('Amounts are positive, in the natural direction of the account: revenue as credit, expense as debit.', 'المبالغ موجبة وباتجاه الحساب الطبيعي: الإيراد دائن والمصروف مدين.')}
        actions={<>
          <GlassBadge tone={TONE[budget.status]}>{statusLabel}</GlassBadge>
          <GlassButton variant="secondary" onClick={onBack}>{L('All budgets', 'كل الموازنات')}</GlassButton>
          {budget.status === 'draft' && <GlassButton variant="secondary" loading={busy === 'approved'} disabled={dirty} onClick={() => move('approved')}>{L('Approve', 'اعتماد')}</GlassButton>}
          {budget.status === 'approved' && <GlassButton variant="secondary" loading={busy === 'closed'} onClick={() => move('closed')}>{L('Close', 'إغلاق')}</GlassButton>}
          {budget.status === 'approved' && <GlassButton variant="secondary" loading={busy === 'draft'} onClick={() => move('draft')}>{L('Reopen', 'إعادة فتح')}</GlassButton>}
          {editable && <GlassButton variant="secondary" loading={busy === 'delete'} onClick={del}>{L('Delete', 'حذف')}</GlassButton>}
        </>} />
      <GlassTabs value={tab} onChange={setTab} items={[{ value: 'plan', label: L('Plan', 'الخطة') }, { value: 'actual', label: L('Budget against actual', 'الموازنة مقابل الفعلي') }]} />
      {error && <p role="alert" className="text-sm">{error}</p>}

      {tab === 'plan' && (
        <GlassCard>
          {editable && (
            <div className="p-3 grid grid-cols-1 sm:grid-cols-[1fr_1fr_auto] gap-3 items-end border-b border-[color:var(--bd)]">
              <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Find an account', 'ابحث عن حساب')}</span>
                <GlassInput value={pickText} onChange={e => setPickText(e.target.value)} placeholder={L('Number or name', 'الرقم أو الاسم')} /></label>
              <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Account', 'الحساب')}</span>
                <GlassSelect value={pick} onChange={e => setPick(e.target.value)}>
                  <option value="">{L('Choose…', 'اختر…')}</option>
                  {candidates.map(a => <option key={a.account_code} value={a.account_code}>{a.account_code} — {(lang === 'ar' && a.name_ar) || a.name}</option>)}
                </GlassSelect></label>
              <GlassButton onClick={addAccount} disabled={!pick}>{L('Add account', 'إضافة حساب')}</GlassButton>
            </div>)}
          {rows.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No accounts in this budget yet.', 'لا توجد حسابات في هذه الموازنة بعد.')}</p> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr><th className="px-3 py-2 text-start font-semibold sticky start-0 bg-[color:var(--bg-1,#fff)]">{L('Account', 'الحساب')}</th>
                  {months.map(m => <th key={m} className="px-1 py-2 text-center font-semibold whitespace-nowrap">{m}</th>)}
                  <th className="px-3 py-2 text-end font-semibold">{L('Total', 'الإجمالي')}</th><th /></tr></thead>
                <tbody>{rows.map((r, ri) => (
                  <tr key={r.code} className="border-t border-[color:var(--bd)]">
                    <td className="px-3 py-1.5 sticky start-0 bg-[color:var(--bg-1,#fff)] min-w-[14rem]"><span dir="ltr" className="tabular-nums">{r.code}</span> <span className="text-[color:var(--tx-3)]">{nameOf(r.code)}</span></td>
                    {r.cells.map((c, mi) => (
                      <td key={mi} className="px-0.5 py-1">
                        <input aria-label={`${r.code} ${months[mi]}`} inputMode="decimal" disabled={!editable} value={c} dir="ltr"
                          onChange={e => setCell(ri, mi, e.target.value)} onDoubleClick={() => editable && fill(ri, mi)}
                          title={editable ? L('Double-click to copy this amount to all months', 'انقر مرتين لنسخ المبلغ إلى كل الأشهر') : undefined}
                          className="w-[5.5rem] rounded border border-[color:var(--bd)] bg-transparent px-1.5 py-1 text-end tabular-nums disabled:opacity-70" />
                      </td>))}
                    <td className="px-3 py-1.5 text-end tabular-nums" dir="ltr">{money(r.cells.reduce((s, v) => s + (Number(v) || 0), 0))}</td>
                    <td className="px-2">{editable && <GlassButton size="sm" variant="secondary" onClick={() => { setRows(rs => rs.filter((_, i) => i !== ri)); setDirty(true); }} aria-label={L('Remove account', 'إزالة الحساب')}>×</GlassButton>}</td>
                  </tr>))}</tbody>
              </table>
            </div>)}
          {editable && <div className="p-3 flex items-center gap-3 border-t border-[color:var(--bd)]">
            <GlassButton onClick={save} loading={busy === 'save'} disabled={!dirty}>{L('Save budget', 'حفظ الموازنة')}</GlassButton>
            {dirty && <span className="text-xs text-[color:var(--tx-3)]">{L('Unsaved changes', 'تغييرات غير محفوظة')}</span>}
          </div>}
        </GlassCard>)}

      {tab === 'actual' && (
        <GlassCard>
          <div className="p-3 flex flex-wrap items-end gap-3 border-b border-[color:var(--bd)]">
            <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Basis', 'الأساس')}</span>
              <GlassSelect value={basis} onChange={e => setBasis(e.target.value)}>
                <option value="combined">{L('Imported history and native ledger', 'السجل المستورد والدفتر الأصلي')}</option>
                <option value="native">{L('Native ledger only', 'الدفتر الأصلي فقط')}</option>
              </GlassSelect></label>
            <GlassButton variant="secondary" disabled={!table} onClick={() => doExport('excel')}>Excel</GlassButton>
            <GlassButton variant="secondary" disabled={!table} loading={busy === 'pdf'} onClick={() => doExport('pdf')}>PDF</GlassButton>
            <GlassButton variant="secondary" disabled={!table} loading={busy === 'print'} onClick={() => doExport('print')}>{L('Print', 'طباعة')}</GlassButton>
          </div>
          {!table ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={7} /></div> : (
            <div className="overflow-x-auto">
              {table.warnings.map((w, i) => <p key={i} className="px-4 pt-3 text-xs text-[color:var(--tx-3)]">{w}</p>)}
              <table className="w-full text-sm">
                <thead><tr>{table.columns.map(c => <th key={c.key} className={`px-3 py-2 font-semibold ${c.money ? 'text-end' : 'text-start'}`}>{c.label}</th>)}</tr></thead>
                <tbody>{table.rows.map((r, i) => (
                  <tr key={i} className={`border-t border-[color:var(--bd)] ${r._kind === 'total' ? 'font-semibold' : ''}`}>
                    {table.columns.map(c => <td key={c.key} className={`px-3 py-1.5 ${c.money ? 'text-end tabular-nums' : ''}`} dir={c.money || c.key === 'code' ? 'ltr' : undefined}>
                      {c.key === 'pct' ? (r.pct == null ? '' : `${money(r.pct)}%`) : c.money ? money(r[c.key]) : r[c.key] ?? ''}</td>)}
                  </tr>))}</tbody>
              </table>
              <p className="px-4 py-3 text-xs text-[color:var(--tx-3)]">{table.notes[0]}</p>
            </div>)}
        </GlassCard>)}
    </div>
  );
}
