# Account type approval sheet

Prepared 2026-12-22 from the live chart (`acc_chart_of_accounts`) and the trial balance of 2026-01-01 to 2026-12-19, combined basis.
Nothing in this sheet has been applied. Account codes, balances and historical transactions are not changed by a type decision: a type only decides which statement section an account is reported in.

Untyped today: 234 accounts out of 850 (216 postable, 18 headings). The financial position stays incomplete until these are typed.

Types available: Asset, Liability, Equity, Revenue, Expense. There is no contra type. A contra account (for example accumulated depreciation) is typed Asset and keeps its credit balance, so it reduces the asset total.

Amounts: debit positive, credit negative, SAR.

| # | Group | Accounts | With activity | Closing balance | Proposed type | Decision needed |
|---|---|---|---|---|---|---|
| 1 | Equity headings 201, 20101, 20102, 20102001 | 4 headings | 0 | none | Equity | None, follows #2 |
| 2 | Partner and unit accounts 201020010001-10 | 10 postable | 9 | -4,370,478.77 | Equity | Equity or a liability to the partners |
| 3 | Reserves, profit and loss, management 20102002, 20102003, 20102004 | 6 | 0 | 0.00 | Equity | None |
| 4 | Related parties 20102005, 201020050001-4 | 5 | 2 | -172,136.00 | Liability | Liability or equity |
| 5 | Suspense 20102006 | 1 | 1 | +136,575.17 | none proposed | Clear the balance first; see note |
| 6 | Accumulated depreciation 20201 (heading) and 2020101-2020105 | 6 | 4 | -1,846,329.65 | Asset (contra) | Contra-asset or liability |
| 7 | Provisions heading 20202 | 1 heading | 0 | none | Liability | Heading mixes liability and contra-asset children |
| 8 | End-of-service provision 20202002 | 1 | 0 | 0.00 | Liability | None |
| 9 | Doubtful-debt and slow-moving stock provisions 20202003, 20202004 | 2 | 0 | 0.00 | Asset (contra) | Contra-asset or liability |
| 10 | Long-term loans 20203, 20203001 | 2 | 0 | 0.00 | Liability | None |
| 11 | Current liabilities 203, 20301, 20302, 20303, 20305, 20306 | 6 | 0 | 0.00 | Liability | None |
| 12 | Supplier accounts under 20301 | 179 | 113 | -170.00 net (opening +104,255.00) | Liability | None; debit balances stay Liability and show as advances |
| 13 | Accrued expenses 20304, 20304001, 20304004, 20304005 | 4 | 1 | 0.00 | Liability | None |
| 14 | Cancelled other credit balances 20308 and 20308001-5 | 6 | 0 | 0.00 | Liability | Type them or mark inactive |

## Decisions that need the accountant

1. **Partner accounts (#2).** Their credit balance is 4,370,478.77. Equity matches the SmartLife section and the Partners' Current Accounts report. If the accountant treats the balance as owed to the partners, type them Liability. The result changes total equity by the same amount.
2. **Related parties (#4).** The credit balance is 172,136.00, an amount owed. Proposed Liability.
3. **Suspense 20102006 (#5).** It holds a debit balance of 136,575.17 (debits 193,831.57, credits 57,256.40). A suspense account should be cleared to its real accounts, not typed. No type is proposed. Until it is cleared or typed, the financial position cannot balance. Clearing means a journal entry. Native posting is paused, so this waits for cutover.
4. **Accumulated depreciation and provisions (#6, #7, #9).** SmartLife files them under liabilities. Under normal practice they reduce the asset they relate to. Typing them Asset keeps their credit balance, so total assets fall by 1,846,329.65. Typing them Liability leaves assets overstated by that amount.
5. **Heading 20202 (#7).** It holds an end-of-service provision (a liability) and two contra-asset provisions. Proposed: Liability for the heading, each child typed on its own.

All other groups are certain and carry no decision.

## What will happen on approval

The accountant ticks each row. The review screen in Accounting Setup applies the approved types in one batch through `acc_apply_account_types`, filed in `acc_setup_audit` under a group label. The financial position then reports against the typed chart. Rows not approved stay untyped.

Not changed by this sheet: opening balances, the 12 unposted historical entries, ZATCA, SmartLife or CRM synchronization.
