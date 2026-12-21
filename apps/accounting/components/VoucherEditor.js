'use client';

/* Full-page editor of a receipt voucher (from a customer) or a payment voucher (to a supplier): create, or change a draft
   with ?edit=<id>. No popups. It writes through /api/receipts or /api/payments; numbering, posting rules, allocation
   limits and idempotency stay in the database functions (supabase/acc-schema-v25-vouchers-journals.sql).

   Two ways to fill a voucher:
     against documents  the customer or supplier, the amount, and how much of it settles each open document. What is
                        not allocated stays on the party's account as an advance and can be allocated later.
     against accounts   one line per account; the amount is the total of the lines.
   While voucher posting is switched off (production today) the page says so and offers Save draft only. */

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassTextarea, GlassField, GlassCard, GlassBadge, GlassSelect, GlassTh, GlassTd, toast } from '@/components/glass';
import PartyPicker from '@/components/PartyPicker';
import AccountPicker from '@/components/AccountPicker';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { KINDS } from '@/lib/vouchers';
import { editorPayload, emptyAccountLine, documentKeys, allocationSummary, accountTotal, unresolvedAllocations, partyChange,
  formSessionKey, forgetFormSessionKey, fromH, toH, nextStepAfterSave } from '@/lib/voucherEditorPayload';
import { voucherRequest, errorText, money, today } from '@/lib/voucherClient';
import { newIdempotencyKey } from '@/lib/documentActions';

const keyOf = d => d.invoice_id || d.bill_id || `${d.source_record_type}:${d.source_external_id}`;
/* The tab's session storage, or null where the browser refuses it (private mode, blocked storage, server render). */
const sessionStore = () => { try { return typeof window !== 'undefined' ? window.sessionStorage : null; } catch (_) { return null; } };

export default function VoucherEditor({ kind }) {
  const cfg = KINDS[kind];
  const receipt = kind === 'receipt';
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);
  /* False once this editor is gone: a save that answers after the user left must not navigate away from the page
     they are on now (and lose what they typed there). */
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const [form, setForm] = useState({ counterpart: 'party', voucher_date: today(), amount: '', money_account_id: '', payment_method_id: '', party_name: '', party_ref: '', party_vat_number: '', reference: '', notes: '' });
  const [editing, setEditing] = useState(null);             // { id, version }
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [options, setOptions] = useState(null);             // { money_accounts, accounts } | { error }
  const [caps, setCaps] = useState(null);                   // capabilities | { error }
  const [docs, setDocs] = useState({ party: null, rows: [], status: 'idle' });
  const [picked, setPicked] = useState({});                 // doc key -> { doc, amount }
  const [lines, setLines] = useState([emptyAccountLine()]);
  const [saving, setSaving] = useState('');
  const [problem, setProblem] = useState(null);
  /* One request key per new-voucher form, kept for the tab's session: a reload after a lost answer replays the same
     create instead of making a second draft. Forgotten once the voucher is saved. */
  const keyName = `voucher-new:${kind}`;
  const [idemKey] = useState(() => formSessionKey(sessionStore(), keyName, newIdempotencyKey));
  const docSeq = useRef(0);

  const set = patch => setForm(f => ({ ...f, ...patch }));
  const party = form.counterpart === 'party';

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('edit');
    voucherRequest(`${cfg.api}?pageSize=25`).then(b => setCaps(b.capabilities || {})).catch(e => setCaps({ error: e }));
    voucherRequest(`${cfg.api}/account-options`).then(setOptions).catch(e => setOptions({ error: e, money_accounts: [], accounts: [] }));
    if (!id) return;
    setLoading(true);
    voucherRequest(`${cfg.api}/${encodeURIComponent(id)}`).then(doc => {
      const v = doc.voucher;
      if (v.status !== 'Draft') {
        const e = new Error('Only a draft can be changed. A posted voucher is corrected by reversing it.');
        e.ar = 'يمكن تعديل المسودة فقط. السند المرحّل يُصحَّح بعكسه.';
        throw e;
      }
      setForm({
        counterpart: v.counterpart || 'party', voucher_date: String(v.voucher_date || '').slice(0, 10), amount: v.counterpart === 'party' ? String(v.amount ?? '') : '',
        money_account_id: v.money_account_id || '', payment_method_id: (doc.payment_method && doc.payment_method.id) || '', party_name: v.party_name || '', party_ref: v.party_ref || '', party_vat_number: v.party_vat_number || '',
        reference: v.reference || '', notes: v.notes || '',
      });
      const allocations = (doc.lines || []).filter(l => l.line_type === 'allocation');
      setPicked(Object.fromEntries(allocations.map(l => [keyOf(l), { doc: { ...documentKeys(l), doc_key: keyOf(l), number: (l.document && l.document.number) || null, balance: l.document ? l.document.balance : null, stale: true }, amount: String(l.amount) }])));
      const accountLines = (doc.lines || []).filter(l => l.line_type === 'account');
      if (accountLines.length) setLines(accountLines.map(l => ({ account_id: l.account_id, description: l.description || '', amount: String(receipt ? l.credit : l.debit) })));
      setEditing({ id: v.id, version: v.version });
    }).catch(setLoadError).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Open documents of the party, once typing pauses. A draft's own allocations stay chosen; one whose document is no
     longer open is shown as such so the user can take it off. */
  const partyText = String(form.party_name || '').trim();
  useEffect(() => {
    if (!party || !partyText) { setDocs({ party: null, rows: [], status: 'idle' }); return undefined; }
    const mine = ++docSeq.current;
    setDocs(d => ({ ...d, status: 'loading' }));
    const timer = setTimeout(() => {
      voucherRequest(`${cfg.api}/open-documents?party=${encodeURIComponent(partyText)}`)
        .then(b => {
          if (mine !== docSeq.current) return;
          const rows = Array.isArray(b.documents) ? b.documents : [];
          setDocs({ party: partyText, rows, status: 'ready' });
          setPicked(p => Object.fromEntries(Object.entries(p).map(([k, v]) => {
            const fresh = rows.find(r => keyOf(r) === k);
            return [k, fresh ? { ...v, doc: fresh } : { ...v, doc: { ...v.doc, stale: true } }];
          })));
        })
        .catch(e => { if (mine === docSeq.current) setDocs({ party: partyText, rows: [], status: 'error', error: e }); });
    }, 400);
    return () => clearTimeout(timer);
  }, [partyText, party, cfg.api]);

  const allocations = Object.values(picked);
  /* Ticked documents the current list does not show (another party, a failed or pending lookup, no longer open):
     shown with a remove control, and saving waits until none is left. */
  const unresolved = party ? unresolvedAllocations(picked, docs.party === partyText ? docs : { status: 'pending' }) : [];
  const unresolvedKeys = new Set(unresolved.map(keyOf));
  const summary = useMemo(() => allocationSummary(form.amount, allocations), [form.amount, picked]); // eslint-disable-line react-hooks/exhaustive-deps
  const linesTotal = accountTotal(lines);

  function toggleDoc(doc) {
    const k = keyOf(doc);
    setPicked(p => {
      if (p[k]) { const { [k]: _gone, ...rest } = p; return rest; }
      /* Suggest the document's balance, or what is left of the voucher amount when that is less. */
      const left = toH(form.amount) === null ? null : toH(form.amount) - (toH(summary.allocated) || 0);
      const balance = toH(doc.balance) || 0;
      const suggestion = left !== null && left > 0 ? Math.min(left, balance) : balance;
      return { ...p, [k]: { doc, amount: fromH(suggestion) } };
    });
  }
  const setAllocation = (k, amount) => setPicked(p => ({ ...p, [k]: { ...p[k], amount } }));
  const updateLine = (i, patch) => setLines(ls => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  const canSave = editing ? !!perm.edit : !!perm.add;
  const postingOn = !!(caps && !caps.error && caps.postingEnabled);
  const canPost = postingOn && !!perm.post;
  const moneyAccounts = (options && options.money_accounts) || [];
  const paymentMethods = (options && options.payment_methods) || [];

  async function save(thenPost) {
    setProblem(null);
    if (party && !partyText) { setProblem({ message: receipt ? 'Choose or type the customer.' : 'Choose or type the supplier.', ar: receipt ? 'اختر العميل أو اكتب اسمه.' : 'اختر المورد أو اكتب اسمه.' }); return; }
    if (party && summary.over) { setProblem({ message: 'The allocations add up to more than the voucher amount.', ar: 'مجموع التخصيصات أكبر من مبلغ السند.' }); return; }
    if (unresolved.length) {
      setProblem(docs.status === 'loading' || docs.party !== partyText
        ? { message: 'Wait until the open documents of this party have loaded.', ar: 'انتظر حتى تُحمَّل المستندات المفتوحة لهذا الطرف.' }
        : { message: 'Some ticked documents are not in the current list. Remove them before saving.', ar: 'بعض المستندات المحددة غير موجودة في القائمة الحالية. احذفها قبل الحفظ.' });
      return;
    }
    let payload;
    try { payload = editorPayload(form, { allocations, accountLines: lines }); }
    catch (e) { setProblem(e); toast(errorText(e, lang), 'error'); return; }
    if (thenPost && !window.confirm(L('Post this voucher? It gets its number, posts to the ledger and can no longer be changed, only reversed.', 'ترحيل هذا السند؟ سيُخصَّص له رقم ويُرحَّل إلى الدفاتر ولا يمكن تعديله بعد ذلك، بل عكسه فقط.'))) return;
    setSaving(thenPost ? 'post' : 'draft');
    try {
      const doc = editing
        ? await voucherRequest(`${cfg.api}/${editing.id}`, 'PATCH', { ...payload, expected_version: editing.version })
        : await voucherRequest(cfg.api, 'POST', payload, idemKey);
      const v = doc.voucher;
      if (!editing) forgetFormSessionKey(sessionStore(), keyName);
      if (doc.replayed) toast(L('This voucher was already saved from this form; opening it for review. It was not posted.', 'سبق حفظ هذا السند من هذا النموذج؛ تُفتح المسودة للمراجعة ولم تُرحَّل.'), 'neutral');
      setEditing({ id: v.id, version: v.version });          // a failed post leaves the saved draft open for another try
      if (nextStepAfterSave(doc, thenPost) === 'post') {
        await voucherRequest(`${cfg.api}/${v.id}/post`, 'POST', { expected_version: v.version });
        toast(L('Posted.', 'تم الترحيل.'), 'success');
      } else if (!doc.replayed) {
        toast(L('Draft saved.', 'تم حفظ المسودة.'), 'success');
      }
      if (alive.current) window.location.assign(`${cfg.page}/${v.id}`);
    } catch (e) {
      setProblem(e);
      toast(errorText(e, lang), 'error');
      setSaving('');
    }
  }

  const heading = 'text-xs font-semibold uppercase tracking-wide text-[color:var(--tx-3)] mb-3';
  const title = editing
    ? (receipt ? L('Edit draft receipt voucher', 'تعديل مسودة سند قبض') : L('Edit draft payment voucher', 'تعديل مسودة سند صرف'))
    : (receipt ? L('New receipt voucher', 'سند قبض جديد') : L('New payment voucher', 'سند صرف جديد'));

  if (loadError) {
    return (
      <div className="space-y-4">
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]" role="alert">{errorText(loadError, lang)}</p></GlassCard>
        <Link href={cfg.page} className="text-sm text-[color:var(--pr)] underline">{L('Back to the list', 'العودة إلى القائمة')}</Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <Link href={cfg.page} className="text-xs text-[color:var(--tx-3)] hover:underline">‹ {L(cfg.plural.en, cfg.plural.ar)}</Link>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{title}</h1>
        </div>
        <GlassBadge tone="neutral">{L('Draft', 'مسودة')}</GlassBadge>
      </div>

      {caps && caps.error && caps.error.code === 'NOT_INSTALLED' && (
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]" role="alert">{errorText(caps.error, lang)}</p></GlassCard>
      )}
      {caps && !caps.error && !caps.postingEnabled && (
        <GlassCard pad className="border-[color:var(--bd-2)]">
          <p className="text-sm font-medium text-[color:var(--tx)]">{L('Posting vouchers is switched off.', 'ترحيل السندات متوقف.')}</p>
          <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('You can save this voucher as a draft. It moves no money in the books and gets no number until posting is switched on in Accounting setup and the draft is posted.', 'يمكنك حفظ هذا السند كمسودة. لا يحرّك أي مبلغ في الدفاتر ولا يأخذ رقماً حتى يُفعَّل الترحيل في إعداد المحاسبة ويُرحَّل.')}</p>
        </GlassCard>
      )}

      {loading ? <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading the draft…', 'جارٍ تحميل المسودة…')}</p></GlassCard> : (
        /* While a save or post runs every control is disabled, so nothing typed meanwhile is lost on navigation. */
        <fieldset disabled={!!saving} aria-busy={!!saving} className="m-0 min-w-0 border-0 p-0">
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
          <div className="lg:col-span-2 space-y-4 min-w-0">
            <GlassCard pad>
              <h2 className={heading}>{L('Voucher', 'السند')}</h2>
              <fieldset className="mb-4">
                <legend className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{receipt ? L('Received against', 'مقبوض مقابل') : L('Paid against', 'مدفوع مقابل')}</legend>
                <div className="flex flex-wrap gap-2" role="radiogroup">
                  {[['party', receipt ? L('Customer documents or an advance', 'مستندات العميل أو دفعة مقدمة') : L('Supplier documents or an advance', 'مستندات المورد أو دفعة مقدمة')],
                    ['account', L('Accounts (no customer or supplier balance)', 'حسابات (دون رصيد عميل أو مورد)')]].map(([value, label]) => (
                    <label key={value} className={`flex items-center gap-2 rounded-lg border px-3 py-2 min-h-[44px] text-sm cursor-pointer ${form.counterpart === value ? 'border-[color:var(--pr)] bg-[color:var(--pr-soft)]' : 'border-[color:var(--bd-2)]'}`}>
                      <input type="radio" name="counterpart" value={value} checked={form.counterpart === value} onChange={() => set({ counterpart: value })} />
                      <span className="text-[color:var(--tx)]">{label}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <GlassField label={party ? L(cfg.party.en, cfg.party.ar) : (receipt ? L('Received from (optional)', 'استلمنا من (اختياري)') : L('Paid to (optional)', 'صرفنا إلى (اختياري)'))} required={party} className="sm:col-span-2">
                  <PartyPicker master={party ? cfg.master : null} lang={lang} value={form.party_name}
                    placeholder={party ? (receipt ? L('Search the customer list or type a name', 'ابحث في قائمة العملاء أو اكتب اسماً') : L('Search the supplier list or type a name', 'ابحث في قائمة الموردين أو اكتب اسماً')) : L('Name printed on the voucher', 'الاسم المطبوع على السند')}
                    onChange={(name, p) => setForm(f => ({ ...f, ...partyChange(f, name, p) }))} />
                </GlassField>
                <GlassField label={L('Date', 'التاريخ')} required>
                  <GlassInput type="date" value={form.voucher_date} onChange={e => set({ voucher_date: e.target.value })} />
                </GlassField>
                {paymentMethods.length > 0 && (
                  <GlassField label={L('Payment method', 'طريقة الدفع')}>
                    <GlassSelect value={form.payment_method_id || ''}
                      onChange={e => { const m = paymentMethods.find(x => x.id === e.target.value); set(m ? { payment_method_id: m.id, money_account_id: m.money_account_id } : { payment_method_id: '' }); }}>
                      <option value="">{L('Choose…', 'اختر…')}</option>
                      {paymentMethods.map(m => <option key={m.id} value={m.id}>{(lang === 'ar' && m.name_ar) || m.name}</option>)}
                    </GlassSelect>
                  </GlassField>
                )}
                <GlassField label={receipt ? L('Received into (cash or bank)', 'استُلم في (نقدية أو بنك)') : L('Paid from (cash or bank)', 'صُرف من (نقدية أو بنك)')} required>
                  <GlassSelect value={form.money_account_id} onChange={e => set({ money_account_id: e.target.value, payment_method_id: (paymentMethods.find(x => x.id === form.payment_method_id) || {}).money_account_id === e.target.value ? form.payment_method_id : '' })}>
                    <option value="">{L('Choose…', 'اختر…')}</option>
                    {moneyAccounts.map(m => <option key={m.id} value={m.id}>{((lang === 'ar' && m.name_ar) || m.name)}{m.account_code ? ` (${m.account_code})` : ''} · {m.kind === 'bank' ? L('Bank', 'بنك') : L('Cash', 'نقدية')}</option>)}
                  </GlassSelect>
                  {options && !options.error && moneyAccounts.length === 0 && (
                    <span className="mt-1 block text-xs text-[color:var(--tx-3)]">{L('No cash or bank account is set up yet. An administrator adds them in Accounting setup → Cash & bank. A draft can be saved without one.', 'لا يوجد حساب نقدية أو بنك بعد. يضيفه المسؤول من إعداد المحاسبة ← النقدية والبنوك. يمكن حفظ المسودة دونه.')}</span>
                  )}
                  {options && options.error && <span className="mt-1 block text-xs text-[color:var(--tx-3)]" role="alert">{errorText(options.error, lang)}</span>}
                </GlassField>
                {party && (
                  <GlassField label={L('Amount (SAR)', 'المبلغ (ريال)')} required>
                    <GlassInput dir="ltr" inputMode="decimal" value={form.amount} onChange={e => set({ amount: e.target.value })} placeholder="0.00" />
                  </GlassField>
                )}
                <GlassField label={L('Reference (cheque, transfer number)', 'المرجع (شيك، رقم تحويل)')}>
                  <GlassInput value={form.reference} maxLength={120} onChange={e => set({ reference: e.target.value })} />
                </GlassField>
                {form.party_name && (
                  <GlassField label={L('VAT number (printed)', 'الرقم الضريبي (مطبوع)')}>
                    <GlassInput dir="ltr" inputMode="numeric" maxLength={30} value={form.party_vat_number} onChange={e => set({ party_vat_number: e.target.value })} />
                  </GlassField>
                )}
                <GlassField label={L('Notes', 'ملاحظات')} className="sm:col-span-2">
                  <GlassTextarea rows={2} maxLength={2000} value={form.notes} onChange={e => set({ notes: e.target.value })} />
                </GlassField>
              </div>
            </GlassCard>

            {party ? (
              <GlassCard pad>
                <h2 className={heading}>{receipt ? L('Open sales invoices of this customer', 'فواتير المبيعات المفتوحة لهذا العميل') : L('Open purchase invoices of this supplier', 'فواتير المشتريات المفتوحة لهذا المورد')}</h2>
                {!partyText && <p className="text-sm text-[color:var(--tx-3)]">{receipt ? L('Choose the customer to see the invoices this receipt can settle.', 'اختر العميل لعرض الفواتير التي يمكن أن يسددها هذا السند.') : L('Choose the supplier to see the invoices this payment can settle.', 'اختر المورد لعرض الفواتير التي يمكن أن يسددها هذا السند.')}</p>}
                {partyText && docs.status === 'loading' && <p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading open documents…', 'جارٍ تحميل المستندات المفتوحة…')}</p>}
                {partyText && docs.status === 'error' && <p className="text-sm text-[color:var(--tx)]" role="alert">{errorText(docs.error, lang)}</p>}
                {partyText && docs.status === 'ready' && docs.rows.length === 0 && Object.keys(picked).length === 0 && (
                  <p className="text-sm text-[color:var(--tx-3)]">{L('No open document with this exact name. The whole amount will stay on account as an advance.', 'لا يوجد مستند مفتوح بهذا الاسم تماماً. سيبقى المبلغ كله تحت الحساب كدفعة مقدمة.')}</p>
                )}
                {((docs.status === 'ready' && docs.party === partyText && docs.rows.length > 0) || unresolved.length > 0) && (
                  <div className="overflow-x-auto -mx-2">
                    <table className="w-full min-w-[560px]">
                      <caption className="sr-only">{L('Open documents and the amount this voucher allocates to each', 'المستندات المفتوحة والمبلغ المخصص لكل منها')}</caption>
                      <thead><tr>
                        <GlassTh><span className="sr-only">{L('Allocate', 'تخصيص')}</span></GlassTh>
                        <GlassTh>{L('Document', 'المستند')}</GlassTh><GlassTh>{L('Date', 'التاريخ')}</GlassTh>
                        <GlassTh className="text-end">{L('Open', 'المتبقي')}</GlassTh><GlassTh className="text-end">{L('Allocate', 'المخصص')}</GlassTh>
                      </tr></thead>
                      <tbody>
                        {[...(docs.status === 'ready' && docs.party === partyText ? docs.rows : []), ...unresolved].map(d => {
                          const k = keyOf(d);
                          const chosen = picked[k];
                          const lost = unresolvedKeys.has(k);
                          const label = d.number || d.source_external_id || L('Document', 'مستند');
                          return (
                            <tr key={k}>
                              <GlassTd>
                                {lost
                                  ? <GlassButton variant="secondary" size="sm" onClick={() => toggleDoc(d)} aria-label={L(`Remove ${label}`, `حذف ${label}`)}>×</GlassButton>
                                  : <input type="checkbox" className="h-5 w-5" checked={!!chosen} onChange={() => toggleDoc(d)} aria-label={L(`Allocate to ${label}`, `تخصيص إلى ${label}`)} />}
                              </GlassTd>
                              <GlassTd>
                                <span dir="ltr" className="font-medium">{label}</span>
                                <span className={`block text-xs ${lost ? 'text-[#c2362f]' : 'text-[color:var(--tx-3)]'}`}>{lost
                                  ? (docs.status === 'loading' || docs.party !== partyText ? L('Checking against the current list…', 'جارٍ التحقق من القائمة الحالية…') : L('Not in the current list: remove it', 'غير موجود في القائمة الحالية: احذفه'))
                                  : d.kind === 'imported' ? L('SmartLife (before cutover)', 'سمارت لايف (قبل الانتقال)') : L('Alfarooque', 'الفاروق')}</span>
                              </GlassTd>
                              <GlassTd><span dir="ltr">{d.doc_date ? String(d.doc_date).slice(0, 10) : '—'}</span></GlassTd>
                              <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{d.balance == null ? '—' : money(d.balance)}</span></GlassTd>
                              <GlassTd className="text-end">
                                {chosen ? <GlassInput dir="ltr" inputMode="decimal" className="w-32 text-end" value={chosen.amount} onChange={e => setAllocation(k, e.target.value)} aria-label={L(`Amount allocated to ${label}`, `المبلغ المخصص إلى ${label}`)} /> : <span className="text-[color:var(--tx-4)]">—</span>}
                              </GlassTd>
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
                <h2 className={heading}>{receipt ? L('Accounts credited', 'الحسابات الدائنة') : L('Accounts debited', 'الحسابات المدينة')}</h2>
                <div className="space-y-3">
                  {lines.map((line, i) => (
                    <div key={i} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start rounded-lg border border-[color:var(--bd)] p-2">
                      <div className="sm:col-span-5"><AccountPicker lang={lang} accounts={(options && options.accounts) || []} value={line.account_id} onChange={id => updateLine(i, { account_id: id })} label={L(`Account of line ${i + 1}`, `حساب السطر ${i + 1}`)} /></div>
                      <div className="sm:col-span-4"><GlassInput value={line.description} maxLength={300} placeholder={L('Description', 'الوصف')} aria-label={L(`Description of line ${i + 1}`, `وصف السطر ${i + 1}`)} onChange={e => updateLine(i, { description: e.target.value })} /></div>
                      <div className="sm:col-span-2"><GlassInput dir="ltr" inputMode="decimal" className="text-end" placeholder="0.00" value={line.amount} aria-label={L(`Amount of line ${i + 1}`, `مبلغ السطر ${i + 1}`)} onChange={e => updateLine(i, { amount: e.target.value })} /></div>
                      <div className="sm:col-span-1 flex sm:justify-end">
                        <GlassButton variant="secondary" size="sm" disabled={lines.length === 1} onClick={() => setLines(ls => ls.filter((_, idx) => idx !== i))} aria-label={L(`Remove line ${i + 1}`, `حذف السطر ${i + 1}`)}>×</GlassButton>
                      </div>
                    </div>
                  ))}
                  <GlassButton variant="secondary" size="sm" onClick={() => setLines(ls => [...ls, emptyAccountLine()])}>{L('Add line', 'إضافة سطر')}</GlassButton>
                </div>
              </GlassCard>
            )}
          </div>

          <div className="space-y-4 lg:sticky lg:top-4">
            <GlassCard pad>
              <h2 className={heading}>{L('Totals', 'الإجماليات')}</h2>
              {party ? (
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Voucher amount', 'مبلغ السند')}</dt><dd dir="ltr" className="tabular-nums font-semibold">{toH(form.amount) === null ? '—' : money(form.amount)}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Allocated to documents', 'المخصص للمستندات')}</dt><dd dir="ltr" className="tabular-nums">{money(summary.allocated)}</dd></div>
                  <div className="flex justify-between gap-3 border-t border-[color:var(--bd)] pt-2"><dt className="text-[color:var(--tx-3)]">{L('Left on account (advance)', 'تحت الحساب (دفعة مقدمة)')}</dt><dd dir="ltr" className="tabular-nums font-semibold">{summary.unallocated === null ? '—' : money(summary.unallocated)}</dd></div>
                  {summary.over && <p className="text-xs text-[#c2362f]" role="alert">{L('The allocations add up to more than the voucher amount.', 'مجموع التخصيصات أكبر من مبلغ السند.')}</p>}
                  {unresolved.length > 0 && <p className="text-xs text-[#c2362f]" role="alert">{L('Some ticked documents are not in the current list. Remove them before saving.', 'بعض المستندات المحددة غير موجودة في القائمة الحالية. احذفها قبل الحفظ.')}</p>}
                  {summary.invalid && <p className="text-xs text-[#c2362f]" role="alert">{L('An allocated amount is not a valid figure (two decimals at most).', 'أحد المبالغ المخصصة غير صالح (خانتان عشريتان كحد أقصى).')}</p>}
                </dl>
              ) : (
                <dl className="text-sm"><div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Voucher amount (total of lines)', 'مبلغ السند (مجموع الأسطر)')}</dt><dd dir="ltr" className="tabular-nums font-semibold">{linesTotal === null ? '—' : money(fromH(linesTotal))}</dd></div></dl>
              )}
            </GlassCard>
            {problem && <GlassCard pad><p className="text-sm text-[#c2362f]" role="alert">{errorText(problem, lang)}</p></GlassCard>}
            <GlassCard pad>
              <div className="flex flex-col gap-2">
                <GlassButton block variant={canPost ? 'secondary' : 'primary'} loading={saving === 'draft'} disabled={!!saving || !canSave} onClick={() => save(false)}>{L('Save draft', 'حفظ كمسودة')}</GlassButton>
                {canPost && <GlassButton block loading={saving === 'post'} disabled={!!saving || !canSave} onClick={() => save(true)}>{L('Save and post', 'حفظ وترحيل')}</GlassButton>}
                {perm.loaded && !canSave && <p className="text-xs text-[color:var(--tx-3)]">{editing ? L('Your role does not allow changing vouchers.', 'صلاحيتك لا تسمح بتعديل السندات.') : L('Your role does not allow adding vouchers.', 'صلاحيتك لا تسمح بإضافة السندات.')}</p>}
                <Link href={editing ? `${cfg.page}/${editing.id}` : cfg.page} className="text-center text-sm text-[color:var(--tx-3)] hover:underline py-2">{L('Cancel', 'إلغاء')}</Link>
              </div>
            </GlassCard>
          </div>
        </div>
        </fieldset>
      )}
    </div>
  );
}
