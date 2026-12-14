'use client';

import { useEffect, useRef, useState, useCallback } from 'react';

/* Polling today, Realtime-ready tomorrow: every consumer just calls
   useLiveData(url, intervalMs) and gets back {data, error, refresh}.
   Swapping the polling loop below for a Supabase Realtime channel
   subscription later only touches this one file — no page has to
   change, since they all depend on this same {data,error,refresh}
   shape regardless of how it's kept fresh. */
export function useLiveData(url, intervalMs) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const timerRef = useRef(null);

  const refresh = useCallback(async () => {
    if (!url) return; // a caller passes null until it knows what to load
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      // An empty or non-JSON body (e.g. a crashed route) must become a readable error, not a parse exception.
      const text = await res.text();
      let body = null;
      if (text.trim()) { try { body = JSON.parse(text); } catch (_) { body = null; } }
      if (body === null) { setError(res.ok ? 'Server returned an unreadable response.' : `Request failed (HTTP ${res.status}).`); return; }
      /* A non-2xx response still carries a real body (e.g. `connected:false,
         permission_required:true`) that callers need to render a specific
         state — discarding it and keeping only a string in `error` (the
         previous behavior) meant every "Permission required" / "Endpoint
         not available" distinction server routes return was invisible to
         the UI. Surface the body as `data` either way; `error` is reserved
         for cases where the server sent no usable body at all. */
      setData(body);
      setError(res.ok ? null : (body?.error || 'Request failed'));
    } catch (e) {
      setError(e.message);
    }
  }, [url]);

  useEffect(() => {
    refresh();
    if (intervalMs) {
      timerRef.current = setInterval(refresh, intervalMs);
      return () => clearInterval(timerRef.current);
    }
  }, [refresh, intervalMs]);

  /* First load only: true until the first answer (data or error) arrives. Pages render their
     "Loading…" state from it; it was never returned before, so those states never showed and a
     slow first load looked like an empty or unavailable report. Background refreshes keep the
     data on screen and do not set it again. */
  const loading = !!url && data === null && error === null;

  return { data, error, loading, refresh };
}
