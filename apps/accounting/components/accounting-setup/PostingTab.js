'use client';

/* Posting accounts: the nine keys native documents post through, and the account each one uses. Under each key the
   evidence from SmartLife's own documents is shown (PostingEvidence); an account is mapped only by a button here. */

import { useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, AccountPicker, errorText, typeLabel, accountName } from './shared';
import PostingEvidence from './PostingEvidence';

export default function PostingTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const mapping = useLoad('/posting-accounts');
  const chart = useLoad('/chart');
  const evidence = useLoad('/recommendations');
  const [mappingId, setMappingId] = useState(null);   // account being mapped from the evidence list
  const [mapError, setMapError] = useState(null);     // { key, error }
  const [open, setOpen] = useState(null);      // key being changed
  const [choice, setChoice] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);

  const accounts = (chart.data && chart.data.accounts) || [];
  const candidatesFor = def => accounts.filter(a => a.is_active && a.is_postable && def.types.includes(a.account_type));

  async function save(def) {
    if (!choice) return;
    setSaving(true); setSaveError(null);
    try {
      const done = await api('/posting-accounts', { method: 'POST', body: { key: def.key, account_id: choice } });
      mapping.setData(done);
      toast(L('Posting account saved', 'تم حفظ حساب الترحيل'), 'success');
      setOpen(null); setChoice('');
      chart.reload(); evidence.reload();
    } catch (e) { setSaveError(e); }
    finally { setSaving(false); }
  }

  /* The same explicit step as Save below, started from a row of the evidence. */
  async function mapFromEvidence(def, account) {
    setMappingId(account.id); setMapError(null);
    try {
      const done = await api('/posting-accounts', { method: 'POST', body: { key: def.key, account_id: account.id } });
      mapping.setData(done);
      toast(L('Posting account saved', 'تم حفظ حساب الترحيل'), 'success');
      chart.reload(); evidence.reload();
    } catch (e) { setMapError({ key: def.key, error: e }); }
    finally { setMappingId(null); }
  }
  const recFor = key => ((evidence.data && evidence.data.keys) || []).find(k => k.key === key) || null;

  const data = mapping.data;
  return (
    <LoadState loading={(mapping.loading && !data) || (chart.loading && !chart.data)} error={(!data && mapping.error) || (!chart.data && chart.error) || null} lang={lang} onRetry={() => { mapping.reload(); chart.reload(); }}>
      {data && (
        <div className="space-y-4">
          <GlassCard pad>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Posting accounts', 'حسابات الترحيل')}</h2>
              <GlassBadge tone={data.mapped === data.total ? 'emerald' : 'amber'}><span dir="ltr">{data.mapped} / {data.total}</span></GlassBadge>
            </div>
            <p className="mt-1 text-xs text-[color:var(--tx-3)]">
              {L('Every bill, invoice, payment and credit note posts through these keys. An account can be chosen only if it is active, can be posted to and has a type that fits the key. Two keys cannot share an account, except input and output VAT. Once entries have been posted through a key its account can no longer be changed here, because those entries would stay on the old account.',
                'كل فاتورة ودفعة وإشعار يُرحَّل عبر هذه المفاتيح. لا يُختار حساب إلا إذا كان نشطاً ويقبل الترحيل ونوعه مناسباً للمفتاح. لا يشترك مفتاحان في حساب واحد، عدا ضريبة المدخلات والمخرجات. بعد ترحيل قيود عبر مفتاح لا يمكن تغيير حسابه من هنا، لأن تلك القيود تبقى على الحساب القديم.')}
            </p>
            {accounts.length === 0 && <div className="mt-3"><Notice tone="warn">{L('The chart of accounts is empty. Import it first.', 'دليل الحسابات فارغ. استورده أولاً.')}</Notice></div>}
          </GlassCard>

          {data.keys.map(def => {
            const candidates = candidatesFor(def);
            const isOpen = open === def.key;
            return (
              <GlassCard pad key={def.key}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="text-sm font-semibold text-[color:var(--tx)]">{L(def.en, def.ar)}</h3>
                      {def.account
                        ? (def.fits ? <GlassBadge tone="emerald">{L('Mapped', 'مربوط')}</GlassBadge> : <GlassBadge tone="red">{L('No longer fits', 'لم يعد مناسباً')}</GlassBadge>)
                        : <GlassBadge tone="amber">{L('Not mapped', 'غير مربوط')}</GlassBadge>}
                      {!def.required_for_posting && <GlassBadge tone="neutral">{L('Not required for posting today', 'غير مطلوب للترحيل حالياً')}</GlassBadge>}
                    </div>
                    <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L(def.use_en, def.use_ar)} · {L('Accepted types: ', 'الأنواع المقبولة: ')}{def.types.map(t => typeLabel(t, lang)).join(L(', ', '، '))}</p>
                    <p className="mt-2 text-sm text-[color:var(--tx-2)]">
                      {def.account
                        ? <><span dir="ltr" className="tabular-nums">{def.account.account_code}</span> — {accountName(def.account, lang)} <span className="text-[color:var(--tx-4)]">({typeLabel(def.account.account_type, lang)})</span></>
                        : L('No account chosen.', 'لم يُختر حساب.')}
                    </p>
                  </div>
                  {!isOpen && <GlassButton size="sm" variant="secondary" disabled={accounts.length === 0} onClick={() => { setOpen(def.key); setChoice(''); setSaveError(null); }}
                    aria-label={L(`Choose the account for ${def.en}`, `اختيار حساب ${def.ar}`)}>{def.account ? L('Change', 'تغيير') : L('Choose', 'اختيار')}</GlassButton>}
                </div>
                {isOpen && (
                  <div className="mt-3 space-y-3 border-t border-[color:var(--bd)] pt-3">
                    {candidates.length === 0
                      ? <Notice tone="warn">{L('No active, postable account of an accepted type exists. Set account types in the chart first.', 'لا يوجد حساب نشط قابل للترحيل من نوع مقبول. حدّد أنواع الحسابات في الدليل أولاً.')}</Notice>
                      : <AccountPicker id={`posting-${def.key}`} accounts={candidates} value={choice} onChange={setChoice} lang={lang} label={L('Account', 'الحساب')} />}
                    {saveError && <Notice tone="error">{errorText(saveError, lang)}</Notice>}
                    <div className="flex flex-wrap gap-2">
                      <GlassButton size="sm" onClick={() => save(def)} loading={saving} disabled={!choice || saving}>{L('Save', 'حفظ')}</GlassButton>
                      <GlassButton size="sm" variant="secondary" onClick={() => { setOpen(null); setSaveError(null); }} disabled={saving}>{L('Cancel', 'إلغاء')}</GlassButton>
                    </div>
                  </div>
                )}
                {mapError && mapError.key === def.key && <div className="mt-3"><Notice tone="error">{errorText(mapError.error, lang)}</Notice></div>}
                {evidence.loading && !evidence.data && <p role="status" className="mt-3 border-t border-[color:var(--bd)] pt-3 text-xs text-[color:var(--tx-3)]">{L('Loading the evidence…', 'جارٍ تحميل الدليل…')}</p>}
                {evidence.error && !evidence.data && (
                  <div className="mt-3"><Notice tone="error" action={<GlassButton size="sm" variant="secondary" onClick={evidence.reload}>{L('Retry', 'إعادة المحاولة')}</GlassButton>}>
                    {L('The evidence could not be loaded. You can still choose an account above. ', 'تعذّر تحميل الدليل. ما زال بإمكانك اختيار حساب أعلاه. ')}{errorText(evidence.error, lang)}
                  </Notice></div>
                )}
                {evidence.data && <PostingEvidence lang={lang} rec={recFor(def.key)} balanceDate={evidence.data.balance_date} mapping={mappingId}
                  onMap={account => mapFromEvidence(def, account)} onCreated={() => { chart.reload(); evidence.reload(); }} />}
              </GlassCard>
            );
          })}
        </div>
      )}
    </LoadState>
  );
}
