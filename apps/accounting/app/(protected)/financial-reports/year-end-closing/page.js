'use client';

/* Year-end closing PREVIEW (migration v33, acc_fy_close_preview). It shows the one entry that would move every revenue
   and expense account's balance into the chosen equity account, and every reason the entry could not be approved yet.
   Nothing is written: approval (with chronological order, a closed-year posting lock, idempotency and audit) comes in
   a later release. */

import { useState } from 'react';
import PageHeader from '@/components/PageHeader';
import { GlassCard, GlassButton, GlassSelect, GlassField, GlassBadge, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { excludedNote } from '@/lib/ledgerReports';
import { useL, useDimensions, getJson, StateBox, Amount, currentYear } from '@/components/FinancialReportKit';

const REASONS = {
  YEAR_KEPT_IN_SMARTLIFE: ['This year is in the ledger imported from the previous system, which closed it through the next year\'s opening entry.', 'هذه السنة في الدفتر المستورد من النظام السابق، وقد أُقفلت بقيد افتتاح السنة التالية.'],
  UNVERIFIED_ENTRIES: ['Imported entries whose posting was never confirmed are left out.', 'قيود مستوردة لم يؤكد ترحيلها مستبعدة.'],
  LEDGER_NOT_BALANCED: ['The ledger of the year does not balance (debit ≠ credit).', 'دفتر السنة غير متوازن (المدين ≠ الدائن).'],
  LINES_NOT_REPRESENTED: ['Some ledger lines do not reach an account of the report.', 'بعض أسطر الدفتر لا تصل إلى حساب في التقرير.'],
  OPENING_ENTRY_MISSING: ['The year has no opening entry although earlier years exist.', 'لا يوجد قيد افتتاحي للسنة رغم وجود سنوات سابقة.'],
  EARLIER_YEAR_NOT_CLOSED: ['Revenue or expense accounts open the year with a balance: an earlier year is not closed.', 'حسابات إيرادات أو مصروفات تبدأ السنة برصيد: سنة سابقة غير مقفلة.'],
  UNCLASSIFIED_ACCOUNTS: ['Accounts with a balance have no statement section.', 'حسابات لها رصيد بلا تصنيف في القوائم.'],
  TYPE_SECTION_MISMATCH: ['Accounts under a revenue or expense heading have an asset, liability or equity type and are left out of the closing.', 'حسابات تحت عنوان إيرادات أو مصروفات نوعها أصل أو التزام أو حقوق ملكية، وهي مستبعدة من الإقفال.'],
  EXCLUDED_ENTRIES: ['Imported entries that are not posted are left out.', 'قيود مستوردة غير مرحّلة مستبعدة.'],
  NOTHING_TO_CLOSE: ['No revenue or expense account has a balance.', 'لا يوجد رصيد في حسابات الإيرادات والمصروفات.'],
};

export default function YearEndClosingPage() {
  const { lang } = useLanguage();
  const L = useL(lang);
  const { dims } = useDimensions();
  const [year, setYear] = useState(String(Number(currentYear()) - 1));
  const [equity, setEquity] = useState('');
  const [preview, setPreview] = useState({ phase: 'idle', data: null, error: '' });

  async function runPreview() {
    if (!equity) { toast(L('Choose the equity account first.', 'اختر حساب حقوق الملكية أولاً.'), 'amber'); return; }
    setPreview({ phase: 'loading', data: null, error: '' });
    try {
      const b = await getJson(`/api/financial-reports?${new URLSearchParams({ report: 'closing-preview', fiscal_year: year, equity_account: equity })}`);
      setPreview({ phase: 'ok', data: b.data, error: '' });
    } catch (e) { setPreview({ phase: 'error', data: null, error: e.message }); }
  }

  const years = (dims && dims.fiscal_years) || [];
  const d = preview.data;
  const excluded = d && excludedNote(d.excluded_entries, lang);
  return (
    <div className="space-y-4">
      <PageHeader title={L('Year-end closing (preview)', 'إقفال السنة المالية (معاينة)')}
        description={L('Preview the entry that would close revenue and expenses into equity. Nothing is posted here: closing approval comes in a later release.',
          'معاينة القيد الذي يقفل الإيرادات والمصروفات في حقوق الملكية. لا يُرحَّل شيء هنا: الموافقة على الإقفال في إصدار لاحق.')} />

      <div role="note" className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-3 text-sm">
        {L('Closing approval comes in a later release. This page only shows what the closing entry would be and why it could not be approved yet.',
          'الموافقة على الإقفال تأتي في إصدار لاحق. تعرض هذه الصفحة قيد الإقفال المتوقع وأسباب عدم إمكانية اعتماده بعد.')}
      </div>

      <GlassCard pad>
        <form onSubmit={e => { e.preventDefault(); runPreview(); }} className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
          <GlassField label={L('Fiscal year', 'السنة المالية')}>
            <GlassSelect value={year} onChange={e => { setYear(e.target.value); setPreview({ phase: 'idle', data: null, error: '' }); }}>
              {[...new Set([...years.map(y => y.year_start.slice(0, 4)), currentYear()])].sort().map(y => <option key={y} value={y}>{y}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Equity account that would receive the result', 'حساب حقوق الملكية الذي سيستقبل النتيجة')}>
            <GlassSelect value={equity} onChange={e => { setEquity(e.target.value); setPreview({ phase: 'idle', data: null, error: '' }); }}>
              <option value="">{L('Choose…', 'اختر…')}</option>
              {((dims && dims.equity_accounts) || []).map(a => <option key={a.account_code} value={a.account_code}>{a.account_code} {lang === 'ar' ? a.name_ar || a.name : a.name}</option>)}
            </GlassSelect>
          </GlassField>
          <div><GlassButton type="submit" loading={preview.phase === 'loading'}>{L('Preview', 'معاينة')}</GlassButton></div>
        </form>
      </GlassCard>

      {preview.phase !== 'idle' && (
        <GlassCard pad className="space-y-3">
          <StateBox phase={preview.phase} error={preview.error} lang={lang} onRetry={runPreview} />
          {d && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm">{L('Closing entry would be dated', 'قيد الإقفال سيكون بتاريخ')} <span dir="ltr">{d.year_end}</span> · {L('Result', 'النتيجة')} <Amount value={d.net_result} lang={lang} /></div>
                <GlassBadge tone={d.blockers.length ? 'amber' : 'neutral'}>{L('Preview only', 'معاينة فقط')}</GlassBadge>
              </div>
              {d.blockers.length > 0 && (
                <ul className="space-y-1" aria-label={L('Reasons it could not be approved yet', 'أسباب عدم إمكانية الاعتماد')}>
                  {d.blockers.map((b, i) => <li key={i} role="status" className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
                    {(REASONS[b.code] ? REASONS[b.code][lang === 'ar' ? 1 : 0] : b.code)}
                    {b.accounts ? ` (${b.accounts.join(', ')})` : ''}{b.difference != null ? ` ${b.difference}` : ''}</li>)}
                </ul>
              )}
              {excluded && <p className="text-xs text-[color:var(--tx-3)]">{excluded}</p>}
              <div className="overflow-x-auto rounded-xl border border-[color:var(--bd)]">
                <table className="w-full min-w-[560px] text-sm">
                  <caption className="sr-only">{L('Closing entry lines (preview)', 'أسطر قيد الإقفال (معاينة)')}</caption>
                  <thead className="bg-[color:var(--bg-2,#f8fafc)]"><tr>
                    <th scope="col" className="px-3 py-2 text-start">{L('Account No', 'رقم الحساب')}</th><th scope="col" className="px-3 py-2 text-start">{L('Name', 'الاسم')}</th>
                    <th scope="col" className="px-3 py-2 text-end">{L('Debit', 'مدين')}</th><th scope="col" className="px-3 py-2 text-end">{L('Credit', 'دائن')}</th></tr></thead>
                  <tbody>
                    {d.lines.map(l => <tr key={l.account_code} className={`border-t border-[color:var(--bd)] ${l.equity ? 'font-semibold' : ''}`}>
                      <td className="px-3 py-1.5 tabular-nums" dir="ltr">{l.account_code}</td><td className="px-3 py-1.5">{l.name}</td>
                      <td className="px-3 py-1.5 text-end tabular-nums"><Amount value={l.debit} lang={lang} /></td><td className="px-3 py-1.5 text-end tabular-nums"><Amount value={l.credit} lang={lang} /></td></tr>)}
                    <tr className="border-t border-[color:var(--bd)] font-semibold bg-[color:var(--bg-2,#f8fafc)]"><td className="px-3 py-1.5" colSpan={2}>{L('Total', 'الإجمالي')}</td>
                      <td className="px-3 py-1.5 text-end tabular-nums"><Amount value={d.total_debit} lang={lang} /></td><td className="px-3 py-1.5 text-end tabular-nums"><Amount value={d.total_credit} lang={lang} /></td></tr>
                  </tbody>
                </table>
              </div>
            </>
          )}
        </GlassCard>
      )}
    </div>
  );
}
