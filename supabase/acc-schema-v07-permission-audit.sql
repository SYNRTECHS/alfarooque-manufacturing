-- acc-schema-v07-permission-audit.sql
-- Audit trail for Settings -> Accounting Users & Permissions. One row per module whose per-user permission changed:
-- who changed it, for whom, and the stored value before and after.
--
-- Additive only: one new table. Permissions themselves stay where they already live (app_permissions.module_access,
-- erp_role_permissions); nothing existing is altered. RLS is on with no policies, so only the server (service role)
-- can read or write it. Rollback: drop table public.acc_permission_audit.

create table if not exists public.acc_permission_audit (
  id              bigserial primary key,
  app_id          text        not null,
  actor_user_id   uuid,
  actor_email     text,
  target_user_id  uuid        not null,
  module_id       text        not null,
  before_value    jsonb,
  after_value     jsonb,
  created_at      timestamptz not null default now()
);

create index if not exists idx_acc_permission_audit_target on public.acc_permission_audit (target_user_id, created_at desc);

alter table public.acc_permission_audit enable row level security;
revoke all on public.acc_permission_audit from anon, authenticated;
grant select, insert on public.acc_permission_audit to service_role;
grant usage, select on sequence public.acc_permission_audit_id_seq to service_role;

comment on table public.acc_permission_audit is
  'Per-module changes made in Accounting Settings -> Users & Permissions. Append-only from the app (no update/delete grant).';
