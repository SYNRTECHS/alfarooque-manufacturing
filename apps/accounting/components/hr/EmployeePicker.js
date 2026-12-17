'use client';

/* Search-as-you-type picker over /api/hr/employees (needs View on Employees). Shows the chosen person, lets it be
   cleared, and lists matches as buttons (keyboard reachable). `exclude` hides ids already chosen elsewhere. */

import { useEffect, useRef, useState } from 'react';
import { GlassInput, GlassButton } from '@/components/glass';
import { apiJson, errorText, pick } from './hrUi';

export default function EmployeePicker({ lang, value, label, onChange, exclude = [], status = 'active', disabled, id }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [q, setQ] = useState('');
  const [rows, setRows] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (!q.trim()) { setRows([]); setError(null); return undefined; }
    const timer = setTimeout(async () => {
      const mine = ++seq.current;
      setBusy(true);
      try {
        const body = await apiJson(`/api/hr/employees?${new URLSearchParams({ q: q.trim(), status, pageSize: '10' })}`);
        if (mine === seq.current) { setRows(body.rows || []); setError(null); }
      } catch (e) { if (mine === seq.current) { setRows([]); setError(e); } }
      finally { if (mine === seq.current) setBusy(false); }
    }, 250);
    return () => clearTimeout(timer);
  }, [q, status]);

  const shown = rows.filter(r => !exclude.includes(r.id));
  return (
    <div className="space-y-1.5">
      {value && (
        <div className="flex items-center justify-between gap-2 rounded-xl border border-[color:var(--bd)] px-3 py-2 text-sm">
          <span className="min-w-0 truncate">{label || value}</span>
          {!disabled && <GlassButton variant="minimal" size="sm" onClick={() => onChange(null)} aria-label={L('Clear', 'مسح')}>×</GlassButton>}
        </div>
      )}
      {!disabled && (
        <>
          <GlassInput id={id} type="search" value={q} onChange={e => setQ(e.target.value)} placeholder={L('Search by name or number…', 'ابحث بالاسم أو الرقم…')} aria-label={L('Search employees', 'البحث عن موظف')} />
          {busy && <p role="status" className="text-xs text-[color:var(--tx-3)]">{L('Searching…', 'جارٍ البحث…')}</p>}
          {error && <p role="alert" className="text-xs text-red-600 dark:text-red-300">{errorText(error, lang)}</p>}
          {q.trim() && !busy && !error && shown.length === 0 && <p className="text-xs text-[color:var(--tx-3)]">{L('No match.', 'لا توجد نتائج.')}</p>}
          {shown.length > 0 && (
            <ul className="max-h-52 overflow-y-auto rounded-xl border border-[color:var(--bd)]">
              {shown.map(r => (
                <li key={r.id}>
                  <button type="button" className="w-full px-3 py-2 text-start text-sm hover:bg-[color:var(--pr-soft)] focus:bg-[color:var(--pr-soft)] focus:outline-none"
                    onClick={() => { onChange(r); setQ(''); setRows([]); }}>
                    <span className="font-medium">{pick(lang, r.full_name, r.full_name_ar)}</span>
                    <span className="ms-2 text-xs text-[color:var(--tx-3)]"><bdi dir="ltr">{r.employee_number}</bdi>{r.job_title_name ? ` · ${pick(lang, r.job_title_name, r.job_title_name_ar)}` : ''}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
