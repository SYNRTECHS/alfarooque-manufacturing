-- Accounting v13: SmartLife payment history (payment rows and vouchers), imported from authorised report exports.
--
-- Additive. Run after v05–v12. Creates acc_source_* tables only; no existing table, view or function is changed.
--
-- What is stored
--   acc_source_vouchers   one row per SmartLife receipt voucher (money in) or payment voucher (money out): the cash or
--                         bank account, the party account, the payment method and the ledger entry it posted.
--   acc_source_payments   one row per line of SmartLife's payments report: the part of a voucher allocated to one sale
--                         or purchase (a partial payment is one row; a refund is a negative row).
--   acc_source_import_batches / acc_source_import_rows / acc_source_row_revisions   what was imported, when, by whom, and the previous source
--                         payload of any row that changed between imports.
--
-- These rows are history, not postings. They never create a journal entry and never change a document's paid or
-- balance amount: the ledger effect of every SmartLife payment is already in the imported ledger entry that the
-- voucher points to (journal_entry_id), and the document's paid total comes from the document itself. Reports keep
-- reading those two sources, so importing payment rows cannot count a payment twice.
--
-- Source values are kept exactly as exported (raw_payload, four-decimal amounts). Links to documents and vouchers are
-- derived and carry the rule that produced them (link_method); a row that cannot be linked is kept unlinked.

begin;

create table if not exists acc_source_import_batches (
  id             bigserial primary key,
  kind           text not null check (kind in ('payments', 'vouchers')),
  file_name      text,
  file_sha256    text not null,
  status         text not null default 'running' check (status in ('running', 'completed', 'failed')),
  total_rows     integer not null default 0,
  processed_rows integer not null default 0,
  inserted_rows  integer not null default 0,
  updated_rows   integer not null default 0,
  unchanged_rows integer not null default 0,
  source_total   numeric(18,4),
  summary        jsonb not null default '{}'::jsonb,
  started_by     uuid,
  started_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  finished_at    timestamptz
);
create unique index if not exists acc_source_import_batches_running on acc_source_import_batches (kind, file_sha256) where status = 'running';

-- Validated rows of an import in progress, so an interrupted import resumes on the server without the file being
-- uploaded again. Emptied when the import finishes.
create table if not exists acc_source_import_rows (
  batch_id  bigint not null references acc_source_import_batches (id) on delete cascade,
  row_index integer not null,
  payload   jsonb not null,
  primary key (batch_id, row_index)
);

create table if not exists acc_source_vouchers (
  id                   bigserial primary key,
  tenant_id            text not null default 'alfarooque',
  source_system        text not null default 'smartlife',
  external_id          text not null,
  voucher_kind         text not null check (voucher_kind in ('receipt', 'payment')),
  voucher_number       text,
  reference            text,
  voucher_date         timestamp not null,
  amount               numeric(18,4) not null,
  currency             text not null default 'SAR',
  party_account_id     text,
  party_account_name   text,
  cash_account_id      text,
  cash_account_name    text,
  payment_method_id    text,
  payment_method       text,
  operation_type       text,
  journal_entry_id     text,
  cost_center          text,
  notes                text,
  created_by_name      text,
  doc_type             text check (doc_type in ('invoice', 'bill')),
  document_external_id text,
  allocates_document   boolean not null default false,
  raw_payload          jsonb not null,
  row_hash             text not null,
  batch_id             bigint references acc_source_import_batches (id),
  revision             integer not null default 1,
  first_imported_at    timestamptz not null default now(),
  last_imported_at     timestamptz not null default now(),
  unique (tenant_id, source_system, external_id)
);
create index if not exists acc_source_vouchers_doc on acc_source_vouchers (doc_type, document_external_id);
create index if not exists acc_source_vouchers_journal on acc_source_vouchers (journal_entry_id);
create index if not exists acc_source_vouchers_date on acc_source_vouchers (voucher_date);

create table if not exists acc_source_payments (
  id                   bigserial primary key,
  tenant_id            text not null default 'alfarooque',
  source_system        text not null default 'smartlife',
  external_id          text not null,
  payment_kind         text not null check (payment_kind in ('received', 'sent', 'returned')),
  direction            text not null check (direction in ('in', 'out')),
  doc_type             text not null check (doc_type in ('invoice', 'bill')),
  document_reference   text,
  document_external_id text,
  link_method          text,
  voucher_external_id  text,
  voucher_link_method  text,
  payment_date         timestamp not null,
  amount               numeric(18,4) not null,
  currency             text not null default 'SAR',
  voucher_number       text,
  payment_reference    text,
  party_name           text,
  biller               text,
  payment_method       text,
  note                 text,
  operation_type       text,
  created_by_name      text,
  raw_payload          jsonb not null,
  row_hash             text not null,
  batch_id             bigint references acc_source_import_batches (id),
  revision             integer not null default 1,
  first_imported_at    timestamptz not null default now(),
  last_imported_at     timestamptz not null default now(),
  unique (tenant_id, source_system, external_id)
);
create index if not exists acc_source_payments_doc on acc_source_payments (doc_type, document_external_id);
create index if not exists acc_source_payments_voucher on acc_source_payments (voucher_external_id);
create index if not exists acc_source_payments_date on acc_source_payments (payment_date);

create table if not exists acc_source_row_revisions (
  id          bigserial primary key,
  row_kind    text not null check (row_kind in ('payments', 'vouchers')),
  external_id text not null,
  revision    integer not null,
  raw_payload jsonb not null,
  row_hash    text not null,
  replaced_by bigint references acc_source_import_batches (id),
  replaced_at timestamptz not null default now()
);
create index if not exists acc_source_row_revisions_row on acc_source_row_revisions (row_kind, external_id);

-- Start an import, or resume the unfinished import of the same file.
create or replace function acc_source_import_start(p_kind text, p_file_name text, p_sha256 text, p_total_rows integer,
                                                   p_source_total numeric, p_actor uuid) returns jsonb
language plpgsql set search_path = public as $$
declare v_batch acc_source_import_batches;
begin
  if p_kind not in ('payments', 'vouchers') then raise exception 'ACC:INVALID_IMPORT_KIND'; end if;
  if coalesce(p_sha256, '') !~ '^[0-9a-f]{64}$' then raise exception 'ACC:INVALID_FILE_HASH'; end if;
  if coalesce(p_total_rows, 0) <= 0 then raise exception 'ACC:EMPTY_IMPORT'; end if;
  select * into v_batch from acc_source_import_batches where kind = p_kind and file_sha256 = p_sha256 and status = 'running' for update;
  if found then
    return jsonb_build_object('batch_id', v_batch.id, 'resumed', true, 'processed_rows', v_batch.processed_rows, 'total_rows', v_batch.total_rows);
  end if;
  insert into acc_source_import_batches (kind, file_name, file_sha256, total_rows, source_total, started_by)
  values (p_kind, left(p_file_name, 200), p_sha256, p_total_rows, p_source_total, p_actor) returning * into v_batch;
  return jsonb_build_object('batch_id', v_batch.id, 'resumed', false, 'processed_rows', 0, 'total_rows', v_batch.total_rows);
end $$;

-- Apply one chunk of normalised rows. Each row carries row_index (its position in the file), external_id, row_hash,
-- raw and the typed fields. A row already stored with the same hash is left alone; a changed row keeps its previous
-- payload in acc_source_row_revisions. The whole chunk commits or none of it does, so an interrupted import resumes
-- at processed_rows.
create or replace function acc_source_import_chunk(p_batch bigint, p_rows jsonb, p_actor uuid) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_batch acc_source_import_batches;
  v_row jsonb;
  v_id text; v_hash text; v_old_hash text; v_old_raw jsonb; v_old_rev integer;
  v_ins integer := 0; v_upd integer := 0; v_same integer := 0; v_max integer := -1;
begin
  select * into v_batch from acc_source_import_batches where id = p_batch for update;
  if not found then raise exception 'ACC:IMPORT_NOT_FOUND'; end if;
  if v_batch.status <> 'running' then raise exception 'ACC:IMPORT_NOT_RUNNING'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'ACC:EMPTY_IMPORT'; end if;
  if jsonb_array_length(p_rows) > 500 then raise exception 'ACC:CHUNK_TOO_LARGE'; end if;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_id := nullif(v_row->>'external_id', ''); v_hash := nullif(v_row->>'row_hash', '');
    if v_id is null or v_hash is null or v_row->'raw' is null then raise exception 'ACC:INVALID_IMPORT_ROW'; end if;
    v_max := greatest(v_max, coalesce((v_row->>'row_index')::integer, -1));

    if v_batch.kind = 'payments' then
      select row_hash, raw_payload, revision into v_old_hash, v_old_raw, v_old_rev from acc_source_payments
       where tenant_id = 'alfarooque' and source_system = 'smartlife' and external_id = v_id for update;
      if not found then
        insert into acc_source_payments (external_id, payment_kind, direction, doc_type, document_reference, payment_date, amount,
                                         voucher_number, payment_reference, party_name, biller, payment_method, note, operation_type,
                                         created_by_name, raw_payload, row_hash, batch_id)
        values (v_id, v_row->>'payment_kind', v_row->>'direction', v_row->>'doc_type', v_row->>'document_reference',
                (v_row->>'payment_date')::timestamp, (v_row->>'amount')::numeric, v_row->>'voucher_number', v_row->>'payment_reference',
                v_row->>'party_name', v_row->>'biller', v_row->>'payment_method', v_row->>'note', v_row->>'operation_type',
                v_row->>'created_by_name', v_row->'raw', v_hash, p_batch);
        v_ins := v_ins + 1;
      elsif v_old_hash = v_hash then
        v_same := v_same + 1;
      else
        insert into acc_source_row_revisions (row_kind, external_id, revision, raw_payload, row_hash, replaced_by)
        values ('payments', v_id, v_old_rev, v_old_raw, v_old_hash, p_batch);
        update acc_source_payments set payment_kind = v_row->>'payment_kind', direction = v_row->>'direction', doc_type = v_row->>'doc_type',
               document_reference = v_row->>'document_reference', payment_date = (v_row->>'payment_date')::timestamp,
               amount = (v_row->>'amount')::numeric, voucher_number = v_row->>'voucher_number', payment_reference = v_row->>'payment_reference',
               party_name = v_row->>'party_name', biller = v_row->>'biller', payment_method = v_row->>'payment_method', note = v_row->>'note',
               operation_type = v_row->>'operation_type', created_by_name = v_row->>'created_by_name', raw_payload = v_row->'raw',
               row_hash = v_hash, batch_id = p_batch, revision = v_old_rev + 1, last_imported_at = now(),
               document_external_id = null, link_method = null, voucher_external_id = null, voucher_link_method = null
         where tenant_id = 'alfarooque' and source_system = 'smartlife' and external_id = v_id;
        v_upd := v_upd + 1;
      end if;
    else
      select row_hash, raw_payload, revision into v_old_hash, v_old_raw, v_old_rev from acc_source_vouchers
       where tenant_id = 'alfarooque' and source_system = 'smartlife' and external_id = v_id for update;
      if not found then
        insert into acc_source_vouchers (external_id, voucher_kind, voucher_number, reference, voucher_date, amount, currency,
                                         party_account_id, party_account_name, cash_account_id, cash_account_name, payment_method_id,
                                         payment_method, operation_type, journal_entry_id, cost_center, notes, created_by_name,
                                         raw_payload, row_hash, batch_id)
        values (v_id, v_row->>'voucher_kind', v_row->>'voucher_number', v_row->>'reference', (v_row->>'voucher_date')::timestamp,
                (v_row->>'amount')::numeric, coalesce(v_row->>'currency', 'SAR'), v_row->>'party_account_id', v_row->>'party_account_name',
                v_row->>'cash_account_id', v_row->>'cash_account_name', v_row->>'payment_method_id', v_row->>'payment_method',
                v_row->>'operation_type', v_row->>'journal_entry_id', v_row->>'cost_center', v_row->>'notes', v_row->>'created_by_name',
                v_row->'raw', v_hash, p_batch);
        v_ins := v_ins + 1;
      elsif v_old_hash = v_hash then
        v_same := v_same + 1;
      else
        insert into acc_source_row_revisions (row_kind, external_id, revision, raw_payload, row_hash, replaced_by)
        values ('vouchers', v_id, v_old_rev, v_old_raw, v_old_hash, p_batch);
        update acc_source_vouchers set voucher_kind = v_row->>'voucher_kind', voucher_number = v_row->>'voucher_number', reference = v_row->>'reference',
               voucher_date = (v_row->>'voucher_date')::timestamp, amount = (v_row->>'amount')::numeric, currency = coalesce(v_row->>'currency', 'SAR'),
               party_account_id = v_row->>'party_account_id', party_account_name = v_row->>'party_account_name',
               cash_account_id = v_row->>'cash_account_id', cash_account_name = v_row->>'cash_account_name',
               payment_method_id = v_row->>'payment_method_id', payment_method = v_row->>'payment_method', operation_type = v_row->>'operation_type',
               journal_entry_id = v_row->>'journal_entry_id', cost_center = v_row->>'cost_center', notes = v_row->>'notes',
               created_by_name = v_row->>'created_by_name', raw_payload = v_row->'raw', row_hash = v_hash, batch_id = p_batch,
               revision = v_old_rev + 1, last_imported_at = now(), doc_type = null, document_external_id = null, allocates_document = false
         where tenant_id = 'alfarooque' and source_system = 'smartlife' and external_id = v_id;
        v_upd := v_upd + 1;
      end if;
    end if;
  end loop;

  update acc_source_import_batches
     set processed_rows = greatest(processed_rows, v_max + 1), inserted_rows = inserted_rows + v_ins, updated_rows = updated_rows + v_upd,
         unchanged_rows = unchanged_rows + v_same, updated_at = now()
   where id = p_batch returning * into v_batch;
  return jsonb_build_object('batch_id', p_batch, 'processed_rows', v_batch.processed_rows, 'total_rows', v_batch.total_rows,
                            'inserted', v_ins, 'updated', v_upd, 'unchanged', v_same);
end $$;

-- Apply the next rows of a staged import. Two callers at once take turns on the batch row, so no row is applied twice.
create or replace function acc_source_import_step(p_batch bigint, p_limit integer, p_actor uuid) returns jsonb
language plpgsql set search_path = public as $$
declare v_batch acc_source_import_batches; v_rows jsonb;
begin
  select * into v_batch from acc_source_import_batches where id = p_batch for update;
  if not found then raise exception 'ACC:IMPORT_NOT_FOUND'; end if;
  if v_batch.status <> 'running' then raise exception 'ACC:IMPORT_NOT_RUNNING'; end if;
  select jsonb_agg(s.payload order by s.row_index) into v_rows
    from (select payload, row_index from acc_source_import_rows
           where batch_id = p_batch and row_index >= v_batch.processed_rows order by row_index limit least(greatest(coalesce(p_limit, 200), 1), 500)) s;
  if v_rows is null then
    return jsonb_build_object('batch_id', p_batch, 'processed_rows', v_batch.processed_rows, 'total_rows', v_batch.total_rows,
                              'inserted', 0, 'updated', 0, 'unchanged', 0, 'done', true);
  end if;
  return acc_source_import_chunk(p_batch, v_rows, p_actor) || jsonb_build_object('done', false);
end $$;

create or replace function acc_source_import_finish(p_batch bigint, p_status text, p_summary jsonb, p_actor uuid) returns jsonb
language plpgsql set search_path = public as $$
declare v_batch acc_source_import_batches;
begin
  if p_status not in ('completed', 'failed') then raise exception 'ACC:INVALID_IMPORT_STATUS'; end if;
  select * into v_batch from acc_source_import_batches where id = p_batch for update;
  if not found then raise exception 'ACC:IMPORT_NOT_FOUND'; end if;
  if v_batch.status = 'running' then
    if p_status = 'completed' and v_batch.processed_rows < v_batch.total_rows then raise exception 'ACC:IMPORT_INCOMPLETE'; end if;
    update acc_source_import_batches set status = p_status, summary = coalesce(p_summary, '{}'::jsonb), finished_at = now(), updated_at = now()
     where id = p_batch returning * into v_batch;
    delete from acc_source_import_rows where batch_id = p_batch;
  elsif p_summary is not null then
    update acc_source_import_batches set summary = p_summary, updated_at = now() where id = p_batch returning * into v_batch;
  end if;
  return to_jsonb(v_batch);
end $$;

-- Store derived links. p_links: [{kind:'payments'|'vouchers', external_id, document_external_id, link_method,
-- voucher_external_id, voucher_link_method, doc_type, allocates_document}]. Only link columns are written.
create or replace function acc_source_apply_links(p_links jsonb, p_actor uuid) returns jsonb
language plpgsql set search_path = public as $$
declare v_pay integer; v_vch integer;
begin
  if jsonb_typeof(p_links) <> 'array' then raise exception 'ACC:INVALID_LINKS'; end if;
  if jsonb_array_length(p_links) > 2000 then raise exception 'ACC:CHUNK_TOO_LARGE'; end if;
  with l as (select * from jsonb_to_recordset(p_links) as x(kind text, external_id text, document_external_id text, link_method text,
                                                           voucher_external_id text, voucher_link_method text))
  update acc_source_payments p
     set document_external_id = l.document_external_id, link_method = l.link_method,
         voucher_external_id = l.voucher_external_id, voucher_link_method = l.voucher_link_method
    from l where l.kind = 'payments' and p.tenant_id = 'alfarooque' and p.source_system = 'smartlife' and p.external_id = l.external_id
     and (p.document_external_id, p.link_method, p.voucher_external_id, p.voucher_link_method)
         is distinct from (l.document_external_id, l.link_method, l.voucher_external_id, l.voucher_link_method);
  get diagnostics v_pay = row_count;
  with l as (select * from jsonb_to_recordset(p_links) as x(kind text, external_id text, doc_type text, document_external_id text, allocates_document boolean))
  update acc_source_vouchers v
     set doc_type = l.doc_type, document_external_id = l.document_external_id, allocates_document = coalesce(l.allocates_document, false)
    from l where l.kind = 'vouchers' and v.tenant_id = 'alfarooque' and v.source_system = 'smartlife' and v.external_id = l.external_id
     and (v.doc_type, v.document_external_id, v.allocates_document) is distinct from (l.doc_type, l.document_external_id, coalesce(l.allocates_document, false));
  get diagnostics v_vch = row_count;
  return jsonb_build_object('payments_changed', v_pay, 'vouchers_changed', v_vch);
end $$;

-- One document's payment history: every payment-report row allocated to it, plus any voucher that is the only record
-- of a payment (SmartLife's payments report omits some rows that its voucher list has). `amount` is signed towards
-- the document's paid total, so the rows of a document add up to its paid amount.
create or replace view acc_source_payment_history
with (security_invoker = true) as
  select 'payment'::text as row_source, p.external_id, p.doc_type, p.document_external_id, p.document_reference,
         p.payment_date as paid_at, p.amount, p.payment_kind, p.direction, p.voucher_number, p.payment_reference, p.party_name,
         coalesce(v.payment_method, p.payment_method) as payment_method, v.cash_account_id, v.cash_account_name,
         p.voucher_external_id, v.journal_entry_id, p.note, p.operation_type, p.created_by_name, p.link_method
    from acc_source_payments p
    left join acc_source_vouchers v on v.tenant_id = p.tenant_id and v.source_system = p.source_system and v.external_id = p.voucher_external_id
  union all
  select 'voucher'::text, v.external_id, v.doc_type, v.document_external_id, null,
         v.voucher_date, case when (v.doc_type = 'invoice') = (v.voucher_kind = 'receipt') then v.amount else -v.amount end,
         case when (v.doc_type = 'invoice') = (v.voucher_kind = 'receipt') then case v.doc_type when 'invoice' then 'received' else 'sent' end else 'returned' end,
         case v.voucher_kind when 'receipt' then 'in' else 'out' end, v.voucher_number, null, v.party_account_name,
         v.payment_method, v.cash_account_id, v.cash_account_name, v.external_id, v.journal_entry_id, v.notes, v.operation_type,
         v.created_by_name, 'voucher-reference'
    from acc_source_vouchers v
   where v.allocates_document;

-- Reconciliation of the imported payment history, computed in the database from the stored rows:
--   documents  each document's paid amount against the sum of its payment history, to the halala;
--   vouchers   whether the ledger entry a voucher names exists in the imported ledger and moves the same amount on
--              the voucher's cash or bank account;
--   control    receivables and payables by document balances against the ledger's customer and supplier accounts
--              (account-number prefixes as in SmartLife's chart: customers 10201, suppliers 20301).
-- Read-only. Differences are reported as they are; nothing is adjusted to make the figures agree.
create or replace function acc_source_payment_reconciliation(p_receivable_prefix text default '10201', p_payable_prefix text default '20301')
returns jsonb language sql stable set search_path = public as $$
  with h as (
    select doc_type, document_external_id, sum(amount) as amount, count(*) as n
      from acc_source_payment_history where document_external_id is not null group by 1, 2),
  d as (
    select case record_type when 'sales_invoice' then 'invoice' else 'bill' end as doc_type, external_id, source_reference, party_name,
           record_date, total_amount, coalesce(paid_amount, 0) as paid_amount, coalesce(balance_amount, 0) as balance_amount
      from erp_financial_source_records
     where tenant_id = 'alfarooque' and source_system = 'smartlife' and record_type in ('sales_invoice', 'purchase_invoice')),
  j as (
    select d.*, coalesce(h.amount, 0) as history, coalesce(h.n, 0) as history_rows,
           round(d.paid_amount, 2) - round(coalesce(h.amount, 0), 2) as difference
      from d left join h on h.doc_type = d.doc_type and h.document_external_id = d.external_id),
  vl as (
    select v.external_id, v.voucher_kind, v.amount, v.journal_entry_id,
           exists (select 1 from erp_smartlife_journal_entries e
                    where e.tenant_id = v.tenant_id and e.source_system = v.source_system and e.entry_id = v.journal_entry_id) as entry_found,
           (select sum(l.value) from erp_smartlife_journal_lines l
             where l.tenant_id = v.tenant_id and l.source_system = v.source_system and l.entry_id = v.journal_entry_id
               and l.account_id = v.cash_account_id and l.side = case v.voucher_kind when 'receipt' then 'debit' else 'credit' end) as ledger_amount
      from acc_source_vouchers v),
  ledger as (
    select sum(case when l.side = 'debit' then l.value else -l.value end) filter (where l.account_number like p_receivable_prefix || '%') as receivables,
           sum(case when l.side = 'credit' then l.value else -l.value end) filter (where l.account_number like p_payable_prefix || '%') as payables,
           max(e.entry_date) as as_of, max(e.fiscal_year) as fiscal_year
      from erp_smartlife_journal_lines l
      join erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
       -- SmartLife opens each fiscal year with an entry that restates the balances brought forward, so a balance is
       -- that year's opening entry plus that year's movements; adding earlier years would count them twice.
       and e.fiscal_year = (select max(fiscal_year) from erp_smartlife_journal_entries
                             where tenant_id = 'alfarooque' and source_system = 'smartlife'))
  select jsonb_build_object(
    'documents', coalesce((select jsonb_object_agg(doc_type, x) from (
        select doc_type, jsonb_build_object('documents', count(*), 'agree', count(*) filter (where abs(difference) <= 0.01),
               'differ', count(*) filter (where abs(difference) > 0.01), 'with_history', count(*) filter (where history_rows > 0),
               'paid_total', round(sum(paid_amount), 2), 'history_total', round(sum(history), 2),
               'difference', round(sum(paid_amount), 2) - round(sum(history), 2), 'balance_total', round(sum(balance_amount), 2)) as x
          from j group by doc_type) t), '{}'::jsonb),
    'exceptions', coalesce((select jsonb_agg(to_jsonb(e) order by abs(e.difference) desc, e.external_id) from (
        select doc_type, external_id, source_reference as reference, record_date, party_name, total_amount, round(paid_amount, 2) as paid,
               round(history, 2) as history, difference, history_rows
          from j where abs(difference) > 0.01 order by abs(difference) desc limit 500) e), '[]'::jsonb),
    'payments', (select jsonb_build_object('rows', count(*), 'amount', coalesce(sum(amount), 0),
        'received', coalesce(sum(amount) filter (where payment_kind = 'received'), 0), 'sent', coalesce(sum(amount) filter (where payment_kind = 'sent'), 0),
        'returned', coalesce(sum(amount) filter (where payment_kind = 'returned'), 0),
        'with_document', count(document_external_id), 'without_document', count(*) - count(document_external_id),
        'with_voucher', count(voucher_external_id), 'without_voucher', count(*) - count(voucher_external_id),
        'first_date', min(payment_date), 'last_date', max(payment_date)) from acc_source_payments),
    'vouchers', (select jsonb_build_object('rows', count(*), 'receipts', count(*) filter (where voucher_kind = 'receipt'),
        'receipt_amount', coalesce(sum(amount) filter (where voucher_kind = 'receipt'), 0),
        'payments', count(*) filter (where voucher_kind = 'payment'), 'payment_amount', coalesce(sum(amount) filter (where voucher_kind = 'payment'), 0),
        'with_ledger_entry', count(*) filter (where entry_found), 'without_ledger_entry', count(*) filter (where not entry_found),
        'ledger_amount_agrees', count(*) filter (where entry_found and abs(coalesce(ledger_amount, 0) - amount) <= 0.01),
        'ledger_amount_differs', count(*) filter (where entry_found and abs(coalesce(ledger_amount, 0) - amount) > 0.01)) from vl),
    'voucher_documents', (select jsonb_build_object('with_document', count(document_external_id), 'allocating', count(*) filter (where allocates_document))
        from acc_source_vouchers),
    'control', (select jsonb_build_object(
        'receivables_by_documents', (select round(sum(balance_amount), 2) from d where doc_type = 'invoice'),
        'receivables_by_ledger', round(ledger.receivables, 2),
        'payables_by_documents', (select round(sum(balance_amount), 2) from d where doc_type = 'bill'),
        'payables_by_ledger', round(ledger.payables, 2), 'ledger_as_of', ledger.as_of, 'ledger_fiscal_year', ledger.fiscal_year) from ledger));
$$;

alter table acc_source_import_batches enable row level security;
alter table acc_source_import_rows enable row level security;
alter table acc_source_vouchers enable row level security;
alter table acc_source_payments enable row level security;
alter table acc_source_row_revisions enable row level security;

-- Only the server (service role) may read these tables and the view or call these functions.
do $$
declare r text; f text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.acc_source_payment_history from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant select on public.acc_source_payment_history to service_role; end if;
  foreach f in array array['acc_source_import_start(text,text,text,integer,numeric,uuid)', 'acc_source_import_chunk(bigint,jsonb,uuid)',
    'acc_source_import_step(bigint,integer,uuid)', 'acc_source_import_finish(bigint,text,jsonb,uuid)', 'acc_source_apply_links(jsonb,uuid)', 'acc_source_payment_reconciliation(text,text)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;
