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

### Lines that do not add up to the header

For 11 sales and 123 purchase documents, the stored lines add up to neither the subtotal nor the subtotal plus VAT. The likely cause is order-level discounts and shipping that are held only in the header. This is not yet confirmed per document; review it before cutover.

### Payments and allocations

- **SmartLife source:** 2,903 payment rows (1,436 in 2025, 1,467 in 2026). This counts money received from customers, paid to suppliers and refunded.
- **Stored by Alfarooque:**
  - paid and balance totals for each document, which reconcile for every sampled document;
  - the payment journals inside the 11,119 ledger entries.
- **Not held:** individual payment rows (date, method, reference, allocation to a document). The SmartLife REST API that the sync is allowed to call has no payments endpoint, so these cannot be backfilled through the authorised read path.

### Attachments

- **SmartLife source:** has attachments. For example, purchase 2240 has 1.
- **Stored by Alfarooque:** 0.
- **Why:** the list feed carries no attachment data, and the allowed API has no attachment download.

### Failures

- 34 failed and 29 partial sync runs since the integration began.
- The last 20 runs are shown in Refresh / Sync.
- A failed or partial run never advances `last_sync_at`.

### Backfill

- Headers and lines are complete (100 %), so no header or line backfill was needed.
- Payment rows and attachments cannot be backfilled through the authorised API. This is a source limitation, not a resumable job.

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

- **Depends on an open browser tab.** Automatic refresh runs only from `components/Shell.js`, every 30 minutes, and only while an Accounting tab is open and visible. Pressing Refresh / Sync also starts one.
- No Vercel schedule or cron exists for Accounting or CRM. With every browser closed, nothing refreshes.

## 2. Receivables: one definition

| Figure | Definition | SmartLife-only value, all dates |
|---|---|---:|
| Receivables (gross) | sum of positive balances, 34 documents | 896,804.89 |
| Customer credits | sum of negative balances (returns / overpayments), 14 documents | -755,009.63 |
| Net receivables | gross + credits | 141,795.26 |

The dashboard used to show net and the Reports hub gross, both labelled "Receivables". Both now use `lib/balanceBreakdown.js` and show all three figures.

Check on localhost:3150: both endpoints return identical values for all six fields (receivables and payables).

## 3. ZATCA milestones (from commit 3e1eac6)

| Milestone | Status | Evidence |
|---|---|---|
| XML generated | **Observed** | UBL 2.1 simulation for posted sales invoices and credit notes. Seller address comes from Settings. |
| Address checks BR-KSA-09/37/66 | **Pass with synthetic address** | All three reported before, gone after, on localhost:3150. Real company values not entered: the national address record does not give the building number. |
| Official ZATCA SDK validation | **Not run** | Downloading the SDK needs your permission. Version, errors and warnings were not recorded. |
| Signed | Not done | Needs a compliance CSID (Fatoora portal OTP). |
| Phase 2 QR verified | Not done | Depends on signing. The app's Phase 1 QR works. |
| Simulation API accepted | Not done | Needs a simulation CSID. |
| Production onboarding (this app) | Not done | |
| Production activated (this app) | **Off** | Native issuing flag is false; production issuance is disabled. |

SmartLife is already onboarded to ZATCA production for VAT 312048700900003, with auto-send on. In 2026 it has 81 invoices cleared, 90 reported and 1 rejected. Issuing from this app as well would submit the same invoices twice. Purchase bills and imported invoices are excluded from outgoing submission.

## 4. WhatsApp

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
2. **Returns, partial credit/debit notes, earned discounts, insurance refunds.** These are not built in Accounting.
3. **Inventory operations:** packing lists, deliveries, barcodes, stock-exchange orders, stock counts and transfers.
4. **Payment allocation detail, and anything needing attachments.** Accounting holds totals and ledger, not payment rows or files.
5. **WhatsApp or e-mail sending to customers.** Accounting's WhatsApp is not configured. SmartLife's is not configured either.

Accounting can already be used for read-only history, reports, the ledger, and document lookup and print. All of it works with SmartLife disconnected.

## 6. Release conditions (still held)

**Migrations to review and apply to the shared project:** v05, v06, v07, v08, v09, v10.

**Decisions only you can make:**
- the cutover date and opening balances;
- the posting-account mapping;
- enabling native posting and issuing;
- the ZATCA SDK download, and the CSIDs for signing and simulation.

**Not done in this pass:**
- push and deploy;
- key rotation and the dependency upgrade, carried forward unchanged.
