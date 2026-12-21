'use client';

/* One journal entry in full (acc_ledger_entry, v32), native or SmartLife-era: company header, number, type, branch,
   date/time, every line with its account (link to the statement), cost centre and description, totals, notes,
   attachments, status, who created / approved it, and the document behind it. Actions follow the permission on
   Journal Entries and the server decides again: copy (new draft), correct (reversal + corrected draft) and the voucher
   page for a native manual journal (its own reverse, attachments). SmartLife-era entries are read-only: copy and
   print only. Print, PDF and Excel go through lib/ledgerExport.js; the screen prints with the browser too. */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassTextarea, GlassTh, GlassTd, GlassSkeletonRows, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import { newIdempotencyKey } from '@/lib/documentActions';
import { INVOICE_COMPANY } from '@/lib/invoiceCompany';
import * as core from '@/lib/ledgerCore';
import { exportLedger } from '@/lib/ledgerExport';

const todayIso = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
const LINE_COLUMNS = [
  { key: 'account_code', en: 'Account no.', ar: 'رقم الحساب' }, { key: 'account_name', en: 'Account', ar: 'الحساب' },
  { key: 'cost_center', en: 'Cost centre', ar: 'مركز التكلفة' }, { key: 'description', en: 'Description', ar: 'البيان' },
  { key: 'debit', en: 'Debit', ar: 'مدين', money: true }, { key: 'credit', en: 'Credit', ar: 'دائن', money: true },
];

export default function LedgerEntryDetail({ src, entryKey }) {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const router = useRouter();
  const perm = useModulePermission('journals');
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState('');
  const [panel, setPanel] = useState('');
  const [reason, setReason] = useState('');
  const [date, setDate] = useState(todayIso());
  const [copyKey] = useState(() => newIdempotencyKey());

  const load = useCallback(async () => {
    setError(null);
    try { setData(await voucherRequest(`/api/journal-entries/ledger/${src}/${encodeURIComponent(entryKey)}`)); } catch (e) { setError(e); }
  }, [src, entryKey]);
  useEffect(() => { load(); }, [load]);

  if (error) return <GlassCard pad><p role="alert" className="text-sm">{errorText(error, lang)}</p><Link className="mt-3 inline-block text-sm text-[color:var(--pr)] hover:underline" href="/journal-entries">{L('Journal entries', 'قيود اليومية')}</Link></GlassCard>;
  if (!data) return <GlassCard><div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={6} /></div></GlassCard>;

  const e = data.entry; const v = data.voucher; const lines = data.lines || [];
  const readOnly = e.read_only;
  const docHref = core.documentHref(data.document);
  const journal = v && v.kind === 'journal';
  const name = l => (lang === 'ar' && l.account_name_ar) || l.account_name || l.source_account_name || '';
  const statusTone = { Posted: 'emerald', Reversed: 'amber', Unposted: 'slate' }[e.status] || 'neutral';
  const statusText = { Posted: L('Posted', 'مرحّل'), Reversed: L('Reversed', 'معكوس'), Unposted: L('Not posted', 'غير مرحّل') }[e.status] || e.status;

  async function act(action, body, headers) {
    setBusy(action);
    try {
      const r = await voucherRequest(`/api/journal-entries/ledger/${src}/${encodeURIComponent(entryKey)}`, 'POST', { action, ...body }, headers);
      if (action === 'copy') {
        toast(r.rounded ? L('Draft created. Amounts were rounded to two decimals: check it balances before posting.', 'أنشئت المسودة. قُرّبت المبالغ إلى منزلتين: تحقق من التوازن قبل الترحيل.') : L('Draft created.', 'أنشئت المسودة.'), r.rounded ? 'warning' : 'success');
        router.push(`/journal-entries/${r.voucher.id}`);
      } else if (action === 'correct') {
        toast(L('Reversed. The corrected draft is open.', 'تم العكس. المسودة المصححة مفتوحة.'), 'success');
        router.push(`/journal-entries/${r.draft.voucher.id}`);
      }
    } catch (err) { toast(errorText(err, lang), 'error'); } finally { setBusy(''); }
  }
  async function doExport(format) {
    setBusy(format);
    try {
      await exportLedger({ format, lang, title: `${L('Journal entry', 'قيد يومية')} ${e.entry_no || e.entry_key}`, fileName: `journal-${e.entry_no || e.entry_key}`,
        period: e.entry_date, columns: LINE_COLUMNS, orientation: 'portrait',
        rows: lines.map(l => ({ account_code: l.account_code, account_name: name(l), cost_center: [l.cost_center_number, l.cost_center_name].filter(Boolean).join(' '), description: l.description || '', debit: l.debit, credit: l.credit })),
        summary: [[L('Type', 'النوع'), core.kindLabel(e.entry_kind, lang)], [L('Reference', 'المرجع'), e.reference || '—'], [L('Status', 'الحالة'), statusText], [L('Description', 'البيان'), e.description || '—']],
        totalsRows: [{ label: L('Total', 'الإجمالي'), values: { debit: Number(e.total_debit), credit: Number(e.total_credit) } }],
        totals: [[L('Total debit', 'إجمالي المدين'), core.formatAmount(e.total_debit)], [L('Total credit', 'إجمالي الدائن'), core.formatAmount(e.total_credit)]] });
    } catch (err) { toast(err.message || L('Could not export.', 'تعذر التصدير.'), 'error'); } finally { setBusy(''); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div>
          <Link href="/journal-entries" className="text-xs text-[color:var(--tx-3)] hover:underline">‹ {L('Journal entries', 'قيود اليومية')}</Link>
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Journal entry', 'قيد يومية')} <span dir="ltr">{e.entry_no || e.entry_key}</span></h1>
            <GlassBadge tone={statusTone}>{statusText}</GlassBadge>
            {readOnly && <GlassBadge tone="slate">{L('Before the cutover — read only', 'قبل تاريخ التحول — للقراءة فقط')}</GlassBadge>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {perm.add && <GlassButton variant="secondary" loading={busy === 'copy'} disabled={!!busy} onClick={() => act('copy', {}, copyKey)}>{L('Copy as new draft', 'نسخ كمسودة جديدة')}</GlassButton>}
          {!readOnly && journal && v.status === 'Posted' && !v.is_reversal_entry && perm.reverse && <GlassButton variant="secondary" disabled={!!busy} aria-expanded={panel === 'correct'} onClick={() => setPanel(panel === 'correct' ? '' : 'correct')}>{L('Correct', 'تصحيح')}</GlassButton>}
          {!readOnly && v && <Link href={`/${{ journal: 'journal-entries', receipt: 'receipts', payment: 'payments', expense: 'expenses', transfer: 'banking/transfers' }[v.kind]}/${v.id}`}><GlassButton variant="secondary">{L('Open voucher', 'فتح السند')}</GlassButton></Link>}
          <GlassButton variant="secondary" onClick={() => window.print()}>{L('Print', 'طباعة')}</GlassButton>
          <GlassButton variant="secondary" loading={busy === 'pdf'} disabled={!!busy} onClick={() => doExport('pdf')}>PDF</GlassButton>
          <GlassButton variant="secondary" loading={busy === 'excel'} disabled={!!busy} onClick={() => doExport('excel')}>Excel</GlassButton>
        </div>
      </div>

      {e.counted === false && (
        <GlassCard pad role="status">
          <p className="text-sm text-[#a9660a]">{e.not_counted_reason === 'reversed_opening'
            ? L('This opening entry (or its reversal) is not in force: the two cancel each other and are not counted in any balance. It stays listed with its number.', 'هذا القيد الافتتاحي (أو عكسه) غير سارٍ: يلغي أحدهما الآخر ولا يُحتسبان في أي رصيد. يبقى مدرجاً برقمه.')
            : e.not_counted_reason === 'imported_after_cutover'
              ? L('This entry was made in the previous system on or after the cutover. It is not counted in any balance; enter it natively.', 'سُجّل هذا القيد في النظام السابق في تاريخ التحول أو بعده. لا يُحتسب في أي رصيد؛ أدخله في النظام.')
              : L('This entry is not posted and is not counted.', 'هذا القيد غير مرحّل ولا يُحتسب.')}</p>
        </GlassCard>
      )}
      {panel === 'correct' && (
        <GlassCard pad className="print:hidden">
          <p className="text-sm text-[color:var(--tx-2)]">{L('The entry is reversed on the date below and a new draft with the same lines opens for the corrected version. Nothing else changes until that draft is posted.', 'يُعكس القيد في التاريخ أدناه وتُفتح مسودة جديدة بنفس السطور للنسخة المصححة. لا يتغير شيء آخر حتى ترحيل المسودة.')}</p>
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-3 gap-3">
            <label className="block sm:col-span-2"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Reason (required)', 'السبب (مطلوب)')}</span><GlassTextarea rows={2} value={reason} onChange={x => setReason(x.target.value)} maxLength={500} /></label>
            <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Reversal date', 'تاريخ العكس')}</span><GlassInput type="date" value={date} onChange={x => setDate(x.target.value)} /></label>
          </div>
          <GlassButton className="mt-3" loading={busy === 'correct'} disabled={reason.trim().length < 5 || !!busy} onClick={() => act('correct', { reason, date, expected_version: v.version }, `correct-${v.id}-${v.version}`)}>{L('Reverse and open a corrected draft', 'عكس وفتح مسودة مصححة')}</GlassButton>
        </GlassCard>
      )}

      <GlassCard pad>
        <div className="flex flex-wrap items-start justify-between gap-4 border-b border-[color:var(--bd-2)] pb-3">
          <div className="flex items-center gap-3">
            <img src="/logo.png" alt="" className="h-12 w-auto" />
            <div>
              <p className="font-semibold text-[color:var(--tx)]">{lang === 'ar' ? INVOICE_COMPANY.name_ar : INVOICE_COMPANY.name_en}</p>
              <p className="text-xs text-[color:var(--tx-3)]">{L('VAT', 'الرقم الضريبي')}: <span dir="ltr">{INVOICE_COMPANY.vat_number}</span> · {L('CR', 'السجل التجاري')}: <span dir="ltr">{INVOICE_COMPANY.cr_number}</span></p>
            </div>
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
            <dt className="text-[color:var(--tx-3)]">{L('Number', 'الرقم')}</dt><dd dir="ltr" className="font-medium">{e.entry_no || e.entry_key}</dd>
            <dt className="text-[color:var(--tx-3)]">{L('Type', 'النوع')}</dt><dd>{core.kindLabel(e.entry_kind, lang)}</dd>
            <dt className="text-[color:var(--tx-3)]">{L('Date / time', 'التاريخ / الوقت')}</dt><dd dir="ltr">{e.entry_date}{e.entry_time ? ` ${String(e.entry_time).replace('T', ' ').slice(11, 16)}` : ''}</dd>
            <dt className="text-[color:var(--tx-3)]">{L('Branch / warehouse', 'الفرع / المستودع')}</dt><dd>{e.branch_name || e.branch_id || L('Not recorded', 'غير مسجل')}</dd>
            <dt className="text-[color:var(--tx-3)]">{L('Reference', 'المرجع')}</dt><dd dir="ltr">{e.reference || '—'}</dd>
            {e.fiscal_year && <><dt className="text-[color:var(--tx-3)]">{L('Fiscal year', 'السنة المالية')}</dt><dd>{e.fiscal_year}</dd></>}
          </dl>
        </div>
        {e.description && <p className="mt-3 text-sm text-[color:var(--tx-2)]">{e.description}</p>}

        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <caption className="sr-only">{L('Lines of the entry', 'سطور القيد')}</caption>
            <thead><tr>{LINE_COLUMNS.map(c => <GlassTh key={c.key} className={c.money ? 'text-end' : ''}>{lang === 'ar' ? c.ar : c.en}</GlassTh>)}</tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <GlassTd><Link href={core.statementHref(l.account_code, { to: e.entry_date })} dir="ltr" className="font-medium text-[color:var(--pr)] hover:underline">{l.account_code || '—'}</Link></GlassTd>
                  <GlassTd className="!whitespace-normal">{name(l)}{!l.account_id && <GlassBadge tone="amber" className="ms-1">{L('Not in the chart', 'خارج الدليل')}</GlassBadge>}</GlassTd>
                  <GlassTd>{[l.cost_center_number, l.cost_center_name].filter(Boolean).join(' ') || '—'}</GlassTd>
                  <GlassTd className="!whitespace-normal">{l.description || '—'}</GlassTd>
                  <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{core.formatAmount(l.debit, { blankZero: true })}</span></GlassTd>
                  <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{core.formatAmount(l.credit, { blankZero: true })}</span></GlassTd>
                </tr>
              ))}
            </tbody>
            <tfoot><tr className="border-t border-[color:var(--bd-2)] font-semibold">
              <GlassTd colSpan={4}>{L('Total', 'الإجمالي')}</GlassTd>
              <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{core.formatAmount(e.total_debit)}</span></GlassTd>
              <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{core.formatAmount(e.total_credit)}</span></GlassTd>
            </tr></tfoot>
          </table>
        </div>
        {core.toUnits(e.total_debit) !== core.toUnits(e.total_credit) && <p role="alert" className="mt-2 text-sm text-[#c2362f]">{L('Debit and credit differ as stored in the source.', 'المدين والدائن مختلفان كما هما في المصدر.')}</p>}

        <dl className="mt-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1 text-sm">
          <div><dt className="inline text-[color:var(--tx-3)]">{L('Created by', 'أنشأه')}: </dt><dd className="inline">{e.created_by || (v && v.created_by) || L('Not recorded', 'غير مسجل')}</dd></div>
          <div><dt className="inline text-[color:var(--tx-3)]">{L('Approved by', 'اعتمده')}: </dt><dd className="inline">{e.approved_by || (v && v.approval && v.approval.valid ? v.approval.approved_by_email : null) || L('Not approved', 'غير معتمد')}
            {v && v.approval && !v.approval.valid && <GlassBadge tone="amber" className="ms-1">{L('An earlier version was approved', 'اعتُمدت نسخة سابقة')}</GlassBadge>}</dd></div>
          {v && v.posted_by && <div><dt className="inline text-[color:var(--tx-3)]">{L('Posted by', 'رحّله')}: </dt><dd className="inline">{v.posted_by}</dd></div>}
          {v && v.is_reversal_entry && <div className="sm:col-span-2 lg:col-span-3"><dt className="inline text-[color:var(--tx-3)]">{L('Reversed by', 'عكسه')}: </dt><dd className="inline">{v.reversed_by || L('Not recorded', 'غير مسجل')}{v.reversal_reason ? ` — ${v.reversal_reason}` : ''}
            {v.original_approval && v.original_approval.valid && <span className="ms-2 text-xs text-[color:var(--tx-3)]">{L(`The original journal was approved by ${v.original_approval.approved_by_email || '—'}.`, `اعتمد القيد الأصلي ${v.original_approval.approved_by_email || '—'}.`)}</span>}</dd></div>}
          {e.modified_by && <div><dt className="inline text-[color:var(--tx-3)]">{L('Modified by', 'عدّله')}: </dt><dd className="inline">{e.modified_by}</dd></div>}
          <div><dt className="inline text-[color:var(--tx-3)]">{L('Created', 'تاريخ الإنشاء')}: </dt><dd className="inline" dir="ltr">{String(e.created_at || e.entry_time || '').replace('T', ' ').slice(0, 16) || '—'}</dd></div>
          <div><dt className="inline text-[color:var(--tx-3)]">{L('Modified', 'آخر تعديل')}: </dt><dd className="inline" dir="ltr">{String(e.updated_at || e.synced_at || '').replace('T', ' ').slice(0, 16) || '—'}</dd></div>
          {v && v.notes && <div className="sm:col-span-2 lg:col-span-3"><dt className="inline text-[color:var(--tx-3)]">{L('Notes', 'ملاحظات')}: </dt><dd className="inline">{v.notes}</dd></div>}
        </dl>

        <div className="mt-4 flex flex-wrap gap-3 text-sm print:hidden">
          {docHref && <Link href={docHref} className="text-[color:var(--pr)] hover:underline">{L('Source document', 'المستند المصدر')}{data.document.number ? ` ${data.document.number}` : ''}</Link>}
          {e.reverses_entry_key && <Link href={core.entryHref('native', e.reverses_entry_key)} className="text-[color:var(--pr)] hover:underline">{L('Reverses entry', 'يعكس القيد')}</Link>}
          {e.reversed_by_entry_key && <Link href={core.entryHref('native', e.reversed_by_entry_key)} className="text-[color:var(--pr)] hover:underline">{L('Reversal entry', 'قيد العكس')}</Link>}
        </div>

        <div className="mt-4 text-sm">
          <p className="font-medium text-[color:var(--tx)]">{L('Attachments', 'المرفقات')}</p>
          {v && v.attachments && v.attachments.length > 0 ? (
            <ul className="mt-1 space-y-1">{v.attachments.map(a => <li key={a.id}><a className="text-[color:var(--pr)] hover:underline" href={`/api/${{ journal: 'journal-entries', receipt: 'receipts', payment: 'payments', expense: 'expenses', transfer: 'banking/transfers' }[v.kind]}/${v.id}/attachments/${a.id}`}>{a.file_name}</a></li>)}</ul>
          ) : readOnly && e.source_files ? <p className="text-[color:var(--tx-3)]">{L(`${e.source_files} file(s) were attached before the cutover; they are kept in the document archive.`, `${e.source_files} ملف أُرفق قبل تاريخ التحول؛ محفوظة في أرشيف المستندات.`)}</p>
            : <p className="text-[color:var(--tx-3)]">{L('None.', 'لا يوجد.')}</p>}
        </div>
      </GlassCard>
    </div>
  );
}
