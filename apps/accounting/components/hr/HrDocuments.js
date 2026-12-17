'use client';

/* HR documents: the page /hr/documents (company and employee documents, expiry filter) and the Documents tab of an
   employee (employeeId set). Metadata first, then an optional file (stored in the database like the Accounting
   attachments: 4 MB, PDF / images / Office / text, checked by content). Archive keeps the row and the file.
   Identity documents (iqama, national ID, passport, visa, work permit) show their number and file only to users with
   ID access; the server enforces it. Button wording avoids "Add/Edit/Delete" so the page-level visibility helper
   (apps/shared/ModuleActionVisibility.js) does not judge them against the employee module on an employee page. */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassTextarea, GlassModal, GlassField, GlassBadge, toast } from '@/components/glass';
import ListToolbar from '@/components/ListToolbar';
import { useLanguage } from '@/lib/i18n';
import EmployeePicker from './EmployeePicker';
import { apiJson, newKey, useHrPermissions, HrLoading, HrError, HrNoAccess, DateText, enumLabel, pick, errorText, fieldErrorText, fieldErrorsOf, ENUMS, ID_DOC_TYPES, Restricted } from './hrUi';

function ExpiryBadge({ days, lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  if (days === null || days === undefined) return null;
  if (days < 0) return <GlassBadge tone="red">{L(`Expired ${-days} d ago`, `منتهية منذ ${-days} يوم`)}</GlassBadge>;
  if (days <= 30) return <GlassBadge tone="amber">{L(`${days} d left`, `متبقٍ ${days} يوم`)}</GlassBadge>;
  if (days <= 90) return <GlassBadge tone="cyan">{L(`${days} d left`, `متبقٍ ${days} يوم`)}</GlassBadge>;
  return null;
}

async function uploadFile(id, file) {
  const form = new FormData();
  form.append('file', file);
  let res;
  try { res = await fetch(`/api/hr/documents/${id}/file`, { method: 'POST', body: form, credentials: 'same-origin' }); } catch (_) {
    const e = new Error('network'); e.code = 'NETWORK'; throw e;
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(body.error || `HTTP ${res.status}`); e.code = body.code; e.status = res.status; throw e; }
  return body;
}

function DocumentModal({ lang, doc, employeeId, onClose, onSaved, canEdit, canUpload, showEmployee, idsAccess }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const creating = !doc;
  const [form, setForm] = useState(() => ({
    employee_id: doc ? doc.employee_id || '' : employeeId || '', employee_label: doc ? pick(lang, doc.employee_name, doc.employee_name_ar) : '',
    doc_type: doc ? doc.doc_type : 'iqama', title: doc ? doc.title : enumLabel('doc_type', 'iqama', lang), number: doc ? doc.number || '' : '',
    issue_date: doc ? doc.issue_date || '' : '', expiry_date: doc ? doc.expiry_date || '' : '', note: doc ? doc.note || '' : '',
  }));
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [key] = useState(newKey);
  const [titleTouched, setTitleTouched] = useState(!creating);
  const errors = fieldErrorsOf(error);
  const readOnly = !creating && !canEdit;
  const numberHidden = doc && doc.file_restricted;
  const set = (k, v) => setForm(x => ({ ...x, [k]: v }));

  async function save(e) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const body = { doc_type: form.doc_type, title: form.title, issue_date: form.issue_date, expiry_date: form.expiry_date, note: form.note };
      if (!numberHidden) body.number = form.number;
      if (showEmployee || creating) body.employee_id = form.employee_id || null;
      let saved;
      if (creating) saved = (await apiJson('/api/hr/documents', { method: 'POST', body: { ...body, idempotency_key: key } })).document;
      else saved = (await apiJson(`/api/hr/documents/${doc.id}`, { method: 'PATCH', body: { ...body, updated_at: doc.updated_at } })).document;
      if (file) {
        try { await uploadFile(saved.id, file); } catch (uploadError) {
          toast(L('The details were saved, but the file was not: ', 'تم حفظ البيانات ولم يُحفظ الملف: ') + errorText(uploadError, lang), 'error');
          onSaved(); return;
        }
      }
      toast(L('Document saved.', 'تم حفظ المستند.'), 'success');
      onSaved();
    } catch (err) { setError(err); } finally { setBusy(false); }
  }

  const err = k => errors[k] && <span role="alert" className="mt-1 block text-xs text-red-600 dark:text-red-300">{fieldErrorText(errors[k], lang)}</span>;
  return (
    <GlassModal title={creating ? L('Upload document', 'رفع مستند') : L('Document details', 'تفاصيل المستند')} onClose={onClose} wide>
      <form onSubmit={save} className="space-y-3">
        {error && !Object.keys(errors).length && <HrError lang={lang} error={error} />}
        {showEmployee && (
          <GlassField label={L('Employee (leave empty for a company document)', 'الموظف (اتركه فارغاً لمستند الشركة)')}>
            <EmployeePicker lang={lang} status="all" value={form.employee_id} label={form.employee_label} disabled={readOnly}
              onChange={r => setForm(x => ({ ...x, employee_id: r ? r.id : '', employee_label: r ? pick(lang, r.full_name, r.full_name_ar) : '' }))} />
            {err('employee_id')}
          </GlassField>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          <GlassField label={L('Type', 'النوع')} required>
            <GlassSelect value={form.doc_type} disabled={readOnly} onChange={e => { const t = e.target.value; setForm(x => ({ ...x, doc_type: t, title: titleTouched ? x.title : enumLabel('doc_type', t, lang) })); }}>
              {ENUMS.doc_type.map(t => <option key={t} value={t}>{enumLabel('doc_type', t, lang)}</option>)}
            </GlassSelect>{err('doc_type')}
          </GlassField>
          <GlassField label={L('Title', 'العنوان')} required>
            <GlassInput value={form.title} readOnly={readOnly} maxLength={200} onChange={e => { setTitleTouched(true); set('title', e.target.value); }} />{err('title')}
          </GlassField>
          <GlassField label={L('Number', 'الرقم')}>
            {numberHidden ? <Restricted lang={lang} /> : <GlassInput dir="ltr" value={form.number} readOnly={readOnly} maxLength={80} onChange={e => set('number', e.target.value)} />}{err('number')}
          </GlassField>
          <div className="grid grid-cols-2 gap-3">
            <GlassField label={L('Issue date', 'تاريخ الإصدار')}><GlassInput type="date" value={form.issue_date} readOnly={readOnly} onChange={e => set('issue_date', e.target.value)} />{err('issue_date')}</GlassField>
            <GlassField label={L('Expiry date', 'تاريخ الانتهاء')}><GlassInput type="date" value={form.expiry_date} readOnly={readOnly} onChange={e => set('expiry_date', e.target.value)} />{err('expiry_date')}</GlassField>
          </div>
        </div>
        <GlassField label={L('Note', 'ملاحظة')}><GlassTextarea rows={2} value={form.note} readOnly={readOnly} maxLength={500} onChange={e => set('note', e.target.value)} /></GlassField>
        {ID_DOC_TYPES.includes(form.doc_type) && !idsAccess && (
          <p className="text-xs text-[color:var(--tx-3)]">{L('Files of identity documents can be attached only by users with access to ID details.', 'لا يرفق ملفات مستندات الهوية إلا من لديه صلاحية بيانات الهوية.')}</p>
        )}
        {(creating || canUpload) && !(doc && doc.file_restricted) && !(ID_DOC_TYPES.includes(form.doc_type) && !idsAccess) && (
          <GlassField label={doc && doc.has_file ? L('Replace the file (optional, 4 MB at most)', 'استبدال الملف (اختياري، 4 ميجابايت كحد أقصى)') : L('File (optional, 4 MB at most)', 'الملف (اختياري، 4 ميجابايت كحد أقصى)')}>
            <input type="file" accept=".pdf,.png,.jpg,.jpeg,.webp,.xlsx,.docx,.csv,.txt" onChange={e => setFile(e.target.files && e.target.files[0] ? e.target.files[0] : null)}
              className="block w-full text-sm" aria-label={L('Choose a file', 'اختر ملفاً')} />
          </GlassField>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <GlassButton variant="secondary" onClick={onClose}>{L('Close', 'إغلاق')}</GlassButton>
          {!readOnly && <GlassButton type="submit" loading={busy}>{L('Save document', 'حفظ المستند')}</GlassButton>}
        </div>
      </form>
    </GlassModal>
  );
}

export default function HrDocuments({ employeeId, embedded, onPhoto, photoId, canSetPhoto }) {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perms = useHrPermissions();
  const [f, setF] = useState(() => {
    let expiry = '';
    if (!embedded && typeof window !== 'undefined') expiry = new URLSearchParams(window.location.search).get('expiry') || '';
    return { scope: 'all', type: '', expiry: ['expired', '30', '60', '90', 'none'].includes(expiry) ? expiry : '', q: '', former: false };
  });
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [modal, setModal] = useState(null);       // { doc } | { doc: null }
  const [busyId, setBusyId] = useState('');
  const seq = useRef(0);
  const pageSize = 25;

  useEffect(() => { const t = setTimeout(() => { setF(x => ({ ...x, q: search.trim() })); setPage(1); }, 300); return () => clearTimeout(t); }, [search]);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setError(null);
    const p = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (employeeId) p.set('employee', employeeId);
    else { if (f.scope !== 'all') p.set('scope', f.scope); if (!f.former) p.set('active_only', '1'); }
    if (f.type) p.set('type', f.type);
    if (f.expiry) p.set('expiry', f.expiry);
    if (f.q) p.set('q', f.q);
    try {
      const body = await apiJson(`/api/hr/documents?${p}`);
      if (mine === seq.current) setData(body);
    } catch (e) { if (mine === seq.current) setError(e); }
  }, [employeeId, f, page]);
  useEffect(() => { if (perms.loaded && perms.can('hr_documents', 'view')) load(); }, [load, perms.loaded]); // eslint-disable-line react-hooks/exhaustive-deps

  async function archive(doc) {
    if (!confirm(L(`Archive "${doc.title}"? It disappears from the lists; the record and its file are kept.`, `أرشفة "${doc.title}"؟ سيختفي من القوائم مع الاحتفاظ بالسجل والملف.`))) return;
    setBusyId(doc.id);
    try { await apiJson(`/api/hr/documents/${doc.id}`, { method: 'DELETE' }); toast(L('Document archived.', 'تمت أرشفة المستند.'), 'success'); }
    catch (e) { toast(errorText(e, lang), 'error'); }
    finally { setBusyId(''); load(); }
  }

  if (!perms.loaded) return <HrLoading lang={lang} />;
  if (perms.error) return <HrError lang={lang} error={{ code: 'UNAVAILABLE', message: 'Could not load your permissions.' }} onRetry={perms.reload} />;
  if (!perms.can('hr_documents', 'view')) return embedded ? null : <HrNoAccess lang={lang} what={L('HR documents', 'مستندات الموارد البشرية')} />;

  const rows = data ? data.rows : [];
  const total = data ? Number(data.total) || 0 : 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const canAdd = perms.can('hr_documents', 'add');
  const canEdit = perms.can('hr_documents', 'edit');
  const canDelete = perms.can('hr_documents', 'delete');
  const filtered = !!(f.type || f.expiry || f.q || f.scope !== 'all');

  return (
    <div className="space-y-4">
      {!embedded ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('HR documents', 'مستندات الموارد البشرية')}</h1>
            <p className="mt-1 max-w-2xl text-sm text-[color:var(--tx-3)]">{L('Company documents and employee documents (iqama, passport, contracts, certificates…) with their expiry dates.', 'مستندات الشركة ومستندات الموظفين (الإقامة، الجواز، العقود، الشهادات…) مع تواريخ انتهائها.')}</p>
          </div>
          {canAdd && <GlassButton onClick={() => setModal({ doc: null })}>{L('Upload document', 'رفع مستند')}</GlassButton>}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold">{L('Documents', 'المستندات')}</h2>
          {canAdd && <GlassButton size="sm" onClick={() => setModal({ doc: null })}>{L('Upload document', 'رفع مستند')}</GlassButton>}
        </div>
      )}

      <ListToolbar>
        {!embedded && <GlassInput type="search" placeholder={L('Search title, number or employee', 'ابحث بالعنوان أو الرقم أو الموظف')} aria-label={L('Search', 'بحث')} value={search} onChange={e => setSearch(e.target.value)} />}
        {!embedded && (
          <GlassSelect aria-label={L('Documents of', 'مستندات')} value={f.scope} onChange={e => { setF(x => ({ ...x, scope: e.target.value })); setPage(1); }}>
            <option value="all">{L('Company and employees', 'الشركة والموظفون')}</option>
            <option value="company">{L('Company only', 'الشركة فقط')}</option>
            <option value="employee">{L('Employees only', 'الموظفون فقط')}</option>
          </GlassSelect>
        )}
        <GlassSelect aria-label={L('Type', 'النوع')} value={f.type} onChange={e => { setF(x => ({ ...x, type: e.target.value })); setPage(1); }}>
          <option value="">{L('All types', 'كل الأنواع')}</option>
          {ENUMS.doc_type.map(t => <option key={t} value={t}>{enumLabel('doc_type', t, lang)}</option>)}
        </GlassSelect>
        <GlassSelect aria-label={L('Expiry', 'الانتهاء')} value={f.expiry} onChange={e => { setF(x => ({ ...x, expiry: e.target.value })); setPage(1); }}>
          <option value="">{L('Any expiry', 'أي تاريخ انتهاء')}</option>
          <option value="expired">{L('Expired', 'منتهية')}</option>
          <option value="30">{L('Expiring within 30 days', 'تنتهي خلال 30 يوماً')}</option>
          <option value="60">{L('Expiring within 60 days', 'تنتهي خلال 60 يوماً')}</option>
          <option value="90">{L('Expiring within 90 days', 'تنتهي خلال 90 يوماً')}</option>
          <option value="none">{L('No expiry date', 'بدون تاريخ انتهاء')}</option>
        </GlassSelect>
        {!embedded && (
          <label className="flex items-center gap-2 text-sm text-[color:var(--tx-2)]">
            <input type="checkbox" checked={f.former} onChange={e => { setF(x => ({ ...x, former: e.target.checked })); setPage(1); }} />
            {L('Include former employees', 'تضمين الموظفين السابقين')}
          </label>
        )}
      </ListToolbar>

      <HrError lang={lang} error={error} onRetry={load} />
      {(rows.length > 0 || !error) && (
        <GlassCard>
          {data === null && !error && <HrLoading lang={lang} />}
          {data && rows.length === 0 && <p className="px-4 py-10 text-center text-sm text-[color:var(--tx-3)]">{filtered ? L('No documents match these filters.', 'لا توجد مستندات تطابق هذه الفلاتر.') : L('No documents yet.', 'لا توجد مستندات بعد.')}</p>}
          {rows.length > 0 && (
            <ul className="divide-y divide-[color:var(--bd)]">
              {rows.map(doc => (
                <li key={doc.id} className="flex flex-wrap items-start justify-between gap-3 p-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="break-words font-medium text-[color:var(--tx)]">{doc.title}</span>
                      <GlassBadge tone="neutral">{enumLabel('doc_type', doc.doc_type, lang)}</GlassBadge>
                      <ExpiryBadge days={doc.days_to_expiry} lang={lang} />
                      {photoId === doc.id && <GlassBadge tone="violet">{L('Profile photo', 'الصورة الشخصية')}</GlassBadge>}
                    </div>
                    <dl className="mt-1.5 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs text-[color:var(--tx-3)] sm:grid-cols-[auto_1fr_auto_1fr]">
                      {!employeeId && <><dt>{L('Belongs to', 'يخص')}</dt><dd className="text-[color:var(--tx-2)]">{doc.employee_id
                        ? (perms.can('hr_employees', 'view') ? <Link className="underline" href={`/hr/employees/${doc.employee_id}`}>{pick(lang, doc.employee_name, doc.employee_name_ar)}</Link> : pick(lang, doc.employee_name, doc.employee_name_ar))
                        : L('Company', 'الشركة')}{doc.employee_status && doc.employee_status !== 'active' ? ` (${enumLabel('status', doc.employee_status, lang)})` : ''}</dd></>}
                      <dt>{L('Number', 'الرقم')}</dt><dd className="text-[color:var(--tx-2)]">{doc.file_restricted ? <Restricted lang={lang} /> : <bdi dir="ltr">{doc.number || '—'}</bdi>}</dd>
                      <dt>{L('Issued', 'الإصدار')}</dt><dd className="text-[color:var(--tx-2)]"><DateText value={doc.issue_date} /></dd>
                      <dt>{L('Expires', 'الانتهاء')}</dt><dd className="text-[color:var(--tx-2)]"><DateText value={doc.expiry_date} /></dd>
                      <dt>{L('File', 'الملف')}</dt><dd className="text-[color:var(--tx-2)]">{!doc.has_file ? L('No file', 'لا يوجد ملف') : doc.file_restricted ? <Restricted lang={lang} />
                        : <a className="underline" href={`/api/hr/documents/${doc.id}/file`}>{L('Download', 'تنزيل')} <bdi dir="ltr">{doc.file_name}</bdi></a>}</dd>
                    </dl>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <GlassButton variant="secondary" size="sm" onClick={() => setModal({ doc })} aria-label={`${L('Details', 'التفاصيل')} — ${doc.title}`}>{L('Details', 'التفاصيل')}</GlassButton>
                    {canSetPhoto && onPhoto && doc.has_file && ['image/png', 'image/jpeg', 'image/webp'].includes(doc.mime_type) && photoId !== doc.id && (
                      <GlassButton variant="secondary" size="sm" onClick={() => onPhoto(doc.id)}>{L('Use as photo', 'استخدام كصورة')}</GlassButton>
                    )}
                    {canDelete && <GlassButton variant="danger" size="sm" disabled={busyId === doc.id} onClick={() => archive(doc)} aria-label={`${L('Archive', 'أرشفة')} — ${doc.title}`}>{L('Archive', 'أرشفة')}</GlassButton>}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </GlassCard>
      )}

      {total > pageSize && (
        <div className="flex items-center justify-end gap-2 text-xs text-[color:var(--tx-3)]">
          <GlassButton variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage(p => p - 1)}>{L('Previous', 'السابق')}</GlassButton>
          <span>{L(`Page ${page} of ${pages} (${total})`, `صفحة ${page} من ${pages} (${total})`)}</span>
          <GlassButton variant="secondary" size="sm" disabled={page >= pages} onClick={() => setPage(p => p + 1)}>{L('Next', 'التالي')}</GlassButton>
        </div>
      )}

      {modal && <DocumentModal lang={lang} doc={modal.doc} employeeId={employeeId} showEmployee={!employeeId} canEdit={canEdit} canUpload={canEdit}
        idsAccess={perms.can('hr_employees', 'edit') || perms.can('hr_salary', 'view')}
        onClose={() => setModal(null)} onSaved={() => { setModal(null); load(); }} />}
    </div>
  );
}
