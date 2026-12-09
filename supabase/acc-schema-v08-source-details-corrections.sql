-- acc-schema-v08-source-details-corrections.sql
-- Keeps imported SmartLife documents usable without SmartLife, and keeps local edits apart from source data.
--
-- 1. erp_source_document_details: the full document as SmartLife's detail read returns it (line items, quantities,
--    discounts, taxes), stored beside the list record in erp_financial_source_records. header_hash is md5 of the list
--    record at fetch time; when SmartLife changes the document the hashes differ and the backlog asks for it again.
--    A document SmartLife no longer returns is marked source_missing_at, never deleted.
-- 2. acc_source_corrections: local corrections to descriptive fields of an imported document (party shown, due date,
--    note). The source row is never modified, so a refresh cannot overwrite a correction and a correction cannot
--    corrupt the source. source_value is what SmartLife said when the correction was made; when SmartLife later says
--    something else the register shows a conflict instead of silently choosing a value.
-- 3. acc_document_register (v06) is redefined to show corrections and their conflict flag, and a reversed native
--    document no longer counts in totals (it nets to zero with its credit note, as in every report). Amounts, dates and status
--    are never corrected locally, so totals and the cutover rule are unchanged.
--
-- Additive: two new tables, one helper function, one view replaced with the same columns plus four. Rollback: re-run
-- v06 and drop the two tables and the function. Requires v06.

create table if not exists public.erp_source_document_details (
  tenant_id          text        not null default 'alfarooque',
  source_system      text        not null default 'smartlife',
  record_type        text        not null check (record_type in ('sales_invoice', 'purchase_invoice')),
  external_id        text        not null,
  detail_payload     jsonb       not null,
  header_hash        text,
  line_count         integer     not null default 0,
  fetched_via        text        not null default 'detail_read',
  fetched_at         timestamptz not null default now(),
  source_missing_at  timestamptz,
  primary key (tenant_id, source_system, record_type, external_id)
);

create table if not exists public.acc_source_corrections (
  id            bigserial primary key,
  tenant_id     text        not null default 'alfarooque',
  record_type   text        not null check (record_type in ('sales_invoice', 'purchase_invoice')),
  external_id   text        not null,
  field         text        not null check (field in ('party_name', 'due_date', 'note')),
  local_value   text,
  source_value  text,
  reason        text        not null check (length(trim(reason)) > 0),
  status        text        not null default 'active' check (status in ('active', 'withdrawn')),
  created_by    uuid,
  created_at    timestamptz not null default now(),
  withdrawn_at  timestamptz,
  withdrawn_by  uuid
);
create unique index if not exists uq_acc_source_corrections_active
  on public.acc_source_corrections (tenant_id, record_type, external_id, field) where status = 'active';

alter table public.erp_source_document_details enable row level security;
alter table public.acc_source_corrections enable row level security;
revoke all on public.erp_source_document_details, public.acc_source_corrections from anon, authenticated;
grant select, insert, update on public.erp_source_document_details, public.acc_source_corrections to service_role;
grant usage, select on sequence public.acc_source_corrections_id_seq to service_role;

-- Documents whose lines are not stored yet, or whose list record changed since the lines were stored. Ordered so a
-- run always continues where the last one stopped (no cursor to lose when a run is interrupted).
create or replace function public.acc_source_detail_backlog(p_record_type text, p_limit integer default 25)
returns table (external_id text, reason text)
language sql stable security invoker set search_path = public as $$
  select r.external_id, case when d.external_id is null then 'missing' else 'changed' end
  from public.erp_financial_source_records r
  left join public.erp_source_document_details d
    on d.tenant_id = r.tenant_id and d.source_system = r.source_system and d.record_type = r.record_type and d.external_id = r.external_id
  where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife' and r.record_type = p_record_type
    and (d.external_id is null or d.header_hash is distinct from md5(r.raw_payload::text))
  order by (d.external_id is not null), r.record_date desc nulls last, r.external_id
  limit greatest(1, least(p_limit, 200));
$$;
revoke all on function public.acc_source_detail_backlog(text, integer) from public, anon, authenticated;
grant execute on function public.acc_source_detail_backlog(text, integer) to service_role;

-- Stores one detail read. The header hash is taken from the list record in the same statement, so a list update that
-- lands between the read and the write is caught by the next backlog run. Returns 'stored', 'unchanged' or
-- 'no_header' (the list record is not imported yet; nothing is written, so details never exist without a header).
create or replace function public.acc_store_source_detail(p_record_type text, p_external_id text, p_payload jsonb, p_via text default 'detail_read')
returns text
language plpgsql security invoker set search_path = public as $$
declare
  v_hash text;
  v_lines integer;
  v_old record;
begin
  select md5(raw_payload::text) into v_hash from public.erp_financial_source_records
   where tenant_id = 'alfarooque' and source_system = 'smartlife' and record_type = p_record_type and external_id = p_external_id;
  if not found then return 'no_header'; end if;
  v_lines := case when jsonb_typeof(p_payload -> 'items') = 'array' then jsonb_array_length(p_payload -> 'items') else 0 end;
  select detail_payload, header_hash into v_old from public.erp_source_document_details
   where tenant_id = 'alfarooque' and source_system = 'smartlife' and record_type = p_record_type and external_id = p_external_id;
  if found and v_old.detail_payload = p_payload and v_old.header_hash = v_hash then return 'unchanged'; end if;
  insert into public.erp_source_document_details (record_type, external_id, detail_payload, header_hash, line_count, fetched_via, fetched_at, source_missing_at)
  values (p_record_type, p_external_id, p_payload, v_hash, v_lines, coalesce(p_via, 'detail_read'), now(), null)
  on conflict (tenant_id, source_system, record_type, external_id) do update
     set detail_payload = excluded.detail_payload, header_hash = excluded.header_hash, line_count = excluded.line_count,
         fetched_via = excluded.fetched_via, fetched_at = excluded.fetched_at, source_missing_at = null;
  return 'stored';
end;
$$;
revoke all on function public.acc_store_source_detail(text, text, jsonb, text) from public, anon, authenticated;
grant execute on function public.acc_store_source_detail(text, text, jsonb, text) to service_role;

create or replace view public.acc_document_register
with (security_invoker = true) as
with s as (select (select cutover_date from public.acc_settings order by id limit 1) as cutover_date),
c as (
  select record_type, external_id,
         max(local_value) filter (where field = 'party_name') as party_local,
         max(source_value) filter (where field = 'party_name') as party_source_then,
         max(local_value) filter (where field = 'due_date') as due_local,
         max(source_value) filter (where field = 'due_date') as due_source_then,
         max(local_value) filter (where field = 'note') as note_local
  from public.acc_source_corrections
  where tenant_id = 'alfarooque' and status = 'active'
  group by record_type, external_id
)
select
  'sale'::text as doc_type, 'native'::text as source, 'native:' || i.id::text as doc_key, i.id as native_id,
  null::text as external_id, i.invoice_number as number, i.customer_name as party, i.invoice_date as doc_date,
  i.due_date, i.currency, i.subtotal, i.tax_amount as vat_amount, i.total_amount,
  coalesce(i.paid_amount, 0) as paid_amount,
  case when i.status in ('Draft', 'Reversed') then 0 else greatest(i.total_amount - coalesce(i.paid_amount, 0), 0) end as balance_amount,
  i.status, null::text as source_status, i.version, i.posted_at, i.reversed_at, i.credit_note_number as reversal_number,
  -- A reversed document and its credit note cancel out, so it counts as zero (v06 counted it at full value while the
  -- reports netted it against the credit note; found by reconciling the register with the dashboard and VAT).
  case when i.status in ('Draft', 'Reversed') or i.posted_at is null then false when s.cutover_date is null then false
       else i.invoice_date >= s.cutover_date end as in_totals,
  case when i.status = 'Draft' or i.posted_at is null then 'draft' when s.cutover_date is null then 'native_no_cutover'
       when i.invoice_date < s.cutover_date then 'native_before_cutover' when i.status = 'Reversed' then 'reversed'
       else 'counted' end as totals_reason,
  i.created_at,
  lower(concat_ws(' ', i.invoice_number, i.customer_name, i.credit_note_number)) as search_text,
  false as corrected, false as correction_conflict, null::text as source_party, null::text as local_note
from public.acc_invoices i cross join s
union all
select
  'purchase', 'native', 'native:' || b.id::text, b.id, null, b.bill_number, b.vendor_name, b.bill_date, b.due_date,
  b.currency, b.subtotal, b.tax_amount, b.total_amount, coalesce(b.paid_amount, 0),
  case when b.status in ('Draft', 'Reversed') then 0 else greatest(b.total_amount - coalesce(b.paid_amount, 0), 0) end,
  b.status, null, b.version, b.posted_at, b.reversed_at, null,
  case when b.status in ('Draft', 'Reversed') or b.posted_at is null then false when s.cutover_date is null then false
       else b.bill_date >= s.cutover_date end,
  case when b.status = 'Draft' or b.posted_at is null then 'draft' when s.cutover_date is null then 'native_no_cutover'
       when b.bill_date < s.cutover_date then 'native_before_cutover' when b.status = 'Reversed' then 'reversed'
       else 'counted' end,
  b.created_at, lower(concat_ws(' ', b.bill_number, b.vendor_name)),
  false, false, null, null
from public.acc_bills b cross join s
union all
select
  case r.record_type when 'sales_invoice' then 'sale' else 'purchase' end,
  'smartlife', 'smartlife:' || r.external_id, null, r.external_id, r.source_reference,
  coalesce(c.party_local, r.party_name), r.record_date, coalesce(c.due_local::date, r.due_date),
  r.currency, r.subtotal, r.vat_amount, r.total_amount, r.paid_amount, r.balance_amount,
  -- Payment status only; a goods status such as 'received' falls back to the stored amounts (see v06).
  case lower(coalesce(r.source_status, ''))
    when 'paid' then 'Paid' when 'partial' then 'Partially Paid' when 'due' then 'Unpaid' when 'pending' then 'Unpaid'
    else case when r.total_amount > 0 and r.balance_amount <= 0 then 'Paid'
              when r.paid_amount > 0 then 'Partially Paid' else 'Unpaid' end end,
  r.source_status, null, null, null, null,
  s.cutover_date is null or r.record_date is null or r.record_date < s.cutover_date,
  case when s.cutover_date is null or r.record_date is null or r.record_date < s.cutover_date then 'counted'
       else 'imported_after_cutover' end,
  r.created_at,
  lower(concat_ws(' ', r.source_reference, r.party_name, c.party_local, r.external_id)),
  c.external_id is not null,
  coalesce(c.party_local is not null and c.party_source_then is distinct from r.party_name, false)
    or coalesce(c.due_local is not null and c.due_source_then is distinct from r.due_date::text, false),
  case when c.party_local is not null then r.party_name end,
  c.note_local
from public.erp_financial_source_records r cross join s
left join c on c.record_type = r.record_type and c.external_id = r.external_id
where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife'
  and r.record_type in ('sales_invoice', 'purchase_invoice');

comment on view public.acc_document_register is
  'Unified sales/purchase register (v08): native documents + imported SmartLife history with local corrections applied and conflicts flagged. Read-only.';
revoke all on public.acc_document_register from anon, authenticated;
grant select on public.acc_document_register to service_role;
