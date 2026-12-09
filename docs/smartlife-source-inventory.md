# SmartLife (SmartERP V3) source inventory for accounting continuity

Prepared 2026-12-09. Read-only investigation. Nothing was written to SmartLife.

## Method

1. **Code reading.** I read the central sync and the Accounting read paths:
   - `apps/shared/integrationPlatform.js`
   - `apps/shared/financialRecords.js`
   - `apps/shared/journalEntries.js`
   - `apps/crm/app/api/integrations/[key]/sync/route.js` (the one central sync job)
   - `apps/accounting/lib/smartlife.js`, `smartlifeDocument.js`, `smartlifeTransactionAdapter.js`
   - `apps/accounting/app/api/smartlife/**`
   - `apps/accounting/components/InvoiceDocument.js`
   - `supabase/migrations/*`
2. **Live sampling.** I sampled the authorized read-only SmartLife MCP with page sizes of 1 or 2 and single-record reads. The goal was field coverage and counts, not export.
3. **Counts.** The MCP list tools reject ranges longer than 1 year, so I summed counts over two 1-year windows: 2024-12-10 to 2025-12-09 and 2025-12-10 to 2026-12-09. The window 2023-12-10 to 2024-12-09 returned 0 sales and 0 purchases.
4. **Database.** I did not query the database: the Supabase MCP is not authenticated in this session. Anything that depends on live table contents is marked **unverified**.
5. **Privacy.** This file contains no customer or supplier names, phones, emails or VAT numbers. Examples use field names and anonymised values only.

Two access paths exist, and they are not the same thing:
- **V3 REST API.** This is what our sync uses. It is limited to the GET allow-list in `integrationPlatform.js:11-77`, enforced at `:84-92` and `:254-259`.
- **SmartLife MCP.** This was used for this inventory only. It is a richer, report-oriented read interface. It is not used by any app code. Wherever the MCP shows data that V3 does not expose (or that we do not call), that is listed as a gap.

## Inventory table

Precision: system setting `decimals = 4` and `qty_decimals = 4` (`get_system_settings` section `number_format`). Sampled amounts carry 4 dp. Examples: `total_tax "39.0391"`, line `unit_cost "3.1048"`, `grand_total "105.0001"` against `paid "105.0000"`, which leaves that purchase `payment_status: partial` (`get_purchase`).

Our typed columns in `erp_financial_source_records` are `numeric(18,2)` (`supabase/migrations/20260810170000_smartlife_financial_relationships.sql:7-9`). The full 4-dp values survive only inside `raw_payload` jsonb.

| Category | MCP tool / V3 API | Key fields & precision | Our sync today | Classification | Dedupe key | Gaps |
|---|---|---|---|---|---|---|
| **Sales invoice header** | MCP `list_sales`, `get_sale`. V3 `sales/sales_list` and `sales/get_sale/{id}` (`integrationPlatform.js:15,35`). | `id`, `reference_no`, `date`, `customer_id`, `warehouse_id`, `total` (net), `total_discount`, `total_tax`, `grand_total`, `paid`, `due_amount`, `sale_status`, `payment_status`, `uuid`, `hash`, `e_fatura_type`, `created_at`, `updated_at` (null on the sample), `count_attachments`. 4 dp. | All pages of the V3 list are walked on every sync (`sync/route.js:170-179`, `readAllSmartLife` `integrationPlatform.js:579-613`). Stored in `erp_financial_source_records` (record_type `sales_invoice`; normalised at `financialRecords.js:24-55`) and in `crm_record_mappings.metadata.raw_payload` (`integrationPlatform.js:309-338`). | Fully imported (header). | SmartLife `id` → `external_id` (`financialRecords.js:28`). `reference_no` is a display number, not a key. `uuid` is the ZATCA UUID (secondary key). | Typed columns round to 2 dp. Page cap is 100 pages × 100 rows (`integrationPlatform.js:579`); a hit is reported as incomplete (`sync/route.js:192-201`). |
| **Sales invoice line items** | MCP `get_sale` → `items[]`: `product_id`, `product_code`, `product_name`, `quantity`, `unit_price`, `subtotal`. V3 `sales/get_sale/{id}` returns items (`smartlifeDocument.js:16-19`). | Quantity and price at 4 dp. The MCP lines carry **no per-line tax, discount or unit**. The UI reads `discount`, `tax`, `unit_quantity` and `total` when present (`InvoiceDocument.js:251-266`). Whether V3 supplies them is **unverified**. | Not bulk-synced. The sync calls only the list endpoint. Lines are fetched live per document when the snapshot row lacks them: the resolver tries snapshot → V3 detail → list (`smartlifeDocument.js:81-92`). Whether the list `raw_payload` contains `items` is **unverified**. | Partially available. | `sale id` + line position. Neither source has a line id. | No stored line items. Per-line VAT and discount are not confirmed. Once SmartLife access ends, documents print without lines unless lines were already in the snapshot. |
| **Purchase invoice header** | MCP `list_purchases`, `get_purchase`. V3 `purchase/purchases_list` and `purchase/get_purchase/{id}` (`integrationPlatform.js:16,36`). | `id`, `reference_no`, `order_id`, `date`, `supplier_id`, `warehouse_id`, `total`, `order_discount`, `total_discount`, `total_tax`, `grand_total`, `paid`, `status` (received/pending/ordered), `payment_status`, `return_id`, `return_purchase_ref`, `supplier_note_no`, `note`, `count_attachments`, `updated_at` (null). 4 dp. | Same as sales (record_type `purchase_invoice`). | Fully imported (header). | SmartLife `id`. | The V3 list includes `ordered`/`pending` rows, which are not liabilities (MCP `list_purchases` description). Purchase credit/debit notes are excluded unless filtered. The supplier's own invoice number was in free-text HTML `note`, not in `supplier_note_no` (null on the sample). |
| **Purchase line items** | MCP `get_purchase` → `items[]`: `product_id`, `product_code`, `product_name`, `quantity`, `unit_cost`, `subtotal`. Also returns `payments[]`, `returns[]`, `notes[]`. | `unit_cost` at 4 dp (e.g. `3.1048`). No `unit_price` (`InvoiceDocument.js:259-264`). | Not bulk-synced. Live per document only (`smartlifeDocument.js`). | Partially available. | `purchase id` + line position. | Same as sales lines. Line tax/discount is not on the MCP rows; the order discount is distributed (`discount_distribution`). |
| **Original document references** | Sales: `return_sale_ref`, `sale_id`, `return_id`, `original_invoice_ref`, `original_invoice_date` (`get_sale`). Purchases: `order_id`, `return_purchase_ref`, `purchase_id`, `return_id` (`get_purchase`). Journals: `related_id`, `voucher_number`, `source` (`list_journal_entries`). | Integers and strings. | Present inside `raw_payload` only. `source_reference` keeps `reference_no` (`financialRecords.js:37`). `erp_smartlife_journal_entries.related_id` is stored (`journalEntries.js:120`). | Partially available. | The IDs above. | No relational link table between a return and its original. The supplier's original invoice number is free text. |
| **Customer / supplier master** | V3 `clients/clients_list`, `clients/get_client/{id}`, `supplier/suppliers_list`, `supplier/get_supplier/{id}` (`integrationPlatform.js:14-15,33-34`). MCP `search_customers`, `get_customer_details`, `get_customer_statement` (and supplier equivalents). Not sampled, to avoid personal data. | Per UI code: name, company, phone, email, `vat_no`, current balance (`[resource]/page.js:168-185`). | Full walk into `crm_record_mappings` (entity_type `customers`/`suppliers`). | Fully imported (master). | SmartLife `id` (`smartErpSourceRecordId`, `integrationPlatform.js:294-307`). | Statements and running balances are not synced; only the aggregate `clients_balance`/`suppiers_balance` endpoints exist and are not walked. **Total master counts: unverified** (stored in `crm_integration_module_status.source_total`; not queried). |
| **Relationships to documents** | `customer_id` / `supplier_id` on every sales/purchase header (`list_sales`, `list_purchases`). | Integer IDs. | In `raw_payload` only. `party_name` is denormalised text (`financialRecords.js:38`). | Partially available. | `customer_id`, `supplier_id`. | No foreign-key column. Joining needs jsonb extraction. |
| **Products, units, categories, brands, warehouses, tax rates** | V3 `products/get_products_list`, `units/get_units`, `category/get_categories`, `brands/get_brands`, `branch/branches_list`, `tax/tax_list` (`integrationPlatform.js:12-21`). MCP `list_units` (base unit, operator, conversion value), `list_categories` (parent, product count), `list_tax_rates` (rate, type, ZATCA exemption code). | Unit conversions available in the MCP. 3 tax rates: 15%, 0%, 5%. | Full walk of each into `crm_record_mappings`. | Fully imported (master). Unit conversions are **unverified** in the V3 payload. | SmartLife `id` per entity. | Product cost history and price groups are not synced. |
| **Quantities, discounts, taxes per line** | See the line-item rows above. | 4 dp. | Not stored. | Partially available. | — | Per-line VAT category is missing from the MCP. Header `total_tax` is the only tax figure stored (`financialRecords.js:48`). |
| **Payments and allocation to invoices** | MCP `list_payments` (rows carry `sale_id` / `purchase_id`, `type` received/sent/returned, `paid_by`, `amount`). `get_sale.payments[]` and `get_purchase.payments[]`. Vouchers: `list_catch_receipts_bonds` (money in), `list_receipts_bonds` (money out), `get_bond`. | Amount at 4 dp. Bonds carry `journal_id`, from/to account, `payment_method_id`, `operation_type`. | **No V3 payments resource is synced.** `SMARTLIFE_RESOURCES` has no payments (`integrationPlatform.js:11-28`), although the schema allows record_type `payment` (`migration ...170000:5`). Only header `paid` and `payment_status` are stored. Vouchers reach us only as journal entries of type `receipt` / `catch_receipt` (`smartlifeTransactionAdapter.js:14-19`). | Partially available. Allocation is **unavailable via our V3 sync**; available via the MCP only. | Payment `id`; bond `bond_id` + `journal_id`. | No per-invoice allocation history. Partial-payment dates and methods are lost. |
| **Credit notes, sales returns, purchase returns, debit notes** | MCP `list_sales` with `document_type=return` / `credit_note` / `debit_note`. `list_purchases` with `status=credit_note` / `debit_note`. `get_purchase.returns[]` and `notes[]`. | Returns are negative documents (e.g. `grand_total` −2679.4274, `sale_status: returned`). | Sales returns are in the V3 sales list (verification of the list content: **unverified**). Return journal entries are synced as types `return_sales` / `return_purchases` (`journalEntries.js:27-30`). Notes visibility depends on permissions (`list_sales` description). | Partially available. | Document `id`, plus `return_sale_ref` / `return_purchase_ref`. | V3 coverage of credit/debit notes is **unverified**. Last-year counts were 0, so it was not tested. |
| **Journal entries and lines** | V3 `accounting/get_entry/{id}` (`integrationPlatform.js:37`), enumerated by id-walk (`journalEntries.js:7-34`). MCP `list_journal_entries` (with `include_lines`), `get_journal_entry`. | Header: `id`, `number`, `date`, `date_time`, `type`, `related_id`, `branch_id`, `confirm_by`, `editable`. Lines: `account_id`, `account_num`, `type` debit/`credite`, `value`, `cost_center_id`, `statement`. Line values at 4 dp (`smartlifeTransactionAdapter.js:211-216`). MCP adds `status` posted/unposted and `line_id`. | Incremental id-walk, max 400 entries per run, re-checks the last 40 IDs (`journalEntries.js:213-251`). Stored in `erp_smartlife_journal_entries` and `erp_smartlife_journal_lines` (`:148-165`). The DDL for these tables is **not in the repo** (unverified). | Fully imported (posted ledger), with caveats. | `entry_id` (= journal_id). Lines keyed by `entry_id` + `line_index` (`:130-134`). | No `posted` column is stored. Whether V3 returns unposted drafts is **unverified** (MCP showed 2 unposted in the last year). Edits to entries older than the newest 40 are not re-read. `line_index` is positional, so it is not stable across edits. |
| **Stock movements, transfers, adjustments** | MCP `stock_movement_report` (opening/import/exchange/transfer/refunding), `list_transfers` (with lines by id), `list_quantity_adjustments`, `product_ledger_detail`. V3 `products/get_products_movements` is on the allow-list but **not called by the sync**. V3 `products/get_inventory_movements` returns a monthly cost trend only (`integrationPlatform.js:565-571`). | Quantity 4 dp; transfer cost at 4 dp. | Only `product-balances` and `inventory-movements` are stored, whole, in `erp_smartlife_summaries`, and only the **first page of 100 rows** (`sync/route.js:94-104,260-278`). The financial side of transfers and supply/exchange orders arrives via journal types. | Partially available. Document-level movements are **not imported**. | Transfer `id`; adjustment `id`; movement rows have no stable ID in the MCP sample. | No per-document stock ledger. Summaries can be truncated at 100 rows. |
| **Opening balances** | Stock: MCP `opening_balances_report` (per branch: qty, unit cost). Accounts: opening journal entry (manual type; label `open_dailymove` in `smartlifeTransactionAdapter.js:43`). | Cost at 4 dp. | Account opening entry: yes, via the journal walk. Opening stock: **not synced**. | Partially available. | `product_id` + `warehouse_id`. | Opening stock quantities and costs are lost. |
| **Document files, attachments, PDF/print** | Headers carry `attachment` / `count_attachments` (`get_sale`, `get_purchase`); journal `files[]` (`journalEntries.js:22`). **No download endpoint** in the V3 allow-list or the MCP. SmartLife UI has print/PDF (`search_erp_knowledge`: per-screen PDF/print). | — | None. Our app renders its own print (`InvoiceDocument.js`) and builds its own QR (`zatca/route.js:17-43`). | Attachments: unavailable with current permission/API. PDF: export-only (SmartLife UI). | — | Attached supplier invoices and scans are lost permanently unless downloaded manually before access ends. |
| **ZATCA status per invoice** | MCP `zatca_invoices_status_report`: `uuid`, `status` (CLEARED/REPORTED/NOT_CLEARE…), `sent`, `zatca_log_id`, `zatca_mode`, `attempts`, `errors[]`, `warnings[]`. Signed XML, QR, certificates and invoice hash are **not returned**. `get_sale` exposes `uuid` and a `hash` field (meaning **unverified**). | — | **Not synced.** No V3 ZATCA endpoint is on the allow-list. Our QR is Phase-1 TLV built from invoice fields plus `acc_settings` (`zatca/route.js:33-43`). | Partially available (MCP status only). Clearance XML: unavailable. | `sale_id`, `uuid`. | Phase-2 evidence (signed XML, cleared QR, PIH chain) is not retrievable via API. |

### Deletions, cancellations and incremental backfill

- **Deleted documents are omitted, never flagged.**
  - No sampled list or detail record carries a deleted flag.
  - V3 `get_entry` returns HTTP 200 with an empty body for a missing ID (`journalEntries.js:52-54`).
  - ID gaps observed:

    | Type | Max ID | Visible rows | Missing IDs |
    |---|---|---|---|
    | Journal entries | 11654 | 10,993 | ~661 |
    | Purchases | 2391 | 2,343 | ~48 |
    | Sales | 542 | 540 | 2 |

  - Missing IDs may be deleted, unused, or (for purchases) outside the default status filter. This cannot be distinguished.
  - **A missing row must never be treated as a deletion.** Our sync is additive upsert with no tombstoning (`integrationPlatform.js:328-338`, `financialRecords.js:68-90`), so a document deleted in SmartLife stays in our snapshot.
- **Cancellations and returns are visible:**
  - Returns are separate negative documents with `sale_status: returned` and a back-reference.
  - Cancelled POS bills have their own tool, `pos_canceled_bills`.
  - Purchase returns appear in `get_purchase.returns[]`.
- **No updated-since filter anywhere:**
  - V3 query whitelist: `integrationPlatform.js:98-102` has `sort_by` / `sort_type` / `offset` / `limit`, but no date or updated filter.
  - `updated_at` is null on sampled sales and purchases. This is also documented at `financialRecords.js:57-67`.
  - MCP lists filter by document date only. They are newest-first, capped at 200 rows per page and at a 1-year range.
- **Resumable backfill options:**
  - Offset paging (V3 and MCP).
  - Monotonic numeric IDs: the journal id-walk (`journalEntries.js:213-251`) and `source_latest_id` (`sync/route.js:76-83`).
  - Change detection needs a full re-walk plus payload comparison (`financialRecords.js:81`).

### Source counts (counts only)

| Category | 2024-12-10 → 2025-12-09 | 2025-12-10 → 2026-12-09 | Note |
|---|---|---|---|
| Sales documents (all visible kinds) | 358 | 182 | 0 in the prior year. Max ID 542. |
| Sales returns | not sampled | 10 | |
| Sales credit notes | not sampled | 0 | |
| Purchases (all statuses) | 1,116 | 1,227 | 0 in the prior year. Max ID 2391. |
| Purchase credit notes | not sampled | 0 | |
| Payments (all types) | not sampled | 1,573 | |
| Receipt vouchers (money in) | not sampled | 638 | |
| Payment vouchers (money out) | not sampled | 2,064 | |
| Journal entries | 5,751 | 5,242 | 2 unposted in the last year. |
| Stock transfers | not sampled | 6 | |
| Quantity adjustments | not sampled | 0 | |
| Opening-stock products (branch 1) | 27 | | |
| ZATCA documents | | 182 | 96 REPORTED, 85 CLEARED, 1 NOT_CLEARED. Linked since 2025-05-13. |
| Tax rates | 3 | | |
| Customers, suppliers, products (master) | **unverified** | | MCP has no count tool; the DB was not queried. |

## SmartLife modules, connectors and settings catalogue

Source: `find_erp_screen` (188 screens visible to this account), `get_module_settings`, `get_system_settings`.

- **Sales:**
  - Screens: List Sales, Add Sales Invoice, Credit Notes, Debit Notes, Recurring Invoices, Deliveries, Gift Cards, Stock exchange orders, Add Sale by CSV.
  - E-Invoicing (ZATCA) status screen.
- **Purchases:**
  - Documents: List Purchases, Add Direct Invoice, external purchase orders, Purchase Requisitions, Purchase Orders, Receipt orders, External Purchases Receipt Orders.
  - Notes and returns: Credit Notes, Debit Notes, Return purchase globally (without an invoice).
  - Expenses: Purchases expenses, List Expenses, Recurring Expenses.
  - Other: Received Quantities, Add Purchase by CSV.
- **Returns:** Returns list. Return Reasons are in System Settings.
- **Inventory (products):**
  - Product lists: List Products, Added from POS, Combo and Manufactured products, Product Variants, Pricing in Other Units.
  - Stock documents: Stock supply/exchange orders, Quantity Adjustments, industrial adjustment, Stock Counts.
  - Tools: Import Products (CSV), Multiple product adjustment, Brands, Print Barcode.
- **Transfers:** List Transfers, Add Transfer by CSV.
- **Accounting System:**
  - Chart of Accounts and Accounts.
  - Journals: Journal entry, Recurring Journal Entries.
  - Vouchers: payment vouchers (screen "Receipts"), Receipt Vouchers (screen "catch_receipts"), Transfer Bonds, All Bonds.
  - Statements: Trial balance, Income Statement, Financial Position, Cash Flow Statement, Profit and Loss Distribution, Partners' Current Accounts.
  - Cost Centers and Detailed Cost Centers.
  - Cheques: Cheque Books, Paid Cheques, Received Cheques.
  - Other: Budgets, Depreciation of Assets, Customers/Suppliers/Products Balances, Payments methods, Currencies, Accounting settings.
- **Financial Reports:** Accounts Balances, Cost Centers, Cash flow, Sales Costs, Expense Report, customer and supplier debt ageing, sales and purchase invoice debts, Customer and Supplier Report, Optional Reports.
- **Statistical Reports:**
  - Tax: Tax return, Excise Tax Report.
  - Sales, purchases and expenses: daily and monthly sales/purchases/expenses, Sales Report, Purchases Report, Payments Report, Payments by Method.
  - Stock: stock movement, exchange, transfer, receipt and supply reports; stock count; adjustments; quantity and expiry alerts; stagnant products.
  - Other: products, categories and brands reports; customers, suppliers and staff reports.
- **Other modules:** POS (POS Sales, POS Cancelled Sales, POS Settings), Quotations, Credits (installments), Sales representatives (commissions, map), Coupons, Offers, Messages, Templates, Smart Reports (Report Designer, PDF/print export), AI Reports (Excel/PDF/PNG export), Import Wizard, People (Users, Billers, Customers, Suppliers, User Logs).
- **Integrations and connectors:** ZID Integration (dashboard, settings, entity mapping, sync center), Salla integration (settings, entity mapping, sync log, orders center), Matjrah Integration (dashboard, settings, mapping, sync center), AI Integration, WhatsApp Cloud API settings and templates, ZATCA Settings.
- **System Settings:**
  - Main tabs: general (costing method, default taxes), defaults, sales, purchases, products, reference_numbers, number_format, display, location, award_points.
  - Number format: `decimals` = 4, `qty_decimals` = 4, `decimals_pos` = 4.
  - Other screens: Units, Categories, Tax Rates, Warehouses, Customer Groups, Price Groups, Expense Categories, Variants, Custom Fields, Group Permissions, Email Templates, Change Logo.
- **ZATCA module settings** (`get_module_settings zatca`): environment production, `auto_send` = 1, onboarded mode production, link start date 2025-05-13. Certificates and keys are never returned.
- **Our V3 API reach:** 16 list resources, 13 detail resources, 9 statistics endpoints and 14 misc endpoints (`integrationPlatform.js:11-77`). This is a small subset of the screens above.

## What disappears if SmartLife access ends (ranked by business impact)

1. **ZATCA Phase-2 evidence.** Cleared/reported XML, cryptographic stamp, PIH chain and the official QR. These are not retrievable via the API or the MCP. Only status rows are visible, and only via the MCP, which we do not sync. Our QR is a locally built Phase-1 TLV (`zatca/route.js`). This is a compliance and audit exposure for 182+ documents since 2025-05-13.
2. **Invoice line items and per-line VAT/discount.** These are not bulk-synced (fetched live per document only). Re-printing, VAT audit trails and product-level sales/purchase history would be lost for ~540 sales and ~2,340 purchases. Whether some lines survive inside the list `raw_payload` is unverified.
3. **Payment allocation to invoices and voucher detail.** Only header `paid` / `payment_status` and the journal side are kept. Which payment settled which invoice, on what date and by what method (~1,573 payments last year) is lost. That breaks customer and supplier statements and ageing reconstruction.
4. **Document attachments.** Attached supplier invoices, scans and journal `files[]` have no API. They are lost unless exported manually.
5. **Stock documents.** Transfers, adjustments, supply/exchange orders, opening stock and the product movement ledger. Only aggregate summaries (first 100 rows) and journal financial effects are kept, so stock valuation cannot be rebuilt per product.
6. **Unposted journal drafts and post-sync edits/deletions of older entries.** There is no posted flag in our tables. Re-checks cover only the newest 40 IDs. Deletions are never propagated.
7. **Credit and debit notes, and structured return-to-original links.** V3 coverage is unverified; the links exist only inside `raw_payload`.
8. **Customer and supplier statements, cheques, cost-centre and budget reports, fixed-asset depreciation schedules.** These are visible in the MCP but not synced. The posted journal can recompute some, not all; cheque status and asset registers cannot be recomputed.
9. **Master-data context.** Unit conversions, price groups and product cost history are not synced.
10. **Precision.** Typed snapshot columns are 2 dp while the source is 4 dp. The source values survive only in `raw_payload`.

## Independence work completed (acc-schema-v08, December 2026)

- **Line items are now stored.** `erp_source_document_details` keeps each document's full detail read: lines, quantities, unit prices, discounts, taxes and payments, at source precision. Every live detail read is stored (write-through). The SmartLife bar on Sales Invoices and Purchase Invoices shows coverage per type and offers **Import next 25**. That backfill is resumable and bounded. It re-reads a document whenever its list record changes, so a later SmartLife edit is picked up. It stops after three consecutive failed reads to protect the SmartLife account. A document SmartLife no longer returns is marked `source_missing_at` and never deleted.
- **Official export / MCP import.** `POST /api/smartlife/sync/import` stores records from an official export or from an authorized MCP read. It uses the same external-id rule as the central sync, so a re-imported file adds nothing. It adds missing documents and their lines. Updates to existing headers still come only from the central sync.
- **Local corrections.** `acc_source_corrections` holds corrections to the party shown, the due date or a note. A reason is required and the change is audited. The SmartLife row is never modified, so a refresh cannot overwrite a correction. When SmartLife later changes the same field, the register shows **Source changed** instead of silently picking a value. Amounts, dates and status cannot be corrected locally, so totals and the cutover rule are unaffected.
- **Refresh efficiency fix.** The shared writer compared `jsonb` payloads by key order, so every sync rewrote every sales and purchase row. Comparison is now independent of key order. On the isolated database an unchanged refresh now writes 0 rows.
- **Recurring refresh.** Accounting triggers the central sync every 30 minutes while a tab is visible. The central route still applies its freshness check (5 min), run lock (10 min) and login cooldown (30 min), so several open tabs cause at most one run.

### Verified with SmartLife disconnected (isolated stack, central service pinned to a closed port)

| Operation | Result |
|---|---|
| Open imported sale 0516 and purchase 2309, read through the authorized MCP and imported | 200, lines from the stored detail (4 and 2 lines) |
| Print / PDF of both (EN and AR) | 200, valid PDF |
| Open an imported document whose lines were never stored | 200; header totals shown, and the printout states that the lines are not stored |
| Create and post a native sale and a native purchase | Draft 201, post 200 (`INV-2026-00004`, `BILL-2026-00004`); register shows the sale as counted |
| Refresh / Sync | 502 "Could not reach the central SmartERP service." (expected; nothing changes) |

### Operations that still call SmartLife (through the central CRM service)

1. Refresh / Sync, and the automatic background refresh: all list reads.
2. Opening an imported document that has no stored lines and no lines in its list record: one live detail read, then stored.
3. **Import next 25** (line backfill): read-only detail reads.
4. ZATCA status and the SmartLife-side reports under `/smartlife/*` (financial statements, ledgers, balances, customer and supplier masters): live reads, not stored by Accounting.
5. The SmartLife receipt-voucher print (`/smartlife/receipt/[id]`): live read.

Native invoices, bills, payments, reversals, journals, the register, Settings → Users & Permissions and the cutover totals make no SmartLife call.
