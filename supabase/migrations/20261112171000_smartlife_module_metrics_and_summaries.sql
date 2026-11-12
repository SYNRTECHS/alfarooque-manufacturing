-- Additive. Per-module sync metrics (what SmartERP reported vs what is stored, newest source id) and a
-- replaced-in-place store for SmartERP's two summary endpoints (product balances, inventory movements),
-- which return aggregates rather than id-keyed lists. RLS is enabled with no policies: server-side
-- service-role access only, like the other erp_smartlife_* tables.
alter table public.crm_integration_module_status
  add column if not exists source_total integer,
  add column if not exists source_latest_id bigint,
  add column if not exists stored_count integer;

create table if not exists public.erp_smartlife_summaries (
  tenant_id text not null,
  summary_key text not null,
  payload jsonb not null,
  synced_at timestamptz not null default now(),
  primary key (tenant_id, summary_key)
);
alter table public.erp_smartlife_summaries enable row level security;
