'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassSelect, GlassField, GlassBadge, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

/* Settings → Data import. Imports SmartLife's payment history from an authorised export: the payments report (one row
   per invoice allocation) and the receipt / payment voucher lists. Preview first; nothing is stored until Import.
   The rows are history: they add no journal entry and change no document total. */

const API = '/api/settings/imports/source-payments';
const MAX_BYTES = 4 * 1024 * 1024;
const REJECT_TEXT = {
  INVALID_ID: ['The row has no numeric id', 'السطر بلا رقم تعريف'],
  INVALID_TYPE: ['Type is not received, sent or returned', 'النوع ليس قبض أو صرف أو مرتجع'],
  INVALID_DATE: ['Date is not YYYY-MM-DD HH:MM', 'التاريخ ليس بصيغة YYYY-MM-DD HH:MM'],
  INVALID_AMOUNT: ['Amount is not a number', 'المبلغ ليس رقماً'],
  TWO_DOCUMENT_REFERENCES: ['Both a sale and a purchase reference', 'يحمل مرجع بيع ومرجع شراء معاً'],
  NO_DOCUMENT_REFERENCE: ['No sale or purchase reference', 'بلا مرجع بيع أو شراء'],
  DUPLICATE_IN_FILE: ['Same id appears earlier in the file', 'الرقم نفسه مكرر في الملف'],
  NOT_A_ROW: ['Not a row', 'ليس سطراً صالحاً'],
};
const money = v => (v === null || v === undefined || v === '' ? '—' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const when = v => (v ? String(v).slice(0, 16).replace('T', ' ') : '—');

async function call(body) {
  const res = await fetch(API, { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  const data = isJson ? await res.json().catch(() => ({})) : {};
  if (!res.ok) { const error = new Error(data.error || `Request failed (${res.status})`); error.data = data; error.status = res.status; throw error; }
  return data;
}

function Stat({ label, value, tone }) {
  const color = tone === 'bad' ? 'text-red-300' : tone === 'warn' ? 'text-amber-300' : tone === 'good' ? 'text-emerald-300' : 'text-[color:var(--tx)]';
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] px-3 py-2">
      <div className="text-xs text-[color:var(--tx-3)]">{label}</div>
      <div className={`mt-0.5 text-lg font-semibold tabular-nums ${color}`} dir="ltr">{value}</div>
    </div>
  );
}

export default function DataImportPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const fileInput = useRef(null);
  const [overview, setOverview] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [file, setFile] = useState(null);           // { name, content }
  const [voucherKind, setVoucherKind] = useState('');
  const [preview, setPreview] = useState(null);
  const [fileError, setFileError] = useState(null);
  const [busy, setBusy] = useState('');             // '', 'preview', 'import', 'relink'
  const [progress, setProgress] = useState(null);   // { processed, total }
  const [result, setResult] = useState(null);

  function load() {
    setLoadError('');
    call().then(setOverview).catch(e => setLoadError(e.status === 403 ? L('Only an administrator can import data.', 'استيراد البيانات متاح للمدير فقط.') : e.message));
  }
  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const [lineCheck, setLineCheck] = useState({ loading: true, error: '', data: null });
  useEffect(() => {
    fetch('/api/smartlife/reports/line-exceptions', { credentials: 'same-origin' })
      .then(async res => {
        const body = (res.headers.get('content-type') || '').includes('application/json') ? await res.json().catch(() => ({})) : {};
        if (!res.ok) throw new Error(body.error || 'failed');
        setLineCheck({ loading: false, error: '', data: body });
      })
      .catch(() => setLineCheck({ loading: false, error: 'failed', data: null }));
  }, []);
  const CAUSE = {
    header_discount: L('Order discount held only in the header', 'خصم على مستوى الفاتورة موجود في الرأس فقط'),
    rounding: L('Rounding in SmartLife', 'تقريب في SmartLife'),
    unexplained: L('Not explained', 'غير مفسَّر'),
    no_lines: L('No lines stored', 'لا توجد بنود مخزّنة'),
    no_header_total: L('No header total stored', 'لا يوجد إجمالي في الرأس'),
  };

  async function runPreview(next, kind) {
    setBusy('preview'); setPreview(null); setFileError(null); setResult(null); setProgress(null);
    try { setPreview(await call({ action: 'preview', file_name: next.name, content: next.content, voucher_kind: kind || undefined })); }
    catch (e) { setFileError({ message: e.message, ...(e.data || {}) }); }
    finally { setBusy(''); }
  }

  async function choose(event) {
    const picked = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!picked) return;
    if (picked.size > MAX_BYTES) { setFile(null); setPreview(null); setFileError({ message: L('The file is larger than 4 MB. Split the export by date range and import each part.', 'الملف أكبر من 4 ميغابايت. قسّم التصدير حسب الفترة واستورد كل جزء.') }); return; }
    const next = { name: picked.name, content: await picked.text() };
    setFile(next); setVoucherKind('');
    runPreview(next, '');
  }

  async function runImport() {
    if (!file || !preview) return;
    setBusy('import'); setResult(null);
    try {
      const started = await call({ action: 'start', file_name: file.name, content: file.content, voucher_kind: voucherKind || preview.voucher_kind || undefined });
      let processed = started.processed_rows; const total = started.total_rows;
      setProgress({ processed, total });
      while (processed < total) {
        const step = await call({ action: 'step', batch_id: started.batch_id });
        processed = step.processed_rows; setProgress({ processed, total });
        if (step.done) break;
      }
      const finished = await call({ action: 'finish', batch_id: started.batch_id });
      setResult(finished); setPreview(null); setFile(null);
      toast(L('Import finished', 'اكتمل الاستيراد'), 'success');
      load();
    } catch (e) {
      toast(e.message, 'error');
      setFileError({ message: L('The import stopped before it finished. Rows already stored are kept; choose the same file again to resume. ', 'توقف الاستيراد قبل اكتماله. الأسطر المخزّنة محفوظة؛ اختر الملف نفسه مرة أخرى للمتابعة. ') + e.message });
      load();
    } finally { setBusy(''); }
  }

  async function relink() {
    setBusy('relink');
    try { const r = await call({ action: 'relink' }); setOverview(o => ({ ...(o || {}), reconciliation: r.reconciliation })); toast(L('Links refreshed', 'تم تحديث الروابط'), 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusy(''); }
  }

  const rec = overview && overview.reconciliation;
  const docs = rec && rec.documents ? rec.documents : {};
  const needsKind = fileError && fileError.code === 'VOUCHER_KIND_REQUIRED';
  const running = (overview && overview.batches || []).find(b => b.status === 'running');

  return (
    <div className="space-y-6 max-w-5xl">
      <PageHeader
        title={L('Data import', 'استيراد البيانات')}
        description={L('SmartLife payment history: the payments report and the receipt and payment vouchers.', 'سجل مدفوعات SmartLife: تقرير الدفعات وسندات القبض والصرف.')}
        actions={<Link href="/settings"><GlassButton variant="secondary">{L('Settings', 'الإعدادات')}</GlassButton></Link>}
      />

      {loadError && (
        <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-[color:var(--tx)]">
          {loadError} <button type="button" className="underline" onClick={load}>{L('Retry', 'إعادة المحاولة')}</button>
        </div>
      )}

      <GlassCard>
        <h2 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('1. Choose an export', '1. اختر ملف التصدير')}</h2>
        <p className="mt-1 text-xs text-[color:var(--tx-3)]">
          {L('JSON or CSV, up to 4 MB. Payments need the columns id, date, amount, type and sale_ref or purchase_ref. Vouchers need bond_id, date and amount. Nothing is stored until you press Import. These rows are history only: they add no journal entry and change no invoice total.',
             'ملف JSON أو CSV حتى 4 ميغابايت. الدفعات تحتاج الأعمدة id و date و amount و type و sale_ref أو purchase_ref. السندات تحتاج bond_id و date و amount. لا يُخزَّن شيء قبل الضغط على «استيراد». هذه الأسطر سجل تاريخي فقط: لا تُنشئ قيداً ولا تغيّر إجمالي أي فاتورة.')}
        </p>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <input ref={fileInput} type="file" accept=".json,.csv,application/json,text/csv" className="sr-only" id="import-file" onChange={choose} />
          <GlassButton onClick={() => fileInput.current && fileInput.current.click()} disabled={!!busy}>{L('Choose file', 'اختر ملفاً')}</GlassButton>
          {file && <span className="text-sm text-[color:var(--tx-2)] break-all" dir="ltr">{file.name}</span>}
          {(needsKind || (preview && preview.kind === 'vouchers')) && (
            <GlassField label={L('Voucher type', 'نوع السند')}>
              <GlassSelect value={voucherKind || (preview && preview.voucher_kind) || ''} disabled={!!busy}
                onChange={e => { setVoucherKind(e.target.value); if (file && e.target.value) runPreview(file, e.target.value); }}>
                <option value="">{L('Choose…', 'اختر…')}</option>
                <option value="receipt">{L('Receipt vouchers (money in)', 'سندات قبض (وارد)')}</option>
                <option value="payment">{L('Payment vouchers (money out)', 'سندات صرف (صادر)')}</option>
              </GlassSelect>
            </GlassField>
          )}
        </div>
        {busy === 'preview' && <p className="mt-3 text-sm text-[color:var(--tx-3)]" role="status">{L('Checking the file…', 'جارٍ فحص الملف…')}</p>}
        {fileError && !needsKind && (
          <div role="alert" className="mt-4 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
            <p>{fileError.message}</p>
            {fileError.missing && <p className="mt-1 text-xs" dir="ltr">{L('Missing', 'ناقص')}: {fileError.missing.join(', ')}</p>}
            {fileError.columns && <p className="mt-1 text-xs break-all" dir="ltr">{L('Columns found', 'الأعمدة الموجودة')}: {fileError.columns.join(', ')}</p>}
          </div>
        )}
        {needsKind && <p className="mt-3 text-sm text-amber-300">{fileError.message}</p>}
        {running && !preview && busy !== 'import' && (
          <p className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-[color:var(--tx)]">
            {L(`An import of "${running.file_name || ''}" stopped at ${running.processed_rows} of ${running.total_rows} rows. Choose the same file to resume it.`,
               `توقف استيراد «${running.file_name || ''}» عند ${running.processed_rows} من ${running.total_rows} سطراً. اختر الملف نفسه للمتابعة.`)}
          </p>
        )}
      </GlassCard>

      {preview && (
        <GlassCard>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('2. Preview', '2. معاينة')}</h2>
            <GlassBadge tone="neutral">{preview.kind === 'payments' ? L('Payments report', 'تقرير الدفعات') : preview.voucher_kind === 'receipt' ? L('Receipt vouchers', 'سندات قبض') : L('Payment vouchers', 'سندات صرف')}</GlassBadge>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label={L('Rows in file', 'أسطر الملف')} value={preview.rows_in_file.toLocaleString('en-US')} />
            <Stat label={L('Valid', 'صالحة')} value={preview.valid.toLocaleString('en-US')} tone="good" />
            <Stat label={L('Rejected', 'مرفوضة')} value={preview.rejected.toLocaleString('en-US')} tone={preview.rejected ? 'bad' : undefined} />
            <Stat label={L('Total of valid rows', 'مجموع الأسطر الصالحة')} value={money(preview.amount_sum)} />
            <Stat label={L('New', 'جديدة')} value={preview.new.toLocaleString('en-US')} />
            <Stat label={L('Changed since last import', 'تغيّرت منذ آخر استيراد')} value={preview.changed.toLocaleString('en-US')} tone={preview.changed ? 'warn' : undefined} />
            <Stat label={L('Already stored, unchanged', 'مخزّنة دون تغيير')} value={preview.unchanged.toLocaleString('en-US')} />
            <Stat label={L('Stored before this file', 'المخزّن قبل هذا الملف')} value={preview.already_stored.toLocaleString('en-US')} />
          </div>
          {preview.declared_check && (
            <p className={`mt-3 text-xs ${preview.declared_check.rows_match && preview.declared_check.amount_match !== false ? 'text-emerald-300' : 'text-amber-300'}`}>
              {preview.declared_check.rows_match && preview.declared_check.amount_match !== false
                ? L('Row count and total match the figures recorded in the export.', 'عدد الأسطر والمجموع يطابقان ما سُجّل في ملف التصدير.')
                : L('Row count or total differs from the figures recorded in the export. Check that the file is complete.', 'عدد الأسطر أو المجموع يختلف عمّا سُجّل في ملف التصدير. تأكد من اكتمال الملف.')}
            </p>
          )}
          {preview.resume && (
            <p className="mt-3 text-xs text-amber-300">{L(`This file was partly imported before (${preview.resume.processed_rows} of ${preview.resume.total_rows} rows). Import continues from there.`, `سبق استيراد جزء من هذا الملف (${preview.resume.processed_rows} من ${preview.resume.total_rows} سطراً). سيُتابَع الاستيراد من هناك.`)}</p>
          )}
          {preview.changed > 0 && (
            <p className="mt-2 text-xs text-[color:var(--tx-3)] break-all">{L('Changed ids: ', 'الأرقام المتغيّرة: ')}<span dir="ltr">{preview.changed_ids.join(', ')}</span>{L('. The previous source values are kept.', '. تُحفظ القيم السابقة.')}</p>
          )}
          {preview.rejected > 0 && (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">{L('Rejected rows', 'الأسطر المرفوضة')}</caption>
                <thead><tr className="text-start text-xs text-[color:var(--tx-3)]"><th scope="col" className="px-2 py-1 text-start">{L('Row', 'السطر')}</th><th scope="col" className="px-2 py-1 text-start">{L('Id', 'الرقم')}</th><th scope="col" className="px-2 py-1 text-start">{L('Reason', 'السبب')}</th></tr></thead>
                <tbody>{preview.rejected_rows.map(r => (
                  <tr key={r.row_index} className="border-t border-white/10"><td className="px-2 py-1 tabular-nums" dir="ltr">{r.row_index + 1}</td><td className="px-2 py-1" dir="ltr">{r.id || '—'}</td>
                    <td className="px-2 py-1">{(REJECT_TEXT[r.error] || [r.error, r.error])[lang === 'ar' ? 1 : 0]}</td></tr>
                ))}</tbody>
              </table>
              {preview.rejected > preview.rejected_rows.length && <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L(`Showing the first ${preview.rejected_rows.length}.`, `تُعرض أول ${preview.rejected_rows.length}.`)}</p>}
            </div>
          )}
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <GlassButton onClick={runImport} disabled={!!busy || preview.valid === 0 || (preview.new === 0 && preview.changed === 0 && !preview.resume)}>
              {busy === 'import' ? L('Importing…', 'جارٍ الاستيراد…') : preview.resume ? L('Resume import', 'متابعة الاستيراد') : L(`Import ${preview.new + preview.changed} rows`, `استيراد ${preview.new + preview.changed} سطراً`)}
            </GlassButton>
            {preview.new === 0 && preview.changed === 0 && !preview.resume && <span className="text-sm text-[color:var(--tx-3)]">{L('Everything in this file is already stored.', 'كل ما في هذا الملف مخزّن مسبقاً.')}</span>}
          </div>
          {progress && (
            <div className="mt-3" role="status" aria-live="polite">
              <div className="h-2 w-full overflow-hidden rounded-full bg-white/10"><div className="h-full bg-cyan-400 transition-all" style={{ width: `${Math.round((progress.processed / Math.max(progress.total, 1)) * 100)}%` }} /></div>
              <p className="mt-1 text-xs text-[color:var(--tx-3)]" dir="ltr">{progress.processed.toLocaleString('en-US')} / {progress.total.toLocaleString('en-US')}</p>
            </div>
          )}
        </GlassCard>
      )}

      {result && result.batch && (
        <GlassCard>
          <h2 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('3. Import result', '3. نتيجة الاستيراد')}</h2>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label={L('Inserted', 'أُضيفت')} value={result.batch.inserted_rows.toLocaleString('en-US')} tone="good" />
            <Stat label={L('Updated', 'حُدّثت')} value={result.batch.updated_rows.toLocaleString('en-US')} tone={result.batch.updated_rows ? 'warn' : undefined} />
            <Stat label={L('Unchanged', 'دون تغيير')} value={result.batch.unchanged_rows.toLocaleString('en-US')} />
            <Stat label={L('Total in file', 'مجموع الملف')} value={money(result.batch.source_total)} />
          </div>
        </GlassCard>
      )}

      <GlassCard>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('Reconciliation', 'المطابقة')}</h2>
          <div className="flex flex-wrap gap-2">
            <Link href="/smartlife/payments"><GlassButton variant="secondary">{L('Open payment history', 'فتح سجل المدفوعات')}</GlassButton></Link>
            <GlassButton variant="secondary" onClick={relink} disabled={!!busy || !rec}>{busy === 'relink' ? L('Refreshing…', 'جارٍ التحديث…') : L('Refresh links', 'تحديث الروابط')}</GlassButton>
          </div>
        </div>
        {!rec && !loadError && <p className="mt-3 text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p>}
        {rec && rec.payments.rows === 0 && rec.vouchers.rows === 0 && <p className="mt-3 text-sm text-[color:var(--tx-3)]">{L('No payment history has been imported yet.', 'لم يُستورد سجل مدفوعات بعد.')}</p>}
        {rec && (rec.payments.rows > 0 || rec.vouchers.rows > 0) && (
          <div className="mt-3 space-y-4">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label={L('Payment rows', 'أسطر الدفعات')} value={rec.payments.rows.toLocaleString('en-US')} />
              <Stat label={L('Not linked to a document', 'غير مرتبطة بمستند')} value={rec.payments.without_document.toLocaleString('en-US')} tone={rec.payments.without_document ? 'warn' : 'good'} />
              <Stat label={L('Vouchers', 'السندات')} value={rec.vouchers.rows.toLocaleString('en-US')} />
              <Stat label={L('Vouchers with a ledger entry', 'سندات لها قيد في الدفتر')} value={`${rec.vouchers.with_ledger_entry.toLocaleString('en-US')} / ${rec.vouchers.rows.toLocaleString('en-US')}`} tone={rec.vouchers.without_ledger_entry ? 'warn' : 'good'} />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">{L('Document paid totals against payment history', 'مدفوع المستندات مقابل سجل المدفوعات')}</caption>
                <thead><tr className="text-xs text-[color:var(--tx-3)]">
                  <th scope="col" className="px-2 py-1 text-start">{L('Documents', 'المستندات')}</th><th scope="col" className="px-2 py-1 text-end">{L('Count', 'العدد')}</th>
                  <th scope="col" className="px-2 py-1 text-end">{L('Agree', 'متطابقة')}</th><th scope="col" className="px-2 py-1 text-end">{L('Differ', 'مختلفة')}</th>
                  <th scope="col" className="px-2 py-1 text-end">{L('Paid (documents)', 'المدفوع (المستندات)')}</th><th scope="col" className="px-2 py-1 text-end">{L('Payment history', 'سجل المدفوعات')}</th>
                  <th scope="col" className="px-2 py-1 text-end">{L('Difference', 'الفرق')}</th></tr></thead>
                <tbody>{[['invoice', L('Sales invoices', 'فواتير المبيعات')], ['bill', L('Purchase invoices', 'فواتير المشتريات')]].map(([key, label]) => docs[key] && (
                  <tr key={key} className="border-t border-white/10">
                    <th scope="row" className="px-2 py-1.5 text-start font-normal">{label}</th>
                    <td className="px-2 py-1.5 text-end tabular-nums" dir="ltr">{docs[key].documents.toLocaleString('en-US')}</td>
                    <td className="px-2 py-1.5 text-end tabular-nums text-emerald-300" dir="ltr">{docs[key].agree.toLocaleString('en-US')}</td>
                    <td className={`px-2 py-1.5 text-end tabular-nums ${docs[key].differ ? 'text-amber-300' : ''}`} dir="ltr">{docs[key].differ.toLocaleString('en-US')}</td>
                    <td className="px-2 py-1.5 text-end tabular-nums" dir="ltr">{money(docs[key].paid_total)}</td>
                    <td className="px-2 py-1.5 text-end tabular-nums" dir="ltr">{money(docs[key].history_total)}</td>
                    <td className="px-2 py-1.5 text-end tabular-nums" dir="ltr">{money(docs[key].difference)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
            <p className="text-xs text-[color:var(--tx-3)]">
              {L(`Ledger check: ${rec.vouchers.ledger_amount_agrees} vouchers move the same amount in the imported ledger, ${rec.vouchers.ledger_amount_differs} differ, ${rec.vouchers.without_ledger_entry} have no imported ledger entry yet. Differences are shown as they are; nothing is adjusted.`,
                 `فحص الدفتر: ${rec.vouchers.ledger_amount_agrees} سنداً بالمبلغ نفسه في الدفتر المستورد، ${rec.vouchers.ledger_amount_differs} مختلفة، و${rec.vouchers.without_ledger_entry} بلا قيد مستورد بعد. تُعرض الفروق كما هي دون أي تعديل.`)}
            </p>
            {rec.exceptions.length > 0 && (
              <div className="overflow-x-auto">
                <h3 className="mb-1 text-xs font-semibold text-[color:var(--tx-2)]">{L(`Exceptions for review (${rec.exceptions.length})`, `استثناءات للمراجعة (${rec.exceptions.length})`)}</h3>
                <table className="w-full text-sm">
                  <thead><tr className="text-xs text-[color:var(--tx-3)]">
                    <th scope="col" className="px-2 py-1 text-start">{L('Document', 'المستند')}</th><th scope="col" className="px-2 py-1 text-start">{L('Date', 'التاريخ')}</th>
                    <th scope="col" className="px-2 py-1 text-start">{L('Party', 'الطرف')}</th><th scope="col" className="px-2 py-1 text-end">{L('Paid', 'المدفوع')}</th>
                    <th scope="col" className="px-2 py-1 text-end">{L('History', 'السجل')}</th><th scope="col" className="px-2 py-1 text-end">{L('Difference', 'الفرق')}</th></tr></thead>
                  <tbody>{rec.exceptions.slice(0, 50).map(e => (
                    <tr key={`${e.doc_type}-${e.external_id}`} className="border-t border-white/10">
                      <td className="px-2 py-1" dir="ltr">{e.doc_type === 'invoice' ? L('Sale', 'بيع') : L('Purchase', 'شراء')} {e.reference} <span className="text-[color:var(--tx-4)]">#{e.external_id}</span></td>
                      <td className="px-2 py-1 tabular-nums" dir="ltr">{e.record_date || '—'}</td><td className="px-2 py-1">{e.party_name || '—'}</td>
                      <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{money(e.paid)}</td><td className="px-2 py-1 text-end tabular-nums" dir="ltr">{money(e.history)}</td>
                      <td className="px-2 py-1 text-end tabular-nums text-amber-300" dir="ltr">{money(e.difference)}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </GlassCard>

      <GlassCard>
        <h2 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('Imported documents: lines against header', 'المستندات المستوردة: البنود مقابل الرأس')}</h2>
        <p className="mt-1 text-xs text-[color:var(--tx-3)]">
          {L('Each imported sale and purchase: the grand total in its header against the sum of its lines, at SmartLife’s four decimals. The values are SmartLife’s own and are not corrected here.',
             'لكل بيع وشراء مستورد: الإجمالي في الرأس مقابل مجموع البنود بأربع خانات عشرية كما في SmartLife. القيم هي قيم SmartLife ولا تُصحَّح هنا.')}
        </p>
        {lineCheck.loading && <p className="mt-3 text-sm text-[color:var(--tx-3)]" role="status">{L('Loading…', 'جارٍ التحميل…')}</p>}
        {lineCheck.error && <p role="alert" className="mt-3 text-sm text-red-300">{L('The exception report could not be loaded.', 'تعذر تحميل تقرير الاستثناءات.')}</p>}
        {lineCheck.data && (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label={L('Documents', 'المستندات')} value={lineCheck.data.documents.toLocaleString('en-US')} />
              <Stat label={L('Lines equal header', 'البنود تساوي الرأس')} value={lineCheck.data.agree.toLocaleString('en-US')} tone="good" />
              <Stat label={L('For review', 'للمراجعة')} value={(lineCheck.data.documents - lineCheck.data.agree).toLocaleString('en-US')} tone={lineCheck.data.documents - lineCheck.data.agree ? 'warn' : 'good'} />
              <Stat label={L('Net difference', 'صافي الفرق')} value={Number(lineCheck.data.net_difference).toLocaleString('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 4 })} />
            </div>
            {lineCheck.data.exceptions.length > 0 && (
              <div className="max-h-96 overflow-auto">
                <table className="w-full min-w-[640px] text-sm">
                  <caption className="sr-only">{L('Documents whose lines do not add up to the header', 'مستندات لا تساوي بنودها الرأس')}</caption>
                  <thead><tr className="text-xs text-[color:var(--tx-3)]">
                    <th scope="col" className="px-2 py-1 text-start">{L('Document', 'المستند')}</th><th scope="col" className="px-2 py-1 text-start">{L('Date', 'التاريخ')}</th>
                    <th scope="col" className="px-2 py-1 text-end">{L('Header total', 'إجمالي الرأس')}</th><th scope="col" className="px-2 py-1 text-end">{L('Lines total', 'مجموع البنود')}</th>
                    <th scope="col" className="px-2 py-1 text-end">{L('Difference', 'الفرق')}</th><th scope="col" className="px-2 py-1 text-start">{L('Cause', 'السبب')}</th></tr></thead>
                  <tbody>{lineCheck.data.exceptions.map(e => (
                    <tr key={`${e.doc_type}-${e.external_id}`} className="border-t border-white/10">
                      <td className="px-2 py-1" dir="ltr">{e.doc_type === 'invoice' ? L('Sale', 'بيع') : L('Purchase', 'شراء')} {e.reference} <span className="text-[color:var(--tx-4)]">#{e.external_id}</span></td>
                      <td className="px-2 py-1 tabular-nums" dir="ltr">{e.record_date || '—'}</td>
                      <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{e.grand_total === null ? '—' : Number(e.grand_total).toFixed(4)}</td>
                      <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{Number(e.lines_total).toFixed(4)}</td>
                      <td className="px-2 py-1 text-end tabular-nums text-amber-300" dir="ltr">{e.difference === null ? '—' : Number(e.difference).toFixed(4)}</td>
                      <td className="px-2 py-1">{CAUSE[e.cause] || e.cause}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </GlassCard>

      <GlassCard>
        <h2 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('Past imports', 'عمليات الاستيراد السابقة')}</h2>
        {overview && overview.batches.length === 0 && <p className="mt-3 text-sm text-[color:var(--tx-3)]">{L('None yet.', 'لا يوجد بعد.')}</p>}
        {overview && overview.batches.length > 0 && (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-xs text-[color:var(--tx-3)]">
                <th scope="col" className="px-2 py-1 text-start">{L('Started', 'البدء')}</th><th scope="col" className="px-2 py-1 text-start">{L('File', 'الملف')}</th>
                <th scope="col" className="px-2 py-1 text-start">{L('Status', 'الحالة')}</th><th scope="col" className="px-2 py-1 text-end">{L('Rows', 'الأسطر')}</th>
                <th scope="col" className="px-2 py-1 text-end">{L('Inserted', 'أُضيفت')}</th><th scope="col" className="px-2 py-1 text-end">{L('Updated', 'حُدّثت')}</th>
                <th scope="col" className="px-2 py-1 text-end">{L('Unchanged', 'دون تغيير')}</th></tr></thead>
              <tbody>{overview.batches.map(b => (
                <tr key={b.id} className="border-t border-white/10">
                  <td className="px-2 py-1 tabular-nums" dir="ltr">{when(b.started_at)}</td><td className="px-2 py-1 break-all" dir="ltr">{b.file_name || '—'}</td>
                  <td className="px-2 py-1"><GlassBadge tone={b.status === 'completed' ? 'emerald' : b.status === 'running' ? 'amber' : 'red'}>
                    {b.status === 'completed' ? L('Completed', 'مكتمل') : b.status === 'running' ? L(`Stopped at ${b.processed_rows}`, `توقف عند ${b.processed_rows}`) : L('Failed', 'فشل')}</GlassBadge></td>
                  <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{b.total_rows.toLocaleString('en-US')}</td><td className="px-2 py-1 text-end tabular-nums" dir="ltr">{b.inserted_rows.toLocaleString('en-US')}</td>
                  <td className="px-2 py-1 text-end tabular-nums" dir="ltr">{b.updated_rows.toLocaleString('en-US')}</td><td className="px-2 py-1 text-end tabular-nums" dir="ltr">{b.unchanged_rows.toLocaleString('en-US')}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </GlassCard>
    </div>
  );
}
