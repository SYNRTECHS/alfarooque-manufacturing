'use client';

/* Account types: suggestions for the accounts that have none, each with the evidence it rests on. Nothing on this
   panel sets a type by itself: the accountant accepts a suggestion (one account, or every 'certain' one under a
   heading) or chooses another type, and each decision is written to the setup audit with its basis.
   The rules live in the database (supabase/acc-schema-v21-setup-suggestions.sql). */

import { useRef, useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassSelect, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, Stat, TableWrap, Pager, count, moment, errorText, typeLabel, accountName, sectionLabel, TYPE_LABEL } from './shared';

const PAGE_SIZE = 25;

/* The basis in words, in the reader's language, from the code and figures the database returns. */
export function basisText(row, lang) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const type = t => typeLabel(t, lang);
  const section = sectionLabel(row.source_section, lang);
  switch (row.basis) {
    case 'source_states_type': return L(`SmartLife files this account under "${section}", which is ${type(row.suggested_type)} here.`, `يصنّف SmartLife هذا الحساب ضمن «${section}»، وهو هنا: ${type(row.suggested_type)}.`);
    case 'source_states_liabilities': return L('SmartLife files this account under "Liabilities". SmartLife has no separate equity section, so this is a liability or equity: you decide.',
      'يصنّف SmartLife هذا الحساب ضمن «الالتزامات». لا يوجد في SmartLife قسم مستقل لحقوق الملكية، فهو التزام أو حقوق ملكية: القرار لك.');
    case 'ancestor_typed_by_person': return L(`Account ${row.ancestor_code} above it was given the type ${type(row.ancestor_type)} by a person here.`, `الحساب ${row.ancestor_code} الذي فوقه حُدّد نوعه هنا من قِبل شخص: ${type(row.ancestor_type)}.`);
    case 'ancestor_conflicts_with_source': return L(`Account ${row.ancestor_code} above it was given the type ${type(row.ancestor_type)} by a person here, but SmartLife files this account under "${section}".`,
      `الحساب ${row.ancestor_code} الذي فوقه حُدّد نوعه هنا من قِبل شخص: ${type(row.ancestor_type)}، لكن SmartLife يصنّف هذا الحساب ضمن «${section}».`);
    case 'ancestor_typed': return L(`Account ${row.ancestor_code} above it has the type ${type(row.ancestor_type)} (not set by a person here).`, `الحساب ${row.ancestor_code} الذي فوقه نوعه ${type(row.ancestor_type)} (لم يحدّده شخص هنا).`);
    case 'number_structure': return L(`SmartLife states no section for this account. All ${count(row.digit_accounts)} accounts whose number starts with ${row.digit} and that SmartLife does classify are under "${sectionLabel(row.digit_section, lang)}".`,
      `لا يذكر SmartLife قسماً لهذا الحساب. جميع الحسابات الـ ${count(row.digit_accounts)} التي يبدأ رقمها بـ ${row.digit} والتي يصنّفها SmartLife تقع ضمن «${sectionLabel(row.digit_section, lang)}».`);
    default: return L('No evidence: SmartLife states no section for this account, no account above it has a type, and the numbering shows nothing consistent. Nothing is suggested.',
      'لا يوجد دليل: لا يذكر SmartLife قسماً لهذا الحساب، ولا نوع لأي حساب فوقه، والترقيم لا يُظهر نمطاً ثابتاً. لا يُقترح شيء.');
  }
}

/* The special treatment an account's name points to (lib/accountingSetupAdvice.js TREATMENTS), in words. Advice for the
   person deciding: it sets nothing, and where the chart cannot tell, it says what to find out instead of naming a type. */
export function treatmentText(t, lang) {
  if (!t) return null;
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const from = t.inherited ? L(` (from heading ${t.from})`, ` (من العنوان ${t.from})`) : '';
  const texts = {
    accumulated_depreciation: L('Accumulated depreciation: usually a contra-asset (type Asset, credit balance) shown against fixed assets, not a liability.', 'مجمع إهلاك: يُعامل عادةً كحساب مقابل للأصول (النوع أصول، رصيد دائن) يُطرح من الأصول الثابتة، لا كالتزام.'),
    doubtful_debts: L('Provision for doubtful debts: usually a contra-asset (type Asset, credit balance) that reduces receivables.', 'مخصص ديون مشكوك في تحصيلها: يُعامل عادةً كحساب مقابل للأصول (النوع أصول، رصيد دائن) يُخفّض الذمم المدينة.'),
    slow_moving_stock: L('Provision for slow-moving stock: usually a contra-asset (type Asset, credit balance) that reduces inventory.', 'مخصص بضاعة راكدة: يُعامل عادةً كحساب مقابل للأصول (النوع أصول، رصيد دائن) يُخفّض المخزون.'),
    vat_payable: L('VAT owed to ZATCA: a liability.', 'ضريبة القيمة المضافة المستحقة للهيئة: التزام.'),
    zakat_payable: L('Zakat owed or provided for: a liability.', 'الزكاة المستحقة أو المخصصة: التزام.'),
    end_of_service: L('End-of-service benefits owed to staff: a liability.', 'مكافأة نهاية الخدمة المستحقة للموظفين: التزام.'),
    mixed_provisions: L('This heading mixes provisions: some are liabilities (zakat, end of service), some reduce assets (doubtful debts, slow-moving stock). Decide each account.', 'هذا العنوان يجمع مخصصات مختلفة: بعضها التزامات (الزكاة، نهاية الخدمة) وبعضها يُخفّض الأصول (الديون المشكوك فيها، البضاعة الراكدة). قرّر لكل حساب.'),
    loans: L('Loans payable: a liability.', 'قروض مستحقة السداد: التزام.'),
    accrued_expenses: L('Accrued expenses: a liability.', 'مصاريف مستحقة: التزام.'),
    cancelled: L('SmartLife names this account "cancelled". Check that its balance is zero; its type then has no effect on any statement.', 'يسمّي SmartLife هذا الحساب «ملغي». تحقّق أن رصيده صفر؛ عندها لا يؤثر نوعه في أي قائمة.'),
    trade_payables: L('Supplier (trade payable) account: a liability.', 'حساب مورد (ذمم دائنة): التزام.'),
    other_credit_balances: L('Other credit balances: usually a liability.', 'أرصدة دائنة أخرى: عادةً التزام.'),
    related_parties: L('Related party: equity only if it is the owners\' funding; a balance owed to or by a sister company is a liability or an asset. Decide from the agreements.', 'طرف ذو علاقة: حقوق ملكية فقط إن كان تمويلاً من الملاك؛ أما الرصيد المستحق لمنشأة شقيقة أو عليها فهو التزام أو أصل. قرّر حسب الاتفاقيات.'),
    temporary_accounts: L('Temporary account: clear its balance to the right accounts before cutover; its type only matters if a balance remains.', 'حساب مؤقت: صفِّ رصيده إلى الحسابات الصحيحة قبل التحويل؛ لا يهم نوعه إلا إذا بقي رصيد.'),
    capital: L('Capital: equity.', 'رأس المال: حقوق ملكية.'),
    reserves_and_earnings: L('Reserves, retained earnings or yearly results: equity.', 'احتياطيات أو أرباح مبقاة أو نتائج سنوية: حقوق ملكية.'),
    owner_accounts: L('Owner, partner or internal account filed under equity. Owners\' current accounts are usually equity; a business unit or a third party listed here may not be. Decide each one.', 'حساب مالك أو شريك أو حساب داخلي مُدرج تحت حقوق الملكية. الحسابات الجارية للملاك عادةً حقوق ملكية؛ أما وحدة عمل أو طرف آخر مُدرج هنا فقد لا يكون كذلك. قرّر لكل حساب.'),
    equity_heading: L('Owners\' equity heading: equity.', 'عنوان حقوق الملكية: حقوق ملكية.'),
  };
  return (texts[t.code] || '') + from;
}

/* Review rows under one heading: the heading itself (when it has no type) and every account below it in this answer. */
function headingSections(groupRows) {
  const byId = new Map(groupRows.map(r => [r.account_id, r]));
  const kids = new Map();
  for (const r of groupRows) if (r.parent_id && byId.has(r.parent_id)) kids.set(r.parent_id, [...(kids.get(r.parent_id) || []), r]);
  const below = id => (kids.get(id) || []).flatMap(k => [k, ...below(k.account_id)]);
  return groupRows.filter(r => !r.is_postable && (kids.get(r.account_id) || []).some(k => k.is_postable))
    .map(h => {
      const members = [h, ...below(h.account_id)];
      const hints = [...new Set(members.map(m => (m.treatment && m.treatment.suggest) || ''))];
      const proposal = hints.length === 1 && hints[0] ? hints[0] : null;
      return { heading: h, members, proposal, mixed: hints.length > 1 || hints.every(x => !x) };
    });
}

export default function TypeSuggestions({ lang, onChanged }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload, setData } = useLoad('/suggestions');
  const [openGroup, setOpenGroup] = useState(null);
  const [page, setPage] = useState(1);
  const [chosen, setChosen] = useState({});          // account id → type picked in the row
  const [busy, setBusy] = useState(null);            // what is being saved
  const [confirmGroup, setConfirmGroup] = useState(null);
  const [headingPick, setHeadingPick] = useState({});   // heading id → type chosen for every account under it
  const [confirmHeading, setConfirmHeading] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [fileError, setFileError] = useState(null);
  const fileInput = useRef(null);

  async function send(body, tag, done) {
    setBusy(tag); setActionError(null);
    try {
      const next = await api('/suggestions', { method: 'POST', body });
      setData(next);
      done(next.result);
      if (onChanged) onChanged();
    } catch (e) { setActionError(e); }
    finally { setBusy(null); }
  }

  const acceptRow = row => {
    const type = chosen[row.account_id] || row.suggested_type;
    if (!type) return;
    send({ action: 'accept', items: [{ account_id: row.account_id, account_type: type }] }, row.account_id,
      () => toast(L(`Type saved for ${row.account_code}`, `تم حفظ نوع الحساب ${row.account_code}`), 'success'));
  };
  const acceptGroup = group => send({ action: 'accept_certain', heading_id: group.root_id }, `group-${group.root_id}`, result => {
    setConfirmGroup(null);
    toast(L(`${count(result.applied)} types accepted under ${group.account_code}. Left for review: ${count(result.left_for_review)}.`,
      `قُبل ${count(result.applied)} نوعاً تحت ${group.account_code}. بقي للمراجعة: ${count(result.left_for_review)}.`), 'success');
  });

  const applyHeading = section => {
    const type = headingPick[section.heading.account_id] || section.proposal;
    if (!type) return;
    send({ action: 'accept', batch: `heading:${section.heading.account_code}`, items: section.members.map(m => ({ account_id: m.account_id, account_type: type })) },
      `heading-${section.heading.account_id}`, result => {
        setConfirmHeading(null);
        toast(L(`${count(result.applied)} accounts under ${section.heading.account_code} set to ${typeLabel(type, lang)}.`,
          `حُدّد نوع ${count(result.applied)} حساباً تحت ${section.heading.account_code}: ${typeLabel(type, lang)}.`), 'success');
      });
  };

  async function loadFile(event) {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;
    setFileError(null);
    let rows;
    try {
      const parsed = JSON.parse(await file.text());
      const list = Array.isArray(parsed) ? parsed : parsed && parsed.rows;
      if (!Array.isArray(list) || list.length === 0) throw new Error('no rows');
      /* Only the fields that are evidence leave the browser: number, id, parent, section, side. No names, no balances. */
      rows = list.map(r => ({ account_num: r.account_num, account_number: r.account_number, id: r.id, parent_id: r.parent_id, account_type_name: r.account_type_name, account_type: r.account_type,
        source_account_id: r.source_account_id, source_parent_id: r.source_parent_id, source_type_name: r.source_type_name, source_nature: r.source_nature }));
    } catch (_) {
      setFileError(L('That file is not SmartLife\'s chart of accounts in JSON.', 'هذا الملف ليس دليل حسابات SmartLife بصيغة JSON.'));
      return;
    }
    send({ action: 'load_source_metadata', rows }, 'file', result => toast(
      L(`SmartLife chart read: ${count(result.added)} added, ${count(result.updated)} updated, ${count(result.unchanged)} unchanged. No type was set.`,
        `قُرئ دليل SmartLife: أُضيف ${count(result.added)}، حُدّث ${count(result.updated)}، بلا تغيير ${count(result.unchanged)}. لم يُحدَّد أي نوع.`), 'success'));
  }

  const confidenceBadge = row => (row.confidence === 'certain' ? <GlassBadge tone="emerald">{L('Certain', 'مؤكد')}</GlassBadge>
    : row.confidence === 'review' ? <GlassBadge tone="amber">{L('Review', 'للمراجعة')}</GlassBadge>
      : <GlassBadge tone="neutral">{L('No evidence', 'لا دليل')}</GlassBadge>);

  return (
    <LoadState loading={loading && !data} error={!data ? error : null} lang={lang} onRetry={reload}>
      {data && (() => {
        const p = data.progress, s = data.summary;
        const groupRows = openGroup ? data.rows.filter(r => r.root_id === openGroup) : [];
        const pages = Math.max(1, Math.ceil(groupRows.length / PAGE_SIZE));
        const current = Math.min(page, pages);
        const rows = groupRows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
        return (
          <GlassCard pad>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Account types', 'أنواع الحسابات')}</h2>
                <p className="mt-1 text-xs text-[color:var(--tx-3)]">
                  {L('A suggestion is evidence, not a decision. Nothing here sets a type until you accept it or choose another; every decision is recorded with its basis. "Certain" means SmartLife itself states it, or a type a person gave to an account above covers it. Everything else is for you to review.',
                    'الاقتراح دليل وليس قراراً. لا يُحدَّد هنا أي نوع حتى تقبله أو تختار غيره؛ وكل قرار يُسجَّل مع أساسه. «مؤكد» يعني أن SmartLife نفسه يذكره، أو أن نوعاً حدّده شخص لحساب أعلى يشمله. وما عدا ذلك متروك لمراجعتك.')}
                </p>
              </div>
              <GlassBadge tone={p.untyped === 0 ? 'emerald' : 'amber'}><span dir="ltr">{count(p.typed)} / {count(p.accounts)}</span></GlassBadge>
            </div>

            <div className="mt-3 h-2 w-full overflow-hidden rounded-full bg-[color:var(--bd-2)]" role="progressbar" aria-valuemin={0} aria-valuemax={p.accounts} aria-valuenow={p.typed}
              aria-label={L('Accounts that have a type', 'الحسابات التي لها نوع')}>
              <div className="h-full bg-emerald-500/70" style={{ width: `${p.typed_pct}%` }} />
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <Stat label={L('Typed', 'لها نوع')} value={count(p.typed)} />
              <Stat label={L('Suggested, certain', 'مقترح، مؤكد')} value={count(p.certain)} />
              <Stat label={L('Suggested, to review', 'مقترح، للمراجعة')} value={count(p.review)} />
              <Stat label={L('No evidence', 'بلا دليل')} value={count(p.no_evidence)} />
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:var(--bd-2)] p-3 text-xs text-[color:var(--tx-3)]">
              <span className="min-w-0 flex-1">
                {s.source_metadata_rows > 0
                  ? L(`SmartLife's own chart (section of each account) is on record for ${count(s.accounts_with_source_section)} accounts, read ${moment(s.source_metadata_loaded_at)}.`,
                    `دليل SmartLife نفسه (قسم كل حساب) مسجَّل لـ ${count(s.accounts_with_source_section)} حساباً، قُرئ ${moment(s.source_metadata_loaded_at)}.`)
                  : L('SmartLife\'s own chart (the section it files each account under) is not on record. The synchronized account list does not carry it. Without it, a suggestion can only come from a type you give to an account above.',
                    'دليل SmartLife نفسه (القسم الذي يصنّف تحته كل حساب) غير مسجَّل. قائمة الحسابات المتزامنة لا تحمله. بدونه لا يأتي الاقتراح إلا من نوع تحدّده أنت لحساب أعلى.')}
              </span>
              <input ref={fileInput} type="file" accept="application/json,.json" className="sr-only" onChange={loadFile} aria-label={L('SmartLife chart of accounts file (JSON)', 'ملف دليل حسابات SmartLife (JSON)')} />
              <GlassButton size="sm" variant="secondary" loading={busy === 'file'} disabled={!!busy} onClick={() => fileInput.current && fileInput.current.click()}>
                {s.source_metadata_rows > 0 ? L('Read the file again', 'قراءة الملف مرة أخرى') : L('Read SmartLife chart file', 'قراءة ملف دليل SmartLife')}
              </GlassButton>
            </div>
            {fileError && <div className="mt-3"><Notice tone="error">{fileError}</Notice></div>}
            {actionError && <div className="mt-3"><Notice tone="error">{errorText(actionError, lang)}</Notice></div>}
            {error && <div className="mt-3"><Notice tone="error">{L('Could not refresh. Showing the last loaded state.', 'تعذّر التحديث. يُعرض آخر ما تم تحميله.')}</Notice></div>}

            {p.untyped === 0 ? (
              <div className="mt-3"><Notice tone="good">{p.accounts === 0 ? L('There are no accounts yet. Import the chart first.', 'لا توجد حسابات بعد. استورد الدليل أولاً.') : L('Every account has a type.', 'لكل حساب نوع.')}</Notice></div>
            ) : (
              <ul className="mt-3 space-y-2">
                {data.groups.map(group => {
                  const isOpen = openGroup === group.root_id;
                  const confirming = confirmGroup === group.root_id;
                  return (
                    <li key={group.root_id} className="rounded-xl border border-[color:var(--bd-2)] p-3">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0 sm:flex-1">
                          <p className="text-sm font-semibold text-[color:var(--tx)]"><span dir="ltr" className="tabular-nums">{group.account_code}</span> — {accountName(group, lang)}</p>
                          <p className="mt-1 flex flex-wrap gap-1 text-xs">
                            <GlassBadge tone="neutral">{L(`${count(group.untyped)} without a type`, `${count(group.untyped)} بلا نوع`)}</GlassBadge>
                            {group.certain > 0 && <GlassBadge tone="emerald">{L(`${count(group.certain)} certain`, `${count(group.certain)} مؤكد`)}</GlassBadge>}
                            {group.review > 0 && <GlassBadge tone="amber">{L(`${count(group.review)} to review`, `${count(group.review)} للمراجعة`)}</GlassBadge>}
                            {group.no_evidence > 0 && <GlassBadge tone="neutral">{L(`${count(group.no_evidence)} no evidence`, `${count(group.no_evidence)} بلا دليل`)}</GlassBadge>}
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {group.certain > 0 && !confirming && (
                            <GlassButton size="sm" disabled={!!busy} onClick={() => { setConfirmGroup(group.root_id); setActionError(null); }}>
                              {L(`Accept the ${count(group.certain)} certain`, `قبول الـ ${count(group.certain)} المؤكدة`)}
                            </GlassButton>
                          )}
                          <GlassButton size="sm" variant="secondary" aria-expanded={isOpen} onClick={() => { setOpenGroup(isOpen ? null : group.root_id); setPage(1); }}>
                            {isOpen ? L('Hide accounts', 'إخفاء الحسابات') : L('Show accounts', 'عرض الحسابات')}
                          </GlassButton>
                        </div>
                      </div>
                      {confirming && (
                        <div className="mt-3"><Notice tone="warn" action={
                          <span className="flex flex-wrap gap-2">
                            <GlassButton size="sm" loading={busy === `group-${group.root_id}`} disabled={!!busy} onClick={() => acceptGroup(group)}>{L('Accept', 'قبول')}</GlassButton>
                            <GlassButton size="sm" variant="secondary" disabled={!!busy} onClick={() => setConfirmGroup(null)}>{L('Cancel', 'إلغاء')}</GlassButton>
                          </span>}>
                          {L(`Set the suggested type on the ${count(group.certain)} accounts under ${group.account_code} whose suggestion is certain? Accounts marked for review are left as they are. Each account gets its own audit record.`,
                            `تحديد النوع المقترح للحسابات الـ ${count(group.certain)} تحت ${group.account_code} التي اقتراحها مؤكد؟ الحسابات المعلَّمة للمراجعة تبقى كما هي. ولكل حساب سجل تدقيق خاص به.`)}
                        </Notice></div>
                      )}
                      {isOpen && group.review > 0 && (() => {
                        const sections = headingSections(data.rows.filter(r => r.root_id === group.root_id));
                        if (!sections.length) return null;
                        return (
                          <div className="mt-3 space-y-2">
                            <p className="text-xs text-[color:var(--tx-3)]">{L('Decide by heading: one type for the heading and every account below it. Each account still gets its own audit record. The type shown first is the usual treatment for these accounts; nothing is set until you apply it.',
                              'القرار حسب العنوان: نوع واحد للعنوان ولكل حساب تحته. ولكل حساب سجل تدقيق خاص به. النوع المعروض أولاً هو المعاملة المعتادة لهذه الحسابات؛ ولا يُحدَّد شيء حتى تطبّقه.')}</p>
                            {sections.map(sec => {
                              const id = sec.heading.account_id;
                              const pick = headingPick[id] !== undefined ? headingPick[id] : (sec.proposal || '');
                              const hint = treatmentText(sec.heading.treatment || (sec.members.find(m => m.treatment) || {}).treatment, lang);
                              return (
                                <div key={id} className="rounded-lg border border-[color:var(--bd-2)] p-3">
                                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                                    <div className="min-w-0 sm:flex-1">
                                      <p className="text-sm font-medium text-[color:var(--tx)]"><span dir="ltr" className="tabular-nums">{sec.heading.account_code}</span> — {accountName(sec.heading, lang)}
                                        <span className="ms-2"><GlassBadge tone="neutral">{L(`${count(sec.members.length)} accounts`, `${count(sec.members.length)} حساباً`)}</GlassBadge></span>
                                        {sec.members.some(m => m.treatment && m.treatment.contra) && <span className="ms-1"><GlassBadge tone="amber">{L('Contra-asset', 'حساب مقابل للأصول')}</GlassBadge></span>}
                                      </p>
                                      {hint && <p className="mt-1 text-xs text-[color:var(--tx-3)]">{hint}</p>}
                                      {sec.mixed && <p className="mt-1 text-xs text-[color:var(--tx-4)]">{L('The accounts under this heading do not share one usual treatment: decide them one by one below, or choose a type for all if you are sure.', 'الحسابات تحت هذا العنوان لا تشترك في معاملة واحدة معتادة: قرّرها واحداً واحداً أدناه، أو اختر نوعاً للجميع إن كنت متأكداً.')}</p>}
                                    </div>
                                    <span className="flex min-w-[220px] flex-wrap items-center gap-2">
                                      <GlassSelect value={pick} onChange={e => { setHeadingPick(p => ({ ...p, [id]: e.target.value })); setConfirmHeading(null); }}
                                        aria-label={L(`Type for every account under ${sec.heading.account_code}`, `نوع كل حساب تحت ${sec.heading.account_code}`)}>
                                        <option value="">{L('Choose…', 'اختر…')}</option>
                                        {Object.keys(TYPE_LABEL).map(t => <option key={t} value={t}>{typeLabel(t, lang)}</option>)}
                                      </GlassSelect>
                                      <GlassButton size="sm" disabled={!pick || !!busy} onClick={() => { setHeadingPick(p => ({ ...p, [id]: pick })); setConfirmHeading(id); setActionError(null); }}>
                                        {L(`Apply to ${count(sec.members.length)}`, `تطبيق على ${count(sec.members.length)}`)}
                                      </GlassButton>
                                    </span>
                                  </div>
                                  {confirmHeading === id && pick && (
                                    <div className="mt-2"><Notice tone="warn" action={
                                      <span className="flex flex-wrap gap-2">
                                        <GlassButton size="sm" loading={busy === `heading-${id}`} disabled={!!busy} onClick={() => applyHeading({ ...sec, proposal: pick })}>{L('Apply', 'تطبيق')}</GlassButton>
                                        <GlassButton size="sm" variant="secondary" disabled={!!busy} onClick={() => setConfirmHeading(null)}>{L('Cancel', 'إلغاء')}</GlassButton>
                                      </span>}>
                                      {L(`Set ${typeLabel(pick, lang)} on ${sec.heading.account_code} and the ${count(sec.members.length - 1)} accounts below it? SmartLife suggested ${typeLabel(sec.heading.suggested_type, lang)}; a different choice is recorded as overruling it.`,
                                        `تحديد النوع «${typeLabel(pick, lang)}» للحساب ${sec.heading.account_code} والحسابات الـ ${count(sec.members.length - 1)} تحته؟ اقترح SmartLife «${typeLabel(sec.heading.suggested_type, lang)}»؛ ويُسجَّل الاختيار المختلف كمخالفة للاقتراح.`)}
                                    </Notice></div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        );
                      })()}
                      {isOpen && (
                        <div className="mt-3">
                          <TableWrap caption={L(`Accounts without a type under ${group.account_code}`, `الحسابات بلا نوع تحت ${group.account_code}`)}>
                            <thead><tr>
                              <GlassTh>{L('Number', 'الرقم')}</GlassTh><GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Suggestion', 'الاقتراح')}</GlassTh>
                              <GlassTh>{L('Basis', 'الأساس')}</GlassTh><GlassTh>{L('Your decision', 'قرارك')}</GlassTh>
                            </tr></thead>
                            <tbody>
                              {rows.map(row => {
                                const pick = chosen[row.account_id] !== undefined ? chosen[row.account_id] : (row.suggested_type || '');
                                const overruling = !!row.suggested_type && !!pick && pick !== row.suggested_type;
                                return (
                                  <tr key={row.account_id}>
                                    <GlassTd><span dir="ltr" className="tabular-nums">{row.account_code}</span></GlassTd>
                                    <GlassTd className="!whitespace-normal min-w-[160px]">
                                      <span style={{ paddingInlineStart: `${Math.min(row.level, 6) * 12}px` }} className={`block ${row.is_postable ? '' : 'font-semibold'}`}>{accountName(row, lang)}</span>
                                    </GlassTd>
                                    <GlassTd>
                                      <span className="flex flex-wrap items-center gap-1">
                                        {row.suggested_type && <span>{typeLabel(row.suggested_type, lang)}</span>}
                                        {confidenceBadge(row)}
                                      </span>
                                      {(row.alternatives || []).length > 0 && (
                                        <span className="mt-1 block text-xs text-[color:var(--tx-4)]">{L('or: ', 'أو: ')}{row.alternatives.map(t => typeLabel(t, lang)).join(L(', ', '، '))}</span>
                                      )}
                                    </GlassTd>
                                    <GlassTd className="!whitespace-normal min-w-[240px] text-xs text-[color:var(--tx-3)]">
                                      {basisText(row, lang)}
                                      {row.treatment && (
                                        <span className="mt-1 block text-[color:var(--tx-2)]">
                                          {row.treatment.contra && <span className="me-1"><GlassBadge tone="amber">{L('Contra-asset', 'حساب مقابل للأصول')}</GlassBadge></span>}
                                          {treatmentText(row.treatment, lang)}
                                          {row.treatment.suggest && row.treatment.suggest !== pick && (
                                            <button type="button" className="ms-1 underline underline-offset-2" onClick={() => setChosen(c => ({ ...c, [row.account_id]: row.treatment.suggest }))}>
                                              {L(`Choose ${typeLabel(row.treatment.suggest, lang)}`, `اختر ${typeLabel(row.treatment.suggest, lang)}`)}
                                            </button>
                                          )}
                                        </span>
                                      )}
                                    </GlassTd>
                                    <GlassTd>
                                      <span className="flex min-w-[190px] flex-wrap items-center gap-2">
                                        <GlassSelect value={pick} onChange={e => setChosen(c => ({ ...c, [row.account_id]: e.target.value }))}
                                          aria-label={L(`Type for account ${row.account_code}`, `نوع الحساب ${row.account_code}`)}>
                                          <option value="">{L('Choose…', 'اختر…')}</option>
                                          {Object.keys(TYPE_LABEL).map(t => <option key={t} value={t}>{typeLabel(t, lang)}</option>)}
                                        </GlassSelect>
                                        <GlassButton size="sm" variant={overruling ? 'secondary' : undefined} disabled={!pick || !!busy} loading={busy === row.account_id} onClick={() => acceptRow(row)}>
                                          {!row.suggested_type ? L('Set', 'تحديد') : overruling ? L('Overrule', 'مخالفة الاقتراح') : L('Accept', 'قبول')}
                                        </GlassButton>
                                      </span>
                                    </GlassTd>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </TableWrap>
                          <Pager page={current} pages={pages} onPage={setPage} lang={lang} total={groupRows.length} />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </GlassCard>
        );
      })()}
    </LoadState>
  );
}
