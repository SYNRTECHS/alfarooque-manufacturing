'use client';

/* What was settled here for one imported SmartLife document, for its screen / print / PDF page.
   resource: 'sales-invoices' | 'purchases'. Reads GET /api/smartlife/<resource>/<id>/settlements (View on the module)
   and shapes it with lib/settledHere.js.

   status: 'loading'  the answer is not in yet. The page waits for it before it draws the document, so the server's
                      PDF render (which starts as soon as the document appears) can never miss the block.
           'none'     nothing was recorded here, or the document is not an imported row (404): no block.
           'ready'    block holds the settlements and the open amount.
           'failed'   the settlements could not be read; the page says so on the document instead of printing it as
                      if nothing had been recorded. reload() asks again without hiding the document. */

import { useCallback, useEffect, useState } from 'react';
import { settledHereBlock } from '@/lib/settledHere';

export function useSettledHere(resource, id) {
  const [state, setState] = useState({ status: 'loading', block: null });
  const reload = useCallback(() => {
    let cancelled = false;
    fetch(`/api/smartlife/${resource}/${encodeURIComponent(id)}/settlements`, { credentials: 'same-origin', cache: 'no-store' })
      .then(async response => {
        if (response.status === 404) return { status: 'none', block: null };
        const body = await response.json().catch(() => null);
        if (!response.ok || !body || !Array.isArray(body.settlements)) return { status: 'failed', block: null };
        const block = settledHereBlock(body);
        return block ? { status: 'ready', block } : { status: 'none', block: null };
      })
      .catch(() => ({ status: 'failed', block: null }))
      .then(next => { if (!cancelled) setState(next); });
    return () => { cancelled = true; };
  }, [resource, id]);
  useEffect(() => reload(), [reload]);
  return { ...state, reload };
}
