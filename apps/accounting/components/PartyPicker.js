'use client';

/* Customer or supplier picker for vouchers: searches the editable master (/api/customers or /api/suppliers, the list
   Accounting, QuotePro and Projects share), server-side and debounced. Free text is accepted: a receipt from a customer
   who is not in the list yet must not be blocked, and open documents are matched by the name as the register shows it.
   Keyboard: Arrow keys move between the field and the options, Enter chooses, Escape closes.

   props: master (API), value, onChange(name, party|null), label, placeholder, lang, required, disabled, id */

import { useEffect, useId, useRef, useState } from 'react';
import { GlassInput } from '@/components/glass';

const DELAY_MS = 250;
const clean = v => String(v ?? '').trim();

export default function PartyPicker({ master, value, onChange, placeholder, lang = 'en', disabled = false, id, describedBy }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ q: null, rows: [], status: 'idle' });
  const seq = useRef(0);
  const listId = useId();
  const text = clean(value);

  useEffect(() => {
    if (!open || !master) return undefined;
    const mine = ++seq.current;
    setState(s => ({ ...s, status: 'loading' }));
    const timer = setTimeout(() => {
      fetch(`${master}?pageSize=8&status=active&q=${encodeURIComponent(text)}`, { credentials: 'same-origin' })
        .then(async r => {
          const body = await r.json().catch(() => null);
          if (!r.ok || !body) throw new Error(r.status === 403 ? 'forbidden' : 'failed');
          return body;
        })
        .then(body => { if (mine === seq.current) setState({ q: text, rows: Array.isArray(body.parties) ? body.parties : [], status: 'ready' }); })
        .catch(e => { if (mine === seq.current) setState({ q: text, rows: [], status: e.message === 'forbidden' ? 'forbidden' : 'error' }); });
    }, DELAY_MS);
    return () => clearTimeout(timer);
  }, [text, open, master]);

  function keys(e) {
    if (e.key === 'Escape') { setOpen(false); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const options = [...e.currentTarget.querySelectorAll('[role="option"]')];
    if (!options.length) { if (e.key === 'ArrowDown') setOpen(true); return; }
    e.preventDefault();
    const at = options.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, options.length - 1) : at - 1;
    if (next < 0) e.currentTarget.querySelector('input')?.focus(); else options[next].focus();
  }

  function pick(p) {
    onChange(clean(p.name), p);
    setOpen(false);
  }

  const rows = state.q === text ? state.rows : [];
  const dropdown = 'absolute z-30 mt-1 w-full rounded-lg border border-[color:var(--bd-2)] bg-[color:var(--bg-2)] shadow-lg max-h-64 overflow-y-auto';
  const option = 'block w-full text-start px-3 py-2 min-h-[44px] text-sm text-[color:var(--tx)] hover:bg-[color:var(--pr-soft)] focus:bg-[color:var(--pr-soft)] focus:outline-none';

  return (
    <div className="relative" onKeyDown={keys} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <GlassInput id={id} role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list" autoComplete="off"
        aria-describedby={describedBy} disabled={disabled} placeholder={placeholder} value={value || ''}
        onFocus={() => setOpen(true)} onChange={e => { onChange(e.target.value, null); setOpen(true); }} />
      {open && master && (
        <div className={dropdown} role="listbox" id={listId} aria-label={L('Matching names', 'الأسماء المطابقة')}>
          {rows.map(p => (
            <button key={p.id} type="button" role="option" aria-selected={clean(p.name).toLowerCase() === text.toLowerCase()} className={option}
              onMouseDown={e => e.preventDefault()} onClick={() => pick(p)}>
              <span className="block font-medium">{clean(p.name) || '—'}</span>
              <span className="block text-xs text-[color:var(--tx-3)]" dir="ltr">{[clean(p.vat_number), clean(p.phone)].filter(Boolean).join(' · ') || '—'}</span>
            </button>
          ))}
          {(state.status === 'loading' || state.q !== text) && <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{L('Searching…', 'جارٍ البحث…')}</p>}
          {state.status === 'ready' && state.q === text && rows.length === 0 && (
            <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{text ? L('Not in the list: the name is used as typed.', 'غير موجود في القائمة: يُستخدم الاسم كما كُتب.') : L('No names yet.', 'لا توجد أسماء بعد.')}</p>
          )}
          {state.status === 'forbidden' && <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{L('You cannot search this list; type the name.', 'لا يمكنك البحث في هذه القائمة؛ اكتب الاسم.')}</p>}
          {state.status === 'error' && <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{L('The list could not be searched; type the name.', 'تعذر البحث في القائمة؛ اكتب الاسم.')}</p>}
        </div>
      )}
    </div>
  );
}
