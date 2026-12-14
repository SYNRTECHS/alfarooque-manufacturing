'use client';

/* Full-page form for one customer or supplier of the editable master: add (no id) or edit (id). It writes through
   /api/customers and /api/suppliers (lib/partyMasterRoutes.js). The server validates and decides permissions; this
   page only shows what it answers:
     400 VALIDATION           the fields at fault are marked;
     409 POSSIBLE_DUPLICATE   the existing party is shown and the user may open it or save anyway;
     409 STALE                someone else saved the record meanwhile: nothing is overwritten, the user reloads.
   A user without Edit sees the same page read-only. */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { GlassButton, GlassInput, GlassSelect, GlassTextarea, GlassField, GlassCard, GlassBadge, toast } from '@/components/glass';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { PARTY_UI, FIELD_UI, CUSTOMER_TYPE_UI, FIELD_ERROR_UI, REQUEST_ERROR_UI } from '@/lib/partyMasterUi';

const ARABIC = /[؀-ۿ]/;

/* The stored party as form text. A row with one canonical name and no language columns (an older import, or a
   customer added in Projects) shows that name in the box of its language. */
function toForm(ui, party) {
  const form = Object.fromEntries(ui.fields.map(field => [field, party && party[field] != null ? String(party[field]) : '']));
  if (party && !form.name_en && !form.name_ar && party.name) form[ARABIC.test(party.name) ? 'name_ar' : 'name_en'] = party.name;
  if (!party && 'customer_type' in form) form.customer_type = 'other';
  return form;
}

async function send(url, method, body) {
  const res = await fetch(url, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const payload = await res.json().catch(() => null);
  return { ok: res.ok && !!payload, status: res.status, body: payload || {} };
}

export default function PartyMasterForm({ kind, id }) {
  const ui = PARTY_UI[kind];
  const router = useRouter();
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const T = pair => L(pair[0], pair[1]);
  const perm = useModulePermission(ui.module);

  const [party, setParty] = useState(null);               // the stored record when editing
  const [form, setForm] = useState(() => toForm(ui, null));
  const [loading, setLoading] = useState(!!id);
  const [loadError, setLoadError] = useState('');          // '', 'not_found' or 'failed'
  const [saving, setSaving] = useState(false);
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState('');
  const [duplicate, setDuplicate] = useState(null);        // { id, name, vat_number, status }
  const [stale, setStale] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    setLoading(true); setLoadError(''); setStale(false); setFormError(''); setFieldErrors({});
    try {
      const r = await send(`${ui.api}/${encodeURIComponent(id)}`, 'GET');
      if (!r.ok || !r.body.party) { setLoadError(r.status === 404 ? 'not_found' : 'failed'); return; }
      setParty(r.body.party); setForm(toForm(ui, r.body.party));
    } catch (_) { setLoadError('failed'); }
    finally { setLoading(false); }
  }, [id, ui]);
  useEffect(() => { load(); }, [load]);

  const editing = !!id;
  const inactive = !!party && party.status === 'inactive';
  const canSave = perm.loaded && (editing ? perm.edit : perm.add);
  const readOnly = perm.loaded && !canSave;
  function set(field, value) {
    setForm(f => ({ ...f, [field]: value }));
    setDuplicate(null);
    /* The mark on a field goes once the field is corrected; the server checks again on save. */
    setFieldErrors(errors => {
      const isName = field === 'name_en' || field === 'name_ar';
      if (!errors[field] && !(isName && errors.name)) return errors;
      const next = { ...errors };
      delete next[field];
      if (isName) delete next.name;
      return next;
    });
  }
  const requestError = body => (REQUEST_ERROR_UI[body.code] ? T(REQUEST_ERROR_UI[body.code]) : body.error || L('The request could not be completed.', 'تعذر إتمام الطلب.'));

  async function save(event, allowDuplicate = false) {
    if (event) event.preventDefault();
    if (saving || !canSave) return;
    if (!form.name_en.trim() && !form.name_ar.trim()) { setFieldErrors({ name: 'NAME_REQUIRED' }); setFormError(T(FIELD_ERROR_UI.NAME_REQUIRED)); return; }
    setSaving(true); setFormError(''); setFieldErrors({}); setDuplicate(null);
    try {
      const body = { ...form, ...(editing ? { updated_at: party.updated_at } : {}), ...(allowDuplicate ? { allow_duplicate: true } : {}) };
      const r = editing ? await send(`${ui.api}/${encodeURIComponent(id)}`, 'PATCH', body) : await send(ui.api, 'POST', body);
      if (r.ok) {
        toast(T(editing ? ui.updated : ui.created), 'success');
        router.push(ui.base);
        return;
      }
      if (r.body.code === 'VALIDATION' && r.body.fields) { setFieldErrors(r.body.fields); setFormError(T(REQUEST_ERROR_UI.VALIDATION)); }
      else if (r.body.code === 'POSSIBLE_DUPLICATE' && r.body.existing) setDuplicate(r.body.existing);
      else if (r.body.code === 'STALE') setStale(true);
      else setFormError(r.status === 403 ? L('Your role does not allow this change.', 'صلاحيتك لا تسمح بهذا التعديل.') : requestError(r.body));
    } catch (_) {
      setFormError(L('No answer from the server. It may or may not have been saved: check the list before you try again.', 'لم يصل رد من الخادم. قد يكون الحفظ تم أو لم يتم: راجع القائمة قبل المحاولة مرة أخرى.'));
    } finally { setSaving(false); }
  }

  async function changeStatus(activate) {
    if (saving || !party) return;
    if (!activate && !confirm(T(ui.confirmDeactivate))) return;
    setSaving(true); setFormError('');
    try {
      const r = activate
        ? await send(`${ui.api}/${encodeURIComponent(id)}?action=reactivate`, 'PATCH', { updated_at: party.updated_at })
        : await send(`${ui.api}/${encodeURIComponent(id)}?updated_at=${encodeURIComponent(party.updated_at)}`, 'DELETE');
      if (r.ok && r.body.party) { setParty(r.body.party); toast(T(activate ? ui.reactivated : ui.deactivated), 'success'); }
      else if (r.body.code === 'STALE') setStale(true);
      else setFormError(requestError(r.body));
    } catch (_) {
      setFormError(L('The server could not be reached. Nothing was changed; try again.', 'تعذر الوصول إلى الخادم. لم يتغير شيء؛ حاول مرة أخرى.'));
    } finally { setSaving(false); }
  }

  const title = !editing ? T(ui.newTitle) : readOnly ? T(ui.viewTitle) : T(ui.editTitle);
  const alertBox = 'rounded-xl border p-3 text-sm text-[color:var(--tx)]';
  const errorText = code => (code ? (FIELD_ERROR_UI[code] ? T(FIELD_ERROR_UI[code]) : T(FIELD_ERROR_UI.INVALID)) : '');

  function control(field) {
    const [en, ar, options] = FIELD_UI[field];
    const code = fieldErrors[field] || (field === 'name_en' ? fieldErrors.name : undefined);
    const describedBy = code ? `party-${field}-error` : undefined;
    const common = { id: `party-${field}`, value: form[field], disabled: readOnly || saving, 'aria-invalid': code ? true : undefined, 'aria-describedby': describedBy, onChange: e => set(field, e.target.value) };
    let input;
    if (options.select) {
      /* A customer added in Projects has no type: that is shown as "Not set", not as the first type in the list. */
      input = (
        <GlassSelect {...common}>
          {!form[field] && <option value="">{L('Not set', 'غير محدد')}</option>}
          {Object.entries(CUSTOMER_TYPE_UI).map(([value, pair]) => <option key={value} value={value}>{T(pair)}</option>)}
        </GlassSelect>
      );
    } else if (options.textarea) {
      input = <GlassTextarea {...common} rows={3} maxLength={options.maxLength} />;
    } else {
      input = <GlassInput {...common} type={options.type || 'text'} dir={options.dir} inputMode={options.inputMode} maxLength={options.maxLength} autoComplete="off" />;
    }
    return (
      <GlassField key={field} label={L(en, ar)} className={options.wide ? 'sm:col-span-2' : ''}>
        {input}
        {code && <span id={describedBy} role="alert" className="mt-1 block text-xs text-[#c2362f] dark:text-[#fca5a5]">{errorText(code)}</span>}
      </GlassField>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <Link href={ui.base} className="text-xs text-[color:var(--tx-3)] hover:underline">{T(ui.back)}</Link>
          <h1 className="break-words text-2xl font-bold text-[color:var(--tx)]">{title}</h1>
        </div>
        {party && <GlassBadge tone={inactive ? 'slate' : 'emerald'}>{inactive ? L('Inactive', 'موقوف') : L('Active', 'نشط')}</GlassBadge>}
      </div>

      {loading && <GlassCard pad><p role="status" className="text-sm text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</p></GlassCard>}

      {!loading && loadError && (
        <GlassCard pad>
          <p role="alert" className="text-sm text-[color:var(--tx)]">{loadError === 'not_found' ? T(ui.notFound) : T(ui.loadError)}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {loadError !== 'not_found' && <GlassButton variant="secondary" onClick={load}>{L('Retry', 'إعادة المحاولة')}</GlassButton>}
            <Link href={ui.base}><GlassButton variant="secondary">{L('Back to the list', 'العودة إلى القائمة')}</GlassButton></Link>
          </div>
        </GlassCard>
      )}

      {!loading && !loadError && (
        <form onSubmit={save} noValidate className="space-y-4">
          {stale && (
            <div role="alert" className={`${alertBox} border-amber-500/40 bg-amber-500/10`}>
              <p>{T(REQUEST_ERROR_UI.STALE)}</p>
              <GlassButton className="mt-2" variant="secondary" size="sm" onClick={load}>{L('Reload the record', 'إعادة تحميل السجل')}</GlassButton>
            </div>
          )}
          {duplicate && (
            <div role="alert" className={`${alertBox} border-amber-500/40 bg-amber-500/10`}>
              <p>{T(ui.duplicate)} <strong className="break-words">{duplicate.name}</strong>{duplicate.vat_number ? <> · <bdi dir="ltr">{duplicate.vat_number}</bdi></> : null}{duplicate.status === 'inactive' ? ` (${L('inactive', 'موقوف')})` : ''}</p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Link href={`${ui.base}/${duplicate.id}`}><GlassButton variant="secondary" size="sm">{L('Open the existing record', 'فتح السجل الموجود')}</GlassButton></Link>
                <GlassButton variant="secondary" size="sm" disabled={saving} onClick={() => save(null, true)}>{L('It is a different one: keep both', 'هذا سجل مختلف: احتفظ بالاثنين')}</GlassButton>
              </div>
            </div>
          )}
          {formError && <div role="alert" className={`${alertBox} border-red-500/40 bg-red-500/10`}>{formError}</div>}
          {readOnly && <div role="status" className={`${alertBox} border-[color:var(--bd)]`}>{L('You can view this record. Changing it needs the Edit permission.', 'يمكنك عرض هذا السجل. تعديله يتطلب صلاحية التعديل.')}</div>}

          <GlassCard pad>
            <p className="mb-4 text-xs text-[color:var(--tx-3)]">{L('Enter the name in English, in Arabic, or both. Everything else is optional and can be completed later.', 'أدخل الاسم بالإنجليزية أو بالعربية أو بكليهما. بقية الحقول اختيارية ويمكن إكمالها لاحقاً.')}</p>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">{ui.fields.map(control)}</div>
          </GlassCard>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {canSave && <GlassButton type="submit" loading={saving} disabled={saving || stale}>{L('Save', 'حفظ')}</GlassButton>}
              <Link href={ui.base} className="px-3 py-2 text-sm text-[color:var(--tx-3)] hover:underline">{canSave ? L('Cancel', 'إلغاء') : L('Back to the list', 'العودة إلى القائمة')}</Link>
            </div>
            {editing && party && perm.delete && (
              inactive
                ? <GlassButton variant="secondary" data-permission-action="delete" disabled={saving || stale} onClick={() => changeStatus(true)}>{L('Reactivate', 'إعادة التفعيل')}</GlassButton>
                : <GlassButton variant="danger" data-permission-action="delete" disabled={saving || stale} onClick={() => changeStatus(false)}>{L('Deactivate', 'إيقاف')}</GlassButton>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
