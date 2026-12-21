'use client';

import { useEffect, useState } from 'react';
import { usePathname } from 'next/navigation';
import { useLanguage } from '@/lib/i18n';
import { GlassIcon } from '@/components/GlassIcons';
import AppSwitcherButtons from '@/components/AppSwitcherButtons';
import { GlassToastHost } from '@/components/glass';
import { readPref, writePref, THEME_PREF_COOKIE } from '@/lib/prefs';
import ModuleActionVisibility from '../../shared/ModuleActionVisibility';
import EnvironmentBanner from '@/components/EnvironmentBanner';

/* Grouped nav — every href is an EXISTING route (the generic
   /smartlife/[resource] page for every SmartERP-backed module, or an
   already-working local page). No new physical routes were created to
   build this list; see apps/accounting/app/(protected)/smartlife/[resource]/page.js
   MODULES for the full SmartERP-backed set. "Purchase Invoices" pointed at a
   resource key ('purchase-invoices') that has never existed in
   SMARTLIFE_RESOURCES (the real key is 'purchases') — fixed here.
   "Expenses" pointed at '/smartlife/expenses', a resource key that ALSO
   never existed in MODULES — the generic [resource] page's fallback
   (`LABELS[params.resource] ? params.resource : 'sales-invoices'`) silently
   rendered Sales Invoices data under the Expenses label. Removed entirely
   (no SmartERP expenses endpoint exists to replace it with). */
const NAV_GROUPS = [
  { group: null, items: [
    { href: '/dashboard', label: 'Dashboard', labelAr: 'الرئيسية', icon: 'grid' },
  ] },
  { group: 'Accounting System', groupAr: 'النظام المحاسبي', collapsible: true, items: [
    { href: '/smartlife/accounting-system', label: 'Accounting System', labelAr: 'النظام المحاسبي', icon: 'chart' },
    /* Native ledger-core pages (v32); the old snapshot routes redirect to them (middleware.js NATIVE_REDIRECTS). */
    { href: '/chart-of-accounts', label: 'Chart of Accounts', labelAr: 'دليل الحسابات', icon: 'ledger' },
    { href: '/account-balances', label: 'Account Balances', labelAr: 'أرصدة الحسابات', icon: 'balance' },
    { href: '/journal-entries/ledger', label: 'Daily Move', labelAr: 'اليومية العامة', icon: 'ledger' },
    { href: '/smartlife/receipts', label: 'Receipts', labelAr: 'سندات القبض', icon: 'invoice' },
    { href: '/smartlife/cash-receipts', label: 'Cash Receipts', labelAr: 'سندات القبض النقدي', icon: 'invoice' },
    /* Native reports over the ledger (supabase/acc-schema-v33); the old snapshot routes redirect here (middleware.js). */
    { href: '/financial-reports/trial-balance', label: 'Trial Balance', labelAr: 'ميزان المراجعة', icon: 'balance' },
    { href: '/financial-reports/income-statement', label: 'Income Statement', labelAr: 'قائمة الدخل', icon: 'chart' },
    { href: '/financial-reports/financial-position', label: 'Financial Position', labelAr: 'المركز المالي', icon: 'chart' },
    { href: '/smartlife/cash-flow', label: 'Cash Flow Statement', labelAr: 'قائمة التدفقات النقدية', icon: 'chart' },
    { href: '/cost-centers', label: 'Cost Centers', labelAr: 'مراكز التكلفة', icon: 'target' },
    /* Kept in this application's books (v25): cash and bank balances and transfers between them. */
    { href: '/banking', label: 'Cash & Bank', labelAr: 'النقدية والبنوك', icon: 'balance' },
    { href: '/banking/transfers', label: 'Transfers', labelAr: 'التحويلات', icon: 'balance' },
    { href: '/banking/reconciliation', label: 'Bank Reconciliation', labelAr: 'تسوية البنك', icon: 'balance' },
    { href: '/journal-entries', label: 'Journal Entries', labelAr: 'قيود اليومية', icon: 'ledger' },
    { href: '/journal-entries/recurring', label: 'Recurring Journal Entries', labelAr: 'قيود اليومية المتكررة', icon: 'ledger' },
    { href: '/chart-of-accounts/statement', label: 'Account Statement', labelAr: 'كشف حساب', icon: 'ledger' },
    { href: '/vat', label: 'VAT Report', labelAr: 'تقرير ضريبة القيمة المضافة', icon: 'percent-doc' },
    /* Invoices and bills are native documents again (Sales and Purchasing groups). Receipt and payment vouchers,
       expenses, cash and bank, transfers and manual journal entries are kept in this application's books (v25) and
       linked above and in the Sales and Purchasing groups. Only /chart-of-accounts and /assets are still retired:
       middleware.js LEGACY_FINANCIAL_PAGES redirects them before they render and their /api/* routes answer 410.
       So "Recurring Journal Entries" / "Depreciation Of Assets" / "Payment Methods" / Cheque Books / etc still have
       no real, reachable implementation — do not link to these paths. */
  ] },
  /* Financial Reports — the existing hub (apps/accounting/app/(protected)/
     smartlife/[resource]/page.js FinancialReportsView + /api/smartlife/
     reports) stays as the landing/overview item. Below it are real,
     independently-working report pages that were never linked from the
     sidebar at all:
       - /reports: a local report GENERATOR (income statement, balance
         sheet, cash flow, VAT, inventory valuation, project costing,
         summary — apps/accounting/app/(protected)/reports/page.js,
         REPORT_TITLES) built from AL FAROOQUE's own local records, not the
         SmartERP mirror. Unlike journal-entries/expenses/payments/etc, this
         page and its /api/reports backend are explicitly NOT in
         middleware.js's retired-pages list (re-activated 2026-08-13 per
         that file's own comment) — confirmed live, /reports renders its
         real report-type picker with no redirect. Real match for "Optional
         Reports" (the user picks which report to run).
       NOTE: no separate "Expense Report" or "Payments Report" is linked
       here: expenses and vouchers have their own lists (with Excel), and
       the Books Reports carry the payments report.
     Account Balances / Cost Centers / Cash Flow Statement are intentionally
     repeated here (same href as their Accounting System entry) because
     Financial Reports is the reporting/analysis grouping and those three
     are genuinely reports, not just operational lookups — see commit
     message for the full per-item investigation. Every other requested
     SmartLife report name (Sales Costs Report, Customer And Supplier
     Report, both debt-aging reports, Tax Return, Overview Chart, Best
     Purchasing/Selling Products, Warehouse Stock Chart, Stock Exchange
     Orders, Register Report, Stagnant Products, Excise Tax Report, Sales
     Raw Products, Transfers Products, Adjustments Report, Categories
     Report, Brands Report, Payments By Method, Inactive Customers, Staff
     Report, Stock Count Reports, Raw Materials Linked to Assembly, Group
     Product Prices Report, Stock Receipt, Stock Supply Orders Report,
     Quotes Report, Statistical Total Profits as a standalone page) has no
     real implementation anywhere in this app and was left out rather than
     given a fake href. */
  { group: 'Financial Reports', groupAr: 'التقارير المالية', collapsible: true, items: [
    { href: '/smartlife/financial-reports', label: 'Financial Reports', labelAr: 'التقارير المالية', icon: 'chart' },
    /* Ledger-report engine (supabase/acc-schema-v33-financial-reports.sql): imported SmartLife ledger + books kept here. */
    { href: '/financial-reports/trial-balance', label: 'Trial Balance', labelAr: 'ميزان المراجعة', icon: 'balance' },
    { href: '/financial-reports/financial-position', label: 'Financial Position', labelAr: 'المركز المالي', icon: 'ledger' },
    { href: '/financial-reports/income-statement', label: 'Income Statement', labelAr: 'قائمة الدخل', icon: 'chart' },
    { href: '/financial-reports/year-end-closing', label: 'Year-end Closing', labelAr: 'إقفال السنة المالية', icon: 'ledger' },
    { href: '/reports/books', label: 'Books Reports', labelAr: 'تقارير الدفاتر', icon: 'ledger' },
    { href: '/reports/budgets', label: 'Budgets', labelAr: 'الموازنات', icon: 'target' },
    { href: '/reports', label: 'Optional Reports', labelAr: 'تقارير اختيارية', icon: 'chart' },
    { href: '/account-balances', label: 'Accounts Balances Report', labelAr: 'تقرير أرصدة الحسابات', icon: 'balance' },
    { href: '/cost-centers', label: 'Cost Centers Report', labelAr: 'تقرير مراكز التكلفة', icon: 'target' },
    { href: '/smartlife/cash-flow', label: 'Cash Flow Report', labelAr: 'تقرير التدفقات النقدية', icon: 'chart' },
  ] },
  /* One page per document type: native Alfarooque documents and imported SmartLife history in a single server-paged
     list (components/DocumentRegisterList.js). Each row shows its source. The old /invoices, /bills,
     /smartlife/sales-invoices and /smartlife/purchases list URLs redirect here (middleware.js). */
  /* Customers and Suppliers open the editable master (components/PartyMasterList.js: public.customers and
     qt_suppliers, the rows QuotePro and Projects use). The read-only SmartLife lists stay at /smartlife/customers and
     /smartlife/suppliers and are linked from those pages as "History from SmartLife". */
  { group: 'Sales', groupAr: 'المبيعات', items: [
    { href: '/sales-invoices', label: 'Sales Invoices', labelAr: 'فواتير المبيعات', icon: 'invoice' },
    { href: '/customers', label: 'Customers', labelAr: 'العملاء', icon: 'users' },
    { href: '/smartlife/customers/statement', label: 'Customer Statements', labelAr: 'كشوف حسابات العملاء', icon: 'ledger' },
    /* Open documents by days overdue (components/PartyAgeing.js); the same register rows as the statements. */
    { href: '/smartlife/customers/ageing', label: 'Receivables Ageing', labelAr: 'أعمار الذمم المدينة', icon: 'chart' },
    /* Receipt vouchers kept in this application's books (v25: components/VoucherList.js). The imported SmartLife
       payment history keeps its page under its own name. */
    { href: '/receipts', label: 'Receipt Vouchers', labelAr: 'سندات القبض', icon: 'card-pay' },
    { href: '/smartlife/payments', label: 'Payment history (SmartLife)', labelAr: 'سجل المدفوعات (سمارت لايف)', icon: 'card-pay' },
  ] },
  { group: 'Purchasing', groupAr: 'المشتريات', items: [
    { href: '/purchase-invoices', label: 'Purchase Invoices', labelAr: 'فواتير المشتريات', icon: 'invoice' },
    { href: '/payments', label: 'Payment Vouchers', labelAr: 'سندات الصرف', icon: 'card-pay' },
    { href: '/expenses', label: 'Expenses', labelAr: 'المصروفات', icon: 'card-pay' },
    { href: '/purchase-requests', label: 'Purchase Requests', labelAr: 'طلبات الشراء', icon: 'quote' },
    { href: '/suppliers', label: 'Suppliers', labelAr: 'الموردون', icon: 'users' },
    { href: '/smartlife/suppliers/statement', label: 'Supplier Statements', labelAr: 'كشوف حسابات الموردين', icon: 'ledger' },
    { href: '/smartlife/suppliers/ageing', label: 'Payables Ageing', labelAr: 'أعمار الذمم الدائنة', icon: 'chart' },
  ] },
  { group: 'Inventory', groupAr: 'المخزون', items: [
    { href: '/inventory', label: 'Inventory', labelAr: 'المخزون', icon: 'warehouse' },
    { href: '/financial-reports/products-balances', label: 'Product Balances', labelAr: 'أرصدة المنتجات', icon: 'balance' },
    { href: '/smartlife/products', label: 'Products', labelAr: 'المنتجات', icon: 'box' },
    { href: '/smartlife/categories', label: 'Categories', labelAr: 'الفئات', icon: 'folder' },
    { href: '/smartlife/brands', label: 'Brands', labelAr: 'العلامات التجارية', icon: 'tag' },
    { href: '/smartlife/units', label: 'Units', labelAr: 'الوحدات', icon: 'ruler' },
    { href: '/smartlife/warehouses', label: 'Warehouses / Branches', labelAr: 'المستودعات / الفروع', icon: 'warehouse' },
    { href: '/smartlife/tax', label: 'Tax', labelAr: 'الضرائب', icon: 'percent-doc' },
  ] },
  { group: 'Other', groupAr: 'أخرى', items: [
    { href: '/smartlife/gift-cards', label: 'Gift Cards', labelAr: 'بطاقات الهدايا', icon: 'gift' },
    { href: '/smartlife/coupons', label: 'Coupons', labelAr: 'القسائم', icon: 'ticket' },
    { href: '/users', label: 'Users', labelAr: 'المستخدمون', icon: 'user', adminOnly: true },
    { href: '/smartlife/cashiers', label: 'Cashiers', labelAr: 'الصرافون', icon: 'cashier' },
  ] },
  { group: null, items: [
    { href: '/settings', label: 'Settings', labelAr: 'الإعدادات', icon: 'gear' },
    { href: '/settings/permissions', label: 'Users & Permissions', labelAr: 'المستخدمون والصلاحيات', icon: 'user', adminOnly: true },
    { href: '/settings/numbering', label: 'Document numbering', labelAr: 'ترقيم المستندات', icon: 'ledger', adminOnly: true },
    { href: '/settings/payment-methods', label: 'Payment methods', labelAr: 'طرق الدفع', icon: 'balance', adminOnly: true },
    { href: '/settings/approvals', label: 'Approvals', labelAr: 'الاعتمادات', icon: 'ledger', adminOnly: true },
    { href: '/settings/templates', label: 'Print templates', labelAr: 'قوالب الطباعة', icon: 'ledger', adminOnly: true },
    { href: '/settings/export', label: 'Data export', labelAr: 'تصدير البيانات', icon: 'ledger', adminOnly: true },
    { href: '/settings/audit', label: 'Audit history', labelAr: 'سجل التدقيق', icon: 'ledger', adminOnly: true },
    { href: '/settings/integrations', label: 'Integrations', labelAr: 'التكاملات', icon: 'gear', adminOnly: true },
    { href: '/settings/accounting', label: 'Accounting Setup', labelAr: 'إعداد المحاسبة', icon: 'ledger', adminOnly: true },
    { href: '/settings/data-import', label: 'Data Import', labelAr: 'استيراد البيانات', icon: 'folder', adminOnly: true },
  ] },
];

/* Human Resources workspace (apps/accounting/app/(protected)/hr/**). Shown instead of the Accounting navigation on any
   /hr page; the header's workspace switch moves between the two. Every page listed here exists; each link is hidden by
   ModuleActionVisibility when the user lacks View on its HR module (apps/shared/permissionRegistry.js moduleFromPath). */
const HR_NAV_GROUPS = [
  { group: null, items: [
    { href: '/hr', label: 'HR Dashboard', labelAr: 'لوحة الموارد البشرية', icon: 'grid' },
  ] },
  { group: 'Employees', groupAr: 'الموظفون', items: [
    { href: '/hr/employees', label: 'Employees', labelAr: 'الموظفون', icon: 'users' },
    { href: '/hr/employees/volunteers', label: 'Volunteers', labelAr: 'المتطوعون', icon: 'heart' },
    { href: '/hr/employees/inactive', label: 'Inactive & terminated', labelAr: 'غير النشطين ومنتهو الخدمة', icon: 'user' },
  ] },
  { group: 'Organization', groupAr: 'التنظيم', items: [
    { href: '/hr/org', label: 'Organization structure', labelAr: 'الهيكل التنظيمي', icon: 'folder' },
    { href: '/hr/documents', label: 'HR documents', labelAr: 'مستندات الموارد البشرية', icon: 'shield' },
  ] },
  { group: 'Workspaces', groupAr: 'مساحات العمل', items: [
    { href: '/dashboard', label: 'Back to Accounting', labelAr: 'العودة إلى المحاسبة', icon: 'ledger' },
  ] },
];
/* The HR pages in order of preference: the workspace switch opens the first one the user may view. */
const HR_LANDING = [['/hr', 'hr_dashboard'], ['/hr/employees', 'hr_employees'], ['/hr/org', 'hr_org_structure'], ['/hr/documents', 'hr_documents']];

export default function Shell({ children, active }) {
  const { lang, setLang } = useLanguage();
  const [user, setUser] = useState(null);
  const [dark, setDark] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /* The workspace follows the URL (usePathname renders the same on the server and the client). */
  const pathname = usePathname() || '';
  const workspace = pathname === '/hr' || pathname.startsWith('/hr/') ? 'hr' : 'accounting';
  const [hrHref, setHrHref] = useState(null);
  useEffect(() => {
    let alive = true;
    fetch('/api/my-permissions', { credentials: 'same-origin', cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then(body => {
        if (!alive || !body) return;
        const can = id => { const row = (body.modules || []).find(m => m.id === id); return !!(row && (row.actions || row.permission || {}).view); };
        const hit = HR_LANDING.find(([, id]) => can(id));
        setHrHref(hit ? hit[0] : null);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    fetch('/api/auth', { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : null)
      .then(d => d && setUser(d.user))
      .catch(() => {});
    try {
      const saved = readPref(THEME_PREF_COOKIE) || localStorage.getItem('af-accounting-theme');
      setDark(saved === 'dark');
    } catch (_) {}
    /* Background SmartLife sync trigger — fire-and-forget, never awaited,
       never blocks render (this whole block runs after the page is already
       showing). Once per browser tab per session (sessionStorage guard) so
       navigating between pages doesn't refire it on every mount. The actual
       decision to skip (already synced recently / already running elsewhere)
       is made server-side in the central sync route — this is just the
       trigger, not the sync itself, so even if several tabs/apps all fire it
       around the same time, only one real sync runs (see
       apps/crm/app/api/integrations/[key]/sync/route.js). */
    const fireBackgroundSync = () => fetch('/api/smartlife/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin', body: JSON.stringify({ trigger: 'background' }),
    }).catch(() => {});
    try {
      if (!sessionStorage.getItem('af_smartlife_bg_sync_fired')) {
        sessionStorage.setItem('af_smartlife_bg_sync_fired', '1');
        fireBackgroundSync();
      }
    } catch (_) {}
    /* Bounded recurring refresh: one trigger every 30 minutes, only while this tab is visible. The central route still
       decides (fresh data, a run already in progress, or the SmartLife login cooldown all skip), so several open tabs
       cannot cause more than one run. */
    const timer = setInterval(() => { if (document.visibilityState === 'visible') fireBackgroundSync(); }, 30 * 60 * 1000);
    return () => clearInterval(timer);
  }, []);

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle('dark', next);
    try { localStorage.setItem('af-accounting-theme', next ? 'dark' : 'light'); } catch (_) {}
    writePref(THEME_PREF_COOKIE, next ? 'dark' : 'light');
  }

  async function logout() {
    try { await fetch('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ action: 'logout' }) }); } catch (_) {}
    window.location.href = '/login';
  }

  // Keep the server render and the first client render identical. Reading
  // window.location during render made the active-link class differ during
  // hydration (server: inactive, client: active), producing noisy warnings.
  const [currentPath, setCurrentPath] = useState('');
  useEffect(() => { setCurrentPath(window.location.pathname); }, []);

  /* Collapsible groups (Accounting System / Financial Reports) — plain
     component state, same pattern as every other piece of UI state in this
     file (theme/lang/sidebarOpen), no new persistence layer. `openGroups`
     only overrides the default once a group has been explicitly toggled;
     until then a collapsible group auto-opens when the current route
     belongs to it, so navigating straight to e.g. /smartlife/trial-balance
     shows it expanded and highlighted without a click. */
  const [openGroups, setOpenGroups] = useState({});
  function isGroupActive(section) {
    return section.items.some(item => currentPath.startsWith(item.href));
  }
  function isGroupExpanded(section) {
    if (!section.collapsible) return true;
    const key = section.group;
    return openGroups[key] !== undefined ? openGroups[key] : isGroupActive(section);
  }
  function toggleGroup(section) {
    const key = section.group;
    setOpenGroups(o => ({ ...o, [key]: !isGroupExpanded(section) }));
  }

  return (
    <div className="min-h-screen flex text-[color:var(--tx)]">
      <ModuleActionVisibility />
      {/* Sidebar */}
      <aside className={
        'fixed lg:static z-40 inset-y-0 start-0 w-64 shrink-0 flex flex-col transition-transform af-sidebar ' +
        'bg-[color:var(--sidebar-bg)] border-e border-[color:var(--sidebar-border)] ' +
        (sidebarOpen ? 'translate-x-0' : '-translate-x-full rtl:translate-x-full lg:!translate-x-0')
      }>
        {/* Logo */}
        <div className="flex items-center gap-3 px-5 h-16 border-b border-[color:var(--sidebar-border)] shrink-0">
          <img src="/logo.png" alt="AF" className="h-9 w-9 object-contain rounded-xl" />
          <div>
            <div className="text-[color:var(--sidebar-active-text)] font-bold text-sm leading-tight">AL FAROOQUE</div>
            <div className="text-[color:var(--sidebar-text-muted)] text-[10px]">{workspace === 'hr' ? (lang === 'ar' ? 'الموارد البشرية' : 'Human Resources') : (lang === 'ar' ? 'المحاسبة' : 'Accounting')}</div>
          </div>
        </div>
        {/* Nav */}
        <nav className="flex-1 overflow-y-auto py-3 px-2 space-y-0.5">
          {(workspace === 'hr' ? HR_NAV_GROUPS : NAV_GROUPS).map((section, sectionIndex) => {
            const expanded = isGroupExpanded(section);
            const groupActive = section.collapsible && isGroupActive(section);
            const groupPanelId = section.group ? `nav-group-${section.group.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : undefined;
            return (
              <div key={section.group || `ungrouped-${sectionIndex}`}>
                {section.group && (
                  section.collapsible ? (
                    <button type="button" onClick={() => toggleGroup(section)}
                      aria-expanded={expanded} aria-controls={groupPanelId}
                      className={
                        'w-full flex items-center justify-between px-3 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wide ' +
                        (groupActive ? 'text-[color:var(--sidebar-active-text)]' : 'text-[color:var(--sidebar-text-muted)]')
                      }>
                      <span>{lang === 'ar' ? section.groupAr : section.group}</span>
                      <span aria-hidden="true" className={'transition-transform ' + (expanded ? 'rotate-90' : '')}>›</span>
                    </button>
                  ) : (
                    <div className="px-3 pt-3 pb-1 text-[10px] font-semibold uppercase tracking-wide text-[color:var(--sidebar-text-muted)]">
                      {lang === 'ar' ? section.groupAr : section.group}
                    </div>
                  )
                )}
                {expanded && (
                  <div id={groupPanelId}>
                    {section.items.filter(item => !item.adminOnly || user?.role === 'admin').map(item => {
                      /* HR links nest (/hr, /hr/employees, /hr/employees/inactive): only the longest matching one is active. */
                      const isActive = workspace === 'hr'
                        ? item.href === HR_NAV_GROUPS.flatMap(g => g.items).map(i => i.href)
                          .filter(h => pathname === h || pathname.startsWith(h + '/')).sort((a, b) => b.length - a.length)[0]
                        : active === item.href || currentPath.startsWith(item.href);
                      return (
                        <a key={item.href} href={item.href}
                          className={
                            'flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-medium transition-all ' +
                            (isActive
                              ? 'nav-active bg-[color:var(--sidebar-active-bg)] text-[color:var(--sidebar-active-text)]'
                              : 'text-[color:var(--sidebar-text)] hover:bg-[color:var(--sidebar-hover-bg)] hover:text-[color:var(--sidebar-active-text)]')
                          }>
                          <GlassIcon name={item.icon} size={21} bare />
                          <span>{lang === 'ar' ? item.labelAr : item.label}</span>
                        </a>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
        {/* User */}
        {user && (
          <div className="px-4 py-3 border-t border-[color:var(--sidebar-border)] shrink-0">
            <div className="text-xs font-medium text-[color:var(--sidebar-text)] truncate">{user.email}</div>
            <div className="text-[10px] text-[color:var(--sidebar-text-muted)] capitalize">{user.role}</div>
          </div>
        )}
      </aside>

      {/* Mobile overlay */}
      {sidebarOpen && <div className="fixed inset-0 z-30 bg-black/50 backdrop-blur-sm lg:hidden" onClick={() => setSidebarOpen(false)} />}

      {/* Main */}
      <div className="flex-1 flex flex-col min-w-0">
        {/* Topbar */}
        <header className="af-topbar print:hidden min-h-16 shrink-0 flex flex-wrap items-center gap-x-3 gap-y-2 py-2 lg:h-16 lg:py-0 lg:flex-nowrap px-4 border-b border-[color:var(--sidebar-border)] bg-[color:var(--sidebar-bg)]">
          <button className="lg:hidden glass-ctrl gbtn--icon" onClick={() => setSidebarOpen(o => !o)} aria-label={lang === 'ar' ? 'القائمة' : 'Menu'} aria-expanded={sidebarOpen}>☰</button>
          {/* Workspace switch: Accounting or Human Resources (shown when the user may view an HR page, or is on one). */}
          {(hrHref || workspace === 'hr') && (
            <nav aria-label={lang === 'ar' ? 'مساحة العمل' : 'Workspace'} className="gtabs">
              <a href="/dashboard" className={'gtab' + (workspace === 'accounting' ? ' active' : '')} aria-current={workspace === 'accounting' ? 'page' : undefined}>
                {lang === 'ar' ? 'المحاسبة' : 'Accounting'}
              </a>
              <a href={hrHref || '/hr'} className={'gtab' + (workspace === 'hr' ? ' active' : '')} aria-current={workspace === 'hr' ? 'page' : undefined}>
                {lang === 'ar' ? 'الموارد البشرية' : 'Human Resources'}
              </a>
            </nav>
          )}
          <div className="flex-1" />
          {/* On phones the switcher gets its own full-width row and scrolls sideways instead of stacking. */}
          <div className="order-last w-full min-w-0 overflow-x-auto lg:order-none lg:w-auto [&>div]:flex-nowrap">
            <AppSwitcherButtons user={user} />
          </div>
          <button type="button" onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')} className="glass-ctrl" title="Toggle language">
            <span className="ctrl-label">{lang === 'ar' ? 'EN' : 'ع'}</span>
          </button>
          <button type="button" onClick={toggleTheme} className="glass-ctrl" title="Toggle theme" aria-pressed={dark}>
            <GlassIcon name={dark ? 'sun' : 'moon'} size={16} className="ctrl-icon" />
          </button>
          <button type="button" onClick={logout} className="glass-ctrl" title="Logout">
            <GlassIcon name="logout" size={16} className="ctrl-icon" />
            <span className="ctrl-label">{lang === 'ar' ? 'تسجيل الخروج' : 'Logout'}</span>
          </button>
        </header>
        <EnvironmentBanner />
        {/* Page content */}
        <main className="flex-1 overflow-auto p-4 md:p-6">
          {children}
        </main>
      </div>
      <GlassToastHost />
    </div>
  );
}
