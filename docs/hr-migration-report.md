# SmartLife HR → Alfarooque HR: migration report

Status on 2026-12-17. Counts only; this document holds no personal data. The original data stays in the encrypted
archive (`Documents\AlFarooque-SmartLife-Archive\hr\`, 9 files `smartlife-hr-20261217-batch-NN.afhr`, 12,905 entries,
every checksum verified). Only the owner's Windows account can decrypt it (DPAPI-protected key).

## Captured from SmartLife HR (read-only)

- 148 menu screens mapped; 128 of 138 data screens captured, plus every per-employee page for all 80 employees (profile,
  finance, documents, dependents, movements).
- One incidental write happened during the capture: the salary-archive screen's own background request saved its
  table display settings once (`/ajax/smart_tables`). It is a display preference, not business data; further calls
  were blocked. Capture rule since then: SmartLife pages are read through plain requests or sandboxed frames, never by
  running their scripts, and every non-GET request a page tries is refused (see the ERP skill).

## Imported into production (hr-schema-v01)

| What | Imported | Notes |
|---|---|---|
| Employees | 80 (38 active, 42 inactive, 1 volunteer) | Active basic salary total 124,569.00 = SmartLife dashboard |
| Branches / departments / sections / job titles / work locations | 10 / 6 / 5 / 31 / 7 | Same counts as SmartLife's dashboard |
| Manager links | 73 | 4 managers who have left are not linked (an active employee cannot report to an inactive one) |
| Employee documents with files | 153 for 68 employees | 59 iqama, 4 national ID, 48 passport, 41 contract, 1 CV; checksums verified in the database |

Adjustments (the original values are kept in each row's import snapshot, which the application never returns):

- 4 employees: SmartLife branch differed from their department's branch; the branch of the department is used.
- 1 employee: an invalid birth date was left empty.
- 6 employees assigned to "all branches" in SmartLife have no branch.
- ID type from the number: starting with 1 → national ID, with 2 → iqama.
- A later import never overwrites an imported row (it reports the row as existing).

## Payroll history: none exists in SmartLife HR

Checked in the captured responses, not assumed:

- `/payroll/get_employees_salaries_archive_filter`: 88 requests (every month 2021-01 to 2026-12, each year, no filter),
  all HTTP 200 with 0 rows.
- `/employees/emp_profile/payroll_archive`: 641 requests (80 employees × all years and each year 2021-2026), all HTTP
  200 with 0 rows.
- The "payroll summary" HR report (`report_type=payroll_summary1`) only returns its employee picker (id, name).
- Per-employee allowances (provisions), salary increases, dues, advances and transfers: 0 rows; deductions: 3 rows.

Conclusion: SmartLife HR never processed payroll for the company; salary payments were recorded in SmartLife
accounting (journal entries), whose ledger copy is already in our database. No payroll records are created from it.

## Data present but not imported yet (needs the HR leave and attendance release)

- Leave balance archive: 228 rows (76 responses); leave requests: 1.
- Attendance: yearly summaries for all employees (339 responses) and the monthly attendance status table, 72 months ×
  38 employees.
- Dependents: 161 rows across the 80 employee pages (the count may include each table's header row).

## Attachments: all 474 captured files reconciled

| Category | Files | Status |
|---|---|---|
| Employee slot documents (ID copy, passport, contract, ID proof, CV) | 180 | 153 imported; 26 over the current 4 MB file limit and 1 unsupported type wait for private file storage |
| Employee files linked from profiles (photos and "other documents") | about 73 | Not imported yet |
| Company documents | 18 | Not imported yet (company documents area) |
| Circular / announcement attachments | 9 | Not imported yet (circulars module) |
| Employee request attachments | 11 | Not imported yet (requests module) |
| Exact duplicates (same checksum as another file) | 35 | Not imported (kept in the archive) |
| Report exports, leave export, UI asset | 8 | Not documents; not imported |

The remaining files are imported when private file storage with larger validated limits replaces the 4 MB in-table
limit, and when their modules exist. Original file names, employee links and checksums are kept.
