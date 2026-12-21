'use client';

/* One voucher of any kind (receipt, payment, expense, transfer, journal; lib/vouchers.js KINDS): what it is, what it
   settled or which accounts it moves, and the lifecycle actions the user's role allows.
     Draft     Edit, Delete, Post. While posting cannot happen (switched off, no cutover date, accounts not set up, …)
               the reasons are listed in plain words (acc_voucher_blockers) and Post is not offered.
     Posted    Reverse with a reason (inline, no popup), Allocate the amount left on account to open documents, Print.
     Reversed  Print (stamped REVERSED).
   Attachments for every status. Every action is checked again by the server and the database. */

import { useCallback, useEffect, useState, useRef } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassTextarea, GlassField, GlassTh, GlassTd, toast } from '@/components/glass';
import DocumentAttachments from '@/components/DocumentAttachments';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { KINDS, STATUSES } from '@/lib/vouchers';
import { allocationSummary, documentKeys, toH, fromH } from '@/lib/voucherEditorPayload';
import { voucherRequest, errorText, blockerText, money, today } from '@/lib/voucherClient';
import { newIdempotencyKey } from '@/lib/documentActions';
import JournalLedgerActions from '@/components/ledger/JournalLedgerActions';

const keyOf = d => d.invoice_id || d.bill_id || `${d.source_record_type}:${d.source_external_id}`;

export default function VoucherDetail({ kind, id }) {
  const cfg = KINDS[kind];
  const receipt = kind === 'receipt';
  const expense = cfg.shape === 'expense';
  const journal = cfg.shape === 'journal';
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);
  const alive = useRef(true);           // false once this page is gone: a late answer must not navigate away
  useEffect(() => () => { alive.current = false; }, []);

  const [doc, setDoc] = useState(null);
  const [error, setError] = useState(null);
  const [caps, setCaps] = useState(null);
  const [busy, setBusy] = useState('');
  const [panel, setPanel] = useState('');                 // '', 'reverse' or 'allocate'
  const [reason, setReason] = useState('');
  const [reverseDate, setReverseDate] = useState(today());
  const [open, setOpen] = useState({ status: 'idle', rows: [] });
  const [picked, setPicked] = useState({});
  const [allocKey, setAllocKey] = useState(() => newIdempotencyKey());

  const load = useCallback(async () => {
    try { setDoc(await voucherRequest(`${cfg.api}/${encodeURIComponent(id)}`)); setError(null); }
    catch (e) { setError(e); }
  }, [cfg.api, id]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { voucherRequest(`${cfg.api}?pageSize=25`).then(b => setCaps(b.capabilities || {})).catch(() => setCaps({})); }, [cfg.api]);

  async function act(name, run, success) {
    setBusy(name);
    try {
      const result = await run();
      toast(success, 'success');
      return result;
    } catch (e) {
      toast(errorText(e, lang), 'error');
      if (e.code === 'STALE_VERSION') load();
      return null;
    } finally { setBusy(''); }
  }

  if (error) {
    return (
      <div className="space-y-4">
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]" role="alert">{errorText(error, lang)}</p>
          {error.status !== 404 && error.status !== 403 && error.code !== 'NOT_INSTALLED' && <GlassButton variant="secondary" size="sm" className="mt-3" onClick={load}>{L('Try again', 'حاول مجدداً')}</GlassButton>}
        </GlassCard>
        <Link href={cfg.page} className="text-sm text-[color:var(--pr)] underline">{L('Back to the list', 'العودة إلى القائمة')}</Link>
      </div>
    );
  }
  if (!doc) return <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading the voucher…', 'جارٍ تحميل السند…')}</p></GlassCard>;

  const v = doc.voucher;
  const s = STATUSES[v.status] || { en: v.status, ar: v.status, tone: 'neutral' };
  const party = v.counterpart === 'party';
  const blockers = doc.blockers || [];
  const unallocated = Number(doc.unallocated || 0);
  const lines = doc.lines || [];
  const allocations = lines.filter(l => l.line_type === 'allocation');
  const accountLines = lines.filter(l => l.line_type === 'account');
  const money_ = doc.money_account;

  async function post() {
    if (!window.confirm(L('Post this voucher? It gets its number, posts to the ledger and can no longer be changed, only reversed.', 'ترحيل هذا السند؟ سيُخصَّص له رقم ويُرحَّل إلى الدفاتر ولا يمكن تعديله بعد ذلك، بل عكسه فقط.'))) return;
    const result = await act('post', () => voucherRequest(`${cfg.api}/${v.id}/post`, 'POST', { expected_version: v.version }), L('Posted.', 'تم الترحيل.'));
    if (result) load();
  }
  async function remove() {
    if (!window.confirm(L('Delete this draft? This cannot be undone.', 'حذف هذه المسودة؟ لا يمكن التراجع عن ذلك.'))) return;
    const result = await act('delete', () => voucherRequest(`${cfg.api}/${v.id}`, 'DELETE'), L('Draft deleted.', 'تم حذف المسودة.'));
    if (result && alive.current) window.location.assign(cfg.page);
  }
  async function reverse(e) {
    e.preventDefault();
    if (!reason.trim()) { toast(L('Enter the reason for the reversal.', 'أدخل سبب العكس.'), 'error'); return; }
    const result = await act('reverse', () => voucherRequest(`${cfg.api}/${v.id}/reverse`, 'POST', { reason: reason.trim(), date: reverseDate, expected_version: v.version }), L('Reversed.', 'تم العكس.'));
    if (result) { setPanel(''); setReason(''); load(); }
  }
  async function openAllocate() {
    setPanel('allocate'); setPicked({}); setOpen({ status: 'loading', rows: [] });
    try {
      const body = await voucherRequest(`${cfg.api}/open-documents?party=${encodeURIComponent(v.party_name || '')}`);
      setOpen({ status: 'ready', rows: Array.isArray(body.documents) ? body.documents : [] });
    } catch (e2) { setOpen({ status: 'error', rows: [], error: e2 }); }
  }
  const summary = allocationSummary(fromH(toH(unallocated) || 0), Object.values(picked));
  async function allocate(e) {
    e.preventDefault();
    /* A ticked document needs an amount; it is left out only by unticking it. */
    const missing = Object.values(picked).find(p => !String(p.amount || '').trim());
    if (missing) { const label = missing.doc.number || missing.doc.source_external_id; toast(L(`Enter the amount for ${label}, or untick it.`, `أدخل المبلغ المخصص لـ ${label} أو ألغِ تحديده.`), 'error'); return; }
    const list = Object.values(picked).map(p => ({ ...documentKeys(p.doc), amount: String(p.amount).trim() }));
    if (!list.length) { toast(L('Choose at least one document and an amount.', 'اختر مستنداً واحداً على الأقل ومبلغاً.'), 'error'); return; }
    if (summary.over) { toast(L('The allocations are more than the amount left on account.', 'التخصيصات أكبر من المبلغ المتبقي تحت الحساب.'), 'error'); return; }
    const result = await act('allocate', () => voucherRequest(`${cfg.api}/${v.id}/allocations`, 'POST', { expected_version: v.version, allocations: list }, allocKey), L('Allocated.', 'تم التخصيص.'));
    if (result) { setPanel(''); setAllocKey(newIdempotencyKey()); load(); }
  }

  const postingOn = !!(caps && caps.postingEnabled);
  const heading = 'text-xs font-semibold uppercase tracking-wide text-[color:var(--tx-3)] mb-3';
  const moneyText = m => (m ? `${(lang === 'ar' && m.name_ar) || m.name} · ${m.kind === 'bank' ? L('Bank', 'بنك') : L('Cash', 'نقدية')}` : L('Not chosen yet', 'لم يُحدَّد بعد'));
  const row = (label, value, ltr) => (
    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 py-2 border-t border-[color:var(--bd)] first:border-t-0">
      <dt className="text-sm text-[color:var(--tx-3)]">{label}</dt>
      <dd className="text-sm text-[color:var(--tx)] text-end min-w-0 break-words" dir={ltr ? 'ltr' : undefined}>{value || '—'}</dd>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href={cfg.page} className="text-xs text-[color:var(--tx-3)] hover:underline">‹ {L(cfg.plural.en, cfg.plural.ar)}</Link>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L(cfg.title.en, cfg.title.ar)} <span dir="ltr">{v.voucher_number || ''}</span></h1>
            <GlassBadge tone={s.tone}>{L(s.en, s.ar)}</GlassBadge>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {v.status === 'Draft' && perm.edit && <Link href={`${cfg.page}/new?edit=${v.id}`}><GlassButton variant="secondary">{L('Edit', 'تعديل')}</GlassButton></Link>}
          {v.status === 'Draft' && perm.delete && <GlassButton variant="danger" loading={busy === 'delete'} disabled={!!busy} onClick={remove}>{L('Delete draft', 'حذف المسودة')}</GlassButton>}
          {v.status === 'Draft' && perm.post && blockers.length === 0 && <GlassButton loading={busy === 'post'} disabled={!!busy} onClick={post}>{L('Post', 'ترحيل')}</GlassButton>}
          {v.status === 'Posted' && perm.reverse && <GlassButton variant="secondary" disabled={!!busy} aria-expanded={panel === 'reverse'} onClick={() => setPanel(panel === 'reverse' ? '' : 'reverse')}>{L('Reverse', 'عكس')}</GlassButton>}
          {v.status === 'Posted' && party && unallocated > 0 && perm.payment && postingOn && <GlassButton variant="secondary" disabled={!!busy} aria-expanded={panel === 'allocate'} onClick={() => (panel === 'allocate' ? setPanel('') : openAllocate())}>{L('Allocate the advance', 'تخصيص الدفعة المقدمة')}</GlassButton>}
          {v.status !== 'Draft' && perm.view && cfg.print && <Link href={`${cfg.page}/${v.id}/voucher`}><GlassButton variant="secondary">{L('Print', 'طباعة')}</GlassButton></Link>}
        </div>
      </div>

      {kind === 'journal' && <JournalLedgerActions voucher={v} perm={perm} lang={lang} />}
      {v.status === 'Draft' && blockers.length > 0 && (
        <GlassCard pad>
          <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('This draft cannot be posted yet', 'لا يمكن ترحيل هذه المسودة بعد')}</h2>
          <ul className="mt-2 list-disc ps-5 space-y-1 text-sm text-[color:var(--tx-2)]">
            {blockers.map(code => <li key={code}>{blockerText(code, lang)}</li>)}
          </ul>
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('The draft is kept as it is. It moves no money in the books until it is posted.', 'تبقى المسودة كما هي. لا تحرّك أي مبلغ في الدفاتر حتى تُرحَّل.')}</p>
        </GlassCard>
      )}

      {panel === 'reverse' && (
        <GlassCard pad>
          <form onSubmit={reverse}>
          {/* Disabled while any request runs, so nothing typed meanwhile is lost. */}
          <fieldset disabled={!!busy} aria-busy={!!busy} className="m-0 min-w-0 border-0 p-0 space-y-3">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Reverse this voucher', 'عكس هذا السند')}</h2>
            <p className="text-xs text-[color:var(--tx-3)]">{party
              ? L('A reversing journal entry is posted, the documents it settled are open again and any amount on account is taken away. The voucher keeps its number and is marked Reversed.', 'يُرحَّل قيد عكسي، وتعود المستندات التي سددها مفتوحة، ويُلغى أي مبلغ تحت الحساب. يحتفظ السند برقمه ويُعلَّم معكوساً.')
              : L('A reversing journal entry is posted. The voucher keeps its number and is marked Reversed.', 'يُرحَّل قيد عكسي. يحتفظ السند برقمه ويُعلَّم معكوساً.')}</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <GlassField label={L('Reason', 'السبب')} required className="sm:col-span-2"><GlassTextarea rows={2} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} /></GlassField>
              <GlassField label={L('Reversal date', 'تاريخ العكس')} required><GlassInput type="date" value={reverseDate} onChange={e => setReverseDate(e.target.value)} /></GlassField>
            </div>
            <div className="flex flex-wrap gap-2">
              <GlassButton type="submit" variant="danger" loading={busy === 'reverse'} disabled={!!busy}>{L('Reverse voucher', 'عكس السند')}</GlassButton>
              <GlassButton variant="secondary" onClick={() => setPanel('')} disabled={!!busy}>{L('Cancel', 'إلغاء')}</GlassButton>
            </div>
          </fieldset>
          </form>
        </GlassCard>
      )}

      {panel === 'allocate' && (
        <GlassCard pad>
          <form onSubmit={allocate}>
          {/* Disabled while any request runs, so nothing typed meanwhile is lost. */}
          <fieldset disabled={!!busy} aria-busy={!!busy} className="m-0 min-w-0 border-0 p-0 space-y-3">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Allocate the amount left on account', 'تخصيص المبلغ المتبقي تحت الحساب')}</h2>
            <p className="text-xs text-[color:var(--tx-3)]">{L(`Left on account: ${money(unallocated)} SAR. No journal entry is posted: the amount is already on the ${receipt ? 'customer' : 'supplier'}'s account.`, `المتبقي تحت الحساب: ${money(unallocated)} ريال. لا يُرحَّل قيد: المبلغ مسجل بالفعل في حساب ${receipt ? 'العميل' : 'المورد'}.`)}</p>
            {open.status === 'loading' && <p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading open documents…', 'جارٍ تحميل المستندات المفتوحة…')}</p>}
            {open.status === 'error' && <p className="text-sm" role="alert">{errorText(open.error, lang)}</p>}
            {open.status === 'ready' && open.rows.length === 0 && <p className="text-sm text-[color:var(--tx-3)]">{L('No open document for this name.', 'لا يوجد مستند مفتوح بهذا الاسم.')}</p>}
            {open.rows.length > 0 && (
              <div className="overflow-x-auto -mx-2">
                <table className="w-full min-w-[480px]">
                  <thead><tr><GlassTh><span className="sr-only">{L('Allocate', 'تخصيص')}</span></GlassTh><GlassTh>{L('Document', 'المستند')}</GlassTh><GlassTh className="text-end">{L('Open', 'المتبقي')}</GlassTh><GlassTh className="text-end">{L('Allocate', 'المخصص')}</GlassTh></tr></thead>
                  <tbody>
                    {open.rows.map(d => {
                      const k = keyOf(d);
                      const chosen = picked[k];
                      const label = d.number || d.source_external_id;
                      return (
                        <tr key={k}>
                          <GlassTd><input type="checkbox" className="h-5 w-5" checked={!!chosen} aria-label={L(`Allocate to ${label}`, `تخصيص إلى ${label}`)}
                            onChange={() => setPicked(p => {
                              if (p[k]) { const { [k]: _x, ...rest } = p; return rest; }
                              /* Suggest the document's balance, or what is still left on account when that is less. */
                              const left = Math.round(unallocated * 100) - (toH(summary.allocated) || 0);
                              return { ...p, [k]: { doc: d, amount: fromH(Math.max(0, Math.min(toH(d.balance) || 0, left))) } };
                            })} /></GlassTd>
                          <GlassTd><span dir="ltr">{label}</span></GlassTd>
                          <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{money(d.balance)}</span></GlassTd>
                          <GlassTd className="text-end">{chosen ? <GlassInput dir="ltr" inputMode="decimal" className="w-32 text-end" value={chosen.amount} aria-label={L(`Amount allocated to ${label}`, `المبلغ المخصص إلى ${label}`)} onChange={e => setPicked(p => ({ ...p, [k]: { ...p[k], amount: e.target.value } }))} /> : '—'}</GlassTd>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            {summary.over && <p className="text-xs text-[#c2362f]" role="alert">{L('The allocations are more than the amount left on account.', 'التخصيصات أكبر من المبلغ المتبقي تحت الحساب.')}</p>}
            <div className="flex flex-wrap gap-2">
              <GlassButton type="submit" loading={busy === 'allocate'} disabled={!!busy || open.status !== 'ready'}>{L('Allocate', 'تخصيص')}</GlassButton>
              <GlassButton variant="secondary" onClick={() => setPanel('')} disabled={!!busy}>{L('Cancel', 'إلغاء')}</GlassButton>
            </div>
          </fieldset>
          </form>
        </GlassCard>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
        <div className="lg:col-span-2 space-y-4 min-w-0">
          <GlassCard pad>
            <h2 className={heading}>{L('Details', 'التفاصيل')}</h2>
            <dl>
              {row(L('Date', 'التاريخ'), String(v.voucher_date || '').slice(0, 10), true)}
              {cfg.ui.partyColumn && row(L(cfg.ui.partyColumn.en, cfg.ui.partyColumn.ar), v.party_name || (party || cfg.shape === 'expense' ? '' : L('Against accounts', 'مقابل حسابات')))}
              {v.party_vat_number && row(L('VAT number', 'الرقم الضريبي'), v.party_vat_number, true)}
              {cfg.shape === 'expense' && row(L('Supplier invoice number', 'رقم فاتورة المورد'), v.supplier_invoice_number, true)}
              {cfg.shape !== 'journal' && row(L(cfg.ui.moneyRow.en, cfg.ui.moneyRow.ar), moneyText(money_))}
              {doc.payment_method && row(L('Payment method', 'طريقة الدفع'), (lang === 'ar' && doc.payment_method.name_ar) || doc.payment_method.name)}
              {cfg.shape === 'transfer' && row(L('To', 'إلى'), moneyText(doc.to_money_account))}
              {row(L('Reference', 'المرجع'), v.reference)}
              {row(L('Notes', 'ملاحظات'), v.notes)}
              {v.status !== 'Draft' && row(L('Journal entry', 'رقم القيد'), doc.journal_number, true)}
              {v.status === 'Reversed' && row(L('Reversal', 'العكس'), `${doc.reversal_journal_number || ''} · ${String(v.reversed_at || '').slice(0, 10)} · ${v.reversal_reason || ''}`)}
            </dl>
          </GlassCard>

          {cfg.shape === 'transfer' ? null : party ? (
            <GlassCard pad>
              <h2 className={heading}>{L('Documents settled', 'المستندات المسددة')}</h2>
              {allocations.length === 0 ? (
                <p className="text-sm text-[color:var(--tx-3)]">{L('No document: the whole amount is on account as an advance.', 'لا يوجد مستند: المبلغ كله تحت الحساب كدفعة مقدمة.')}</p>
              ) : (
                <div className="overflow-x-auto -mx-2">
                  <table className="w-full min-w-[480px]">
                    <thead><tr><GlassTh>{L('Document', 'المستند')}</GlassTh><GlassTh>{L('Date', 'التاريخ')}</GlassTh><GlassTh className="text-end">{L('Allocated', 'المخصص')}</GlassTh><GlassTh className="text-end">{L('Open now', 'المتبقي حالياً')}</GlassTh></tr></thead>
                    <tbody>
                      {allocations.map(l => {
                        const d = l.document;
                        const label = (d && d.number) || l.source_external_id || L('Document', 'مستند');
                        return (
                          <tr key={l.id}>
                            <GlassTd>{d && d.href ? <Link href={d.href} className="text-[color:var(--pr)] hover:underline" dir="ltr">{label}</Link> : <span dir="ltr">{label}</span>}
                              <span className="block text-xs text-[color:var(--tx-3)]">{d && d.source !== 'native' ? L('SmartLife (before cutover)', 'سمارت لايف (قبل الانتقال)') : L('Alfarooque', 'الفاروق')}</span></GlassTd>
                            <GlassTd><span dir="ltr">{d && d.date ? String(d.date).slice(0, 10) : '—'}</span></GlassTd>
                            <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{money(l.amount)}</span></GlassTd>
                            <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{d && d.balance != null ? money(d.balance) : '—'}</span></GlassTd>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </GlassCard>
          ) : (
            <GlassCard pad>
              <h2 className={heading}>{journal ? L('Lines', 'الأسطر') : receipt ? L('Accounts credited', 'الحسابات الدائنة') : L('Accounts debited', 'الحسابات المدينة')}</h2>
              <div className="overflow-x-auto -mx-2">
                <table className="w-full min-w-[420px]">
                  <thead><tr>
                    <GlassTh>{L('Account', 'الحساب')}</GlassTh><GlassTh>{L('Description', 'الوصف')}</GlassTh>
                    {journal ? <><GlassTh className="text-end">{L('Debit', 'مدين')}</GlassTh><GlassTh className="text-end">{L('Credit', 'دائن')}</GlassTh></>
                      : <GlassTh className="text-end">{expense ? L('Net', 'الصافي') : L('Amount', 'المبلغ')}</GlassTh>}
                    {expense && <GlassTh className="text-end">{L('VAT', 'الضريبة')}</GlassTh>}
                  </tr></thead>
                  <tbody>
                    {accountLines.map(l => (
                      <tr key={l.id}>
                        <GlassTd className="!whitespace-normal"><span dir="ltr" className="tabular-nums text-[color:var(--tx-3)]">{l.account_code}</span> {(lang === 'ar' && l.account_name_ar) || l.account_name}</GlassTd>
                        <GlassTd className="!whitespace-normal">{l.description || '—'}</GlassTd>
                        {journal ? <>
                          <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{Number(l.debit) ? money(l.debit) : ''}</span></GlassTd>
                          <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{Number(l.credit) ? money(l.credit) : ''}</span></GlassTd>
                        </> : <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{money(receipt ? l.credit : l.debit)}</span></GlassTd>}
                        {expense && <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{Number(l.tax_amount) ? money(l.tax_amount) : '—'}</span></GlassTd>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </GlassCard>
          )}

          <DocumentAttachments api={`${cfg.api}/${v.id}/attachments`} moduleId={cfg.module} />
        </div>

        <GlassCard pad>
          <h2 className={heading}>{L('Amounts', 'المبالغ')}</h2>
          <dl>
            {expense && row(L('VAT', 'الضريبة'), money(doc.tax_amount), true)}
            {row(journal ? L('Total debit = total credit (SAR)', 'إجمالي المدين = إجمالي الدائن (ريال)') : L('Voucher amount (SAR)', 'مبلغ السند (ريال)'), money(v.amount), true)}
            {party && row(L('Allocated to documents', 'المخصص للمستندات'), money(doc.allocated), true)}
            {party && row(L('On account (advance)', 'تحت الحساب (دفعة مقدمة)'), money(doc.unallocated), true)}
          </dl>
          {v.status === 'Reversed' && <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('A reversed voucher settles nothing and leaves nothing on account.', 'السند المعكوس لا يسدد شيئاً ولا يترك شيئاً تحت الحساب.')}</p>}
        </GlassCard>
      </div>
    </div>
  );
}
