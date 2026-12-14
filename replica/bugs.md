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
