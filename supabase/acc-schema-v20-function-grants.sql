-- ============================================================================
-- acc-schema-v20-function-grants.sql
--
-- Accounting and SmartLife-copy functions are server-only: the apps call them with the service role and nothing
-- else may. On Supabase a function created in schema public receives EXECUTE for anon and authenticated through
-- the project's default privileges, so a migration that does not revoke it leaves the function callable through
-- the public API. Found on 2026-12-11 after v05-v18 were applied: acc_invoice_doc, acc_bill_doc and
-- acc_compute_line were callable (they are SECURITY INVOKER and every table has row level security without
-- policies, so no row was readable; this closes the gap anyway).
--
-- This file is a sweep, not a definition: it changes privileges only, on every function in schema public whose
-- name starts with acc_ or erp_. It is safe to run again at any time, in any order, and should be run after any
-- later migration that adds such functions.
-- ============================================================================

do $grants$
declare
  f record;
  r text;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and (p.proname like 'acc\_%' or p.proname like 'erp\_%')
  loop
    execute format('revoke all on function %s from public', f.sig);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f.sig, r);
      end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
end
$grants$;
