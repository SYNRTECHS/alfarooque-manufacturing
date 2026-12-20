import { NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { isSuperAdminEmail } from './lib/superAdmin';
import { pageGate, effectiveSession } from '../shared/appAccess';

const APP_ID = 'accounting';

const COOKIE_NAME = 'af_accounting_session';
const SSO_COOKIE_NAME = 'af_sso_session';

async function verify(token) {
  try {
    const secret = new TextEncoder().encode(process.env.JWT_SECRET || '');
    const { payload } = await jwtVerify(token, secret);
    return payload;
  } catch (_) { return null; }
}

async function verifySso(token) {
  try {
    const secret = new TextEncoder().encode(process.env.SSO_JWT_SECRET || process.env.JWT_SECRET || '');
    const { payload } = await jwtVerify(token, secret);
    return payload && payload.sso === true ? payload : null;
  } catch (_) { return null; }
}

async function readAnySession(req) {
  const token = req.cookies.get(COOKIE_NAME)?.value;
  const session = token ? await verify(token) : null;
  if (session) return { session, viaSso: false };
  const ssoToken = req.cookies.get(SSO_COOKIE_NAME)?.value;
  const sso = ssoToken ? await verifySso(ssoToken) : null;
  return { session: sso, viaSso: !!sso };
}

const ADMIN_ONLY_PREFIXES = ['/settings', '/users'];
/* /api/dashboard and /api/reports are RE-ACTIVATED (product decision,
   2026-08-13): they now back a real local aggregation layer built on top
   of the synced SmartERP snapshot (erp_financial_source_records) plus
   AL FAROOQUE's own local records (pm_purchase_requests, erp_project_payments)
   — never fabricated data, never a SmartLife write. Everything still
   genuinely unbuilt (chart-of-accounts/journal-entries/invoices/bills/
   payments/banking/expenses/assets) stays retired until it has a real
   backend, so users are never shown a page that quietly does nothing. */
/* /api/payments and /payments left these lists with the receipt and payment vouchers (v25), /api/expenses and /expenses
   with expense vouchers, /api/banking and /banking with cash and bank balances and transfers, /api/journal-entries and
   /journal-entries with manual journal entries: their old handlers and legacy pages were replaced in the same change
   (/api/banking/transactions answers 410 in its own handler). The others stay retired until theirs are. */
/* /api/chart-of-accounts and /chart-of-accounts left these lists with the ledger core (supabase/acc-schema-v32-ledger-core.sql):
   the legacy handler wrote straight to acc_chart_of_accounts with no audit and no rule; it was replaced by audited
   database functions (administrators only for changes) and the tree / statement pages. /assets stays retired until the
   fixed-asset register (gap list RG10) has a backend. */
const LOCAL_FINANCIAL_APIS = [
  '/api/assets',
];
const LEGACY_FINANCIAL_PAGES = [
  '/assets',
];
/* Native Alfarooque sales invoices and purchase bills (supabase/acc-schema-v05-native-documents.sql) have a real backend
   again: drafts, gated posting, payments and reversals. Their pages go through the normal page gate; their APIs enforce
   requireAction() themselves and answer JSON, so the middleware never answers an API call with an HTML redirect.
   Receipt, payment and expense vouchers, cash and bank accounts, balances, transfers and manual journal entries
   (supabase/acc-schema-v25-vouchers-journals.sql) work the same way. This list is checked before the retired one. */
const NATIVE_DOCUMENT_APIS = ['/api/invoices', '/api/bills', '/api/receipts', '/api/payments', '/api/expenses', '/api/banking', '/api/journal-entries', '/api/chart-of-accounts'];

/* The two canonical document lists. Old list URLs (bookmarks, links in reports and other apps) land on them with their
   query kept, so ?edit=<id> and filters still work; the imported lists open filtered to their source. Detail pages
   (/invoices/<id>, /bills/<id>, /smartlife/<type>/<id>/print) are unchanged. */
const LIST_REDIRECTS = {
  '/invoices': ['/sales-invoices', null], '/bills': ['/purchase-invoices', null],
  '/smartlife/sales-invoices': ['/sales-invoices', 'smartlife'], '/smartlife/purchases': ['/purchase-invoices', 'smartlife'],
  '/smartlife/purchase-invoices': ['/purchase-invoices', 'smartlife'],
  /* The snapshot reports replaced by the native financial reports over the ledger (supabase/acc-schema-v33). */
  '/smartlife/trial-balance': ['/financial-reports/trial-balance', null], '/smartlife/income-statement': ['/financial-reports/income-statement', null],
  '/smartlife/financial-position': ['/financial-reports/financial-position', null], '/smartlife/product-balances': ['/financial-reports/products-balances', null],
};

function listRedirect(req) {
  const hit = LIST_REDIRECTS[req.nextUrl.pathname.replace(/\/+$/, '')];
  if (!hit) return null;
  const url = req.nextUrl.clone();
  url.pathname = req.nextUrl.basePath + hit[0];
  if (hit[1] && !url.searchParams.get('source')) url.searchParams.set('source', hit[1]);
  return NextResponse.redirect(url, 308);
}

/* Snapshot pages replaced by the native ledger-core pages (v32). Saved links land on the native page with the query
   parameters that still mean something there; nothing else is carried over. Each target is served under the SAME
   permission module as the old page (apps/shared/permissionRegistry.js moduleFromPath), so whoever could open the old
   page can open the new one: accounts -> accounts, account-balances -> account-balances, daily-move -> journals,
   cost-centers -> cost-centers (lib/ledgerCore.test.js checks it). */
const NATIVE_REDIRECTS = {
  '/smartlife/accounts': ['/chart-of-accounts', ['branch', 'q', 'as_of'], {}],
  '/smartlife/account-balances': ['/account-balances', ['branch', 'q', 'as_of'], {}],
  '/smartlife/daily-move': ['/journal-entries/ledger', ['from', 'to', 'q'], {}],
  '/smartlife/cost-centers': ['/cost-centers', ['from', 'to', 'branch'], {}],
};

function nativeRedirect(req) {
  const hit = NATIVE_REDIRECTS[req.nextUrl.pathname.replace(/\/+$/, '')];
  if (!hit) return null;
  const url = req.nextUrl.clone();
  url.pathname = req.nextUrl.basePath + hit[0];
  const kept = new URLSearchParams();
  for (const key of hit[1]) { const v = req.nextUrl.searchParams.get(key); if (v) kept.set(key, v); }
  for (const [key, value] of Object.entries(hit[2])) kept.set(key, value);
  url.search = kept.toString();
  return NextResponse.redirect(url, 308);
}

function redirectTo(req, path) {
  return NextResponse.redirect(new URL(req.nextUrl.basePath + path, req.url));
}


export async function middleware(req) {
  const { pathname } = req.nextUrl;
  const { session: rawSession, viaSso } = await readAnySession(req);
  const session = effectiveSession(rawSession, isSuperAdminEmail(rawSession && rawSession.email));

  if (NATIVE_DOCUMENT_APIS.some(p => pathname === p || pathname.startsWith(p + '/'))) return NextResponse.next();
  if (LOCAL_FINANCIAL_APIS.some(p => pathname.startsWith(p))) {
    return NextResponse.json({ error: 'This local financial API is retired. SmartLife is the financial source of truth.' }, { status: 410 });
  }

  if (pathname.startsWith('/login')) {
    if (session) return redirectTo(req, '/sales-invoices');
    return NextResponse.next();
  }

  if (!session) return redirectTo(req, '/login');

  const moved = listRedirect(req) || nativeRedirect(req);
  if (moved) return moved;

  if (LEGACY_FINANCIAL_PAGES.some(p => pathname === p || pathname.startsWith(p + '/'))) {
    return redirectTo(req, '/sales-invoices');
  }

  /* Shared, unit-tested page gate (apps/shared/appAccess.js): application
     access first (non-admins only), then admin-only pages. Never a silent
     bounce to the dashboard: no access -> /no-access, non-admin on an
     admin page -> /forbidden. User management never depends on the
     application-access rows. */
  const gate = pageGate({ session, viaSso, pathname, appId: APP_ID, adminOnlyPrefixes: ADMIN_ONLY_PREFIXES, loginPrefixes: [] });
  if (gate.action === 'no-access') return redirectTo(req, '/no-access');
  if (gate.action === 'forbidden') return redirectTo(req, '/forbidden?from=' + encodeURIComponent(pathname));

  return NextResponse.next();
}

export const config = {
  matcher: ['/launch/:path*',
    '/dashboard/:path*', '/chart-of-accounts/:path*', '/journal-entries/:path*',
    '/invoices/:path*', '/bills/:path*', '/sales-invoices/:path*', '/purchase-invoices/:path*', '/receipts/:path*', '/payments/:path*', '/banking/:path*',
    '/expenses/:path*', '/assets/:path*', '/reports/:path*', '/financial-reports/:path*', '/vat/:path*', '/settings/:path*', '/users/:path*',
    /* The editable customer and supplier master (pages only: /api/customers and /api/suppliers enforce
       requireAction() themselves and always answer JSON). */
    '/customers/:path*', '/suppliers/:path*',
    /* Account balances (v32): the page gate only; /api/account-balances enforces the Account Balances module itself. */
    '/account-balances', '/account-balances/:path*',
    /* Cost centres (v32): the page gate only; /api/cost-centers enforces the Cost Centers module itself. */
    '/cost-centers', '/cost-centers/:path*',
    /* Human Resources workspace pages (the page gate only; /api/hr/** enforces the HR modules itself and answers JSON). */
    '/hr', '/hr/:path*',
    '/smartlife/:path*', '/api/chart-of-accounts/:path*', '/api/journal-entries/:path*',
    '/api/invoices/:path*', '/api/bills/:path*', '/api/payments/:path*',
    '/api/banking/:path*', '/api/expenses/:path*', '/api/assets/:path*',
    /* /api/dashboard and /api/reports are intentionally NOT matched here —
       same as /api/smartlife/*: auth is enforced inside each route via
       requireSession(), not by this middleware. */
  ],
};
