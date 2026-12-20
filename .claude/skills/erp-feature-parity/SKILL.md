---
name: erp-feature-parity
description: Close the gap between SmartLife ERP and the Alfarooque ERP (accounting.alfarooque.com and the sibling apps). Use for feature discovery, page-by-page comparison, implementing missing pages, reports, record views, filters and exports, reconciling data against the preserved SmartLife copy, functional testing and live production verification. Triggers - "feature parity", "same as SmartLife", "missing page", "missing report", "compare with SmartLife", "completion matrix".
---

# ERP feature parity

Goal: every SmartLife module, page, report, record view, filter, button and business operation has a working
equivalent in our own ERP, in our own design, on our own database. A page that exists is not a feature that works.

This skill adds a method. It does not replace `CLAUDE.md` or `erp-check-manufacturing`; where they differ, the
stricter rule applies.

## Fixed rules

- SmartLife is read-only. Never create, change or delete anything there.
- External synchronization from SmartLife is switched off for good (owner decision, 2026-12-20). Do not turn it
  back on. Historical data comes from the preserved copy in our database and the archive folders.
- Never fabricate a figure, a record or a balancing entry. A difference is shown and explained.
- No production test transactions. Tests run on the isolated database (`127.0.0.1:5433`) or PGlite.
- ZATCA is owned by Codex (owner decision, 2026-12-20). Do not edit, merge or deploy ZATCA files; never overwrite
  uncommitted ZATCA work in the shared checkout.
- Another session may be committing in the same checkout. Commit only your own files by explicit path. Deploy
  Accounting only from the latest `origin/main`, never from an older commit.
- Company name on reports, PDFs, print and exports comes from settings (English: "Ismail Al Farooque Wooden
  Industries Company"). Never hard-code it.

## Sources of truth

| What | Where |
|---|---|
| SmartLife screen inventory (182 screens) and gap list with 27 release groups | `replica/gap-list.md` |
| Imported ledger copy | `erp_smartlife_journal_entries`, `erp_smartlife_journal_lines` |
| Imported documents and lines | `erp_financial_source_records`, `erp_source_document_details` |
| Imported payments, vouchers | `acc_source_payments`, `acc_source_vouchers` |
| Stock movements, attachments, HR archive | `Documents\AlFarooque-SmartLife-Archive\` (see memory notes) |
| Opening stock reconciliation | `docs/inventory-opening-stock-reconciliation.md` |
| Known defects and their causes | `ERP_ERRORS.md` |

## Method, per page or report

1. **Find the requirement.** Locate the screen in `replica/gap-list.md`. Note its filters, columns, totals, record
   view, actions and exports. Use the owner's screenshots when they exist.
2. **Find what exists.** Check the app route, the API route and the database function. Check builder worktrees
   under `.claude/worktrees/` before writing anything new: the feature may already be built and waiting for review.
3. **State the status** with one of: Complete, Missing, Partially implemented, Incorrect data, Incorrect
   functionality, Blocked by source access. Complete means verified in production while signed in.
4. **Build the gap** in the layer that owns it: database function for calculations and rules, API route for
   permission and shape, page for display. Native pages are the default navigation; old snapshot routes redirect.
5. **Reconcile data** against the preserved copy with the same filters and dates: counts, totals to the halala,
   and a sample of individual records. Report any difference with its cause.
6. **Test**: unit and database tests (`node --test`), two-connection race tests for anything that locks or
   approves, the app build, then the real page in a browser (filters, record view, export file opened and read,
   Arabic and English, console and network errors).
7. **Release** one verified group at a time: independent review with no blocking defect, merge, migration
   (additive only, staged and checksum-checked), deploy the one affected app, verify live while signed in.
8. **Update the matrix** in `replica/gap-list.md` only after the live check.

## Report format

Per group: what was required, what now works in production, how it was verified (test counts, reconciled totals,
live checks), what is still missing, and any decision only the owner or the accountant can make.
