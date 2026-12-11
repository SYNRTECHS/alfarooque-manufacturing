'use client';

/* ZATCA status of one document (a sales invoice, its full credit note, or one of its credit / debit notes), for the
   invoice screen. Read-only: it shows what GET /api/invoices/<id>/zatca/status answers for the active environment and
   changes nothing. Real state only: where something does not exist yet it says so.

     <ZatcaDocumentStatus invoiceId={id} />                         the invoice
     <ZatcaDocumentStatus invoiceId={id} doc="credit_note" />       its full credit note (reversal)
     <ZatcaDocumentStatus invoiceId={id} noteId={note.id} />        one credit / debit note
   Optional: refreshKey (change it to load again, e.g. after "Prepare for ZATCA"), bare (no card around it),
   className. Shows: status, environment, counter, place on the hash chain, ZATCA's last answer with its messages, the
   24-hour limit, and the next step. English and Arabic. Never shows XML, keys or secrets (the API returns none). */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassBadge, GlassSkeleton } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';

const STATUS = {
  queued: ['Signed, not sent', 'موقَّع، لم يُرسل', 'neutral'], submitted: ['Sending', 'قيد الإرسال', 'cyan'], accepted: ['Accepted', 'مقبول', 'emerald'],
  accepted_with_warnings: ['Accepted with warnings', 'مقبول مع تحذيرات', 'amber'], rejected: ['Rejected', 'مرفوض', 'red'], failed: ['Not delivered', 'لم يصل', 'amber'],
};
const ENVIRONMENT = { sandbox: ['Sandbox (developer portal)', 'بيئة التجربة (بوابة المطورين)'], simulation: ['Simulation', 'بيئة المحاكاة'], production: ['Production', 'بيئة الإنتاج'] };
const MODE = { reporting: ['Reporting (simplified)', 'إشعار (مبسطة)'], clearance: ['Clearance (standard)', 'اعتماد (ضريبية)'] };
const AUTHORITY = { REPORTED: ['Reported', 'تم الإشعار'], NOT_REPORTED: ['Not reported', 'لم يتم الإشعار'], CLEARED: ['Cleared', 'معتمد'], NOT_CLEARED: ['Not cleared', 'غير معتمد'] };
const TONE = { success: 'emerald', warning: 'amber', danger: 'red', neutral: 'neutral' };
const CERTIFICATE = {
  none: ['No signing certificate: the device is not onboarded.', 'لا توجد شهادة توقيع: الجهاز غير مسجَّل.'], unreadable: ['The stored certificate cannot be read.', 'تعذرت قراءة الشهادة المحفوظة.'],
  expired: ['The signing certificate has expired.', 'انتهت صلاحية شهادة التوقيع.'], critical: ['The signing certificate is about to expire.', 'شهادة التوقيع على وشك الانتهاء.'],
  warning: ['The signing certificate expires soon.', 'تنتهي شهادة التوقيع قريباً.'],
};

const stamp = ts => (ts ? `${String(ts).slice(0, 16).replace('T', ' ')} UTC` : null);
/* "5h 12m" from milliseconds (absolute value). */
function span(ms) {
  const minutes = Math.floor(Math.abs(ms) / 60000);
  const h = Math.floor(minutes / 60); const m = minutes % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

function Fact({ label, children }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-[color:var(--bd)] px-3 py-2 text-sm">
      <dt className="text-[color:var(--tx-2)]">{label}</dt>
      <dd className="min-w-0 break-words text-end text-[color:var(--tx)]">{children}</dd>
    </div>
  );
}

export default function ZatcaDocumentStatus({ invoiceId, doc = 'invoice', noteId = null, refreshKey = 0, bare = false, className = '' }) {
  const { lang } = useLanguage();
  const L = useCallback((en, ar) => (lang === 'ar' ? ar : en), [lang]);
  const [state, setState] = useState({ phase: 'loading' });
  const [now, setNow] = useState(() => Date.now());

  const load = useCallback(async signal => {
    if (!invoiceId) { setState({ phase: 'error', message: null }); return; }
    setState(s => (s.phase === 'ready' ? { ...s, refreshing: true } : { phase: 'loading' }));
    try {
      const query = new URLSearchParams();
      if (noteId) query.set('note', noteId); else if (doc === 'credit_note') query.set('doc', 'credit_note');
      const qs = query.toString();
      const r = await fetch(`/api/invoices/${encodeURIComponent(invoiceId)}/zatca/status${qs ? `?${qs}` : ''}`, { credentials: 'same-origin', cache: 'no-store', signal });
      const isJson = (r.headers.get('content-type') || '').includes('application/json');
      const body = isJson ? await r.json().catch(() => ({})) : {};
      if (!r.ok || !body.zatca) { setState({ phase: 'error', message: body.error || null, forbidden: r.status === 403 }); return; }
      setState({ phase: 'ready', data: body.zatca });
      setNow(Date.now());
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      setState({ phase: 'error', message: null });
    }
  }, [invoiceId, doc, noteId]);

  useEffect(() => { const c = new AbortController(); load(c.signal); return () => c.abort(); }, [load, refreshKey]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t); }, []);

  /* A plain function, not a component: the frame must not remount when the clock ticks. */
  const frame = children => (bare
    ? <section className={className} aria-label={L('ZATCA status', 'حالة هيئة الزكاة')}>{children}</section>
    : <GlassCard as="section" pad className={className} aria-label={L('ZATCA status', 'حالة هيئة الزكاة')}>{children}</GlassCard>);
  const heading = <h3 className="text-sm font-semibold text-[color:var(--tx)]">{L('ZATCA e-invoicing', 'الفوترة الإلكترونية (هيئة الزكاة)')}</h3>;

  if (state.phase === 'loading') {
    return frame(<>{heading}<div role="status" aria-live="polite" className="mt-3 space-y-2"><span className="sr-only">{L('Loading the ZATCA status…', 'جارٍ تحميل حالة هيئة الزكاة…')}</span><GlassSkeleton className="h-9 w-full" /><GlassSkeleton className="h-9 w-full" /></div></>);
  }
  if (state.phase === 'error') {
    return (
      frame(<>{heading}
        <div role="alert" className="mt-3 rounded-lg border border-red-500/40 bg-red-500/10 p-3 text-sm text-[color:var(--tx)]">
          {state.forbidden ? L('You do not have permission to see the ZATCA status of this document.', 'ليست لديك صلاحية لعرض حالة هيئة الزكاة لهذا المستند.')
            : `${L('Could not load the ZATCA status.', 'تعذر تحميل حالة هيئة الزكاة.')}${state.message ? ` ${state.message}` : ''}`}{' '}
          {!state.forbidden && <button type="button" className="underline" onClick={() => load()}>{L('Retry', 'إعادة المحاولة')}</button>}
        </div>
      </>)
    );
  }

  const z = state.data;
  const environment = <GlassBadge tone="cyan">{L(...(ENVIRONMENT[z.environment] || [z.environment, z.environment]))}</GlassBadge>;
  if (!z.eligible) {
    return frame(<>{heading}<p className="mt-3 rounded-lg border border-[color:var(--bd)] p-3 text-sm text-[color:var(--tx-2)]">{L(z.reason?.en || 'This document is not submitted to ZATCA from this app.', z.reason?.ar || 'لا يُرسل هذا المستند إلى هيئة الزكاة من هذا التطبيق.')}</p></>);
  }

  const s = z.submission;
  const guidance = z.guidance;
  // The certificate matters to this document only while it still has to be signed: before it is prepared, or for a re-issue.
  const certificateNote = z.signing && (!z.prepared || z.submission?.status === 'rejected') ? CERTIFICATE[z.signing.certificate.state] : null;
  const settled = guidance && ['done', 'done_with_warnings', 'replaced'].includes(guidance.code);
  const next = guidance && (
    <div className="mt-3 rounded-lg border border-[color:var(--bd)] p-3 text-sm">
      <p className="flex flex-wrap items-center gap-2 font-medium text-[color:var(--tx)]"><GlassBadge tone={TONE[guidance.tone] || 'neutral'}>{settled ? L('Result', 'النتيجة') : L('Next step', 'الخطوة التالية')}</GlassBadge><span>{L(guidance.title.en, guidance.title.ar)}</span></p>
      {guidance.steps.length > 0 && <ol className="mt-2 list-decimal space-y-1 ps-5 text-xs text-[color:var(--tx-2)]">{guidance.steps.map((step, i) => <li key={i}>{L(step.en, step.ar)}</li>)}</ol>}
    </div>
  );

  if (!z.prepared || !s) {
    return (
      frame(<>
        <div className="flex flex-wrap items-center justify-between gap-2">{heading}<GlassBadge tone="neutral">{L('Not prepared', 'لم يُجهَّز')}</GlassBadge></div>
        <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Fact label={L('Environment', 'البيئة')}>{environment}</Fact>
          <Fact label={L('Document', 'المستند')}><span dir="ltr">{z.document?.number}</span></Fact>
        </dl>
        {certificateNote && <p role="status" className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-[color:var(--tx)]">{L(...certificateNote)}</p>}
        {next}
      </>)
    );
  }

  const st = STATUS[s.status] || [s.status, s.status, 'neutral'];
  const left = s.deadline ? new Date(s.deadline.deadline_at).getTime() - now : null;
  const chain = z.chain;
  const findings = [...(s.validation?.errors || []).map(f => ({ ...f, type: 'error' })), ...(s.validation?.warnings || []).map(f => ({ ...f, type: 'warning' }))];
  const answered = s.http_status !== null && s.http_status !== undefined;

  return (
    frame(<>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <span className="flex flex-wrap items-center gap-2">
          {state.refreshing && <span role="status" className="text-xs text-[color:var(--tx-3)]">{L('Updating…', 'جارٍ التحديث…')}</span>}
          <GlassBadge tone={st[2]}>{L(st[0], st[1])}</GlassBadge>
        </span>
      </div>

      <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Fact label={L('Environment', 'البيئة')}>{environment}</Fact>
        <Fact label={L('Kind', 'النوع')}>{L(...(MODE[s.mode] || [s.mode, s.mode]))}</Fact>
        <Fact label={L('Counter (ICV)', 'العدّاد (ICV)')}>
          <span dir="ltr">{s.icv}</span>
          {s.revision > 1 && <GlassBadge tone="violet" className="ms-2">{L(`Revision ${s.revision}`, `المراجعة ${s.revision}`)}</GlassBadge>}
        </Fact>
        <Fact label={L('Place on the hash chain', 'الموضع في سلسلة البصمات')}>
          {chain ? (
            <span className="flex flex-wrap items-center justify-end gap-2">
              <span>{chain.first ? L('First document of the chain', 'أول مستند في السلسلة')
                : chain.previous ? <>{L('Follows counter', 'يلي العدّاد')} <span dir="ltr">{chain.previous.icv}</span> (<span dir="ltr">{chain.previous.document_number}</span>)</> : L('Previous document not found', 'المستند السابق غير موجود')}</span>
              <GlassBadge tone={chain.linked ? 'emerald' : 'red'}>{chain.linked ? L('Linked', 'مرتبط') : L('Link broken', 'الارتباط مقطوع')}</GlassBadge>
              <span className="text-xs text-[color:var(--tx-3)]">{chain.is_head ? L('latest on the chain', 'الأحدث في السلسلة') : <>{L('chain is now at', 'السلسلة الآن عند')} <span dir="ltr">{chain.head_icv}</span></>}</span>
            </span>
          ) : L('Not available', 'غير متاح')}
        </Fact>
        <Fact label={L('24-hour limit', 'مهلة 24 ساعة')}>
          {s.mode !== 'reporting' ? <span className="text-[color:var(--tx-3)]">{L('Not applicable: cleared before it is shared', 'لا ينطبق: يُعتمد قبل مشاركته')}</span>
            : left === null ? <span className="text-[color:var(--tx-3)]">{L('Closed', 'مغلق')}</span>
              : left < 0 ? <GlassBadge tone="red">{L(`Overdue by ${span(left)}`, `متأخر ${span(left)}`)}</GlassBadge>
                : <GlassBadge tone={left < 4 * 3600000 ? 'amber' : 'neutral'}>{L(`${span(left)} left`, `باقي ${span(left)}`)}</GlassBadge>}
        </Fact>
        <Fact label={L('Attempts', 'المحاولات')}>
          <span dir="ltr">{s.attempt_count}</span>
          {s.status === 'failed' && s.next_attempt_at && <span className="ms-2 text-xs text-[color:var(--tx-3)]">{L('next automatic attempt after', 'المحاولة التلقائية التالية بعد')} <span dir="ltr">{stamp(s.next_attempt_at)}</span></span>}
        </Fact>
      </dl>

      <div className="mt-3 rounded-lg border border-[color:var(--bd)] p-3 text-sm">
        <p className="font-medium text-[color:var(--tx)]">{L('Last answer from ZATCA', 'آخر رد من الهيئة')}</p>
        {!answered && !s.last_attempt_at ? <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('Nothing has been sent yet.', 'لم يُرسل شيء بعد.')}</p> : (
          <>
            <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[color:var(--tx-2)]">
              {answered ? <span dir="ltr">HTTP {s.http_status}</span> : <span>{L('No answer received', 'لم يصل رد')}</span>}
              {s.authority_status && <GlassBadge tone={/^NOT_/.test(s.authority_status) ? 'red' : 'emerald'}>{L(...(AUTHORITY[s.authority_status] || [s.authority_status, s.authority_status]))}</GlassBadge>}
              {s.last_attempt_at && <span dir="ltr">{stamp(s.last_attempt_at)}</span>}
            </p>
            {s.last_error && <p className="mt-1 break-words text-xs text-[color:var(--tx-2)]">{s.last_error === 'not onboarded' ? L('Not sent: the device is not onboarded.', 'لم يُرسل: الجهاز غير مسجَّل.') : s.last_error}</p>}
            {findings.length > 0 ? (
              <ul className="mt-2 space-y-1 text-xs">
                {findings.map((f, i) => (
                  <li key={`${f.code}-${i}`} className="flex flex-wrap items-start gap-2">
                    <GlassBadge tone={f.type === 'error' ? 'red' : 'amber'}>{f.type === 'error' ? L('Error', 'خطأ') : L('Warning', 'تحذير')}</GlassBadge>
                    <span className="min-w-0 break-words text-[color:var(--tx-2)]"><span dir="ltr" className="font-medium text-[color:var(--tx)]">{f.code}</span>{f.message ? <> — <span dir="ltr">{f.message}</span></> : null}</span>
                  </li>))}
              </ul>
            ) : answered && <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('No error or warning messages.', 'لا توجد رسائل خطأ أو تحذير.')}</p>}
          </>
        )}
      </div>

      {z.revisions.length > 1 && (
        <p className="mt-3 text-xs text-[color:var(--tx-3)]">
          {L('Earlier signed versions of this document:', 'النسخ الموقَّعة السابقة لهذا المستند:')}{' '}
          {z.revisions.slice(0, -1).map(r => `${L('counter', 'العدّاد')} ${r.icv} (${L(...(STATUS[r.status] || [r.status, r.status]))})`).join(lang === 'ar' ? '، ' : ', ')}
        </p>
      )}
      {certificateNote && <p role="status" className="mt-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-[color:var(--tx)]">{L(...certificateNote)}</p>}
      {next}
    </>)
  );
}
