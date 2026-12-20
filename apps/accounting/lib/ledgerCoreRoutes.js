'use strict';

/* Request handlers of the ledger core (supabase/acc-schema-v32-ledger-core.sql), shared by the route files:

     GET    /api/chart-of-accounts?as_of=&branch=                 tree data with balances      view   (Chart of Accounts)
     POST   /api/chart-of-accounts                                create an account            administrators
     GET    /api/account-balances?as_of=&branch=                  the same figures, read-only   view   (Account Balances)
     GET    /api/chart-of-accounts/[id]                           usage, next child number, balance at cutover   view
     PATCH  /api/chart-of-accounts/[id]  { …fields } | { action: 'deactivate'|'restore', reason }   administrators
     DELETE /api/chart-of-accounts/[id]  { reason }               delete an unused account     administrators
     GET    /api/chart-of-accounts/next-number?parent=            suggested number             view
     GET    /api/chart-of-accounts/integrity                      integrity check (counts)     view
     GET    /api/chart-of-accounts/statement?account=&from=&to=&branch=&children=   statement  view
     GET    /api/journal-entries/ledger?from=&to=&q=&src=&page=&pageSize=   the journal book    view
     GET    /api/journal-entries/ledger/[src]/[key]               one entry in full            view   (Journal Entries)
     POST   /api/journal-entries/ledger/[src]/[key]  { action: 'copy' }                         add
                                                     { action: 'approve', expected_version, note }  post
                                                     { action: 'correct', expected_version, reason, date }  reverse + add
     GET    /api/journal-entries/[id]/approve                      approval of a draft journal  view
     POST   /api/journal-entries/[id]/approve  { expected_version, note }                     post
     GET    /api/journal-entries/recurring                         templates and their runs     view
     POST   /api/journal-entries/recurring                         create (add) / change (edit, with id)
     POST   /api/journal-entries/recurring/[id] { action: 'pause'|'resume' } edit, { action: 'generate', as_of } add
     GET    /api/cost-centers?from=&to=&branch=                   cost centres with figures    view   (Cost Centers)
     POST   /api/cost-centers  { …fields } add / { id, …fields } edit / { action: 'archive'|'restore', id, reason } edit
                               { action: 'import' } administrators
     GET    /api/cost-centers/statement?code=&from=&to=&branch=&children=                       view

   "Owner / super admin manage the chart": structural changes take the administrator role (requireSession adminOnly,
   which honours the fixed super-admin account). Every answer is JSON, also on failure, and never carries database
   wording. The permission module comes from the URL (apps/shared/permissionRegistry.js). */

const core = require('./ledgerCore');

function dependencies(deps) {
  const http = deps.json && deps.requireAction && deps.requireSession ? null : require('./http');
  return {
    json: deps.json || http.json,
    requireAction: deps.requireAction || http.requireAction,
    requireSession: deps.requireSession || http.requireSession,
    getDb: deps.getDb || (() => require('./db').getDb()),
    store: deps.store || require('./ledgerCoreStore'),
    today: deps.today || today,
  };
}

/* Today in the company's time zone (Riyadh unless configured), YYYY-MM-DD. */
function today() {
  const offset = Number(process.env.NEXT_PUBLIC_COMPANY_TIMEZONE_OFFSET);
  return new Date(Date.now() + (Number.isFinite(offset) ? offset : 3) * 3600 * 1000).toISOString().slice(0, 10);
}
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function failure(json, error) {
  if (error instanceof core.LedgerError) return json({ error: error.message, code: error.code, ...(error.extra || {}) }, error.status);
  if (error && error.code === 'NO_CONFIG') return json({ error: 'The database connection is not configured.', code: 'NO_CONFIG' }, 503);
  console.error('[accounting/ledger] unexpected:', error && error.message);
  return json({ error: 'The request could not be completed. Nothing was changed.', error_ar: 'تعذر إكمال الطلب. لم يتغير شيء.', code: 'SERVER_ERROR' }, 500);
}
async function readBody(req) {
  try { const body = await req.json(); return body && typeof body === 'object' && !Array.isArray(body) ? body : null; } catch (_) { return null; }
}
const paramsOf = async context => (await (context && context.params)) || {};
const actorOf = session => (session && (session.sub || session.id)) || null;
const query = req => new URL(req.url).searchParams;
const header = (req, name) => (req.headers && typeof req.headers.get === 'function' ? req.headers.get(name) : null);

function dateRange(params, d) {
  const to = params.get('to') || d.today();
  const from = params.get('from') || `${to.slice(0, 4)}-01-01`;
  if (!core.isIsoDate(from) || !core.isIsoDate(to) || from > to) throw core.errorOf('INVALID_DATE_RANGE');
  return { from, to };
}
const branchOf = params => { const b = (params.get('branch') || '').trim(); if (b && !/^[0-9A-Za-z_-]{1,20}$/.test(b)) throw core.errorOf('INVALID_BRANCH'); return b || null; };
const boolParam = v => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : null);

function createLedgerRoutes(deps = {}) {
  /* gate: 'admin' (administrators) or an action name checked on the URL's module. */
  function handler(gate, work) {
    return async function route(req, context) {
      const d = dependencies(deps);
      try {
        let auth = null;
        for (const g of Array.isArray(gate) ? gate : [gate]) {
          auth = g === 'admin' ? await d.requireSession(req, { adminOnly: true }) : await d.requireAction(req, g);
          if (auth.response) return auth.response;
        }
        const result = await work({ req, d, sb: d.getDb(), session: auth.session, actor: actorOf(auth.session), params: await paramsOf(context) });
        return result instanceof Response ? result : d.json(result);
      } catch (error) { return failure(d.json, error); }
    };
  }
  /* A POST whose body decides the gate: the body is read once and handed to the work. */
  function routed(pick) {
    return async function route(req, context) {
      const d = dependencies(deps);
      const body = await readBody(req);
      if (!body) return d.json({ error: 'Invalid request body.', code: 'INVALID_PATCH' }, 400);
      let gate; let work;
      try { [gate, work] = pick(body); } catch (error) { return failure(d.json, error); }
      return handler(gate, args => work({ ...args, body }))(req, context);
    };
  }

  const chart = {
    GET: handler('view', async ({ req, d, sb }) => {
      const p = query(req);
      const asOf = p.get('as_of') || d.today();
      if (!core.isIsoDate(asOf)) throw core.errorOf('INVALID_DATE_RANGE');
      return d.store.chart(sb, asOf, branchOf(p));
    }),
    POST: routed(body => ['admin', ({ d, sb, actor }) => d.store.saveAccount(sb, { ...core.accountPayload(body), id: undefined, admin_correction: false }, actor)]),
  };

  /* The account balances (the chart's figures, read-only) under the Account Balances module: the old balances page
     was opened with that module, so its replacement is too (/api/account-balances). */
  const balances = { GET: chart.GET };

  const account = {
    GET: handler('view', async ({ d, sb, params }) => {
      if (!core.isUuid(params.id)) throw core.errorOf('ACCOUNT_NOT_FOUND');
      const usage = await d.store.usage(sb, params.id);
      if (!usage) throw core.errorOf('ACCOUNT_NOT_FOUND');
      return { usage, next_child_number: await d.store.nextNumber(sb, params.id) };
    }),
    PATCH: routed(body => ['admin', async ({ d, sb, actor, params }) => {
      if (!core.isUuid(params.id)) throw core.errorOf('ACCOUNT_NOT_FOUND');
      if (body.action === 'deactivate' || body.action === 'restore') {
        const reason = String(body.reason || '').trim();
        if (reason.length < 5) throw core.errorOf('REASON_REQUIRED');
        return d.store.setActive(sb, params.id, body.action === 'restore', reason, actor);
      }
      if (body.action !== undefined) throw core.errorOf('INVALID_PATCH');
      /* active / inactive changes only through deactivate / restore, which require and audit a reason */
      if (body.is_active !== undefined) throw core.errorOf('USE_ACTIVE_ACTION');
      return d.store.saveAccount(sb, { ...core.accountPayload(body), id: params.id }, actor);
    }]),
    DELETE: routed(body => ['admin', ({ d, sb, actor, params }) => {
      if (!core.isUuid(params.id)) throw core.errorOf('ACCOUNT_NOT_FOUND');
      return d.store.deleteAccount(sb, params.id, String(body.reason || '').trim(), actor);
    }]),
  };

  const nextNumber = {
    GET: handler('view', async ({ req, d, sb }) => {
      const parent = query(req).get('parent') || null;
      if (parent && !core.isUuid(parent)) throw core.errorOf('PARENT_NOT_FOUND');
      return { account_code: await d.store.nextNumber(sb, parent) };
    }),
  };

  const integrity = { GET: handler('view', ({ d, sb }) => d.store.integrity(sb)) };

  const statement = {
    GET: handler('view', async ({ req, d, sb }) => {
      const p = query(req);
      const account = (p.get('account') || '').trim();
      if (!account || account.length > 40) throw core.errorOf('ACCOUNT_REQUIRED');
      const { from, to } = dateRange(p, d);
      const result = await d.store.statement(sb, { account, from, to, branch: branchOf(p), children: boolParam(p.get('children')) });
      return { ...result, today: d.today() };
    }),
  };

  /* The journal book: every posted entry of the period, both ledgers, paged in the database. */
  const ledgerList = {
    GET: handler('view', async ({ req, d, sb }) => {
      const p = query(req);
      const { from, to } = dateRange(p, d);
      const src = p.get('src') || null;
      if (src && !['native', 'imported', 'not_counted'].includes(src)) throw core.errorOf('INVALID_PATCH');
      const q = (p.get('q') || '').trim();
      if (q.length > 100) throw core.errorOf('FIELD_TOO_LONG');
      const pageSize = Math.min(500, Math.max(1, Number(p.get('pageSize')) || 50));
      const page = Math.max(1, Number(p.get('page')) || 1);
      const out = await d.store.entryList(sb, { from, to, q, src, limit: pageSize, offset: (page - 1) * pageSize });
      return { ...out, page, pageSize };
    }),
  };

  const entry = {
    GET: handler('view', async ({ d, sb, params }) => {
      const src = params.src === 'native' ? 'native' : params.src === 'imported' ? 'imported' : null;
      if (!src || !params.key || String(params.key).length > 80) throw core.errorOf('ENTRY_NOT_FOUND');
      return d.store.entry(sb, src, decodeURIComponent(String(params.key)));
    }),
    POST: async function post(req, context) {
      const d = dependencies(deps);
      const body = await readBody(req);
      if (!body) return d.json({ error: 'Invalid request body.', code: 'INVALID_PATCH' }, 400);
      /* One table binds each action to the permissions it needs; the action must be one of its keys as a plain string
         (no inherited key, no array or object). A correction reverses (Reverse) and opens a new draft (Add). */
      const ACTIONS = { copy: ['add'], approve: ['post'], correct: ['reverse', 'add'] };
      const action = body.action;
      if (typeof action !== 'string' || !Object.prototype.hasOwnProperty.call(ACTIONS, action)) {
        return d.json({ error: 'Unknown action.', code: 'INVALID_PATCH' }, 400);
      }
      return handler(ACTIONS[action], async ({ sb, actor, params }) => {
        const src = params.src === 'native' ? 'native' : params.src === 'imported' ? 'imported' : null;
        const key = decodeURIComponent(String(params.key || ''));
        if (!src || !key || key.length > 80) throw core.errorOf('ENTRY_NOT_FOUND');
        if (action === 'copy') {
          const idem = header(req, 'idempotency-key') || body.idempotency_key;
          if (!idem || String(idem).length > 120) throw core.errorOf('IDEMPOTENCY_KEY_REQUIRED');
          return d.store.copyEntry(sb, src, key, String(idem), actor);
        }
        /* approve and correct act on the journal voucher behind a native entry */
        const current = await d.store.entry(sb, src, key);
        const voucher = current && current.voucher;
        if (src !== 'native' || !voucher || voucher.kind !== 'journal') throw core.errorOf('NOT_FOUND');
        const version = Number(body.expected_version);
        if (!Number.isInteger(version)) throw core.errorOf('STALE_VERSION');
        if (action === 'approve') return d.store.approve(sb, voucher.id, version, body.note ? String(body.note).slice(0, 500) : null, actor);
        if (action !== 'correct') throw core.errorOf('INVALID_PATCH');
        const reason = String(body.reason || '').trim();
        if (reason.length < 5) throw core.errorOf('REASON_REQUIRED');
        if (reason.length > 500) throw core.errorOf('REASON_TOO_LONG');
        if (body.date && !core.isIsoDate(body.date)) throw core.errorOf('INVALID_DATE_RANGE');
        const idem = header(req, 'idempotency-key') || body.idempotency_key || `${voucher.id}:${version}`;
        return d.store.correct(sb, voucher.id, reason, version, body.date || d.today(), String(idem).slice(0, 120), actor);
      })(req, context);
    },
  };

  /* Approval of a draft manual journal (/api/journal-entries/[id]/approve): GET the approval (View), POST approves the
     version shown (Post). Any later edit of the draft moves its version on and the approval reads as stale. */
  const approval = {
    GET: handler('view', async ({ d, sb, params }) => {
      if (!core.isUuid(params.id)) throw core.errorOf('NOT_FOUND');
      return { approval: await d.store.approvalOf(sb, params.id) };
    }),
    POST: routed(body => ['post', ({ d, sb, actor, params }) => {
      if (!core.isUuid(params.id)) throw core.errorOf('NOT_FOUND');
      const version = Number(body.expected_version);
      if (!Number.isInteger(version)) throw core.errorOf('STALE_VERSION');
      return d.store.approve(sb, params.id, version, body.note ? String(body.note).slice(0, 500) : null, actor);
    }]),
  };

  const recurring = {
    GET: handler('view', ({ d, sb }) => d.store.recurringList(sb)),
    POST: routed(body => {
      /* an id that was sent must be a real one: a malformed id is refused, never treated as a new template */
      const hasId = body.id !== undefined && body.id !== null && body.id !== '';
      if (hasId && !core.isUuid(body.id)) throw core.errorOf('NOT_FOUND');
      return [hasId ? 'edit' : 'add', ({ d, sb, actor }) => d.store.recurringSave(sb, core.recurringPayload(body), actor)];
    }),
  };
  const recurringItem = {
    POST: routed(body => {
      if (body.action === 'pause' || body.action === 'resume') {
        return ['edit', ({ d, sb, actor, params }) => {
          if (!core.isUuid(params.id)) throw core.errorOf('NOT_FOUND');
          return d.store.recurringStatus(sb, params.id, body.action === 'pause' ? 'paused' : 'active', actor);
        }];
      }
      if (body.action === 'generate') {
        return ['add', ({ d, sb, actor, params }) => {
          if (!core.isUuid(params.id)) throw core.errorOf('NOT_FOUND');
          const asOf = body.as_of || d.today();
          if (!core.isIsoDate(asOf) || asOf > addDays(d.today(), 366)) throw core.errorOf('INVALID_DATE_RANGE');
          return d.store.recurringGenerate(sb, params.id, asOf, actor);
        }];
      }
      throw core.errorOf('INVALID_PATCH');
    }),
  };

  const costCenters = {
    GET: handler('view', async ({ req, d, sb }) => {
      const p = query(req);
      const { from, to } = dateRange(p, d);
      return d.store.costCenters(sb, from, to, branchOf(p));
    }),
    POST: routed(body => {
      if (body.action === 'import') return ['admin', ({ d, sb, actor }) => d.store.costCenterImport(sb, actor)];
      if (body.action === 'archive' || body.action === 'restore') {
        return ['edit', ({ d, sb, actor }) => {
          if (!core.isUuid(body.id)) throw core.errorOf('COST_CENTER_NOT_FOUND');
          return d.store.costCenterArchive(sb, body.id, body.action === 'archive', String(body.reason || '').trim(), actor);
        }];
      }
      if (body.action !== undefined) throw core.errorOf('INVALID_PATCH');
      const hasId = body.id !== undefined && body.id !== null && body.id !== '';
      if (hasId && !core.isUuid(body.id)) throw core.errorOf('COST_CENTER_NOT_FOUND');
      const editing = hasId;
      /* giving a code's imported history to a centre is an administrator mapping (with a reason, checked in the database) */
      return [body.map_history === true ? ['admin', editing ? 'edit' : 'add'] : editing ? 'edit' : 'add', ({ d, sb, actor }) => d.store.costCenterSave(sb, { ...core.costCenterPayload(body), id: editing ? body.id : undefined }, actor)];
    }),
  };
  const costCenterStatement = {
    GET: handler('view', async ({ req, d, sb }) => {
      const p = query(req);
      const code = (p.get('code') || '').trim();
      if (!code || code.length > 40) throw core.errorOf('COST_CENTER_REQUIRED');
      const { from, to } = dateRange(p, d);
      return d.store.costCenterStatement(sb, { code, from, to, branch: branchOf(p), children: boolParam(p.get('children')) !== false });
    }),
  };

  return { chart, balances, account, nextNumber, integrity, statement, ledgerList, entry, approval, recurring, recurringItem, costCenters, costCenterStatement };
}

module.exports = { createLedgerRoutes, today };
