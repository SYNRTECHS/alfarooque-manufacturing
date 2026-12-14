# Decisions for the accountant before Alfarooque Accounting posts on its own

Prepared 2026-12-15 from the production database (read only) and the code. Nothing below has been decided by the
system: every item waits for the accountant's approval. Where to decide: **Settings › Accounting** in
accounting.alfarooque.com (tabs Overview, Decisions, Chart, Posting accounts, Tax codes, Periods, Opening balance).
Each approval there is recorded in the setup audit with the user and time.

Until these are done, sales invoices, purchase invoices and (when released) vouchers can be saved as drafts only.
SmartLife's historical figures stay as they are; nothing here changes them.

## State on 2026-12-15

| Item | State |
|---|---|
| Chart of accounts | 837 accounts imported from SmartLife; 573 have a type, **264 do not** |
| Posting accounts (sales, output VAT, receivables, purchases, input VAT, payables, inventory, cash, bank) | **none mapped** |
| Financial periods | **none** |
| Cutover date (first day the ERP's own documents count) | **not set** |
| Opening balance | **not posted** |
| Posting switches (sales invoices, purchase invoices) | **off** |
| ZATCA certificate for this ERP | **none** (waits for the national address and CR number) |

## 1. Account types for 264 accounts (Settings › Accounting › Chart)

All 264 sit in the SmartLife "2" section (equity and liabilities). The screen shows, for each account, the
suggested type, the evidence (its place in SmartLife's own statements and its postings) and the alternatives.
The system marked none of them "certain": each needs the accountant's look.

| Group | Accounts | Suggested type | Points to check |
|---|---|---|---|
| 201 Equity and capital (total) | 29 | Liability by SmartLife's statement section | Capital, partners' current accounts, retained earnings and profit for the year are **Equity**, not Liability. Decide account by account |
| 202 Non-current liabilities | 14 | Liability | Contra-asset accounts filed here (20201, 20202003, 20202004 looked like accumulated depreciation): decide whether they belong under assets |
| 203 Current liabilities | 221 | Liability | Most are supplier and accrual accounts; 221 of the 264 accounts have postings in the stored ledger |

Approve with "Accept" per account or per group on the screen. Accepting a type does not post anything.

## 2. Posting accounts (Settings › Accounting › Posting accounts)

Map one account to each key. The screen recommends an account from the stored postings where it can; most keys
show "types missing" until section 1 is done. Keys: sales, output VAT, receivables, purchases, input VAT, payables,
inventory, cash, bank. Decide also: one receivables and one payables control account for all parties (designed), or
several.

## 3. Cutover date and periods (Settings › Accounting › Periods)

- The cutover date: documents dated before it stay SmartLife's; the ERP's own documents count from it.
  It should be the day after the last SmartLife day of business, and SmartLife access ends on 19 December 2026.
- Create the financial year and its monthly periods; decide which periods are closed.

## 4. Opening balance (Settings › Accounting › Opening balance)

The opening balance is the trial balance on the day before the cutover date, taken from SmartLife and reconciled.
The screen previews SmartLife's balances on that day (the year-opening entry of the fiscal year plus every posted
entry of that year up to the day, from the stored ledger copy); the accountant reviews and posts it. Points known
to need a decision (see `docs/accounting-cutover-readiness.md`):

- Four SmartLife payments were deleted or re-entered after being imported (ids 3798, 3705, 3731, 3741). Two are now
  counted twice in the stored history; two lost their invoice allocation.
- SmartLife opens each year with a restating entry; the stored ledger copy had entries changed in SmartLife later.
- Rounding differences found by the evaluation (Decisions tab, "rounding").
- 12 SmartLife journal entries were drafts.

## 5. Vouchers, journal entries and expenses (design: `docs/design/acc-v25-vouchers-journals-plan.md`)

1. A customer's advance (money received before an invoice): kept as a credit on the receivables account (designed),
   or a separate advances account? Same for advances paid to suppliers. Is VAT due on an advance when received?
2. Expense with VAT: input VAT only with supplier name, VAT number and invoice number (designed)? Any expense
   categories whose VAT is not deductible?
3. Manual journal lines on VAT and inventory accounts: allowed for whom (designed: only with the "manage" permission)?
   Confirm that receivables and payables are never posted by hand (designed: refused).
4. Numbering: receipt and payment vouchers share RCPT- and PAY- with invoice receipts (designed)? Prefixes EXP-, TRF-,
   JV- acceptable?
5. Which chart accounts are the cash boxes and the bank accounts? Are cheques or post-dated cheques used (would need a
   cheques-in-transit account, not designed)?
6. A reversal is dated the day it is made (designed), or on the original date while that period is open?

## 6. Switching posting on

Only after sections 1 to 4 are approved, and for sales invoices only after the ZATCA onboarding of this ERP, the owner
switches posting on. The system refuses posting before that; this is enforced in the database, not only on screen.
