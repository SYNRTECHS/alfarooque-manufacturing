'use client';

/* Evidence for one posting key: the accounts SmartLife's own documents used on that side, grouped by heading, with
   the ledger balance and how many imported journal lines used each. One account is recommended only when the evidence
   leaves exactly one; otherwise the panel says so and recommends none. Mapping an account and creating a dedicated
   account are both explicit buttons: nothing is mapped or created by looking.
   The rules live in the database (supabase/acc-schema-v21-setup-suggestions.sql). */

import { useState } from 'react';
import { GlassBadge, GlassButton, GlassInput, GlassField, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, Notice, TableWrap, count, money, day, errorText, typeLabel, accountName, keyLabel } from './shared';

const DOC_LABEL = {
  sales: ['sales-invoice entries', 'قيود فواتير المبيعات'], purchases: ['purchase-invoice entries', 'قيود فواتير المشتريات'], catch_receipt: ['receipt-voucher entries', 'قيود سندات القبض'],
};
const SHORT = 8;

export default function PostingEvidence({ lang, rec, balanceDate, onMap, mapping, onCreated }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState({});      // heading id → true: show every evidence account
  const [below, setBelow] = useState({});            // heading id → { loading, error, accounts }
  const [creating, setCreating] = useState(null);    // { heading, code, name, name_ar }
  const [saving, setSaving] = useState(false);
  const [createError, setCreateError] = useState(null);

  if (!rec) return null;
  const doc = DOC_LABEL[rec.evidence_entry_type] ? L(DOC_LABEL[rec.evidence_entry_type][0], DOC_LABEL[rec.evidence_entry_type][1]) : rec.evidence_entry_type;
  const side = rec.evidence_side === 'debit' ? L('debit', 'المدين') : L('credit', 'الدائن');
  const recommended = rec.recommended_account_id ? rec.groups.flatMap(g => g.accounts).find(a => a.id === rec.recommended_account_id) : null;
  const others = (rec.other_keys || '').split(',').filter(Boolean).map(k => keyLabel(k, lang)).join(L(', ', '، '));

  const reason = {
    already_mapped: L('This key is mapped. The evidence is shown for reference.', 'هذا المفتاح مربوط. يُعرض الدليل للاطلاع.'),
    no_evidence: L(`SmartLife's ${doc} in the ledger copy show no account on the ${side} side that could be used here. Nothing is recommended; choose from the ${count(rec.valid_candidates)} valid accounts.`,
      `لا تُظهر ${doc} في نسخة دفتر SmartLife أي حساب في جانب ${side} يصلح هنا. لا توصية؛ اختر من الحسابات الصالحة وعددها ${count(rec.valid_candidates)}.`),
    types_missing: L(`${count(rec.evidence_accounts_without_type)} of the ${count(rec.evidence_accounts)} accounts SmartLife's ${doc} used on the ${side} side have no type yet, so they cannot be told apart. Set the account types first. Nothing is recommended.`,
      `${count(rec.evidence_accounts_without_type)} من ${count(rec.evidence_accounts)} حساباً استخدمتها ${doc} في جانب ${side} بلا نوع بعد، فلا يمكن التمييز بينها. حدّد أنواع الحسابات أولاً. لا توصية.`),
    several_accounts: L(`The evidence does not single one out: SmartLife's ${doc} used ${count(rec.evidence_accounts)} such accounts under ${count(rec.evidence_headings)} heading(s) on the ${side} side. Nothing is recommended. Choose one of them, or create a dedicated account under a heading and map that.`,
      `الدليل لا يحدّد حساباً واحداً: استخدمت ${doc} ${count(rec.evidence_accounts)} حساباً من هذا النوع تحت ${count(rec.evidence_headings)} حساب رئيسي في جانب ${side}. لا توصية. اختر أحدها، أو أنشئ حساباً مخصصاً تحت حساب رئيسي واربطه.`),
    account_mapped_to_other_key: L(`The one account the evidence points to is already mapped to ${others}. Nothing is recommended.`, `الحساب الوحيد الذي يشير إليه الدليل مربوط بالفعل بـ ${others}. لا توصية.`),
    same_account_for_other_key: L(`The evidence points to one account, but the same account is the only evidence for ${others} too, and two keys cannot share it. Nothing is recommended: decide which key it serves.`,
      `يشير الدليل إلى حساب واحد، لكنه الدليل الوحيد أيضاً لـ ${others}، ولا يشترك مفتاحان في حساب. لا توصية: حدّد أي مفتاح يخدمه.`),
    sole_account: L(`All ${count(rec.evidence_lines)} lines that SmartLife's ${count(rec.evidence_entries)} ${doc} posted on the ${side} side to an account of an accepted type went to one account.`,
      `جميع الأسطر الـ ${count(rec.evidence_lines)} التي رحّلتها ${doc} (${count(rec.evidence_entries)}) في جانب ${side} إلى حساب من نوع مقبول ذهبت إلى حساب واحد.`),
  }[rec.reason] || rec.reason;

  async function showBelow(heading) {
    setBelow(b => ({ ...b, [heading.id]: { loading: true } }));
    try {
      const data = await api(`/recommendations?heading=${encodeURIComponent(heading.id)}`);
      setBelow(b => ({ ...b, [heading.id]: { accounts: data.accounts } }));
    } catch (e) { setBelow(b => ({ ...b, [heading.id]: { error: e } })); }
  }

  async function create() {
    setSaving(true); setCreateError(null);
    try {
      const done = await api('/recommendations', { method: 'POST', body: { action: 'create_account', account_code: creating.code, name: creating.name, name_ar: creating.name_ar, parent_id: creating.heading.id } });
      toast(L(`Account ${done.account.account_code} created. It is not mapped: choose it for the key when you are ready.`, `أُنشئ الحساب ${done.account.account_code}. لم يُربط: اختره للمفتاح عندما تكون جاهزاً.`), 'success');
      setCreating(null); setBelow({});
      if (onCreated) onCreated();
    } catch (e) { setCreateError(e); }
    finally { setSaving(false); }
  }

  const fits = account => !!account.account_type && rec.types.includes(account.account_type);
  const table = (accounts, caption, withEvidence) => (
    <TableWrap caption={caption}>
      <thead><tr>
        <GlassTh>{L('Number', 'الرقم')}</GlassTh><GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Type', 'النوع')}</GlassTh>
        {withEvidence && <GlassTh>{L(`Lines from ${doc}`, `أسطر ${doc}`)}</GlassTh>}
        <GlassTh>{L('All imported lines', 'كل الأسطر المستوردة')}</GlassTh><GlassTh>{L('Ledger balance', 'رصيد الدفتر')}</GlassTh>
        <GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
      </tr></thead>
      <tbody>
        {accounts.map(a => (
          <tr key={a.id}>
            <GlassTd><span dir="ltr" className="tabular-nums">{a.account_code}</span></GlassTd>
            <GlassTd className="!whitespace-normal min-w-[160px]">{accountName(a, lang)}</GlassTd>
            <GlassTd>{a.account_type ? typeLabel(a.account_type, lang) : <GlassBadge tone="amber">{L('Not set', 'غير محدد')}</GlassBadge>}</GlassTd>
            {withEvidence && <GlassTd><span dir="ltr" className="tabular-nums">{count(a.evidence_lines)}</span></GlassTd>}
            <GlassTd><span dir="ltr" className="tabular-nums">{count(a.ledger_lines)}</span></GlassTd>
            <GlassTd><span dir="ltr" className="tabular-nums">{a.balance === null || a.balance === undefined ? L('Not available', 'غير متاح') : money(a.balance)}</span></GlassTd>
            <GlassTd>
              {(a.mapped_keys || []).length > 0
                ? <GlassBadge tone="cyan">{a.mapped_keys.map(k => keyLabel(k, lang)).join(L(', ', '، '))}</GlassBadge>
                : fits(a) && !rec.mapped_account_id
                  ? <GlassButton size="sm" variant="secondary" disabled={!!mapping} loading={mapping === a.id} onClick={() => onMap(a)}
                    aria-label={L(`Map ${keyLabel(rec.key, 'en')} to account ${a.account_code}`, `ربط ${keyLabel(rec.key, 'ar')} بالحساب ${a.account_code}`)}>{L('Map this account', 'ربط هذا الحساب')}</GlassButton>
                  : null}
            </GlassTd>
          </tr>
        ))}
      </tbody>
    </TableWrap>
  );

  return (
    <div className="mt-3 border-t border-[color:var(--bd)] pt-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 text-sm text-[color:var(--tx-2)]">
          <span className="font-semibold text-[color:var(--tx)]">{L('Evidence: ', 'الدليل: ')}</span>{reason}
          {recommended && (
            <span className="mt-2 flex flex-wrap items-center gap-2">
              <GlassBadge tone="emerald">{L('Recommended', 'موصى به')}</GlassBadge>
              <span><span dir="ltr" className="tabular-nums">{recommended.account_code}</span> — {accountName(recommended, lang)}</span>
              <GlassButton size="sm" disabled={!!mapping} loading={mapping === recommended.id} onClick={() => onMap(recommended)}>{L('Map this account', 'ربط هذا الحساب')}</GlassButton>
            </span>
          )}
        </div>
        {rec.groups.length > 0 && (
          <GlassButton size="sm" variant="secondary" aria-expanded={open} onClick={() => setOpen(o => !o)}>{open ? L('Hide evidence', 'إخفاء الدليل') : L('Show evidence', 'عرض الدليل')}</GlassButton>
        )}
      </div>

      {open && (
        <div className="mt-3 space-y-4">
          <p className="text-xs text-[color:var(--tx-4)]">
            {L(`Posted SmartLife entries only (drafts are left out). Balances are as of ${day(balanceDate)}. A line count says how often SmartLife used an account, not which account is right for this key.`,
              `القيود المرحّلة في SmartLife فقط (المسودات مستبعدة). الأرصدة كما في ${day(balanceDate)}. عدد الأسطر يبيّن كم مرة استخدم SmartLife الحساب، لا أيّ حساب هو الصحيح لهذا المفتاح.`)}
          </p>
          {rec.groups.map((group, index) => {
            const heading = group.heading;
            const all = expanded[heading ? heading.id : index];
            const shown = all ? group.accounts : group.accounts.slice(0, SHORT);
            const more = heading ? below[heading.id] : null;
            return (
              <div key={heading ? heading.id : index} className="rounded-xl border border-[color:var(--bd-2)] p-3">
                <p className="text-sm text-[color:var(--tx)]">
                  {heading
                    ? <><span className="font-semibold"><span dir="ltr" className="tabular-nums">{heading.account_code}</span> — {accountName(heading, lang)}</span>{' '}
                      {!heading.is_postable && <GlassBadge tone="neutral">{L('Heading: cannot be mapped itself', 'حساب رئيسي: لا يُربط هو نفسه')}</GlassBadge>}</>
                    : <span className="font-semibold">{L('Accounts with no heading above them', 'حسابات بلا حساب رئيسي فوقها')}</span>}
                </p>
                <p className="mt-1 text-xs text-[color:var(--tx-3)]">
                  {L(`${count(group.evidence_accounts)} of its ${count(group.postable_children)} postable accounts were used: ${count(group.evidence_lines)} lines.`,
                    `استُخدم ${count(group.evidence_accounts)} من حساباته القابلة للترحيل وعددها ${count(group.postable_children)}: ${count(group.evidence_lines)} سطراً.`)}
                </p>
                <div className="mt-2">{table(shown, L(`Accounts used under ${heading ? heading.account_code : '-'}`, `الحسابات المستخدمة تحت ${heading ? heading.account_code : '-'}`), true)}</div>
                <div className="mt-2 flex flex-wrap gap-2">
                  {group.accounts.length > SHORT && (
                    <GlassButton size="sm" variant="secondary" onClick={() => setExpanded(e => ({ ...e, [heading ? heading.id : index]: !all }))}>
                      {all ? L('Show fewer', 'عرض أقل') : L(`Show all ${count(group.accounts.length)} used`, `عرض كل المستخدمة (${count(group.accounts.length)})`)}
                    </GlassButton>
                  )}
                  {heading && !more && (
                    <GlassButton size="sm" variant="secondary" onClick={() => showBelow(heading)}>{L('List every postable account under this heading', 'عرض كل الحسابات القابلة للترحيل تحت هذا الحساب')}</GlassButton>
                  )}
                  {heading && !rec.mapped_account_id && !(creating && creating.heading.id === heading.id) && (
                    <GlassButton size="sm" variant="secondary" onClick={() => { setCreating({ heading, code: '', name: '', name_ar: '' }); setCreateError(null); }}>
                      {L('Create a dedicated account under this heading…', 'إنشاء حساب مخصص تحت هذا الحساب…')}
                    </GlassButton>
                  )}
                </div>
                {more && more.loading && <p role="status" className="mt-2 text-sm text-[color:var(--tx-3)]">{L('Loading…', 'جارٍ التحميل…')}</p>}
                {more && more.error && <div className="mt-2"><Notice tone="error" action={<GlassButton size="sm" variant="secondary" onClick={() => showBelow(heading)}>{L('Retry', 'إعادة المحاولة')}</GlassButton>}>{errorText(more.error, lang)}</Notice></div>}
                {more && more.accounts && (
                  <div className="mt-3">
                    <p className="mb-2 text-xs text-[color:var(--tx-3)]">{L(`Every postable account under ${heading.account_code}: ${count(more.accounts.length)}.`, `كل الحسابات القابلة للترحيل تحت ${heading.account_code}: ${count(more.accounts.length)}.`)}</p>
                    {more.accounts.length === 0
                      ? <p className="text-sm text-[color:var(--tx-3)]">{L('None.', 'لا يوجد.')}</p>
                      : <div className="max-h-96 overflow-y-auto">{table(more.accounts, L(`Every postable account under ${heading.account_code}`, `كل الحسابات القابلة للترحيل تحت ${heading.account_code}`), false)}</div>}
                  </div>
                )}
                {creating && heading && creating.heading.id === heading.id && (
                  <div className="mt-3 space-y-3 rounded-xl border border-[color:var(--bd-2)] p-3">
                    <p className="text-xs text-[color:var(--tx-3)]">
                      {L(`A new postable account under ${heading.account_code}. It takes the heading's type, starts with no balance and is not mapped to anything: mapping stays a separate step. The balances SmartLife holds on the accounts above stay on those accounts.`,
                        `حساب جديد قابل للترحيل تحت ${heading.account_code}. يأخذ نوع الحساب الرئيسي، ويبدأ بلا رصيد، ولا يُربط بشيء: الربط خطوة مستقلة. أرصدة SmartLife على الحسابات أعلاه تبقى على تلك الحسابات.`)}
                    </p>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <GlassField label={L('Account number', 'رقم الحساب')} required><GlassInput dir="ltr" value={creating.code} maxLength={40} onChange={e => setCreating(s => ({ ...s, code: e.target.value }))} /></GlassField>
                      <GlassField label={L('Name', 'الاسم')} required><GlassInput value={creating.name} maxLength={200} onChange={e => setCreating(s => ({ ...s, name: e.target.value }))} /></GlassField>
                      <GlassField label={L('Name in Arabic', 'الاسم بالعربية')}><GlassInput dir="rtl" value={creating.name_ar} maxLength={200} onChange={e => setCreating(s => ({ ...s, name_ar: e.target.value }))} /></GlassField>
                    </div>
                    {createError && <Notice tone="error">{errorText(createError, lang)}</Notice>}
                    <div className="flex flex-wrap gap-2">
                      <GlassButton size="sm" loading={saving} disabled={saving || !creating.code.trim() || !creating.name.trim()} onClick={create}>{L('Create account', 'إنشاء الحساب')}</GlassButton>
                      <GlassButton size="sm" variant="secondary" disabled={saving} onClick={() => setCreating(null)}>{L('Cancel', 'إلغاء')}</GlassButton>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
