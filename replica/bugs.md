# Findings of the independent review (Codex) and what was done

Review of 2026-12-14. Codex ran read-only, without its connectors. Its shell could not read the local checkout, so it
worked from a partial copy of the deployed Accounting source and from the repository documents: the review is partial.
Commit 45db7fe (full-page invoice forms) was **not** reviewed by it. Every claim below was checked against the real
code before anything was changed.

| ID | Severity | Claim | Checked | Result |
|---|---|---|---|---|
| C1 | S1 (as claimed) | A deactivated or unapproved administrator keeps full access until the session cookie expires: the permission helpers returned "allowed" for an admin session before reading the user row | True. `apps/shared/authorization.js`, `apps/shared/moduleAuthorization.js` | **Fixed**: the user row is read for administrators too; tests added. Not covered yet: `userAdminHandlers.adminSession` and the page gate in `middleware.js` still trust the session role alone |
| C2 | S2 | A document date was taken through `Date` and UTC, so a timestamp just after midnight in Riyadh became the day before | True in the code. `apps/shared/financialRecords.js`. SmartLife sends dates without an offset and the sync runs in UTC, so stored dates were not affected in practice | **Fixed**: a value that starts with a calendar date keeps it; test added |
| C3 | S3 | An access list containing an empty entry crashed Add User | True. `apps/shared/userAdminHandlers.js` | **Fixed**; test added |
| C4 | S1 (as claimed) | An amount that is not a plain number (for example `1,150.00`) is stored as 0 by the import | True in the code (`financialRecords.js`, `accountBalanceSnapshot.js`, `accountBalanceHistory.js`). SmartLife sends plain decimals; the imported totals were reconciled to SmartLife to the halala on 2026-12-10 and 2026-12-14 | **Open, S3**: no wrong figure is known. To do: refuse and report such a row instead of storing 0 |
| C5 | S2 | A source record without any identifier gets an identity from a hash of its content, so a later change makes a second record | True in the code. Every SmartLife sale and purchase carries an `id`, so the fallback is not used by the stored data | **Open, S4** |
| C6 | S3 | The daily balance snapshot uses the UTC date: between 00:00 and 03:00 Riyadh time it is filed under the previous day | True. `accountBalanceHistory.js` | **Open, S3** |
| C7 | S3 | Buttons whose text contains "Remove" or "Delete" are hidden from users without the delete permission, including unrelated ones such as "Remove filter" | Not checked | **To check**. The new invoice form has a "Remove" button per line: check it with a role that cannot delete |
| C8 | matrix | Purchase orders are not "not built": the Inventory app has a Purchase Orders page and service | True. `apps/inventory/app/(protected)/purchase-orders`, `apps/inventory/app/api/purchase-orders` | `replica/features.csv` corrected to partial (not linked to an Accounting purchase invoice; not exercised) |
| C9 | flow | Stock could move twice if a delivery (Inventory goods issue) and the posting of the invoice (Accounting) both issue the same goods | Not checked; posting is off in production | **To check before posting is switched on** |
| C10 | flow | Statements match a party by name (trimmed, case-insensitive): two parties with the same name would share one statement | Not checked | **To check** |

Codex's verdict on the cutover: no-go on the evidence it could see. That agrees with our own state: posting is off,
the accountant's approvals and the ZATCA onboarding are outstanding.

## Second review: the change of 2026-12-14 evening (customers and suppliers, shared fixes, invoice form)

Codex received the whole change as text (no file access needed) and reviewed it. Each claim was checked.

| ID | Severity | Claim | Result |
|---|---|---|---|
| R1 | S2 | Choosing another customer on the invoice form kept the previous buyer's street, building number, district and postal code | True. **Fixed**: the national address is cleared when a customer is chosen |
| R2 | S3 | The customer list on the invoice form could not be used from the keyboard: it closed 150 ms after focus left the field, no arrow keys | True. **Fixed**: arrows move through the options, Enter chooses, Escape closes; the list closes only when focus leaves the picker |
| R3 | S3 | After a lost answer from the server the customer form said "Nothing was saved", which it cannot know | True. **Fixed**: the message says the outcome is unknown and to check the list |
| R4 | S2 | A demoted administrator keeps administrator rights through the existing session: only active and approved are re-read, not the role | True. **Open**: the session role comes from the platform role, or from the application grant, or from the master account rule of each app, so a correct check needs all three in the shared helper. Deactivation is the immediate way to cut access and now works |
| R5 | S2 | Two people creating the same customer at the same moment both pass the duplicate warning | True. **Open, S3**: the warning is a help, not a uniqueness rule; the tables have no unique name or VAT number and QuotePro writes them too |
| R6 | S2 | A confirmed "keep both" that is retried after a lost answer creates one more row | True. **Open, S3**: needs an idempotency key on create |
| R7 | S2 | The duplicate check compares one name column: a party stored under its Arabic name can be created again under the English one | True. **Open, S3** |
| R8 | S2 | Editing one field can also rewrite another whose stored value is not in normal form (spaces, a foreign tax number with a dash) | True. **Open, S3**: send only the fields the user changed |
| R9 | S3 | A slow "save as new customer" answer could mark the wrong party if the user typed another name meanwhile; a status change could reload the list with old filters | Plausible, not reproduced. **To check** |
| R10 | S1 (first fix) | My first fix of C1 denied access when the administrator's user row was missing or could not be read | Changed before release: access is denied only when the row says inactive or unapproved, so the master account cannot be locked out by a failed read |
| C7 | S3 | "Remove" on an invoice line was hidden from users without the delete permission | True (the shared gate hides any control containing "remove"). **Fixed** for the invoice line button; the gate's word matching itself is unchanged |

## Third review: receivables and payables ageing (2026-12-14)

| ID | Severity | Claim | Result |
|---|---|---|---|
| A1 | S2 | "Try again" was not cancellable: an old answer could replace the report of a newer date, and Excel would export it | True. **Fixed**: the retry goes through the loading effect |
| A2 | S2 | Print and Excel stayed available while another date was loading, carrying the previous date | True. **Fixed**: hidden while loading or after an error |
| A3 | S3 | The printed date was the UTC date: the day before between 00:00 and 03:00 company time | True. **Fixed** |
| A4 | S3 | An amount above about 70 trillion can lose a halala in the conversion | True in arithmetic, far outside any real balance. **Open, S4** |
| A5 | S4 | A number written with an exponent can round twice | **Open, S4**: the database does not return exponents |
| A6 | S4 | The Excel file has the buckets but not the combined "Overdue" figure shown on screen | **Open, S4** |
| A7 | note | A past as-of date ages today's balances, because the register keeps no balance history | Known limit, stated on the page and in the test (507.00 against 706.99 for the fixture) |

Correction of the first assessment: an ageing table already existed in Reports > Books (commit c2b2da9). The new pages
use the same database function and add the customer and supplier views, the per-document list and the Excel export.

## Fourth review: migration v25, vouchers, transfers, manual journals (2026-12-15)

Codex reviewed the whole migration as text. Each claim was checked and, where true, fixed with a test that failed
before the fix (9 tests) and passes after.

| ID | Severity | Claim | Result |
|---|---|---|---|
| V1 | S1 | Under REPEATABLE READ two allocations to one imported document could both see the old open amount | True in theory (production runs READ COMMITTED). **Fixed**: every writing function refuses any other isolation level (`ISOLATION_NOT_SUPPORTED`) |
| V2 | S2 | A cash/bank account could be remapped while a voucher posts, or while a draft uses it, or after a journal posted to it | True. **Fixed**: shared lock during posting; remap refused while any voucher uses it or entries exist on its chart account |
| V3 | S2 | A reversal dated in the future removed the allocations at once | True. **Fixed**: no reversal date after today (company date) |
| V4 | S3 | Deleting a draft freed its idempotency key, so a late retry created the voucher again | True. **Fixed**: the key is kept and the retry answers `VOUCHER_DELETED` |
| V5 | S3 | The migration dropped an older attachment constraint by name without checking it | True. **Fixed**: the definition is compared first; anything unexpected stops the migration |
| V6 | S1 (to check) | The reversal calls the journal helper with 8 arguments | False: the helper has 8 parameters (v18) and the tests run it |
| V7 | S2 | Reversal ignored a credit later paid out on an imported document | True. **Fixed**: refused until that payout is reversed |
| V8 | S2 | NULL or NaN amounts passed the checks (`NaN <= 0` is false in PostgreSQL) | True. **Fixed**: one amount check refuses NaN, infinity, null, negative and a third decimal; the tables refuse NaN too |
| V9 | S2 | Allocation did not compare the voucher date with the cutover | Cannot happen through the cutover function; **check added** anyway |
| V10 | S2 | Older path (v05): an invoice line with `unit_price 'NaN'` reaches the database and posts a NaN journal | True in the database. **Not reachable through the app**: the server refuses NaN, infinity and exponent forms before the call (checked). Payment amounts are passed through and saved only by a later comparison. **Open, S3**: an additive hardening migration for v05/v12/v14/v19 |
| V11 | S3 | `acc_reverse_payment` on a voucher receipt over a native invoice answers `CREDIT_ALREADY_USED`, not `USE_VOUCHER_REVERSAL` | True; refused either way, nothing written. The voucher routes check the payment's voucher before calling it |

Real two-connection check on the isolated PostgreSQL 17 (127.0.0.1:5433, the whole migration chain v05 to v25
applied): the same voucher posted twice at once gives one number, one payment and one entry; two vouchers racing for
one native or imported invoice never overpay; two advances allocated at once never overpay; post and reverse at once
give one reversal; a remap during a post is consistent. 6 of 6 passed.

## Fifth review: receipt and payment voucher pages and routes (2026-12-15)

| ID | Severity | Claim | Result |
|---|---|---|---|
| P1 | S2 | `12,50` was read as 1250 and `1,,2` as 12 | True. **Fixed**: one shared amount parser (plain decimals, 2 places, valid thousands groups only) on page and server |
| P2 | S2 | A ticked document could vanish from the table after a party change but stay in the totals | True. **Fixed**: shown as unresolved with a remove button; saving refused until resolved |
| P3 | S2 | A ticked document with a blank amount was silently left as an advance | True. **Fixed**: refused |
| P4 | S2 | Edits made while saving were lost | True. **Fixed**: the form is locked while a request runs |
| P5 | S2 | A new party kept the previous party's VAT number and reference | True. **Fixed** |
| P6, P7 | S3 | Create without an idempotency key reached the database; long keys were cut and could collide | True. **Fixed**: both refused |
| P8 | S3 | A description-only account line was silently dropped | True. **Fixed**: an incomplete line is refused |
| P9 | S3 | Unknown database detail text was echoed to the client | True. **Fixed**: only known values pass |
| P10 | S2 | A missing version reached post, reverse and allocate | True. **Fixed**: refused before the database |
| P11 | S2 | The create key was lost on reload, so a retry after a lost answer could duplicate | True. **Fixed**: kept for the form session |
| P12 | S2 | Routes behind the middleware might skip the permission check | False: a test calls all 35 handlers without a session, each answers 401 |
| P13 | S2 | Excel formula injection through party or reference | False: cells are written as text (tested) |

## Sixth review: expenses, banking and transfers, manual journals, voucher integration (2026-12-15)

Codex reviewed the change read-only. Each finding got a test first; the tests for E1 to E5 failed on the old code.
Suite after the fixes: 683 tests, 676 pass, 7 skipped, 0 fail. Pages not yet rendered in a browser at 375 px or RTL.

| ID | Severity | Claim | Result |
|---|---|---|---|
| E1 | S2 | The VAT check turned an expense-VAT function error (42883 / PGRST202) into zero expense VAT shown as available | True. **Fixed**: any failure means "not read" with a warning; only a confirmed missing `acc_vouchers` means "not installed" |
| E2 | S2 | With expense VAT unavailable, expense ledger entries still moved to the input side, leaving an unexplained difference | True. **Fixed**: they move only when the expense documents were read |
| E3 | S2 | All four editors posted a draft after a replayed save | True. **Fixed**: a replayed create opens the draft; posting is a separate click |
| E4 | S3 | Editors and draft delete navigated after the user had left the page | True. **Fixed**: navigation guarded |
| E5 | S3 | Payment history came back empty on a database without v25 (`voucher_id` missing) | True. **Fixed**: reads again without the column |
| E6 | S3 | An invalid `as_of` on balances was silently dropped | True. **Fixed**: refused with 400 `INVALID_DATE` |
| E7 | S2 (to check) | Journal control-account permission could come from the request body | False: derived from the Manage permission on the server only (tested) |
| E8 | S3 (to check) | Blockers queried before the voucher kind check | False: another kind answers `NOT_FOUND` first (tested) |
| E9 | S2 (to check) | Party statement counted an allocated receipt twice | False: documents 45, advance 700, net −655 (tested) |

## Live check of b865674 (2026-12-17, read only, nothing saved)

Signed in as the owner on accounting.alfarooque.com: Expenses, Cash & bank, Transfers, Journal entries and the three
new forms render with no `undefined`, `NaN` or stuck loading; posting is switched off and only "Save draft" shows.
All new APIs answer JSON; `as_of=2026-02-30` answers 400 `INVALID_DATE`.

| ID | Severity | Claim | Result |
|---|---|---|---|
| L1 | S3 | At 00:16 Riyadh time on 17 December the cash and bank balances were taken on 16 December: with no `as_of` the database used its UTC `current_date` | True (seen live). **Fixed**: no `as_of` now means today in the company's time zone; regression test with the clock at 2026-12-16 21:16 UTC |

## Seventh review: purchase order to purchase invoice, migration v26 (2026-12-17)

Codex reviewed the change read-only. Each fixed finding got a database test in
`apps/accounting/lib/billFromPurchaseOrder.db.test.js` (9 tests). An invoice made from an order never receives stock:
goods arrive only through Inventory goods receipts, so the stock is never counted twice.

| ID | Severity | Claim | Result |
|---|---|---|---|
| P1 | S2 | A missing or null VAT rate prefilled 0% VAT | True. **Fixed**: no settings row or a null rate means 15; a configured 0 stays 0; a failed settings read is an error |
| P2 | S2 | Deleting a draft frees its idempotency key, so a retry makes a new bill | True, but older than this change (v05 `acc_delete_bill`). **Open**, S3 in practice: drafts only, nothing posted |
| P3 | S2 | After a reversal and a replacement, retrying the first request answered "already invoiced" | True. **Fixed**: the key is resolved first, before the order checks |
| P4 | S2 | The conversion accepted items that are not on the order | True. **Fixed**: every product or material line must be on the order (`PO_ITEM_NOT_ON_ORDER`); freight and other charge lines stay allowed. The supplier name is free text and is not matched to the order's supplier |
| P5 | S3 | Keys longer than 120 characters were cut, so two keys could collide | True. **Fixed**: refused with 400 `INVALID_IDEMPOTENCY_KEY` |
| P6 | S3 | An empty or false `purchase_order_id` skipped the conversion rules | True. **Fixed**: any supplied value takes the conversion path and is checked |
| P7 | S3 | Text typed into a field could be read as one of our `ACC:` error codes | True. **Fixed**: the code is read only from errors raised by our own functions (SQLSTATE P0001) |

## Inventory stock documents: first and second review (2026-12-17)

First review (inv-1) of the interrupted Inventory work: 8 S1, 10 S2, 2 S3. The main S1 was that stock documents were
written in several separate requests with no lock or idempotency. The work was rewritten so that each stock document is
one database transaction (`supabase/inv-schema-v13-stock-transactions.sql`). Second review (inv-2) of that rewrite: 14
of the 20 first-review findings were fixed and 6 partly; it listed 16 findings still open. Each fix below has a test
(`apps/inventory/lib/*.test.js`, `apps/accounting/lib/stockMoveLocks.db.test.js`). The locking fixes were also raced with
two connections on the isolated PostgreSQL 17 (`isolated/inv-race.js` in the session scratchpad): 6 of 6 pass.

| ID | Severity | Claim | Result |
|---|---|---|---|
| I1 | S1 | Two moves of one item in different warehouses could leave the item total wrong | True. **Fixed**: every stock change (Inventory and Accounting) locks the item row first (`inv_item_lock`) |
| I2 | S1 | Accounting could take stock that Inventory had reserved | True. **Fixed**: `acc-schema-v27` refuses it (`ACC:STOCK_RESERVED`, 409) and adds the table rule reserved <= on hand |
| I3 | S1 | A request without an Idempotency-Key could post twice on retry | True. **Fixed**: the key is required on every stock document create; the purchase order form now sends one |
| I4 | S1 | A retry racing a receipt deletion could post the receipt again | True. **Fixed**: posting and deleting take the same lock on the key |
| I5 | S1 | The item importer could overwrite a user's edit made while it ran | True. **Fixed**: the update also matches the values it read; a changed row is kept and reported |
| I6 | S2 | The same key with a different payload replayed the first document | True. **Fixed**: refused (`KEY_REUSED`, 409); the fingerprint includes the user |
| I7 | S2 | Deleting a receipt left the average cost of the remaining stock wrong | True. **Fixed**: the cost is reversed; refused when the remaining value would be negative |
| I8 | S2 | An order line could be received above the ordered quantity | True. **Fixed**: refused (`PO_OVER_RECEIPT`) |
| I9 | S2 | Description-only order lines kept an order partial for ever | True. **Fixed**: only product and material lines count |
| I10 | S2 | Deactivation could slip through an edit-only permission in a race | True. **Fixed**: writing inactive always needs the delete permission |
| I11 | S2 | A deleted shared supplier could reappear as an editable local supplier | True. **Fixed** |
| I12 | S2 | The importer's check accepted a wrong index with the right name | True. **Fixed**: it checks columns, their order, uniqueness and the predicate |
| I13 | S2 | Partial edits of materials, warehouses and suppliers blanked other fields | True. **Fixed**: only the fields sent change |
| I14 | S2 | The grant sweep could change grants of unrelated inv_ functions | True in principle (production has none). **Fixed**: the functions are listed by name |
| I15 | S3 | The lock order differed between posting and deleting | True. **Fixed**: one order (item UUID, then warehouse) |
| I16 | S3 | Categories, products and settings showed "no data" while loading or after an error | True. **Fixed**: separate loading, error-with-retry and empty states |
| I17 | S2 | The Projects app writes its own stock reservations in separate steps | True (found during the fix). **Fixed** in inv-schema-v14 (see below) |

Third review (inv-3) of the fixes: 9 confirmed fixed, 7 partly; 6 new findings. Fixed after it, each with a test:
- A deleted receipt that leaves no quantity but a negative value is refused (`VALUATION_REVERSAL`).
- The last cost skips receipts deleted earlier.
- The over-receipt check rounds to 4 decimals like the stored quantity, and the table rule `qty_received <= qty_ordered` was added.
- Constraint lookups name their table.
- The purchase order form keeps its key across a failed save and a reopened form; the key changes only after a saved order.

Accepted and recorded, not fixed:
- Two item imports running at the same time could leave a stale edit snapshot. The importer is a command run by one operator, one run at a time.
- The average cost is stored with 4 decimals, so reversing a very large receipt beside a tiny one carries rounding.
- The grant list matches functions by name. Production had no other `inv_` functions on 2026-12-17.
- A product and a material sharing one UUID would tie in the lock order. This is a theoretical UUID collision.

## Projects sales orders: stock and invoice through database functions (2026-12-17)

Found while fixing I17. The sales order route wrote stock, movements and the invoice tables itself:
- The invoice was created with VAT 0.
- "Mark paid" set the Accounting invoice to Paid with no payment recorded.
- A cancel changed the invoice status and the stock directly.

Now each action (reserve, deliver, invoice, paid, cancel) is one transaction under the order lock (`so_transition`,
`supabase/inv-schema-v14-sales-order-transitions.sql`), through the Inventory v13 functions and `acc_save_invoice`.
- The order shows Paid only when Accounting shows the invoice as Paid.
- An order cannot be cancelled while its invoice is open.
- Its lines change only while it is Draft.

Codex so-1: 3 S1, 3 S2, 2 S3. so-2 confirmed all eight fixed and found 1 S1, 3 S2 and 2 S3 new; those are fixed too:
- delete and edit act only on a Draft order, in one statement;
- a reservation must belong to its order, with one line per reservation;
- a database trigger locks the lines once the order leaves Draft;
- refusal codes are read only from SQLSTATE P0001, matched exactly;
- the order screen shows an error when its lines fail to load.

Tests: 5 database tests in `apps/inventory/lib/salesOrderTransitions.db.test.js`, 4 unit tests in
`apps/projects/lib/salesOrderFlow.test.js`. Production had no sales orders.

## Human Resources workspace in Accounting: three reviews (2026-12-17)

New HR core (supabase/hr-schema-v01-core.sql, apps/accounting /hr). Codex hr-1 found 3 S1, 8 S2 and 2 S3:
- import snapshots carried salary and ID data past the field masks;
- re-typing a document unlocked identity numbers;
- the self-service record ignored HR permissions.

hr-2 confirmed most fixed and left one S1, a re-typing race. hr-3 confirmed no S1 remains; the last S2, concurrent
organisation and employee changes, was then fixed: employee writes hold the referenced units FOR SHARE. A
two-connection test on PostgreSQL 17 passes.

Fixed, each with a test:
- Import snapshots never leave the database in JSON.
- A re-import never overwrites an existing row.
- Identity documents are created, edited or re-typed only with identity access, checked under the row lock.
- Self-service masks salary, bank and ID fields by the caller's permissions, and the record is bound to the caller.
- Number search is gated for identity documents only.
- File replacement and identity rules are checked under lock, and the table constraint is complete.
- HR logs carry error codes only, never database text.
- Leavers are counted from status history, so a return does not erase them.
- Status changes cannot be future-dated.
- Departments or sections with active employees cannot move.
- Reactivation needs active, consistent units.
- The export refuses to cut rows silently.
- One business date (Riyadh) is used throughout.

Accepted residuals:
- Two administrators editing the same user's permissions at the same moment could restore a just-revoked HR grant.
- The HR workspace switch stays hidden when the permission lookup fails; nothing is exposed.
- A re-import that reuses an idempotency key reports "replayed" without "source_exists".
