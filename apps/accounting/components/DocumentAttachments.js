'use client';

/* Attachments of one document: list, upload with progress, download, remove with confirmation. Self-contained: give it
   the document's attachments API and the permission module that guards it.
     native invoice    api="/api/invoices/<id>/attachments"                  moduleId="sales-invoices"
     native bill       api="/api/bills/<id>/attachments"                     moduleId="purchases"
     imported sale     api="/api/smartlife/sales-invoices/<id>/attachments"  moduleId="sales-invoices"  source="smartlife"
     imported purchase api="/api/smartlife/purchases/<id>/attachments"       moduleId="purchases"       source="smartlife"
   The server decides everything that matters (size, type against the file's bytes, permissions); the checks here only
   save a pointless upload. Files have no public address: every download goes through the signed-in API. Hidden in print. */

import { useCallback, useEffect, useRef, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';

const MAX_BYTES = 4 * 1024 * 1024;
const EXTENSIONS = ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'xlsx', 'docx', 'csv', 'txt'];
const ACCEPT = EXTENSIONS.map(e => `.${e}`).join(',');
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];

function size(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/* POST with upload progress (fetch cannot report it). Resolves { status, body }. */
function upload(url, form, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url);
    xhr.withCredentials = true;
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      let body = null;
      try { body = JSON.parse(xhr.responseText); } catch (_) { body = null; }
      resolve({ status: xhr.status, body });
    };
    xhr.onerror = () => reject(new Error('network'));
    xhr.onabort = () => reject(new Error('aborted'));
    xhr.send(form);
  });
}

export default function DocumentAttachments({ api, moduleId, source = 'native', className = '', bare = false }) {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(moduleId);
  const [state, setState] = useState({ loading: true, error: '', rows: [] });
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(null);          // { name, percent } while a file is uploading
  const [problems, setProblems] = useState([]);    // messages about files that were not attached
  const [confirming, setConfirming] = useState(null);
  const [working, setWorking] = useState(null);    // id being downloaded or removed
  const input = useRef(null);

  const load = useCallback(async () => {
    if (!api) return;
    try {
      const res = await fetch(api, { credentials: 'same-origin', cache: 'no-store' });
      const body = (res.headers.get('content-type') || '').includes('application/json') ? await res.json().catch(() => null) : null;
      if (!res.ok || !body) {
        const message = res.status === 403 ? L('You do not have permission to see the attachments of this document.', 'ليست لديك صلاحية عرض مرفقات هذا المستند.')
          : (body && body.error) || L('Attachments could not be loaded.', 'تعذر تحميل المرفقات.');
        setState({ loading: false, error: message, rows: [] });
        return;
      }
      setState({ loading: false, error: '', rows: body.attachments || [] });
    } catch (_) {
      setState({ loading: false, error: L('Attachments could not be loaded. Check the connection and try again.', 'تعذر تحميل المرفقات. تحقق من الاتصال وحاول مجدداً.'), rows: [] });
    }
  }, [api]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setState({ loading: true, error: '', rows: [] }); load(); }, [load]);

  /* Why a file cannot be attached, before sending it. Null when it can be sent. */
  function refusal(file) {
    const ext = (file.name.includes('.') ? file.name.split('.').pop() : '').toLowerCase();
    if (!EXTENSIONS.includes(ext)) return L('this file type is not allowed', 'نوع الملف غير مسموح');
    if (file.size === 0) return L('the file is empty', 'الملف فارغ');
    if (file.size > MAX_BYTES) return L(`larger than 4 MB (${size(file.size)})`, `أكبر من 4 ميغابايت (${size(file.size)})`);
    return null;
  }

  async function onFiles(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    if (!files.length || busy) return;
    const failed = [];
    let added = 0, already = 0;
    for (const file of files) {
      const reason = refusal(file);
      if (reason) { failed.push(`${file.name}: ${reason}`); continue; }
      setBusy({ name: file.name, percent: 0 });
      const form = new FormData();
      form.append('file', file, file.name);
      if (note.trim()) form.append('note', note.trim());
      try {
        const { status, body } = await upload(api, form, percent => setBusy({ name: file.name, percent }));
        if (status === 201) added++;
        else if (status === 200 && body && body.duplicate) already++;
        else failed.push(`${file.name}: ${(body && body.error) || (status === 413 ? L('larger than 4 MB', 'أكبر من 4 ميغابايت') : L(`the upload failed (HTTP ${status})`, `فشل الرفع (HTTP ${status})`))}`);
      } catch (_) {
        failed.push(`${file.name}: ${L('the connection was lost before the file was saved', 'انقطع الاتصال قبل حفظ الملف')}`);
      }
    }
    setBusy(null);
    setProblems(failed);
    if (added) { toast(added === 1 ? L('File attached', 'تم إرفاق الملف') : L(`${added} files attached`, `تم إرفاق ${added} ملفات`), 'success'); setNote(''); }
    if (already) toast(L('Already attached to this document: not stored twice.', 'الملف مرفق بهذا المستند مسبقاً ولم يُحفظ مرة ثانية.'), 'neutral');
    load();
  }

  async function download(row) {
    setWorking(row.id);
    try {
      const res = await fetch(`${api}/${row.id}`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) {
        const body = (res.headers.get('content-type') || '').includes('application/json') ? await res.json().catch(() => null) : null;
        throw new Error((body && body.error) || L('The file could not be downloaded.', 'تعذر تنزيل الملف.'));
      }
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url; link.download = row.file_name;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    } catch (e) { toast(e.message || L('The file could not be downloaded.', 'تعذر تنزيل الملف.'), 'error'); }
    finally { setWorking(null); }
  }

  async function remove(row) {
    setWorking(row.id);
    try {
      const res = await fetch(`${api}/${row.id}`, { method: 'DELETE', credentials: 'same-origin' });
      const body = (res.headers.get('content-type') || '').includes('application/json') ? await res.json().catch(() => null) : null;
      if (!res.ok) throw new Error((body && body.error) || L('The attachment could not be removed.', 'تعذر حذف المرفق.'));
      toast(L('Attachment removed', 'تم حذف المرفق'), 'success');
      setConfirming(null);
      load();
    } catch (e) { toast(e.message, 'error'); }
    finally { setWorking(null); }
  }

  const when = v => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString(lang === 'ar' ? 'ar-SA-u-nu-latn-ca-gregory' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }); };
  const Wrapper = bare ? 'section' : GlassCard;

  return (
    <Wrapper className={`print:hidden ${className}`} aria-label={L('Attachments', 'المرفقات')}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('Attachments', 'المرفقات')}{!state.loading && !state.error ? ` (${state.rows.length})` : ''}</h3>
          <p className="mt-1 text-xs text-[color:var(--tx-3)]">
            {L('PDF, PNG, JPEG, WEBP, XLSX, DOCX, CSV or text, up to 4 MB each. Files are private: only signed-in users with access to this document can open them.',
              'PDF أو PNG أو JPEG أو WEBP أو XLSX أو DOCX أو CSV أو نص، بحد أقصى 4 ميغابايت للملف. الملفات خاصة: لا يفتحها إلا مستخدم مسجّل له صلاحية على هذا المستند.')}
          </p>
        </div>
        {perm.edit && !state.error && (
          <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center">
            <GlassInput aria-label={L('Note for the files you attach (optional)', 'ملاحظة للملفات المرفقة (اختياري)')} placeholder={L('Note (optional)', 'ملاحظة (اختياري)')}
              value={note} maxLength={500} onChange={e => setNote(e.target.value)} disabled={!!busy} className="sm:w-56" />
            <input ref={input} type="file" multiple accept={ACCEPT} onChange={onFiles} className="sr-only" tabIndex={-1} aria-hidden="true" />
            <GlassButton onClick={() => input.current && input.current.click()} disabled={!!busy} loading={!!busy}>{busy ? L('Uploading…', 'جارٍ الرفع…') : L('Attach files', 'إرفاق ملفات')}</GlassButton>
          </div>
        )}
      </div>

      {busy && (
        <div className="mt-3" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-3 text-xs text-[color:var(--tx-3)]">
            <span className="min-w-0 truncate">{busy.name}</span><span dir="ltr">{busy.percent}%</span>
          </div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-[color:var(--bd-2)]" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={busy.percent} aria-label={L('Upload progress', 'تقدم الرفع')}>
            <div className="h-full rounded-full bg-cyan-500 transition-[width]" style={{ width: `${busy.percent}%` }} />
          </div>
        </div>
      )}

      {problems.length > 0 && (
        <div role="alert" className="mt-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
          <p className="font-medium">{L('Not attached:', 'لم يتم إرفاق:')}</p>
          <ul className="mt-1 list-disc space-y-0.5 ps-5">{problems.map((p, i) => <li key={i} className="break-words">{p}</li>)}</ul>
          <button type="button" className="mt-2 text-xs underline" onClick={() => setProblems([])}>{L('Dismiss', 'إخفاء')}</button>
        </div>
      )}

      <div className="mt-3">
        {state.loading && <p className="py-4 text-center text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p>}
        {!state.loading && state.error && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
            <span>{state.error}</span>
            <GlassButton size="sm" variant="secondary" onClick={() => { setState({ loading: true, error: '', rows: [] }); load(); }}>{L('Try again', 'إعادة المحاولة')}</GlassButton>
          </div>
        )}
        {!state.loading && !state.error && state.rows.length === 0 && (
          <p className="py-4 text-center text-sm text-[color:var(--tx-3)]">{L('No files are attached to this document.', 'لا توجد ملفات مرفقة بهذا المستند.')}</p>
        )}
        {!state.loading && !state.error && state.rows.length > 0 && (
          <ul className="divide-y divide-[color:var(--bd)]">
            {state.rows.map(row => (
              <li key={row.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="break-all text-sm font-medium text-[color:var(--tx)]" dir="auto">{row.file_name}</p>
                  <p className="mt-0.5 text-xs text-[color:var(--tx-3)]">
                    <span dir="ltr">{size(row.byte_size)}</span> · <span dir="ltr">{when(row.created_at)}</span> · {row.uploaded_by_name || L('Uploader not recorded', 'الرافع غير مسجل')}
                  </p>
                  {row.note && <p className="mt-0.5 text-xs text-[color:var(--tx-2)]" dir="auto">{row.note}</p>}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {confirming === row.id ? (
                    <>
                      <span className="text-xs text-[color:var(--tx-2)]">{L('Remove this file?', 'حذف هذا الملف؟')}</span>
                      <GlassButton size="sm" variant="danger" disabled={working === row.id} onClick={() => remove(row)}>{L('Remove', 'حذف')}</GlassButton>
                      <GlassButton size="sm" variant="secondary" disabled={working === row.id} onClick={() => setConfirming(null)}>{L('Keep', 'إبقاء')}</GlassButton>
                    </>
                  ) : (
                    <>
                      {IMAGE_TYPES.includes(row.content_type) && (
                        <a className="gbtn gbtn-secondary gbtn--sm" href={`${api}/${row.id}?inline=1`} target="_blank" rel="noopener noreferrer"
                          aria-label={L(`View ${row.file_name}`, `عرض ${row.file_name}`)}>{L('View', 'عرض')}</a>
                      )}
                      <GlassButton size="sm" variant="secondary" disabled={working === row.id} onClick={() => download(row)}
                        aria-label={L(`Download ${row.file_name}`, `تنزيل ${row.file_name}`)}>{L('Download', 'تنزيل')}</GlassButton>
                      {perm.delete && (
                        <GlassButton size="sm" variant="secondary" disabled={working === row.id} onClick={() => setConfirming(row.id)}
                          aria-label={L(`Remove ${row.file_name}`, `حذف ${row.file_name}`)}>{L('Remove', 'حذف')}</GlassButton>
                      )}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <p className="mt-3 rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">
        {source === 'smartlife'
          ? L('Files attached to this document in SmartLife are not here: SmartLife’s read access gives only a count of attachments, not the files, so they could not be exported. Add the historical files by hand.',
            'الملفات المرفقة بهذا المستند في SmartLife غير موجودة هنا: صلاحية القراءة في SmartLife تعطي عدد المرفقات فقط وليس الملفات نفسها، فلم يمكن تصديرها. أضف الملفات السابقة يدوياً.')
          : L('Only files attached here are listed. Files held in SmartLife could not be exported (its read access gives only a count of attachments), so historical files must be added by hand.',
            'تظهر هنا الملفات المرفقة في هذا النظام فقط. تعذر تصدير الملفات المحفوظة في SmartLife (صلاحية القراءة تعطي عدد المرفقات فقط)، لذلك تضاف الملفات السابقة يدوياً.')}
      </p>
    </Wrapper>
  );
}
