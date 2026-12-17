'use client';

/* Overview: what is in place and what is not, read from the database, and the native posting switches, which an
   administrator turns on here once their prerequisites are met (PostingSwitches, acc-schema-v28). */

import { GlassCard, GlassBadge, GlassButton } from '@/components/glass';
import { useLoad, LoadState, Notice, count, money, day, moment } from './shared';
import PostingSwitches from './PostingSwitches';

const KEY_LABEL = {
  sales: ['Sales', 'المبيعات'], output_vat: ['Output VAT', 'ضريبة المخرجات'], receivables: ['Receivables', 'الذمم المدينة'], purchases: ['Purchases', 'المشتريات'],
  input_vat: ['Input VAT', 'ضريبة المدخلات'], payables: ['Payables', 'الذمم الدائنة'], inventory: ['Inventory', 'المخزون'], cash: ['Cash', 'الصندوق'], bank: ['Bank', 'البنك'],
};

export default function OverviewTab({ lang, onOpen }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload } = useLoad('/status');
  const keys = list => (list || []).map(k => (KEY_LABEL[k] ? L(KEY_LABEL[k][0], KEY_LABEL[k][1]) : k)).join(L(', ', '، '));
  const badge = state => (state === 'done' ? <GlassBadge tone="emerald">{L('In place', 'مكتمل')}</GlassBadge>
    : state === 'warn' ? <GlassBadge tone="amber">{L('Needs attention', 'يحتاج مراجعة')}</GlassBadge>
      : <GlassBadge tone="neutral">{L('Not done', 'غير مكتمل')}</GlassBadge>);

  function describe(item) {
    switch (item.key) {
      case 'chart': return {
        title: L('Chart of accounts', 'دليل الحسابات'), tab: 'chart',
        lines: [
          item.imported ? L(`${count(item.imported)} of ${count(item.accounts)} accounts came from SmartLife.`, `${count(item.imported)} من ${count(item.accounts)} حساباً مصدرها SmartLife.`)
            : L(`Not imported. ${count(item.accounts)} accounts exist here; SmartLife has ${count(item.source_accounts)}.`, `لم يُستورد. يوجد هنا ${count(item.accounts)} حساباً؛ وفي SmartLife ${count(item.source_accounts)}.`),
          item.imported && item.not_in_chart > 0 ? L(`${count(item.not_in_chart)} SmartLife accounts are not here yet. Import again.`, `${count(item.not_in_chart)} حساباً في SmartLife غير موجودة هنا بعد. أعد الاستيراد.`) : null,
          item.without_type > 0 ? L(`${count(item.without_type)} accounts have no type. A type is never guessed; set it in the chart.`, `${count(item.without_type)} حساباً بلا نوع. النوع لا يُخمَّن؛ حدّده في الدليل.`) : null,
          item.without_type > 0 && item.suggested_certain !== undefined
            ? L(`Suggestions waiting for your decision: ${count(item.suggested_certain)} certain, ${count(item.suggested_review)} to review; ${count(item.no_evidence)} accounts have no evidence. None is applied until you accept it.`,
              `اقتراحات بانتظار قرارك: ${count(item.suggested_certain)} مؤكدة، ${count(item.suggested_review)} للمراجعة؛ و${count(item.no_evidence)} حساباً بلا دليل. لا يُطبَّق أي اقتراح حتى تقبله.`) : null,
        ] };
      case 'decisions': return {
        title: L('Open decisions', 'القرارات المفتوحة'), tab: 'decisions',
        lines: [
          item.count ? L(`${count(item.count)} business decision(s) are still open: ${item.open.map(decisionLabel).join(', ')}.`, `${count(item.count)} قرار ما زال مفتوحاً: ${item.open.map(decisionLabel).join('، ')}.`)
            : L('No business decision is open.', 'لا يوجد قرار مفتوح.'),
          item.count ? L('Each is listed with its evidence on the Decisions tab. The software takes none of them.', 'كل قرار معروض مع دليله في تبويب القرارات. البرنامج لا يتخذ أياً منها.') : null,
        ] };
      case 'posting_accounts': return {
        title: L('Posting accounts', 'حسابات الترحيل'), tab: 'posting',
        lines: [
          L(`${item.mapped} of ${item.total} mapped.`, `${item.mapped} من ${item.total} مربوطة.`),
          item.missing.length ? L(`Not mapped: ${keys(item.missing)}.`, `غير مربوطة: ${keys(item.missing)}.`) : null,
          item.unfit.length ? L(`The account no longer fits: ${keys(item.unfit)}.`, `الحساب لم يعد مناسباً: ${keys(item.unfit)}.`) : null,
        ] };
      case 'tax_codes': return {
        title: L('Tax codes', 'رموز الضريبة'), tab: 'tax',
        lines: [L(`${count(item.active)} active of ${count(item.total)}.`, `${count(item.active)} نشطة من ${count(item.total)}.`)] };
      case 'periods': return {
        title: L('Fiscal periods', 'الفترات المالية'), tab: 'periods',
        lines: [
          item.total ? L(`${count(item.total)} periods from ${day(item.first_day)} to ${day(item.last_day)}; ${count(item.closed)} closed.`, `${count(item.total)} فترة من ${day(item.first_day)} إلى ${day(item.last_day)}؛ المقفل منها ${count(item.closed)}.`)
            : L('No periods exist, so no date is locked.', 'لا توجد فترات، فلا يوجد تاريخ مقفل.'),
          item.today_closed ? L(`Today is inside the closed period ${item.today_closed}: nothing can be posted with today's date.`, `تاريخ اليوم داخل الفترة المقفلة ${item.today_closed}: لا يمكن الترحيل بتاريخ اليوم.`) : null,
          item.total && !item.cutover_period ? L('No period covers the cutover date.', 'لا توجد فترة تغطي تاريخ الانتقال.') : null,
        ] };
      case 'cutover': return {
        title: L('Cutover date', 'تاريخ الانتقال'), tab: 'opening',
        lines: [
          item.cutover_date ? L(`Books are kept here from ${item.cutover_date}.`, `تُمسك الدفاتر هنا اعتباراً من ${item.cutover_date}.`) : L('Not set.', 'غير محدد.'),
          item.problem === 'source_year_not_opened' ? L('SmartLife has no year-opening entry for that fiscal year, so no opening balance can be taken for this date.', 'لا يوجد في SmartLife قيد افتتاحي لتلك السنة المالية، فلا يمكن أخذ أرصدة افتتاحية لهذا التاريخ.') : null,
          item.problem === 'after_last_entry' ? L('This date is later than the SmartLife ledger copy reaches, so its balances may be incomplete.', 'هذا التاريخ أبعد مما تصل إليه نسخة دفتر SmartLife، فقد تكون أرصدته ناقصة.') : null,
        ] };
      case 'opening_balance': return {
        title: L('Opening balances', 'الأرصدة الافتتاحية'), tab: 'opening',
        lines: [
          item.posted ? L(`Posted as ${item.journal_number} for ${day(item.cutover_date)}: ${count(item.line_count)} lines, total ${money(item.total)} (${moment(item.posted_at)}).`,
            `مرحّلة بالقيد ${item.journal_number} لتاريخ ${day(item.cutover_date)}: ${count(item.line_count)} سطراً بإجمالي ${money(item.total)} (${moment(item.posted_at)}).`)
            : L('Not posted.', 'غير مرحّلة.'),
          item.reversals ? L(`Reversed ${count(item.reversals)} time(s) before.`, `عُكست ${count(item.reversals)} مرة من قبل.`) : null,
        ] };
      default: return {
        title: L('Native posting switches', 'مفاتيح الترحيل المحلي'), tab: null,
        lines: [
          L(`Purchase bill posting: ${item.native_bill_posting_enabled ? 'on' : 'off'}.`, `ترحيل فواتير المشتريات: ${item.native_bill_posting_enabled ? 'مفعّل' : 'متوقف'}.`),
          L(`Sales invoice issuing: ${item.native_invoice_issuing_enabled ? 'on' : 'off'}.`, `إصدار فواتير المبيعات: ${item.native_invoice_issuing_enabled ? 'مفعّل' : 'متوقف'}.`),
          L('Turn them on or off in Native posting switches above.', 'شغّلها أو أوقفها من مفاتيح الترحيل المحلي أعلاه.'),
        ] };
    }
  }

  const decisionLabel = key => ({
    account_types: L('account types', 'أنواع الحسابات'), posting_accounts: L('posting accounts', 'حسابات الترحيل'), cutover: L('cutover date', 'تاريخ الانتقال'),
    rounding: L('rounding account', 'حساب فرق التقريب'), drafts: L('SmartLife draft entries', 'القيود المسودة في SmartLife'),
  }[key] || key);
  const blockerText = b => ({
    POSTING_ACCOUNTS_MISSING: L(`These posting accounts are not mapped: ${keys(b.keys)}. A document cannot be posted without them.`, `حسابات الترحيل التالية غير مربوطة: ${keys(b.keys)}. لا يمكن ترحيل مستند بدونها.`),
    POSTING_ACCOUNTS_UNFIT: L(`These posting accounts point to an account that is inactive, a heading or of the wrong type: ${keys(b.keys)}.`, `حسابات الترحيل التالية مربوطة بحساب غير نشط أو رئيسي أو من نوع غير مناسب: ${keys(b.keys)}.`),
    BILL_POSTING_OFF: L('Purchase bill posting is switched off, so bills stay drafts.', 'ترحيل فواتير المشتريات متوقف، فتبقى الفواتير مسودات.'),
    INVOICE_ISSUING_OFF: L('Sales invoice issuing is switched off, so sales invoices stay drafts.', 'إصدار فواتير المبيعات متوقف، فتبقى فواتير المبيعات مسودات.'),
    TODAY_PERIOD_CLOSED: L(`The period ${b.period} is closed and contains today's date.`, `الفترة ${b.period} مقفلة وتتضمن تاريخ اليوم.`),
  }[b.code] || b.code);
  const gapText = g => ({
    CHART_NOT_IMPORTED: L('The chart of accounts has not been imported from SmartLife.', 'لم يُستورد دليل الحسابات من SmartLife.'),
    SOURCE_ACCOUNTS_NOT_IN_CHART: L(`${count(g.count)} SmartLife accounts are missing from the chart here.`, `${count(g.count)} حساباً من SmartLife غير موجودة في الدليل هنا.`),
    ACCOUNTS_WITHOUT_TYPE: L(`${count(g.count)} accounts have no type, so they cannot appear in a balance sheet or income statement.`, `${count(g.count)} حساباً بلا نوع، فلا تظهر في الميزانية أو قائمة الدخل.`),
    CUTOVER_NOT_SET: L('No cutover date is set.', 'لم يُحدَّد تاريخ الانتقال.'),
    OPENING_NOT_POSTED: L('The opening balances have not been posted, so the books here start from zero.', 'لم تُرحَّل الأرصدة الافتتاحية، فالدفاتر هنا تبدأ من الصفر.'),
    NATIVE_ENTRIES_BEFORE_CUTOVER: L(`${count(g.count)} entries posted here are dated before the cutover date.`, `${count(g.count)} قيداً مرحّلاً هنا بتاريخ يسبق تاريخ الانتقال.`),
    UNSANCTIONED_ENTRIES: L(`${count(g.count)} posted entries were not created by a posting function.`, `${count(g.count)} قيداً مرحّلاً لم يُنشأ عبر وظائف الترحيل.`),
    NO_PERIODS: L('No fiscal periods exist, so no month can be closed.', 'لا توجد فترات مالية، فلا يمكن إقفال أي شهر.'),
    CUTOVER_SOURCE_YEAR_NOT_OPENED: L(`The cutover date ${day(g.cutover_date)} is in a fiscal year SmartLife never opened, so no opening balance can be taken for it.`, `تاريخ الانتقال ${day(g.cutover_date)} يقع في سنة مالية لم يفتحها SmartLife، فلا يمكن أخذ أرصدة افتتاحية له.`),
    CUTOVER_AFTER_LAST_SOURCE_ENTRY: L(`The cutover date ${day(g.cutover_date)} is later than the SmartLife ledger copy reaches (${day(g.last_entry_date)}).`, `تاريخ الانتقال ${day(g.cutover_date)} أبعد مما تصل إليه نسخة دفتر SmartLife (${day(g.last_entry_date)}).`),
    ROUNDING_ACCOUNT_NOT_CHOSEN: L(`No account is recorded for the opening balance's rounding residual (for ${day(g.date)}: ${g.residual} once rounded to two decimals, ${g.difference} as stored).`, `لم يُسجَّل حساب لباقي تقريب الأرصدة الافتتاحية (لتاريخ ${day(g.date)}: ${g.residual} بعد التقريب إلى خانتين، ${g.difference} كما هو مخزَّن).`),
    SOURCE_UNPOSTED_ENTRIES: L(`SmartLife holds ${count(g.count)} unposted (draft) entries. They are left out of every balance; post or delete them there before the cutover.`, `في SmartLife ${count(g.count)} قيداً غير مرحّل (مسودة). لا تدخل في أي رصيد؛ رحّلها أو احذفها هناك قبل الانتقال.`),
  }[g.code] || g.code);

  return (
    <LoadState loading={loading && !data} error={!data ? error : null} lang={lang} onRetry={reload}>
      {data && (
        <div className="space-y-4">
          {error && <Notice tone="error">{L('Could not refresh. Showing the last loaded state.', 'تعذّر التحديث. يُعرض آخر ما تم تحميله.')}</Notice>}
          {data.decisions_unavailable && (
            <Notice tone="warn">{L('The open decisions cannot be read: the database does not have the setup-suggestions migration (v21) yet. The list below is therefore incomplete and must not be read as "nothing open".',
              'تعذّرت قراءة القرارات المفتوحة: قاعدة البيانات لا تحتوي بعد على ترحيل اقتراحات الإعداد (v21). القائمة أدناه غير مكتملة ولا تعني أنه «لا يوجد ما هو مفتوح».')}</Notice>
          )}
          <PostingSwitches lang={lang} onOpen={onOpen} onChanged={reload} />
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {data.checklist.map(item => {
              const d = describe(item);
              return (
                <GlassCard pad key={item.key}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold text-[color:var(--tx)]">{d.title}</h2>
                    {badge(item.state)}
                  </div>
                  <ul className="mt-2 space-y-1 text-sm text-[color:var(--tx-2)]">
                    {d.lines.filter(Boolean).map((line, i) => <li key={i}>{line}</li>)}
                  </ul>
                  {d.tab && <div className="mt-3"><GlassButton size="sm" variant="secondary" onClick={() => onOpen(d.tab)}>{L('Open', 'فتح')}</GlassButton></div>}
                </GlassCard>
              );
            })}
          </div>

          <GlassCard pad>
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('What stops a document from being posted here today', 'ما الذي يمنع ترحيل مستند هنا اليوم')}</h2>
            {data.posting_blockers.length === 0
              ? <p className="mt-2 text-sm text-[color:var(--tx-2)]">{L('Nothing. Bills and sales invoices can be posted.', 'لا شيء. يمكن ترحيل فواتير المشتريات والمبيعات.')}</p>
              : <ul className="mt-2 list-disc space-y-1 ps-5 text-sm text-[color:var(--tx-2)]">{data.posting_blockers.map((b, i) => <li key={i}>{blockerText(b)}</li>)}</ul>}
          </GlassCard>

          <GlassCard pad>
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Still open before the books fully live here', 'ما يزال مفتوحاً قبل أن تكتمل الدفاتر هنا')}</h2>
            {data.cutover_gaps.length === 0
              ? <p className="mt-2 text-sm text-[color:var(--tx-2)]">{L('Nothing is open.', 'لا يوجد ما هو مفتوح.')}</p>
              : <ul className="mt-2 list-disc space-y-1 ps-5 text-sm text-[color:var(--tx-2)]">{data.cutover_gaps.map((g, i) => <li key={i}>{gapText(g)}</li>)}</ul>}
            <p className="mt-3 text-xs text-[color:var(--tx-4)]">
              {L(`SmartLife ledger copy: ${count(data.source.entries)} entries, last dated ${day(data.source.last_entry_date)}, last synced ${moment(data.source.last_synced_at)}. Entries posted here: ${count(data.native.posted_entries)}.`,
                `نسخة دفتر SmartLife: ${count(data.source.entries)} قيداً، آخرها بتاريخ ${day(data.source.last_entry_date)}، آخر مزامنة ${moment(data.source.last_synced_at)}. القيود المرحّلة هنا: ${count(data.native.posted_entries)}.`)}
            </p>
          </GlassCard>
        </div>
      )}
    </LoadState>
  );
}
