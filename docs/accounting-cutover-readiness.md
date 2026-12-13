# Accounting: cutover readiness (2026-12-10)

Scope: `apps/accounting` and its SmartLife dependency in `apps/crm` / `apps/shared`. Sections 1 to 7 describe
what was built and how it was checked on the isolated test stack (PostgreSQL 17 on 127.0.0.1:5433, database
`af_accounting_test`, app on localhost:3150). Section 0 records what was released to production on 2026-12-11;
where a later heading still says "held", section 0 is the current state. SmartLife was only ever read.

## 0. Release record, 2026-12-11

Authorized by the owner on 2026-12-11. Financial cutover and ZATCA production issuance stay off.

**Code.** `main` pushed to `origin` (github.com/SYNRTECHS/alfarooque-manufacturing). Vercel has no Git
integration for these projects, so both apps were deployed from a clean export of the pushed commit:
`af-crm` and `af-accounting`, each aliased to its production domain and built without warnings about
unresolved imports.

**Backup before any change.** Schema `af_backup_20261211` inside the production database (not exposed through
the API) holds copies of the ledger copy, the imported documents, account balances and their history, the
integration status tables and the tax codes; a second copy is on the release PC under
`data/prod-backup-20261211/`, outside Git. Row counts of both equal the live tables at the time. No full
`pg_dump` was possible: the database password is not available on the release PC.

**Migrations.** Production had none of v05 and later. Applied once, in order: v05, v06, v07, v08, v09, v10, v11,
v12, v13, v14, v15, v16, v17, v18, `erp-schema-v02`, then v20. Each file's committed text was staged in the
database, checked by md5 and executed as one statement, so a failure would have left nothing behind. Before
applying, the hashes of every `acc_` and `erp_` table, constraint and index in production equalled those of
the structure mirror used for the rehearsal; after applying, the hashes of all 64 functions, 53 tables, 3 views,
221 constraints, 159 indexes and the trigger equalled the rehearsal's. All Accounting tables were empty
beforehand; imported documents and the ledger copy were not touched by the migrations.

**v20 (found during the release).** On Supabase a new function in `public` is executable by the public API
roles unless revoked. Three helpers (`acc_invoice_doc`, `acc_bill_doc`, `acc_compute_line`) were; no row was
readable through them because every table has row level security without policies. v20 revokes public access
from every `acc_` and `erp_` function and must be re-run after any migration that adds one. Verified: none is
callable by `anon` or `authenticated`, all 64 by the service role, none is SECURITY DEFINER, all views are
`security_invoker`, no Accounting table is without row level security.

**Ledger repair.** One full re-walk of SmartLife's journal with the fixed synchronization, run from the release
PC (ids 1 to 11,900, 35 minutes, read only on SmartLife's side): 11,133 entries written, the 9 entries deleted
in SmartLife removed, nothing skipped. Production now holds 11,133 entries and 31,883 lines, debit equal to
credit at 65,115,813.68, no unbalanced entry, receivables 114,765.95 and payables 50,461.38 on the control
accounts for 2026. Compared line by line with the ledger rebuilt earlier from the capture: identical except for
12 entries that differ only in decimals beyond the fourth place or in the side of a zero-value line. The trial
balance by account is identical for 2024 and 2026 and has no account whose turnover differs for 2025.

**Drafts.** SmartLife's entry read does not say whether an entry is a draft, so the re-walk stores no posting
state. The 12 drafts were read from SmartLife's own journal list on 2026-12-11 (the same 12 as in the capture:
1572, 2125, 2667, 3116, 3150, 3320, 3549, 4520, 4540, 5848, 7275, 9426; 168,298.35 in total) and marked
`unposted` in the copy, which keeps them out of every balance. The synchronization keeps a stored posting
state when a later read reports none. A draft posted or created in SmartLife after 2026-12-11 is not detected
automatically: the list has to be read again before SmartLife access ends.

**The "0.0002" difference is not a source error.** At SmartLife's full precision (the re-walk stores up to 13
decimals; 1,202 lines have more than four) entries 7394, 11334, 11342 and 11349 balance, no entry is out of
balance and the whole ledger's debit minus credit is 0.000007. The earlier figure came from line values
delivered rounded to four decimals. No adjustment entry is needed for it. What remains is a presentation
choice: when 837 balances are rounded to halalas for the opening journal, the residual of that rounding (below
one halala in total at 2026-12-11) needs an account named by the accountant.

**Payment history.** The captured payment history was imported into production with the same import the Data import
screen runs: 2,913 payments and 4,181 vouchers (1,026 receipts, 3,155 payments), none rejected, no journal posted
and no total changed. Reconciliation in production: all 4,181 vouchers have their ledger entry with the same
amount; all 540 sales agree with their history; 2,351 of 2,354 purchases agree and 3 differ (purchases 1286, 1725
and 1603, as on the isolated copy). The capture ends on 2026-12-10; later payments need the re-export in section 8.

**Schedules.** `af-crm`: `smartlife-sync`, every 30 minutes. `af-accounting`: `zatca-queue`, every 30
minutes. Each project has its own random `CRON_SECRET` (sensitive, production only); the routes answer 401
without it. Both schedules were run once on demand in production: the ZATCA queue succeeded in 2 seconds with
nothing to send; the SmartLife run started with trigger `scheduled`.

**Second release, same day.** v19 (settling imported documents), v21 (setup suggestions) and v20 again (grant sweep) were
rehearsed on the reference database in that order and applied the same way; production equals the rehearsal on
all object hashes (78 functions, 54 tables, 4 views, 224 constraints, 161 indexes, 1 trigger), no function is
callable by the public API roles, the register reads 2,894 documents with nothing settled. Accounting was
redeployed from the pushed commit; the settlement and setup routes answer on the live domain (401 without a
session). The first unattended day of the schedule: 23 scheduled synchronizations succeeded between 00:38 and
12:10 UTC, one was cut off mid-run and closed by the next run, no duplicate entry or document, the 12 drafts
still marked, ledger debit equal to credit.

**Third release, same day.** v22 (ZATCA lifecycle) and v23 (read-only reporting functions), each followed by v20,
rehearsed on the reference database and applied the same way; production equals the rehearsal (100 functions,
56 tables, 5 views, 240 constraints, 170 indexes, 6 triggers), nothing callable by the public API roles. Released
with them: the ZATCA status panel, rejection and re-issue, certificate renewal and expiry monitoring (118 of 118
ZATCA tests including 7 with real concurrent PostgreSQL sessions, 90 of 90 app checks, official SDK 238-R3.4.9
passing all six document types); receipt and payment vouchers with the settled-here block (61 of 61 checks); the
Books Reports screen (trial balance, ledger, statements, cash flow on native and combined bases, aging, VAT check,
cost centres, inventory value, with drill-down); Next.js 14.2.35 and jsPDF 4.2.1 / jspdf-autotable 5.0.9 in both
apps (report PDFs compared before and after: no differences in pages, text, positions, fonts, images or shapes).
The remaining Next.js advisories need a move to 15.5.29, done as a separate tested change.

**Ledger reconciliation, final.** Production compared with SmartLife's own trial balances, account by account,
opening and movement separately, posted entries only: 2024 837 of 837, 2025 837 of 837, 2026 837 of 837 (headings
compared as the sum of their accounts). Six rows first looked different only because their values sit exactly on
half a halala; the values are identical to within 0.000000000001. The earlier "2025 hash difference" came from the
four-decimal capture used for the rebuilt reference: account 5010501 is 127,627.084 in SmartLife's trial balance,
127,627.084035 in production and 127,627.0855 in the capture. Production is the faithful copy. The 12 entries that
differed from the reference differ only beyond the fourth decimal or in the side of a zero-value line. The 12 drafts
are a separate matter: SmartLife's entry read does not report draft status; they were confirmed as unposted from
SmartLife's own journal list (ids 1572, 2125, 2667, 3116, 3150, 3320, 3549, 4520, 4540, 5848, 7275, 9426) and are
kept out of every balance.

**Release of 2026-12-13: Next.js 15 and CI.** Accounting and CRM moved from Next.js 14.2.35 to 15.5.29 with React 19.3.1
(official async-request-API codemod, file tracing pinned to the repository root because both apps import
../shared, non-breaking transitive security fixes). Verified before release: 491 Accounting and shared tests with
none failing; production builds of both apps; 28 of 28 HTTP checks on the built servers (sign-in pages, 15
protected routes refuse without a session, retired write routes 410, schedulers refuse missing or wrong
secrets, the middleware-bypass header has no effect); 18 of 18 signed-in checks on the isolated database
(OTP sign-in, registers, books reports and Excel, setup, ZATCA settings, invoice routes with async parameters,
imported-sale settlements, a server-rendered PDF through puppeteer, read-only clerk refused). npm audit after:
no critical advisory in either app and none of Next.js's own; still reported: PostCSS bundled inside Next.js
(build-time, fix only in Next.js 16), and in Accounting the puppeteer-core download/proxy chain (not used: Chromium
is launched from an explicit path) and exceljs/unzipper (not used: workbooks are only written). These need
puppeteer-core 26 with a matching serverless Chromium, a separate change proven on Vercel. The empty
.github/workflows/main.yml that failed every push since July was replaced by real CI (tests, both builds, audit);
run 49085649397 on 7e1a3e7 passed every job.

**Verification after the Next.js 15 release (2026-12-13), all read-only.** Deployed: Accounting
dpl_24NjKCnkkJ9zyfC7FqnoaGPp4oRY, CRM dpl_ERKZYpUWNLgEBMGvtkCWjp8jfbBv; CI run 49085649397 green. ZATCA on the
upgraded code: 118 of 118 tests including the 7 with real concurrent PostgreSQL sessions; official SDK 238-R3.4.9
passes all six document types; production issuance off (sandbox, production_enabled false). SmartLife: two days of
scheduled runs every 30 minutes with no browser (failures recovered on the next run); new source records captured
(ledger 11,182 entries to id 11,726; 2,357 purchases, 541 sales); no duplicate entry or document; ledger debit =
credit; every entry and document in the 2026-12-11 backup is still present except the 9 entries SmartLife deleted;
no native transaction exists yet, so none could be overwritten (native rows are never written by the sync). The
temporary release table public._af_release_staging stays (the owner declined dropping it); it is readable only
with the service role. Not verified: signed-in screens on the live domains, which need the owner to sign in.

**Signed-in production check (2026-12-13, owner signed in, read-only).** Accounting and CRM on Next.js 15 work signed
in: dashboard (receivables net 150,183.25, payables net 235,833.88, equal to the register); sales and purchase registers
(541 / 2,357); combined trial balance (opening and movement balance exactly, closing -0.0001 from SmartLife's decimals);
statements marked incomplete (399 accounts without a type) instead of guessed; aging totals equal to the register; cash
flow states that no cash account is mapped yet; trial-balance Excel; a customer statement (74 lines, closing equal to the
register) and its Excel; an imported sale's PDF rendered on Vercel by Chromium; settlement correctly blocked until a cutover
date exists; setup, decisions, suggestions, payment history and ZATCA settings (sandbox); no horizontal overflow at 375 px.
Two defects found and fixed live: the Books Reports check badges ignored their colour (wrong prop name), and CRM had no
/api/notifications route although its header polls it every 20 seconds (the bell was always empty; it now shows 28 unread).
Deployed: Accounting dpl_ENzWFpGr2AmJia9LCwVrEWWyBRaN, CRM dpl_HBvSSNW4BJ7QQudUkZQoL9nB3xU5; CI run 49096437782 green.

**Dependency security release (2026-12-13).** Accounting: puppeteer-core 23.11.1 to 26.1.0 with @sparticuz/chromium
131.0.1 to 158.0.1 (both ES modules now, loaded with import(); serverless launch with headless 'shell' and Puppeteer's
default arguments); exceljs 4.4.0 (latest) kept, with npm overrides raising its unzipper to 0.12.5 and uuid to 11.1.1;
exceljs, puppeteer-core and @sparticuz/chromium are server external packages. Accounting and CRM: Next.js's bundled
PostCSS raised from 8.4.31 to 8.5.35 through an override (same major version, so no Next.js 16 upgrade was needed).
npm audit --omit=dev after: no high or critical finding in either app; still reported, all moderate or low and not
reachable: Accounting's archiver chain inside exceljs (its fixed release is ES-module only and exceljs requires it; the
app never uses exceljs's streaming writer) and @supabase/auth-js (low, in both apps; Supabase Auth is not used).
Commits d8b1d43, 0b55b22, d5deac5. Tests: 491 Accounting and shared, none failing; both production builds.

The first deployment (dpl_FvLqTPLFLd3TXMXDnm7jc79e8V9L) failed every server PDF on Vercel: the package now loads its
compressed browser from node_modules/@sparticuz/chromium/bin at run time and file tracing did not ship that folder
("The input directory ... /bin does not exist"). Production was rolled back to dpl_ENzWFpGr2AmJia9LCwVrEWWyBRaN within
minutes (Excel and every other page were unaffected). Fix 0b55b22: outputFileTracingIncludes adds the bin folder to
the seven routes under /api/**/pdf, checked in the build output. Live since dpl_BPxWKURY8v2sf4Pb4yEGL3Gi9Ydw
(promoted; after a rollback Vercel stops assigning the domain to new production deployments until one is promoted).
CRM: dpl_FwYCuJyLgG7vyZ3YK36YGfGSYhJm.

Verified signed in on accounting.alfarooque.com after the fix, all rendered by Chromium 158 on Vercel: sale 0517
(English and Arabic), purchase 2323, payment voucher 1996 and receipt voucher 608 (each in English and Arabic,
424-451 KB, 9-17 s for a cold start); trial-balance Excel (English) and statements Excel (Arabic); the Arabic receipt
voucher page reads right to left with Arabic and English labels as before.

**SmartLife export before access ends (2026-12-13, read-only).** The capture of 2026-12-10 was brought up to date
for 2026-12-01 to 2026-12-13 from the same SmartLife reports: payments 2,917 (4 new), payment vouchers 3,159 (4 new),
receipt vouchers 1,026 (receipt voucher 607 was edited in SmartLife on 2026-12-13: its date moved from 24 November to
1 December). Each delta's row count and amount equal SmartLife's own totals for the range (21,460.0101; 65,554.0001;
8,475.00). The earlier files are kept unchanged; the merged files carry the date 20261213 and the exact source pages
are kept beside them. Accounting effects of edits to older records reach production through the 30-minute ledger sync.
Archive: data/smartlife-archive/smartlife-capture-20261213.zip with a SHA-256 manifest of 23 files, and a second copy in
the owner's Documents folder (AlFarooque-SmartLife-Archive); restoring the copy reproduced every file byte for byte.
Neither location is in Git. Attachments: purchase invoices do carry them (purchase 2323 has one; sale 0517 none),
but the read access returns only a count and no file; there is no export path. They must be downloaded from
SmartLife's own screens before 2026-12-19.

**Account classification: 264 and 399 are different measures (2026-12-13).** Production holds no native chart
yet (acc_chart_of_accounts has 0 rows) and no SmartLife chart metadata (0 rows), so every account is untyped.
399 is the number of SmartLife accounts with entries in the 2026 period of the statements (164 with a balance);
the statements list them as untyped because nothing is imported, not because 399 are doubtful. 264 is the result of
the suggestion rules over the whole chart of 837 accounts once the chart and SmartLife's metadata are loaded,
reproduced today on a throwaway copy of the rehearsal database from the captured chart: 573 certain (SmartLife states
the type: 466 Asset, 89 Expense, 18 Revenue) and 264 to review, none without evidence. All 264 are SmartLife's
2-series, which SmartLife files under one section, "Liabilities", covering liabilities and owners' equity alike: 246
posting accounts and 18 headings under three tops, 201 Owner's Equity (22 accounts), 202 Non-Current Liabilities (10)
and 203 Current Liabilities (214). Of the 399 active accounts, 160 are among the 264 and 239 among the 573. Points the
accountant must decide rather than accept: 20201 Accumulated Depreciation (5 accounts) sits under liabilities in
SmartLife although it is normally a deduction from assets; 20102005 related parties (4) sits under equity. Worklist
of all 837 accounts with suggestion, section and SmartLife balance: data/smartlife-archive/account-type-worklist-20261213.csv
(outside Git). Nothing was imported or typed in production.

**Still off in production.** `native_invoice_issuing_enabled` and `native_bill_posting_enabled` are false,
no cutover date is set, the chart is not imported, no posting account is mapped; ZATCA is in `sandbox` with
`production_enabled` false and no certificate.

**Not verified.** Signed-in screens on the live site: the release had no session and does not sign in with the
owner's password or one-time code.

SmartLife's subscription ends on **2026-12-19** (its Subscription Details screen, captured 2026-12-09). The
read-only connector does not expose licence data, so that screen is the only evidence of the date.

## 1. What SmartLife data is now held outside SmartLife

Captured on 2026-12-10 through the authorised read-only connector into `data/smartlife-capture/` on this PC.
The folder holds real business data. It is excluded from Git through the local `.git/info/exclude` only, so it is
not protected on another machine or a fresh clone; keep a private backup of it.

| Data | Rows | Check against SmartLife's own totals |
|---|---:|---|
| Payments report (one row per invoice allocation), 2025-01-01 to 2026-12-10 | 2,913 | 5,448,719.05 = 2,012,867.28 + 3,435,851.77, equal |
| Receipt vouchers (money in) | 1,026 | 5,859,526.25, equal |
| Payment vouchers (money out) | 3,155 | 4,965,108.57, equal |
| Payment methods with their cash and bank accounts | 9 | listed |
| Journal entries with lines, 2024 to 2026-12-10 | 11,133 entries, 31,883 lines | per year: 174 / 6,130 / 4,829 entries, debit totals equal (2025 differs by 0.0002 in SmartLife's own total) |
| Trial balances 2024, 2025, 2026 (every account, each customer and supplier) | 837 each | balanced |
| Chart of accounts, cost centres | 837, 217 | complete |
| Customer and supplier closing balances | 311, 200 | 114,765.95 and 50,461.38 |

Not found in SmartLife (queried, zero rows): customer deposits (advances), transfer vouchers, expense vouchers.

**Attachments.** The read access exposes only a count of attachments per document and no file. Original files
cannot be exported through it. Accounting now stores attachments of its own (see section 6); historical files
have to be added by hand, or requested from the SmartLife vendor as an archive before the subscription ends.

## 2. Payment history import (commit cb8639f, migration v13, held)

Settings -> Data import accepts the payments report and the two voucher lists as JSON or CSV (up to 4 MB a
file). Preview shows valid, rejected (with the reason), new, changed and unchanged rows and whether the row
count and total match the export; nothing is stored until Import. The import runs in server-side steps, resumes
after an interruption from the same file, changes nothing when repeated, and keeps the previous source values of
a row that changed. The Payments page lists payment rows and vouchers.

The imported rows are history only. They create no journal entry and change no document total, so a payment is
never counted through both a ledger entry and a payment row: the ledger effect is the SmartLife entry the
voucher names, and the paid amount is the document's own.

Reconciliation on the isolated database (full capture against the 2,883 imported documents):

| | Documents | Paid amount equals payment history | Differ |
|---|---:|---:|---:|
| Sales invoices | 540 | 540 | 0 |
| Purchase invoices | 2,343 | 2,340 | 3 |

Exceptions kept for review (SmartLife's own header shows nothing paid although a voucher exists):
purchase 1286 (ref 1229, 2026-01-20, voucher −400.00), purchase 1725 (ref 1664, 2026-05-10, voucher 104.65),
purchase 1603 (ref 1551, 2026-02-22, voucher 80.50).

Other facts the reconciliation reports as they are:
- 10 payment rows name purchases 2311 onwards (7 to 10 December) that the last synchronization had not yet
  imported; they link on the next link refresh.
- SmartLife's payments report omits 121 purchases of March and April 2025 (56,918.86) that its voucher list
  has. For those the voucher is the payment record.
- 6 payment rows have no voucher that fits.
- 4,170 of 4,181 vouchers name a ledger entry that exists in the stored ledger; 4,125 move the same amount
  there and 45 do not (see section 3).

Verification: 32/32 end-to-end checks, 17 unit tests, 4 database tests.

## 3. The stored ledger does not match SmartLife today

Comparing the ledger copy in the shared database with the journal captured on 2026-12-10:

- 9 entries exist only in the copy (deleted in SmartLife since), one of them a duplicated year-opening entry
  of about 6.02 million; 22 exist only in SmartLife (keyed since the last synchronization);
- 358 of the 11,111 entries present in both have different lines or amounts, and 87 a different date;
- 12 unposted drafts are stored as if posted; one stored entry does not balance (2,033.00);
- yearly debit totals: 2024 equal; 2025 copy 32,333,257.62 against SmartLife 25,740,414.01; 2026 copy
  30,902,541.14 against 30,607,036.53;
- SmartLife's 2026 trial balance disagrees with the copy on 119 of the first 200 account rows.

Until the copy is rebuilt, every ledger-based screen (Daily Move, receipts, trial balance, income statement,
financial position, the dashboard's profit block) can differ from SmartLife. Document registers, VAT by
documents and the payment history above do not depend on it.

SmartLife opens each fiscal year with an entry that restates the balances brought forward. A balance read from
the journal is that year's opening entry plus that year's movements; adding earlier years counts them twice.

### Cause and fix (commit 3193fbb, migration erp-v02, held)

The journal synchronization re-read only the newest 40 entries, never removed an entry deleted in SmartLife,
wrote headers and lines separately (an entry that lost a line kept the old one: that is the 2,033.00 imbalance)
and stored no posting state. It also kept the account number a line had when first read: 5,991 lines carry an
account number SmartLife has since changed, the main reason the copy disagreed with SmartLife's trial balance.

The fixed synchronization replaces an entry and its lines together, reconciles every fully read range, re-reads
the 100 entries that have waited longest on each run, and removes an entry only after reading it as missing
twice while SmartLife demonstrably answers (at most 25 a run; a failed run removes nothing).

Rebuilt on the isolated database by running the fixed synchronization against a stub that serves the capture:
11,133 entries and 31,883 lines equal to the capture on every field, no unbalanced entry, and SmartLife's own
trial balances for 2024, 2025 and 2026 reproduced on all 837 rows. The rule that reproduces them: posted
entries only; the opening of a year is that year's opening entries; movement is every other entry of the year;
nothing from earlier years is added. With the rebuilt copy all 4,181 imported vouchers match their ledger entry
and the customer and supplier control totals equal SmartLife's (114,765.95 and 50,461.38).

Production repair as planned on 2026-12-10 (carried out on 2026-12-11, see section 0): back up the two ledger tables; apply `erp-schema-v02`; deploy
`apps/crm` and `apps/accounting`; run one full re-walk from a machine with the CRM production environment
(about 11,700 read-only requests; not inside a Vercel function); flag the 12 drafts; verify the trial balance;
repeat the walk as late as possible before 2026-12-19. After that date nothing can be re-read.

### Open documents against the ledger

Open balances by documents are larger than the party accounts in the ledger: receivables 142,692.76 by
documents against 114,765.95 in the ledger; payables 233,873.38 against 50,461.38. SmartLife users settled
part of what they owed or were owed with hand-keyed vouchers that are not allocated to an invoice, so the
invoice stays open while the party's account is settled. Opening balances at cutover therefore have to come from
the ledger accounts, and the open documents need review, not the other way round.

## 4. Returns on paid documents, credits and refunds (commit ae5db7a, migration v14, held)

Cause of the reported inconsistency: a credit note was refused when it exceeded the unpaid balance, so a fully
paid invoice could not be returned although the screen offered it.

Now: a credit note may exceed the unpaid balance. What was paid beyond the amount owed is the document's credit.
A refund pays it out (invoice) or receives it back (bill) with a journal entry. Applying a credit moves it to
another posted document of the same party with no cash and no journal entry. Reversal undoes a receipt, payment,
refund or application; a receipt cannot be reversed while its credit has been refunded or applied. A retried
request returns the first result; two refunds racing for one credit pay once. Stock moves once per returned unit
and VAT moves with the credit note only.

Verification: 6 database tests, 24/24 end-to-end checks on the isolated Postgres, 145 Accounting tests.
Three expectations of the earlier notes check assumed the removed limit and no longer apply.

## 5. Dashboard (commit 1f116ae)

"Gross profit" was sales documents minus purchase documents, both including VAT. It is now named for what it
is, and a separate block shows revenue, cost of sales, gross profit, operating expenses, other income and net
profit from the ledger accounts, linking to the Income Statement. Those figures inherit the ledger problem in
section 3 until the copy is rebuilt.

## 5a. ZATCA Phase 2 (commits 55d2044 and 753888f, migration v15, held)

| Milestone | State |
|---|---|
| XML generation: invoice, credit note (381), debit note (383), standard and simplified | Done |
| Signing, invoice hash, Phase 2 QR, CSR | Done in the app. The official SDK 238-R3.4.9 validates every signed document as PASSED with no errors or warnings (simplified: all stages including QR and signature; standard: the SDK itself runs no QR or signature stage) |
| Key management | Keys are generated in the app and stored encrypted; the private key never leaves the server |
| Counters and previous-invoice hash | One chain per environment under a database lock; proven unique and unbroken under concurrent requests |
| Onboarding flow, reporting and clearance, retries, rejection handling, submission history, deadline tracking | Built and exercised against a local stand-in for the gateway only |
| Simulation with ZATCA | **Not done.** Needs the taxpayer's one-time password from the Fatoora simulation portal |
| Production onboarding and issuing | **Off.** Needs a production one-time password and a database switch that has no screen; SmartLife reports Alfarooque's invoices today, so switching on before cutover would report twice |

Not verifiable offline (taken from ZATCA's published documentation, to be confirmed by the first simulation
run): gateway URLs and paths, header names, response field names, the behaviour on a duplicate submission.

Still missing: a scheduler to process the queue (today it runs from the screen), a Prepare button on the invoice
screen (the API exists), re-issue after a rejection, and certificate renewal.

Owner steps for simulation: store company name, VAT number, CR number and the national address in Settings;
Settings -> Integrations -> ZATCA: choose Simulation, fill the device fields, Generate CSR; in the Fatoora
simulation portal log in as the taxpayer, onboard a new solution unit and request one one-time password (valid
about an hour); enter it on the ZATCA page, Request compliance CSID, Run compliance check, Request production
CSID. The one-time password is sent to ZATCA once and is not stored.

## 5b. Accounting setup and opening balances (commits 2ef72e6 and c4790b4, migration v18, held)

Settings -> Accounting setup: import SmartLife's chart into the native chart (837 accounts, by account number,
without guessing a type), map the nine posting accounts, tax codes, fiscal periods that lock (no native posting
can land in a closed period), the cutover date, the opening-balance journal, a native trial balance, and an
income statement and financial position of the native books.

The opening balance comes from the ledger copy by the rule in section 3. Its preview equals SmartLife's own
trial balance on all 837 accounts for cutovers 2024-01-01, 2025-01-01, 2026-01-01 and 2026-12-11. It posts as
exactly one journal entry and refuses unmapped accounts, an unbalanced total, a stale preview and a second
opening; it can be reversed with a reason. Verified end to end in a throwaway database (53/53 checks).

Decisions the accountant has to make, which the software does not:
1. The type of every account. All 837 import without one; statements stay marked incomplete until set.
2. The nine posting accounts. Receivables 10201, inventory 10206 and payables 20301 are headings in the real
   chart and are refused; a postable account under each is needed.
3. The cutover date. 2027-01-01 needs SmartLife's year-end close first (no 2027 opening entry exists); a
   mid-year cutover carries profit-and-loss accounts at their year-to-date balances.
4. The account that takes the rounding residual of the opening journal (below one halala in total). The
   "0.0002" reported on 2026-12-10 was a four-decimal rounding artefact of the capture, not unequal entries: at
   full precision entries 7394, 11334, 11342 and 11349 balance (section 0).
5. The 12 draft entries in SmartLife: post or delete them there before cutover.

Not carried by the opening journal: per-customer and per-supplier open invoices, cost-centre splits, stock
quantities and cost layers, the fixed-asset register.

## 5c. Statements and attachments (commit b1cb956, migration v16, held)

Customer Statements and Supplier Statements: per party, optional date range, running balance, print and Excel
in English and Arabic. Built on the document register, so the closing balance always equals the party's balance
there (customers 157,167.81 and suppliers 234,609.38 in total on the isolated copy, equal to the dashboard).
It is a statement by documents and their payments: SmartLife opening balances and hand-keyed ledger entries not
tied to a document are not in it. Where SmartLife's header shows an amount settled that the imported payment
history does not explain, a visible "difference" line carries it (2 lines, −1,000.01 for customers; 54 lines,
−245.31 for suppliers).

Attachments: PDF, images, Excel, Word, CSV and text up to 4 MB on native invoices and bills and on imported
sales and purchases, checked by content, stored in the database, served only as authenticated downloads, with
upload and removal audited. SmartLife's own files could not be exported and have to be added by hand.

## 6. Backup and rollback (rehearsed on the isolated database)

1. Before any migration: `pg_dump -Fc` of the database (isolated run: 1.6 s, 5.5 MB).
2. Apply migrations in order (section 7). Each is additive and re-runnable.
3. Rollback: restore the dump into a new database with `pg_restore --no-owner` and repoint, or drop the new
   objects. Restore rehearsal: 7.6 s; documents, payment history, native documents, journal lines and their
   total, payments and functions identical to the source.
4. On Supabase use a database backup or a point-in-time restore point taken immediately before step 2, and note
   its time.

Code rollback is a redeploy of the previous Vercel deployment; no migration removes or rewrites existing data.

Migration rehearsal (throwaway database from the production structure mirror with legacy-shaped rows): v05 to
v14 apply in order, each in one transaction; legacy and imported rows are unchanged afterwards; the currently
deployed app's plain writes still succeed; the public API roles cannot call the new functions or read the new
tables. Running the whole set a second time succeeds except v06 and v08, which refuse to shrink the register
view that v12 widened and roll back without effect. Apply the set once, in order; do not re-run v06 or v08
after v12.

## 6a. Lines against header in imported documents (commit d4e8eb4, migration v17, held)

Settings -> Data import lists the imported documents whose lines do not add up to the header, at SmartLife's
four decimals, with the cause. Against the 2,883 production documents: 2,844 agree; 38 sales differ by rounding
(22 by exactly half a halala, 16 by more, the largest 0.39); one purchase (1388) carries a header discount of
1.05 that is not in its lines; none is unexplained. Values are SmartLife's and are not corrected.

## 7. Release conditions (migrations and deployment done on 2026-12-11; cutover and ZATCA issuing held)

Migrations for the shared project, applied once and in this order: v05, v06, v07, v08, v09, v10, v11, v12
(amended), v13, v14, v15, v16, v17, v18, then `erp-schema-v02`. Later migrations re-create functions and views
that earlier ones define (payments, reversal, the register, `acc_post_journal`), so an earlier migration must
never be re-run on its own afterwards: it would put the older definition back.

Decisions only the owner can make: cutover date and opening balances; posting-account mapping; enabling native
posting and issuing; ZATCA onboarding (Fatoora portal OTP). The schedule, `CRON_SECRET` and the ledger rebuild
were done on 2026-12-11 (section 0).

Dependency findings (`npm audit --omit=dev` in `apps/accounting`, 2026-12-10): 29 (2 critical, 18 high).
The critical ones are `next` 14.2.15 and `jspdf` 2.5.2. The advisory database lists every 14.x and 15.x release of
Next.js as affected; the fix it names is a major upgrade (16.5.1), and for jsPDF 4.2.1 with jspdf-autotable 5.
Neither was applied in this pass: both are major upgrades that need their own tested change.

## 8. Transition around 2026-12-19 (plan, nothing here is activated)

SmartLife access ends on 2026-12-19. After that day nothing can be read from it again, so two things have a
deadline and the rest does not.

**Before access ends (data, no decision needed).**
1. The scheduled synchronization keeps the documents and the ledger copy current every 30 minutes and re-reads
   the whole ledger about every two and a half days. Leave it running until the last day.
2. On the last working day in SmartLife, after staff stop entering: run the synchronization once more, read
   SmartLife's journal list for drafts again (the entry read does not report them), re-export the payments
   report and the two voucher lists and import them in Settings -> Data import (a repeated import updates
   changed rows and adds new ones; it never duplicates), and compare the trial balance with SmartLife's.
3. Attachments stored in SmartLife cannot be exported in bulk. Any file that must be kept has to be downloaded
   by hand and attached to its document here before access ends.

**From the day after (business continuity, decisions needed).** A cutover on 2027-01-01 would leave the days
from 2026-12-20 to 2026-12-31 without a system, and SmartLife's 2026 year-end close, which a 2027 opening would
need, will never exist. The workable options are:

- **A. Cut over on the first day without SmartLife** (the day after the last synchronized day). The opening
  journal carries every account at its balance on the last SmartLife day, profit-and-loss accounts included at
  their year-to-date amounts, so the native books finish 2026 themselves and the 2026 year-end close is done
  here. No day is uncovered. This is what the setup's opening-balance preview computes for any date.
- **B. Extend SmartLife** to the end of the year and cut over on 2027-01-01 with SmartLife's own closing. No
  mid-year carry of profit-and-loss balances, at the cost of the extension, and the same preparation is needed
  by then.

Either way these must be finished before staff can work here: account types and the nine posting accounts
(section 5b), the rounding account, the cutover date itself, and ZATCA onboarding. Tax invoices cannot be
issued from this system until onboarding with the owner's OTP is complete and production issuing is switched
on; purchases, payments, receipts, statements and reports do not depend on it. If onboarding is not complete
by the last SmartLife day, option A covers everything except issuing tax invoices, and that gap can only be
closed by onboarding or by option B.

The switch to native posting is two settings and a date, all off today; nothing in the software sets them.

