'use client';

/* SmartLife import status and the manual Refresh / Sync button for a page that shows imported records. One central
   run (POST /api/smartlife/sync -> CRM sync hub) refreshes every module; the server refuses a second run while one is
   in progress and skips a run when the data is fresh. "Last successful sync" only moves on a complete run. */

import { useState } from 'react';
import { useLiveData } from '@/lib/useLiveData';
import { GlassButton, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';
import { useModulePermission } from '@/lib/useModulePermission';

const RECORD_TYPE = { 'sales-invoices': 'sales_invoice', purchases: 'purchase_invoice' };

export default function SmartLifeSyncBar({ moduleKey, onSynced }) {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, refresh } = useLiveData('/api/smartlife/sync', 30000);
  const [busy, setBusy] = useState(false);
  const recordType = RECORD_TYPE[moduleKey];
  const { data: lines, refresh: refreshLines } = useLiveData(recordType ? '/api/smartlife/sync/lines' : null, 0);
  const syncPerm = useModulePermission('sync');
  const [linesBusy, setLinesBusy] = useState(false);

  /* One bounded step (25 documents) of the resumable line-item import; read-only SmartLife detail reads. */
  async function importLines() {
    setLinesBusy(true);
    try {
      const r = await fetch('/api/smartlife/sync/lines', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ record_type: recordType, limit: 25 }) });
      const p = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(p.error || `HTTP ${r.status}`);
      toast(L(`Lines stored for ${p.stored} document(s); ${p.unchanged} unchanged, ${p.failed} not reachable${p.stopped_early ? ' (stopped after repeated failures)' : ''}.`, `تم حفظ بنود ${p.stored} مستند؛ ${p.unchanged} دون تغيير، ${p.failed} تعذر الوصول${p.stopped_early ? ' (توقف بعد إخفاقات متكررة)' : ''}.`), p.failed ? 'amber' : 'success');
    } catch (e) { toast(e.message, 'error'); }
    finally { setLinesBusy(false); refreshLines(); }
  }

  async function sync() {
    setBusy(true);
    try {
      const r = await fetch('/api/smartlife/sync', { method: 'POST', credentials: 'same-origin' });
      const p = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(p.error || L(`Sync failed (HTTP ${r.status}).`, `فشلت المزامنة (HTTP ${r.status}).`));
      if (p.skipped) toast(p.reason === 'already_running' ? L('A synchronization is already running. Try again shortly.', 'المزامنة قيد التشغيل. حاول بعد قليل.') : L('Data was synchronized very recently; nothing to refresh.', 'تمت المزامنة مؤخراً؛ لا يوجد ما يُحدّث.'), 'amber');
      else if (p.status === 'partial') toast(L(`Partially synchronized. Needs attention: ${(p.moduleErrors || []).map(m => m.resource).join(', ')}`, `مزامنة جزئية. تحتاج مراجعة: ${(p.moduleErrors || []).map(m => m.resource).join(', ')}`), 'amber');
      else toast(L(`SmartLife synchronized: ${p.records ?? 0} records`, `تمت مزامنة سمارت لايف: ${p.records ?? 0} سجل`), 'success');
      onSynced?.();
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }

  /* No permission to read sync status (403) or no integration: say so once, never a blank or a fake timestamp. */
  if (error && !data?.integration) {
    return <p className="px-1 text-xs text-[color:var(--tx-3)]">{L('SmartLife import status is not available to this account.', 'حالة استيراد سمارت لايف غير متاحة لهذا الحساب.')}</p>;
  }
  const last = data?.integration?.last_sync_at;
  const run = data?.latest_run;
  const modules = Array.isArray(data?.modules) ? data.modules : [];
  const attention = modules.filter(m => m.status !== 'connected');
  const mine = modules.find(m => m.module_key === moduleKey);
  const failed = run?.status === 'failed';
  const running = run?.status === 'running';

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[color:var(--bd)] px-3 py-2 text-xs text-[color:var(--tx-3)] print:hidden">
      <div className="space-y-0.5">
        <div>
          {L('SmartLife imports (read-only) · last successful sync: ', 'واردات سمارت لايف (للقراءة فقط) · آخر مزامنة ناجحة: ')}
          <span className="font-semibold text-[color:var(--tx-2)]" dir="ltr">{data ? (last ? new Date(last).toLocaleString(lang === 'ar' ? 'ar-SA' : 'en-GB') : L('never', 'لم تتم')) : '…'}</span>
          {mine && <span>{L(` · this list: source ${mine.source_total ?? mine.records_read ?? '—'}, stored ${mine.stored_count ?? '—'}`, ` · هذه القائمة: المصدر ${mine.source_total ?? mine.records_read ?? '—'}، المخزّن ${mine.stored_count ?? '—'}`)}</span>}
        </div>
        {recordType && lines?.coverage?.[recordType] && (() => { const c = lines.coverage[recordType]; const pending = c.missing + c.changed; return (
          <div>{L(`Line items stored for ${c.with_lines} of ${c.documents} imported documents`, `البنود محفوظة لـ ${c.with_lines} من ${c.documents} مستند مستورد`)}{pending ? L(` · ${pending}${c.backlog_capped ? '+' : ''} to import or refresh`, ` · ${pending}${c.backlog_capped ? '+' : ''} بحاجة إلى استيراد أو تحديث`) : ''}
            {pending > 0 && syncPerm.add && <button type="button" className="ms-2 underline" onClick={importLines} disabled={linesBusy}>{linesBusy ? L('Importing…', 'جارٍ الاستيراد…') : L('Import next 25', 'استيراد 25 التالية')}</button>}</div>); })()}
        <div>{L('Refreshes automatically every 30 minutes while Accounting is open; the server skips a refresh when the data is still fresh or a run is in progress.', 'يتم التحديث تلقائياً كل 30 دقيقة أثناء فتح المحاسبة؛ ويتخطى الخادم التحديث إذا كانت البيانات حديثة أو كانت مزامنة قيد التشغيل.')}</div>
        {running && <div>{L('A synchronization is running now.', 'المزامنة قيد التشغيل الآن.')}</div>}
        {failed && <div role="alert" className="text-amber-600 dark:text-amber-300">{L('The latest attempt failed; the list shows the last successful import.', 'فشلت آخر محاولة؛ تعرض القائمة آخر استيراد ناجح.')} {run.error_summary || ''}</div>}
        {!failed && attention.length > 0 && <div className="text-amber-600 dark:text-amber-300">{L(`${attention.length} of ${modules.length} modules need attention: ${attention.map(m => m.module_key).join(', ')}`, `${attention.length} من ${modules.length} وحدات تحتاج مراجعة: ${attention.map(m => m.module_key).join(', ')}`)}</div>}
      </div>
      <GlassButton variant="secondary" size="sm" onClick={sync} disabled={busy || running}>{busy ? L('Synchronizing…', 'جارٍ المزامنة…') : L('Refresh / Sync', 'تحديث / مزامنة')}</GlassButton>
    </div>
  );
}
