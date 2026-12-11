'use client';

/* Cutover date and opening balances. The preview is read from the SmartLife ledger copy by the database; nothing is
   posted until the administrator types the confirmation sentence. One journal entry is posted, once. */

import { useEffect, useMemo, useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassTextarea, GlassSelect, GlassField, GlassModal, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, Stat, TableWrap, Pager, AccountPicker, money, exact, count, day, moment, errorText, typeLabel, accountName } from './shared';

const PAGE_SIZE = 50;

export default function OpeningTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const cutover = useLoad('/cutover');
  const preview = useLoad('/opening-balance');
  const chart = useLoad('/chart');
  const [date, setDate] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState('');
  const [cutoverError, setCutoverError] = useState(null);
  const [show, setShow] = useState('balance');
  const [page, setPage] = useState(1);
  const [typed, setTyped] = useState('');
  const [rounding, setRounding] = useState('');
  const [postError, setPostError] = useState(null);
  const [reverse, setReverse] = useState(null);     // { reason }
  const [reverseError, setReverseError] = useState(null);

  const c = cutover.data;
  const p = preview.data;
  /* The account the accountant recorded on the Decisions tab is offered first; it can still be changed here, and
     nothing is posted until the confirmation below is typed. */
  const recorded = (c && c.opening_rounding_account_id) || '';
  useEffect(() => { if (recorded) setRounding(current => current || recorded); }, [recorded]);
  const refreshAll = () => Promise.all([cutover.reload(), preview.reload()]);

  async function saveCutover() {
    setBusy('cutover'); setCutoverError(null);
    try {
      await api('/cutover', { method: 'POST', body: { cutover_date: date, reason } });
      toast(L('Cutover date saved', 'تم حفظ تاريخ الانتقال'), 'success');
      setDate(''); setReason(''); setTyped(''); setPage(1);
      await refreshAll();
    } catch (e) { setCutoverError(e); }
    finally { setBusy(''); }
  }

  async function post() {
    setBusy('post'); setPostError(null);
    try {
      const done = await api('/opening-balance', { method: 'POST', body: { action: 'post', cutover_date: p.cutover_date, expected_total: p.totals.expected_total, confirm: typed, rounding_account_id: rounding || undefined } });
      toast(done.replayed ? L('Already posted: nothing was added', 'مرحّلة سابقاً: لم يُضف شيء') : L(`Opening balances posted as ${done.opening.journal_number}`, `رُحّلت الأرصدة الافتتاحية بالقيد ${done.opening.journal_number}`), 'success');
      setTyped(''); setRounding('');
      await refreshAll();
    } catch (e) {
      setPostError(e);
      if (e.code === 'STALE_PREVIEW') { setTyped(''); preview.reload(); }
    } finally { setBusy(''); }
  }

  async function doReverse() {
    setBusy('reverse'); setReverseError(null);
    try {
      await api('/opening-balance', { method: 'POST', body: { action: 'reverse', reason: reverse.reason } });
      toast(L('Opening balances reversed', 'تم عكس الأرصدة الافتتاحية'), 'success');
      setReverse(null);
      await refreshAll();
    } catch (e) { setReverseError(e); }
    finally { setBusy(''); }
  }

  const rows = useMemo(() => {
    const all = (p && p.rows) || [];
    if (show === 'issues') return all.filter(r => r.issue);
    if (show === 'balance') return all.filter(r => Number(r.balance) !== 0 || Number(r.own_balance) !== 0);
    return all;
  }, [p, show]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const visible = rows.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  const blockerText = code => ({
    CUTOVER_NOT_SET: L('No cutover date is set. Set it above first.', 'لم يُحدَّد تاريخ الانتقال. حدّده أعلاه أولاً.'),
    CUTOVER_MISMATCH: L('This preview is for a date other than the cutover date that is set.', 'هذه المعاينة لتاريخ غير تاريخ الانتقال المحدَّد.'),
    OPENING_ALREADY_POSTED: L('An opening balance for another cutover date is in force. Reverse it first.', 'توجد أرصدة افتتاحية سارية لتاريخ انتقال آخر. اعكسها أولاً.'),
    SOURCE_YEAR_NOT_OPENED: L('SmartLife has no year-opening entry for the fiscal year of this date, so its balances cannot be taken. Close the previous year in SmartLife and sync again, or choose a cutover date inside a year SmartLife has opened.',
      'لا يوجد في SmartLife قيد افتتاحي للسنة المالية لهذا التاريخ، فلا يمكن أخذ أرصدتها. أقفل السنة السابقة في SmartLife ثم زامن، أو اختر تاريخ انتقال داخل سنة مفتوحة في SmartLife.'),
    OPENING_UNMAPPED_ACCOUNTS: L('Some accounts with a balance have no usable account here (highlighted below). Import the chart, or make those accounts active and postable.', 'بعض الحسابات ذات الأرصدة ليس لها حساب صالح هنا (مميّزة أدناه). استورد الدليل أو اجعل تلك الحسابات نشطة وقابلة للترحيل.'),
    OPENING_NOT_BALANCED: L('Debits and credits are not equal.', 'المدين والدائن غير متساويين.'),
    NOTHING_TO_POST: L('There is no balance to bring forward for this date.', 'لا يوجد رصيد يُرحَّل لهذا التاريخ.'),
    NATIVE_ENTRIES_BEFORE_CUTOVER: L(`${count(p && p.native && p.native.entries_before_cutover)} entries posted in this app are dated before the cutover date. The books here must start on the cutover date.`, `${count(p && p.native && p.native.entries_before_cutover)} قيداً مرحّلاً في هذا التطبيق بتاريخ يسبق تاريخ الانتقال. يجب أن تبدأ الدفاتر هنا من تاريخ الانتقال.`),
    UNSANCTIONED_ENTRIES: L(`${count(p && p.native && p.native.unsanctioned_entries)} posted entries on or after the cutover date were not created by a posting function.`, `${count(p && p.native && p.native.unsanctioned_entries)} قيداً مرحّلاً بتاريخ الانتقال أو بعده لم يُنشأ عبر وظائف الترحيل.`),
    PERIOD_CLOSED: L(`The cutover date is inside the closed period ${p && p.native && p.native.closed_period}. Reopen it first.`, `تاريخ الانتقال داخل الفترة المقفلة ${p && p.native && p.native.closed_period}. أعد فتحها أولاً.`),
  }[code] || code);
  const issueText = issue => ({ unmapped: L('No account here', 'لا حساب هنا'), inactive: L('Account inactive', 'الحساب غير نشط'), not_postable: L('Account is a heading', 'الحساب رئيسي') }[issue] || '');

  const posted = p && p.posted;
  const blockers = (p && p.blockers) || [];
  const onlyResidue = p && !posted && blockers.length === 1 && blockers[0] === 'OPENING_NOT_BALANCED' && p.totals && p.totals.difference_below_one_halala;
  const mayPost = p && !posted && (p.can_post || onlyResidue);
  const confirmOk = p && typed.trim() === p.confirmation_text && (!onlyResidue || rounding);
  const postable = ((chart.data && chart.data.accounts) || []).filter(a => a.is_active && a.is_postable);
  const changing = c && c.cutover_date && date && date !== c.cutover_date;

  return (
    <div className="space-y-4">
      <LoadState loading={cutover.loading && !c} error={!c ? cutover.error : null} lang={lang} onRetry={cutover.reload}>
        {c && (
          <GlassCard pad>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Cutover date', 'تاريخ الانتقال')}</h2>
              {c.cutover_date ? <GlassBadge tone="emerald"><span dir="ltr">{c.cutover_date}</span></GlassBadge> : <GlassBadge tone="amber">{L('Not set', 'غير محدد')}</GlassBadge>}
            </div>
            <p className="mt-1 text-xs text-[color:var(--tx-3)]">
              {L('The first day the books are kept in this app. Reports count SmartLife documents dated before it and documents posted here on or after it. The opening balances are the SmartLife balances as of the day before. It cannot be changed while an opening balance stands, nor moved later than entries already posted here.',
                'أول يوم تُمسك فيه الدفاتر في هذا التطبيق. التقارير تحتسب مستندات SmartLife المؤرخة قبله والمستندات المرحّلة هنا من تاريخه فصاعداً. الأرصدة الافتتاحية هي أرصدة SmartLife في اليوم السابق له. لا يمكن تغييره ما دامت الأرصدة الافتتاحية مرحّلة، ولا تأخيره إلى ما بعد قيود مرحّلة هنا.')}
            </p>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <GlassField label={c.cutover_date ? L('New cutover date', 'تاريخ الانتقال الجديد') : L('Cutover date', 'تاريخ الانتقال')}>
                <GlassInput type="date" dir="ltr" value={date} onChange={e => setDate(e.target.value)} disabled={!!c.opening_balance} />
              </GlassField>
              <GlassField label={L('Reason for the change', 'سبب التغيير')} required={!!changing} className="sm:col-span-2">
                <GlassInput value={reason} maxLength={500} onChange={e => setReason(e.target.value)} disabled={!!c.opening_balance || !c.cutover_date} />
              </GlassField>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <GlassButton onClick={saveCutover} loading={busy === 'cutover'} disabled={!!busy || !date || date === c.cutover_date || !!c.opening_balance || (changing && !reason.trim())}>
                {c.cutover_date ? L('Change cutover date', 'تغيير تاريخ الانتقال') : L('Set cutover date', 'تحديد تاريخ الانتقال')}</GlassButton>
              {c.opening_balance && <span className="text-xs text-[color:var(--tx-3)]">{L('Reverse the opening balance below before changing the date.', 'اعكس الأرصدة الافتتاحية أدناه قبل تغيير التاريخ.')}</span>}
            </div>
            {cutoverError && <div className="mt-3"><Notice tone="error">{errorText(cutoverError, lang)}</Notice></div>}
          </GlassCard>
        )}
      </LoadState>

      <LoadState loading={preview.loading && !p} error={!p ? preview.error : null} lang={lang} onRetry={preview.reload}>
        {p && !p.cutover_date && (
          <GlassCard pad><p className="py-6 text-center text-sm text-[color:var(--tx-3)]">{L('Set a cutover date to see the opening balances.', 'حدّد تاريخ الانتقال لعرض الأرصدة الافتتاحية.')}</p></GlassCard>
        )}
        {p && p.cutover_date && (
          <>
            <GlassCard pad>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Opening balances: preview', 'الأرصدة الافتتاحية: معاينة')}</h2>
                <div className="flex flex-wrap items-center gap-2">
                  {p.balanced ? <GlassBadge tone="emerald">{L('Balances', 'متوازن')}</GlassBadge> : <GlassBadge tone="red">{L('Does not balance', 'غير متوازن')}</GlassBadge>}
                  <GlassButton size="sm" variant="secondary" onClick={() => preview.reload()} loading={preview.loading}>{L('Refresh', 'تحديث')}</GlassButton>
                </div>
              </div>
              <p className="mt-1 text-xs text-[color:var(--tx-3)]">
                {L(`SmartLife balances as of ${day(p.balance_date)}: the year-opening entry of the fiscal year starting ${day(p.fiscal_year_start)} plus every posted entry of that year up to that day. Draft (unposted) entries are left out. Nothing earlier is added. Profit-and-loss accounts carry the year to date; the year is not closed here.`,
                  `أرصدة SmartLife حتى ${day(p.balance_date)}: القيد الافتتاحي للسنة المالية التي تبدأ في ${day(p.fiscal_year_start)} مضافاً إليه كل قيد مرحّل في تلك السنة حتى ذلك اليوم. القيود غير المرحّلة (المسودات) مستبعدة. لا يُضاف شيء أقدم. حسابات الأرباح والخسائر تحمل رصيد السنة حتى تاريخه؛ السنة لا تُقفل هنا.`)}
              </p>
              <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <Stat label={L('Total debit', 'إجمالي المدين')} value={money(p.totals.debit)} />
                <Stat label={L('Total credit', 'إجمالي الدائن')} value={money(p.totals.credit)} />
                <Stat label={L('Difference', 'الفرق')} value={exact(p.totals.difference)} />
                <Stat label={L('Journal lines', 'أسطر القيد')} value={count(p.totals.lines)} />
                <Stat label={L('Accounts without an account here', 'حسابات بلا حساب هنا')} value={count(p.totals.unmapped + p.totals.inactive + p.totals.not_postable)} />
                <Stat label={L('With a balance but no type', 'برصيد وبلا نوع')} value={count(p.totals.without_type)} />
                <Stat label={L('Year-opening entries in SmartLife', 'قيود افتتاحية في SmartLife')} value={count(p.source.year_opening_entries)} />
                <Stat label={L('Draft entries left out', 'مسودات مستبعدة')} value={count(p.source.unposted_left_out)} />
              </div>
              <p className="mt-2 text-xs text-[color:var(--tx-4)]">
                {L(`Last SmartLife entry: ${day(p.source.last_entry_date)}. Last synced: ${moment(p.source.last_synced_at)}. Sync before posting so the balances are current.`,
                  `آخر قيد في SmartLife: ${day(p.source.last_entry_date)}. آخر مزامنة: ${moment(p.source.last_synced_at)}. زامن قبل الترحيل لتكون الأرصدة حديثة.`)}
              </p>
              {!posted && blockers.length > 0 && (
                <div className="mt-3"><Notice tone="warn" role="alert">
                  <p className="font-semibold">{L('Posting is blocked:', 'الترحيل متوقف:')}</p>
                  <ul className="mt-1 list-disc space-y-1 ps-5">{blockers.map(b => <li key={b}>{blockerText(b)}</li>)}</ul>
                </Notice></div>
              )}
              {p.uneven_source_entries && p.uneven_source_entries.count > 0 && (
                <div className="mt-3"><Notice tone="warn">
                  <p>{L(`${count(p.uneven_source_entries.count)} SmartLife entries do not balance on their own. Entry number and difference (debit minus credit):`, `${count(p.uneven_source_entries.count)} قيداً في SmartLife غير متوازن بذاته. رقم القيد والفرق (مدين ناقص دائن):`)}</p>
                  <p className="mt-1 break-words tabular-nums" dir="ltr">{p.uneven_source_entries.entries.map(e => `${e.entry_id} (${day(e.entry_date)}): ${exact(e.difference)}`).join('   ')}</p>
                </Notice></div>
              )}

              <div className="mt-4 flex flex-wrap items-end justify-between gap-3">
                <GlassField label={L('Show', 'عرض')} className="w-full sm:w-72">
                  <GlassSelect value={show} onChange={e => { setShow(e.target.value); setPage(1); }}>
                    <option value="balance">{L('Accounts with a balance', 'الحسابات ذات الأرصدة')}</option>
                    <option value="issues">{L('Only accounts that block posting', 'الحسابات التي تمنع الترحيل فقط')}</option>
                    <option value="all">{L('Every SmartLife account', 'كل حسابات SmartLife')}</option>
                  </GlassSelect>
                </GlassField>
              </div>
              <div className="mt-3">
                {visible.length === 0 ? (
                  <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{show === 'issues' ? L('No account blocks posting.', 'لا يوجد حساب يمنع الترحيل.') : L('No account has a balance for this date.', 'لا يوجد حساب برصيد لهذا التاريخ.')}</p>
                ) : (
                  <TableWrap caption={L('Opening balance per account', 'الرصيد الافتتاحي لكل حساب')}>
                    <thead><tr>
                      <GlassTh>{L('Number', 'الرقم')}</GlassTh><GlassTh>{L('Account in SmartLife', 'الحساب في SmartLife')}</GlassTh>
                      <GlassTh className="!text-end">{L('Debit', 'مدين')}</GlassTh><GlassTh className="!text-end">{L('Credit', 'دائن')}</GlassTh>
                      <GlassTh>{L('Account here', 'الحساب هنا')}</GlassTh><GlassTh>{L('Type', 'النوع')}</GlassTh>
                    </tr></thead>
                    <tbody>
                      {visible.map(r => {
                        const heading = Number(r.own_balance) === 0 && Number(r.balance) !== 0;
                        return (
                          <tr key={r.account_number} className={r.issue ? 'bg-amber-500/10' : undefined}>
                            <GlassTd><span dir="ltr" className="tabular-nums">{r.account_number}</span></GlassTd>
                            <GlassTd className="!whitespace-normal min-w-[200px]">
                              <span style={{ paddingInlineStart: `${Math.min(r.level, 6) * 14}px` }} className={`block ${heading ? 'font-semibold' : ''}`}><bdi>{r.account_name}</bdi>{heading && <span className="ms-2 text-xs font-normal text-[color:var(--tx-4)]">{L('(total of the accounts below)', '(مجموع ما تحته)')}</span>}</span>
                            </GlassTd>
                            <GlassTd className="!text-end"><span dir="ltr" className="tabular-nums">{Number(r.debit) ? money(r.debit) : ''}</span></GlassTd>
                            <GlassTd className="!text-end"><span dir="ltr" className="tabular-nums">{Number(r.credit) ? money(r.credit) : ''}</span></GlassTd>
                            <GlassTd className="!whitespace-normal min-w-[160px]">
                              {r.issue ? <GlassBadge tone="amber">{issueText(r.issue)}</GlassBadge>
                                : r.native_account_id ? accountName({ name: r.native_name, name_ar: r.native_name_ar }, lang) : <span className="text-[color:var(--tx-4)]">—</span>}
                            </GlassTd>
                            <GlassTd>{r.native_account_id ? (r.account_type ? typeLabel(r.account_type, lang) : <GlassBadge tone="neutral">{L('Not set', 'غير محدد')}</GlassBadge>) : ''}</GlassTd>
                          </tr>
                        );
                      })}
                    </tbody>
                  </TableWrap>
                )}
                <Pager page={current} pages={pages} onPage={setPage} lang={lang} total={rows.length} />
              </div>
            </GlassCard>

            <GlassCard pad>
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Post the opening balances', 'ترحيل الأرصدة الافتتاحية')}</h2>
              {posted ? (
                <div className="mt-3 space-y-3">
                  <Notice tone="good">
                    {L(`Posted for ${day(posted.cutover_date)} on ${moment(posted.posted_at)}: ${count(posted.line_count)} lines, total ${money(posted.total)}. Posting again adds nothing.`,
                      `مرحّلة لتاريخ ${day(posted.cutover_date)} في ${moment(posted.posted_at)}: ${count(posted.line_count)} سطراً بإجمالي ${money(posted.total)}. إعادة الترحيل لا تضيف شيئاً.`)}
                  </Notice>
                  <p className="text-xs text-[color:var(--tx-3)]">{L('To correct it, reverse it with a reason. A reversing entry is posted on the same date and a new opening balance can then be posted.', 'لتصحيحها اعكسها مع ذكر السبب. يُرحَّل قيد عكسي بالتاريخ نفسه، ثم يمكن ترحيل أرصدة افتتاحية جديدة.')}</p>
                  <GlassButton variant="danger" onClick={() => { setReverseError(null); setReverse({ reason: '' }); }} disabled={!!busy}>{L('Reverse opening balances', 'عكس الأرصدة الافتتاحية')}</GlassButton>
                </div>
              ) : !mayPost ? (
                <p className="mt-2 text-sm text-[color:var(--tx-3)]">{L('Clear what blocks posting (listed above) first.', 'عالج ما يمنع الترحيل (المذكور أعلاه) أولاً.')}</p>
              ) : (
                <div className="mt-3 space-y-3">
                  <p className="text-sm text-[color:var(--tx-2)]">
                    {L(`One journal entry dated ${day(p.cutover_date)} will be posted: ${count(p.totals.lines)} lines, debit ${money(p.totals.debit)}, credit ${money(p.totals.credit)}. It can be undone only by a reversing entry.`,
                      `سيُرحَّل قيد واحد بتاريخ ${day(p.cutover_date)}: ${count(p.totals.lines)} سطراً، مدين ${money(p.totals.debit)}، دائن ${money(p.totals.credit)}. لا يُلغى إلا بقيد عكسي.`)}
                  </p>
                  {onlyResidue && (
                    <Notice tone="warn">
                      <p>{L(`The balances differ by ${exact(Math.abs(Number(p.totals.difference)))}, less than one halala. It comes from the SmartLife entries listed above, which SmartLife stores with four decimals. Nothing is added automatically. Either correct those entries in SmartLife and sync again, or choose the account that takes this difference; it is then posted as its own labelled line.`,
                        `الأرصدة تختلف بمقدار ${exact(Math.abs(Number(p.totals.difference)))}، أي أقل من هللة واحدة. مصدره قيود SmartLife المذكورة أعلاه، المخزّنة بأربع خانات عشرية. لا يُضاف شيء تلقائياً. إما أن تُصحَّح تلك القيود في SmartLife ثم تُزامَن، أو اختر الحساب الذي يتحمل هذا الفرق؛ فيُرحَّل عندها في سطر مستقل موصوف.`)}</p>
                      <div className="mt-3">
                        {chart.loading && !chart.data ? <span role="status">{L('Loading accounts…', 'جارٍ تحميل الحسابات…')}</span>
                          : <AccountPicker id="rounding-account" accounts={postable} value={rounding} onChange={setRounding} lang={lang} label={L('Account that takes the difference', 'الحساب الذي يتحمل الفرق')} />}
                        {recorded && rounding === recorded && (
                          <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('This is the account recorded on the Decisions tab. You can still choose another here.', 'هذا هو الحساب المسجَّل في تبويب القرارات. يمكنك اختيار غيره هنا.')}</p>
                        )}
                      </div>
                    </Notice>
                  )}
                  <GlassField label={<span>{L('To confirm, type: ', 'للتأكيد اكتب: ')}<span dir="ltr" className="font-mono text-[color:var(--tx)]">{p.confirmation_text}</span></span>} required className="max-w-md">
                    <GlassInput dir="ltr" value={typed} onChange={e => setTyped(e.target.value)} autoComplete="off" spellCheck={false} />
                  </GlassField>
                  {postError && <Notice tone="error">{errorText(postError, lang)}</Notice>}
                  <GlassButton onClick={post} loading={busy === 'post'} disabled={!confirmOk || !!busy}>{L('Post opening balances', 'ترحيل الأرصدة الافتتاحية')}</GlassButton>
                </div>
              )}
            </GlassCard>
          </>
        )}
      </LoadState>

      {reverse && (
        <GlassModal title={L('Reverse opening balances', 'عكس الأرصدة الافتتاحية')} onClose={() => !busy && setReverse(null)}
          footer={<>
            <GlassButton variant="secondary" onClick={() => setReverse(null)} disabled={!!busy}>{L('Cancel', 'إلغاء')}</GlassButton>
            <GlassButton variant="danger" onClick={doReverse} loading={busy === 'reverse'} disabled={!reverse.reason.trim()}>{L('Reverse', 'عكس')}</GlassButton>
          </>}>
          <div className="space-y-3">
            {reverseError && <Notice tone="error">{errorText(reverseError, lang)}</Notice>}
            <p className="text-sm text-[color:var(--tx-2)]">{L('A reversing entry is posted on the cutover date. Every account returns to what it was before the opening balance. Documents posted since are not touched.', 'يُرحَّل قيد عكسي بتاريخ الانتقال. يعود كل حساب إلى ما كان عليه قبل الأرصدة الافتتاحية. المستندات المرحّلة بعدها لا تُمَس.')}</p>
            <GlassField label={L('Reason (kept in the audit trail)', 'السبب (يُحفظ في سجل التدقيق)')} required>
              <GlassTextarea value={reverse.reason} maxLength={500} onChange={e => setReverse({ reason: e.target.value })} />
            </GlassField>
          </div>
        </GlassModal>
      )}
    </div>
  );
}
