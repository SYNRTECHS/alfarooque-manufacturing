# SmartLife → Accounting: action-by-action matrix

Evidence, in order of strength:

1. `SmartLife ScreenShots.pdf` (25 pages, captured 2026-12-09). Page images were extracted and read.
   - P22: Sales list with an open row menu.
   - P23: Purchases list with an open row menu.
   - P24: WhatsApp Cloud API settings.
   - P25: ZID settings.
2. Read-only SmartLife MCP, 2026-12-10: module settings (WhatsApp, ZATCA, Messages, ZID), ZATCA submission report, branch settings.
3. The Accounting code at HEAD and the isolated test stack (localhost:3150, af_accounting_test).

Permissions use Settings → Users & Permissions: View, Add, Edit, Delete, Post, Reverse, Payment, Print, Export. Administrators have every action. Every action is enforced on the server; the buttons only mirror it.

"Verified" means it was exercised against the isolated database, checking the document or database effect, not only the button.

## Sales Invoices (`/sales-invoices`, one entry)

| SmartLife label (P22) | Accounting equivalent | Permission | Verification |
|---|---|---|---|
| Sale Details | Detail page (native `/invoices/[id]`; imported opens its SmartLife detail with stored lines) | View | Verified earlier: native and imported details, including with SmartLife disconnected |
| Duplicate Sale | **Duplicate** on a native invoice: new draft dated today; same customer, lines, notes and payment terms | Add | **Verified (new).** One draft from two concurrent clicks; identical lines and totals; posted totals and journals unchanged; no key → 400; clerk with Add → 201 |
| View Payments | Payments section on the detail page; imported invoices show SmartLife's payment history once it is imported (Settings → Data import); the Payments page lists every payment row and voucher | View | Verified 2026-12-10: all 540 imported sales agree with their payment history to the halala |
| Add Payment | Record receipt (idempotent, overpayment refused) | Payment | Verified earlier: one payment from retried clicks; reconciles |
| Packing List | — | — | **Gap.** Warehouse/delivery document; belongs to Inventory, not Accounting |
| Add Delivery | — | — | **Gap.** Logistics; no delivery model in Accounting |
| Edit notes and attachments | **Edit note** on posted, paid or reversed invoices; Correct (party, due date, note) on imported invoices | Edit | **Verified (new).** Note saved, version +1, audited old/new; amounts, status and number unchanged; stale screen → 409; no Edit → 403. *Attachments:* gap, no file storage chosen |
| Debit note | **Debit note** on a posted invoice (free-text charge lines, ZATCA type 383) | Post | Verified (commit 9cdd02c): journal, VAT, status and register; SDK validation passed |
| Credit note | **Credit note / return** by line quantity, on unpaid, partly paid and fully paid invoices; whole-invoice reversal while unpaid | Reverse | Verified (commits 9cdd02c, ae5db7a): journal, VAT, stock return once per unit, customer credit when the invoice was paid |
| Sale Return | Line-level return through the credit note; on a paid invoice the customer credit is **refunded** (cash or bank) or **applied** to another open invoice of the same customer | Reverse / Payment | Verified (commit ae5db7a): 24/24 isolated checks incl. double click and racing refunds |
| Insurance refund | — | — | **Gap.** Retention/insurance refunds not modelled |
| List toolbar: status, warehouse filters; add; print; Excel; PDF | Search, status, source, in-totals, date, sort; New; Print; PDF; **Excel (new)** | View / Add / Export | Excel uses the same filtered rows as PDF. *Warehouse filter:* gap |
| Draft Sales Invoices | Status = Draft filter | View | Verified earlier |
| POS Sales toggle | — | — | Not applicable: Alfarooque does not run POS in Accounting |
| E-Invoicing (ZATCA) sidebar | ZATCA Phase 2 simulation (`/api/invoices/[id]/zatca-simulation`) | Export | Simulation only; see ZATCA milestones |

## Purchase Invoices (`/purchase-invoices`, one entry)

| SmartLife label (P23) | Accounting equivalent | Permission | Verification |
|---|---|---|---|
| Purchase Details | Detail page (native `/bills/[id]`; imported detail with stored lines) | View | Verified earlier |
| Print Invoice Details | Print / PDF | Print | Verified earlier (PDF 200 with SmartLife disconnected) |
| Edit | Edit while Draft; a posted bill is corrected by reversing it | Edit | Verified earlier (posted edit → 409 NOT_DRAFT) |
| Duplicate Purchase | **Duplicate** on a native bill (supplier, destination warehouse, lines, notes) | Add | **Verified (new):** same checks as sales; clerk with View only → 403 |
| View Payments / Add Payment | Payments section / Record payment | View / Payment | Verified earlier |
| Print Barcodes | — | — | **Gap.** Inventory labelling, not Accounting |
| Return Purchase | Line-level purchase return through the supplier credit note; a supplier credit on a paid bill is refunded to us or applied to another bill | Reverse / Payment | Verified (commits 9cdd02c, ae5db7a) |
| Create Stock Exchange Order | — | — | **Gap.** Inventory app |
| Create Sales Invoice | — | — | **Gap.** Purchase-to-sale conversion not built |
| Add Credit Note | Supplier credit note by line quantity; whole-bill reversal while unpaid | Reverse | Verified (commit 9cdd02c) |
| Add Debit Note | Supplier debit note (free-text charge lines) | Post | Verified (commit 9cdd02c) |
| Add earned discount | — | — | **Gap.** Settlement discount posting rule needed |
| Edit notes (implied by Edit) | **Edit note** on posted bills | Edit | **Verified (new)** |
| List toolbar: This Year, warehouse, invoice-type filters; Excel/PDF/Print | Date, status, source, in-totals filters; Print; PDF; **Excel (new)** | View / Export | Warehouse and invoice-type filters: gap |
| Draft Purchases | Status = Draft filter | View | Verified earlier |

## Integrations seen in SmartLife (P24, P25, sidebar) and their real state (MCP, 2026-12-10)

| SmartLife integration | State in SmartLife | Accounting |
|---|---|---|
| WhatsApp Cloud API | **Not configured** (`configured=0`): no token and phone number saved. The screen shows an empty Phone Number ID and "arshad" typed into the WABA field. Auto-send switches are on for Add Sale, POS sale and Add Purchase, but nothing can be sent. | Settings → Integrations → WhatsApp (see below) |
| E-Invoicing (ZATCA) | **Live in production.** Certificate stored, auto-send on. 2026 so far: 81 cleared, 90 reported, 1 rejected. Seller address fields are empty; the CSR location reads "جدة.حي الرياض.عبدالواحد بن جدير .23838" (no building number). | Simulation only; production issuance stays disabled |
| ZID store | Disconnected, not enabled; 0 syncs | Not applicable |
| Salla, Matjrah, AI Integration | Present in the menu; not inspected (no page evidence) | Not applicable to Accounting |
| Messages (SMS/e-mail) | E-mail via SendGrid, SMS via Twilio switched on (credentials withheld) | Accounting e-mail OTP uses its own provider (`lib/email.js`) |

## Still not built (as of 2026-12-10)

| SmartLife action | State | Why |
|---|---|---|
| Attachments | **Built** (commit b1cb956) | Files up to 4 MB on native and imported documents; SmartLife's own historical files could not be exported |
| Customer and supplier account statements | **Built** (commit b1cb956) | By documents and their payments, with print and Excel; closing balance equals the register |
| Insurance refund | Not built | No retention or insurance model; no posting rule was confirmed |
| Add earned discount | Not built | Settlement-discount posting rule not confirmed (SmartLife posts it to account 303) |
| Create Sales Invoice from a purchase | Not built | Convenience action; a sale is created from the Sales page |
| Stock Exchange Order | In Inventory | The Inventory app has Goods Issues, Goods Receipts, Transfers, Reservations and Stock Movements pages (code read 2026-12-10; not exercised in this pass). Accounting already posts the stock movement of its own sales, purchases and returns into the same stock tables, so it needs no further access |
| Print Barcodes | Partly in Inventory | Products carry a barcode field and the product page builds a code from it; label printing was not exercised |
| Packing List, Add Delivery | Not built in any app | No packing-list or delivery-note page exists in Inventory or Accounting. They are warehouse documents with no ledger effect |
| Warehouse and invoice-type list filters | Not built | |

## Other modules

The page-by-page comparison of the remaining modules is in `docs/accounting-native-migration.md` §2. Since then nothing in those modules has changed, except that the two document pages now carry the actions above.
