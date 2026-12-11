'use client';

/* Chart of accounts: import from SmartLife (repeatable), search, and edit name, type, postable and active.
   A type is never set by the import unless SmartLife supplies one that maps to exactly one type here. */

import { useMemo, useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassField, GlassModal, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, Stat, TableWrap, Pager, count, errorText, typeLabel, accountName, TYPE_LABEL } from './shared';
import TypeSuggestions from './TypeSuggestions';

const PAGE_SIZE = 50;

export default function ChartTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload } = useLoad('/chart');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState(null);   // { account, form }
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState(null);

  const accounts = (data && data.accounts) || [];
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return accounts.filter(a => {
      if (filter === 'untyped' && a.account_type) return false;
      if (filter === 'headings' && a.is_postable) return false;
      if (filter === 'postable' && !a.is_postable) return false;
      if (filter === 'inactive' && a.is_active) return false;
      if (filter === 'edited' && !(a.local_edits || []).length) return false;
      if (TYPE_LABEL[filter] && a.account_type !== filter) return false;
      if (!q) return true;
      return a.account_code.toLowerCase().includes(q) || (a.name || '').toLowerCase().includes(q) || (a.name_ar || '').includes(search.trim());
    });
  }, [accounts, search, filter]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const rows = shown.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  async function runImport() {
    setBusy(true); setActionError(null); setResult(null);
    try {
      const done = await api('/chart', { method: 'POST', body: { action: 'import' } });
      setResult(done.result);
      toast(L('Chart import finished', 'اكتمل استيراد الدليل'), 'success');
      await reload();
    } catch (e) { setActionError(e); }
    finally { setBusy(false); }
  }

  function openEdit(account) {
    setFormError(null);
    setEditing({ account, form: { name: account.name || '', name_ar: account.name_ar || '', account_type: account.account_type || '', is_postable: account.is_postable, is_active: account.is_active, below: false } });
  }

  async function save() {
    const { account, form } = editing;
    const body = {};
    if (form.name.trim() !== (account.name || '')) body.name = form.name;
    if (form.name_ar.trim() !== (account.name_ar || '')) body.name_ar = form.name_ar;
    if (form.account_type !== (account.account_type || '')) body.account_type = form.account_type;
    if (form.is_postable !== account.is_postable) body.is_postable = form.is_postable;
    if (form.is_active !== account.is_active) body.is_active = form.is_active;
    if (form.below && form.account_type) { body.account_type = form.account_type; body.apply_type_to_untyped_descendants = true; }
    if (!Object.keys(body).length) { setEditing(null); return; }
    setSaving(true); setFormError(null);
    try {
      const done = await api(`/chart/${account.id}`, { method: 'PATCH', body });
      toast(done.descendants_typed ? L(`Saved. Type also set on ${done.descendants_typed} accounts below.`, `تم الحفظ. حُدّد النوع أيضاً لـ ${done.descendants_typed} حساباً تحته.`) : L('Saved', 'تم الحفظ'), 'success');
      setEditing(null);
      await reload();
    } catch (e) { setFormError(e); }
    finally { setSaving(false); }
  }

  const summary = data && data.summary;

  return (
    <LoadState loading={loading && !data} error={!data ? error : null} lang={lang} onRetry={reload}>
      {data && (
        <div className="space-y-4">
          <GlassCard pad>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Import from SmartLife', 'الاستيراد من SmartLife')}</h2>
                <p className="mt-1 text-xs text-[color:var(--tx-3)]">
                  {L('Copies every SmartLife account by its number. Safe to repeat: it adds what is missing, follows renames of accounts nobody edited here, keeps every name or type changed here, and never deletes. The parent of an account is taken from the numbering. SmartLife\'s synced list carries no account type, and a type is never guessed: set it on the top-level accounts and apply it to the accounts below.',
                    'ينسخ كل حساب في SmartLife برقمه. يمكن تكراره بأمان: يضيف الناقص، ويتبع إعادة تسمية الحسابات التي لم تُعدَّل هنا، ويُبقي كل اسم أو نوع عُدّل هنا، ولا يحذف شيئاً. يُؤخذ الحساب الأب من الترقيم. القائمة المتزامنة من SmartLife لا تحمل نوع الحساب، والنوع لا يُخمَّن: حدّده للحسابات الرئيسية ثم طبّقه على ما تحتها.')}
                </p>
              </div>
              <GlassButton onClick={runImport} loading={busy} disabled={busy}>{accounts.some(a => a.source_system) ? L('Import again', 'استيراد مرة أخرى') : L('Import chart', 'استيراد الدليل')}</GlassButton>
            </div>
            {actionError && <div className="mt-3"><Notice tone="error">{errorText(actionError, lang)}</Notice></div>}
            {result && (
              <div className="mt-3"><Notice tone="good">
                {L(`SmartLife accounts: ${count(result.source_accounts)}. Created ${count(result.created)}, linked to existing ${count(result.linked_existing)}, renamed ${count(result.renamed)}, local names kept ${count(result.kept_local_names)}, parents set ${count(result.parents_set)}, headings marked ${count(result.headings_marked)}. Without a type: ${count(result.without_type)}. No longer in SmartLife (kept here): ${count(result.no_longer_in_source)}.`,
                  `حسابات SmartLife: ${count(result.source_accounts)}. أُنشئ ${count(result.created)}، رُبط بموجود ${count(result.linked_existing)}، أُعيدت تسمية ${count(result.renamed)}، أُبقيت أسماء محلية ${count(result.kept_local_names)}، حُدّد الأب لـ ${count(result.parents_set)}، عُلّمت حسابات رئيسية ${count(result.headings_marked)}. بلا نوع: ${count(result.without_type)}. لم تعد في SmartLife (باقية هنا): ${count(result.no_longer_in_source)}.`)}
              </Notice></div>
            )}
            <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-5">
              <Stat label={L('Accounts', 'الحسابات')} value={count(summary.total)} />
              <Stat label={L('From SmartLife', 'من SmartLife')} value={count(summary.imported)} />
              <Stat label={L('Without a type', 'بلا نوع')} value={count(summary.without_type)} />
              <Stat label={L('Headings', 'حسابات رئيسية')} value={count(summary.headings)} />
              <Stat label={L('Inactive', 'غير نشطة')} value={count(summary.inactive)} />
            </div>
          </GlassCard>

          {accounts.length > 0 && <TypeSuggestions lang={lang} onChanged={reload} />}

          <GlassCard pad>
            {accounts.length === 0 ? (
              <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No accounts yet. Import the chart from SmartLife to begin.', 'لا توجد حسابات بعد. استورد الدليل من SmartLife للبدء.')}</p>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <GlassField label={L('Search by number or name', 'بحث برقم الحساب أو اسمه')}>
                    <GlassInput type="search" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} autoComplete="off" />
                  </GlassField>
                  <GlassField label={L('Show', 'عرض')}>
                    <GlassSelect value={filter} onChange={e => { setFilter(e.target.value); setPage(1); }}>
                      <option value="all">{L('All accounts', 'كل الحسابات')}</option>
                      <option value="untyped">{L('Without a type', 'بلا نوع')}</option>
                      <option value="headings">{L('Headings only', 'الحسابات الرئيسية فقط')}</option>
                      <option value="postable">{L('Postable only', 'القابلة للترحيل فقط')}</option>
                      <option value="inactive">{L('Inactive', 'غير النشطة')}</option>
                      <option value="edited">{L('Edited here', 'المعدّلة هنا')}</option>
                      {Object.keys(TYPE_LABEL).map(t => <option key={t} value={t}>{typeLabel(t, lang)}</option>)}
                    </GlassSelect>
                  </GlassField>
                </div>
                <div className="mt-3">
                  {rows.length === 0 ? (
                    <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No account matches.', 'لا يوجد حساب مطابق.')}</p>
                  ) : (
                    <TableWrap caption={L('Chart of accounts', 'دليل الحسابات')}>
                      <thead><tr>
                        <GlassTh>{L('Number', 'الرقم')}</GlassTh><GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Type', 'النوع')}</GlassTh>
                        <GlassTh>{L('Status', 'الحالة')}</GlassTh><GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                      </tr></thead>
                      <tbody>
                        {rows.map(a => (
                          <tr key={a.id}>
                            <GlassTd><span dir="ltr" className="tabular-nums">{a.account_code}</span></GlassTd>
                            <GlassTd className="!whitespace-normal min-w-[220px]">
                              <span style={{ paddingInlineStart: `${Math.min(a.level, 6) * 14}px` }} className={`block ${a.is_postable ? '' : 'font-semibold'}`}>{accountName(a, lang)}</span>
                            </GlassTd>
                            <GlassTd>{a.account_type ? typeLabel(a.account_type, lang) : <GlassBadge tone="amber">{L('Not set', 'غير محدد')}</GlassBadge>}</GlassTd>
                            <GlassTd>
                              <span className="flex flex-wrap gap-1">
                                {!a.is_postable && <GlassBadge tone="neutral">{L('Heading', 'رئيسي')}</GlassBadge>}
                                {!a.is_active && <GlassBadge tone="red">{L('Inactive', 'غير نشط')}</GlassBadge>}
                                {(a.posting_keys || []).length > 0 && <GlassBadge tone="cyan">{L('Posting account', 'حساب ترحيل')}</GlassBadge>}
                                {(a.local_edits || []).length > 0 && <GlassBadge tone="neutral">{L('Edited here', 'معدّل هنا')}</GlassBadge>}
                                {!a.source_system && <GlassBadge tone="neutral">{L('Created here', 'أُنشئ هنا')}</GlassBadge>}
                              </span>
                            </GlassTd>
                            <GlassTd><GlassButton size="sm" variant="secondary" onClick={() => openEdit(a)} aria-label={L(`Edit account ${a.account_code}`, `تعديل الحساب ${a.account_code}`)}>{L('Edit', 'تعديل')}</GlassButton></GlassTd>
                          </tr>
                        ))}
                      </tbody>
                    </TableWrap>
                  )}
                  <Pager page={current} pages={pages} onPage={setPage} lang={lang} total={shown.length} />
                </div>
              </>
            )}
          </GlassCard>

          {editing && (
            <GlassModal title={<span>{L('Account', 'الحساب')} <span dir="ltr">{editing.account.account_code}</span></span>} onClose={() => !saving && setEditing(null)}
              footer={<>
                <GlassButton variant="secondary" onClick={() => setEditing(null)} disabled={saving}>{L('Cancel', 'إلغاء')}</GlassButton>
                <GlassButton onClick={save} loading={saving}>{L('Save', 'حفظ')}</GlassButton>
              </>}>
              <div className="space-y-3">
                {formError && <Notice tone="error">{errorText(formError, lang)}</Notice>}
                <GlassField label={L('Name', 'الاسم')} required>
                  <GlassInput value={editing.form.name} maxLength={200} onChange={e => setEditing(s => ({ ...s, form: { ...s.form, name: e.target.value } }))} />
                </GlassField>
                <GlassField label={L('Name in Arabic', 'الاسم بالعربية')}>
                  <GlassInput dir="rtl" value={editing.form.name_ar} maxLength={200} onChange={e => setEditing(s => ({ ...s, form: { ...s.form, name_ar: e.target.value } }))} />
                </GlassField>
                {editing.account.source_name && (
                  <p className="text-xs text-[color:var(--tx-3)]">{L('Name in SmartLife: ', 'الاسم في SmartLife: ')}<bdi>{editing.account.source_name}</bdi></p>
                )}
                <GlassField label={L('Type', 'النوع')}>
                  <GlassSelect value={editing.form.account_type} onChange={e => setEditing(s => ({ ...s, form: { ...s.form, account_type: e.target.value } }))}>
                    <option value="">{L('Not set', 'غير محدد')}</option>
                    {Object.keys(TYPE_LABEL).map(t => <option key={t} value={t}>{typeLabel(t, lang)}</option>)}
                  </GlassSelect>
                </GlassField>
                <label className="flex items-start gap-2 text-sm text-[color:var(--tx-2)]">
                  <input type="checkbox" className="mt-1" checked={editing.form.below} disabled={!editing.form.account_type}
                    onChange={e => setEditing(s => ({ ...s, form: { ...s.form, below: e.target.checked } }))} />
                  <span>{L('Also give this type to every account below that has no type yet', 'طبّق هذا النوع أيضاً على كل حساب تحته ليس له نوع بعد')}</span>
                </label>
                <label className="flex items-start gap-2 text-sm text-[color:var(--tx-2)]">
                  <input type="checkbox" className="mt-1" checked={editing.form.is_postable} onChange={e => setEditing(s => ({ ...s, form: { ...s.form, is_postable: e.target.checked } }))} />
                  <span>{L('Can be posted to (clear it for a heading that only totals the accounts below)', 'يقبل الترحيل (ألغِ التحديد للحساب الرئيسي الذي يجمع ما تحته فقط)')}</span>
                </label>
                <label className="flex items-start gap-2 text-sm text-[color:var(--tx-2)]">
                  <input type="checkbox" className="mt-1" checked={editing.form.is_active} onChange={e => setEditing(s => ({ ...s, form: { ...s.form, is_active: e.target.checked } }))} />
                  <span>{L('Active', 'نشط')}</span>
                </label>
                <p className="text-xs text-[color:var(--tx-4)]">{L('A change made here is kept when the chart is imported again.', 'ما يُعدَّل هنا يبقى عند إعادة استيراد الدليل.')}</p>
              </div>
            </GlassModal>
          )}
        </div>
      )}
    </LoadState>
  );
}
