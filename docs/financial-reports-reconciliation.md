# Financial reports: reconciliation with SmartLife, fiscal year 2026 (2026-12-17)

Source: read-only SELECTs on the production ledger copy (`erp_smartlife_journal_entries` / `erp_smartlife_journal_lines`,
posted entries only, fiscal year 2026), computed with the rules of `supabase/acc-schema-v33-financial-reports.sql`.
The migration is not applied yet; the figures below are what its engine returns on the same rows (the rules are
proved on made-up data in `apps/accounting/lib/financialReports.db.test.js`). Nothing was written.

## Trial balance 2026 (complete, unfiltered ledger)

| | Debit | Credit |
|---|---|---|
| Opening (2026 opening entry) | 10,818,332.7995 | 10,818,332.7995 |
| Movement 2026-01-01 to 2026-12-31 | 20,256,015.0714 | 20,256,015.0714 |
| Total lines | 31,074,347.8709 | 31,074,347.8709 |
| Account balances, opening | 9,223,315.8752 | 9,223,315.8752 |
| Account balances, closing | 14,003,396.5343 | 14,003,396.5343 |

16,023 lines, 399 accounts with figures. The raw difference is 0.0000001062: SmartLife stores up to 13 decimals.

Posted means `posting_status` NULL or 'posted' (the column's check allows NULL, 'posted', 'unposted'; production has
11,225 NULL and 12 'unposted'). Draft entries are left out and counted on the report: 0 in 2026, 11 in 2025, 1 in
2024. No imported line lacks an account number (a blank one would show under "UNASSIGNED"). Re-verified 2026-12-18
after the review fixes: the 2026 figures below are unchanged.

Openings are computed, not "N/A": a fiscal year's opening is that year's opening entry plus the year's movement before
the first day. The 2026 opening entry equals the 2025 closing computed from the 2025 lines for every balance-sheet
account (difference 0.000015 in total, rounding of 13-decimal values); revenue and expense accounts were closed into
20102003003 "ارباح وخسائر 2025" (2025 loss 1,635,226.2849). The same holds for 2025 against 2024.
`acc_fr_opening_check` repeats this check for any year.

Ten imported account numbers are not in the chart (1020200100xx, employee advances); the engine places them under
10202001 by their number. 102020010030 has a balance of -2,200.0000.

## Income statement 2026

| Line | Ours | SmartLife screenshot |
|---|---|---|
| Sales (401) | 1,923,557.0323 | 1,923,557.0323 |
| Sales returns (402) | 462,152.0122 | 462,152.0122 |
| Discount allowed (403) | 35,147.0880 | 35,147.0880 |
| Net sales | 1,426,257.9321 | 1,426,257.9321 |
| Cost of sales (301) | 563,521.3652 | |
| Purchase returns (302) | 0.0000 | |
| Discount received (303) | 129.9724 | |
| Stock adjustments (304) | -301.3960 | |
| Total cost of sales | 563,089.9968 | 563,391.3928 |
| Gross profit | 863,167.9353 | 862,866.5393 |
| G&A (501) | 2,206,424.8230 | |
| Selling and marketing (502) | 24,964.8201 | |
| Other expenses (503) | 975,540.1836 | |
| Total expenses | 3,206,929.8267 | 3,206,929.8267 |
| Other income (601) | 1,174.0250 | |
| Net loss | 2,342,587.8664 | 2,344,063.2874 |

Difference 1,475.4210 = 1,174.0250 + 301.3960:
- Other income 1,174.0250 (6010101 1,133.2450, 6010104 40.0000, 6010105 0.7800) is not in SmartLife's net figure as
  stated.
- SmartLife's sales cost is 301 minus 303 (563,521.3652 - 129.9724) and leaves out heading 304, which holds one
  credit of 301.3960 (below). SmartLife's own chart types 304 as "Cost of goods sold".

## The financial position residual of SAR 301.3960

SmartLife 2026: total debit 12,078,535.5046, total credit 12,078,234.1086.

Ours at 2026-12-31: assets 6,939,130.9190 = liabilities and equity 9,281,718.7854 - loss 2,342,587.8664; difference
0.0000. Debit balances 9,735,646.2422 + loss 2,342,587.8664 = 12,078,234.1086 = credit balances 12,078,234.1086.

SmartLife's debit side is 9,735,646.2422 + 2,342,889.2624: it counts a loss larger by exactly 301.3960. Cause, from the
stored records:

- Entry 20260005115 (SmartLife id 11602), 2026-12-01, type stock_supply_orders, reference 0055, related document 789,
  branch 1, "بضاعة موجودة في المخزن", posted:
  Dr 10206010 (inventory) 301.3960 / Cr 30401001 "تسويات مخزنية" (stock adjustments) 301.3960.
- It is the only line on heading 304 in 2026. The entry is balanced. SmartLife's statements count the inventory debit in
  the assets but leave the 304 credit out of the year's result, so its debit side exceeds its credit side by 301.3960.

Ruled out: unposted entries (none in 2026), entries dated beyond the period (the year ends 2026-12-31 and both reports
include the same dates), rounding (raw difference 0.0000001), accounts without type (the 264 untyped 2-series accounts
are placed by their headings 201 / 202 / 203), one-sided entries (every 2026 entry balances). No balancing entry was
made.

## Classification used (to confirm by the accountant)

`acc_fr_account_classes` maps SmartLife's top headings to statement sections (101-103 assets, 201 equity, 202-203
liabilities, 301 cost of sales, 302 purchase returns, 303 purchase discounts, 304 inventory adjustments, 401-403 sales,
returns, discounts, 501 G&A, 502 selling, 503 other expenses, 601-602 other income) and 10201 / 20301 to customers /
suppliers. It changes presentation only, never an account type. SmartLife files accumulated depreciation and provisions
under 202; they are shown there until the accountant types them.

## Year-end closing

This release shows the closing entry as a preview only; nothing is posted. Approval (chronological closing, a lock on
the closed year, idempotent requests, audit) comes in a later release.

## Update 2026-12-20 (two new 2026 entries in the ledger copy)

Read-only re-check: 4,935 posted entries in 2026 (0 drafts), 16,050 lines, 399 accounts, no line without an account.

- Trial balance: opening 10,818,332.7995 and movement 20,271,502.0714 each side; total 31,089,834.8709 each side.
  Account balances at the close: 14,005,672.0343 each side.
- Income statement: sales, returns, discounts, cost of sales (301 / 303 / 304) and other income unchanged; G&A
  2,206,590.0430, selling 25,239.8201, other expenses 975,540.1836, total expenses 3,207,370.0467; net loss
  2,343,028.0864 (the two new entries add 440.2200 of expenses).
- Financial position: assets 6,934,690.6990 = liabilities and equity 9,277,718.7854 - loss 2,343,028.0864; debit
  balances 9,737,481.5222 + loss = 12,080,509.6086 = credit balances. The 301.3960 explanation above is unchanged
  (entry 20260005115 is still the only line on heading 304).

## Posting verification (round 3, 2026-12-20)

The ledger copy's entry read never says whether an entry is a draft (NULL). The only recorded read of SmartLife's own
journal list with every entry's state is the capture of 2026-12-10 12:53:21 UTC
(`data/smartlife-capture/journal-entries.json`, SHA-256 5e001c5d...d54b): 11,133 entries, ids 5 to 11677, 12 drafts,
which are exactly the 12 stored as 'unposted'. v33 records it in `acc_fr_posting_checks` and counts a NULL entry as
posted only when its id is covered. 106 entries of 2026 (ids 11678 to 11783, dated 2026-07-31 to 2026-12-31, debit
476,678.1884 = credit) were never checked: the reports leave them out by default, show them as "not confirmed as
posted", and never call a report complete while they exist. "Include entries not confirmed as posted" adds them.

| 2026 | Confirmed entries only (default) | Including the 106 unconfirmed |
|---|---|---|
| Trial balance, each side | 30,613,156.6825 | 31,089,834.8709 |
| Assets | 6,823,847.3938 | 6,934,690.6990 |
| Liabilities and equity | 9,155,597.8081 | 9,277,718.7854 |
| Net loss | 2,331,750.4143 | 2,343,028.0864 |

Both columns balance (assets = liabilities and equity - loss). Confirming the 106 needs SmartLife's journal list
(or the accountant's review of those entries) recorded as a new row of `acc_fr_posting_checks`.

## Cutover 2026-12-20 (re-checked read-only the same day)

Production now has the cutover date 2026-12-20 and the native opening entry JE-2026-00001 (source type
'opening_balance', 163 account lines plus a 0.0001 rounding line on 5010808). The reports read:

- before the cutover: the imported ledger only (the 2026 opening entry plus the imported movement up to 2026-12-19);
- from the cutover: the native ledger's movement only. JE-2026-00001 restates the imported closing and is never
  counted (with its rounding line); imported entries dated on or after 2026-12-20 are not counted either (one exists).

No native entry other than the opening is posted after the cutover yet, so the 2026 default figures are unchanged
(trial balance 30,613,156.6825 each side, assets 6,823,847.3938, net loss 2,331,750.4143). Including the
unconfirmed entries now gives 31,087,384.8709 each side, assets 6,937,140.6990 and net loss 2,340,578.0864 (the
imported entry dated after the cutover is no longer counted). Shown to four decimals per account, the imported
balances add up to -0.0001: the financial position shows that difference and names it as rounding (the ledger
balances at full precision); it is the same 0.0001 that JE-2026-00001 carries on 5010808.

## Checks, not verdicts (round 4, 2026-12-20)

The reports no longer say "complete", "reconciled" or "verified". Each shows its figures and a checks panel: ledger
debit = credit (with the difference), journals that do not balance on their own, journal headers without lines,
lines without an account number, lines that reach no account row, entries left out (drafts, unknown statuses),
imported entries whose posting state no evidence confirms, accounts whose type does not fit their heading, and the
fiscal year's opening against the previous year's closing. A check that finds nothing does not prove the figures are
right; a finding is shown beside the figures and never hides them.

Posting state: the id-range rule above was removed. Evidence is recorded per entry (`acc_fr_posting_evidence`, loaded
by the final import after the SmartLife freeze; nothing is seeded). Until then every imported 2026 entry stored without
a status is counted and disclosed as unconfirmed; "Leave out entries whose posting is not confirmed" removes them.
Default 2026 figures (read-only, 2026-12-20): trial balance 31,087,384.8709 each side, assets 6,937,140.6990,
liabilities and equity 9,277,718.7854, net loss 2,340,578.0864. Checks on production for 2026: no journal out of
balance on its own, no header without lines, no line without an account, no type conflict, and the 2026 opening carries
the 2025 closing (equity difference not explained by the result: 0.000008, rounding of 13-decimal values).
