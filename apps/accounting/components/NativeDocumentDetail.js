'use client';

/* Detail view for a native sales invoice or purchase bill: status as it really is (Draft, Posted, Partially Paid, Paid,
   Reversed), the actions that status allows, credit and debit notes (line returns and charges, migration v12), payments
   with their own reversal, and print. All writes go through the document API, which enforces the same rules
   server-side; note amounts are computed by the database, the preview here uses the same line rule. */

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useLiveData } from '@/lib/useLiveData';
import { documentRequest, newIdempotencyKey } from '@/lib/documentActions';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { INVOICE_COMPANY } from '@/lib/invoiceCompany';
import { useModulePermission } from '@/lib/useModulePermission';
import { computeLine, formatHalalas } from '@/lib/documentMath';
import DocumentAttachments from '@/components/DocumentAttachments';
import ZatcaDocumentStatus from '@/components/ZatcaDocumentStatus';

const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };

function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
/* Unit prices keep their entered precision (up to 4 dp, as stored); amounts are always 2 dp. */
function fmtPrice(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2, maximumFractionDigits: 4 }); }
function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Reversed' || s === 'Cancelled' ? 'error' : s === 'Draft' ? 'neutral' : 'info'; }

const CFG = {
  invoice: { api: '/api/invoices', list: '/sales-invoices', key: 'invoice', number: 'invoice_number', date: 'invoice_date', party: 'customer_name',
    partyVat: 'customer_vat_number', partyEmail: 'customer_email', partyAddress: 'customer_address', partyLabel: 'Bill To', cap: 'invoicePosting',
    title: 'invoice', reverseLabel: 'Credit note', reversePrompt: 'Reason for the credit note reversing this posted invoice:', payLabel: 'Record receipt',
    postOffMessage: 'Posting is switched off: ZATCA Phase 2 clearance/reporting is not implemented here, so this stays a draft. Keep issuing tax invoices in SmartLife.' },
  bill: { api: '/api/bills', list: '/purchase-invoices', key: 'bill', number: 'bill_number', date: 'bill_date', party: 'vendor_name',
    partyVat: 'vendor_vat_number', partyEmail: 'vendor_email', partyAddress: 'vendor_address', partyLabel: 'Supplier', cap: 'billPosting',
    title: 'bill', reverseLabel: 'Reverse', reversePrompt: 'Reason for reversing this posted bill:', payLabel: 'Record payment',
    postOffMessage: 'Posting is switched off: this bill can be saved as a draft only.' },
};

export default function NativeDocumentDetail({ kind }) {
  const cfg = CFG[kind];
  const perm = useModulePermission(kind === 'invoice' ? 'sales-invoices' : 'purchases');
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { id } = useParams();
  const router = useRouter();
  const { data, loading, refresh } = useLiveData(`${cfg.api}/${id}`, 0);
  const [busy, setBusy] = useState(false);
  const [zatcaTick, setZatcaTick] = useState(0);
  const [stamp, setStamp] = useState(null);
  const [pay, setPay] = useState({ amount: '', account_key: 'bank', payment_date: new Date().toISOString().slice(0, 10), reference: '' });
  const [payKey, setPayKey] = useState(() => newIdempotencyKey());
  const [creditForm, setCreditForm] = useState({ mode: 'refund', amount: '', account_key: 'bank', reason: '', to_id: '', key: newIdempotencyKey() });
  /* One key per duplicate intent: a double click or a retry after a lost reply returns the same new draft. */
  const [dupKey, setDupKey] = useState(() => newIdempotencyKey());
  /* WhatsApp: the user types and confirms the recipient; one key per send intent so a double click sends once. */
  const [wa, setWa] = useState({ open: false, recipient: '', confirmed: false, key: newIdempotencyKey(), history: [] });
  /* Credit/debit note editor; one key per note intent so a double click or a retried request posts one note. */
  const [noteForm, setNoteForm] = useState(null);
  const [printNote, setPrintNote] = useState(null);
  /* Printing one note prints only that note, not the document it adjusts. */
  const hideOnNotePrint = printNote ? 'print:hidden' : '';
  useEffect(() => {
    if (!printNote) return undefined;
    const after = () => setPrintNote(null);
    window.addEventListener('afterprint', after);
    const t = setTimeout(() => window.print(), 50);
    return () => { clearTimeout(t); window.removeEventListener('afterprint', after); };
  }, [printNote]);
  const doc = data && data[cfg.key];
  const status = doc && doc.status;

  const stampKey = [kind, id, status, zatcaTick].join('/');
  const qr = stamp?.key === stampKey ? stamp.url : null;
  const blocked = kind === 'invoice' && !qr;
  async function readStamp(noteId) {
    const response = await fetch(`/api/invoices/${id}/qr${noteId ? '?note=' + encodeURIComponent(noteId) : ''}`, { cache: 'no-store' });
    if (!response.ok) throw new Error('No production QR');
    const { dataUrl } = await response.json();
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    return dataUrl;
  }
  useEffect(() => {
    if (kind !== 'invoice' || !id || !status || status === 'Draft') return;
    let live = true;
    readStamp().then(url => { if (live) setStamp({ key: stampKey, url }); })
      .catch(() => { if (live) setStamp(null); });
    return () => { live = false; };
  }, [stampKey]);
  async function printAdjustment(n) {
    if (kind !== 'invoice') return setPrintNote(n);
    try { setPrintNote({ ...n, qr: await readStamp(n.id) }); }
    catch { window.alert(L('No accepted production QR for this note.', 'لا يوجد رمز معتمد لهذا الإشعار.')); }
  }

  if (loading) return <div className="text-center text-slate-400 py-12">{L('Loading…', 'جارٍ التحميل…')}</div>;
  if (!doc) return <div className="text-center text-slate-400 py-12">{L('Not found.', 'غير موجود.')}</div>;

  const lines = data.lines || [];
  const payments = data.payments || [];
  const canPost = !!data.capabilities?.[cfg.cap];
  const notes = data.adjustment_notes || [];
  const adjusted = Number(doc.adjusted_total || 0);
  const owed = Math.round((Number(doc.total_amount) + adjusted) * 100) / 100;
  const due = Math.round((owed - Number(doc.paid_amount || 0)) * 100) / 100;
  const creditAvailable = ['Posted', 'Partially Paid', 'Paid'].includes(doc.status) ? Number(data.credit?.available || 0) : 0;
  const creditTargets = data.credit?.targets || [];
  const adjustable = ['Posted', 'Partially Paid', 'Paid'].includes(status);
  const movesStock = kind === 'invoice' ? !!doc.warehouse_id : doc.destination_type === 'warehouse' && !!doc.destination_warehouse_id;
  const emptyCharge = () => ({ description: '', qty: '1', unit_price: '', tax_rate: '15' });
  /* Quantity of each original line already returned by credit notes. */
  const credited = {};
  for (const n of notes) if (n.note_type === 'credit') for (const l of n.lines || []) credited[l.source_line_id] = (credited[l.source_line_id] || 0) + Number(l.qty);
  const remaining = l => Math.round((Number(l.qty) - (credited[l.id] || 0)) * 1000) / 1000;
  function notePreview(form) {
    try {
      let h = 0n;
      if (form.type === 'credit') {
        for (const l of lines) { const q = form.qty[l.id]; if (q && Number(q) > 0) h += computeLine({ qty: q, unit_price: l.unit_price, discount_pct: l.discount_pct || 0, tax_rate: l.tax_rate }).totalH; }
      } else {
        for (const c of form.charges) if (c.description && c.qty && c.unit_price !== '') h += computeLine({ qty: c.qty, unit_price: c.unit_price, discount_pct: 0, tax_rate: c.tax_rate || 0 }).totalH;
      }
      return formatHalalas(h);
    } catch { return null; }
  }
  function showFiscalStatus(result) {
    if (!result?.zatca) return;
    setZatcaTick(n => n + 1);
    if (!['accepted', 'accepted_with_warnings'].includes(result.zatca.status)) {
      toast(L('Posted. Check ZATCA status before sharing. Do not post again.', 'تم الترحيل. تحقق من حالة الفاتورة قبل مشاركتها ولا تكرر الترحيل.'), 'error');
    }
  }
  async function submitNote() {
    const f = noteForm;
    const body = { action: 'adjustment_note', note_type: f.type, reason: f.reason, expected_version: doc.version,
      lines: f.type === 'credit'
        ? lines.filter(l => f.qty[l.id] && Number(f.qty[l.id]) > 0).map(l => ({ source_line_id: l.id, qty: String(f.qty[l.id]).trim() }))
        : f.charges.filter(c => c.description.trim()).map(c => ({ description: c.description.trim(), qty: c.qty, unit_price: c.unit_price, tax_rate: c.tax_rate })),
      ...(f.type === 'credit' && !f.restock ? { restock: false } : {}) };
    setBusy(true);
    try {
      const r = await documentRequest(`${cfg.api}/${id}`, 'PATCH', body, f.key);
      toast(`${r.note?.note_number || ''} ${f.type === 'credit' ? L('credit note posted', 'تم ترحيل الإشعار الدائن') : L('debit note posted', 'تم ترحيل الإشعار المدين')}`, 'success');
      showFiscalStatus(r);
      setNoteForm(null);
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }

  async function run(body, ok) {
    setBusy(true);
    try { const result = await documentRequest(`${cfg.api}/${id}`, 'PATCH', { ...body, expected_version: doc.version }); toast(ok, 'success'); showFiscalStatus(result); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }
  const postDoc = () => { if (confirm(`Post this ${cfg.title}? It gets its number, posts to the ledger (and stock where applicable) and can no longer be edited.`)) run({ action: 'post' }, 'Posted'); };
  const reverseDoc = () => { const reason = prompt(cfg.reversePrompt); if (reason && reason.trim()) run({ action: 'reverse', reason }, 'Reversed'); };
  const reversePay = p => { const reason = prompt(`Reason for reversing ${p.payment_number}:`); if (reason && reason.trim()) run({ action: 'reverse_payment', payment_id: p.id, reason }, 'Payment reversed'); };

  async function recordPayment() {
    setBusy(true);
    try {
      await documentRequest(`${cfg.api}/${id}/payments`, 'POST', pay, payKey);
      toast('Payment recorded', 'success');
      setPay(p => ({ ...p, amount: '', reference: '' }));
      setPayKey(newIdempotencyKey());
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }
  /* The document's credit (paid beyond what is owed after notes) is refunded or moved to another open document. */
  async function submitCredit() {
    const f = creditForm;
    const body = f.mode === 'refund'
      ? { action: 'refund', amount: f.amount, account_key: f.account_key, reason: f.reason }
      : { action: 'apply_credit', amount: f.amount, to_id: f.to_id };
    setBusy(true);
    try {
      const r = await documentRequest(`${cfg.api}/${id}`, 'PATCH', body, f.key);
      toast(`${r.payment?.payment_number || ''} ${f.mode === 'refund' ? L('refund recorded', 'تم تسجيل الاسترداد') : L('credit applied', 'تم تطبيق الرصيد الدائن')}`, 'success');
      setCreditForm({ mode: f.mode, amount: '', account_key: f.account_key, reason: '', to_id: '', key: newIdempotencyKey() });
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }
  /* Builds, chains and signs this invoice for the active ZATCA environment. It sends nothing: sending is an
     administrator action under Settings → Integrations → ZATCA. Without a certificate the server refuses and says so. */
  async function prepareZatca() {
    setBusy(true);
    try {
      const r = await documentRequest(`/api/invoices/${id}/zatca`, 'POST', {});
      setZatcaTick(n => n + 1);
      toast(r.created === false ? L('Already prepared for ZATCA', 'سبق تجهيزه لزاتكا') : L('Prepared and signed for ZATCA. Not sent.', 'تم التجهيز والتوقيع لزاتكا. لم يُرسل.'), 'success');
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); }
  }
  async function duplicateDoc() {
    setBusy(true);
    try {
      const result = await documentRequest(`${cfg.api}/${id}`, 'PATCH', { action: 'duplicate' }, dupKey);
      const copy = result[cfg.key];
      setDupKey(newIdempotencyKey());
      toast(L('Draft copy created', 'تم إنشاء نسخة كمسودة'), 'success');
      router.push(`/${kind === 'invoice' ? 'invoices' : 'bills'}/${copy.id}`);
    } catch (e) { toast(e.message, 'error'); setBusy(false); }
  }
  const editNotes = () => {
    const notes = prompt(L('Note on this document (amounts, lines and status do not change):', 'ملاحظة على هذا المستند (لا تتغير المبالغ أو البنود أو الحالة):'), doc.notes || '');
    if (notes !== null) run({ action: 'notes', notes }, L('Note saved', 'تم حفظ الملاحظة'));
  };
  async function loadWaHistory() {
    try { const r = await fetch(`/api/invoices/${id}/whatsapp`, { credentials: 'same-origin' }); const j = await r.json(); setWa(w => ({ ...w, history: j.messages || [] })); } catch { /* history is optional */ }
  }
  async function sendWhatsApp() {
    setBusy(true);
    try {
      const r = await documentRequest(`/api/invoices/${id}/whatsapp`, 'POST', { recipient: wa.recipient, confirm: true }, wa.key);
      const st = r.message?.status;
      toast(st === 'accepted' ? L('Accepted by WhatsApp. Delivery is confirmed separately.', 'قبلته واتساب. يُؤكَّد التسليم لاحقاً.')
        : st === 'sending' ? L('Already being sent. Check the list below in a moment.', 'جارٍ الإرسال بالفعل. راجع القائمة أدناه بعد قليل.')
        : (r.message?.error_message || L('Not sent', 'لم تُرسل')), st === 'failed' ? 'error' : 'success');
      setWa(w => ({ ...w, open: false, confirmed: false, recipient: '', key: newIdempotencyKey() }));
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); loadWaHistory(); }
  }
  async function del() {
    if (!confirm(`Delete this draft ${cfg.title}?`)) return;
    setBusy(true);
    try { await documentRequest(`${cfg.api}/${id}`, 'DELETE'); toast('Draft deleted', 'success'); router.push(cfg.list); }
    catch (e) { toast(e.message, 'error'); setBusy(false); }
  }

  return (
    <div className={blocked && !printNote ? "space-y-4 print:hidden" : "space-y-4 print:text-black"}>
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-3">
          <Link href={cfg.list}><GlassButton variant="secondary" size="sm">{L('← Back', '→ رجوع')}</GlassButton></Link>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{doc[cfg.number] || L(`Draft ${cfg.title}`, kind === 'invoice' ? 'مسودة فاتورة' : 'مسودة فاتورة شراء')}</h1>
          <GlassBadge tone={statusTone(status)}>{L(status, STATUS_AR[status] || status)}</GlassBadge>
          <GlassBadge tone="neutral">{L('Native · Alfarooque', 'أصلي · الفاروق')}</GlassBadge>
        </div>
        <div className="flex flex-wrap gap-2">
          {status === 'Draft' && perm.edit && <Link href={`${cfg.list}/new?edit=${doc.id}`}><GlassButton variant="secondary" disabled={busy}>{L('Edit', 'تعديل')}</GlassButton></Link>}
          {status === 'Draft' && canPost && perm.post && <GlassButton onClick={postDoc} disabled={busy}>{L('Post', 'ترحيل')}</GlassButton>}
          {adjustable && perm.reverse && <GlassButton variant="secondary" onClick={() => setNoteForm({ type: 'credit', reason: '', restock: true, qty: {}, charges: [], key: newIdempotencyKey() })} disabled={busy}>{kind === 'invoice' ? L('Credit note / return', 'إشعار دائن / مرتجع') : L('Supplier credit / return', 'إشعار دائن من المورد / مرتجع')}</GlassButton>}
          {adjustable && perm.post && <GlassButton variant="secondary" onClick={() => setNoteForm({ type: 'debit', reason: '', restock: false, qty: {}, charges: [emptyCharge()], key: newIdempotencyKey() })} disabled={busy}>{L('Debit note', 'إشعار مدين')}</GlassButton>}
          {status === 'Posted' && !notes.length && perm.reverse && <GlassButton variant="secondary" onClick={reverseDoc} disabled={busy}>{kind === 'invoice' ? L('Reverse whole invoice', 'عكس الفاتورة كاملة') : L('Reverse whole bill', 'عكس الفاتورة كاملة')}</GlassButton>}
          {perm.add && <GlassButton variant="secondary" onClick={duplicateDoc} disabled={busy}>{L('Duplicate', 'نسخ')}</GlassButton>}
          {status !== 'Draft' && perm.edit && <GlassButton variant="secondary" onClick={editNotes} disabled={busy}>{L('Edit note', 'تعديل الملاحظة')}</GlassButton>}
          {kind === 'invoice' && doc.invoice_number && ['Posted', 'Partially Paid', 'Paid'].includes(status) && perm.export && (
            <GlassButton variant="secondary" onClick={() => { setWa(w => ({ ...w, open: !w.open })); loadWaHistory(); }} disabled={busy || blocked} aria-expanded={wa.open}>{L('Send by WhatsApp', 'إرسال عبر واتساب')}</GlassButton>
          )}
          {kind === 'invoice' && doc.invoice_number && ['Posted', 'Partially Paid', 'Paid'].includes(status) && perm.export && (
            <GlassButton variant="secondary" onClick={prepareZatca} disabled={busy}
              title={L('Builds and signs the ZATCA document for the active environment. Nothing is sent from here.', 'ينشئ مستند زاتكا ويوقّعه للبيئة النشطة. لا يُرسل شيء من هنا.')}>
              {L('Prepare for ZATCA', 'تجهيز لزاتكا')}
            </GlassButton>
          )}
          {perm.print && !blocked && <GlassButton variant="secondary" onClick={() => window.print()}>{L('Print / PDF', 'طباعة / PDF')}</GlassButton>}
          {status === 'Draft' && perm.delete && <GlassButton variant="danger" onClick={del} disabled={busy}>{L('Delete draft', 'حذف المسودة')}</GlassButton>}
        </div>
      </div>

      <div className={`hidden ${printNote ? '' : 'print:block'} border-b border-black pb-3 mb-2`}>
        <div className="flex justify-between gap-4">
          <div>
            <p className="font-bold">{INVOICE_COMPANY.name_en}</p>
            <p dir="rtl">{INVOICE_COMPANY.name_ar}</p>
            <p className="text-xs">{INVOICE_COMPANY.address_en} · VAT {INVOICE_COMPANY.vat_number} · CR {INVOICE_COMPANY.cr_number}</p>
          </div>
          <div className="text-end">
            <p className="font-bold">{kind === 'invoice' ? 'Sales invoice / فاتورة مبيعات' : 'Purchase bill / فاتورة مشتريات'}</p>
            <p className="font-mono">{doc[cfg.number] || 'DRAFT — no number / مسودة'}</p>
            <p className="text-xs">{status} · {doc[cfg.date]}</p>

          </div>
        </div>
      </div>

      {wa.open && (
        <GlassCard>
          <h2 className="mb-2 font-semibold text-[color:var(--tx)]">{L('Send invoice notice by WhatsApp', 'إرسال إشعار الفاتورة عبر واتساب')}</h2>
          <p className="mb-3 rounded-lg border border-[color:var(--bd)] p-3 text-sm text-[color:var(--tx-2)]">
            {L('Message (approved template):', 'الرسالة (القالب المعتمد):')} {doc.customer_name || 'Customer'} · {doc.invoice_number} · {doc.currency || 'SAR'} {fmt(doc.total_amount)}
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
            <GlassInput aria-label={L('Recipient mobile number with country code', 'رقم جوال المستلم مع رمز الدولة')} placeholder="+9665XXXXXXXX" dir="ltr" inputMode="tel"
              value={wa.recipient} onChange={e => setWa(w => ({ ...w, recipient: e.target.value, confirmed: false }))} />
            <GlassButton onClick={sendWhatsApp} disabled={busy || !wa.confirmed || !wa.recipient.trim()}>{busy ? L('Sending…', 'جارٍ الإرسال…') : L('Send', 'إرسال')}</GlassButton>
          </div>
          <label className="mt-3 flex items-start gap-2 text-sm text-[color:var(--tx-2)]">
            <input type="checkbox" className="mt-1" checked={wa.confirmed} onChange={e => setWa(w => ({ ...w, confirmed: e.target.checked }))} />
            <span>{L(`I confirm ${wa.recipient || 'this number'} belongs to ${doc.customer_name || 'the customer'} and should receive this invoice.`, `أؤكد أن ${wa.recipient || 'هذا الرقم'} يخص ${doc.customer_name || 'العميل'} وأنه يجب أن يستلم هذه الفاتورة.`)}</span>
          </label>
          {wa.history.length > 0 && (
            <ul className="mt-4 space-y-1 text-xs text-[color:var(--tx-3)]">
              {wa.history.map(m => <li key={m.id}><span dir="ltr">{m.recipient}</span> · {m.status}{m.delivered_at ? ` · ${L('delivered', 'سُلّمت')} ${String(m.delivered_at).slice(0, 16).replace('T', ' ')}` : ''}{m.error_message ? ` · ${m.error_message}` : ''} · {String(m.created_at).slice(0, 16).replace('T', ' ')}</li>)}
            </ul>
          )}
        </GlassCard>
      )}
      {noteForm && (
        <GlassCard className="print:hidden">
          <h2 className="mb-1 font-semibold text-[color:var(--tx)]">
            {noteForm.type === 'credit' ? L(`Credit note on ${doc[cfg.number]}`, `إشعار دائن على ${doc[cfg.number]}`) : L(`Debit note on ${doc[cfg.number]}`, `إشعار مدين على ${doc[cfg.number]}`)}
          </h2>
          <p className="mb-3 text-xs text-[color:var(--tx-3)]">
            {noteForm.type === 'credit'
              ? L('Enter the quantity returned or credited for each line. Amounts follow the original line price, discount and VAT. A credit note cannot exceed the unpaid balance.', 'أدخل الكمية المرتجعة أو المخصومة لكل بند. تتبع المبالغ سعر البند الأصلي وخصمه وضريبته. لا يتجاوز الإشعار الدائن الرصيد غير المدفوع.')
              : L('Add the extra charges. Each line is priced like an invoice line, with VAT.', 'أضف الرسوم الإضافية. يُسعَّر كل بند كبند الفاتورة مع الضريبة.')}
          </p>
          {noteForm.type === 'credit' ? (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-white/10 text-slate-400"><th className="text-start py-2">{L('Line', 'البند')}</th><th className="text-end py-2">{L('Invoiced', 'المفوتر')}</th><th className="text-end py-2">{L('Remaining', 'المتبقي')}</th><th className="text-end py-2">{L('Return / credit qty', 'الكمية المرتجعة')}</th></tr></thead>
                <tbody>
                  {lines.map(l => (
                    <tr key={l.id} className="border-b border-white/5">
                      <td className="py-2 text-[color:var(--tx)]">{l.description}</td>
                      <td className="py-2 text-end" dir="ltr">{Number(l.qty)}</td>
                      <td className="py-2 text-end" dir="ltr">{remaining(l)}</td>
                      <td className="py-2 text-end"><GlassInput type="number" min="0" step="0.001" max={remaining(l)} dir="ltr" className="w-28" disabled={remaining(l) <= 0}
                        aria-label={L(`Quantity to credit for ${l.description}`, `الكمية المرتجعة لـ ${l.description}`)}
                        value={noteForm.qty[l.id] || ''} onChange={e => setNoteForm(f => ({ ...f, qty: { ...f.qty, [l.id]: e.target.value } }))} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {movesStock && <label className="mt-3 flex flex-wrap items-center gap-2 text-sm text-[color:var(--tx-2)]">
                <input type="checkbox" checked={noteForm.restock} onChange={e => setNoteForm(f => ({ ...f, restock: e.target.checked }))} />
                {kind === 'invoice' ? L('Returned goods go back into stock', 'تعود البضاعة المرتجعة إلى المخزون') : L('Returned goods leave stock', 'تخرج البضاعة المرتجعة من المخزون')}
                <span className="text-xs text-[color:var(--tx-3)]">{L('(untick for a price reduction without goods)', '(ألغِ التحديد لتخفيض سعر بلا بضاعة)')}</span>
              </label>}
            </div>
          ) : (
            <div className="space-y-2">
              {noteForm.charges.map((c, i) => (
                <div key={i} className="grid grid-cols-1 gap-2 sm:grid-cols-[2fr_1fr_1fr_1fr]">
                  <label className="text-xs text-slate-400">{L('Description', 'الوصف')}<GlassInput value={c.description} onChange={e => setNoteForm(f => ({ ...f, charges: f.charges.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)) }))} /></label>
                  <label className="text-xs text-slate-400">{L('Qty', 'الكمية')}<GlassInput type="number" min="0" step="0.001" dir="ltr" value={c.qty} onChange={e => setNoteForm(f => ({ ...f, charges: f.charges.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)) }))} /></label>
                  <label className="text-xs text-slate-400">{L('Unit price', 'سعر الوحدة')}<GlassInput type="number" min="0" step="0.0001" dir="ltr" value={c.unit_price} onChange={e => setNoteForm(f => ({ ...f, charges: f.charges.map((x, j) => (j === i ? { ...x, unit_price: e.target.value } : x)) }))} /></label>
                  <label className="text-xs text-slate-400">{L('VAT %', 'الضريبة %')}<GlassInput type="number" min="0" max="100" step="0.01" dir="ltr" value={c.tax_rate} onChange={e => setNoteForm(f => ({ ...f, charges: f.charges.map((x, j) => (j === i ? { ...x, tax_rate: e.target.value } : x)) }))} /></label>
                </div>
              ))}
              <GlassButton size="sm" variant="secondary" onClick={() => setNoteForm(f => ({ ...f, charges: [...f.charges, emptyCharge()] }))}>{L('Add line', 'إضافة بند')}</GlassButton>
            </div>
          )}
          <label className="mt-3 block text-sm text-[color:var(--tx-2)]">{L('Reason (printed on the note)', 'السبب (يُطبع على الإشعار)')}
            <GlassInput aria-label={L('Reason', 'السبب')} value={noteForm.reason} onChange={e => setNoteForm(f => ({ ...f, reason: e.target.value }))} />
          </label>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-[color:var(--tx-2)]" dir="ltr">{L('Preview total', 'الإجمالي التقريبي')}: {doc.currency} {notePreview(noteForm) ?? '—'}</p>
            <div className="flex gap-2">
              <GlassButton variant="secondary" onClick={() => setNoteForm(null)} disabled={busy}>{L('Cancel', 'إلغاء')}</GlassButton>
              <GlassButton onClick={submitNote} disabled={busy || !noteForm.reason.trim() || !(Number(notePreview(noteForm)) > 0)}>{busy ? L('Posting…', 'جارٍ الترحيل…') : L('Post note', 'ترحيل الإشعار')}</GlassButton>
            </div>
          </div>
        </GlassCard>
      )}
      {status === 'Draft' && (
        <div className={`rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200 print:border-black print:bg-white print:text-black ${hideOnNotePrint}`}>
          {L('DRAFT — no number, nothing posted to the ledger, stock or totals.', 'مسودة — بلا رقم، ولم يُرحّل شيء إلى الأستاذ أو المخزون أو الإجماليات.')}{!canPost ? ` ${L(cfg.postOffMessage, 'الترحيل متوقف: تبقى مسودة.')}` : ''}
        </div>
      )}
      {status === 'Reversed' && (
        <div className={`rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200 print:border-black print:bg-white print:text-black ${hideOnNotePrint}`}>
          REVERSED{doc.reversed_at ? ` on ${String(doc.reversed_at).slice(0, 10)}` : ''}{doc.credit_note_number ? ` by credit note ${doc.credit_note_number}` : ''}{doc.reversal_reason ? ` — ${doc.reversal_reason}` : ''}. The original number {doc[cfg.number]} and its ledger entry are kept.
        </div>
      )}

      <GlassCard className={hideOnNotePrint}>
        <div className="grid grid-cols-1 gap-6 text-sm sm:grid-cols-2">
          <div>
            <p className="text-slate-400">{kind === 'invoice' ? L('Bill To', 'العميل') : L('Supplier', 'المورد')}</p>
            <p className="text-[color:var(--tx)] font-semibold">{doc[cfg.party]}</p>
            {doc[cfg.partyVat] && <p className="text-slate-400" dir="ltr">{L('VAT No.', 'الرقم الضريبي')} {doc[cfg.partyVat]}</p>}
            {doc[cfg.partyEmail] && <p className="text-slate-400">{doc[cfg.partyEmail]}</p>}
            {doc[cfg.partyAddress] && <p className="text-slate-400">{doc[cfg.partyAddress]}</p>}
          </div>
          <div className="sm:text-end">
            <p className="text-slate-400">{L('Date', 'التاريخ')}: <span className="text-[color:var(--tx)]" dir="ltr">{doc[cfg.date]}</span></p>
            <p className="text-slate-400">{L('Due', 'الاستحقاق')}: <span className="text-[color:var(--tx)]" dir="ltr">{doc.due_date || '—'}</span></p>
            <p className="text-slate-400">{L('Currency', 'العملة')}: <span className="text-[color:var(--tx)]">{doc.currency}</span></p>
            {kind === 'bill' && doc.destination_type && <p className="text-slate-400">{L('Destination', 'الوجهة')}: <span className="text-[color:var(--tx)]">{doc.destination_type}</span></p>}
          </div>
        </div>
      </GlassCard>

      <GlassCard className={hideOnNotePrint}>
        <h3 className="text-sm font-semibold text-[color:var(--tx-2)] mb-3">{L('Line Items', 'البنود')}</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/10 text-slate-400">
                <th className="text-start py-2">{L('Description', 'الوصف')}</th><th className="text-end py-2">{L('Qty', 'الكمية')}</th><th className="text-end py-2">{L('Unit Price', 'سعر الوحدة')}</th>
                <th className="text-end py-2">{L('Disc %', 'الخصم %')}</th><th className="text-end py-2">{L('Net', 'الصافي')}</th><th className="text-end py-2">{L('Tax %', 'الضريبة %')}</th>
                <th className="text-end py-2">{L('Tax', 'الضريبة')}</th><th className="text-end py-2">{L('Line Total', 'إجمالي البند')}</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(l => (
                <tr key={l.id} className="border-b border-white/5">
                  <td className="py-2 text-[color:var(--tx)]">{l.description}</td>
                  <td className="py-2 text-end" dir="ltr">{Number(l.qty)}</td>
                  <td className="py-2 text-end" dir="ltr">{fmtPrice(l.unit_price)}</td>
                  <td className="py-2 text-end" dir="ltr">{Number(l.discount_pct || 0)}%</td>
                  <td className="py-2 text-end" dir="ltr">{fmt(l.line_net)}</td>
                  <td className="py-2 text-end" dir="ltr">{Number(l.tax_rate)}%</td>
                  <td className="py-2 text-end" dir="ltr">{fmt(l.line_tax)}</td>
                  <td className="py-2 text-end font-semibold" dir="ltr">{fmt(l.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap justify-between items-end gap-4 mt-4 pt-4 border-t border-white/10">
          {qr ? (
            <div className="text-center">
              <img src={qr} alt="ZATCA Phase 2 QR" width={160} height={160} className="rounded bg-white p-1" />
            </div>
          ) : blocked ? <p className="text-sm">{L('Print unavailable until production clearance or reporting is verified.', 'الطباعة غير متاحة حتى التحقق من الاعتماد أو الإبلاغ في بيئة الإنتاج.')}</p> : <div />}
          <div className="w-64 space-y-1 text-sm" dir="ltr">
            <div className="flex justify-between"><span className="text-slate-400">{L('Subtotal', 'المجموع الفرعي')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(doc.subtotal)}</span></div>
            {Number(doc.discount_amount) > 0 && <div className="flex justify-between"><span className="text-slate-400">{L('Discount (already deducted)', 'الخصم (مخصوم أعلاه)')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(doc.discount_amount)}</span></div>}
            <div className="flex justify-between"><span className="text-slate-400">{L('VAT', 'ضريبة القيمة المضافة')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(doc.tax_amount)}</span></div>
            <div className="flex justify-between text-base font-bold"><span className="text-[color:var(--tx)]">{L('Total', 'الإجمالي')}</span><span className="text-cyan-400">{doc.currency} {fmt(doc.total_amount)}</span></div>
            {adjusted !== 0 && <div className="flex justify-between"><span className="text-slate-400">{L('Credit / debit notes', 'الإشعارات الدائنة / المدينة')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(adjusted)}</span></div>}
            {adjusted !== 0 && <div className="flex justify-between font-semibold"><span className="text-[color:var(--tx)]">{L('Amount owed', 'المبلغ المستحق')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(owed)}</span></div>}
            {status !== 'Draft' && <div className="flex justify-between"><span className="text-slate-400">{L('Paid', 'المدفوع')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(doc.paid_amount)}</span></div>}
            {status !== 'Draft' && status !== 'Reversed' && <div className="flex justify-between"><span className="text-slate-400">{L('Due', 'المتبقي')}</span><span className="text-[color:var(--tx)]">{doc.currency} {fmt(due)}</span></div>}
          </div>
        </div>
        {doc.notes && <p className="mt-4 text-slate-400 text-sm">{doc.notes}</p>}
      </GlassCard>

      {!!notes.length && (
        <GlassCard className={printNote ? 'print:hidden' : ''}>
          <h3 className="text-sm font-semibold text-[color:var(--tx-2)] mb-3">{L('Credit and debit notes', 'الإشعارات الدائنة والمدينة')}</h3>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="border-b border-white/10 text-slate-400"><th className="text-start py-2">{L('Number', 'الرقم')}</th><th className="text-start py-2">{L('Date', 'التاريخ')}</th><th className="text-start py-2">{L('Reason', 'السبب')}</th><th className="text-end py-2">{L('VAT', 'الضريبة')}</th><th className="text-end py-2">{L('Total', 'الإجمالي')}</th><th className="print:hidden"><span className="sr-only">{L('Actions', 'إجراءات')}</span></th></tr></thead>
              <tbody>
                {notes.map(n => (
                  <tr key={n.id} className="border-b border-white/5">
                    <td className="py-2 font-mono" dir="ltr">{n.note_number} <GlassBadge tone={n.note_type === 'credit' ? 'info' : 'neutral'}>{n.note_type === 'credit' ? L('Credit', 'دائن') : L('Debit', 'مدين')}</GlassBadge>{n.restocked && <span className="ms-1 text-[11px] text-[color:var(--tx-3)]">{L('stock', 'مخزون')}</span>}</td>
                    <td className="py-2" dir="ltr">{n.note_date}</td>
                    <td className="py-2">{n.reason}</td>
                    <td className="py-2 text-end" dir="ltr">{n.note_type === 'credit' ? '-' : ''}{fmt(n.tax_amount)}</td>
                    <td className="py-2 text-end font-semibold" dir="ltr">{n.note_type === 'credit' ? '-' : ''}{fmt(n.total_amount)}</td>
                    <td className="py-2 text-end print:hidden">{perm.print && <GlassButton size="sm" variant="secondary" onClick={() => printAdjustment(n)}>{L('Print', 'طباعة')}</GlassButton>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </GlassCard>
      )}

      {printNote && (
        <div className="hidden print:block" data-print-note={printNote.note_number}>
          <div className="flex justify-between gap-4 border-b border-black pb-3 mb-3">
            <div>
              <p className="font-bold">{INVOICE_COMPANY.name_en}</p>
              <p dir="rtl">{INVOICE_COMPANY.name_ar}</p>
              <p className="text-xs">{INVOICE_COMPANY.address_en} · VAT {INVOICE_COMPANY.vat_number} · CR {INVOICE_COMPANY.cr_number}</p>
            </div>
            <div className="text-end">
              <p className="font-bold">{kind === 'invoice'
                ? (printNote.note_type === 'credit' ? 'Credit note / إشعار دائن' : 'Debit note / إشعار مدين')
                : (printNote.note_type === 'credit' ? 'Supplier credit / return record / سجل إشعار دائن من المورد' : 'Supplier debit note record / سجل إشعار مدين من المورد')}</p>
              <p className="font-mono">{printNote.note_number}</p>
              <p className="text-xs">{printNote.note_date} · {kind === 'invoice' ? 'Invoice' : 'Bill'} {doc[cfg.number]} ({doc[cfg.date]})</p>
              {printNote.qr && <img src={printNote.qr} width={150} height={150} alt="ZATCA Phase 2 QR" />}
            </div>
          </div>
          <p className="text-sm mb-1">{doc[cfg.party]}{doc[cfg.partyVat] ? ` · VAT ${doc[cfg.partyVat]}` : ''}</p>
          <p className="text-sm mb-3">Reason / السبب: {printNote.reason}</p>
          <table className="w-full text-sm">
            <thead><tr className="border-b border-black"><th className="text-start py-1">Description</th><th className="text-end py-1">Qty</th><th className="text-end py-1">Unit price</th><th className="text-end py-1">Net</th><th className="text-end py-1">VAT %</th><th className="text-end py-1">VAT</th><th className="text-end py-1">Total</th></tr></thead>
            <tbody>{(printNote.lines || []).map(l => (
              <tr key={l.id} className="border-b border-black/30"><td className="py-1">{l.description}</td><td className="py-1 text-end">{Number(l.qty)}</td><td className="py-1 text-end">{fmtPrice(l.unit_price)}</td><td className="py-1 text-end">{fmt(l.line_net)}</td><td className="py-1 text-end">{Number(l.tax_rate)}%</td><td className="py-1 text-end">{fmt(l.line_tax)}</td><td className="py-1 text-end">{fmt(l.line_total)}</td></tr>
            ))}</tbody>
          </table>
          <div className="mt-3 ms-auto w-64 text-sm">
            <div className="flex justify-between"><span>Subtotal</span><span>{doc.currency} {fmt(printNote.subtotal)}</span></div>
            <div className="flex justify-between"><span>VAT</span><span>{doc.currency} {fmt(printNote.tax_amount)}</span></div>
            <div className="flex justify-between font-bold"><span>Total</span><span>{doc.currency} {fmt(printNote.total_amount)}</span></div>
          </div>
        </div>
      )}

      {status !== 'Draft' && (
        <GlassCard className="print:hidden">
          <h3 className="text-sm font-semibold text-[color:var(--tx-2)] mb-3">{L('Payments', 'المدفوعات')}</h3>
          {!payments.length && <p className="text-sm text-slate-500">{L('No payments recorded.', 'لا توجد مدفوعات.')}</p>}
          {!!payments.length && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="border-b border-white/10 text-slate-400"><th scope="col" className="text-start py-2">{L('Number', 'الرقم')}</th><th scope="col" className="text-start py-2">{L('Date', 'التاريخ')}</th><th scope="col" className="text-start py-2">{L('Type', 'النوع')}</th><th scope="col" className="text-start py-2">{L('Account', 'الحساب')}</th><th scope="col" className="text-end py-2">{L('Amount', 'المبلغ')}</th><th scope="col" className="text-start py-2">{L('State', 'الحالة')}</th><th /></tr></thead>
                <tbody>
                  {payments.map(p => (
                    <tr key={p.id} className="border-b border-white/5">
                      <td className="py-2 font-mono" dir="ltr">{p.payment_number}</td>
                      <td className="py-2" dir="ltr">{p.payment_date}</td>
                      <td className="py-2">{p.purpose === 'refund' ? L('Refund', 'استرداد') : p.purpose === 'credit_applied' ? (Number(p.allocated) < 0 ? L('Credit moved out', 'رصيد دائن محوّل') : L('Credit applied', 'رصيد دائن مطبّق')) : (kind === 'invoice' ? L('Receipt', 'قبض') : L('Payment', 'دفعة'))}
                        {(p.reference || p.notes) && <div className="text-xs text-slate-500">{[p.reference, p.notes].filter(Boolean).join(' · ')}</div>}</td>
                      <td className="py-2">{p.account_key === 'bank' ? L('Bank', 'البنك') : p.account_key === 'cash' ? L('Cash', 'النقد') : '—'}</td>
                      <td className="py-2 text-end" dir="ltr">{fmt(p.allocated ?? p.amount)}</td>
                      <td className="py-2">{p.reversed_at ? <GlassBadge tone="red">{L('Reversed', 'معكوس')}</GlassBadge> : <GlassBadge tone="emerald">{L('Applied', 'مطبّق')}</GlassBadge>}</td>
                      <td className="py-2 text-end">
                        <span className="inline-flex flex-wrap items-center justify-end gap-2">
                          {/* Receipt or payment voucher of this row (View is enough). A credit moved between documents moves no money and has none. */}
                          {p.purpose !== 'credit_applied' && (
                            <a href={`/${kind === 'invoice' ? 'invoices' : 'bills'}/${encodeURIComponent(id)}/payments/${encodeURIComponent(p.id)}/voucher`} target="_blank" rel="noopener noreferrer"
                              className="rounded-lg border border-[color:var(--bd)] px-3 py-1.5 text-xs font-medium text-[color:var(--tx)] hover:bg-[color:var(--pr-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                              aria-label={L(`Print voucher ${p.payment_number}`, `طباعة السند ${p.payment_number}`)}>{L('Voucher', 'السند')}</a>
                          )}
                          {/* A payment of a receipt or payment voucher (v25) is reversed through its voucher only: link to it instead. */}
                          {p.voucher && (p.voucher.href
                            ? <a href={p.voucher.href} className="rounded-lg border border-[color:var(--bd)] px-3 py-1.5 text-xs font-medium text-[color:var(--pr)] hover:bg-[color:var(--pr-soft)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                                aria-label={L(`Open voucher ${p.voucher.number || ''}`, `فتح السند ${p.voucher.number || ''}`)}>{L('Open voucher', 'فتح السند')}</a>
                            : <span className="text-xs text-[color:var(--tx-3)]">{L('Reversed through its voucher', 'يُعكس من سنده')}</span>)}
                          {!p.voucher && !p.reversed_at && (p.journal_entry_id || p.purpose === 'credit_applied') && perm.payment && <GlassButton size="sm" variant="secondary" disabled={busy} onClick={() => reversePay(p)}>Reverse</GlassButton>}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {(status === 'Posted' || status === 'Partially Paid') && due > 0 && perm.payment && (
            <div className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-5 sm:items-end">
              <label className="text-xs text-slate-400">Amount<GlassInput type="number" step="0.01" value={pay.amount} onChange={e => setPay(p => ({ ...p, amount: e.target.value }))} dir="ltr" placeholder={fmt(due)} /></label>
              <label className="text-xs text-slate-400">Date<GlassInput type="date" value={pay.payment_date} onChange={e => setPay(p => ({ ...p, payment_date: e.target.value }))} dir="ltr" /></label>
              <label className="text-xs text-slate-400">Account<GlassSelect value={pay.account_key} onChange={e => setPay(p => ({ ...p, account_key: e.target.value }))}><option value="bank">Bank</option><option value="cash">Cash</option></GlassSelect></label>
              <label className="text-xs text-slate-400">Reference<GlassInput value={pay.reference} onChange={e => setPay(p => ({ ...p, reference: e.target.value }))} /></label>
              <GlassButton onClick={recordPayment} disabled={busy || !pay.amount}>{kind === 'invoice' ? L('Record receipt', 'تسجيل قبض') : L('Record payment', 'تسجيل دفعة')}</GlassButton>
            </div>
          )}
          {creditAvailable > 0 && (
            <div className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
              <p className="text-sm text-[color:var(--tx)]">
                {kind === 'invoice' ? L('Customer credit on this invoice', 'رصيد دائن للعميل على هذه الفاتورة') : L('Supplier credit on this bill', 'رصيد دائن لدى المورد على هذه الفاتورة')}: <strong dir="ltr">{fmt(creditAvailable)}</strong>
                <span className="ms-2 text-xs text-[color:var(--tx-3)]">{L('Paid beyond what is owed after credit notes. Refund it, or apply it to another open document of the same party.', 'مدفوع زيادة عن المستحق بعد الإشعارات الدائنة. يمكن استرداده أو تطبيقه على مستند مفتوح آخر للطرف نفسه.')}</span>
              </p>
              {perm.payment && (
                <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-5 sm:items-end">
                  <label className="text-xs text-slate-400">{L('Action', 'الإجراء')}
                    <GlassSelect value={creditForm.mode} onChange={e => setCreditForm(c => ({ ...c, mode: e.target.value }))}>
                      <option value="refund">{kind === 'invoice' ? L('Refund to customer', 'استرداد للعميل') : L('Refund from supplier', 'استرداد من المورد')}</option>
                      <option value="apply" disabled={!creditTargets.length}>{L('Apply to another document', 'تطبيق على مستند آخر')}</option>
                    </GlassSelect>
                  </label>
                  <label className="text-xs text-slate-400">{L('Amount', 'المبلغ')}<GlassInput type="number" step="0.01" min="0" value={creditForm.amount} onChange={e => setCreditForm(c => ({ ...c, amount: e.target.value }))} dir="ltr" placeholder={fmt(creditAvailable)} /></label>
                  {creditForm.mode === 'refund' ? (<>
                    <label className="text-xs text-slate-400">{L('Account', 'الحساب')}<GlassSelect value={creditForm.account_key} onChange={e => setCreditForm(c => ({ ...c, account_key: e.target.value }))}><option value="bank">{L('Bank', 'البنك')}</option><option value="cash">{L('Cash', 'النقد')}</option></GlassSelect></label>
                    <label className="text-xs text-slate-400">{L('Reason', 'السبب')}<GlassInput value={creditForm.reason} onChange={e => setCreditForm(c => ({ ...c, reason: e.target.value }))} /></label>
                  </>) : (
                    <label className="text-xs text-slate-400 sm:col-span-2">{L('Document', 'المستند')}
                      <GlassSelect value={creditForm.to_id} onChange={e => setCreditForm(c => ({ ...c, to_id: e.target.value }))}>
                        <option value="">{L('Choose…', 'اختر…')}</option>
                        {creditTargets.map(t => <option key={t.id} value={t.id}>{t.number} · {t.date} · {L('due', 'المستحق')} {fmt(t.due)}</option>)}
                      </GlassSelect>
                    </label>
                  )}
                  <GlassButton onClick={submitCredit} disabled={busy || !(Number(creditForm.amount) > 0) || Number(creditForm.amount) > creditAvailable || (creditForm.mode === 'refund' ? !creditForm.reason.trim() : !creditForm.to_id)}>
                    {creditForm.mode === 'refund' ? L('Record refund', 'تسجيل الاسترداد') : L('Apply credit', 'تطبيق الرصيد')}
                  </GlassButton>
                </div>
              )}
            </div>
          )}
        </GlassCard>
      )}

      {kind === 'invoice' && doc.invoice_number && status !== 'Draft' && (
        <div className="print:hidden"><ZatcaDocumentStatus invoiceId={id} refreshKey={zatcaTick} /></div>
      )}
      <DocumentAttachments api={`${cfg.api}/${id}/attachments`} moduleId={kind === 'invoice' ? 'sales-invoices' : 'purchases'} />
    </div>
  );
}
