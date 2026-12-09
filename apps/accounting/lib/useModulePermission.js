'use client';

import { useEffect, useState } from 'react';

/* The signed-in user's effective permission for one Accounting module, from /api/my-permissions (the same resolver the
   API enforces). Only decides which buttons to show: every write is still checked by the server. While loading, or if
   the request fails, everything reads false so no action is offered that the server might refuse. */
export function useModulePermission(moduleId) {
  const [perm, setPerm] = useState({ loaded: false, role: '' });
  useEffect(() => {
    let alive = true;
    fetch('/api/my-permissions', { credentials: 'same-origin', cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(body => {
        if (!alive || !body) return;
        const row = (body.modules || []).find(m => m.id === moduleId) || {};
        /* `actions` holds all ten resolved actions (view, add, edit, delete, post, reverse, payment, print, export,
           manage); older servers only sent the four stored flags under `permission`. */
        const a = row.actions || row.permission || {};
        const flags = {};
        for (const k of ['view', 'add', 'edit', 'delete', 'post', 'reverse', 'payment', 'print', 'export', 'manage']) flags[k] = !!a[k];
        setPerm({ loaded: true, ...flags, role: body.role || '' });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [moduleId]);
  return perm;
}
