-- acc-schema-v06-document-register.sql
-- ONE register per document type: native Alfarooque documents (acc_invoices / acc_bills, v05) and imported SmartLife
-- history (erp_financial_source_records) side by side, so staff search one list and never need to know the source.
--
-- Additive only: a read-only view. No table, column, policy or row is changed. Safe to apply before or after v05's
-- functions are in use; dropping the view (rollback) affects nothing but the register API.
--
-- doc_key is unambiguous across sources ('native:<uuid>' / 'smartlife:<external_id>'): an imported and a native
-- document may share an invoice number, so a number alone never identifies a document.
--
-- in_totals / totals_reason mirror the cutover rule used by the dashboard and VAT (lib/financialReportData.js):
--   no cutover_date          -> imported records count; native documents do not.
--   cutover_date set          -> imported records dated before it count; posted native documents dated on/after it count.
--   drafts                    -> never count.
-- The list shows every document; this column explains why a listed document is or is not part of a financial total.
-- Requires v05 (acc_invoices/acc_bills native columns, acc_settings.cutover_date).

create or replace view public.acc_document_register
with (security_invoker = true) as
with s as (select (select cutover_date from public.acc_settings order by id limit 1) as cutover_date)
select
  'sale'::text                         as doc_type,
  'native'::text                       as source,
  'native:' || i.id::text              as doc_key,
  i.id                                 as native_id,
  null::text                           as external_id,
  i.invoice_number                     as number,
  i.customer_name                      as party,
  i.invoice_date                       as doc_date,
  i.due_date,
  i.currency,
  i.subtotal,
  i.tax_amount                         as vat_amount,
  i.total_amount,
  coalesce(i.paid_amount, 0)           as paid_amount,
  case when i.status in ('Draft', 'Reversed') then 0 else greatest(i.total_amount - coalesce(i.paid_amount, 0), 0) end as balance_amount,
  i.status,
  null::text                           as source_status,
  i.version,
  i.posted_at,
  i.reversed_at,
  i.credit_note_number                 as reversal_number,
  case when i.status = 'Draft' or i.posted_at is null then false
       when s.cutover_date is null then false
       else i.invoice_date >= s.cutover_date end as in_totals,
  case when i.status = 'Draft' or i.posted_at is null then 'draft'
       when s.cutover_date is null then 'native_no_cutover'
       when i.invoice_date < s.cutover_date then 'native_before_cutover'
       when i.status = 'Reversed' then 'reversed'
       else 'counted' end              as totals_reason,
  i.created_at,
  lower(concat_ws(' ', i.invoice_number, i.customer_name, i.credit_note_number)) as search_text
from public.acc_invoices i cross join s
union all
select
  'purchase', 'native', 'native:' || b.id::text, b.id, null, b.bill_number, b.vendor_name, b.bill_date, b.due_date,
  b.currency, b.subtotal, b.tax_amount, b.total_amount, coalesce(b.paid_amount, 0),
  case when b.status in ('Draft', 'Reversed') then 0 else greatest(b.total_amount - coalesce(b.paid_amount, 0), 0) end,
  b.status, null, b.version, b.posted_at, b.reversed_at, null,
  case when b.status = 'Draft' or b.posted_at is null then false
       when s.cutover_date is null then false
       else b.bill_date >= s.cutover_date end,
  case when b.status = 'Draft' or b.posted_at is null then 'draft'
       when s.cutover_date is null then 'native_no_cutover'
       when b.bill_date < s.cutover_date then 'native_before_cutover'
       when b.status = 'Reversed' then 'reversed'
       else 'counted' end,
  b.created_at,
  lower(concat_ws(' ', b.bill_number, b.vendor_name))
from public.acc_bills b cross join s
union all
select
  case r.record_type when 'sales_invoice' then 'sale' else 'purchase' end,
  'smartlife', 'smartlife:' || r.external_id, null, r.external_id, r.source_reference, r.party_name, r.record_date,
  r.due_date, r.currency, r.subtotal, r.vat_amount, r.total_amount, r.paid_amount, r.balance_amount,
  -- Payment status only. SmartLife purchases also carry a goods status ('received', 'ordered'), which is not a
  -- payment state; any value that is not a known payment status falls back to the stored amounts. The original
  -- value stays visible as source_status.
  case lower(coalesce(r.source_status, ''))
    when 'paid' then 'Paid' when 'partial' then 'Partially Paid' when 'due' then 'Unpaid' when 'pending' then 'Unpaid'
    else case when r.total_amount > 0 and r.balance_amount <= 0 then 'Paid'
              when r.paid_amount > 0 then 'Partially Paid' else 'Unpaid' end end,
  r.source_status, null, null, null, null,
  s.cutover_date is null or r.record_date is null or r.record_date < s.cutover_date,
  case when s.cutover_date is null or r.record_date is null or r.record_date < s.cutover_date then 'counted'
       else 'imported_after_cutover' end,
  r.created_at,
  lower(concat_ws(' ', r.source_reference, r.party_name, r.external_id))
from public.erp_financial_source_records r cross join s
where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife'
  and r.record_type in ('sales_invoice', 'purchase_invoice');

comment on view public.acc_document_register is
  'Unified sales/purchase register: native Alfarooque documents + imported SmartLife history. Read-only. in_totals mirrors the cutover rule in lib/financialReportData.js.';

revoke all on public.acc_document_register from anon, authenticated;
grant select on public.acc_document_register to service_role;
