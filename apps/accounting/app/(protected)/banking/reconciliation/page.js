'use client';

/* Banking -> Reconciliation. Match the books to a bank or cash statement: tick the ledger lines the statement shows,
   enter the statement's ending balance, and complete when the cleared balance equals it. The ledger is never changed;
   a tick is a note kept here, and a completed reconciliation is locked (an administrator can reopen the latest one). */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassSkeletonRows, GlassBadge, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';
import { summarize, lineId } from '@/lib/bankRecon';

const API = '/api/banking/reconciliations';
const money = v => (v === null || v === undefined || v === '' ? '' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

async function call(url, options) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options });
  const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}
const send = (method, body) => call(API, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export default function ReconciliationPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [openId, setOpenId] = useState('');
  const [list, setList] = useState(null);
  const [chart, setChart] = useState([]);
  const [error, setError] = useState('');
  const [account, setAccount] = useState('');
  const [form, setForm] = useState({ account_code: '', statement_date: '', statement_balance: '', opening_balance: '' });
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setError('');
    call(`${API}${account ? `?account=${encodeURIComponent(account)}` : ''}`).then(setList).catch(e => setError(e.message));
  }, [account]);
  useEffect(load, [load]);
  useEffect(() => { call('/api/reports/books?report=accounts').then(b => setChart((b.accounts || []).filter(a => a.is_postable && String(a.account_code).startsWith('103')))).catch(() => {}); }, []);
  const nameOf = a => `${a.account_code} — ${(lang === 'ar' && a.name_ar) || a.name}`;
  const hasCompleted = form.account_code && list && list.reconciliations.some(x => x.account_code === form.account_code && x.status === 'completed');

  async function create(e) {
    e.preventDefault(); setBusy(true);
    try {
      const { reconciliation } = await send('POST', { ...form, opening_balance: hasCompleted ? undefined : form.opening_balance });
      setForm(f => ({ ...f, statement_date: '', statement_balance: '', opening_balance: '' })); setOpenId(reconciliation.id);
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  }

  if (openId) return <Workspace id={openId} L={L} lang={lang} onBack={() => { setOpenId(''); load(); }} />;
  return (
    <div className="space-y-4">
      <PageHeader title={L('Bank reconciliation', 'تسوية البنك')}
        description={L('Match a bank or cash account in the books to its statement. The ledger is not changed; ticks are notes kept here.', 'طابق حساب البنك أو الصندوق في الدفاتر مع كشف الحساب. لا يتغير الدفتر؛ العلامات ملاحظات محفوظة هنا.')} />
      <GlassCard pad>
        <form onSubmit={create} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 items-end">
          <label className="block lg:col-span-2"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Bank or cash account', 'حساب البنك أو الصندوق')}</span>
            <GlassSelect value={form.account_code} onChange={e => setForm({ ...form, account_code: e.target.value })} required>
              <option value="">{L('Choose…', 'اختر…')}</option>{chart.map(a => <option key={a.account_code} value={a.account_code}>{nameOf(a)}</option>)}
            </GlassSelect></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Statement date', 'تاريخ الكشف')}</span>
            <GlassInput type="date" value={form.statement_date} onChange={e => setForm({ ...form, statement_date: e.target.value })} required /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Statement ending balance', 'الرصيد الختامي للكشف')}</span>
            <GlassInput inputMode="decimal" dir="ltr" value={form.statement_balance} onChange={e => setForm({ ...form, statement_balance: e.target.value })} required /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Opening balance (first time only)', 'الرصيد الافتتاحي (للمرة الأولى فقط)')}</span>
            <GlassInput inputMode="decimal" dir="ltr" value={hasCompleted ? '' : form.opening_balance} disabled={!!hasCompleted} placeholder={hasCompleted ? L('From the previous one', 'من السابقة') : '0.00'} onChange={e => setForm({ ...form, opening_balance: e.target.value })} /></label>
          <GlassButton type="submit" loading={busy}>{L('Start reconciliation', 'بدء التسوية')}</GlassButton>
        </form>
      </GlassCard>
      <GlassCard>
        <div className="p-3 border-b border-[color:var(--bd)] max-w-sm">
          <GlassSelect value={account} onChange={e => setAccount(e.target.value)} aria-label={L('Filter by account', 'تصفية حسب الحساب')}>
            <option value="">{L('All accounts', 'كل الحسابات')}</option>{chart.map(a => <option key={a.account_code} value={a.account_code}>{nameOf(a)}</option>)}
          </GlassSelect>
        </div>
        {error ? <p role="alert" className="p-6 text-sm">{error}</p>
          : !list ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={4} cols={6} /></div>
          : list.reconciliations.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No reconciliations yet.', 'لا توجد تسويات بعد.')}</p>
          : (
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead><tr>{[L('Account', 'الحساب'), L('Statement date', 'تاريخ الكشف'), L('Statement balance', 'رصيد الكشف'), L('Lines', 'البنود'), L('Status', 'الحالة'), ''].map((h, i) => <th key={i} className="px-3 py-2 text-start font-semibold">{h}</th>)}</tr></thead>
              <tbody>{list.reconciliations.map(x => (
                <tr key={x.id} className="border-t border-[color:var(--bd)]">
                  <td className="px-3 py-2" dir="ltr">{x.account_code}</td><td className="px-3 py-2 tabular-nums" dir="ltr">{x.statement_date}</td>
                  <td className="px-3 py-2 tabular-nums" dir="ltr">{money(x.statement_balance)}</td><td className="px-3 py-2 tabular-nums">{x.tick_count}</td>
                  <td className="px-3 py-2"><GlassBadge tone={x.status === 'completed' ? 'success' : 'neutral'}>{x.status === 'completed' ? L('Completed', 'مكتملة') : L('Open', 'مفتوحة')}</GlassBadge></td>
                  <td className="px-3 py-2 text-end"><GlassButton size="sm" variant="secondary" onClick={() => setOpenId(x.id)}>{L('Open', 'فتح')}</GlassButton></td>
                </tr>))}</tbody>
            </table></div>)}
      </GlassCard>
    </div>
  );
}

function Workspace({ id, L, lang, onBack }) {
  const [data, setData] = useState(null);
  const [ticked, setTicked] = useState(new Set());
  const [saved, setSaved] = useState(new Set());
  const [meta, setMeta] = useState({ statement_date: '', statement_balance: '', opening_balance: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [search, setSearch] = useState('');
  const [show, setShow] = useState('all');

  const load = useCallback(async () => {
    setError('');
    try {
      const d = await call(`${API}?id=${id}`);
      setData(d);
      const t = new Set(d.lines.filter(l => l.ticked).map(lineId));
      setTicked(t); setSaved(new Set(t));
      setMeta({ statement_date: d.reconciliation.statement_date, statement_balance: String(Number(d.reconciliation.statement_balance)), opening_balance: String(Number(d.reconciliation.opening_balance)) });
    } catch (e) { setError(e.message); }
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const rec = data && data.reconciliation;
  const open = rec && rec.status === 'open';
  const metaDirty = rec && (meta.statement_date !== rec.statement_date || Number(meta.statement_balance) !== Number(rec.statement_balance) || Number(meta.opening_balance) !== Number(rec.opening_balance));
  const pending = useMemo(() => {
    const add = [], remove = [];
    for (const k of ticked) if (!saved.has(k)) add.push(k);
    for (const k of saved) if (!ticked.has(k)) remove.push(k);
    return { add, remove };
  }, [ticked, saved]);
  const dirty = pending.add.length + pending.remove.length > 0;
  const summary = useMemo(() => (data ? summarize({ opening_balance: Number(meta.opening_balance) || 0, statement_balance: Number(meta.statement_balance) || 0, lines: data.lines, ticked }) : null), [data, ticked, meta]);

  const lines = useMemo(() => {
    if (!data) return [];
    const q = search.trim().toLowerCase();
    return data.lines.filter(l => (show === 'all' || (show === 'ticked') === ticked.has(lineId(l)))
      && (!q || `${l.entry_no || ''} ${l.reference || ''} ${l.description || ''} ${l.entry_date} ${l.debit} ${l.credit}`.toLowerCase().includes(q)));
  }, [data, search, show, ticked]);

  const toggle = l => setTicked(t => { const n = new Set(t); const k = lineId(l); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const setMany = (on) => setTicked(t => { const n = new Set(t); for (const l of lines) { if (on) n.add(lineId(l)); else n.delete(lineId(l)); } return n; });
  const parse = k => { const [src, entry_key, ...rest] = k.split('|'); return { src, entry_key, line_key: rest.join('|') }; };

  async function saveAll() {
    setBusy('save');
    try {
      await send('PUT', { id, ...(metaDirty ? { statement_date: meta.statement_date, statement_balance: meta.statement_balance, opening_balance: meta.opening_balance } : {}),
        add: pending.add.map(parse), remove: pending.remove.map(parse) });
      toast(L('Saved.', 'تم الحفظ.'), 'success'); await load();
    } catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  async function act(action) {
    let reason;
    if (action === 'reopen') { reason = window.prompt(L('Reason for reopening:', 'سبب إعادة الفتح:')); if (!reason) return; }
    setBusy(action);
    try { await send('PATCH', { id, action, reason }); toast(action === 'complete' ? L('Reconciliation completed.', 'تمت التسوية.') : L('Reopened.', 'أُعيد فتحها.'), 'success'); await load(); }
    catch (e) { toast(e.message, 'error'); } finally { setBusy(''); }
  }
  async function del() {
    if (!window.confirm(L('Delete this open reconciliation and its ticks? The ledger is not affected.', 'حذف هذه التسوية المفتوحة وعلاماتها؟ لا يتأثر الدفتر.'))) return;
    setBusy('delete');
    try { await call(`${API}?id=${id}`, { method: 'DELETE' }); onBack(); } catch (e) { toast(e.message, 'error'); setBusy(''); }
  }

  if (error && !data) return <div className="space-y-4"><GlassButton variant="secondary" onClick={onBack}>{L('Back', 'رجوع')}</GlassButton><p role="alert" className="text-sm">{error}</p></div>;
  if (!data) return <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={6} /></div>;

  const Stat = ({ label, value, tone }) => (
    <div className="rounded-lg border border-[color:var(--bd)] p-3"><div className="text-[11px] text-[color:var(--tx-3)]">{label}</div>
      <div className={`text-base font-semibold tabular-nums ${tone || ''}`} dir="ltr">{money(value)}</div></div>);

  return (
    <div className="space-y-4">
      <PageHeader title={`${L('Reconciliation', 'تسوية')} ${rec.account_code} — ${rec.statement_date}`}
        description={L('Tick the lines the statement shows. Complete when the difference is zero.', 'علّم البنود التي يظهرها الكشف. أكمل عندما يصبح الفرق صفراً.')}
        actions={<>
          <GlassBadge tone={open ? 'neutral' : 'success'}>{open ? L('Open', 'مفتوحة') : L('Completed', 'مكتملة')}</GlassBadge>
          <GlassButton variant="secondary" onClick={onBack}>{L('All reconciliations', 'كل التسويات')}</GlassButton>
          {open && <GlassButton variant="secondary" loading={busy === 'delete'} onClick={del}>{L('Delete', 'حذف')}</GlassButton>}
          {!open && <GlassButton variant="secondary" loading={busy === 'reopen'} onClick={() => act('reopen')}>{L('Reopen', 'إعادة فتح')}</GlassButton>}
        </>} />
      {error && <p role="alert" className="text-sm">{error}</p>}
      {data.stale_ticks > 0 && <p role="alert" className="text-sm">{L(`${data.stale_ticks} ticked line(s) no longer match the ledger up to the statement date. Untick them and tick again.`, `${data.stale_ticks} بند معلَّم لم يعد يطابق الدفتر حتى تاريخ الكشف. أزل العلامة وأعد التعليم.`)}</p>}
      {data.truncated && <p role="alert" className="text-sm">{L('This account has more than 5,000 lines up to the date; only the first 5,000 are shown.', 'لهذا الحساب أكثر من 5,000 بند حتى التاريخ؛ تُعرض أول 5,000 فقط.')}</p>}

      <GlassCard pad>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-3">
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Statement date', 'تاريخ الكشف')}</span>
            <GlassInput type="date" disabled={!open} value={meta.statement_date} onChange={e => setMeta({ ...meta, statement_date: e.target.value })} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Statement ending balance', 'الرصيد الختامي للكشف')}</span>
            <GlassInput inputMode="decimal" dir="ltr" disabled={!open} value={meta.statement_balance} onChange={e => setMeta({ ...meta, statement_balance: e.target.value })} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Opening balance', 'الرصيد الافتتاحي')}</span>
            <GlassInput inputMode="decimal" dir="ltr" disabled={!open} value={meta.opening_balance} onChange={e => setMeta({ ...meta, opening_balance: e.target.value })} /></label>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <Stat label={L('Opening balance', 'الرصيد الافتتاحي')} value={summary.opening_balance} />
          <Stat label={`${L('Ticked', 'المعلَّم')} (${summary.ticked_count})`} value={summary.ticked_net} />
          <Stat label={L('Cleared balance', 'الرصيد المطابَق')} value={summary.cleared_balance} />
          <Stat label={L('Statement balance', 'رصيد الكشف')} value={summary.statement_balance} />
          <Stat label={L('Difference', 'الفرق')} value={summary.difference} tone={summary.balanced ? 'text-[color:var(--ok,#0a7d4b)]' : 'text-[color:var(--err,#b42318)]'} />
        </div>
        <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L(`Book balance at the statement date: ${money(data.book_balance)}. Uncleared lines: ${summary.uncleared_count} (net ${money(summary.uncleared_net)}).`, `رصيد الدفاتر في تاريخ الكشف: ${money(data.book_balance)}. بنود غير مطابقة: ${summary.uncleared_count} (الصافي ${money(summary.uncleared_net)}).`)}</p>
        {open && <div className="mt-3 flex flex-wrap items-center gap-3">
          <GlassButton onClick={saveAll} loading={busy === 'save'} disabled={!dirty && !metaDirty}>{L('Save', 'حفظ')}</GlassButton>
          <GlassButton onClick={() => act('complete')} loading={busy === 'complete'} disabled={dirty || metaDirty || !summary.balanced || summary.ticked_count === 0}>{L('Complete reconciliation', 'إكمال التسوية')}</GlassButton>
          {(dirty || metaDirty) && <span className="text-xs text-[color:var(--tx-3)]">{L('Save your changes before completing.', 'احفظ تغييراتك قبل الإكمال.')}</span>}
        </div>}
      </GlassCard>

      <GlassCard>
        <div className="p-3 flex flex-wrap items-end gap-3 border-b border-[color:var(--bd)]">
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Search', 'بحث')}</span>
            <GlassInput value={search} onChange={e => setSearch(e.target.value)} placeholder={L('Number, reference, description, amount', 'الرقم أو المرجع أو الوصف أو المبلغ')} /></label>
          <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Show', 'عرض')}</span>
            <GlassSelect value={show} onChange={e => setShow(e.target.value)}>
              <option value="all">{L('All lines', 'كل البنود')}</option><option value="ticked">{L('Ticked', 'المعلَّم')}</option><option value="unticked">{L('Not ticked', 'غير المعلَّم')}</option>
            </GlassSelect></label>
          {open && <><GlassButton size="sm" variant="secondary" onClick={() => setMany(true)}>{L('Tick shown', 'تعليم المعروض')}</GlassButton>
            <GlassButton size="sm" variant="secondary" onClick={() => setMany(false)}>{L('Untick shown', 'إزالة تعليم المعروض')}</GlassButton></>}
        </div>
        {lines.length === 0 ? <p className="p-8 text-center text-sm text-[color:var(--tx-3)]">{L('No lines match.', 'لا توجد بنود مطابقة.')}</p> : (
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead><tr><th className="px-3 py-2 w-10" />{[L('Date', 'التاريخ'), L('Entry', 'القيد'), L('Reference', 'المرجع'), L('Description', 'الوصف'), L('Debit', 'مدين'), L('Credit', 'دائن')].map((h, i) => <th key={i} className={`px-3 py-2 font-semibold ${i >= 4 ? 'text-end' : 'text-start'}`}>{h}</th>)}</tr></thead>
            <tbody>{lines.map(l => {
              const k = lineId(l);
              return (
                <tr key={k} className="border-t border-[color:var(--bd)]">
                  <td className="px-3 py-1.5"><input type="checkbox" disabled={!open} checked={ticked.has(k)} onChange={() => toggle(l)} aria-label={`${l.entry_no || l.entry_key} ${l.entry_date}`} /></td>
                  <td className="px-3 py-1.5 tabular-nums whitespace-nowrap" dir="ltr">{l.entry_date}</td>
                  <td className="px-3 py-1.5" dir="ltr">{l.entry_no || l.entry_key}</td>
                  <td className="px-3 py-1.5" dir="ltr">{l.reference || ''}</td>
                  <td className="px-3 py-1.5 max-w-[28rem] break-words">{l.description}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums" dir="ltr">{l.debit ? money(l.debit) : ''}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums" dir="ltr">{l.credit ? money(l.credit) : ''}</td>
                </tr>);
            })}</tbody>
          </table></div>)}
      </GlassCard>
    </div>
  );
}
