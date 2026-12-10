# Accounting: SmartLife → native Alfarooque documents

Status date: 2026-12-09. Baseline: `3b49775` on `main`. SmartLife stays **read-only** and stays the system of record
until the business approves a cutover. This file is the working comparison, ownership rules and blocker list.

## 1. Evidence used

| Source | What it proves |
|---|---|
| `SmartLife ScreenShots.pdf` (25 pp.) | SmartLife screens, action menus, settings. P2 and P20 are Alfarooque pages, not SmartLife. |
| `Alfarooque App ScreenShots.pdf` (8 pp.) | Current app: every sales/purchase screen is read-only (View, PDF, Print, Excel, Connect Project). |
| Repo + live read-only DB schema | Native `acc_*` tables exist but are empty (0 invoices, 0 bills, 0 payments, 0 journal entries, 0 accounts, 0 settings rows). |

A menu item in a screenshot is **not** a verified feature. "Menu-only" below means only navigation was visible.

## 2. Page-by-page comparison (SmartLife PDF → Alfarooque)

| PDF p. | Workflow / setting | Alfarooque route | Current behaviour | Owner of data | Gap | Acceptance test |
|---|---|---|---|---|---|---|
| SL P3 | Sales list (540, statuses Completed/Returned, "Draft Sales Invoices", POS toggle) | `/smartlife/sales-invoices` | Read-only snapshot, 540/540 | SmartLife | No create/draft list | Native list shows native drafts separate from imported |
| SL P22 | **Sales row actions**: Sale Details, Duplicate, View Payments, Add Payment, Packing List, Add Delivery, Edit notes/attachments, Debit note, Credit note, Sale Return, Insurance refund. **No Edit, no Delete.** | none | View / PDF / Connect Project only | SmartLife | Issued sales are immutable in SmartLife; corrections are notes/returns. **Native: Duplicate, payments, Edit notes, full credit note, and (v12, commit 9cdd02c) partial credit notes with line returns and debit notes are built; packing list, delivery and insurance refund are not.** | Native issued invoice cannot be edited; correction = credit/debit note |
| SL P23 | **Purchase row actions**: Details, Print, Edit, Duplicate, View Payments, Add Payment, Print Barcodes, Return, Create Stock Exchange Order, Create Sales Invoice, Credit/Debit note, Earned discount. Draft Purchases; types; discount, tax columns | `/smartlife/purchases` | Read-only | SmartLife | Purchases are editable in SmartLife. **Native: return to supplier (line level, stock out at line cost) and supplier credit/debit notes built in v12; barcodes, stock-exchange order, create sales invoice and earned discount are not.** | Native bill editable while Draft/Unpaid per rules |
| SL P4 | ZATCA e-invoicing list (355 of 540 sales, UUID per invoice) | none | ZATCA Phase 1 QR only (`lib/zatca.js`) | SmartLife | **Phase 2 clearance/reporting absent** | BLOCKED, see §6 |
| SL P19 | Tax rates: 0 %, 5 %, 15 % | `/smartlife/tax` (read) + `acc_tax_codes` (3 rows) | Snapshot + native table | both | Native codes not tied to lines | Selected code reaches line, total, print |
| SL P17 | System settings: tax no., Product Tax 15 %, excise disabled | `/settings` → `acc_settings` (0 rows) | Empty, low-contrast headings (AL P7) | native | Company data blank | Settings values appear on printed invoice |
| SL P17 | Reference Numbers, Money/Number Format, Default Items, Linking with ZATCA tabs | none | **Not visible in any page** | unknown | Prefixes, decimals, defaults unknown | BLOCKED: owner must supply (§6) |
| SL P16 | POS settings (rounding Disabled) | none | n/a | SmartLife | POS out of scope | Rounding rule confirmed, §4 |
| SL P21 | Quotations (278 pending): Details, Duplicate, Edit, Create Sale, Create Purchase, Delete | QuotePro app | separate app | QuotePro | Convert quote → native invoice not wired | Later phase |
| SL P15 | Sales representatives, commission 0 % | none | n/a | SmartLife | Not needed for cutover | Out of scope |
| SL P24 | WhatsApp Cloud API settings, Test connection, send log | Settings → Integrations → WhatsApp; Send by WhatsApp on posted invoices | Admin (settings), Export (send) | SmartLife: not configured (configured=0) | Code tested against a local stub only | Owner setup required (docs/accounting-history-zatca-release.md §4) |
| SL P8/10/12/13/25 | ZID, Matjrah, Salla integrations | none | all disconnected / menu-only | SmartLife | none needed | n/a |
| SL P1 | Vendor subscription (yearly, expires **2026-12-19**) | none | n/a | SmartLife vendor | **Not an Alfarooque setting. Renewal date is 10 days away.** | Owner decision, §6 |
| SL P5–7, P11 | Menus: expenses, recurring, requisitions, orders, receipt orders, reports | partial | menu-only | SmartLife | Unverified features | Not claimed |
| AL P1 | Inventory (3,308 products, no per-warehouse stock) | `/inventory` | derived from snapshot | SmartLife | Warehouse stock unavailable at source | Shown as unavailable |
| AL P4 | Payments | `/payments` | "not exposed by SmartERP API" | none | Native payments exist in API only | Native receipt/payment screen |

## 3. How the app is wired today

- **Auth/roles**: JWT cookie (`af_accounting_session`) or SSO cookie; `requireAction(req, 'view'|'add'|'edit'|'delete')` in `lib/http.js`. Roles: admin, accountant, ar, ap, viewer.
- **Imported data**: CRM central sync → `erp_financial_source_records` (`source_system='smartlife'`, `external_id`, `raw_payload`) and `crm_record_mappings`. Pages read the snapshot only.
- **Native tables** (additive migrations `inv-schema-v02/v04/v08`): `acc_invoices(+_lines)`, `acc_bills(+_lines)`, `acc_payments`, `acc_payment_allocations`, `acc_journal_entries/_lines`, `acc_chart_of_accounts`, `acc_tax_codes`, `acc_settings`, `acc_periods`, `acc_bank_accounts`.
- **Native API today**: `POST /api/invoices` computes totals in JS floats, inserts header then lines separately and ignores a failed line insert, `invoice_number` optional (no sequence), status always `Draft`, no warehouse/discount/party id, no idempotency, no state machine. Bills similar. Journal create is Draft only; nothing posts.
- **Totals**: dashboard/VAT/reports read `erp_financial_source_records` (SmartLife). SmartLife stores 4-decimal `grand_total`; the normalised column rounds to 2 decimals per row, so column sums differ from raw sums by cents (0.49 SAR over 2,272 purchases). Pages that sum raw vs column disagree by cents. Needs a rounding policy (§6).
- **Stock**: `inv_products.qty_on_hand` belongs to the Inventory app; Accounting does not move stock.
- **Print/PDF/Excel**: `InvoiceDocument`, `reportPdf`, `reportExcel`; QR is ZATCA Phase 1 TLV.

## 4. Ownership and cutover rules (design)

1. Every native document has `source='native'`. Imported documents keep `source='smartlife'` + `external_id` in `erp_financial_source_records`; they are **never** written by Accounting.
2. Native documents are **excluded from imported-based totals** (dashboard, VAT, reports) until `acc_settings.cutover_date` is set by an admin. Before that date SmartLife is the only totals source, so nothing is double counted.
3. After cutover: totals = imported documents dated **before** the cutover + native documents dated **on/after** it. A real-world document must exist in exactly one system.
4. Imported documents are corrected only by native adjustment documents (credit/debit note) linked by `external_id`; the original and its audit trail are preserved. Hiding an imported record is an annotation, not a deletion.
5. Numbering is a database sequence (gap-free per type/year) assigned at **issue**, never at draft save.
6. All money maths in integer halalas (numeric in SQL), half-up rounding per line, VAT per line. Floats are not used.
7. Issued documents are immutable. Draft → Issued → Cancelled (reversal record). Retries use an `idempotency_key`; the DB enforces uniqueness. Edits use an optimistic `version` check.
8. Journal posting, stock movement and ZATCA submission are **gated** (see §6) and off by default.

## 5. Write-back to SmartLife

No SmartLife OpenAPI/Swagger file exists in the repo or on the machine; the shared client records only the GET paths copied from it and
structurally blocks every non-GET call. **No create/update/delete endpoint is documented anywhere accessible.** Therefore: all SmartLife
connections stay read-only; no UI claims to write to SmartLife; native documents are owned by Alfarooque. Required to revisit: the official
V3 OpenAPI file plus written approval for a live write test.

## 6. Blockers and decisions needed from the owner

| # | Item | Why it blocks |
|---|---|---|
| B1 | **ZATCA Phase 2** (onboarding/CSID, clearance or reporting, UUID, cryptographic stamp) | Saudi VAT invoices must be cleared/reported; SmartLife does it today (355/540 in its list). Native invoices cannot be legally issued until built and certified. |
| B2 | Chart of accounts is empty; posting rules unknown | Journal posting gated. |
| B3 | Cutover date and opening balances (AR, AP, stock, cash) | Needed before combining totals. |
| B4 | Numbering prefixes, rounding/decimals, default warehouse/currency (SmartLife "Reference Numbers", "Money and Number Format", "Default Items" tabs not captured) | Defaults chosen here are placeholders. |
| B5 | Rounding policy for cents (4-dp source vs 2-dp column) | Cross-page cent differences. |
| B6 | Isolated database | No Docker/Supabase CLI/Postgres on this PC; tests use an in-process Postgres (PGlite). A hosted Supabase branch needs account approval and cost. |
| B7 | SmartLife subscription expires 2026-12-19 | Business decision, not engineering. |
