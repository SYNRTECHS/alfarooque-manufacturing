# Accounting: historical coverage, ZATCA milestones, release conditions (2026-12-10)

Sources:
- the read-only SmartLife MCP, as of 2026-12-10;
- read-only SQL on the shared Supabase project `yvzczhyluzkuhsnfckob`;
- the isolated test stack (localhost:3150, `af_accounting_test`).

Nothing was written to SmartLife or to the shared database.

## 1. How much history Alfarooque holds

### Document headers

Last successful SmartLife sync: 2026-12-09 17:42 UTC (`crm_sync_runs`: 104 success, 29 partial, 34 failed runs in total).

| Module / document type | SmartLife source | Stored in Supabase | Distinct IDs | With lines | Zero-line | Lines never fetched |
|---|---:|---:|---:|---:|---:|---:|
| Sales documents 2025 (incl. returns) | 368 | 368 | 368 | 368 | 0 | 0 |
| Sales documents 2026 (to 2026-12-10) | 172 | 172 | 172 | 172 | 0 | 0 |
| — of which sales returns | 22 (12 + 10) | included above | | | | |
| Sales credit / debit notes (last 12 months) | 0 | 0 | | | | |
| Purchase invoices 2025 | 1,189 | 1,189 | 1,189 | 1,189 | 0 | 0 |
| Purchase invoices 2026 | 1,154 | 1,154 | 1,154 | 1,154 | 0 | 0 |
| Purchase credit notes (last 12 months) | 0 | 0 | | | | |
| Journal entries (2022-09-20 to 2026-12-08) | n/a (ledger feed) | 11,119 | 11,119 | n/a | | |
| Customers / suppliers / products | n/a | 311 / 184 / 3,311 | | | | |

Line rows stored: 879 sales lines and 5,123 purchase lines.

### Header totals

| | SmartLife source | Stored |
|---|---:|---:|
| Sales 2025 | 1,967,608.54 | 1,967,608.54 |
| Sales 2026 | 1,625,247.33 | 1,625,247.35 |
| Purchases 2025 | 959,734.07 | 959,734.36 |
| Purchases 2026 | 1,323,500.19 | 1,323,500.38 |

The stored copy rounds each document to halalas, as printed. The source sums four-decimal values. The differences, at most SAR 0.29 a year, come from that rounding.

### Lines that do not add up to the header (investigated 2026-12-10)

134 documents (11 sales, 123 purchases) have stored lines that add up to neither the subtotal nor the subtotal plus VAT. Each was compared at source precision (four decimals): header subtotal, VAT, document discount, grand total and the sum of the lines.

| Cause (confirmed per document) | Sales | Purchases | SAR |
|---|---:|---:|---:|
| Order-level discount held only in the header; the lines equal the grand total exactly | 10 | 123 | 15,893.90 sales, 7,795.84 purchases |
| Header discount plus source rounding: lines differ from the grand total by −0.02 (sale 362, ref 0348, 2025-12-23, discount 2.50) | 1 | 0 | −0.02 |
| Import or calculation defect in Alfarooque | 0 | 0 | 0 |

Every stored total equals the SmartLife grand total rounded to halalas. Source values are kept as they are; nothing was adjusted.

**Exception list at source precision (17 documents, all present in SmartLife itself, kept for review):**
- Purchase 1388 (ref 1346, 2026-02-11): lines 5,950.10 against grand total 5,949.05. The header discount of 1.05 is not spread into the lines, unlike the other 123 discounted purchases.
- 16 sales with VAT-inclusive round totals whose line and header arithmetic differ by rounding, by source id/ref: 515/0496 +0.3914; 140/0134 −0.0517; 364/0350 −0.0280; 175/0165 −0.0240; 362/0348 −0.0200; 176/0166 −0.0143; 517/0497 +0.0134; 173/0163 −0.0129; 169/0161 −0.0129; 519/0499 +0.0100; 207/0196 −0.0096; 219/0208 −0.0096; 266/0254 −0.0096; 520/0500 +0.0093; 177/0167 −0.0072; 336/0322 −0.0071. Absolute sum about SAR 0.63, net about +0.22.

### Payments and allocations (investigated 2026-12-10)

- **SmartLife source (read-only payments report):**
  - 2024-12-11 to 2025-12-10: 1,336 rows, SAR 2,012,867.28;
  - 2025-12-11 to 2026-12-10: 1,567 rows, SAR 3,430,784.77;
  - earlier: 0 rows. Total 2,903 rows.
  - Each row carries id, date, bond number, payment reference, sale or purchase reference, customer or supplier, biller, method, amount (negative for a refund), type (received, sent, returned), note, operation type and creator. A sale's detail also lists its payments.
- **Stored by Alfarooque:** paid and balance totals for each document, and the payment journals inside the 11,119 ledger entries.
- **Recoverable:** the rows above, through the authorised read-only report. Importing them needs a new import path into Accounting; it was not built, and writing them to the shared database is held.
- **Not available through the sync:** the SmartLife REST API used by the central sync has no payment list.

### Attachments (investigated 2026-12-10)

- The stored list records (2,343 purchases, 540 sales) carry no attachment fields.
- A document's detail exposes only a count and an empty attachment field. Example: purchase 2310 shows 1 attachment and no file; purchase 1388 and sale 362 show 0.
- The authorised read paths expose no file content or download URL. **Attachment files are unavailable.** Counting them would need one detail read per document.

### Failures

- 34 failed and 29 partial sync runs since the integration began.
- The last 20 runs are shown in Refresh / Sync.
- A failed or partial run never advances `last_sync_at`.

### Backfill

- Headers and lines are complete (100 %), so no header or line backfill was needed.
- Payment rows cannot be backfilled through the sync API; they can be read from SmartLife's payments report (see Payments). Attachment files cannot be retrieved at all. Both are source limitations, not resumable jobs.

### Representative documents, stored copy vs SmartLife source

Total, paid, balance and line count match for every one:

| Document | Date | Total | Paid | Balance | Lines |
|---|---|---:|---:|---:|---:|
| Oldest sale #3 | 2025-01-02 | 70.04 | 70.04 | 0 | 1 |
| Newest sale #542 | 2026-11-25 | 950.00 | 950.00 | 0 | 1 |
| Sales return #537 | 2026-11-08 | -6,900.00 | 0 | -6,900.00 | 1 |
| Part-paid sale #511 | 2026-09-14 | 8,160.00 | 8,159.00 | 1.00 | 1 |
| Oldest purchase #3 | 2025-01-01 | 60.20 | 60.00 | 0.20 | 3 |
| Part-paid purchase #2240 | 2026-10-14 | 90.05 | 90.00 | 0.05 | 1 |

### Disconnected test (isolated app)

On the isolated app the SmartLife URL points to a closed port and no credentials are set.
- Detail and PDF opened for the oldest and newest imported invoice and purchase (13/15).
- The two failures are only that the isolated copy has no imported return and no part-paid purchase.
- The document resolver (`lib/smartlifeDocument.js`) uses stored lines first. It calls SmartLife only when a document has no stored lines, and every one of the 2,883 production documents has them.

### Periodic refresh

- **Server-side refresh built (commit b05f967), not scheduled in production.** `GET /api/cron/smartlife-sync` on CRM runs the same central job, lock, cooldown and last-successful timestamp as Refresh / Sync. It needs `Authorization: Bearer <CRON_SECRET>` and returns 503 when `CRON_SECRET` is unset.
- Isolated test (CRM on localhost:3160 against a local SmartLife stub, 20/20 checks): a scheduled run with no browser open; a manual click and a second tick during it return `already_running` and SmartLife is walked once; a run killed mid-way holds the lease, and the next tick after expiry recovers and closes the abandoned run as failed; after a rejected login the next tick skips with `auth_cooldown` and makes no login attempt.
- Fixed in the same commit: CRM's Supabase reads were cached by Next.js, so the cooldown read an older run.
- **To release:** add the schedule to `apps/crm/vercel.json` and set `CRON_SECRET` on af-crm. Until then, refresh still needs an open Accounting tab or a click.

## 2. Receivables: one definition

| Figure | Definition | SmartLife-only value, all dates |
|---|---|---:|
| Receivables (gross) | sum of positive balances, 34 documents | 896,804.89 |
| Customer credits | sum of negative balances (returns / overpayments), 14 documents | -755,009.63 |
| Net receivables | gross + credits | 141,795.26 |

The dashboard used to show net and the Reports hub gross, both labelled "Receivables". Both now use `lib/balanceBreakdown.js` and show all three figures.

Check on localhost:3150: both endpoints return identical values for all six fields (receivables and payables).

## 3. ZATCA milestones

**Milestone reached: local validation with the official SDK.** Signing with a real certificate, Phase 2 QR, simulation and production onboarding are not reached.

### Official SDK

- **Download:** ZATCA developer portal, `https://sandbox.zatca.gov.sa/downloadSDK`, which serves `zatca-einvoicing-sdk-Java-238-R3.4.9.zip` from ZATCA's SDK library (folder SDK/3.4.9).
- **Version:** 238-R3.4.9 (`Apps/global.json`), run with a Java 11 runtime.
- **Command:** `java -jar zatca-einvoicing-sdk-238-R3.4.9.jar --globalVersion 238-R3.4.9 -validate -invoice <file>`, also `-sign` and `-generateHash`, through a local wrapper that sets `SDK_CONFIG` per run. Nothing was installed system-wide.
- **Installation check:** bundled `Standard_Invoice.xml` PASSED (warning BR-KSA-08). Bundled `Simplified_Invoice.xml` PASSED after re-signing (warning BR-KSA-98).
- **Test signing:** the SDK's bundled test key does not match its bundled certificate, so anything it signs fails `signatureValue`. A throwaway self-signed secp256k1 pair, local only, was used to exercise signing. It is not a ZATCA certificate and was not used anywhere else.

### Alfarooque XML through the SDK (isolated database, synthetic seller and buyers)

| Document | Number | Unsigned | Signed | PIH linked |
|---|---|---|---|---|
| Simplified invoice | INV-2026-00021 | FAILED: QR and certificate absent (expected for simplified); warnings BR-KSA-60, BR-KSA-27 | PASSED | first in run |
| Simplified partial credit note (381) | CN-2026-00016 | same as above | PASSED | yes |
| Simplified debit note (383) | DN-2026-00004 | same as above | PASSED | yes |
| Simplified invoice, then full credit note | INV-2026-00022, CN-2026-00017 | same as above | PASSED, PASSED | yes |
| Standard invoice | INV-2026-00023 | PASSED | PASSED | yes |
| Standard partial credit note (381) | CN-2026-00018 | PASSED | PASSED | yes |
| Standard debit note (383) | DN-2026-00005 | PASSED | PASSED | yes |
| Standard invoice, then full credit note | INV-2026-00024, CN-2026-00019 | PASSED, PASSED | PASSED, PASSED | yes |

Generator defects found and fixed on the way (commit 28f07b2): the PIH chain and the buyer national address. Debit notes and partial credit notes were added in commit 9cdd02c; before that they could not be generated.

### Milestones

| Milestone | Status | Missing item |
|---|---|---|
| XML generated | **Done** | Invoices, full and partial credit notes, debit notes. |
| Official SDK validation | **Passed (local)** | — |
| Signing in the app | **Not built** | The app does not sign. Needs a compliance CSID from the Fatoora portal, which needs a taxpayer OTP. |
| Phase 2 QR | **Not built** | Depends on signing. The app's Phase 1 QR works. |
| Simulation clearance / reporting | **Not done** | Needs a simulation CSID (taxpayer action in the Fatoora simulation portal). |
| Production onboarding (this app) | **Not done** | Taxpayer OTP and production CSID; and a decision, because SmartLife already reports these invoices. |
| Production activated (this app) | **Off** | Native issuing flag is false. |

SmartLife is already onboarded to ZATCA production for VAT 312048700900003, with auto-send on. In 2026 it has 81 invoices cleared, 90 reported and 1 rejected. Issuing from this app as well would submit the same invoices twice. Purchase bills and imported invoices are excluded from outgoing submission. **The rejected SmartLife invoice must be reviewed in SmartLife; it was not resubmitted from Alfarooque.** No document was sent to ZATCA from this work.

## 4. WhatsApp

**Status: provider delivery unverified.** It stays so until an authorised Alfarooque test number receives a message and a real delivery callback is observed.

**The code is complete, with the following tested only against a local stub:**
- Settings → Integrations → WhatsApp;
- sending an invoice notice;
- the signed webhook.

**Not finished: no real setup or delivery evidence exists.**
- SmartLife's own WhatsApp settings are empty (`configured=0`).
- The WABA field there contains the text "arshad".

**Owner steps to finish:**
1. Choose the Alfarooque WhatsApp Business number, separate from the Aareen/SynrTechs setup.
2. In Meta Business Manager:
   - create a System User token with `whatsapp_business_messaging` and `whatsapp_business_management`;
   - note the Phone number ID, the WABA ID and the App secret.
3. Get a template approved with three body variables: customer name, invoice number, amount.
4. Apply migration v10 when releasing.
5. Enter the values in Settings → Integrations → WhatsApp and set your own number as test recipient.
6. Press Test connection.
7. In Meta, set the webhook URL `https://accounting.alfarooque.com/api/webhooks/whatsapp` with your verify token, and subscribe to `messages`.
8. Send one invoice notice to the test number and confirm the status reaches Delivered.

## 5. What staff must still do in SmartLife today

1. **Issue every tax invoice, credit note and debit note.** ZATCA clearance and reporting run only from SmartLife. Accounting cannot issue to ZATCA, and native posting is gated off.
2. **Earned discounts and insurance refunds.** These are not built in Accounting. Line returns and partial credit/debit notes are built (commit 9cdd02c, migration v12) but stay off with native posting; while ZATCA runs from SmartLife, issue tax notes there.
3. **Inventory operations:** packing lists, deliveries, barcodes, stock-exchange orders, stock counts and transfers.
4. **Payment allocation detail, and anything needing attachments.** Accounting holds totals and ledger, not payment rows or files.
5. **WhatsApp or e-mail sending to customers.** Accounting's WhatsApp is not configured. SmartLife's is not configured either.

Accounting can already be used for read-only history, reports, the ledger, and document lookup and print. All of it works with SmartLife disconnected.

## 6. Release conditions (still held)

**Migrations to review and apply to the shared project:** v05, v06, v07, v08, v09, v10, v11, v12. v12 (credit and debit notes) re-creates the register view from v08 and redefines the v05 payment, status and reversal functions; apply it after v05–v11.

**Production scheduling:** the CRM schedule and `CRON_SECRET` (see Periodic refresh).

**Decisions only you can make:**
- the cutover date and opening balances;
- the posting-account mapping;
- enabling native posting and issuing;
- the CSIDs for signing and simulation (Fatoora portal OTP).

**Not done in this pass:**
- push and deploy;
- key rotation and the dependency upgrade, carried forward unchanged.
