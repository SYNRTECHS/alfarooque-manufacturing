# Accounting backup and recovery

Checked 2026-12-22 for the Supabase project `yvzczhyluzkuhsnfckob` (region ap-south-1, Postgres 17).

## What is verified
- Project status: ACTIVE_HEALTHY.
- Organisation plan: Pro. Supabase's Pro plan includes automatic daily database backups, kept for 7 days (per Supabase's published plan terms).
- The application can export the books on demand: Settings -> Data export (administrators only, 18 datasets, CSV or Excel, every download logged in the audit history). It is an archive of business data, not a database backup, and it holds no secrets.
- Every migration since v38 is additive, applied from a committed file after an md5 check, with its rollback written in the file header.

## What could not be verified from here
- Whether Point-in-Time Recovery (a paid add-on) is switched on. The connector does not expose it. Without it, the recovery point is the last daily backup (up to 24 hours of changes).
- The time the daily backup runs, and that a restore has ever been rehearsed.

## Recovery procedure (owner action in the Supabase dashboard)
1. Stop writes: switch the three native posting switches off in Accounting setup (they are off today) and tell users not to post.
2. Dashboard -> Database -> Backups: choose the backup (or the PITR time) before the problem. Restore replaces the whole database; everything after that point is lost, so first export what is needed from Settings -> Data export or the SQL editor.
3. After the restore, check: `select count(*) from acc_ledger_audit;` and the trial balance (Reports -> Books Reports -> Trial balance) against the last printed one; confirm migrations v38 to v46 are present in `supabase_migrations.schema_migrations`.
4. Redeploy is not needed: the application keeps no state outside the database.

## Recommended before cutover (owner decisions)
- Confirm PITR is on, or accept a recovery point of up to one day.
- Rehearse one restore into a throwaway project and write down how long it takes.
- Take a manual Data export of the chart of accounts, ledger lines of the year and all documents on the cutover day, and keep it outside Supabase.
