-- Additive: numeric view of the SmartERP source id so synchronized lists can be ordered newest-first
-- (text ordering would sort "100" before "9"). No existing data or columns are changed.
alter table public.crm_record_mappings
  add column if not exists source_record_num bigint
  generated always as (case when source_record_id ~ '^[0-9]{1,15}$' then source_record_id::bigint end) stored;

create index if not exists crm_mapping_entity_num_idx
  on public.crm_record_mappings (tenant_id, source_system, entity_type, source_record_num desc);
