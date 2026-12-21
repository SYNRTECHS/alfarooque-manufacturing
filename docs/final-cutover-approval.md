# Final cutover approval: one request

Prepared 2026-12-22. Nothing below has been done. Each item states what is known, what exact action approval would trigger, and who decides. The application, reports and settings needed for daily accounting are live; these are the decisions and data loads that remain before native posting is switched on.

Current state (live): cutover date set to 2026-12-20; the three native posting switches (invoices, bills, vouchers) are OFF; one native journal exists (the opening balance); 234 accounts untyped; 24 periods defined.

## 1. Account classifications (accountant)
234 of 850 accounts have no type, so the financial position is incomplete. The full sheet is `docs/accountant-account-type-approval.md`. The decisions that are genuinely open:
- Partner accounts 201020010001-10 (credit 4,370,478.77): Equity (proposed) or a liability to the partners.
- Related parties 20102005 (credit 172,136.00): Liability (proposed) or equity.
- Suspense 20102006 (debit 136,575.17): clear by journal; no type proposed.
- Accumulated depreciation 2020102-2020105 and the doubtful-debt and slow-moving provisions: Asset (contra) (proposed) or liability.
- All other groups (headings, 179 supplier accounts, loans, accruals, VAT and zakat headings) are Liability or Equity without a decision.
Approval action: the accountant ticks the sheet; the types are applied in one audited batch through the existing review screen.

## 2. Payment methods (accountant confirms)
The nine SmartLife methods were copied unchanged. Each one's ledger account already existed; no account was created. Seven cash and bank accounts (one per ledger account) were created through the voucher rules and the nine methods are linked:

| Method | Ledger account | Cash / bank account |
|---|---|---|
| تحويل بنكي | 1030101 Inma Bank | bank |
| فيزا كارد | 1030101 Inma Bank | bank (shared) |
| ماستر كارد | 1030101 Inma Bank | bank (shared) |
| بطاقة بنك الانماء 79 | 1030102 | bank |
| بطاقة بنك الانماء 41 | 1030103 | bank |
| تحويل بنكي الاهلي | 1030104 SNB | bank |
| نقدا صندوق رقم 1 | 10303001 factory cash | cash |
| نقدا صندوق المشتريات | 10303002 | cash |
| نقدا صندوق الادارة | 10303003 | cash |

Decision: confirm the mapping, in particular that Visa and Master card settle into 1030101 (as SmartLife has them) and not into the card accounts 1030102/1030103, and whether the card fee percentage (0 in SmartLife) should be set.

## 3. The 12 historical unposted entries (owner / accountant)
SmartLife holds 12 entries that its own ledger flags unposted; they are NOT in any balance here. Dated 20-31 Dec 2026:
- Manual: 20260005299 rent accrued Dec (21,333.34); 20260005307 staff and warehouse rent (46,366.67); 20260005246 annual leave dues (2,450.00).
- Supplier invoices and their payments: 20260005339 (1,785.08) with receipt 20260005340 (1,785.00); 20260005341 (200.73) with receipt 20260005342 (200.00); 20260005343 (74.00) with receipt 20260005344 (74.00); receipts 20260005315 (276.00), 20260005338 (70.00), 20260005337 (100.00).
Decision per entry: re-enter natively after cutover (proposed for the three manual entries), or leave in SmartLife history. They are never posted automatically.
Effect on the payables comparison below: receipt 20260005315 (276.00) is why SmartLife's supplier ageing is 276 lower than the ledger.

## 4. Receivables and payables reconciliation (accountant)
Reports -> Books Reports -> "Payables / Receivables: ledger against open documents" shows every party. Findings:
- **Payables.** The 166,665.46 gap is a difference of basis, not a missing amount. SmartLife's 68,199.42 is the sum of the supplier accounts with a credit balance in the ledger; the ledger agrees to 0.02 once the 276.00 unposted receipt is taken out. The native 234,864.88 is the total of open purchase documents; it is larger because payments and advances recorded in the ledger were never allocated to the invoices in SmartLife (for example Map Industry: a 108,100 advance paid on 27 Dec 2025 against two invoices of 54,050 that SmartLife still shows unpaid). 85 supplier accounts differ between ledger and documents.
- **Receivables.** The ledger owes 124,665.43 net; SmartLife's customer ageing 151,700.70 is the same figure with 27,035.27 of customer advances left out (those advances are credit balances: Sultan Al-Qudsi 15,000; Levanti 12,000; 35). Open sales documents total 158,444.25. The three large customers agree to the halala between ledger and documents. 15 customers differ, the largest: Injazat -8,388 (paid in the ledger, invoices still open), Mohammed Jafin +1,650.
Decision: allocate the unapplied advances and payments to their invoices (document by document, in the voucher allocation screen) after cutover, or accept the ledger as the balance and treat the document status as historical. No adjustment entry is created either way.

## 5. Final SmartLife read-only import (owner)
Not done. It must be repeated once, after the last SmartLife transaction, so the history is complete up to the cutover instant. SmartLife is never written to. Needs the exact date and time SmartLife stops being used.

## 6. Corrected opening balances (accountant)
The native opening entry exists. Not approved for correction or repost: the netting difference between SmartLife's separate debit/credit columns and our single net balance per account (SmartLife total 9,157,460.88 against native 9,223,315.88) has no effect on any net balance. Decision: approve the opening entry as it stands, or name the accounts to correct. Entries 20260005246, 20260005307 and 20260005299 (section 3) would be entered as native journals dated after the opening.

## 7. Opening stock (owner) - blocks independent inventory
Native inventory holds 3,313 products with zero stock, no warehouses and no movements; the stock figures the application shows still come from the stored SmartLife product snapshot (3,314 products). Without opening stock per warehouse, inventory cannot run without SmartLife. Decision: confirm the warehouse list and approve loading SmartLife's quantities at the cutover date as opening stock (valuation at SmartLife's moving average cost).

## 8. Cutover date and time (owner)
Setting today: 2026-12-20. Proposed: confirm a date and a time in Saudi time (UTC+3) after which nothing more is entered in SmartLife; the final import (5) and the opening entry are fixed to it.

## 9. Native posting activation (owner)
Switch on, in this order, after 1-8: vouchers, bills, invoices. Before: set the approval rules you want (Settings -> Approvals); none is active today. Invoices: ZATCA onboarding and the issuing switch belong to Codex and are not part of this request.

## Not changed by any of the above
ZATCA integration, certificates and secrets; CRM synchronization (stays off); historical invoices, QR codes and XML.
