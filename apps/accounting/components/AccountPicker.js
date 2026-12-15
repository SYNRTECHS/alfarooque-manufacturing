'use client';

/* Chart-account picker for voucher lines: type a code or a name, choose with the keyboard (arrows, Enter, Escape) or the
   pointer. The list is the one the server offers for this kind of voucher (/api/<kind>s/account-options): postable,
   active, typed accounts that are not control accounts and not cash or bank accounts. The database checks the chosen
   account again when the voucher is posted.

   props: accounts [{ id, account_code, name, name_ar }], value (id), onChange(id), lang, label (for screen readers) */

import { useId, useMemo, useState } from 'react';
import { GlassInput } from '@/components/glass';

const MAX_SHOWN = 30;

export default function AccountPicker({ accounts = [], value, onChange, lang = 'en', label, disabled = false, invalid = false }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const nameOf = a => (lang === 'ar' && a.name_ar) || a.name;
  const textOf = a => (a ? `${a.account_code || ''} · ${nameOf(a)}` : '');
  const chosen = accounts.find(a => a.id === value) || null;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState(null);           // null = show the chosen account's text
  const listId = useId();

  const matches = useMemo(() => {
    const q = String(query || '').trim().toLowerCase();
    const hit = a => [a.account_code, a.name, a.name_ar].some(v => String(v || '').toLowerCase().includes(q));
    return (q ? accounts.filter(hit) : accounts).slice(0, MAX_SHOWN);
  }, [accounts, query]);

  function keys(e) {
    if (e.key === 'Escape') { setOpen(false); setQuery(null); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const options = [...e.currentTarget.querySelectorAll('[role="option"]')];
    if (!options.length) { if (e.key === 'ArrowDown') setOpen(true); return; }
    e.preventDefault();
    const at = options.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, options.length - 1) : at - 1;
    if (next < 0) e.currentTarget.querySelector('input')?.focus(); else options[next].focus();
  }

  function pick(a) { onChange(a.id); setQuery(null); setOpen(false); }

  const dropdown = 'absolute z-30 mt-1 w-full min-w-[16rem] rounded-lg border border-[color:var(--bd-2)] bg-[color:var(--bg-2)] shadow-lg max-h-64 overflow-y-auto';
  const option = 'block w-full text-start px-3 py-2 min-h-[44px] text-sm text-[color:var(--tx)] hover:bg-[color:var(--pr-soft)] focus:bg-[color:var(--pr-soft)] focus:outline-none';

  return (
    <div className="relative" onKeyDown={keys} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) { setOpen(false); setQuery(null); } }}>
      <GlassInput role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list" aria-label={label} aria-invalid={invalid || undefined}
        autoComplete="off" disabled={disabled} placeholder={L('Code or name', 'الرقم أو الاسم')}
        value={query === null ? textOf(chosen) : query}
        onFocus={() => setOpen(true)} onChange={e => { setQuery(e.target.value); setOpen(true); if (value) onChange(''); }} />
      {open && (
        <div className={dropdown} role="listbox" id={listId} aria-label={label}>
          {matches.map(a => (
            <button key={a.id} type="button" role="option" aria-selected={a.id === value} className={option} onMouseDown={e => e.preventDefault()} onClick={() => pick(a)}>
              <span dir="ltr" className="tabular-nums text-[color:var(--tx-3)]">{a.account_code}</span> <span>{nameOf(a)}</span>
            </button>
          ))}
          {matches.length === 0 && <p role="presentation" className="px-3 py-2 text-xs text-[color:var(--tx-3)]">{accounts.length ? L('No account matches.', 'لا يوجد حساب مطابق.') : L('No account can be used here yet. Accounts are set up in Accounting setup.', 'لا يوجد حساب يمكن استخدامه هنا بعد. تُعدّ الحسابات في إعداد المحاسبة.')}</p>}
        </div>
      )}
    </div>
  );
}
