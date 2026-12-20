'use client';

/* Add / edit one account of the chart (v32 acc_ledger_save_account). Administrators only (the server decides again).
   The number is suggested as the next free one under the chosen parent. An account with history keeps its number;
   changing its type or parent is an administrator correction that needs a reason. Opening balances are not posted
   here: the form shows the account's balance on the day before the cutover, which Accounting setup posts as the
   opening balance (Settings > Accounting setup). */

import { useEffect, useMemo, useState } from 'react';
import { GlassModal, GlassButton, GlassInput, GlassSelect, GlassTextarea, GlassField, toast } from '@/components/glass';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import { ACCOUNT_TYPES, formatAmount } from '@/lib/ledgerCore';

const TYPE_AR = { Asset: 'أصول', Liability: 'خصوم', Equity: 'حقوق ملكية', Revenue: 'إيرادات', Expense: 'مصروفات' };

export default function AccountForm({ account, parentId, accounts, branches, cutoverDate, lang, onClose, onSaved, readOnly = false }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const editing = !!account;
  const [form, setForm] = useState(() => ({
    account_code: account?.account_code || '', name: account?.name || '', name_ar: account?.name_ar || '',
    account_type: account?.account_type || '', parent_id: editing ? account.parent_id || '' : parentId || '',
    branch_id: account?.branch_id || '', currency: account?.currency || 'SAR', is_active: account ? account.is_active : true,
    description: account?.description || '', reason: '', admin_correction: false,
  }));
  const [usage, setUsage] = useState(null);
  const [opening, setOpening] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [mapHistory, setMapHistory] = useState(false);   // the number already carries imported history (administrator mapping)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));

  /* below the account itself (to refuse a cycle on screen too) */
  const blocked = useMemo(() => {
    if (!editing) return new Set();
    const out = new Set([account.id]);
    let grew = true;
    while (grew) { grew = false; for (const a of accounts) if (a.parent_id && out.has(a.parent_id) && !out.has(a.id)) { out.add(a.id); grew = true; } }
    return out;
  }, [accounts, account, editing]);
  const parents = useMemo(() => accounts.filter(a => !blocked.has(a.id) && (a.is_active || a.id === form.parent_id)), [accounts, blocked, form.parent_id]);

  useEffect(() => {
    if (!editing) return;
    voucherRequest(`/api/chart-of-accounts/${account.id}`).then(r => setUsage(r.usage)).catch(() => setUsage(null));
    if (cutoverDate) {
      const d = new Date(Date.parse(`${cutoverDate}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
      voucherRequest(`/api/chart-of-accounts/statement?account=${encodeURIComponent(account.account_code)}&from=${d}&to=${d}`)
        .then(r => setOpening({ date: d, value: r.closing })).catch(() => setOpening(null));
    }
  }, [editing, account, cutoverDate]);

  /* a suggested number whenever the parent changes on a new account */
  useEffect(() => {
    if (editing || readOnly) return;
    let alive = true;
    voucherRequest(`/api/chart-of-accounts/next-number${form.parent_id ? `?parent=${form.parent_id}` : ''}`)
      .then(r => { if (alive) setForm(f => ({ ...f, account_code: r.account_code })); }).catch(() => {});
    return () => { alive = false; };
  }, [editing, form.parent_id]);

  const used = usage && (usage.native_lines > 0 || usage.imported_lines > 0 || usage.voucher_lines > 0 || (usage.posting_keys || []).length > 0 || usage.money_accounts > 0 || usage.imported);
  /* history of the account or of any account below it: moving or retyping it is an administrator correction */
  const history = used || (usage && usage.subtree_lines > 0);
  const structural = editing && ((form.account_type || null) !== (account.account_type || null) || (form.parent_id || null) !== (account.parent_id || null));
  const needsCorrection = editing && history && structural;

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const body = { name: form.name, name_ar: form.name_ar, account_type: form.account_type || null, parent_id: form.parent_id || null,
        branch_id: form.branch_id || null, currency: form.currency, description: form.description };
      if (!editing) body.is_active = form.is_active;   // an existing account changes state only through Deactivate / Restore
      if (!editing || !used) body.account_code = form.account_code;
      if (needsCorrection) { body.admin_correction = true; body.reason = form.reason; }
      else if (form.reason) body.reason = form.reason;
      if (mapHistory) { body.map_history = true; body.reason = form.reason; }
      if (editing) body.expected_updated_at = account.updated_at;
      const r = editing ? await voucherRequest(`/api/chart-of-accounts/${account.id}`, 'PATCH', body) : await voucherRequest('/api/chart-of-accounts', 'POST', body);
      toast(editing ? L('Account saved.', 'تم حفظ الحساب.') : L('Account created.', 'تم إنشاء الحساب.'), 'success');
      onSaved(r.account);
    } catch (err) { if (err.code === 'ACCOUNT_NUMBER_HAS_HISTORY') setMapHistory(true); setError(err); }
    finally { setBusy(false); }
  }

  return (
    <GlassModal title={readOnly ? L('Account', 'الحساب') : editing ? L('Edit account', 'تعديل الحساب') : L('Add account', 'إضافة حساب')} onClose={onClose} wide>
      <form onSubmit={submit} className="space-y-4">
        <fieldset disabled={readOnly} className="space-y-4 min-w-0">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <GlassField label={L('Parent account', 'الحساب الرئيسي')}>
            <GlassSelect value={form.parent_id} onChange={e => set('parent_id', e.target.value)} disabled={busy}>
              <option value="">{L('None (top level)', 'لا يوجد (مستوى أعلى)')}</option>
              {parents.map(a => <option key={a.id} value={a.id}>{a.account_code} — {(lang === 'ar' && a.name_ar) || a.name}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Account number', 'رقم الحساب')} required>
            <GlassInput dir="ltr" value={form.account_code} onChange={e => set('account_code', e.target.value)} required maxLength={40} disabled={busy || (editing && used)} />
            {editing && used && <span className="block mt-1 text-[11px] text-[color:var(--tx-4)]">{L('Locked: the account carries history or historical records refer to its number.', 'مقفل: الحساب له حركات أو تشير السجلات التاريخية إلى رقمه.')}</span>}
          </GlassField>
          <GlassField label={L('Name (Arabic)', 'الاسم (عربي)')}>
            <GlassInput dir="rtl" value={form.name_ar} onChange={e => set('name_ar', e.target.value)} maxLength={200} disabled={busy} />
          </GlassField>
          <GlassField label={L('Name (English)', 'الاسم (إنجليزي)')} required>
            <GlassInput value={form.name} onChange={e => set('name', e.target.value)} required maxLength={200} disabled={busy} />
          </GlassField>
          <GlassField label={L('Account type', 'نوع الحساب')}>
            <GlassSelect value={form.account_type} onChange={e => set('account_type', e.target.value)} disabled={busy}>
              <option value="">{editing ? L('Not set', 'غير محدد') : L('Same as the parent', 'مثل الحساب الرئيسي')}</option>
              {ACCOUNT_TYPES.map(t => <option key={t} value={t}>{L(t, TYPE_AR[t])}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Branch', 'الفرع')}>
            <GlassSelect value={form.branch_id} onChange={e => set('branch_id', e.target.value)} disabled={busy}>
              <option value="">{L('All branches', 'كل الفروع')}</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name || b.id}</option>)}
            </GlassSelect>
          </GlassField>
          <GlassField label={L('Currency', 'العملة')}>
            <GlassInput dir="ltr" value={form.currency} onChange={e => set('currency', e.target.value.toUpperCase())} maxLength={3} disabled={busy} />
          </GlassField>
          <GlassField label={L('Status', 'الحالة')}>
            <GlassSelect value={form.is_active ? '1' : '0'} onChange={e => set('is_active', e.target.value === '1')} disabled={busy || editing}>
              <option value="1">{L('Active', 'نشط')}</option><option value="0">{L('Inactive', 'غير نشط')}</option>
            </GlassSelect>
            {editing && <span className="block mt-1 text-[11px] text-[color:var(--tx-4)]">{L('Use Deactivate or Restore in the list (a reason is recorded).', 'استخدم إيقاف أو استعادة من القائمة (يُسجّل السبب).')}</span>}
          </GlassField>
        </div>
        <GlassField label={L('Description', 'الوصف')}>
          <GlassTextarea value={form.description} onChange={e => set('description', e.target.value)} maxLength={1000} rows={2} disabled={busy} />
        </GlassField>
        {editing && (
          <div className="rounded-lg border border-[color:var(--bd-2)] p-3 text-xs text-[color:var(--tx-3)] space-y-1">
            <p className="font-medium text-[color:var(--tx-2)]">{L('Opening balance', 'الرصيد الافتتاحي')}</p>
            {!cutoverDate ? <p>{L('No cutover date is set yet. The opening balance is posted from Settings > Accounting setup once it is.', 'لم يحدد تاريخ التحول بعد. يُرحّل الرصيد الافتتاحي من الإعدادات > إعداد المحاسبة.')}</p>
              : opening ? <p>{L(`Balance on ${opening.date} (carried into the opening balance by Accounting setup): `, `الرصيد في ${opening.date} (يُنقل إلى الرصيد الافتتاحي من إعداد المحاسبة): `)}<span dir="ltr" className="tabular-nums font-medium">{formatAmount(opening.value, { decimals: 2 })}</span></p>
              : <p>{L('Not available.', 'غير متاح.')}</p>}
            {usage && <p>{L('History', 'الحركات')}: {usage.imported_lines} {L('lines before the cutover', 'سطر قبل التحول')}, {usage.native_lines} {L('lines from the cutover', 'سطر من التحول')}, {usage.children} {L('sub-accounts', 'حساب فرعي')}{(usage.posting_keys || []).length ? `, ${L('posting roles', 'أدوار ترحيل')}: ${usage.posting_keys.join(', ')}` : ''}</p>}
          </div>
        )}
        </fieldset>
        {(needsCorrection || mapHistory) && !readOnly && (
          <GlassField label={mapHistory ? L('Reason for giving this number\'s history to the account', 'سبب ربط حركات هذا الرقم بالحساب') : L('Reason for the administrator correction', 'سبب التصحيح الإداري')} required>
            <GlassTextarea value={form.reason} onChange={e => set('reason', e.target.value)} minLength={5} maxLength={500} rows={2} required disabled={busy} />
            <span className="block mt-1 text-[11px] text-[color:var(--tx-4)]">{L('This account or an account below it carries history. The change is recorded with your name and this reason; past entries keep their accounts.', 'لهذا الحساب أو لحساب تابع له حركات. يُسجّل التغيير باسمك وهذا السبب، والقيود السابقة تبقى على حساباتها.')}</span>
          </GlassField>
        )}
        {error && <p role="alert" className="text-sm text-[#c2362f]">{errorText(error, lang)}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <GlassButton variant="secondary" onClick={onClose} disabled={busy}>{readOnly ? L('Close', 'إغلاق') : L('Cancel', 'إلغاء')}</GlassButton>
          {!readOnly && <GlassButton type="submit" loading={busy}>{mapHistory ? L('Map history and save', 'ربط الحركات والحفظ') : L('Save', 'حفظ')}</GlassButton>}
        </div>
      </form>
    </GlassModal>
  );
}
