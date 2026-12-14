# SmartLife recon map (functional inventory)

Taken 2026-12-14 for the replacement of SmartLife by the Alfarooque ERP. Functions and workflow only: no SmartLife
source code, assets or screen designs were copied. SmartLife stayed read-only.

## Scope

- App: SmartLife / SmartERP V3 (smarterp.top), the owner's own company account, web.
- Slice: everything the owner's account can open, with priority on the daily loop:
  quotation or order → sales invoice (paid or unpaid) → receipt → ledger → VAT → ZATCA, and
  purchase request → order → purchase invoice → payment → ledger.
- For: Alfarooque's own use. Not a product for sale.

## Sources

| Source | What it gave |
| --- | --- |
| SmartLife's own menu, read through the read-only connector (2026-12-14) | 188 screens in 25 menu groups, each with its address and permission key: `replica/smartlife-menu.json` |
| Owner's screenshots of 2026-12-14 | Sales and Purchases sidebars; Add Purchase Requisition as a full page (warehouse, reference, date, applicant, attachment, item rows, note; Submit / Reset / Cancel) |
| `SmartLife ScreenShots.pdf` (25 pages, 2026-12-09) | Row menus of the Sales and Purchases lists: `docs/smartlife-action-matrix.md` |
| Read-only reports already preserved | Documents, payments, vouchers, journal, chart, balances, ZATCA XML and QR: `docs/accounting-cutover-readiness.md` |

Not done in this pass: opening every one of the 188 screens in the browser. The menu gives the complete list of
screens; the fields of each create form are known only for the screens in the screenshots.

## Screens by menu group

Statistical Reports 44 · Accounting System 27 · System Settings 17 · Inventory 16 · Purchases 15 ·
Financial Reports 11 · Sales 10 · Sales representatives 6 · Credits (instalments) 5 · People 5 · POS 4 ·
ZID 4 · Salla 4 · Matjrah 4 · Coupons 2 · AI Reports 2 · Messages 2 · Templates 2 · Transfers 2 ·
AI Integration 1 · Smart Reports 1 · Import Wizard 1 · Offers 1 · Quotations 1 · Returns 1.

## Core flows

```
F01 Issue a sales invoice (paid or unpaid)
    Sales › Add Sales Invoice → customer, warehouse, items, discount, VAT → save → ZATCA clearance/reporting → print
    later: Add Payment on the invoice (cash/bank, partial or full) → receipt voucher → customer balance
F02 Correct a sale
    invoice row menu → Credit Note / Debit Note / Sale Return → ledger, VAT and stock reversed → ZATCA note
F03 Buy
    Purchase Requisition → Purchase Order → Receipt Order → Purchase Invoice   (or Add Direct Invoice)
    later: Add Payment → payment voucher → supplier balance
F04 Vouchers and journal
    Accounting › Receipt Vouchers / Receipts (payment vouchers) / Transfer Bonds / Journal entry
F05 Period reporting
    Trial balance → Income Statement → Financial Position → Cash Flow → Tax return
F06 Stock
    Products → Quantity Adjustments → Transfers → Stock Counts → stock exchange / supply orders
F07 Administration
    Users → Group Permissions → Warehouses, Tax Rates, Units, Categories → ZATCA Settings
```

## State of our ERP against it

`replica/features.csv` (one row per SmartLife screen) and `replica/parity.md` (score and build order).
Score on 2026-12-14: **34.7 / 100, 16 of 45 must-haves done.** Not a replacement yet.

Why production is drafts-only (read from the production database on 2026-12-14):
both posting switches are off, no posting account is mapped, no financial period and no opening balance exist,
no cutover date is set, 264 of 837 accounts have no type, and the ERP has no ZATCA production certificate.
The posting, payment, credit-note and return functions exist and pass their database tests; they wait for those approvals.

## What cannot be cloned

- SmartLife's ZATCA certificate and private key: our ERP must be onboarded with its own.
- SmartLife's stored attachments that its own server no longer serves (journal 2612).
- E-commerce connectors (ZID, Salla, Matjrah), POS, coupons, gift cards, AI reports: not used here; marked `skip`.

## Size

XL as one piece. Build order by must-have: master data (customers, suppliers, items) editable in our ERP →
standalone receipt and payment vouchers → purchase orders with conversion → manual journal entry on the new
ledger → receivable and payable ageing → cost centre on documents → quotation/order to invoice.
