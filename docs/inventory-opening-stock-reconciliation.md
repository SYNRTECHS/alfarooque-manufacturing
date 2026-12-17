# Inventory opening stock: reconciliation (2026-12-17)

Nothing has been posted. Every imported product has 0 on hand until the accountant approves an opening.

## Item master import

- 3,313 SmartLife products imported into `inv_products` (one row per SmartLife id, 0 duplicate codes, 0 updates).
- Created 10 units and 10 categories; 0 brands (the 1 SmartLife brand already existed).
- Gaps left empty, not guessed: 1 product without a tax rate, 1 product whose unit could not be resolved.
- Types: 3,195 standard, 111 service, 5 manufactured, 1 digital, 1 other.

## Quantity and value: two sources compared

| | Units | Value (SAR) | Basis |
|---|---|---|---|
| SmartLife stock valuation report, 2026 | 25,483.25 | 202,023.85 | average cost from the movement log |
| Stored product snapshot | 25,485.25 (positive) | 200,795.92 | quantity × the product card's cost |

- Units differ by 2.00: the snapshot has 2 products with negative stock, which the report nets off.
- Value differs by 1,227.93: the product card holds the last cost, the report uses the average cost.
- 462 products hold stock. 47 of them have no cost on the product card.
- The snapshot has no warehouse per product, so the quantities are company totals. The company has 2 warehouses.
- The report's value at selling price is 0, so selling prices cannot be used for valuation.

## What the accountant must decide before an opening is posted

1. Opening date (it must be the cutover date of Accounting setup).
2. Valuation basis: SmartLife average cost (202,023.85) is recommended, because it is what SmartLife's ledger used.
3. Which warehouse holds each of the 462 products, or one warehouse for all.
4. Cost for the 47 products without a cost, and what to do with the 2 negative quantities (opening cannot be negative).
5. Compare the total with the inventory account balance in the ledger on the opening date; any difference is an accounting adjustment, not a stock change.

After approval, opening stock is entered as one stock receipt document per warehouse, with the approved cost per item. The per-item average cost comes from SmartLife's product balances report for the opening date.
