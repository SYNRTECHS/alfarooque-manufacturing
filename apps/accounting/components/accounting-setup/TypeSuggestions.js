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

export default function TypeSuggestions({ lang, onChanged }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload, setData } = useLoad('/suggestions');
  const [openGroup, setOpenGroup] = useState(null);
  const [page, setPage] = useState(1);
  const [chosen, setChosen] = useState({});          // account id → type picked in the row
  const [busy, setBusy] = useState(null);            // what is being saved
  const [confirmGroup, setConfirmGroup] = useState(null);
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
                                    <GlassTd className="!whitespace-normal min-w-[240px] text-xs text-[color:var(--tx-3)]">{basisText(row, lang)}</GlassTd>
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
