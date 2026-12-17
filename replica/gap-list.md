# SmartLife screen gap list

Date: 2026-12-17. Analysis only: no product code, database or SmartLife was touched; nothing was committed.

## Inputs and method

- SmartLife side: `replica/screens-structure/*.json` (182 captured screens, 6 skipped; structure only, no business data) and `replica/screens-structure/index.json`.
- Baseline: `replica/features.csv` and `replica/parity.md`. Every row below was re-judged from code; where this list differs from `features.csv`, this list follows the code (for example S086 Categories and S113 Brands exist in Inventory; S137 Stock Counts has no code; S148 assets page is retired).
- Our side: `apps/accounting` (pages under `app/(protected)`, routes under `app/api`, `components`, `lib`), `apps/inventory`, `apps/quotation`, `apps/crm`, `apps/projects`, and the SQL in `supabase/acc-schema-v05..v28` and `supabase/inv-schema-v01..v14`. `node_modules` and `.next*` were not read.
- Verification level: static code reading of pages, API routes and SQL functions. No build, test, HTTP call or database query was run for this list. "Implemented" therefore means the code path exists end to end; it does not prove production behaviour.
- Abbreviations: ACC = apps/accounting, INV = apps/inventory, QT = apps/quotation (QuotePro), PRJ = apps/projects. "Books" = ACC `/reports/books` (`/api/reports/books`, `lib/bookReportTables.js`).

### Status meaning

- **Implemented**: the screen's job works on a real backend (page, API route, SQL function or table). Minor extras that are not built are named in the notes.
- **Partial**: some of the screen exists on a real backend; the missing pieces are listed in the checklist section.
- **Missing**: no code for the screen's job.
- **Not applicable**: not needed by Alfarooque, with the reason.

### Production caveat for native accounting documents

Native sales invoices, purchase invoices, credit/debit notes, receipt and payment vouchers, expenses, transfers and journal entries are built, but posting is switched off in production until Accounting setup turns each switch on (`acc-schema-v28-posting-switches.sql`: needs posting accounts, cutover date and opening balance; sales also need ZATCA onboarding). Rows marked Implemented for these documents are code-complete, not live.

## Counts

| Status | Screens |
|---|---|
| Implemented | 35 |
| Partial | 52 |
| Missing | 70 |
| Not applicable | 25 |
| Total captured | 182 |

Skipped by the capture (not counted above): 6, see the last section. S186 is a second capture of S113 (Brands).

## Screen by screen

| ID | SmartLife path | Menu > screen | Our equivalent (page / API / SQL) | Status | Notes |
|---|---|---|---|---|---|
| S001 | `/zid/index` | ZID Integration > ZID Dashboard | none | Not applicable | ZID e-commerce connector; disconnected in SmartLife (0 syncs, docs/smartlife-action-matrix.md); no online store |
| S002 | `/ai_integration/index` | AI Integration > AI Integration | none | Not applicable | SmartLife product feature (AI client / AI credits), not business data |
| S003 | `/integration/settings/salla` | Salla integration > Settings | none | Not applicable | Salla e-commerce connector; not used |
| S004 | `/matjrah/index` | Matjrah Integration > Matjrah Dashboard | none | Not applicable | Matjrah e-commerce connector; not used |
| S005 | `/coupons/index` | Coupons > Coupons | none | Not applicable | retail promotion feature; not used by a B2B manufacturer (owner to confirm) |
| S006 | `/sales_representative/index` | Sales representatives > Sales representatives | none | Missing | no sales-representative master, commission rules or rep on documents |
| S007 | `/reportdesigner/index` | Smart Reports > Report Designer | none | Missing | no user-defined report builder |
| S008 | `/ai_reports/index` | AI Reports > AI Reports | none | Not applicable | SmartLife product feature (AI client / AI credits), not business data |
| S009 | `/zid/settings` | ZID Integration > Settings | none | Not applicable | ZID e-commerce connector; disconnected in SmartLife (0 syncs, docs/smartlife-action-matrix.md); no online store |
| S010 | `/accounting/index` | Accounting System > Chart of Accounts | ACC `/settings/accounting` Chart tab; `/api/settings/accounting/chart[/id]`; `acc_import_chart_from_source`, `acc_create_account`, `acc_update_account` | Implemented | admin only; the old `/chart-of-accounts` page and API are retired (middleware answers 410). No branch or per-account currency (single branch, SAR) |
| S012 | `/pos/sales` | POS > POS Sales | none | Not applicable | POS (cash register) module; not used by Alfarooque (owner to confirm) |
| S013 | `/integration/mapping/salla` | Salla integration > Entity mapping | none | Not applicable | Salla e-commerce connector; not used |
| S014 | `/matjrah/settings` | Matjrah Integration > Settings | none | Not applicable | Matjrah e-commerce connector; not used |
| S015 | `/newpos/canceled_sales` | POS > POS Cancelled Sales | none | Not applicable | POS (cash register) module; not used by Alfarooque (owner to confirm) |
| S016 | `/system_settings/index` | System Settings > System Settings | ACC `/settings` (`/api/settings`): company, VAT no., CR no., prefixes, default currency | Partial | see checklist |
| S017 | `/reports/taxreturn` | Statistical Reports > Tax return | ACC `/vat` (`/api/smartlife/vat`, `buildVatReport`); Books "VAT against the ledger" (`acc_report_vat_check`) | Partial | see checklist |
| S018 | `/offers/index` | Offers > Offers | none | Not applicable | retail promotion feature; not used by a B2B manufacturer (owner to confirm) |
| S019 | `/financial/optional` | Financial Reports > Optional Reports | ACC `/reports` (`/api/reports`: income statement, balance sheet, cash flow, VAT, inventory valuation, project costing) | Partial | see checklist |
| S020 | `/credits/dashboard` | Credits > Credits calendar | none | Missing | instalment calendar; instalments not built |
| S021 | `/messages/index` | Messages > Messages | none | Missing | bulk SMS/e-mail messages not built |
| S022 | `/financial/accounts_balances` | Financial Reports > Accounts Balances Report | ACC `/smartlife/account-balances` (stored SmartLife copy); Books trial balance (`acc_report_trial_balance`) | Partial | see checklist |
| S023 | `/ai_reports/usage` | AI Reports > AI Credits | none | Not applicable | SmartLife product feature (AI client / AI credits), not business data |
| S025 | `/accounting/accounts` | Accounting System > Accounts | Books general ledger by account (`acc_report_account_ledger`) with Excel/print; ACC `/smartlife/accounts` history | Implemented | multi-account statement printing in one run not built |
| S026 | `/products/index` | Inventory > List Products | INV `/products`, `/api/products`, `/api/products/[id]` (`inv_products`) | Partial | see checklist |
| S027 | `/sales/index` | Sales > List Sales | ACC `/sales-invoices` (`DocumentRegisterList`, `/api/invoices/register`); detail `/invoices/[id]` (`NativeDocumentDetail`); `acc_save_invoice`, `acc_post_invoice`, `acc_reverse_invoice`, `acc_record_payment`, `acc_issue_adjustment_note`, `acc_record_refund`, `acc_apply_credit` | Implemented | native + imported rows, filters, print, PDF, Excel, payments, notes, refund, duplicate, attachments, WhatsApp, ZATCA. Posting is switched off in production until Accounting setup turns it on (acc-schema-v28). Gaps tracked under S117 (deliveries), S150 (cost centres), S006 (sales reps) |
| S029 | `/quotes/index` | Quotations > List Quotation | QT `/quotations` (`qt_quotations`; approval, PDF, revise, duplicate, send, send-to-projects); PRJ `/sales-orders` links quotation to invoice | Partial | see checklist |
| S030 | `/returns/index` | Returns > Returns | credit note with "returned goods go back into stock" on the invoice detail (`acc_issue_adjustment_note`), refund (`acc_record_refund`) | Partial | see checklist |
| S032 | `/users/index` | People > List Users | ACC `/users`, `/api/admin/users[/id]` (`platform_users`, all six apps) | Implemented | sign-out of other users not checked |
| S033 | `/system_settings/customer_groups` | System Settings > Customer Groups | none | Missing | no customer group (discount %) master |
| S034 | `/purchases/add` | Purchases > Add external purchase order | INV `/purchase-orders` (`inv_save_purchase_order`) then ACC bill from PO (`acc_bill_from_purchase_order`, acc-schema-v26) | Partial | see checklist |
| S035 | `/pos/index` | POS > POS | none | Not applicable | POS (cash register) module; not used by Alfarooque (owner to confirm) |
| S036 | `/templates/index` | Templates > Templates | none | Missing | purpose not shown by the capture (buttons New/Import/Edit/Copy/Export, no fields); likely print/document templates; owner to confirm |
| S037 | `/reports/index` | Statistical Reports > Overview Chart | ACC `/dashboard` (`/api/dashboard/summary`, monthly trend charts) | Partial | see checklist |
| S038 | `/financial/costcenters` | Financial Reports > Cost Centers Report | Books "Cost centres" (`acc_report_cost_centers`); ACC `/smartlife/cost-centers` | Partial | see checklist |
| S039 | `/credits/credite` | Credits > Payment installments | none | Missing | payment instalments not built |
| S040 | `/messages/settings` | Messages > Settings | none | Missing | no SMS/e-mail provider settings (only OTP e-mail in `lib/email.js`) |
| S041 | `/sales_representative/report` | Sales representatives > Commission report | none | Missing | depends on S006 |
| S042 | `/coupons/coupons_report` | Coupons > Coupons Report | none | Not applicable | retail promotion feature; not used by a B2B manufacturer (owner to confirm) |
| S043 | `/sales_representative/view_map` | Sales representatives > Sales Representatives Sites | none | Missing | depends on S006; map of rep working addresses |
| S044 | `/sales_representative/sales_representatives_report` | Sales representatives > Sales Representatives Report | none | Missing | depends on S006 |
| S045 | `/users/users_logs` | People > User Logs | audit tables `acc_document_audit`, `acc_voucher_audit`, `acc_setup_audit`, acc-schema-v07 permission audit; QT `/audit` (`qt_audit_logs`) | Partial | see checklist |
| S046 | `/system_settings/zatca_settings` | System Settings > ZATCA Settings | ACC `/settings/integrations/zatca` (`/api/settings/integrations/zatca`, `lib/zatcaLifecycle.js`) | Partial | see checklist |
| S047 | `/purchases/add_direct` | Purchases > Add Direct Invoice | ACC `/purchase-invoices/new` (`DocumentEditor`; `acc_save_bill`, `acc_post_bill`; destination warehouse / expense / asset) | Partial | see checklist |
| S048 | `/reports/best_purchasing_products` | Statistical Reports > Best Purchasing Products | none | Missing | no item ranking by purchase quantity/value |
| S049 | `/accounting/dailymove` | Accounting System > Journal entry | ACC `/journal-entries` (`VoucherList` kind journal; `/api/journal-entries`; `acc_save_voucher`, `acc_post_voucher`, `acc_reverse_voucher`); attachments | Implemented | balanced lines, post, reverse, Excel. Not built: CSV line upload, bulk approve, copy. Cost centre does not reach the ledger (S150). Posting switched off in production until setup |
| S050 | `/accounting/recurring_dailymove` | Accounting System > Recurring Journal Entries | none | Missing | no recurring journal templates or scheduler |
| S051 | `/salla/index` | Salla integration > Salla orders center | none | Not applicable | Salla e-commerce connector; not used |
| S052 | `/matjrah/mapping` | Matjrah Integration > Entity Mapping | none | Not applicable | Matjrah e-commerce connector; not used |
| S053 | `/pos/settings` | POS > POS Settings | none | Not applicable | POS (cash register) module; not used by Alfarooque (owner to confirm) |
| S054 | `/system_settings/change_logo` | System Settings > Change Logo | none | Missing | logo is a static `public/logo.png`; no upload of logo or invoice stamp |
| S055 | `/reports/warehouse_stock` | Statistical Reports > Warehouse Stock Chart | INV `/reports` stock-by-warehouse chart (`/api/stats`) | Partial | see checklist |
| S057 | `/products/multiple_edit` | Inventory > Multiple product adjustment | none | Missing | no bulk price / tax edit of items |
| S058 | `/financial/cash_flow` | Financial Reports > Cash flow report | ACC `/smartlife/cash-flow`; Books "Cash flow statement" (`acc_report_cash_flow`) | Implemented | month columns not built (S019 group) |
| S059 | `/credits/debit` | Credits > Receivable installments | none | Missing | receivable instalments not built |
| S060 | `/purchases/purchase_requisitions` | Purchases > Purchase Requisitions | INV `/purchase-requests` (approve/reject, `inv_purchase_requests`); ACC `/purchase-requests` (convert to invoice); PRJ `/purchase-requests` | Implemented | single-request print and duplicate not checked |
| S061 | `/sales/debit_notes` | Sales > Debit Notes | debit note from the invoice detail (`acc_issue_adjustment_note`, note_type debit; ZATCA debit note in `lib/zatcaDocuments.js`) | Partial | see checklist |
| S062 | `/sales/credit_notes` | Sales > Credit Notes | credit note from the invoice detail (`acc_issue_adjustment_note`, note_type credit) | Partial | see checklist |
| S063 | `/zid/mapping` | ZID Integration > Entity Mapping | none | Not applicable | ZID e-commerce connector; disconnected in SmartLife (0 syncs, docs/smartlife-action-matrix.md); no online store |
| S064 | `/accounting/receipts` | Accounting System > Receipts | ACC `/payments` (payment vouchers; `VoucherList`; `/api/payments`; `acc_save_voucher`, `acc_allocate_voucher`, `acc_post_voucher`, `acc_reverse_voucher`) | Implemented | to a supplier with allocation and advance, or to accounts; print, PDF, attachments, Excel. SAR only (`acc_vouchers.currency` check). Posting switched off in production until setup |
| S065 | `/products/posindex` | Inventory > Added from POS | none | Not applicable | POS (cash register) module; not used by Alfarooque (owner to confirm) |
| S066 | `/transfers/index` | Transfers > List Transfers | INV `/transfers` (`inv_post_transfer`, both legs in one transaction) | Implemented | no in-transit status (Pending/Sent) or receipt step (S182) |
| S067 | `/billers/index` | People > List Billers | none | Not applicable | billers are POS cashier/seller profiles; the single seller is set in Settings (company, seller address acc-schema-v09) |
| S068 | `/financial/production_costs` | Financial Reports > Sales Costs Report | none | Missing | monthly cost-of-sales report not built (data exists in the ledger) |
| S069 | `/credits/alerts` | Credits > Installments due | none | Missing | instalments not built |
| S070 | `/purchases/purchase_orders` | Purchases > Purchase Orders | INV `/purchase-orders` (`inv_save_purchase_order`, receiving status, list print/Excel); ACC bill from PO | Implemented | single PO printout and send to supplier (e-mail/WhatsApp) not found |
| S071 | `/system_settings/custom_fields` | System Settings > Custom Fields | none | Missing | no custom fields |
| S072 | `/accounting/all_bonds` | Accounting System > All Bonds | ACC `/receipts`, `/payments`, `/banking/transfers` (separate lists); `/smartlife/payments` history | Partial | see checklist |
| S073 | `/accounting/catch_receipts` | Accounting System > Receipt Vouchers | ACC `/receipts` (receipt vouchers; `/api/receipts`; allocation to several documents, advance, accounts) | Implemented | print, PDF, attachments, reverse, Excel. Posting switched off in production until setup |
| S074 | `/purchases/external_receipt_orders` | Purchases > External Purchases Receipt Orders | INV `/goods-receipts` (PO optional in `inv_post_goods_receipt`) | Partial | see checklist |
| S075 | `/transfers/transfer_by_csv` | Transfers > Add Transfer by CSV | none | Missing | no CSV transfer import |
| S076 | `/system_settings/price_groups` | System Settings > Price Groups | none | Missing | no price groups |
| S077 | `/financial/expense_report` | Financial Reports > Expense Report | ACC `/expenses` (Excel); Books general ledger | Partial | see checklist |
| S078 | `/credits/settings` | Credits > Credits settings | none | Missing | instalments not built |
| S079 | `/purchases/receipt_orders` | Purchases > Receipt orders | INV `/goods-receipts` (`inv_post_goods_receipt`, `inv_delete_goods_receipt` with cost reversal, inv-schema-v13) | Implemented | no journal entry from Inventory (RG14) |
| S080 | `/sales_representative/products_report` | Sales representatives > Items Commission Report | none | Missing | depends on S006 |
| S081 | `/reports/best_selling_products` | Statistical Reports > Best Selling Products | none | Missing | no item ranking by sales |
| S082 | `/products/combo_products` | Inventory > Combo Products | none | Missing | no combo/kit items; see BOM (S083) |
| S083 | `/products/industrial_products` | Inventory > Manufactured Products | none | Missing | no bill of materials for inventory items. QuotePro catalogue cost lines are quote costing only |
| S084 | `/purchases/index` | Purchases > List Purchases | ACC `/purchase-invoices` (`/api/bills/register`; detail `/bills/[id]`) | Implemented | native + imported, filters, print, PDF, Excel, payments, notes, attachments. No purchase-type filter |
| S085 | `/customers/index` | People > List Customers | ACC `/customers`, `/customers/[id]` (`PartyMasterList/Form`, `/api/customers`; `public.customers` shared with QuotePro and Projects) | Partial | see checklist |
| S086 | `/system_settings/categories` | System Settings > Categories | INV `/categories` (`/api/categories`, `/api/subcategories`) | Implemented | no category code, image, import or Excel |
| S087 | `/financial/customer_supplier_report` | Financial Reports > Customer and Supplier Report | ACC `/smartlife/customers/statement`, `/smartlife/suppliers/statement` (`lib/partyStatement*.js`, print, Excel) | Implemented | month-column grid layout not built |
| S088 | `/accounting/transfer_bonds` | Accounting System > Transfer Bonds | ACC `/banking/transfers` (`/api/banking/transfers`; kind transfer) | Implemented | print, PDF, attachments, reverse. Posting switched off until setup |
| S089 | `/sales_representative/settings` | Sales representatives > Commission settings | none | Missing | depends on S006 |
| S090 | `/products/pricing_in_other_units` | Inventory > Pricing in Other Units | none | Missing | units have no conversion (S102) |
| S091 | `/products/product_variants` | Inventory > Product Variants | none | Missing | no item variants |
| S092 | `/accounting/products_balances` | Accounting System > Products Balances | ACC `/smartlife/product-balances` (stored SmartLife summary); Books "Inventory value" (`acc_report_inventory`); INV `/stock` | Partial | see checklist |
| S093 | `/purchases/purchase_by_csv` | Purchases > Add Purchase by CSV | none | Missing | no CSV purchase import |
| S094 | `/reports/quantity_alerts` | Statistical Reports > Product Quantity Alerts | INV `/reports` "Low Stock Report" and `/api/alerts` (`min_stock_qty`) | Implemented | alert level is per item, not per warehouse |
| S095 | `/system_settings/expense_categories` | System Settings > Expense Categories | none | Missing | expenses post to chart accounts directly; no category master |
| S096 | `/financial/ages_debt_suppliers` | Financial Reports > Ages of supplier debts | ACC `/smartlife/suppliers/ageing`; Books "Payables aging" (`acc_report_aging`) | Implemented |  |
| S097 | `/sales/stock_exchange_orders` | Sales > Stock exchange orders | PRJ `/sales-orders` reserve, deliver, invoice (`so_transition`, `inv_create_reservation`, `inv_settle_reservation`) | Partial | see checklist |
| S098 | `/reports/stock_exchange_orders_reports` | Statistical Reports > Stock Exchange Orders Report | INV `/goods-issues` list (print, Excel) | Partial | see checklist |
| S099 | `/accounting/customers_balances` | Accounting System > Customers Balances | ACC customer statements and ageing (`/smartlife/customers/statement`, `/smartlife/customers/ageing`, Books aging) | Implemented |  |
| S101 | `/suppliers/index` | People > List Suppliers | ACC `/suppliers`, `/suppliers/[id]` (`qt_suppliers`) | Partial | see checklist |
| S102 | `/system_settings/units` | System Settings > Units | INV `/units` (`inv_units`: name, symbol) | Partial | see checklist |
| S103 | `/reports/register` | Statistical Reports > Register Report | none | Not applicable | POS (cash register) module; not used by Alfarooque (owner to confirm) (cash register report) |
| S104 | `/sales/recurring_invoices` | Sales > Recurring Invoices | none | Missing | no recurring invoices |
| S105 | `/financial/purchases_invoice_debts` | Financial Reports > Purchase Invoice Debts | Books "Payables aging" open documents (days overdue) | Implemented |  |
| S106 | `/purchases/purchases_expenses` | Purchases > Purchases expenses | none | Missing | no landed-cost allocation on purchases |
| S107 | `/reports/stagnant_products` | Statistical Reports > Stagnant Products | none | Missing | no slow-moving item report |
| S108 | `/accounting/suppliers_balances` | Accounting System > Suppliers Balances | ACC supplier statements and ageing | Implemented |  |
| S109 | `/products/print_barcodes` | Inventory > Print Barcode/Label | INV `/products` "print label" modal | Partial | see checklist |
| S110 | `/sales/sale_by_csv` | Sales > Add Sale by CSV | none | Missing | no CSV sales import |
| S111 | `/purchases/return_purchase_globally` | Purchases > Return purchase globally | none | Missing | supplier notes need the original bill (`acc_adjustment_notes.bill_id`) |
| S112 | `/reports/expiry_alerts` | Statistical Reports > Product Expiry Alerts | none | Not applicable | no expiry-dated stock (wood/steel/aluminium); owner to confirm |
| S113 | `/products/brands` | Inventory > Brands | INV `/brands`, `/brands/new`, `/brands/[id]` (`/api/brands`) | Implemented |  |
| S114 | `/financial/ages_debt_customers` | Financial Reports > Ages of customers debts | ACC `/smartlife/customers/ageing`; Books "Receivables aging" | Implemented |  |
| S115 | `/accounting/trial_balance` | Accounting System > Trial balance | ACC `/smartlife/trial-balance`; Books "Trial balance" (`acc_report_trial_balance`, native + combined) | Implemented |  |
| S116 | `/reports/excise_tax_report` | Statistical Reports > Excise Tax Report | none | Not applicable | excise tax applies to excise goods (tobacco, sweetened/energy drinks); not produced here |
| S117 | `/sales/deliveries` | Sales > Deliveries | none | Missing | no delivery note (delivered by, received by, address); the sales-order "deliver" step moves stock only |
| S118 | `/purchases/expenses` | Purchases > List Expenses | ACC `/expenses`, `/expenses/new` (`ExpenseEditor`; `/api/expenses`; tax codes, input VAT with supplier details) | Implemented | print, attachments, Excel. Not built: multiple expenses at once, CSV import, recurring (S124). Posting switched off until setup |
| S119 | `/reports/products` | Statistical Reports > Products Report | none | Missing | no item purchased/sold/profit/stock report |
| S120 | `/system_settings/variants` | System Settings > Variants | none | Missing | depends on S091 |
| S121 | `/financial/sales_invoice_debts` | Financial Reports > Sales Invoice Debts | Books "Receivables aging" open documents (days overdue) | Implemented |  |
| S122 | `/products/stock_exchange_orders` | Inventory > Stock exchange orders | INV `/goods-issues` (`inv_post_goods_issue`; reference project/department/sales_order/other) | Partial | see checklist |
| S123 | `/sales/zatca_e_invoicing` | Sales > E-Invoicing (ZATCA) | invoice ZATCA status (`/api/invoices/[id]/zatca`, `/zatca/status`); submissions (`/api/settings/integrations/zatca/submissions[/id/xml]`); queue (`/api/cron/zatca-queue`); SmartLife XML/QR kept | Partial | see checklist |
| S124 | `/purchases/recurring_expenses` | Purchases > Recurring Expenses | none | Missing | no recurring expenses |
| S125 | `/accounting/income_statement` | Accounting System > Income Statement | ACC `/smartlife/income-statement`; Books "Income statement and financial position" | Implemented | previous-year comparison and cost-centre filter not built |
| S126 | `/sales/gift_cards` | Sales > Gift Cards | none | Not applicable | retail promotion feature; not used by a B2B manufacturer (owner to confirm) (gift cards) |
| S127 | `/system_settings/tax_rates` | System Settings > Tax Rates | ACC `/settings/accounting` Tax codes (`acc_save_tax_code`, `acc_tax_codes`) | Partial | see checklist |
| S128 | `/reports/sales_products` | Statistical Reports > Sales Products | none | Missing | no line-level sales report |
| S129 | `/products/stock_supply_orders` | Inventory > Stock supply orders | INV `/goods-receipts` without a PO | Partial | see checklist |
| S130 | `/reports/sales_raw_products` | Statistical Reports > Raw Products Sales | none | Missing | depends on BOM (S083) |
| S131 | `/purchases/received_quantities` | Purchases > Received Quantities | INV PO receiving status; `/goods-receipts` | Partial | see checklist |
| S132 | `/accounting/financial_center` | Accounting System > Financial Position | ACC `/smartlife/financial-position`; Books statements | Partial | see checklist |
| S133 | `/products/quantity_adjustments` | Inventory > Quantity Adjustments | INV `/stock` "Adjust" (`inv_post_adjustment`, `inv_stock_adjustments`) | Partial | see checklist |
| S134 | `/system_settings/warehouses` | System Settings > Warehouses | INV `/warehouses`, `/locations` (`/api/warehouses`, `/api/locations`) | Implemented |  |
| S135 | `/reports/transfers_products` | Statistical Reports > Product Transfers | INV `/transfers` list (print, Excel) | Partial | see checklist |
| S136 | `/purchases/credit_notes` | Purchases > Credit Notes | supplier credit note from the bill detail (`acc_issue_adjustment_note`) | Partial | see checklist |
| S137 | `/products/stock_counts` | Inventory > Stock Counts | none | Missing | no stock count; `lib/invTestkit.js` names it as a pending migration |
| S138 | `/system_settings/user_groups` | System Settings > Group Permissions | ACC `/settings/permissions`, `/users/roles/[role]` (`app_permissions`, `lib/permissionMatrix.js`, enforced server-side by `requireAction`) | Implemented |  |
| S139 | `/reports/purchases_products` | Statistical Reports > Purchases products | none | Missing | no line-level purchases report |
| S140 | `/accounting/budgets` | Accounting System > Budgets | none | Missing | no budgets |
| S141 | `/purchases/debit_notes` | Purchases > Debit Notes | supplier debit note from the bill detail (`acc_issue_adjustment_note`) | Partial | see checklist |
| S142 | `/system_settings/email_templates` | System Settings > Email Templates | none | Missing | no editable e-mail templates |
| S143 | `/accounting/cash_flow_statement` | Accounting System > Cash Flow Statement | ACC `/smartlife/cash-flow`; Books cash flow | Implemented |  |
| S144 | `/accounting/cost_centers_details` | Accounting System > Detailed Cost Centers | Books "Cost centres" lines (`acc_report_cost_center_lines`) | Partial | see checklist |
| S145 | `/accounting/distributing_profits_losses` | Accounting System > Profit and Loss Distribution | none | Missing | no profit distribution to partners |
| S146 | `/products/add_adjustment_industrial` | Inventory > Add adjustment industrial | none | Missing | depends on BOM (S083) |
| S147 | `/reports/adjustments` | Statistical Reports > Adjustments Report | INV `/stock-movements` (`movement_type` filter) | Partial | see checklist |
| S148 | `/accounting/assets` | Accounting System > Depreciation of Assets | ACC `/assets` exists but is retired (middleware redirects; `/api/assets` answers 410) | Missing | tables `acc_assets`, `acc_asset_depreciation` exist (inv-schema-v04); bills can be coded to destination asset; no register, depreciation run or posting |
| S149 | `/reports/categories` | Statistical Reports > Categories Report | none | Missing | no category sales/purchase/profit report |
| S150 | `/accounting/cost_centers` | Accounting System > Cost Centers | ACC `/smartlife/cost-centers` (SmartLife copy) | Partial | see checklist |
| S151 | `/reports/brands` | Statistical Reports > Brands Report | none | Missing | no brand sales/purchase/profit report |
| S152 | `/reports/daily_sales` | Statistical Reports > Daily Sales | none | Missing | no daily sales calendar |
| S153 | `/reports/monthly_sales` | Statistical Reports > Monthly Sales | none | Missing | no monthly sales calendar (dashboard trend only) |
| S154 | `/accounting/partners_current` | Accounting System > Partners' Current Accounts | none | Missing | no partners current accounts |
| S155 | `/reports/daily_expenses` | Statistical Reports > Daily Expenses | none | Missing | no daily expenses calendar |
| S156 | `/reports/sales` | Statistical Reports > Sales Report | ACC `/sales-invoices` register (filters, Excel, PDF) | Partial | see checklist |
| S157 | `/accounting/cheque_books` | Accounting System > Cheque Books Management | none | Missing | no cheque books |
| S158 | `/system_settings/whatsapp_settings` | System Settings > WhatsApp Cloud API Settings | ACC `/settings/integrations` WhatsApp (`/api/settings/integrations/whatsapp`, `/api/webhooks/whatsapp`, `lib/whatsapp.js`) | Implemented | automatic send rules per document type not checked |
| S159 | `/reports/monthly_expenses` | Statistical Reports > Monthly Expenses | none | Missing | no monthly expenses calendar |
| S160 | `/reports/payments` | Statistical Reports > Payments Report | ACC `/smartlife/payments` history; Books payments (`acc_report_payments`); voucher lists | Implemented |  |
| S161 | `/accounting/paid_cheques` | Accounting System > Paid Cheques | none | Missing | no issued (paid) cheques |
| S162 | `/whatsapp/templates` | System Settings > WhatsApp Templates | send from the invoice (`/api/invoices/[id]/whatsapp`) | Partial | see checklist |
| S163 | `/accounting/received_cheques` | Accounting System > Received Cheques | none | Missing | no received cheques / cheques under collection |
| S164 | `/accounting/payments_methods` | Accounting System > Payments methods | cash and bank accounts: ACC `/banking`, Accounting setup Money accounts (`acc_save_money_account`, `acc_money_account_balances`) | Implemented | no card-commission account or per-cashier limits |
| S165 | `/reports/daily_purchases` | Statistical Reports > Daily Purchases | none | Missing | no daily purchases calendar |
| S166 | `/accounting/currencies` | Accounting System > Currencies | none | Missing | no currency master or rates; vouchers are SAR only (`acc_vouchers.currency` check) |
| S167 | `/reports/monthly_purchases` | Statistical Reports > Monthly Purchases | none | Missing | no monthly purchases calendar |
| S168 | `/reports/purchases` | Statistical Reports > Purchases Report | ACC `/purchase-invoices` register (filters, Excel, PDF) | Partial | see checklist |
| S169 | `/accounting/settings` | Accounting System > Accounting settings | ACC `/settings/accounting` (posting accounts, periods, opening balance, tax codes, cutover, posting switches, money accounts) | Partial | see checklist |
| S170 | `/reports/expenses` | Statistical Reports > Expenses Report | ACC `/expenses` list (search, status, dates, Excel) | Partial | see checklist |
| S171 | `/reports/customers` | Statistical Reports > Customers Report | customer statements and ageing | Partial | see checklist |
| S172 | `/reports/suppliers` | Statistical Reports > Suppliers Report | supplier statements and ageing | Partial | see checklist |
| S173 | `/reports/inactive_customers` | Statistical Reports > Inactive Customers | none | Missing | no inactive-customer report |
| S174 | `/reports/users` | Statistical Reports > Staff Report | ACC `/users` | Partial | see checklist |
| S175 | `/reports/stock_count_reports` | Statistical Reports > Stock Count Report | none | Missing | depends on S137 |
| S176 | `/reports/stock_movement` | Statistical Reports > Stock Movement Report | INV `/stock-movements` (movement log, print, Excel) | Partial | see checklist |
| S177 | `/reports/stock_transfer` | Statistical Reports > Stock Transfer Report | INV `/transfers` list (print, Excel) | Partial | see checklist |
| S178 | `/reports/stock_exchange` | Statistical Reports > Stock Exchange Report | INV `/stock-movements` (`movement_type` filter) | Partial | see checklist |
| S179 | `/reports/raw_materials_report` | Statistical Reports > Raw Materials Linked to Assembly/Manufacturing Products | none | Missing | depends on BOM (S083) |
| S180 | `/reports/statistical_total_profits` | Statistical Reports > Statistical Total Profits | none | Missing | no profit by warehouse/item/customer/category/rep |
| S181 | `/reports/group_product_prices_report` | Statistical Reports > Group Product Prices Report | none | Missing | depends on S076 |
| S182 | `/reports/stock_receipt` | Statistical Reports > Stock Transfers Receipt Report | none | Missing | transfers post both legs at once; no in-transit receipt to report |
| S183 | `/reports/stock_supply_orders_reports` | Statistical Reports > Stock Supply Orders Report | INV `/goods-receipts` list (print, Excel) | Partial | see checklist |
| S184 | `/reports/payments_by_method` | Statistical Reports > Payments by Method | none | Missing | no totals by payment method / money account |
| S185 | `/reports/quotes_report` | Statistical Reports > Quotations Report | QT `/reports` "quotation-register" (`/api/reports/[slug]`) | Implemented |  |
| S186 | `/products/brands` | Inventory > Brands | INV `/brands` (same screen as S113, captured twice) | Implemented |  |
| S187 | `/system_settings/returns_causes` | System Settings > Return Reasons | none | Missing | credit notes take a free-text reason only |
| S188 | `/sales/add` | Sales > Add Sales Invoice | ACC `/sales-invoices/new` (`DocumentEditor`; `acc_save_invoice`, `acc_post_invoice`) | Partial | see checklist |

## Partial screens: missing pieces

### S016 System Settings > System Settings (`/system_settings/index`)

Ours: ACC `/settings` (`/api/settings`): company, VAT no., CR no., prefixes, default currency

- [ ] tax mode (product tax / order tax / both)
- [ ] lock editing after N days
- [ ] cost centre required on expenses
- [ ] number sequence per warehouse
- [ ] date format, rows per page, week start
- [ ] sales, purchase and delivery default settings tabs

### S017 Statistical Reports > Tax return (`/reports/taxreturn`)

Ours: ACC `/vat` (`/api/smartlife/vat`, `buildVatReport`); Books "VAT against the ledger" (`acc_report_vat_check`)

- [ ] official VAT return form boxes (standard-rated, zero-rated, exports, exempt, purchases, imports, adjustments, net due)
- [ ] quarter / month navigation with warehouse filter
- [ ] drill-down from a box to its documents
- [ ] Excel export (page has print/PDF only)

### S019 Financial Reports > Optional Reports (`/financial/optional`)

Ours: ACC `/reports` (`/api/reports`: income statement, balance sheet, cash flow, VAT, inventory valuation, project costing)

- [ ] per-account month, quarter and half-year columns
- [ ] account level and parent-account roll-up
- [ ] cost-centre filter
- [ ] Excel export (page has PDF/print only)

### S022 Financial Reports > Accounts Balances Report (`/financial/accounts_balances`)

Ours: ACC `/smartlife/account-balances` (stored SmartLife copy); Books trial balance (`acc_report_trial_balance`)

- [ ] month, quarter and half-year columns on native ledger data
- [ ] cost-centre filter
- [ ] after cutover the SmartLife copy does not include native postings

### S026 Inventory > List Products (`/products/index`)

Ours: INV `/products`, `/api/products`, `/api/products/[id]` (`inv_products`)

- [ ] tax rate and tax method per item
- [ ] item type (standard, service, manufactured)
- [ ] sale and purchase unit with conversion (S102)
- [ ] minimum and maximum sale price
- [ ] gallery images and custom fields
- [ ] bulk activate/deactivate and price update
- [ ] opening quantity entry
- [ ] item detail tabs: sales, purchases, transfers (only `/api/products/purchase-history` exists)

### S029 Quotations > List Quotation (`/quotes/index`)

Ours: QT `/quotations` (`qt_quotations`; approval, PDF, revise, duplicate, send, send-to-projects); PRJ `/sales-orders` links quotation to invoice

- [ ] create a sales invoice from an accepted quotation inside Accounting (today only through a Projects sales order)
- [ ] create a purchase from a quotation (low)
- [ ] Excel export of a single quotation

### S030 Returns > Returns (`/returns/index`)

Ours: credit note with "returned goods go back into stock" on the invoice detail (`acc_issue_adjustment_note`), refund (`acc_record_refund`)

- [ ] return against an invoice issued in SmartLife before cutover (notes require `acc_invoices.id`)
- [ ] returns register with filters and export
- [ ] return reason per line (S187)
- [ ] production posting switch on (owner, after setup and ZATCA onboarding)

### S034 Purchases > Add external purchase order (`/purchases/add`)

Ours: INV `/purchase-orders` (`inv_save_purchase_order`) then ACC bill from PO (`acc_bill_from_purchase_order`, acc-schema-v26)

- [ ] purchase type (external / internal / direct) not modelled
- [ ] shipping cost and who bears it
- [ ] header discount distributed to lines
- [ ] cost-centre split
- [ ] payment at order time

### S037 Statistical Reports > Overview Chart (`/reports/index`)

Ours: ACC `/dashboard` (`/api/dashboard/summary`, monthly trend charts)

- [ ] warehouse filter
- [ ] one overview of sales, purchases and expenses by month (dashboard scope not verified in detail)

### S038 Financial Reports > Cost Centers Report (`/financial/costcenters`)

Ours: Books "Cost centres" (`acc_report_cost_centers`); ACC `/smartlife/cost-centers`

- [ ] native ledger lines carry no cost centre, so only imported SmartLife lines are reported
- [ ] month columns

### S045 People > User Logs (`/users/users_logs`)

Ours: audit tables `acc_document_audit`, `acc_voucher_audit`, `acc_setup_audit`, acc-schema-v07 permission audit; QT `/audit` (`qt_audit_logs`)

- [ ] one user-activity screen in Accounting (filters: date, action, document type, user)
- [ ] operation details view
- [ ] Excel/PDF export

### S046 System Settings > ZATCA Settings (`/system_settings/zatca_settings`)

Ours: ACC `/settings/integrations/zatca` (`/api/settings/integrations/zatca`, `lib/zatcaLifecycle.js`)

- [ ] production CSID: BLOCKED, owner action (OTP from the Fatoora portal)
- [ ] certificate renewal run end to end (not verified)
- [ ] more than one EGS unit / device

### S047 Purchases > Add Direct Invoice (`/purchases/add_direct`)

Ours: ACC `/purchase-invoices/new` (`DocumentEditor`; `acc_save_bill`, `acc_post_bill`; destination warehouse / expense / asset)

- [ ] shipping amount and bearer
- [ ] header discount distributed to lines
- [ ] cost centre per line (S150)
- [ ] pay at save
- [ ] landed costs (S106)
- [ ] production posting switch on

### S055 Statistical Reports > Warehouse Stock Chart (`/reports/warehouse_stock`)

Ours: INV `/reports` stock-by-warehouse chart (`/api/stats`)

- [ ] period filter
- [ ] stock value curve over time

### S061 Sales > Debit Notes (`/sales/debit_notes`)

Ours: debit note from the invoice detail (`acc_issue_adjustment_note`, note_type debit; ZATCA debit note in `lib/zatcaDocuments.js`)

- [ ] debit-notes register (list, filters, Excel/PDF, attachment column)
- [ ] production posting switch on

### S062 Sales > Credit Notes (`/sales/credit_notes`)

Ours: credit note from the invoice detail (`acc_issue_adjustment_note`, note_type credit)

- [ ] credit-notes register (list, filters, Excel/PDF, attachment column)
- [ ] production posting switch on

### S072 Accounting System > All Bonds (`/accounting/all_bonds`)

Ours: ACC `/receipts`, `/payments`, `/banking/transfers` (separate lists); `/smartlife/payments` history

- [ ] one combined voucher register (receipt, payment, transfer) with a type filter
- [ ] print/PDF/Excel of the combined list

### S074 Purchases > External Purchases Receipt Orders (`/purchases/external_receipt_orders`)

Ours: INV `/goods-receipts` (PO optional in `inv_post_goods_receipt`)

- [ ] link of a receipt to an "external purchase" (S034)
- [ ] journal entry on receipt (RG14)

### S077 Financial Reports > Expense Report (`/financial/expense_report`)

Ours: ACC `/expenses` (Excel); Books general ledger

- [ ] expense accounts by month columns
- [ ] hide empty columns, parent roll-up

### S085 People > List Customers (`/customers/index`)

Ours: ACC `/customers`, `/customers/[id]` (`PartyMasterList/Form`, `/api/customers`; `public.customers` shared with QuotePro and Projects)

- [ ] balance column
- [ ] credit (debit) limit checked when invoicing
- [ ] national address on the master (building no., street, district, postal code; today only on invoice buyer fields, acc-schema-v11)
- [ ] attachments
- [ ] Excel/PDF of the list
- [ ] CSV import and bulk edit
- [ ] customer group, price group, sales rep (S033, S076, S006)

### S092 Accounting System > Products Balances (`/accounting/products_balances`)

Ours: ACC `/smartlife/product-balances` (stored SmartLife summary); Books "Inventory value" (`acc_report_inventory`); INV `/stock`

- [ ] native per-item period movement (opening, in, out, closing)
- [ ] average and last purchase cost
- [ ] selling value
- [ ] movement-type and brand filters
- [ ] stored SmartLife summary is the first 100 rows only (docs/smartlife-source-inventory.md)

### S097 Sales > Stock exchange orders (`/sales/stock_exchange_orders`)

Ours: PRJ `/sales-orders` reserve, deliver, invoice (`so_transition`, `inv_create_reservation`, `inv_settle_reservation`)

- [ ] printable issue/delivery document from the sale
- [ ] start from an Accounting sales invoice (orders are created in Projects)

### S098 Statistical Reports > Stock Exchange Orders Report (`/reports/stock_exchange_orders_reports`)

Ours: INV `/goods-issues` list (print, Excel)

- [ ] line-level report: item, unit cost, total, recipient, cost centre, date range

### S101 People > List Suppliers (`/suppliers/index`)

Ours: ACC `/suppliers`, `/suppliers/[id]` (`qt_suppliers`)

- [ ] balance column
- [ ] national address on the master
- [ ] attachments
- [ ] Excel/PDF of the list
- [ ] CSV import

### S102 System Settings > Units (`/system_settings/units`)

Ours: INV `/units` (`inv_units`: name, symbol)

- [ ] base unit, operator and conversion value
- [ ] unit import

### S109 Inventory > Print Barcode/Label (`/products/print_barcodes`)

Ours: INV `/products` "print label" modal

- [ ] label sheet layouts (labels per sheet, continuous)
- [ ] several items in one print run
- [ ] field selection (price, VAT-inclusive price, unit)

### S122 Inventory > Stock exchange orders (`/products/stock_exchange_orders`)

Ours: INV `/goods-issues` (`inv_post_goods_issue`; reference project/department/sales_order/other)

- [ ] journal entry for the issue (inv-schema-v13 calls no acc_* function)
- [ ] cost centre and expense/WIP account
- [ ] single-issue print

### S123 Sales > E-Invoicing (ZATCA) (`/sales/zatca_e_invoicing`)

Ours: invoice ZATCA status (`/api/invoices/[id]/zatca`, `/zatca/status`); submissions (`/api/settings/integrations/zatca/submissions[/id/xml]`); queue (`/api/cron/zatca-queue`); SmartLife XML/QR kept

- [ ] production clearance/reporting (no production CSID, see S046)
- [ ] "not cleared" filter and bulk send from a list (not verified)

### S127 System Settings > Tax Rates (`/system_settings/tax_rates`)

Ours: ACC `/settings/accounting` Tax codes (`acc_save_tax_code`, `acc_tax_codes`)

- [ ] ZATCA exemption reason code and text per tax code (`lib/zatcaPhase2.js` flags BR-KSA-69 as "not stored")

### S129 Inventory > Stock supply orders (`/products/stock_supply_orders`)

Ours: INV `/goods-receipts` without a PO

- [ ] journal entry for stock received without a bill
- [ ] recipient, cost centre and account fields

### S131 Purchases > Received Quantities (`/purchases/received_quantities`)

Ours: INV PO receiving status; `/goods-receipts`

- [ ] per-line received-quantities report with source document and date range

### S132 Accounting System > Financial Position (`/accounting/financial_center`)

Ours: ACC `/smartlife/financial-position`; Books statements

- [ ] year comparison
- [ ] year-end closing entry (periods close with `acc_close_period`; no P&L-to-equity closing entry)

### S133 Inventory > Quantity Adjustments (`/products/quantity_adjustments`)

Ours: INV `/stock` "Adjust" (`inv_post_adjustment`, `inv_stock_adjustments`)

- [ ] adjustments list page
- [ ] CSV adjustment
- [ ] journal entry (stock gain/loss)
- [ ] attachment

### S135 Statistical Reports > Product Transfers (`/reports/transfers_products`)

Ours: INV `/transfers` list (print, Excel)

- [ ] line-level transfer report with unit cost and totals

### S136 Purchases > Credit Notes (`/purchases/credit_notes`)

Ours: supplier credit note from the bill detail (`acc_issue_adjustment_note`)

- [ ] supplier credit-notes register (list, filters, Excel/PDF)
- [ ] production posting switch on

### S141 Purchases > Debit Notes (`/purchases/debit_notes`)

Ours: supplier debit note from the bill detail (`acc_issue_adjustment_note`)

- [ ] supplier debit-notes register (list, filters, Excel/PDF)
- [ ] production posting switch on

### S144 Accounting System > Detailed Cost Centers (`/accounting/cost_centers_details`)

Ours: Books "Cost centres" lines (`acc_report_cost_center_lines`)

- [ ] native lines carry no cost centre (S150)

### S147 Statistical Reports > Adjustments Report (`/reports/adjustments`)

Ours: INV `/stock-movements` (`movement_type` filter)

- [ ] adjustments report with date range and warehouse
- [ ] export of the full period (the API returns at most 200 rows per call)

### S150 Accounting System > Cost Centers (`/accounting/cost_centers`)

Ours: ACC `/smartlife/cost-centers` (SmartLife copy)

- [ ] native cost-centre master (`acc_cost_centers` exists from inv-schema-v04 but the app does not use it)
- [ ] cost centre on invoice, bill, expense and journal lines that reaches `acc_journal_lines` (today only `acc_voucher_lines.cost_center_id` is stored)
- [ ] tree view and balances

### S156 Statistical Reports > Sales Report (`/reports/sales`)

Ours: ACC `/sales-invoices` register (filters, Excel, PDF)

- [ ] cost, profit and margin columns
- [ ] payment method, sales rep and cost-centre filters

### S162 System Settings > WhatsApp Templates (`/whatsapp/templates`)

Ours: send from the invoice (`/api/invoices/[id]/whatsapp`)

- [ ] template manager (create, submit for approval, per document type and language)

### S168 Statistical Reports > Purchases Report (`/reports/purchases`)

Ours: ACC `/purchase-invoices` register (filters, Excel, PDF)

- [ ] cost-centre and purchase-type filters
- [ ] products/quantities column

### S169 Accounting System > Accounting settings (`/accounting/settings`)

Ours: ACC `/settings/accounting` (posting accounts, periods, opening balance, tax codes, cutover, posting switches, money accounts)

- [ ] depreciation settings
- [ ] voucher print settings (paper, logo, title)
- [ ] automatic journal descriptions
- [ ] zakat switch
- [ ] owner approval of the setup in production

### S170 Statistical Reports > Expenses Report (`/reports/expenses`)

Ours: ACC `/expenses` list (search, status, dates, Excel)

- [ ] payment-status, supplier and due-date filters

### S171 Statistical Reports > Customers Report (`/reports/customers`)

Ours: customer statements and ageing

- [ ] one list of customers with total sales, paid and balance for a period

### S172 Statistical Reports > Suppliers Report (`/reports/suppliers`)

Ours: supplier statements and ageing

- [ ] one list of suppliers with total purchases, paid and balance for a period

### S174 Statistical Reports > Staff Report (`/reports/users`)

Ours: ACC `/users`

- [ ] Excel/PDF of the users list

### S176 Statistical Reports > Stock Movement Report (`/reports/stock_movement`)

Ours: INV `/stock-movements` (movement log, print, Excel)

- [ ] per-item summary by movement type (in/out columns, net)
- [ ] date range filter (the API has none)
- [ ] average incoming cost and value
- [ ] full-period export (200 rows per call)

### S177 Statistical Reports > Stock Transfer Report (`/reports/stock_transfer`)

Ours: INV `/transfers` list (print, Excel)

- [ ] line-level transfer report with cost, sale price and totals

### S178 Statistical Reports > Stock Exchange Report (`/reports/stock_exchange`)

Ours: INV `/stock-movements` (`movement_type` filter)

- [ ] date range
- [ ] supply and discharge columns per operation
- [ ] full-period export

### S183 Statistical Reports > Stock Supply Orders Report (`/reports/stock_supply_orders_reports`)

Ours: INV `/goods-receipts` list (print, Excel)

- [ ] line-level report with unit cost, recipient and cost centre

### S188 Sales > Add Sales Invoice (`/sales/add`)

Ours: ACC `/sales-invoices/new` (`DocumentEditor`; `acc_save_invoice`, `acc_post_invoice`)

- [ ] invoice-level discount
- [ ] delivery/shipping fee with VAT
- [ ] cost centre (S150)
- [ ] sales representative (S006)
- [ ] receive payment on save
- [ ] create from quotation (S029)
- [ ] production posting switch on (needs setup and ZATCA onboarding)

## Release groups

Order: highest business value first for running daily operations (sales and purchase documents and their actions, customers and suppliers, cash/bank/cheques, expenses, journals, fixed assets, cost centres, budgets, financial reports, tax/ZATCA reports, inventory, inventory reports, settings, users). Every Missing and Partial screen is in exactly one group. Schema changes are additive migrations named per the repo convention; at the time of writing the next free files are `supabase/acc-schema-v29-*.sql` and `supabase/inv-schema-v15-*.sql`. Each group needs owner authorization before migrations or deployment.

Compliance note: RG13 (ZATCA exemption reason codes) blocks correct zero-rated or exempt invoices. If any such invoice is expected before RG13 is reached, move RG13 forward.

### RG1. Sales invoice entry and quotation conversion (2 days)

Screens: S188 Add Sales Invoice (Partial), S029 List Quotation (Partial)

Database: Extend `acc_invoices` and `acc_save_invoice` (acc-schema-v05) with header discount and a taxable delivery charge, optional receive-on-save through `acc_record_payment`; quotation link (`qt_quotations` id on `acc_invoices`, same idea as `sales_orders.quotation_id/invoice_id`). New migration acc-schema-v29.

Acceptance checks:
- Invoice total = lines - header discount + delivery fee + VAT, and the ZATCA XML totals equal the printed totals.
- Receive-on-save creates one payment row in the same transaction; a retry with the same idempotency key creates nothing new.
- Converting a quotation twice opens the existing draft, never a second invoice.

### RG2. Purchase invoice entry, purchase types and landed costs (2-3 days)

Screens: S047 Add Direct Invoice (Partial), S034 Add external purchase order (Partial), S106 Purchases expenses (Missing)

Database: Extend `acc_bills` and `acc_save_bill` / `acc_post_bill` with shipping amount and bearer, header discount distributed to lines, optional pay-on-save, purchase type; new `acc_bill_charges` (landed-cost lines allocated to item cost before `acc_stock_move`).

Acceptance checks:
- Shipping borne by the supplier does not change stock cost; borne by the company is added to item cost.
- Landed costs allocated to lines add up to the charge total; item average cost changes accordingly.
- Bill totals, VAT and the posted journal agree.

### RG3. Credit and debit note registers (1-2 days)

Screens: S061 Debit Notes (Partial), S062 Credit Notes (Partial), S136 Credit Notes (Partial), S141 Debit Notes (Partial), S187 Return Reasons (Missing)

Database: Read API over `acc_adjustment_notes` / `acc_adjustment_note_lines` (acc-schema-v12) per doc_type and note_type; new `acc_return_reasons` table plus `reason_code` on note lines (acc-schema-v29 or v30).

Acceptance checks:
- Each register lists every posted note once, with its source document, VAT and status; the total equals the sum of notes in Books for the same period.
- Excel and PDF use the same filters as the screen.
- A reason is required on every returned line and shows on the printed note.

### RG4. Returns against pre-cutover documents and supplier returns without a bill (2-3 days)

Screens: S030 Returns (Partial), S111 Return purchase globally (Missing)

Database: Allow `acc_adjustment_notes` to reference an imported document (`source_record_type`, `source_external_id`, as `acc_voucher_lines` already does) from `erp_financial_source_records`; supplier return note without `bill_id`. ZATCA credit note must carry the original invoice reference.

Acceptance checks:
- A credit note against an imported SmartLife invoice lowers that invoice's open balance in statements and ageing.
- Returned quantity cannot exceed the original line quantity minus earlier returns.
- ZATCA credit-note XML references the original invoice number; validation passes in simulation.
- Nothing is written to SmartLife (read-only).

### RG5. Deliveries from sales (1-2 days)

Screens: S117 Deliveries (Missing), S097 Stock exchange orders (Partial)

Database: New `acc_deliveries` (or `inv_deliveries`) table linked to `sales_orders` / `acc_invoices` and to the goods issue made by `inv_settle_reservation`; printable delivery note.

Acceptance checks:
- A delivery note prints with delivered by, received by, address and the issued lines.
- Delivering more than ordered is refused.
- Stock leaves once: the invoice of a delivered order does not issue stock again.

### RG6. Customer and supplier masters (1-2 days)

Screens: S085 List Customers (Partial), S101 List Suppliers (Partial)

Database: Extend `public.customers` and `qt_suppliers` (shared with QuotePro and Projects; additive columns only): national address fields, credit limit; balance read from statements; attachments via the existing attachments store; list Excel/PDF; CSV import with dry run.

Acceptance checks:
- QuotePro and Projects still build and read the same rows.
- An invoice that exceeds the credit limit is blocked or warned per setting.
- National address on the master fills the invoice buyer fields (acc-schema-v11).
- List balance equals the statement closing balance for the same date.

### RG7. Cheques and combined voucher register (2-3 days)

Screens: S157 Cheque Books Management (Missing), S161 Paid Cheques (Missing), S163 Received Cheques (Missing), S072 All Bonds (Partial)

Database: New `acc_cheque_books`, `acc_cheques` (received / issued, status: under collection, collected, bounced, cancelled); postings through `acc_save_voucher` / `acc_post_voucher` with new posting keys (notes receivable, cheques under collection, notes payable) in `acc_posting_accounts`; combined read API over `acc_vouchers`.

Acceptance checks:
- Each cheque status change posts exactly one balanced journal entry and can be reversed.
- A cheque number is unique within its book and cannot be issued twice.
- Combined register count and total equal the three separate lists for the same filters.

### RG8. Expense categories and recurring documents (2-3 days)

Screens: S095 Expense Categories (Missing), S124 Recurring Expenses (Missing), S050 Recurring Journal Entries (Missing), S104 Recurring Invoices (Missing)

Database: New `acc_expense_categories` (category to account); new `acc_recurring_templates` (kind expense / journal / invoice, schedule, repetitions, auto-post flag) and a cron route like `/api/cron/zatca-queue`; generation through `acc_save_voucher` / `acc_save_invoice`.

Acceptance checks:
- A due template creates exactly one draft per due date even if the cron runs twice.
- Generation stops after the set number of repetitions or the end date.
- Auto-post is honoured only when the posting switch for that kind is on.

### RG9. Cost centres end to end (2-3 days)

Screens: S150 Cost Centers (Partial), S144 Detailed Cost Centers (Partial), S038 Cost Centers Report (Partial)

Database: Use `acc_cost_centers` (inv-schema-v04) as the native master; add `cost_center_id` to `acc_journal_lines`, `acc_invoice_lines`, `acc_bill_lines` (additive migration); carry `acc_voucher_lines.cost_center_id` into the ledger; extend `acc_report_cost_centers` / `_lines` to native lines; map SmartLife cost-centre numbers.

Acceptance checks:
- A cost centre chosen on an invoice, bill, expense or journal line appears on its ledger line.
- Cost-centre report total equals the ledger total of the same accounts and period.
- Imported SmartLife cost-centre lines still report unchanged.

### RG10. Fixed assets (2-3 days)

Screens: S148 Depreciation of Assets (Missing)

Database: Re-activate on native posting: `acc_assets`, `acc_asset_depreciation` (exist, inv-schema-v04); new functions for register, monthly depreciation run, disposal; asset from a bill with destination asset; depreciation settings (S169). Remove `/assets` and `/api/assets` from the retired lists only when the new backend is in place.

Acceptance checks:
- A depreciation run for a period posts one balanced entry per asset (or one summary entry) and running it again posts nothing.
- Net book value = cost - accumulated depreciation, never below scrap value.
- Disposal posts gain or loss and stops further depreciation.

### RG11. Year-end close, budgets, partners (2-3 days)

Screens: S132 Financial Position (Partial), S140 Budgets (Missing), S145 Profit and Loss Distribution (Missing), S154 Partners' Current Accounts (Missing)

Database: Closing-entry function on top of `acc_periods` / `acc_close_period`; new `acc_budgets`, `acc_budget_lines` (account, cost centre, amount); partner equity accounts and profit-distribution entry.

Acceptance checks:
- Year-end closing zeroes income and expense accounts into the chosen equity account in one balanced entry; reopening reverses it.
- Budget vs actual uses the same ledger figures as the trial balance.
- Profit distribution total equals the year's net profit.

### RG12. Financial report layouts (2 days)

Screens: S019 Optional Reports (Partial), S022 Accounts Balances Report (Partial), S077 Expense Report (Partial), S068 Sales Costs Report (Missing), S037 Overview Chart (Partial)

Database: Period-column variant of `acc_report_trial_balance` / `acc_report_scope_lines` (acc-schema-v23) returning month, quarter and half columns; Excel through the Books exporter.

Acceptance checks:
- Month columns add up to the period total, which equals the trial balance for the same range.
- Monthly cost of sales equals the cost-of-sales account movement.
- Excel and screen show the same numbers.

### RG13. VAT return and ZATCA completion (2-3 days)

Screens: S017 Tax return (Partial), S127 Tax Rates (Partial), S123 E-Invoicing (ZATCA) (Partial), S046 ZATCA Settings (Partial)

Database: Add ZATCA exemption reason code/text to `acc_tax_codes` and `acc_save_tax_code`; VAT-return box mapping function over native and imported documents (reuse `acc_report_vat_check`); production onboarding in `lib/zatcaLifecycle.js`.

Acceptance checks:
- Every zero-rated or exempt line carries a reason code and passes BR-KSA-69 in simulation.
- Box totals reconcile with Books "VAT against the ledger" for the same period.
- BLOCKED, owner action: production CSID needs the Fatoora OTP; everything else is testable in simulation.

### RG14. Stock documents post to the ledger (2-3 days)

Screens: S122 Stock exchange orders (Partial), S129 Stock supply orders (Partial), S133 Quantity Adjustments (Partial), S074 External Purchases Receipt Orders (Partial)

Database: Posting from `inv_post_goods_issue`, `inv_post_goods_receipt` (no PO / no bill), `inv_post_adjustment` through `acc_post_journal` with new posting keys (consumption/WIP, stock adjustment, goods received not invoiced) in `acc_posting_accounts`; reversal on `inv_delete_goods_receipt`; respects the posting switches (acc-schema-v28). Keep `apps/inventory/lib/stockSync.js` calls.

Acceptance checks:
- Each stock document posts one balanced entry at the same cost that moved the stock.
- A receipt later billed from its PO does not debit inventory twice (GRNI cleared by the bill).
- Inventory account balance equals Books "Inventory value" at any date after cutover.
- `qty_on_hand` stays equal to the sum of warehouse stock.

### RG15. Stock counts (2 days)

Screens: S137 Stock Counts (Missing), S175 Stock Count Report (Missing)

Database: New `inv_stock_counts`, `inv_stock_count_lines` (system qty snapshot, counted qty, difference); adjustment created through `inv_post_adjustment` (and its journal from RG14).

Acceptance checks:
- System quantity is frozen when the count starts.
- Posting the count creates one adjustment per counted difference and none for equal lines.
- Surplus/shortage and uncounted-items reports match the count lines.

### RG16. Inventory movement reports (2-3 days)

Screens: S176 Stock Movement Report (Partial), S135 Product Transfers (Partial), S177 Stock Transfer Report (Partial), S178 Stock Exchange Report (Partial), S147 Adjustments Report (Partial), S098 Stock Exchange Orders Report (Partial), S183 Stock Supply Orders Report (Partial), S131 Received Quantities (Partial), S092 Products Balances (Partial), S055 Warehouse Stock Chart (Partial), S182 Stock Transfers Receipt Report (Missing)

Database: Server-side report functions over `inv_stock_movements` and document line tables (`inv_goods_issue_items`, `inv_goods_receipt_items`, `inv_stock_transfer_items`, `inv_stock_adjustments`) with date range, warehouse, type; Excel export without the 200-row cap; optional in-transit status for transfers (S182).

Acceptance checks:
- Opening + in - out = closing for every item and warehouse, and closing equals `inv_stock`.
- Report totals equal the sum of the underlying documents for the same filters.
- Excel export contains the whole period, not the first 200 rows.

### RG17. Bill of materials and production (3 days)

Screens: S083 Manufactured Products (Missing), S146 Add adjustment industrial (Missing), S179 Raw Materials Linked to Assembly/Manufacturing Products (Missing), S130 Raw Products Sales (Missing), S082 Combo Products (Missing)

Database: New `inv_bom`, `inv_bom_lines` (finished item, raw material, quantity, unit); production function that issues raw materials and receives the finished item in one transaction at rolled-up cost; journals through RG14 keys.

Acceptance checks:
- Producing N units issues N x BOM quantities of each material and receives N finished units in one transaction.
- Finished-item cost equals the cost of materials issued (plus any defined labour/overhead).
- Insufficient material stock refuses the whole production.

### RG18. Item master completion (2 days)

Screens: S026 List Products (Partial), S102 Units (Partial), S090 Pricing in Other Units (Missing), S057 Multiple product adjustment (Missing), S109 Print Barcode/Label (Partial)

Database: Extend `inv_units` (base unit, operator, factor) and `inv_products` (tax code, item type, min/max price, sale/purchase unit); bulk edit endpoint with audit; label print layouts.

Acceptance checks:
- Quantities entered in a sale/purchase unit convert to the base unit before stock moves.
- Bulk price change shows old and new price before saving and is audited.
- Item tax code drives the default VAT on invoice lines.

### RG19. Item sales and purchase analytics (2-3 days)

Screens: S119 Products Report (Missing), S149 Categories Report (Missing), S151 Brands Report (Missing), S139 Purchases products (Missing), S128 Sales Products (Missing), S048 Best Purchasing Products (Missing), S081 Best Selling Products (Missing), S107 Stagnant Products (Missing), S180 Statistical Total Profits (Missing)

Database: Report functions over `acc_invoice_lines`, `acc_bill_lines` (native) and stored SmartLife lines (`erp_source_document_details`) with item, category, brand; cost from stock moves (`acc_stock_move`).

Acceptance checks:
- Sold quantity and value per item equal the sum of posted invoice lines less credit-note lines.
- Profit = net sales - cost of the stock moved for those lines; an item without cost shows "cost not available", not zero.
- Source (native / SmartLife) is shown and the cutover rule is respected.

### RG20. Periodic sales, purchase and expense reports (2 days)

Screens: S152 Daily Sales (Missing), S153 Monthly Sales (Missing), S155 Daily Expenses (Missing), S159 Monthly Expenses (Missing), S165 Daily Purchases (Missing), S167 Monthly Purchases (Missing), S156 Sales Report (Partial), S168 Purchases Report (Partial), S170 Expenses Report (Partial), S171 Customers Report (Partial), S172 Suppliers Report (Partial), S173 Inactive Customers (Missing), S184 Payments by Method (Missing)

Database: Calendar (day / month) aggregations and register filters on `acc_invoices`, `acc_bills`, `acc_vouchers`, `acc_payments` (by money account for S184).

Acceptance checks:
- Each calendar day/month total equals the register total for the same range.
- Payments-by-method totals equal money-account movements.
- Inactive-customer list uses the last posted invoice date.

### RG21. Settings, user log, templates (2 days)

Screens: S016 System Settings (Partial), S054 Change Logo (Missing), S169 Accounting settings (Partial), S045 User Logs (Partial), S174 Staff Report (Partial), S142 Email Templates (Missing), S071 Custom Fields (Missing)

Database: Extend `acc_settings`; logo/stamp upload through the attachments store; unified read API over `acc_document_audit`, `acc_voucher_audit`, `acc_setup_audit`, `qt_audit_logs`; e-mail templates table; custom fields (optional).

Acceptance checks:
- A changed setting is audited with old and new values.
- Uploaded logo and stamp appear on the invoice PDF.
- User log shows each audited action once, filtered by user, date, action and document type, with Excel/PDF.

### RG22. Price groups and customer groups (1-2 days)

Screens: S076 Price Groups (Missing), S181 Group Product Prices Report (Missing), S033 Customer Groups (Missing)

Database: New `acc_price_groups`, `acc_price_group_items`, `acc_customer_groups`; group on `public.customers` (additive).

Acceptance checks:
- An invoice for a customer in a price group defaults to the group price.
- Group price report lists base price, group price and difference.

### RG23. Sales representatives and commissions (2-3 days)

Screens: S006 Sales representatives (Missing), S041 Commission report (Missing), S044 Sales Representatives Report (Missing), S080 Items Commission Report (Missing), S089 Commission settings (Missing), S043 Sales Representatives Sites (Missing)

Database: New `acc_sales_reps` and commission rules; `sales_rep_id` on `acc_invoices`; commission reports.

Acceptance checks:
- Commission per invoice follows the rep's rule (percentage, fixed, per item) and excludes returned amounts.
- Reports reconcile with posted invoices.

### RG24. CSV imports (2 days)

Screens: S093 Add Purchase by CSV (Missing), S110 Add Sale by CSV (Missing), S075 Add Transfer by CSV (Missing)

Database: Dry-run-first importers (same pattern as the Inventory SmartLife item importer and `/api/smartlife/sync/import`) writing through `acc_save_bill`, `acc_save_invoice`, `inv_post_transfer`; also covers skipped S100 / S011.

Acceptance checks:
- Dry run reports every row error with its row number and writes nothing.
- Re-importing the same file creates nothing new (idempotency key per file row).

### RG25. Currencies, WhatsApp templates, messages (2-3 days)

Screens: S166 Currencies (Missing), S162 WhatsApp Templates (Partial), S021 Messages (Missing), S040 Settings (Missing)

Database: Lift the SAR-only check on `acc_vouchers` and documents with rate fields (additive); `acc_currencies`; WhatsApp template store; SMS/e-mail provider settings (no secrets in the database in clear text).

Acceptance checks:
- A foreign-currency document posts the SAR equivalent at its rate and keeps the original amount.
- VAT reports stay in SAR.

### RG26. Instalments (owner to confirm need) (2-3 days)

Screens: S020 Credits calendar (Missing), S039 Payment installments (Missing), S059 Receivable installments (Missing), S069 Installments due (Missing), S078 Credits settings (Missing)

Database: New `acc_instalment_plans`, `acc_instalments`; settlement through receipt/payment vouchers.

Acceptance checks:
- Instalments sum to the plan amount.
- A receipt allocated to an instalment lowers its balance and the due list.

### RG27. Variants, report designer, templates (owner to confirm need) (2-3 days)

Screens: S091 Product Variants (Missing), S120 Variants (Missing), S007 Report Designer (Missing), S036 Templates (Missing)

Database: Size after the owner confirms the need; S036 purpose must be confirmed first.

Acceptance checks:
- Scope agreed in writing before build.

## Skipped sync and import screens

The capture skipped these six because their paths contain an unsafe verb (import or sync); nothing was opened. Purpose is taken from the menu titles, `replica/smartlife-menu.json`, `docs/smartlife-source-inventory.md` and `docs/smartlife-action-matrix.md`.

| ID | SmartLife path | Menu > screen | What it is | Applicable to Alfarooque |
|---|---|---|---|---|
| S011 | `/import_wizard/index` | Import Wizard > Products Import | General import wizard; the title says Products Import (Arabic: استيراد الأصناف). Bulk file import of items into the SmartLife item master. | Yes, for item onboarding. Partly covered today: INV SmartLife item importer (dry run by default, never writes quantities, inv-schema-v12), QT `/api/import/products` (xlsx/csv into `qt_catalogue_products`, not Inventory items), ACC Settings > Data import (payment history only). No file import into `inv_products`. Build with RG24. |
| S024 | `/zid/sync_center` | ZID Integration > Sync Center | ZID store sync centre: push/pull of products, customers, orders and stock with the ZID e-commerce store. | No. ZID is disconnected in SmartLife with 0 syncs (docs/smartlife-action-matrix.md); no online store. |
| S028 | `/integration/sync_log/salla` | Salla integration > Sync log | Salla integration sync log: events exchanged with a Salla store. | No. Salla is not used (replica/features.csv, docs/smartlife-action-matrix.md). |
| S031 | `/matjrah/sync_center` | Matjrah Integration > Sync Center | Matjrah store sync centre, same role as ZID. | No. Matjrah is not used. |
| S056 | `/templates/import` | Templates > Import | Import into the Templates module (S036). The capture of S036 shows New, Import, Edit, Copy, Export and no fields, so the template type is not established. | Unknown; owner to confirm what Templates holds (RG27). |
| S100 | `/products/import_csv` | Inventory > Import Products | CSV import of items into the item master (docs/smartlife-source-inventory.md lists "Import Products (CSV)" under Inventory tools). | Yes (could). Same gap as S011: no file import into `inv_products`. Build with RG24. |

For reference only: the connected SmartERP MCP catalogue also lists read tools named `zid_sync_status`, `zid_mappings` and `import_history_report`, which fits the reading above. They were not called.
