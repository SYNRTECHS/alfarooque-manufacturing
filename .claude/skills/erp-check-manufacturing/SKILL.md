---
name: erp-check-manufacturing
description: Use for SYNRTECHS/alfarooque-manufacturing path selection, linked account verification, SmartLife preservation and independent cutover. Comprehensive Alfarooque Manufacturing ERP health, integration, security, financial integrity, end-to-end QA, bug remediation and performance optimization across all applications, shared services, databases and SmartLife integrations. Use for ERP checks, audits, testing, troubleshooting, optimization and release readiness.
allowed-tools: Bash Read Grep Glob Edit Write
---

# Alfarooque ERP — Unified Health, Integration & Performance Engineering

## Target selection before any edit

This is the Manufacturing monorepo. The owner supplied this map on 10 December 2026. Confirm current paths from the active checkout. GitHub access and production versions were unverified when this map was prepared. A repository diagram is a navigation aid. It cannot establish which commit is live.

- Canonical repository [SYNRTECHS/alfarooque-manufacturing](https://github.com/SYNRTECHS/alfarooque-manufacturing). Reference branch `main`. Keep the current authorized working branch.
- Former location https://github.com/ahmedalfarooque/alfarooque-manufacturing is historical only. Never use it as a fallback destination. The transfer changed GitHub ownership only.
- Every mapped deployment uses the same existing [Supabase project yvzczhyluzkuhsnfckob](https://supabase.com/dashboard/project/yvzczhyluzkuhsnfckob). Treat it as live. Verify actual connection identity separately for every affected runtime, worker and migration runner. A preview or localhost can still point to live data.
- Preserve Vercel scope `ahmed-1673s-projects`, current Supabase ownership, Resend, SMTP, sender identities, domains, credentials, webhooks, storage and all other linked services. Never migrate, relink, rotate or create replacements because GitHub moved. A missing permission is a blocker for that operation.

| Component | Source path from repository root | Existing Vercel project |
|---|---|---|
| Main Website | [.](https://github.com/SYNRTECHS/alfarooque-manufacturing) | [alfarooque-manufacturing](https://vercel.com/ahmed-1673s-projects/alfarooque-manufacturing) |
| Accounting | [apps/accounting](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/accounting) | [af-accounting](https://vercel.com/ahmed-1673s-projects/af-accounting) |
| CRM | [apps/crm](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/crm) | [af-crm](https://vercel.com/ahmed-1673s-projects/af-crm) |
| Cars Tracking | [apps/cars](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/cars) | [af-cars-tracking](https://vercel.com/ahmed-1673s-projects/af-cars-tracking) |
| Inventory | [apps/inventory](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/inventory) | [af-inventory](https://vercel.com/ahmed-1673s-projects/af-inventory) |
| Project Management | [apps/projects](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/projects) | [af-project-management](https://vercel.com/ahmed-1673s-projects/af-project-management) |
| Quotation / QuotePro | [apps/quotation](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/quotation) | [af-quotation](https://vercel.com/ahmed-1673s-projects/af-quotation) |
| Shared Code | [apps/shared](https://github.com/SYNRTECHS/alfarooque-manufacturing/tree/main/apps/shared) | Inspect consumers. No separate target supplied. |

Business Card remains in QA scope. Locate its route, assets, imports and hosting owner before editing. No separate directory or deployment was supplied. Never substitute Shared Code for Business Card or create a missing app based on this inventory.

### Resolve the checkout and preserve unpublished work

1. Identify the host and current user. HP home profile is `C:\Users\Arshad IAAE`. STS_RIG office profile is `C:\Users\Alpha`. Check the active workspace first. If needed, look under the historical path below and the current user's `OneDrive\Desktop\My Projects\alfarooque-manufacturing live`. Never select a clone by folder name, timestamp or PC profile alone. Exclude general.alfarooque.com.
2. Run these read-only checks inside the candidate. Inspect fetch and push URLs privately, stripping credentials before any output. Normalize SSH/HTTPS and optional .git suffix. Require exact github.com host, owner and repository. If the old remote persists, establish transferred identity through authenticated repository metadata and commit history before local edits. Block remote writes until the correct destination is confirmed. Never silently change remotes.

```sh
git rev-parse --show-toplevel
git worktree list --porcelain
git status --short --branch --untracked-files=normal
git rev-parse HEAD
git remote
git diff --name-status
git diff --cached --name-status
git ls-files -- apps
```

3. Compare working files, index, local HEAD, current organization branch and each affected live deployment separately. Use a read-only remote SHA lookup on the verified origin. If origin/main matches that SHA, use `git rev-list --left-right --count HEAD...origin/main` and inspect both sides. Label stale or inaccessible refs unknown. Never pull, reset, clean, stash, switch branches or overwrite newer local files to match the diagram. If multiple plausible clones remain, pause only ambiguous edits.
4. Read relevant AGENTS.md, CLAUDE.md, manifests, workspace configuration and route registration. Resolve physical paths including junctions and symlinks within the selected worktree. Check exact case, tracked files and new untracked source. Trace the actual UI action through its request, handler, service, database object and response. Record the verified path and evidence for any moved component. Never patch a generated bundle, duplicate checkout or the first route.js search result.
5. For deployment work compare the linked projectId and orgId, dashboard project, source repository, root directory, build settings, production branch, domain, active deployment and source SHA. Source folders above need not equal Vercel build roots. Check parent and app-local .vercel/project.json if present. A Cars fix targets af-cars-tracking, never af-cars. A Projects fix targets af-project-management. An Accounting change with the root website linked must stop before deployment. Never auto-link to resolve a mismatch.
6. Identify all consumers of shared code, schema and root routing changes. Test compatibility with older deployments and verify shared files enter each build. Check Git-triggered deployments before pushing. Review final scoped diffs against the initial state. Never stage unrelated changes or use blanket staging. Require explicit authorization for commits, pushes, deployments, live writes, migrations and account changes. Continue safe local work when only deployment verification is unavailable.

### Trace connections from the supplied diagram

Search by basename within the owning area and follow imports. These names are clues, not verified absolute paths.

| Starting point | Trace and verify |
|---|---|
| Public site | Static pages and main.js → root server.js development dispatch → products.js product/quote API and _email.js mail helper. Check production rewrites separately from local proxies. |
| Staff access | Follow each of the six app route.js entry points through authentication and authorization. Trace appAccess.js → permissionRegistry.js where used. Test allowed and denied access directly at the API. |
| CRM SmartERP sync | Distinguish its sync route.js from ordinary CRM routes. Trace financialRecords.js for record upserts and journalEntries.js for balances and journals. Identify actual tables and uniqueness constraints. |
| Accounting and Inventory | Look for shared integrationPlatform.js calls, resource reads, import jobs and native report queries. Trace the external SmartERP API boundary. Keep external reads separate from local writes. |
| Projects, CRM and fleet | Confirm actual Supabase reads, writes, grants and OTP paths per route. Shared storage alone does not prove a business workflow. Verify row policies, tenant filters and server-side permissions. |
| Vehicle reminders | Trace alertEngine.js → fleetExpiry.js, alert persistence, scheduler, digest deduplication and mail transport. Confirm which flows use SMTP or Resend. Test with intercepted delivery and no real recipients. |

## SmartLife preservation and independent cutover

While source access remains time-limited, prioritize preservation over cosmetic work. Verify the actual deadline and current migration state on each run. Do not assume a proposed December date is still valid. If access has ended, protect the last verified snapshot and quantify gaps. Never restart retired jobs automatically.

1. Inventory authorized companies, branches, warehouses, years and periods. Check source APIs, historical exports, snapshots and vendor backup availability. Keep SmartLife read-only throughout migration. Flag inaccessible datasets immediately for authorized vendor export. An API snapshot alone cannot prove database completeness.
2. Preserve versioned raw responses, attachments, invoice PDFs, identifiers and audit history before transformation. Cover customers, suppliers, products, units, prices, stock movements and valuation, accounts, periods, openings, journals, receipts, payments, invoices, notes, returns, banks, assets, depreciation, VAT, cost centers, budgets and statements. Store unmapped records securely with provenance. Encrypt, restrict access and retain checksums, schema versions and manifests outside Git.
3. Verify a persistent server-side job independent of logins, browser tabs and developer machines. Retain useful login-triggered refresh with a shared lock. Prefer supported change feeds or safe polling every 1–5 minutes if permitted. Measure real lag. Use stable pagination, overlapping windows, source IDs scoped by entity and company, version-aware idempotency and periodic full comparisons. Capture corrections, reversals and exposed deletions. Never infer deletion from partial results.
4. Retry temporary failures with bounded backoff and rate-limit handling. On 401/403 verify authorized credentials and scope without bypass. Persist failed batches and resume safely. Advance each checkpoint only after complete durable processing. Track last full and incremental success, source watermark, lag, failed rows, stale jobs, storage health and alerts. A partial run stays partial.
5. Reconcile distinct IDs and control totals by dataset, company, branch, warehouse and period. Separate imported, archive-only, duplicate, missing and failed records. Compare trial balance, GL, AR/AP, cash, bank, sales, purchases, VAT, stock and statements. Avoid double counting both openings and historical postings. Test encrypted backup restoration in isolation including attachments and relationships. Use three copies across two storage locations with one isolated copy where authorized.
6. Require approved cutover time, timezone, period ownership, numbering, rollback and verified balances. Protect native transactions from late source updates. Quarantine conflicts for review. Continue incremental preservation until termination and attempt a final reconciliation. Record the last verified watermark and possible loss interval if interrupted.
7. In isolation deny SmartLife network access and simulate expiry, timeouts, 401/403/429/5xx. Test login, all apps, posting, stock, historical reports, VAT, PDF and exports from native data without external waits. Verify Financial Position, Income, Cash Flow, Daily Move, Receipts and Cash Receipts independently. Never replace missing data with zeros. Only retire connectors with approval and retain archives.
8. Report backup, restore, reconciliation, independence and release readiness separately. Block cutover on material unknowns, unexplained differences or failed recovery. Instructions alone do not activate backup jobs.

**Verified state, 2026-12-14** (details: `docs/accounting-cutover-readiness.md`, section 10). SmartLife holds payments and vouchers from 2025-01-01 only (2023 and 2024 are empty). Both years were read in full: their counts and amount totals equal SmartLife's, and they are preserved and imported (2,923 payments, 4,225 vouchers). Payments and vouchers come from the Claude Desktop scheduled task `smartlife-payments-preservation` (08:00 and 20:00 Saudi time, until SmartLife refuses access). It runs `Documents/AlFarooque-SmartLife-Archive/tools/preserve.js`, which reads oversized results from tool-result files. It refuses incomplete, mixed-state or duplicate pages, keeps revisions, finishes unfinished imports and allows one run at a time. Open item for the accountant: payments 3798 and 3705 were re-entered in SmartLife as 3845 and 3840, so both versions are stored. Payments 3731 and 3741 lost their invoice allocation when their vouchers were re-keyed. Never delete them; mark them only after the accountant decides. Attachments: all 1,768 archived files match their SHA-256 values. A top-up on 2026-12-14 (batch 92, 183 documents) found no new file, and the archive and its mirror hold the same 13 zips. Later top-ups run `tools/harvest-topup.js` in the owner's signed-in SmartLife browser tab (next batch 93), then `tools/verify-batches.py`. The one-time task `smartlife-final-preservation` (2026-12-18 18:00 Saudi time) is the only final task; never create a second one. `tools/status.js` reads the latest cloud sync run and the stored counts (read-only). A scheduled run that shows "needs input" is waiting for the owner's tool approval in its own session; only the owner can approve it. Historical ZATCA artifacts (readiness section 12): a historical invoice keeps the fiscal identity SmartLife gave it. Never rebuild its QR from figures, never re-sign it, never queue or submit it to ZATCA, and never mark it cleared or reported from anything but SmartLife's own status. The originals (358 signed XML files, 543 printed QR codes) are archived under `zatca-artifacts/` with checksums and belong in `acc_source_zatca_artifacts` (migration v24); the invoice QR endpoint serves the stored original byte for byte, and a ZATCA-issued document with no original on file gets no QR. Deploy code that reads that table only after v24 is applied and the artifacts are imported. Customer-facing documents carry no SmartLife or migration labels; provenance stays in the data and on internal screens. Staff guide: `docs/Alfarooque_Accounting_Software_Introduction_User_Guide.pdf` (source HTML beside it); update it when a module status changes. Open findings from the 2026-12-14 live check are listed in readiness section 11 (products sync module fails on SmartLife's side; native journal entry not open; the VAT report loads in about 8 seconds and was fixed to show Loading, commit 334069a, deployed).

**Browser capture rule (added 2026-12-17 after an incident).** While capturing SmartLife HR, a salary-archive screen's own background script saved its table display settings once (`/ajax/smart_tables`). To keep SmartLife strictly read-only:
- Never let a SmartLife page run its scripts during a capture. Read pages with plain `fetch` GET requests from a neutral tab, or render them in sandboxed frames without scripts.
- Before reading any page, override `fetch`, `XMLHttpRequest`, `navigator.sendBeacon` and form submission in the tab, so that every non-GET request and every path with save, update, store, delete, sync, post or settings is refused and logged.
- Report any request that slipped through as a SmartLife write, even when it is harmless.

**HR state, 2026-12-17.** SmartLife HR (smart-hr.top, a separate system opened from SmartERP's HR link) is captured into 9 encrypted batches, 12,905 entries, all verified. Production now holds 80 employees, the organisation units and 153 documents. SmartLife HR has no payroll history to migrate. Details, counts and import adjustments: `docs/hr-migration-report.md`. The SmartLife accounting screen structure (182 screens) is in `replica/screens-structure/`. The SmartLife item catalogue (3,313 products) is imported into `inv_products`, with quantities at 0 until opening stock is decided.

## Autonomous execution and permission management (owner's standing authorization, 2026-12-14)

The owner has authorized the following routine operations for ERP development, troubleshooting, updates, integrations, backup and deployment work in this repository. Do them without asking again:
- Read and search project files. Read authorized SmartLife reports through MCP (every page) and the saved tool-result files of those reads.
- Check record counts and financial totals, and compare historical records.
- Run `Documents/AlFarooque-SmartLife-Archive/tools/preserve.js`, create and verify backups, and import validated SmartLife records incrementally.
- Run tests and production builds, fix software errors, and update project files, documentation and skills.
- Commit and push to the existing repository and its default branch. Deploy verified changes to the existing Vercel projects.
- Apply previously authorized, non-destructive, additive migrations. Update the existing scheduled task `smartlife-payments-preservation`.

Ask the owner only for:
- destructive production database operations, or deleting original financial records or backups;
- mandatory platform sign-in or OTP, and changes to account ownership or credentials;
- new paid subscriptions or expenses;
- uncertain accounting classifications or financial adjustments;
- final cutover activation, ZATCA production onboarding or live fiscal issuance;
- other genuinely sensitive or irreversible operations.

When one item waits for the owner, finish all independent work first, then ask once. Never write to SmartLife.

Permissions: grant only narrow persistent rules, and keep machine-specific paths in `.claude/settings.local.json`, which Git ignores. Current rules cover `preserve.js` and the read-only SmartLife report tools (`payments_report`, `list_receipts_bonds`, `list_catch_receipts_bonds`, `get_bond`, `get_sale`, `get_purchase`). Prefer stable, trusted scripts over long one-off commands, and group related routine steps. Never disable security protections or hooks, never bypass mandatory approvals and never add broad wildcard rules. The user-level `ask` rule for `git push` is a deliberate guard and stays; one prompt per push is expected.

Efficiency: do not ask whether to continue, do not re-confirm authorized operations, do not present plans instead of acting, and do not repeat passing tests without a relevant change. Give one concise final report: work done, verification evidence, and only the owner actions that are really needed.

## Mission
Verify the entire ERP behaves as one coherent system, with correct authorized data flows, reliable workflows, responsive navigation and measurable performance. Discover, reproduce and resolve defects when authorized; never equate a successful build with a working ERP.

## 1. Execution scope and safety
- Identify the active PC, repository root, remote, branch, worktree, deployment target and database environment. The historical manufacturing repository is `C:\Websites\alfarooque-manufacturing live`; verify rather than assume this path. Do not confuse it with General ERP or unrelated projects.
- Read project instructions, manifests, architecture, routes, migrations, existing tests and current git diff. Preserve user changes and completed functionality.
- Default to audit-only for verification requests. For explicit fix/optimization requests, implement and test local changes autonomously. Continue through independent checks when one is blocked.
- Never push, commit, deploy, change production settings, run destructive migrations or mutate production data without explicit authorization for that action. Use isolated test databases and synthetic fixtures. Verify database identity before writes. Never expose secrets.
- Reuse existing architecture, adapters, UI components and test infrastructure. Avoid broad rewrites, duplicate services and speculative refactoring.

## 2. Complete application and dependency discovery
Inventory every application, route, subroute, feature, role, API, database, background job, integration, export and shared package. At minimum cover:

| Application | Mandatory checks (where implemented) |
|---|---|
| Main Website | Public pages, navigation, ERP entry points, branding, contact forms, public/private boundaries |
| Business Card | Routes, branding, QR destinations, contact links, responsive layout, print/PDF |
| Cars | Vehicle records, status, expenses, assignments, linked records, reports |
| Projects | Projects, tasks, costs, milestones, customer and quotation links, reports |
| QuotePro / Quotation | Customers, products, pricing, discounts, VAT, approvals, revisions, PDF and downstream conversion |
| Inventory | Items, warehouses, movements, reservations, transfers, balances, valuation and linked documents |
| Accounting | Journals, ledgers, sales, purchases, receipts, payments, statements, VAT, reconciliation, exports |
| CRM | Customers, contacts, leads, opportunities, activities, quotation/project relationships |

Discover additional applications and modules automatically. Do not treat the table as exhaustive or assume every listed workflow exists. Record missing expected features separately from intentionally unsupported features.

## 3. Unified ERP connectivity and cross-application workflows
- Build a coverage matrix mapping each app to routes, shared authentication, APIs, databases, canonical entities, dependencies and expected cross-app links.
- Verify single sign-on/session continuity where intended, role consistency, company/branch context, app launcher, navigation, deep links, refresh, browser back/forward, logout and expired sessions.
- Trace actual supported workflows end-to-end: CRM customer → quotation → approved downstream document/project → inventory movement → accounting posting → financial report; test other implemented sales, purchasing, payment and project flows independently.
- Verify identifiers, references, ownership, status transitions, totals and timestamps at every boundary. Create/update/cancel/reverse test records and verify downstream effects according to business rules.
- Verify shared master data, source-of-truth ownership, duplicate prevention, transaction boundaries, retries, idempotency, concurrent updates and cache invalidation. For distributed workflows verify outbox/retry/compensation behavior where applicable.
- Confirm changes become visible in dependent apps within the intended consistency window. Check stale data, lost updates, orphan references, duplicate posting, race conditions and cross-tenant leakage.
- Do not force public or standalone apps to share private data or require login when their intended architecture does not require it. Unified experience does not require merging databases or codebases.

## 4. Environment, build and runtime
- Verify supported runtimes, package manager, lockfiles, environment variable presence (redacted), server startup, database connectivity, migrations, schema compatibility, service health and background jobs.
- Run existing lint, typecheck, syntax checks, unit/integration tests and production builds using repository-defined commands. Test production-like builds, not only dev servers.
- Check server logs, uncaught exceptions, rejected promises, hydration failures, failed requests, missing assets, redirect loops, startup failures and graceful shutdown.
- Investigate dependency vulnerabilities using approved tools; do not blindly upgrade dependencies or run force fixes.

## 5. SmartLife / SmartERP and external integrations
- Preserve read-only SmartERP policy. Never write to SmartLife in this workflow. Inspect actual Postman collection, OpenAPI definitions, existing `apps/shared/integrationPlatform.js` if present, adapters, sync tables and UI mappings. Treat saved responses as schema evidence, not live proof.
- Discover legitimate V1/V3 endpoints semantically, including unexpected names. Verify approved read requests, authentication, company/branch scope, field mappings, pagination, date filters, currency, status, rate limits and error handling. Do not silently downgrade API versions or bypass access restrictions.
- Test configured login-triggered synchronization, incremental/full sync, local-first data access, retries, backoff, timeouts, locks, deduplication, checkpoints, concurrent sessions and recovery after interruptions. Ensure login/navigation are not unnecessarily blocked by synchronization.
- Verify complete dataset counts and reconciliation from source → adapter → local database → API → UI → export. Check historical snapshots, source metadata, freshness indicators and last successful sync. Never invent missing historical data or treat missing data as zero.
- Investigate 401/403/429/5xx responses and partial data. Distinguish authentication failure, unsupported endpoints, provider outages and application defects. Use bounded approved requests; no credential guessing or unapproved live load tests.
- Discover and verify other configured integrations, including WhatsApp where implemented, using sandbox/mocks for side effects and authorized read-only live checks. Do not send real messages during routine tests.

## 6. Accounting and financial integrity
- Verify balanced posted journals using exact decimal/minor-unit arithmetic, valid accounts, posting dates, fiscal periods, opening/closing balances and reversal links.
- Reconcile trial balance, general ledger, AR/AP, cash/bank, inventory valuation, income statement, financial position and cash flow. Validate assets = liabilities + equity and cash flow opening + net movement = closing cash, subject to actual accounting policies.
- Verify invoices, credit notes, receipts, payments, discounts, VAT, rounding, currency, partial settlements, refunds and document numbering. Apply configured Saudi VAT/ZATCA rules where implemented; do not assume all transactions have the same tax rate.
- Test draft/approved/posted/cancelled transitions, period locks, immutable posted records and atomic posting/reversal. Prevent duplicate journals and unauthorized edits.
- Audit every report, including Daily Move, Receipts, Cash Receipts, Cash Flow, Income Statement, Financial Position, Trial Balance, Cost Center Details, Budgets, Product Balances, Inventory Report, VAT, Purchases, Sales Invoices, Gross Profit, Account Balances, Chart of Accounts, Receivables and Payables.
- For SmartLife-linked reports, compare real reference headings, row definitions, columns, filters, periods, branch/warehouse selection, totals, negative formatting and export behavior. Preserve canonical report definitions and dense accounting tables where intended.
- Never substitute invoice totals for receipt transactions or fabricate missing journals, balances, historical values or classifications. Mark unsupported/unavailable data honestly and identify the missing source.

## 7. Inventory and operational integrity
- Reconcile opening stock + inbound - outbound ± adjustments = closing stock per item/warehouse/unit. Validate reservations, available stock, transfers, returns, conversions, costing and valuation according to implemented rules.
- Test concurrent sales, insufficient stock, duplicate submissions, rollback, cancellation, transfer completion and linked accounting entries. Prevent negative stock unless explicitly allowed.
- Validate CRM/customer/supplier master records, quotation calculations, project costs and vehicle expenses against their linked documents and source data.

## 8. Security and permissions
- Test every actual role and relevant permission using positive and negative cases, including direct API requests and guessed record IDs. Enforce server-side authorization, tenant/company/branch isolation and field-level restrictions.
- Check session cookies, expiry, logout, token refresh, CSRF, XSS, SQL injection, input validation, file uploads, CORS, rate limits, security headers and sensitive logs.
- Verify cache keys include required tenant/user/permission context; ensure shared caches cannot expose private financial data. Verify exports and downloads enforce the same access rules as UI/API.
- Use safe non-destructive security tests in authorized environments only. Never print credentials, tokens, secrets or private records in reports.

## 9. Full browser and workflow QA
- Use existing Playwright/headless browser infrastructure if available. Discover actual test roles and fixtures. Do not install tools globally or alter unrelated repositories. If browser tooling or credentials are unavailable, mark affected checks blocked.
- Exercise every discovered route and meaningful action, not merely page visits: create/edit/delete where permitted, approve/post/reverse, search, filters, pagination, sorting, pickers, dialogs, forms, validation, uploads, downloads and navigation.
- Test empty/loading/error/offline/retry states, slow network, session expiry, double-click submission, concurrent tabs, large datasets and invalid inputs.
- Check desktop/tablet/mobile layouts, English/Arabic/RTL, keyboard navigation, focus, accessibility, contrast, text overflow and consistent professional light-theme design. Preserve established UI unless fixing a defect.
- Capture unexpected HTTP errors, console errors, screenshots/traces and exact reproduction steps. Expected authorization/validation errors are not defects when handled correctly.
- Verify all supported PDF/Excel/print outputs against the same filters, full dataset and totals as UI; check pagination, repeated headers, Arabic rendering, QR codes, currency precision and clipping.

## 10. Performance engineering and smooth navigation
Measure before changing code. Use a production-like build, representative datasets, documented device/network conditions and repeatable cold/warm runs. Compare before/after p50/p95 latency, request counts, bundle sizes, memory and errors. Separate local measurements from production field data.

Suggested initial targets (not existing SLAs; adjust with evidence and report exceptions):
- Core Web Vitals field targets at p75: LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1. Use lab proxies where field data is unavailable; do not label lab data as field INP.
- Warm common page/app switching: usable content within 500 ms p95 where feasible; cold common pages: usable content within 2.5 s p95 under the agreed test profile.
- Common read APIs: ≤ 500 ms p95; routine writes: ≤ 1 s p95, excluding justified external/complex operations. Measure large reports separately and show progress for long tasks.
- Zero unexpected runtime/console errors, failed critical workflows or correctness regressions in tested scope.

### Frontend optimization
- Profile slow routes, JS execution, rendering, hydration, long tasks, layout shifts and repeated component renders.
- Reduce oversized bundles, unused dependencies, blocking assets, unnecessary fetches and waterfalls. Use existing framework-supported code splitting, lazy loading, route prefetching and parallel requests where appropriate.
- Preserve app shell and session during navigation where architecture supports it. Avoid unnecessary full reloads, repeated login checks, flickering, redundant loading and stale responses.
- Use safe request deduplication, cache invalidation, cancellation, debounced search, server pagination and virtualization for large tables where beneficial. Keep totals based on complete authorized data.
- Test repeated app switching and long sessions for leaked listeners, timers, subscriptions, DOM nodes and memory growth.

### Backend and database optimization
- Profile endpoint latency, N+1 queries, query plans, full scans, expensive joins, repeated counts, overfetching, connection pools, lock contention and transaction duration.
- Use appropriate indexes, bounded queries, batch operations, selective columns, stable pagination and tenant-safe caching. Review index/write costs and migration compatibility. Never run expensive EXPLAIN ANALYZE on unsafe production workloads.
- Move genuinely expensive tasks to existing background processing when appropriate; verify job status, cancellation, retry, failure recovery and deduplication.
- Prevent sync jobs, reports and exports from starving normal navigation or exhausting connections. Run bounded load/concurrency tests only against authorized isolated environments.
- Do not sacrifice accounting accuracy, authorization, durability, freshness or audit trails for speed. Do not hide slow work behind a spinner and call it optimized.

## 11. Autonomous remediation loop
When fixes are authorized:
1. Reproduce each issue and establish expected behavior and baseline.
2. Prioritize security/data loss/financial errors, broken workflows, reliability, then performance and UX.
3. Identify root cause across UI/API/database/integration boundaries.
4. Apply the smallest maintainable fix using existing shared architecture.
5. Add or strengthen regression tests; run targeted checks and verify the original failure is resolved.
6. Measure performance changes under comparable conditions; revert harmful changes without overwriting user work.
7. Continue through remaining issues, then run the full applicable regression suite once after changes stabilize.

Never disable tests, weaken assertions, suppress errors, fake responses, remove features or change business rules merely to obtain a pass. Avoid repetitive audits and excessive reports; reuse evidence until relevant code changes. Stop for genuine authorization, destructive action, missing credentials or business-rule ambiguity; continue unrelated safe work.

## 12. Completion gates and final evidence
Maintain a coverage matrix for every discovered app, route/workflow, integration, role, report and performance target. Status: PASS, FAIL, BLOCKED, NOT TESTED or N/A (with reason). A skipped or mocked check is not live verification.

Before declaring readiness verify:
- All eight known apps and any newly discovered apps have been covered.
- All critical supported cross-app workflows, permissions and financial/inventory reconciliations pass.
- No unresolved critical/high defects, unexpected runtime errors, duplicate records, broken links or failed required tests remain in tested scope.
- Build, lint, typecheck, applicable automated tests and browser regression checks pass; report warnings/skips explicitly.
- Performance targets are met or exceptions quantified and explained; no material regressions.
- No secrets, debug routes, unintended files, test records or stuck jobs remain; clean up only owned test fixtures. Run `git diff --check` and review final diff.
- Production readiness is a recommendation, not authorization to deploy. Never claim zero bugs universally or certify untested production behavior.

## 13. Final report (concise, evidence-based)
- Verdict: READY / BLOCKED / PARTIALLY VERIFIED, with environment and tested revision.
- Application matrix: app, route/workflow coverage, connectivity, data integrity, security, performance and status.
- Cross-app flows and SmartERP integration results, including actual source/endpoint evidence and reconciliation.
- Defects found/fixed and remaining issues: severity (Critical/High/Medium/Low), exact paths/routes, reproduction, root cause and evidence.
- Performance before/after: metric, baseline, result, change, target and test conditions.
- Tests executed: exact commands, pass/fail/skip counts, browser evidence and untested areas.
- Changed files, migrations/config changes, compatibility risks and any decisions requiring user review.
- Git/deployment status and remaining blockers. Do not claim a check passed unless it actually ran.

## Verified operating notes (December 2026)

Learned on this repository; re-check before relying on any figure.

**GitHub and CI.** The repository is owned by the SYNRTECHS organization (private); Actions are enabled for it, so the transfer from `ahmedalfarooque` needed no Actions change. `.github/workflows/main.yml` was an empty file for months and failed every push with "No jobs were run"; it is now the CI workflow: Accounting and `apps/shared` tests plus production builds of Accounting and CRM, and an `npm audit --omit=dev` job per app that fails on critical advisories. It installs like Vercel does (repository root, then the app), uses no secrets, and never deploys. Keep it green; never empty or disable it to silence a failure.

**Deployment.** Vercel has no Git integration for the ERP projects; pushing deploys nothing. Deploy one app by exporting the pushed commit (`git archive HEAD`) to a scratch folder and running `npx vercel deploy --prod --yes` from that folder with `VERCEL_ORG_ID=team_Ep4acOUnnLY7PvfsT46zl0LP` and the project's id: af-accounting `prj_YlpwGAWBEzOhLcHLDZ60JfNCZhbr`, af-crm `prj_6b1goy17RDakIXaBXkVyCmCzg7I0` (Root Directory `apps/<name>` is set on each project). The repository root's `.vercel` link is the marketing site: never deploy with it. Deploying from the working tree would upload other people's unfinished files. A deployment reported "Blocked" with no build log is retried once before investigating.

**Framework versions.** Accounting and CRM run Next.js 15.5.29 with React 19 (the other four apps are still on Next.js 14). Route handlers and pages must `await` / `use()` their `params`; both apps pin `outputFileTracingRoot` to the repository root because they import `../shared`. `apps/shared` must keep working on Next.js 14 and 15.

**Server PDF and Excel packages (Accounting).** puppeteer-core 26 and @sparticuz/chromium 158 are ES modules: load them with `await import()`, keep them (and exceljs) in `serverExternalPackages`, and keep `outputFileTracingIncludes` adding `node_modules/@sparticuz/chromium/bin/**` to `/api/**/pdf`; without it every PDF fails on Vercel only ("input directory .../bin does not exist") while local builds work. On Windows the traced paths in `.nft.json` use backslashes, so search them with `[\\/]`. Prove PDFs on the live domain after any change to these packages, Next.js or `next.config.js`, and roll back first if they fail. After `vercel rollback`, new production deployments are not given the domain until one is promoted with `vercel promote <deployment>`. Security fixes inside a dependency on the same major version go in an npm `overrides` entry (Next.js's PostCSS, exceljs's unzipper and uuid) rather than a framework major upgrade.

**Database migrations (shared Supabase project).** Never retype SQL into a tool. Stage the committed file text in a temporary RLS-protected table through PostgREST, then execute it from there in a DO block that first checks its md5, and compare object hashes (functions, tables, views, constraints, indexes, triggers) with a local rehearsal built from the production structure mirror. On Supabase a new function in `public` is executable by `anon`/`authenticated` by default: re-run `supabase/acc-schema-v20-function-grants.sql` after every migration that adds `acc_`/`erp_` functions. Never re-run an earlier migration on its own: later ones re-create the functions and views it defines.

**SmartLife preservation.** The CRM schedule `smartlife-sync` (every 30 minutes, Bearer `CRON_SECRET`) keeps documents and the ledger copy current and re-reads the whole ledger roughly every two and a half days. SmartLife's journal entry read does not report draft status: drafts are confirmed from SmartLife's journal list and stored as `posting_status = 'unposted'`. Compare a ledger copy with SmartLife's own trial balance per account (opening and movement separately, headings as the sum of their accounts), not by hashes of rounded figures: SmartLife keeps up to 13 decimals and a four-decimal capture is not authoritative.

**SmartLife attachments and payment history.** The read-only MCP returns no attachment files. The authorized route is the owner's signed-in SmartLife browser session (Claude in Chrome): purchases list their files at `/welcome/showFiles/<id>/purchases` and, including purchase-order and receipt-order files of the documentary cycle, `/purchases/purchase_files/<id>`; sales at `/welcome/showFiles/<id>/sales`; each file is served by `/welcome/preview/<stored-name>/<folder>`. Vouchers (bonds) open `/accounting/viewAttachments/bonds/<id>` and journals `/accounting/viewAttachments/dailymove/<id>`; their links point at `/assets/uploads/...` or `/disk/alfarooqe/...`. The journal list (`POST /accounting/dailymove?ajax=1`, `iDisplayStart`/`iDisplayLength`, all years) and the voucher lists (`/accounting/receipts?ajax=1` and `/accounting/catch_receipts?ajax=1`, current year; add `&period=last_year` in the URL for 2025) carry an `<id>_<count>` attachment cell, so neither needs a per-id scan. The server serializes one session's requests (about one per second). Chrome blocks a page from posting to localhost behind its local-network-access prompt (the owner's to answer), and it puts a background tab holding hundreds of MB to sleep, so harvest in batches of about 80 MB, commit progress to `localStorage`, and download each batch from an on-page button clicked through the browser tool. Payments and vouchers are kept by the Settings import (`acc_source_import_batches`, `acc_source_row_revisions` keeps every replaced version): capture the three exports again, preview, then import through `lib/sourcePaymentStore.js` (`preview`, `start`, `step` until `done`, `finish`).

**SmartLife preservation split (2026-12-14).** The Vercel CRM schedule captures documents with their line items (the V3 list read carries `items`; `erp_source_document_details` staying empty is not a gap), master data and the whole ledger, including voucher journal entries, without the laptop. Payment and voucher records exist only through the MCP and attachments only through the owner's browser session, so they run on this PC: the Claude Desktop task `smartlife-payments-preservation` (08:00 and 20:00, whole-year windows, `Documents/AlFarooque-SmartLife-Archive/tools/preserve.js`, which also reads MCP results saved to `tool-results` files) and `tools/harvest-topup.js` followed by `tools/verify-batches.py`. Always read whole years: vouchers are keyed backdated (40 found dated September to November but keyed after 10 December). SmartLife's voucher report can return the query time as `created_at`; the import's row hash leaves it out. Rows SmartLife stops returning are kept and listed, never deleted. Off-database backups: `tools/backup-tables.js`.

**Inventory domain.** The production Inventory URL is `inventory.alfarooque.com` (owner confirmed 2026-12-13; bound in Vercel). `store.alfarooque.com` does not resolve. `lib/appLinks.js` (identical in all six apps) derives `inventory.<base domain>`, and no Vercel project sets `NEXT_PUBLIC_INVENTORY_APP_URL`; if one ever does, it must be `https://inventory.alfarooque.com`.

**Production chart of accounts (Accounting).** Imported on 2026-12-13 from SmartLife (837 accounts, 819 parents, 74 headings, codes, names and SmartLife ids unchanged; backup schema `af_backup_20261213`). The 573 types SmartLife states were accepted; the 264 2-series accounts wait for the accountant, because SmartLife files equity, contra-assets (accumulated depreciation, doubtful-debt and slow-moving-stock provisions) and liabilities all under "Liabilities". Settings > Accounting setup > Chart shows a treatment hint per account (`TREATMENTS` in `lib/accountingSetupAdvice.js`) and decides by heading; never accept the 264 in bulk without the accountant. Posting-account recommendations stay blocked (`types_missing`) until those types exist.

**ZATCA.** The official Java SDK (238-R3.4.9) needs Java 11–14; its own `install.bat` writes broken paths when the user folder contains a space, so `apps/accounting/scripts/verify-zatca-sdk.js` writes its own configuration in a temporary folder and is given the SDK and Java locations explicitly. SDK acceptance proves the XML, hash and signature, not FATOORA communication. Production issuance stays off (`production_enabled = false`) until the owner completes onboarding with a real OTP.

**Local verification traps.** Run the Accounting suite with `node --test --test-concurrency=4`: unbounded parallel PGlite instances exhaust memory and fail falsely. A fresh worktree checkout has CRLF line endings in `.sql` files. psql re-encodes Arabic command-line arguments on Windows (compare names by md5 in SQL). `npm audit fix --omit=dev` prunes dev dependencies from the local install: run `npm ci` afterwards. A dev server running in a checkout locks `@next/swc`, so `npm ci` there fails with EPERM until it stops.

**Production verification is read-only.** Sync, reconciliation and backup checks are SELECT queries; none needs a destructive statement. Do not drop, truncate or delete anything in production (including release leftovers such as `public._af_release_staging`, which the owner chose to keep) without the owner's explicit yes for that statement. A manually invoked `smartlife-sync` returns without a run while the last sync is still fresh; to see a run on a new deployment, wait for the next 30-minute slot and read `crm_sync_runs`.

### SmartLife replacement: state and method (2026-12-14)

- **Inventory of SmartLife and build order:** `replica/recon.md`, `replica/features.csv` (one row per SmartLife screen,
  188 screens), `replica/parity.md`. Rebuild the matrix with the script noted in `replica/recon.md` and rescore with
  `parity.py`; update the `clone` column whenever a function ships. Do not restart reconnaissance.
- **Transaction forms are full pages, not popups.** Sales and purchase invoices use `components/DocumentEditor.js`
  (`/sales-invoices/new`, `/purchase-invoices/new`, `?edit=<id>` for a draft). New transaction types follow the same
  pattern: a pure payload helper in `lib/` that the page and the database test both use, the existing database
  function for totals and numbering, an idempotency key per form session.
- **Master data is shared, not duplicated.** Customers and suppliers that people add or correct live in QuotePro's
  tables `qt_customers` and `qt_suppliers` (same database). The stored SmartLife lists (311 customers, 184 suppliers,
  3,311 items) stay as read-only history. Do not add a second customer or supplier table.
- **Why production is drafts-only** (check before promising posting): `acc_settings.native_invoice_issuing_enabled`
  and `native_bill_posting_enabled`, `acc_posting_accounts`, `acc_periods`, `acc_opening_balances`, the account types
  of the 2-series (201 equity, 202 non-current liabilities, 203 current liabilities: 264 accounts, suggestions are in
  Settings > Accounting) and the ZATCA production certificate. Posting is switched on only after the accountant's
  approvals and the onboarding; never to make a screen work.
- **ZATCA onboarding is done in our own page**, Settings > Integrations > ZATCA (device fields, CSR, compliance CSID
  with the one-time password from the Fatoora portal, compliance check, production CSID, renewal). The owner signs in
  to the Fatoora portal personally and generates the one-time password; nobody else types credentials. Needed first:
  the seller national address (street, building number, district, city, postal code) and the CR number in Settings;
  SmartLife holds neither. Onboard and prove the lifecycle on Simulation before Production.
- **Independent review by Codex** (owner's instruction): run it read-only and without its connectors, with the brief on
  standard input (an argument is cut at the first line on Windows):
  `npx --yes @openai/codex exec --ignore-user-config -c approval_policy=never --sandbox read-only -C <repo> -o <report.md> - < brief.md`.
  Tell it not to open `.env*` or `data/`. Claude stays the only writer; check `git status` after each run. Treat its
  findings as claims to verify, not as facts.
- **Testing without the isolated PostgreSQL stack:** database behaviour is tested on PGlite (`lib/nativeDbTestkit.js`).
  Production never receives test transactions: a new page is checked there by opening it and exercising reads only.
- **Vercel project ids:** af-accounting `prj_YlpwGAWBEzOhLcHLDZ60JfNCZhbr`, af-crm `prj_6b1goy17RDakIXaBXkVyCmCzg7I0`,
  af-inventory `prj_I6RiYbnL8zCq8kWuBMlyz2KKRmgh`, af-project-management `prj_pumQ4qKIVcx4IKq7PIzlMyhWCrnw`,
  af-quotation `prj_qAlJ3VUcvU3s25jQNmDxCJklBRD4`, af-cars-tracking `prj_i8wcmzyQS8dbZOZvbjkU5eoq1TNf`. A change in
  `apps/shared` is deployed to every app that imports it.

### Release mechanics and isolated testing (verified 2026-12-15)

- **Applying a migration to production** (no database password on this PC): stage the committed text with `scripts/release/stage-migration.js`, then execute it
  through the Supabase connector after an md5 check. The staging script reads `apps/accounting/.env.local` without
  printing it, takes the file from a commit with `git show`, strips its own `begin;`/`commit;` lines, upserts
  `{name: '<file>@<commit7>', sql}` into `public._af_release_staging` (leave that table in place) and prints name, md5,
  size. Then `apply_migration` with `set local lock_timeout = '5s';` and a `do $release$` block that selects the staged
  text by name, compares `md5()` with the printed value, and `execute`s it. Re-run v20 (function grants) the same way
  in the same call. Verify afterwards with read-only queries: objects exist, RLS on with no policies, no `acc_*`
  function executable by anon or authenticated, posting switches unchanged, row counts unchanged.
- **v25 (vouchers, transfers, manual journals, expenses) is applied in production since 2026-12-15** with
  `native_voucher_posting_enabled = false`. Receipt and payment vouchers and cash/bank accounts are live as pages.
- **Isolated PostgreSQL** (PostgreSQL 17, like production 17.6; read committed): see the project memory for the
  rebuild commands (embedded binaries from npm in the scratchpad, port 5433, `af_accounting_test`). The PGlite test kit
  can be pointed at it by replacing `@electric-sql/pglite` in the require cache with a class that creates a fresh
  database per `new PGlite()`; that is how two-connection races are tested (same voucher posted twice, two vouchers on
  one invoice, two advances on one imported document, post against reverse, remap during post).
- **Codex as reviewer**: its sandbox cannot read the Windows checkout. Give it the change as text on standard input
  (diff plus full new files, and the facts it may rely on), `--ignore-user-config -c approval_policy=never --sandbox
  read-only --skip-git-repo-check`. Its findings are claims: verify each against the code, fix with a test that fails
  first, and record them in `replica/bugs.md`.
- **Date-dependent tests**: never compare a statement to a fixed calendar date when the fixture writes rows dated
  `current_date` (CI runs in UTC; a fixed date breaks the day after the test was written).

### WW-03 seller identity verified 2026-12-20
Accounting settings and native document defaults use شركة اسماعيل الفاروقي للصناعات الخشبية ذات مسؤولية محدودة شركة شخص واحد and the Chamber English name Ismail Al-Farouqi Wooden Industries Company. VAT 312048700900003 and CR 4031098279 match the VAT certificate. Unified national number 7003731168 is distinct. Owner selected 4974 Jeddah 664 (جدة 664), 3rd Industrial City, Jeddah 22766-9527, JNIA4974. Both address proofs match, latest expired 2025-11-08. VAT certificate shows a different address (23838). Confirm portal data before onboarding. Supersedes earlier missing-street notes. No fiscal activation.

2026-12-20 follow-up. Live Accounting English setting now reads Ismail Al Farooque Wooden Industries Company. Match this spelling in templates. Native sales print/PDF and WhatsApp now require an accepted production QR (including accepted with warnings). Use cleared XML for clearance and signed XML for reporting. Notes fetch their own QR. No fallback to Phase 1. The six offline SDK cases passed, standard QR/signature stages omitted by SDK. This does not establish live clearance, reporting, or cutover readiness.

### ZATCA secret storage, 2026-12-20
Accounting Production has a sensitive ZATCA_ENCRYPTION_KEY (32 random bytes encoded as hex). The device table was empty before provisioning. Accounting uses lib/zatcaSecrets.js with AES-256-GCM, a versioned key identifier and environment binding. Never overwrite this key or roll back to the JWT-based reader with enrolled devices. Rotation requires a verified re-encryption procedure. Other integrations retain their own configuration. Offline SDK six-case validation and seven isolated PostgreSQL 17 concurrency tests passed. Fiscal activation remains separate.

### FATOORA Simulation completed 2026-12-20
WW-03 device Alfarooque-ERP-1 (1100) was onboarded through Accounting Settings on deployment dpl_2Fd8u8o6Nki9qfm4Tv8wji3yVpua (9b19342). All six simulation compliance responses were HTTP 200, validation PASS. ICV 1–3 standard and 4–6 simplified cover invoice, credit note and debit note respectively. Stored signatures, QR contents, invoice hashes and links between consecutive documents verified. No invoice or note IDs were attached. Simulation certificate expires 2028-12-20 13:09:36 UTC. Do not regenerate its CSR. Active environment stayed sandbox. This supersedes older statements that no ZATCA calls have been made. Production onboarding and fiscal cutover remain separate.
