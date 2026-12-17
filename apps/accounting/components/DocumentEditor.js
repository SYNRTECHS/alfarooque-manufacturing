'use client';

/* Full-page editor for a native sales invoice or purchase invoice (create, or edit a draft with ?edit=<id>).
   It replaces the small "New Invoice" / "New Bill" popups. It writes through the same routes as before
   (/api/invoices, /api/bills): totals, numbering, posting rules and idempotency stay in the database functions.
   The customer or supplier is looked up first in the editable master (/api/customers, /api/suppliers: the list
   Accounting, QuotePro and Projects share; searched by the server) and then in the stored SmartLife list, each
   labelled by its source. Free text is still accepted, because a new customer or a one-off item must not block an
   invoice; a typed party that is in neither list can be saved to the master from here without leaving the form.
   What the document stores does not change: the party's name and details are copied onto the document as before. */

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassSelect, GlassTextarea, GlassField, GlassCard, GlassBadge, toast } from '@/components/glass';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { computeDocument, lineErrorText } from '@/lib/documentMath';
import { documentRequest, newIdempotencyKey } from '@/lib/documentActions';
import { emptyLine, editorPayload } from '@/lib/documentEditorPayload';
import { FIELD_ERROR_UI } from '@/lib/partyMasterUi';

const KINDS = {
  invoice: {
    api: '/api/invoices', doc: 'invoice', list: '/sales-invoices', detail: id => `/invoices/${id}`, module: 'sales-invoices', cap: 'invoicePosting',
    party: 'customer_name', email: 'customer_email', vat: 'customer_vat_number', address: 'customer_address', date: 'invoice_date',
    parties: '/api/smartlife/customers', priceField: 'price', master: '/api/customers', masterModule: 'customers',
  },
  bill: {
    api: '/api/bills', doc: 'bill', list: '/purchase-invoices', detail: id => `/bills/${id}`, module: 'purchases', cap: 'billPosting',
    party: 'vendor_name', email: 'vendor_email', vat: 'vendor_vat_number', address: 'vendor_address', date: 'bill_date',
    parties: '/api/smartlife/suppliers', priceField: 'cost', master: '/api/suppliers', masterModule: 'suppliers',
  },
};

/* Structured buyer address (migration v11): ZATCA needs it on a standard invoice to a VAT-registered buyer. */
const BUYER_FIELDS = [
  ['customer_street', 'Street', 'الشارع'],
  ['customer_building_number', 'Building number (4 digits)', 'رقم المبنى (4 أرقام)', { inputMode: 'numeric', maxLength: 4, dir: 'ltr' }],
  ['customer_additional_street', 'Additional street (optional)', 'الشارع الإضافي (اختياري)'],
  ['customer_plot_identification', 'Additional number (optional)', 'الرقم الإضافي (اختياري)', { inputMode: 'numeric', maxLength: 4, dir: 'ltr' }],
  ['customer_district', 'District', 'الحي'],
  ['customer_city', 'City', 'المدينة'],
  ['customer_postal_code', 'Postal code (5 digits)', 'الرمز البريدي (5 أرقام)', { inputMode: 'numeric', maxLength: 5, dir: 'ltr' }],
  ['customer_country_code', 'Country code', 'رمز الدولة', { maxLength: 2, dir: 'ltr', placeholder: 'SA' }],
];

const DESTINATIONS = [
  ['', 'None (expense only)', 'بدون (مصروف فقط)'],
  ['warehouse', 'Warehouse: increases inventory', 'مستودع: يزيد المخزون'],
  ['project', 'Project: cost only, no inventory change', 'مشروع: تكلفة فقط دون مخزون'],
  ['asset', 'Company asset: registers a fixed asset', 'أصل للشركة: يسجل أصلاً ثابتاً'],
];
const TERMS = [0, 15, 30, 45, 60, 90];

const today = () => new Date().toISOString().slice(0, 10);
const clean = v => { const s = String(v ?? '').trim(); return s && s !== '-' && s !== '—' ? s : ''; };
const partyLabel = p => clean(p.company) || clean(p.name);
const sameText = (a, b) => clean(a).toLowerCase() === clean(b).toLowerCase();
const MASTER_SEARCH_DELAY_MS = 250;
function addDays(date, days) {
  const d = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
async function getJson(url) {
  const res = await fetch(url, { credentials: 'same-origin' });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error((body && body.error) || 'The request could not be completed.');
  return body;
}

export default function DocumentEditor({ kind }) {
  const cfg = KINDS[kind];
  const isSale = kind === 'invoice';
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);

  const [form, setForm] = useState({ [cfg.date]: today(), currency: 'SAR' });
  const [lines, setLines] = useState([emptyLine()]);
  const [editing, setEditing] = useState(null);          // { id, version } of the draft being edited
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState('');               // '', 'draft' or 'post'
  const [idemKey] = useState(() => newIdempotencyKey());
  const [caps, setCaps] = useState(null);
  const [warehouses, setWarehouses] = useState([]);
  const [parties, setParties] = useState(null);           // the stored SmartLife list; null = not loaded yet
  const [partyOpen, setPartyOpen] = useState(false);
  const [pickedParty, setPickedParty] = useState(null);   // { source: 'master' | 'smartlife', ... }
  /* The editable master, searched by the server. `q` is the text the rows answer; state is 'loading', 'ready' or
     'error' (also when the user may not view the module: the SmartLife list and free text still work). */
  const [master, setMaster] = useState({ q: null, rows: [], state: 'loading' });
  const [savingParty, setSavingParty] = useState(false);
  const masterPerm = useModulePermission(cfg.masterModule);
  const masterSeq = useRef(0);
  const [itemResults, setItemResults] = useState({});     // line index -> { catalogue: [], stock: [] }
  const searchSeq = useRef(0);
  /* Purchase invoice made from an Inventory purchase order (?po=<id>, or a draft that carries purchase_order_id):
     { id, po_number, existing_bill }. Such a bill never moves stock (supabase/acc-schema-v26-bill-from-purchase-order.sql). */
  const [fromPo, setFromPo] = useState(null);

  const set = patch => setForm(f => ({ ...f, ...patch }));
  const stockTarget = isSale ? !!form.warehouse_id : form.destination_type === 'warehouse';

  /* Draft to edit (?edit=<id>), posting capability, warehouses and the party list. */
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('edit');
    if (id) {
      setLoading(true);
      getJson(`${cfg.api}/${id}`).then(body => {
        const v = body[cfg.doc];
        if (!v) throw new Error('Could not load the draft.');
        if (v.status !== 'Draft') throw new Error(L('Only drafts can be edited. A posted document is corrected with a credit or debit note.', 'يمكن تعديل المسودات فقط. المستند المرحّل يُصحَّح بإشعار دائن أو مدين.'));
        const header = isSale
          ? { customer_name: v.customer_name, customer_email: v.customer_email, customer_address: v.customer_address, customer_vat_number: v.customer_vat_number, invoice_date: v.invoice_date, warehouse_id: v.warehouse_id, ...Object.fromEntries(BUYER_FIELDS.map(([k]) => [k, v[k]])) }
          : { vendor_name: v.vendor_name, vendor_email: v.vendor_email, vendor_address: v.vendor_address, vendor_vat_number: v.vendor_vat_number, bill_date: v.bill_date, destination_type: v.destination_type, destination_warehouse_id: v.destination_warehouse_id, asset_category: v.asset_category };
        setForm(Object.fromEntries(Object.entries({ ...header, due_date: v.due_date, currency: v.currency || 'SAR', notes: v.notes, project_id: v.project_id }).map(([k, val]) => [k, val ?? ''])));
        setLines((body.lines || []).map(l => ({ ...emptyLine(), description: l.description || '', qty: l.qty, unit_price: l.unit_price, discount_pct: l.discount_pct ?? 0, tax_rate: l.tax_rate ?? 0, inv_product_id: l.inv_product_id || '', inv_material_id: l.inv_material_id || '' })));
        setEditing({ id: v.id, version: v.version });
        if (!isSale && v.purchase_order_id) setFromPo({ id: v.purchase_order_id, po_number: '', existing_bill: null });
      }).catch(e => setLoadError(e.message)).finally(() => setLoading(false));
    }
    const poId = !isSale && !id ? new URLSearchParams(window.location.search).get('po') : null;
    if (poId) {
      setLoading(true);
      getJson(`/api/bills/from-purchase-order/${encodeURIComponent(poId)}`).then(body => {
        const po = body.purchase_order || {};
        if (!po.convertible) {
          throw new Error(po.status === 'cancelled'
            ? L('This purchase order is cancelled.', 'أمر الشراء هذا ملغى.')
            : L('This purchase order has not been placed yet. Mark it as ordered in Inventory first.', 'لم يُعتمد أمر الشراء بعد. غيّر حالته إلى «تم الطلب» في المخزون أولاً.'));
        }
        setForm(f => ({ ...f, ...Object.fromEntries(Object.entries(body.form || {}).map(([k, val]) => [k, val ?? ''])), destination_type: '' }));
        setLines((body.lines || []).length
          ? body.lines.map(l => ({ ...emptyLine(), description: l.description || '', qty: l.qty, unit_price: l.unit_price, discount_pct: l.discount_pct ?? 0, tax_rate: l.tax_rate ?? 0, inv_product_id: l.inv_product_id || '', inv_material_id: l.inv_material_id || '', qty_received: l.qty_received }))
          : [emptyLine()]);
        setFromPo({ id: po.id, po_number: po.po_number || '', existing_bill: body.existing_bill || null });
      }).catch(e => setLoadError(e.message)).finally(() => setLoading(false));
    }
    getJson(`${cfg.api}?pageSize=1`).then(b => setCaps(b.capabilities || {})).catch(() => setCaps({}));
    getJson('/api/warehouses').then(b => setWarehouses(b.warehouses || [])).catch(() => {});
    getJson(`${cfg.parties}?limit=500`).then(b => setParties(b.records || [])).catch(() => setParties([]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const partyMatches = useMemo(() => {
    const q = String(form[cfg.party] || '').trim().toLowerCase();
    if (!parties || !partyOpen) return [];
    const hit = p => [p.name, p.company, p.vat_no, p.phone].some(v => String(v || '').toLowerCase().includes(q));
    return (q ? parties.filter(hit) : parties).slice(0, 8);
  }, [parties, partyOpen, form, cfg.party]);

  /* Server-side search of the editable master, debounced: one request once typing pauses, and only the answer to
     the latest text is kept. Active parties only; an empty box lists the first few alphabetically. */
  const partyText = String(form[cfg.party] || '').trim();
  useEffect(() => {
    const seq = ++masterSeq.current;
    setMaster(m => (m.state === 'loading' ? m : { ...m, state: 'loading' }));
    const timer = setTimeout(() => {
      getJson(`${cfg.master}?pageSize=8&status=active&q=${encodeURIComponent(partyText)}`)
        .then(b => { if (seq === masterSeq.current) setMaster({ q: partyText, rows: Array.isArray(b.parties) ? b.parties : [], state: 'ready' }); })
        .catch(() => { if (seq === masterSeq.current) setMaster({ q: partyText, rows: [], state: 'error' }); });
    }, MASTER_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [partyText, cfg.master]);
  const masterMatches = partyOpen && master.q === partyText ? master.rows : [];

  /* Both sources fill the same document fields; nothing else about the document changes. */
  /* Keyboard use of the party list: arrows move between the field and the options, Enter chooses (a button), Escape
     closes. The list closes only when focus leaves the whole picker. */
  function pickerKeys(e) {
    if (e.key === 'Escape') { setPartyOpen(false); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const options = [...e.currentTarget.querySelectorAll('[role="option"]')];
    if (!options.length) return;
    e.preventDefault();
    const at = options.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, options.length - 1) : at - 1;
    if (next < 0) e.currentTarget.querySelector('input')?.focus(); else options[next].focus();
  }

  function pickParty(p, source) {
    const fromMaster = source === 'master';
    const name = fromMaster ? clean(p.name) : partyLabel(p);
    const address = [clean(p.address), clean(p.city), clean(p.country)].filter(Boolean).join(', ');
    /* A different customer starts with an empty national address: the previous buyer's street, building number or postal
       code must never stay on another party's invoice. */
    const buyer = isSale ? { ...Object.fromEntries(BUYER_FIELDS.map(([k]) => [k, ''])), customer_city: clean(p.city) } : {};
    set({ ...buyer, [cfg.party]: name, [cfg.email]: clean(p.email), [cfg.vat]: clean(fromMaster ? p.vat_number : p.vat_no), [cfg.address]: address });
    setPickedParty({ ...p, source });
    setPartyOpen(false);
  }

  /* "Save as a new customer/supplier": offered only when both lists have answered for exactly the typed text, neither
     holds that name, and the user may add to the master. The server checks again (permission, validation, and a
     409 when the name or VAT number is already there). The form itself is left as typed. */
  const knownInMaster = master.rows.some(r => [r.name, r.name_en, r.name_ar].some(v => sameText(v, partyText)));
  const knownInSmartLife = (parties || []).some(p => [p.name, p.company].some(v => sameText(v, partyText)));
  const canAddParty = !!partyText && !pickedParty && !!masterPerm.add && master.state === 'ready' && master.q === partyText
    && parties !== null && !knownInMaster && !knownInSmartLife;

  async function saveNewParty() {
    if (savingParty || !canAddParty) return;
    setSavingParty(true);
    try {
      const res = await fetch(cfg.master, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: partyText, vat_number: clean(form[cfg.vat]), email: clean(form[cfg.email]), address: clean(form[cfg.address]) }),
      });
      const body = (await res.json().catch(() => null)) || {};
      if (res.ok && body.party) {
        setPickedParty({ ...body.party, source: 'master' });
        setMaster(m => ({ ...m, rows: [body.party, ...m.rows] }));
        toast(isSale ? L('Saved to the customer list.', 'تم الحفظ في قائمة العملاء.') : L('Saved to the supplier list.', 'تم الحفظ في قائمة الموردين.'), 'success');
        return;
      }
      /* Not saved. The reason is the server's; the invoice form keeps everything that was typed. */
      const fieldCode = body.code === 'VALIDATION' && body.fields ? Object.values(body.fields)[0] : '';
      const reason = body.code === 'POSSIBLE_DUPLICATE'
        ? (isSale ? L('A customer with this name or VAT number is already in the list. Search for it and choose it.', 'يوجد عميل بهذا الاسم أو الرقم الضريبي في القائمة. ابحث عنه واختره.') : L('A supplier with this name or VAT number is already in the list. Search for it and choose it.', 'يوجد مورد بهذا الاسم أو الرقم الضريبي في القائمة. ابحث عنه واختره.'))
        : FIELD_ERROR_UI[fieldCode] ? L(FIELD_ERROR_UI[fieldCode][0], FIELD_ERROR_UI[fieldCode][1])
          : res.status === 403 ? L('Your role does not allow adding to this list.', 'صلاحيتك لا تسمح بالإضافة إلى هذه القائمة.')
            : L('The request could not be completed. Please try again.', 'تعذر إتمام الطلب. حاول مرة أخرى.');
      toast(`${isSale ? L('Not saved to the customer list.', 'لم يُحفظ في قائمة العملاء.') : L('Not saved to the supplier list.', 'لم يُحفظ في قائمة الموردين.')} ${reason}`, 'error');
    } catch (_) {
      toast(L('The server could not be reached. The invoice form is unchanged; try again.', 'تعذر الوصول إلى الخادم. لم يتغير نموذج الفاتورة؛ حاول مرة أخرى.'), 'error');
    } finally { setSavingParty(false); }
  }

  const updateLine = (i, patch) => setLines(ls => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  const removeLine = i => { setLines(ls => (ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls)); setItemResults({}); };

  function searchItems(i, q) {
    updateLine(i, { description: q, inv_product_id: '', inv_material_id: '', unit: '' });
    const text = q.trim();
    if (text.length < 2) { setItemResults(m => ({ ...m, [i]: null })); return; }
    const seq = ++searchSeq.current;
    const catalogue = getJson('/api/smartlife/products?limit=8&search=' + encodeURIComponent(text)).then(b => b.records || []).catch(() => []);
    const stock = stockTarget ? getJson('/api/inventory-search?q=' + encodeURIComponent(text)).catch(() => null) : Promise.resolve(null);
    Promise.all([catalogue, stock]).then(([cat, st]) => {
      if (seq !== searchSeq.current) return;
      setItemResults(m => ({ ...m, [i]: { catalogue: cat, products: (st && st.products) || [], materials: (!isSale && st && st.materials) || [] } }));
    });
  }
  function pickItem(i, item, source) {
    const rate = parseFloat(item.tax_rate);
    if (source === 'catalogue') {
      const price = item[cfg.priceField];
      updateLine(i, { description: clean(item.name), unit_price: price ?? '', unit: clean(item.unit), inv_product_id: '', inv_material_id: '', ...(Number.isFinite(rate) ? { tax_rate: rate } : {}) });
    } else if (source === 'material') {
      updateLine(i, { description: item.name, unit_price: item.cost_price ?? item.latest_price ?? '', inv_material_id: item.id, inv_product_id: '' });
    } else {
      updateLine(i, { description: item.name, unit_price: (isSale ? item.selling_price ?? item.price : item.cost_price) ?? '', inv_product_id: item.id, inv_material_id: '' });
    }
    setItemResults(m => ({ ...m, [i]: null }));
  }

  /* Exact-decimal preview with the engine and rounding the database uses (lib/documentMath.js). */
  const filled = lines.filter(l => l.description || l.unit_price !== '');
  const preview = useMemo(() => {
    if (!filled.length) return { error: '', totals: null };
    try { return { error: '', totals: computeDocument(filled).totals }; }
    catch (e) { return { error: lineErrorText(e, lang), totals: null }; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lines, lang]);
  const lineTotal = l => { try { return computeDocument([l]).lines[0].total; } catch { return ''; } };

  const canSave = (editing ? perm.edit !== false : perm.add !== false) && !(fromPo && fromPo.existing_bill && !editing);
  const canPost = !!(caps && caps[cfg.cap]) && !!perm.post;

  async function save(thenPost) {
    if (!String(form[cfg.party] || '').trim()) { toast(isSale ? L('Choose or type the customer.', 'اختر العميل أو اكتب اسمه.') : L('Choose or type the supplier.', 'اختر المورد أو اكتب اسمه.'), 'error'); return; }
    if (!preview.totals) { toast(preview.error || L('Add at least one line with a description and price.', 'أضف بنداً واحداً على الأقل بوصف وسعر.'), 'error'); return; }
    if (thenPost && !confirm(isSale
      ? L('Post this invoice? It gets its number, posts to the ledger (and stock where applicable) and can no longer be edited.', 'ترحيل هذه الفاتورة؟ سيُخصَّص لها رقم وتُرحَّل إلى الدفاتر (والمخزون إن وجد) ولا يمكن تعديلها بعد ذلك.')
      : L('Post this purchase invoice? It posts to the ledger (and stock where applicable) and can no longer be edited.', 'ترحيل فاتورة المشتريات؟ ستُرحَّل إلى الدفاتر (والمخزون إن وجد) ولا يمكن تعديلها بعد ذلك.'))) return;
    setSaving(thenPost ? 'post' : 'draft');
    let id = editing && editing.id;
    try {
      const payload = { ...editorPayload(form, lines), ...(fromPo && !editing ? { purchase_order_id: fromPo.id } : {}) };
      const saved = editing
        ? await documentRequest(`${cfg.api}/${editing.id}`, 'PATCH', { ...payload, action: 'save', expected_version: editing.version })
        : await documentRequest(cfg.api, 'POST', payload, idemKey);
      let doc = saved && saved[cfg.doc];
      if (!id) id = doc && doc.id;
      if (!id) throw new Error('The draft was saved but its id was not returned. Open it from the list.');
      if (thenPost) {
        if (!doc || doc.version == null) doc = (await getJson(`${cfg.api}/${id}`))[cfg.doc];
        setEditing({ id, version: doc.version });       // a failed post leaves the saved draft open for another try
        await documentRequest(`${cfg.api}/${id}`, 'PATCH', { action: 'post', expected_version: doc.version });
        toast(L('Posted.', 'تم الترحيل.'), 'success');
      } else {
        toast(L('Draft saved.', 'تم حفظ المسودة.'), 'success');
      }
      window.location.assign(cfg.detail(id));
    } catch (e) {
      toast(e.message, 'error');
      setSaving('');
    }
  }

  const title = editing
    ? (isSale ? L('Edit draft sales invoice', 'تعديل مسودة فاتورة مبيعات') : L('Edit draft purchase invoice', 'تعديل مسودة فاتورة مشتريات'))
    : (isSale ? L('New sales invoice', 'فاتورة مبيعات جديدة') : L('New purchase invoice', 'فاتورة مشتريات جديدة'));
  const dropdown = 'absolute z-30 mt-1 w-full rounded-lg border border-[color:var(--bd-2)] bg-[color:var(--bg-2)] shadow-lg max-h-64 overflow-y-auto';
  const option = 'block w-full text-start px-3 py-2 text-sm text-[color:var(--tx)] hover:bg-[color:var(--pr-soft)] focus:bg-[color:var(--pr-soft)] focus:outline-none';
  const heading = 'text-xs font-semibold uppercase tracking-wide text-[color:var(--tx-3)] mb-3';
  const sourceLabel = 'px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--tx-3)] border-t border-[color:var(--bd)] first:border-t-0';

  if (loadError) {
    return (
      <div className="space-y-4">
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]">{loadError}</p></GlassCard>
        <Link href={cfg.list} className="text-sm text-[color:var(--pr)] underline">{L('Back to the list', 'العودة إلى القائمة')}</Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href={cfg.list} className="text-xs text-[color:var(--tx-3)] hover:underline">{isSale ? L('‹ Sales Invoices', '‹ فواتير المبيعات') : L('‹ Purchase Invoices', '‹ فواتير المشتريات')}</Link>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{title}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <GlassBadge tone="neutral">{L('Draft', 'مسودة')}</GlassBadge>
          {isSale && <GlassBadge tone="neutral">{clean(form.customer_vat_number) ? L('Standard tax invoice (B2B)', 'فاتورة ضريبية (منشآت)') : L('Simplified tax invoice (B2C)', 'فاتورة ضريبية مبسطة (أفراد)')}</GlassBadge>}
        </div>
      </div>

      {fromPo && !loading && (
        <GlassCard pad>
          <p className="text-sm text-[color:var(--tx)]">
            {fromPo.po_number
              ? L(`From purchase order ${fromPo.po_number}.`, `من أمر الشراء ${fromPo.po_number}.`)
              : L('From an Inventory purchase order.', 'من أمر شراء في المخزون.')}
            {' '}{L('This invoice does not receive stock: goods are received with an Inventory goods receipt against the order. Check prices and VAT against the supplier invoice.', 'هذه الفاتورة لا تُدخل مخزوناً: تُستلم البضاعة بسند استلام في المخزون مقابل الأمر. راجع الأسعار والضريبة مقابل فاتورة المورد.')}
          </p>
          {fromPo.existing_bill && !editing && (
            <p className="mt-2 text-sm text-[color:var(--tx)]" role="alert">
              {L('A purchase invoice already exists for this order:', 'توجد فاتورة مشتريات لهذا الأمر:')}{' '}
              <Link href={cfg.detail(fromPo.existing_bill.id)} className="text-[color:var(--pr)] underline">{fromPo.existing_bill.bill_number || L('Draft', 'مسودة')}</Link>
            </p>
          )}
        </GlassCard>
      )}

      {loading ? <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</p></GlassCard> : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
          <div className="lg:col-span-2 space-y-4 min-w-0">
            <GlassCard pad>
              <h2 className={heading}>{isSale ? L('Customer', 'العميل') : L('Supplier', 'المورد')}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <GlassField label={isSale ? L('Customer', 'العميل') : L('Supplier', 'المورد')} required className="sm:col-span-2">
                  <div className="relative" onKeyDown={pickerKeys} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setPartyOpen(false); }}>
                    <GlassInput role="combobox" aria-expanded={partyOpen} aria-autocomplete="list" autoComplete="off"
                      placeholder={isSale ? L('Search by name, VAT number or phone, or type a new customer', 'ابحث بالاسم أو الرقم الضريبي أو الجوال، أو اكتب عميلاً جديداً') : L('Search by name, VAT number or phone, or type a new supplier', 'ابحث بالاسم أو الرقم الضريبي أو الجوال، أو اكتب مورداً جديداً')}
                      value={form[cfg.party] || ''} onFocus={() => setPartyOpen(true)}
                      onChange={e => { set({ [cfg.party]: e.target.value }); setPickedParty(null); setPartyOpen(true); }}
                    />
                    {/* One list, two sources: the editable master first, then SmartLife history. */}
                    {partyOpen && (masterMatches.length > 0 || partyMatches.length > 0 || parties === null || master.q !== partyText) && (
                      <div className={dropdown} role="listbox">
                        {masterMatches.length > 0 && <p role="presentation" className={sourceLabel}>{isSale ? L('Customer list', 'قائمة العملاء') : L('Supplier list', 'قائمة الموردين')}</p>}
                        {masterMatches.map(p => (
                          <button key={'m' + p.id} type="button" role="option" aria-selected="false" className={option} onMouseDown={e => e.preventDefault()} onClick={() => pickParty(p, 'master')}>
                            <span className="block font-medium">{clean(p.name) || '—'}</span>
                            <span className="block text-xs text-[color:var(--tx-3)]" dir="ltr">{[p.name_en && p.name_ar ? clean(p.name === p.name_en ? p.name_ar : p.name_en) : '', clean(p.vat_number), clean(p.phone)].filter(Boolean).join(' · ') || '—'}</span>
                          </button>
                        ))}
                        {master.q !== partyText && <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{isSale ? L('Searching the customer list…', 'جارٍ البحث في قائمة العملاء…') : L('Searching the supplier list…', 'جارٍ البحث في قائمة الموردين…')}</p>}
                        {partyMatches.length > 0 && <p role="presentation" className={sourceLabel}>{L('History from SmartLife', 'السجل من سمارت لايف')}</p>}
                        {partyMatches.map(p => (
                          <button key={'s' + p.id} type="button" role="option" aria-selected="false" className={option} onMouseDown={e => e.preventDefault()} onClick={() => pickParty(p, 'smartlife')}>
                            <span className="block font-medium">{partyLabel(p)}</span>
                            <span className="block text-xs text-[color:var(--tx-3)]" dir="ltr">{[clean(p.name) !== partyLabel(p) ? clean(p.name) : '', clean(p.vat_no), clean(p.phone)].filter(Boolean).join(' · ') || '—'}</span>
                          </button>
                        ))}
                        {parties === null && <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{L('Loading the SmartLife history…', 'جارٍ تحميل سجل سمارت لايف…')}</p>}
                      </div>
                    )}
                  </div>
                  <span className="mt-1 block text-xs text-[color:var(--tx-3)]">
                    {pickedParty
                      ? (pickedParty.source === 'master'
                        ? (isSale ? L('From the customer list. You can still correct the details below for this document.', 'من قائمة العملاء. يمكنك تصحيح التفاصيل أدناه لهذا المستند.') : L('From the supplier list. You can still correct the details below for this document.', 'من قائمة الموردين. يمكنك تصحيح التفاصيل أدناه لهذا المستند.'))
                        : L('From the SmartLife history. You can still correct the details below for this document.', 'من سجل سمارت لايف. يمكنك تصحيح التفاصيل أدناه لهذا المستند.'))
                      : (partyText && !knownInMaster && !knownInSmartLife && master.state === 'ready' && master.q === partyText && parties !== null ? L('Not in either list: it will be saved as typed on this document.', 'غير موجود في القائمتين: سيُحفظ كما كُتب في هذا المستند.') : '')}
                  </span>
                  {canAddParty && (
                    <span className="mt-2 flex flex-wrap items-center gap-2">
                      <GlassButton variant="secondary" size="sm" loading={savingParty} disabled={savingParty} onClick={saveNewParty}>{isSale ? L('Save as a new customer', 'حفظ كعميل جديد') : L('Save as a new supplier', 'حفظ كمورد جديد')}</GlassButton>
                      <span className="text-xs text-[color:var(--tx-3)]">{isSale
                        ? L('Adds this name with the VAT number, email and address below to the customer list. The invoice is not changed.', 'يضيف هذا الاسم مع الرقم الضريبي والبريد والعنوان أدناه إلى قائمة العملاء. لا تتغير الفاتورة.')
                        : L('Adds this name with the VAT number, email and address below to the supplier list. The invoice is not changed.', 'يضيف هذا الاسم مع الرقم الضريبي والبريد والعنوان أدناه إلى قائمة الموردين. لا تتغير الفاتورة.')}</span>
                    </span>
                  )}
                </GlassField>
                <GlassField label={L('VAT number', 'الرقم الضريبي')}>
                  <GlassInput dir="ltr" inputMode="numeric" value={form[cfg.vat] || ''} onChange={e => set({ [cfg.vat]: e.target.value })} />
                </GlassField>
                <GlassField label={L('Email', 'البريد الإلكتروني')}>
                  <GlassInput type="email" dir="ltr" value={form[cfg.email] || ''} onChange={e => set({ [cfg.email]: e.target.value })} />
                </GlassField>
                <GlassField label={L('Address', 'العنوان')} className="sm:col-span-2">
                  <GlassInput value={form[cfg.address] || ''} onChange={e => set({ [cfg.address]: e.target.value })} />
                </GlassField>
              </div>
              {isSale && clean(form.customer_vat_number) && (
                <div className="mt-4 rounded-lg border border-[color:var(--bd)] p-3">
                  <p className="text-xs text-[color:var(--tx-3)] mb-3">{L('Buyer national address: required by ZATCA for a standard (B2B) invoice to a VAT-registered buyer.', 'العنوان الوطني للمشتري: مطلوب من هيئة الزكاة والضريبة والجمارك للفاتورة الضريبية لمشترٍ مسجل في الضريبة.')}</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {BUYER_FIELDS.map(([key, en, ar, extra]) => (
                      <GlassField key={key} label={L(en, ar)}><GlassInput value={form[key] || ''} onChange={e => set({ [key]: e.target.value })} {...(extra || {})} /></GlassField>
                    ))}
                  </div>
                </div>
              )}
            </GlassCard>

            <GlassCard pad>
              <h2 className={heading}>{L('Document details', 'تفاصيل المستند')}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <GlassField label={isSale ? L('Invoice date', 'تاريخ الفاتورة') : L('Supplier invoice date', 'تاريخ فاتورة المورد')} required>
                  <GlassInput type="date" value={form[cfg.date] || ''} onChange={e => set({ [cfg.date]: e.target.value })} />
                </GlassField>
                <GlassField label={L('Payment terms', 'شروط الدفع')}>
                  <GlassSelect value="" onChange={e => { if (e.target.value !== '') set({ due_date: addDays(form[cfg.date] || today(), Number(e.target.value)) }); }} aria-label={L('Set the due date from payment terms', 'تحديد تاريخ الاستحقاق من شروط الدفع')}>
                    <option value="">{L('Set due date…', 'تحديد تاريخ الاستحقاق…')}</option>
                    {TERMS.map(d => <option key={d} value={d}>{d === 0 ? L('Due on the document date', 'مستحقة بتاريخ المستند') : L(`${d} days`, `${d} يوماً`)}</option>)}
                  </GlassSelect>
                </GlassField>
                <GlassField label={L('Due date', 'تاريخ الاستحقاق')}>
                  <GlassInput type="date" value={form.due_date || ''} onChange={e => set({ due_date: e.target.value })} />
                </GlassField>
                <GlassField label={L('Currency', 'العملة')}>
                  <GlassSelect value={form.currency || 'SAR'} onChange={e => set({ currency: e.target.value })}>
                    <option>SAR</option><option>USD</option><option>EUR</option><option>AED</option>
                  </GlassSelect>
                </GlassField>
                {isSale ? (
                  <GlassField label={L('Warehouse (stock issue)', 'المستودع (صرف مخزون)')} className="sm:col-span-1 lg:col-span-2">
                    <GlassSelect value={form.warehouse_id || ''} onChange={e => set({ warehouse_id: e.target.value })}>
                      <option value="">{L('None: service, or no stock movement', 'بدون: خدمة أو بلا حركة مخزون')}</option>
                      {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </GlassSelect>
                  </GlassField>
                ) : (
                  <>
                    <GlassField label={L('Destination', 'الوجهة')}>
                      <GlassSelect value={form.destination_type || ''} onChange={e => set({ destination_type: e.target.value })}>
                        {DESTINATIONS.filter(([v]) => !(fromPo && v === 'warehouse')).map(([v, en, ar]) => <option key={v} value={v}>{L(en, ar)}</option>)}
                      </GlassSelect>
                    </GlassField>
                    {form.destination_type === 'warehouse' && (
                      <GlassField label={L('Receiving warehouse', 'مستودع الاستلام')}>
                        <GlassSelect value={form.destination_warehouse_id || ''} onChange={e => set({ destination_warehouse_id: e.target.value })}>
                          <option value="">{L('Choose a warehouse', 'اختر مستودعاً')}</option>
                          {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                        </GlassSelect>
                      </GlassField>
                    )}
                    {form.destination_type === 'project' && (
                      <GlassField label={L('Project reference', 'مرجع المشروع')}><GlassInput dir="ltr" value={form.project_id || ''} onChange={e => set({ project_id: e.target.value })} placeholder="Project UUID" /></GlassField>
                    )}
                    {form.destination_type === 'asset' && (
                      <GlassField label={L('Asset category', 'فئة الأصل')}><GlassInput value={form.asset_category || ''} onChange={e => set({ asset_category: e.target.value })} placeholder={L('e.g. Equipment, Machinery, Vehicles', 'مثال: معدات، آلات، مركبات')} /></GlassField>
                    )}
                  </>
                )}
              </div>
            </GlassCard>

            <GlassCard pad>
              <div className="flex items-center justify-between mb-3">
                <h2 className={heading + ' !mb-0'}>{L('Items', 'البنود')}</h2>
                <GlassButton variant="secondary" size="sm" onClick={() => setLines(ls => [...ls, emptyLine()])}>{L('+ Add line', '+ إضافة بند')}</GlassButton>
              </div>
              <div className="hidden md:grid grid-cols-12 gap-2 text-xs text-[color:var(--tx-3)] mb-1" aria-hidden="true">
                <span className="col-span-4">{L('Item or description', 'الصنف أو الوصف')}</span><span className="col-span-1">{L('Qty', 'الكمية')}</span><span className="col-span-2">{L('Unit price', 'سعر الوحدة')}</span>
                <span className="col-span-1">{L('Disc %', 'خصم %')}</span><span className="col-span-1">{L('VAT %', 'ضريبة %')}</span><span className="col-span-2 text-end">{L('Line total', 'إجمالي البند')}</span>
              </div>
              <div className="space-y-3 md:space-y-2">
                {lines.map((l, i) => {
                  const res = itemResults[i];
                  const any = res && (res.catalogue.length || res.products.length || res.materials.length);
                  return (
                    <div key={i} className="grid grid-cols-6 md:grid-cols-12 gap-2 items-start rounded-lg border border-[color:var(--bd)] p-2 md:border-0 md:p-0">
                      <div className="col-span-6 md:col-span-4 relative">
                        <GlassInput autoComplete="off" aria-label={L(`Line ${i + 1} item or description`, `البند ${i + 1}: الصنف أو الوصف`)} placeholder={L('Search the catalogue or type a description', 'ابحث في الأصناف أو اكتب وصفاً')}
                          value={l.description} onChange={e => searchItems(i, e.target.value)} onBlur={() => setTimeout(() => setItemResults(m => ({ ...m, [i]: null })), 150)} />
                        {(l.inv_product_id || l.inv_material_id) && (stockTarget && !fromPo
                          ? <span className="text-[11px] text-[color:var(--pr)]">{L('Stock item: moves stock when posted', 'صنف مخزني: يحرك المخزون عند الترحيل')}</span>
                          : <span className="text-[11px] text-[color:var(--tx-3)]">{L('Stock item: this document does not move stock', 'صنف مخزني: هذا المستند لا يحرك المخزون')}</span>)}
                        {!l.inv_product_id && !l.inv_material_id && l.unit && <span className="text-[11px] text-[color:var(--tx-3)]">{L('Unit', 'الوحدة')}: {l.unit}</span>}
                        {any ? (
                          <div className={dropdown} role="listbox">
                            {res.products.map(p => <button key={'p' + p.id} type="button" role="option" aria-selected="false" className={option} onMouseDown={e => e.preventDefault()} onClick={() => pickItem(i, p, 'product')}>{p.name} <span className="text-xs text-[color:var(--tx-3)]">({p.sku || '—'}) · {L('stock item', 'صنف مخزني')}</span></button>)}
                            {res.materials.map(m => <button key={'m' + m.id} type="button" role="option" aria-selected="false" className={option} onMouseDown={e => e.preventDefault()} onClick={() => pickItem(i, m, 'material')}>{m.name} <span className="text-xs text-[color:var(--tx-3)]">({m.material_code || m.code || '—'}) · {L('material', 'مادة')}</span></button>)}
                            {res.catalogue.map(c => <button key={'c' + c.id} type="button" role="option" aria-selected="false" className={option} onMouseDown={e => e.preventDefault()} onClick={() => pickItem(i, c, 'catalogue')}>{c.name} <span className="text-xs text-[color:var(--tx-3)]" dir="ltr">({c.code || '—'})</span></button>)}
                          </div>
                        ) : null}
                      </div>
                      <div className="col-span-2 md:col-span-1"><GlassInput type="number" min="0" step="any" dir="ltr" aria-label={L(`Line ${i + 1} quantity`, `البند ${i + 1}: الكمية`)} placeholder={L('Qty', 'الكمية')} value={l.qty} onChange={e => updateLine(i, { qty: e.target.value })} /></div>
                      <div className="col-span-4 md:col-span-2"><GlassInput type="number" min="0" step="any" dir="ltr" aria-label={L(`Line ${i + 1} unit price`, `البند ${i + 1}: سعر الوحدة`)} placeholder={L('Unit price', 'سعر الوحدة')} value={l.unit_price} onChange={e => updateLine(i, { unit_price: e.target.value })} /></div>
                      <div className="col-span-2 md:col-span-1"><GlassInput type="number" min="0" max="100" step="any" dir="ltr" aria-label={L(`Line ${i + 1} discount percent`, `البند ${i + 1}: نسبة الخصم`)} placeholder={L('Disc %', 'خصم %')} value={l.discount_pct} onChange={e => updateLine(i, { discount_pct: e.target.value })} /></div>
                      <div className="col-span-2 md:col-span-1"><GlassInput type="number" min="0" step="any" dir="ltr" aria-label={L(`Line ${i + 1} VAT percent`, `البند ${i + 1}: نسبة الضريبة`)} placeholder={L('VAT %', 'ضريبة %')} value={l.tax_rate} onChange={e => updateLine(i, { tax_rate: e.target.value })} /></div>
                      <div className="col-span-2 md:col-span-2 flex items-center justify-end gap-2 min-h-[38px]">
                        <span className="text-sm font-medium text-[color:var(--tx)]" dir="ltr">{l.description || l.unit_price !== '' ? lineTotal(l) || '—' : '—'}</span>
                      </div>
                      <div className="col-span-6 md:col-span-1 flex md:justify-end">
                        <GlassButton variant="danger" size="sm" data-allow-without-delete-permission="true" disabled={lines.length <= 1} onClick={() => removeLine(i)} aria-label={L(`Remove line ${i + 1}`, `حذف البند ${i + 1}`)}>{L('Remove', 'حذف')}</GlassButton>
                      </div>
                    </div>
                  );
                })}
              </div>
              {preview.error && <p className="mt-3 text-sm text-[#e0574f]" role="alert">{preview.error}</p>}
            </GlassCard>

            <GlassCard pad>
              <h2 className={heading}>{L('Notes', 'ملاحظات')}</h2>
              <GlassTextarea rows={3} value={form.notes || ''} onChange={e => set({ notes: e.target.value })} placeholder={isSale ? L('Printed on the invoice (payment instructions, reference, delivery note…)', 'تُطبع على الفاتورة (تعليمات الدفع، المرجع، إشعار التسليم…)') : L('Internal note or the supplier invoice reference', 'ملاحظة داخلية أو مرجع فاتورة المورد')} />
              <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('Attachments, payments, printing and the PDF are on the document page, which opens after you save.', 'المرفقات والدفعات والطباعة وملف PDF في صفحة المستند التي تُفتح بعد الحفظ.')}</p>
            </GlassCard>
          </div>

          <div className="lg:sticky lg:top-4 space-y-4">
            <GlassCard pad>
              <h2 className={heading}>{L('Summary', 'الملخص')}</h2>
              {preview.totals ? (
                <dl className="space-y-2 text-sm" dir="ltr">
                  <div className="flex justify-between"><dt className="text-[color:var(--tx-3)]">{L('Subtotal', 'المجموع قبل الضريبة')}</dt><dd className="text-[color:var(--tx)]">{preview.totals.subtotal}</dd></div>
                  {Number(preview.totals.discount) > 0 && <div className="flex justify-between"><dt className="text-[color:var(--tx-3)]">{L('Discount (included above)', 'الخصم (مشمول أعلاه)')}</dt><dd className="text-[color:var(--tx)]">{preview.totals.discount}</dd></div>}
                  <div className="flex justify-between"><dt className="text-[color:var(--tx-3)]">{L('VAT', 'ضريبة القيمة المضافة')}</dt><dd className="text-[color:var(--tx)]">{preview.totals.tax}</dd></div>
                  <div className="flex justify-between border-t border-[color:var(--bd)] pt-2 text-base font-semibold"><dt className="text-[color:var(--tx)]">{L('Total', 'الإجمالي')} ({form.currency || 'SAR'})</dt><dd className="text-[color:var(--tx)]">{preview.totals.total}</dd></div>
                  <div className="flex justify-between"><dt className="text-[color:var(--tx-3)]">{L('Paid', 'المدفوع')}</dt><dd className="text-[color:var(--tx)]">0.00</dd></div>
                  <div className="flex justify-between"><dt className="text-[color:var(--tx-3)]">{L('Outstanding', 'المتبقي')}</dt><dd className="text-[color:var(--tx)]">{preview.totals.total}</dd></div>
                </dl>
              ) : <p className="text-sm text-[color:var(--tx-3)]">{L('Add a line to see the totals.', 'أضف بنداً لعرض الإجماليات.')}</p>}
              <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('Payment is separate from the invoice: an unpaid invoice is posted in full and collected later from its page, in one or several payments.', 'الدفع مستقل عن الفاتورة: تُرحَّل الفاتورة غير المدفوعة كاملة وتُحصَّل لاحقاً من صفحتها على دفعة أو عدة دفعات.')}</p>
            </GlassCard>

            <GlassCard pad>
              <div className="flex flex-col gap-2">
                {canPost && <GlassButton block disabled={!!saving || !canSave} loading={saving === 'post'} onClick={() => save(true)}>{L('Save and post', 'حفظ وترحيل')}</GlassButton>}
                <GlassButton block variant={canPost ? 'secondary' : 'primary'} disabled={!!saving || !canSave} loading={saving === 'draft'} onClick={() => save(false)}>{L('Save draft', 'حفظ كمسودة')}</GlassButton>
                <Link href={cfg.list} className="block text-center text-sm text-[color:var(--tx-3)] hover:underline py-2">{L('Cancel', 'إلغاء')}</Link>
              </div>
              {caps && !caps[cfg.cap] && (
                <p className="mt-3 text-xs text-[color:var(--tx-3)]">
                  {isSale
                    ? L('Posting sales invoices is switched off: this system is not yet onboarded with ZATCA for Phase 2 and the posting accounts are not approved. Drafts are saved and can be posted once that is done.', 'ترحيل فواتير المبيعات متوقف: لم يكتمل ربط هذا النظام مع هيئة الزكاة والضريبة والجمارك (المرحلة الثانية) ولم تُعتمد حسابات الترحيل. تُحفظ المسودات ويمكن ترحيلها بعد ذلك.')
                    : L('Posting purchase invoices is switched off until the posting accounts are approved in Settings › Accounting. Drafts are saved and can be posted once that is done.', 'ترحيل فواتير المشتريات متوقف حتى اعتماد حسابات الترحيل في الإعدادات › المحاسبة. تُحفظ المسودات ويمكن ترحيلها بعد ذلك.')}
                </p>
              )}
              {caps && caps[cfg.cap] && !perm.post && <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('Your role can save drafts; posting needs the Post permission.', 'صلاحيتك تسمح بحفظ المسودات؛ الترحيل يحتاج صلاحية الترحيل.')}</p>}
            </GlassCard>
          </div>
        </div>
      )}
    </div>
  );
}
