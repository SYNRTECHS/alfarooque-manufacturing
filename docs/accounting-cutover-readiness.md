# Accounting: cutover readiness (2026-12-10)

Scope: `apps/accounting` and its SmartLife dependency in `apps/crm` / `apps/shared`. Everything below was done
locally and on the isolated test stack (PostgreSQL 17 on 127.0.0.1:5433, database `af_accounting_test`, app on
localhost:3150). Nothing was pushed, deployed, or written to SmartLife or to the shared Supabase project.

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

## 6. Backup and rollback (rehearsed on the isolated database)

1. Before any migration: `pg_dump -Fc` of the database (isolated run: 1.6 s, 5.5 MB).
2. Apply migrations in order (section 7). Each is additive and re-runnable.
3. Rollback: restore the dump into a new database with `pg_restore --no-owner` and repoint, or drop the new
   objects. Restore rehearsal: 7.6 s; documents, payment history, native documents, journal lines and their
   total, payments and functions identical to the source.
4. On Supabase use a database backup or a point-in-time restore point taken immediately before step 2, and note
   its time.

Code rollback is a redeploy of the previous Vercel deployment; no migration removes or rewrites existing data.

## 7. Release conditions (all held)

Migrations for the shared project, in order: v05, v06, v07, v08, v09, v10, v11, v12 (amended), v13, v14, then the
migrations listed in section 8 once reviewed.

Decisions only the owner can make: cutover date and opening balances; posting-account mapping; enabling native
posting and issuing; ZATCA onboarding (Fatoora portal OTP); the production schedule and `CRON_SECRET` for the CRM
refresh; rebuilding the stored ledger from SmartLife before 2026-12-19.

Dependency findings (`npm audit --omit=dev` in `apps/accounting`, 2026-12-10): 29 (2 critical, 18 high).
The critical ones are `next` 14.2.15 and `jspdf` 2.5.2. The advisory database lists every 14.x and 15.x release of
Next.js as affected; the fix it names is a major upgrade (16.5.1), and for jsPDF 4.2.1 with jspdf-autotable 5.
Neither was applied in this pass: both are major upgrades that need their own tested change.
