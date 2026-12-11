'use client';

/* Decisions: only the business decisions that are still open, each with what is needed, the evidence computed from the
   data, and the control that settles it or the tab where it is settled. Nothing on this tab decides: it never sets
   the cutover date, never gives an account a type, never maps a posting account and never posts a journal.
   The figures come from the database (supabase/acc-schema-v21-setup-suggestions.sql, acc_setup_decisions). */

import { useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassField, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, Stat, TableWrap, AccountPicker, money, count, day, moment, errorText, accountName, keyLabel } from './shared';

const ENTRY_TYPE = {
  manual: ['Manual entry', 'قيد يدوي'], sales: ['Sales invoice', 'فاتورة مبيعات'], purchases: ['Purchase invoice', 'فاتورة مشتريات'], receipt: ['Payment voucher', 'سند صرف'],
  catch_receipt: ['Receipt voucher', 'سند قبض'], return_sales: ['Sales return', 'مرتجع مبيعات'], return_purchases: ['Purchase return', 'مرتجع مشتريات'], transfers: ['Transfer', 'تحويل'],
  open_dailymove: ['Year-opening entry', 'قيد افتتاحي'],
};

export default function DecisionsTab({ lang, onOpen }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload, setData } = useLoad('/decisions');
  const [whatIfDate, setWhatIfDate] = useState('');
  const [whatIf, setWhatIf] = useState(null);         // { loading } | { error } | { data }
  const [roundingChoice, setRoundingChoice] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);

  const open = (data && data.open) || [];
  const find = key => open.find(d => d.key === key);
  const roundingOpen = find('rounding');
  const chart = useLoad('/chart', { skip: !roundingOpen });
  const postable = ((chart.data && chart.data.accounts) || []).filter(a => a.is_active && a.is_postable);

  async function compute() {
    if (!whatIfDate) return;
    setWhatIf({ loading: true });
    try { setWhatIf({ data: await api(`/decisions?cutover=${encodeURIComponent(whatIfDate)}`) }); }
    catch (e) { setWhatIf({ error: e }); }
  }

  async function recordRounding() {
    setSaving(true); setSaveError(null);
    try {
      const next = await api('/decisions', { method: 'POST', body: { action: 'set_rounding_account', account_id: roundingChoice } });
      setData(next); setRoundingChoice('');
      toast(L('Rounding account recorded', 'تم تسجيل حساب فرق التقريب'), 'success');
    } catch (e) { setSaveError(e); }
    finally { setSaving(false); }
  }

  const blockerText = code => ({
    SOURCE_YEAR_NOT_OPENED: L('SmartLife has no year-opening entry for the fiscal year of that date, so there is no balance to take.', 'لا يوجد في SmartLife قيد افتتاحي للسنة المالية لذلك التاريخ، فلا رصيد يؤخذ.'),
    OPENING_UNMAPPED_ACCOUNTS: L('Some accounts with a balance have no usable account here.', 'بعض الحسابات ذات الأرصدة ليس لها حساب صالح هنا.'),
    OPENING_NOT_BALANCED: L('The balances do not agree exactly (see the rounding figures below).', 'الأرصدة غير متطابقة تماماً (انظر أرقام التقريب أدناه).'),
    NOTHING_TO_POST: L('There is no balance to bring forward for that date.', 'لا يوجد رصيد يُرحَّل لذلك التاريخ.'),
    NATIVE_ENTRIES_BEFORE_CUTOVER: L('Entries posted in this app are dated before that date.', 'توجد قيود مرحّلة في هذا التطبيق بتاريخ يسبق ذلك التاريخ.'),
    UNSANCTIONED_ENTRIES: L('Entries on or after that date were not created by a posting function.', 'توجد قيود بذلك التاريخ أو بعده لم تُنشأ عبر وظائف الترحيل.'),
    PERIOD_CLOSED: L('That date is inside a closed period.', 'ذلك التاريخ داخل فترة مقفلة.'),
    OPENING_ALREADY_POSTED: L('An opening balance already stands for another date.', 'توجد أرصدة افتتاحية مرحّلة لتاريخ آخر.'),
  }[code] || null);

  /* What a cutover on one date would carry and leave out: every figure is the database's, for that date. */
  function dateFigures(d) {
    const c = d.cutover, r = d.rounding, pl = c.profit_and_loss || {};
    const blockers = (c.blockers || []).map(blockerText).filter(Boolean);
    const untyped = Number(c.accounts_with_balance_without_type) || 0;
    return (
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label={L('Balances as of', 'الأرصدة كما في')} value={day(c.balance_date)} />
          <Stat label={L('Accounts carried', 'الحسابات المنقولة')} value={count(c.lines)} />
          <Stat label={L('Total debit', 'إجمالي المدين')} value={money(c.total_debit)} />
          <Stat label={L('Total credit', 'إجمالي الدائن')} value={money(c.total_credit)} />
        </div>
        <ul className="list-disc space-y-1 ps-5 text-sm text-[color:var(--tx-2)]">
          <li>{L(`Carries: SmartLife's own opening of the fiscal year that starts ${day(c.fiscal_year_start)} (${count(c.year_opening_entries)} entry) plus ${count(c.movement_entries)} posted entries up to ${day(c.balance_date)}.`,
            `ينقل: القيد الافتتاحي في SmartLife للسنة المالية التي تبدأ في ${day(c.fiscal_year_start)} (${count(c.year_opening_entries)} قيد) مع ${count(c.movement_entries)} قيداً مرحّلاً حتى ${day(c.balance_date)}.`)}</li>
          {untyped > 0
            ? <li>{L(`Profit and loss: ${count(untyped)} accounts with a balance have no type yet, so the year-to-date result carried cannot be stated. Set the account types first.`,
              `الأرباح والخسائر: ${count(untyped)} حساباً ذا رصيد بلا نوع بعد، فلا يمكن بيان نتيجة السنة حتى تاريخه المنقولة. حدّد أنواع الحسابات أولاً.`)}</li>
            : <li>{L(`Profit and loss is carried open, not closed: ${count(pl.revenue_accounts)} revenue accounts (net credit ${money(pl.revenue_net_credit)}) and ${count(pl.expense_accounts)} expense accounts (net debit ${money(pl.expense_net_debit)}); result for the year to that date ${money(pl.profit_carried)}.`,
              `تُنقل حسابات الأرباح والخسائر مفتوحة لا مقفلة: ${count(pl.revenue_accounts)} حساب إيرادات (صافي دائن ${money(pl.revenue_net_credit)}) و${count(pl.expense_accounts)} حساب مصروفات (صافي مدين ${money(pl.expense_net_debit)})؛ نتيجة السنة حتى ذلك التاريخ ${money(pl.profit_carried)}.`)}</li>}
          <li>{L(`Leaves out: ${count(c.source_entries_not_carried)} posted SmartLife entries dated ${day(c.evaluated_date)} or later, and ${count(c.drafts_left_out)} draft entries dated in that fiscal year before it. Drafts of earlier years are outside these balances as well; all drafts are listed under their own decision.`,
            `يستبعد: ${count(c.source_entries_not_carried)} قيداً مرحّلاً في SmartLife بتاريخ ${day(c.evaluated_date)} أو بعده، و${count(c.drafts_left_out)} قيداً مسودة في تلك السنة المالية قبله. مسودات السنوات السابقة خارج هذه الأرصدة كذلك؛ وجميع المسودات معروضة ضمن قرارها الخاص.`)}</li>
          <li>{L(`Rounding for that date: difference as stored ${r.difference_as_stored_text}; residual when every balance is rounded to two decimals ${r.residual_rounded_text}.`,
            `التقريب لذلك التاريخ: الفرق كما هو مخزَّن ${r.difference_as_stored_text}؛ الباقي عند تقريب كل رصيد إلى خانتين عشريتين ${r.residual_rounded_text}.`)}</li>
        </ul>
        {c.after_last_entry && (
          <Notice tone="warn">{L(`The ledger copy ends on ${day(c.last_entry_date)}, ${count(c.days_after_last_entry)} day(s) before the balance date. Anything recorded in SmartLife after the last synchronization is not in these balances.`,
            `نسخة الدفتر تنتهي في ${day(c.last_entry_date)}، أي قبل تاريخ الأرصدة بـ ${count(c.days_after_last_entry)} يوم. ما سُجّل في SmartLife بعد آخر مزامنة غير موجود في هذه الأرصدة.`)}</Notice>
        )}
        {blockers.length > 0 && (
          <Notice tone="warn">
            <p className="font-medium">{L('What would stop an opening balance for that date:', 'ما الذي يمنع ترحيل أرصدة افتتاحية لذلك التاريخ:')}</p>
            <ul className="mt-1 list-disc space-y-1 ps-5">{blockers.map((text, i) => <li key={i}>{text}</li>)}</ul>
          </Notice>
        )}
      </div>
    );
  }

  function cutoverCard(d) {
    const c = data.cutover;
    const options = c.options || [];
    const next = options.find(o => o.code === 'next_year_start'), inside = options.find(o => o.code === 'inside_synchronized_year');
    const stateText = {
      not_set: L('No cutover date is set.', 'لم يُحدَّد تاريخ الانتقال.'),
      source_year_not_opened: L(`The cutover date is set to ${day(d.configured_date)}, but SmartLife has no year-opening entry for that fiscal year, so no balance can be taken for it.`,
        `تاريخ الانتقال محدَّد على ${day(d.configured_date)}، لكن لا يوجد في SmartLife قيد افتتاحي لتلك السنة المالية، فلا يمكن أخذ أرصدة له.`),
      after_last_entry: L(`The cutover date is set to ${day(d.configured_date)}, but the ledger copy ends on ${day(d.last_entry_date)}: ${count(d.days_after_last_entry)} day(s) of SmartLife activity before the cutover may be missing from the balances.`,
        `تاريخ الانتقال محدَّد على ${day(d.configured_date)}، لكن نسخة الدفتر تنتهي في ${day(d.last_entry_date)}: قد تنقص الأرصدة حركة ${count(d.days_after_last_entry)} يوم في SmartLife قبل الانتقال.`),
    }[d.state];
    return (
      <GlassCard pad key="cutover">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Cutover date', 'تاريخ الانتقال')}</h2>
          <GlassBadge tone="amber">{L('Open', 'مفتوح')}</GlassBadge>
        </div>
        <p className="mt-2 text-sm text-[color:var(--tx-2)]">{stateText}</p>
        <p className="mt-1 text-xs text-[color:var(--tx-3)]">
          {L('Needed: the date from which the books are kept here. This page never sets it; it is set, with a reason, on the Cutover tab, and no balance is posted until an administrator confirms it there.',
            'المطلوب: التاريخ الذي تُمسك الدفاتر هنا اعتباراً منه. هذه الصفحة لا تحدّده أبداً؛ يُحدَّد مع ذكر السبب في تبويب الانتقال، ولا يُرحَّل أي رصيد حتى يؤكده المدير هناك.')}
        </p>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Stat label={L('Last entry in the ledger copy', 'آخر قيد في نسخة الدفتر')} value={day(c.last_entry_date)} />
          <Stat label={L('Last synchronized', 'آخر مزامنة')} value={moment(c.last_synced_at)} />
          <Stat label={L('SmartLife access ends', 'انتهاء الوصول إلى SmartLife')} value={day(data.source_access_ends)} />
        </div>
        {d.configured_date && c.evaluated_date === d.configured_date && (
          <div className="mt-3">
            <p className="mb-2 text-sm font-medium text-[color:var(--tx)]">{L(`For the date that is set (${day(d.configured_date)})`, `للتاريخ المحدَّد (${day(d.configured_date)})`)}</p>
            {dateFigures(data)}
          </div>
        )}

        {options.length === 0 ? (
          <div className="mt-3"><Notice tone="warn">{L('The ledger copy holds no entries, so no option can be described.', 'نسخة الدفتر لا تحتوي قيوداً، فلا يمكن وصف أي خيار.')}</Notice></div>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="rounded-xl border border-[color:var(--bd-2)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[color:var(--tx)]">{L('Option A: first day of the next fiscal year', 'الخيار أ: أول يوم في السنة المالية التالية')} <span dir="ltr" className="tabular-nums">({day(next.date)})</span></h3>
                {next.obtainable ? <GlassBadge tone={next.source_year_opened ? 'emerald' : 'neutral'}>{next.source_year_opened ? L('Available', 'متاح') : L('Needs SmartLife year-end close', 'يحتاج إقفال السنة في SmartLife')}</GlassBadge>
                  : <GlassBadge tone="red">{L('Cannot be obtained', 'غير ممكن')}</GlassBadge>}
              </div>
              <ul className="mt-2 list-disc space-y-1 ps-5 text-sm text-[color:var(--tx-2)]">
                <li>{L(`Needs: SmartLife's own year-end close of the year ending ${day(next.source_year_end)}, which creates its year-opening entry for ${day(next.date)}. That entry does not exist in the ledger copy today.`,
                  `يحتاج: إقفال SmartLife نفسه للسنة المنتهية في ${day(next.source_year_end)}، وهو ما ينشئ قيده الافتتاحي لتاريخ ${day(next.date)}. هذا القيد غير موجود في نسخة الدفتر اليوم.`)}</li>
                {!next.obtainable && <li className="font-medium">{L(`SmartLife access ends on ${day(next.source_access_ends)}, before that year can be closed there. This option will not become available.`,
                  `ينتهي الوصول إلى SmartLife في ${day(next.source_access_ends)}، قبل إمكان إقفال تلك السنة فيه. هذا الخيار لن يصبح متاحاً.`)}</li>}
                <li>{L('Would carry: closed balance-sheet balances; profit and loss already closed by SmartLife.', 'ينقل: أرصدة الميزانية بعد الإقفال؛ والأرباح والخسائر مقفلة من SmartLife.')}</li>
                <li>{L('Would leave out: nothing of the year.', 'يستبعد: لا شيء من السنة.')}</li>
              </ul>
            </div>
            <div className="rounded-xl border border-[color:var(--bd-2)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[color:var(--tx)]">{L('Option B: a date inside the synchronized year', 'الخيار ب: تاريخ داخل السنة المتزامنة')}</h3>
                {inside.obtainable ? <GlassBadge tone="emerald">{L('Available', 'متاح')}</GlassBadge> : <GlassBadge tone="red">{L('Cannot be obtained', 'غير ممكن')}</GlassBadge>}
              </div>
              <ul className="mt-2 list-disc space-y-1 ps-5 text-sm text-[color:var(--tx-2)]">
                <li>{L(`Any date after ${day(inside.earliest_date)} up to ${day(inside.latest_date)}, the day after the last synchronized entry. A later date would take balances the ledger copy does not hold.`,
                  `أي تاريخ بعد ${day(inside.earliest_date)} وحتى ${day(inside.latest_date)}، وهو اليوم التالي لآخر قيد متزامن. التاريخ الأبعد يأخذ أرصدة لا تحتويها نسخة الدفتر.`)}</li>
                <li>{L('Carries: SmartLife\'s opening of that year plus every posted entry before the cutover date. Revenue and expense accounts come across with their year-to-date balances; the year is not closed by software.',
                  'ينقل: القيد الافتتاحي لتلك السنة في SmartLife مع كل قيد مرحّل قبل تاريخ الانتقال. تنتقل حسابات الإيرادات والمصروفات بأرصدتها منذ بداية السنة؛ ولا يُقفل البرنامج السنة.')}</li>
                <li>{L('Leaves out: SmartLife entries dated on or after the cutover date (they must be entered here), and every draft entry.', 'يستبعد: قيود SmartLife بتاريخ الانتقال أو بعده (تُدخل هنا)، وكل القيود المسودة.')}</li>
                {!inside.obtainable && <li className="font-medium">{L('SmartLife has no year-opening entry for that year, so its balances cannot be taken.', 'لا يوجد في SmartLife قيد افتتاحي لتلك السنة، فلا يمكن أخذ أرصدتها.')}</li>}
              </ul>
            </div>
          </div>
        )}

        <div className="mt-4 border-t border-[color:var(--bd)] pt-3">
          <h3 className="text-sm font-semibold text-[color:var(--tx)]">{L('See what a date would carry', 'اعرف ما ينقله تاريخ معيّن')}</h3>
          <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('A calculation only. It sets nothing.', 'حساب فقط. لا يحدّد شيئاً.')}</p>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <GlassField label={L('Date', 'التاريخ')} className="w-full sm:w-52">
              <GlassInput type="date" dir="ltr" value={whatIfDate} onChange={e => setWhatIfDate(e.target.value)} />
            </GlassField>
            <GlassButton variant="secondary" disabled={!whatIfDate || (whatIf && whatIf.loading)} loading={!!(whatIf && whatIf.loading)} onClick={compute}>{L('Compute', 'احسب')}</GlassButton>
          </div>
          {whatIf && whatIf.error && <div className="mt-3"><Notice tone="error">{errorText(whatIf.error, lang)}</Notice></div>}
          {whatIf && whatIf.data && (
            <div className="mt-3">
              <p className="mb-2 text-sm font-medium text-[color:var(--tx)]">{L(`If the cutover date were ${day(whatIf.data.cutover.evaluated_date)}`, `لو كان تاريخ الانتقال ${day(whatIf.data.cutover.evaluated_date)}`)}</p>
              {dateFigures(whatIf.data)}
            </div>
          )}
        </div>
        <div className="mt-3"><GlassButton size="sm" variant="secondary" onClick={() => onOpen('opening')}>{L('Open the Cutover tab', 'فتح تبويب الانتقال')}</GlassButton></div>
      </GlassCard>
    );
  }

  function card(d) {
    switch (d.key) {
      case 'account_types': return (
        <GlassCard pad key={d.key}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Account types', 'أنواع الحسابات')}</h2>
            <GlassBadge tone="amber">{L('Open', 'مفتوح')}</GlassBadge>
          </div>
          <p className="mt-2 text-sm text-[color:var(--tx-2)]">
            {L(`${count(d.untyped)} of ${count(d.accounts)} accounts have no type. Needed: a type for each, so it can appear in the balance sheet or the income statement and be used as a posting account.`,
              `${count(d.untyped)} من ${count(d.accounts)} حساباً بلا نوع. المطلوب: نوع لكل حساب ليظهر في الميزانية أو قائمة الدخل ويصلح كحساب ترحيل.`)}
          </p>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label={L('Typed', 'لها نوع')} value={count(d.typed)} />
            <Stat label={L('Suggested, certain', 'مقترح، مؤكد')} value={count(d.certain)} />
            <Stat label={L('Suggested, to review', 'مقترح، للمراجعة')} value={count(d.review)} />
            <Stat label={L('No evidence', 'بلا دليل')} value={count(d.no_evidence)} />
          </div>
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">
            {d.source_metadata_rows > 0
              ? L('Evidence: the section SmartLife files each account under, and the types already given here to accounts above. No suggestion is applied until you accept it.', 'الدليل: القسم الذي يصنّف SmartLife تحته كل حساب، والأنواع المحدَّدة هنا للحسابات الأعلى. لا يُطبَّق أي اقتراح حتى تقبله.')
              : L('Evidence: SmartLife\'s own chart (the section of each account) is not on record yet, so there is little to suggest from. It can be read from the chart file on the chart tab.', 'الدليل: دليل SmartLife نفسه (قسم كل حساب) غير مسجَّل بعد، فلا يوجد ما يُبنى عليه الاقتراح. يمكن قراءته من ملف الدليل في تبويب دليل الحسابات.')}
          </p>
          <div className="mt-3"><GlassButton size="sm" variant="secondary" onClick={() => onOpen('chart')}>{L('Review on the chart tab', 'المراجعة في تبويب دليل الحسابات')}</GlassButton></div>
        </GlassCard>
      );
      case 'posting_accounts': return (
        <GlassCard pad key={d.key}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Posting accounts', 'حسابات الترحيل')}</h2>
            <GlassBadge tone="amber">{L('Open', 'مفتوح')}</GlassBadge>
          </div>
          <ul className="mt-2 list-disc space-y-1 ps-5 text-sm text-[color:var(--tx-2)]">
            {d.missing.length > 0 && <li>{L(`Not mapped (${d.missing.length} of ${d.total}): `, `غير مربوطة (${d.missing.length} من ${d.total}): `)}{d.missing.map(k => keyLabel(k, lang)).join(L(', ', '، '))}.</li>}
            {d.missing_required.length > 0 && <li>{L('Needed before any document can be posted here: ', 'مطلوبة قبل ترحيل أي مستند هنا: ')}{d.missing_required.map(k => keyLabel(k, lang)).join(L(', ', '، '))}.</li>}
            {d.unfit.length > 0 && <li>{L('Mapped to an account that is inactive, a heading or of the wrong type: ', 'مربوطة بحساب غير نشط أو رئيسي أو من نوع غير مناسب: ')}{d.unfit.map(k => keyLabel(k, lang)).join(L(', ', '، '))}.</li>}
          </ul>
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">
            {L('Evidence: for each key the posting tab lists the accounts SmartLife\'s own invoices and receipts used, with balance and line counts, and recommends one only when the evidence leaves exactly one.',
              'الدليل: يعرض تبويب الترحيل لكل مفتاح الحسابات التي استخدمتها فواتير وسندات SmartLife نفسها مع الرصيد وعدد الأسطر، ولا يوصي بحساب إلا إذا لم يُبقِ الدليل غيره.')}
          </p>
          <div className="mt-3"><GlassButton size="sm" variant="secondary" onClick={() => onOpen('posting')}>{L('Decide on the posting tab', 'القرار في تبويب حسابات الترحيل')}</GlassButton></div>
        </GlassCard>
      );
      case 'cutover': return cutoverCard(d);
      case 'rounding': return (
        <GlassCard pad key={d.key}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Rounding account for the opening balance', 'حساب فرق التقريب للأرصدة الافتتاحية')}</h2>
            <GlassBadge tone="amber">{L('Open', 'مفتوح')}</GlassBadge>
          </div>
          <p className="mt-2 text-sm text-[color:var(--tx-2)]">
            {L(`Needed: the account that takes what is left over when SmartLife's balances are brought in. Computed from the ledger copy for a cutover on ${day(d.evaluated_date)}.`,
              `المطلوب: الحساب الذي يتحمل ما يتبقى عند نقل أرصدة SmartLife. محسوب من نسخة الدفتر لانتقال بتاريخ ${day(d.evaluated_date)}.`)}
            {d.provisional_date && <> {L('No cutover date is set, so this is the day after the last entry; the figures change with the date.', 'لم يُحدَّد تاريخ الانتقال، فهذا هو اليوم التالي لآخر قيد؛ والأرقام تتغير بتغيّر التاريخ.')}</>}
          </p>
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Stat label={L('Residual when each balance is rounded to two decimals', 'الباقي عند تقريب كل رصيد إلى خانتين عشريتين')} value={d.residual_rounded} />
            <Stat label={L('Difference of the balances as stored', 'فرق الأرصدة كما هي مخزَّنة')} value={d.difference_as_stored} />
          </div>
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">
            {L(`Debit positive. ${count(d.accounts_with_fraction_below_halala)} account balances carry a part smaller than one halala; the ledger copy holds up to ${count(d.largest_decimal_places)} decimals. Nothing is added automatically.`,
              `الموجب مدين. ${count(d.accounts_with_fraction_below_halala)} رصيد حساب يحمل جزءاً أقل من هللة؛ ونسخة الدفتر تحفظ حتى ${count(d.largest_decimal_places)} خانات عشرية. لا يُضاف شيء تلقائياً.`)}
          </p>
          <p className="mt-1 text-xs text-[color:var(--tx-3)]">
            {L('The opening journal carries each balance exactly as the ledger copy stores it, so the account named here takes the difference as stored. The rounded figure is what it would have to take if balances were posted in whole halalas; that is not how the opening balance is posted today.',
              'قيد الأرصدة الافتتاحية ينقل كل رصيد كما هو مخزَّن في نسخة الدفتر، فالحساب المسمّى هنا يتحمل الفرق كما هو مخزَّن. أما الرقم بعد التقريب فهو ما كان سيتحمله لو رُحّلت الأرصدة بالهللات الكاملة؛ وليس هكذا تُرحَّل الأرصدة الافتتاحية اليوم.')}
          </p>
          {d.chosen_unusable && d.chosen_account && (
            <div className="mt-3"><Notice tone="warn">{L(`The account recorded before (${d.chosen_account.account_code}) is now inactive or a heading. Choose another.`, `الحساب المسجَّل سابقاً (${d.chosen_account.account_code}) أصبح غير نشط أو رئيسياً. اختر غيره.`)}</Notice></div>
          )}
          <div className="mt-3">
            {chart.loading && !chart.data ? <p role="status" className="text-sm text-[color:var(--tx-3)]">{L('Loading accounts…', 'جارٍ تحميل الحسابات…')}</p>
              : chart.error && !chart.data ? <Notice tone="error" action={<GlassButton size="sm" variant="secondary" onClick={chart.reload}>{L('Retry', 'إعادة المحاولة')}</GlassButton>}>{errorText(chart.error, lang)}</Notice>
                : postable.length === 0 ? <Notice tone="warn">{L('No active, postable account exists yet. Import the chart first.', 'لا يوجد حساب نشط قابل للترحيل بعد. استورد الدليل أولاً.')}</Notice>
                  : <AccountPicker id="decision-rounding-account" accounts={postable} value={roundingChoice} onChange={setRoundingChoice} lang={lang} label={L('Account that takes the residual', 'الحساب الذي يتحمل الباقي')} />}
          </div>
          {saveError && <div className="mt-3"><Notice tone="error">{errorText(saveError, lang)}</Notice></div>}
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('Recording the account posts nothing. It is offered again, and can be changed, when the opening balance is posted on the Cutover tab.', 'تسجيل الحساب لا يرحّل شيئاً. يُعرض مجدداً، ويمكن تغييره، عند ترحيل الأرصدة الافتتاحية في تبويب الانتقال.')}</p>
          <div className="mt-3"><GlassButton size="sm" disabled={!roundingChoice || saving} loading={saving} onClick={recordRounding}>{L('Record this account', 'تسجيل هذا الحساب')}</GlassButton></div>
        </GlassCard>
      );
      default: return (
        <GlassCard pad key={d.key}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Draft entries in SmartLife', 'القيود المسودة في SmartLife')}</h2>
            <GlassBadge tone="amber">{L('Open', 'مفتوح')}</GlassBadge>
          </div>
          <p className="mt-2 text-sm text-[color:var(--tx-2)]">
            {L(`SmartLife holds ${count(d.count)} journal entries that were never posted there. They are left out of every balance and of the opening balance until each is posted or deleted in SmartLife and synchronized again. Needed: decide, for each, whether it belongs in the books.`,
              `في SmartLife ${count(d.count)} قيداً لم يُرحَّل هناك قط. تُستبعد من كل رصيد ومن الأرصدة الافتتاحية حتى يُرحَّل كل منها أو يُحذف في SmartLife ثم تُعاد المزامنة. المطلوب: أن يُقرَّر لكل قيد هل يخص الدفاتر.`)}
          </p>
          <div className="mt-3">
            <TableWrap caption={L('Draft entries in SmartLife', 'القيود المسودة في SmartLife')}>
              <thead><tr>
                <GlassTh>{L('SmartLife id', 'المعرّف في SmartLife')}</GlassTh><GlassTh>{L('Date', 'التاريخ')}</GlassTh><GlassTh>{L('Kind', 'النوع')}</GlassTh>
                <GlassTh>{L('Description', 'البيان')}</GlassTh><GlassTh>{L('Amount', 'المبلغ')}</GlassTh>
              </tr></thead>
              <tbody>
                {d.entries.map(e => (
                  <tr key={e.entry_id}>
                    <GlassTd><span dir="ltr" className="tabular-nums">{e.entry_id}</span>{e.entry_number && e.entry_number !== e.entry_id ? <span className="text-[color:var(--tx-4)]"> · <span dir="ltr">{e.entry_number}</span></span> : null}</GlassTd>
                    <GlassTd><span dir="ltr" className="tabular-nums">{day(e.entry_date)}</span></GlassTd>
                    <GlassTd>{ENTRY_TYPE[e.entry_type] ? L(ENTRY_TYPE[e.entry_type][0], ENTRY_TYPE[e.entry_type][1]) : (e.entry_type || L('Not stated', 'غير مذكور'))}</GlassTd>
                    <GlassTd className="!whitespace-normal min-w-[220px]"><bdi>{e.description || L('No description', 'بلا بيان')}</bdi></GlassTd>
                    <GlassTd><span dir="ltr" className="tabular-nums">{money(e.amount)}</span></GlassTd>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
          </div>
          <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('This list is read from the ledger copy. It cannot be changed here: a draft is posted or deleted in SmartLife.', 'هذه القائمة مقروءة من نسخة الدفتر. لا تُغيَّر من هنا: المسودة تُرحَّل أو تُحذف في SmartLife.')}</p>
        </GlassCard>
      );
    }
  }

  return (
    <LoadState loading={loading && !data} error={!data ? error : null} lang={lang} onRetry={reload}>
      {data && (
        <div className="space-y-4">
          {error && <Notice tone="error">{L('Could not refresh. Showing the last loaded state.', 'تعذّر التحديث. يُعرض آخر ما تم تحميله.')}</Notice>}
          <GlassCard pad>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Decisions that are still open', 'القرارات التي ما زالت مفتوحة')}</h2>
              <span className="flex flex-wrap items-center gap-2">
                <GlassBadge tone={open.length ? 'amber' : 'emerald'}><span dir="ltr">{open.length}</span></GlassBadge>
                <GlassButton size="sm" variant="secondary" onClick={reload} disabled={loading}>{L('Refresh', 'تحديث')}</GlassButton>
              </span>
            </div>
            <p className="mt-1 text-xs text-[color:var(--tx-3)]">
              {L('Only what an accountant still has to decide is listed. The software lays out the evidence; it takes none of these decisions, and it never sets the cutover date or posts a balance by itself.',
                'يُعرض فقط ما يبقى على المحاسب أن يقرّره. البرنامج يعرض الدليل؛ ولا يتخذ أياً من هذه القرارات، ولا يحدّد تاريخ الانتقال ولا يرحّل رصيداً من تلقاء نفسه.')}
            </p>
          </GlassCard>
          {open.length === 0
            ? <Notice tone="good">{data.opening_posted
              ? L('No decision is open. The opening balance is posted.', 'لا يوجد قرار مفتوح. الأرصدة الافتتاحية مرحّلة.')
              : L('No decision is open. The opening balance itself is posted by an administrator on the Cutover tab.', 'لا يوجد قرار مفتوح. الأرصدة الافتتاحية نفسها يرحّلها المدير من تبويب الانتقال.')}</Notice>
            : open.map(card)}
        </div>
      )}
    </LoadState>
  );
}
