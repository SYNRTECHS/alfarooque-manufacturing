-- Accounting v16: customer and supplier account statements, and document attachments.
--
-- Additive. Run after v05–v14 (v15 is independent). Re-runnable. Creates one view, six functions and one table; no
-- existing table, view, function or row is changed.
--
-- A. STATEMENTS ("by documents and their payments")
--   acc_party_statement_lines   read-only view: every statement line of every party.
--   acc_party_statement()       one party of one side (customer | supplier), optional date range: opening balance,
--                               dated lines with debit, credit and running balance, totals.
--   acc_statement_parties()     the parties of one side with their document count and balance, searchable and paged.
--
--   Which documents count is NOT decided here: the statement takes exactly the documents that acc_document_register
--   (v06/v08/v12) marks in_totals, so it follows the same cutover rule as the dashboard and the reports
--   (acc_settings.cutover_date: none = imported SmartLife documents only; set = imported documents dated before it and
--   native documents posted on/after it). A reversed native document shows its original and its reversal, which
--   cancel. The party is the register's party (an imported name corrected locally is used as corrected), matched
--   trimmed and case-insensitively.
--
--   Lines of one document:
--     imported   the document on its date (a negative total is a return); each row of acc_source_payment_history
--                (v13) linked to it;
--     native     the document's original total on its date; each credit/debit note (v12) on its own date; each live
--                payment allocation (v05/v14: receipt or payment, refund, credit applied). Reversed payments are left out.
--   Amounts are two decimals. SmartLife payment rows carry four decimals: they are summed per document first and each
--   line takes the change in the rounded running sum, so a document's payment lines always add up to the rounded sum
--   and never drift by a halala per row. The four-decimal source amount is kept beside the line.
--   A document's lines must add up to its balance in the register. Where they do not (the document says more or less
--   was settled than the imported payment history shows), the gap is shown as one 'difference' line on the document
--   date instead of being hidden, so the closing balance always equals the party's document balances.
--
--   Not in a statement, by design: SmartLife opening balances and hand-keyed ledger entries on a party's account that
--   are not tied to a document, and payment rows not linked to a document (their count and sum are returned beside the
--   statement). No opening balance is invented.
--
-- B. ATTACHMENTS
--   acc_attachments             files attached to a native invoice, a native bill, or an imported SmartLife document
--                               (record_type + external_id).
--   acc_attachment_add()        stores a file once per (document, sha256) and writes acc_document_audit.
--   acc_attachment_delete()     soft delete (deleted_at / deleted_by) and audit.
--   acc_attachment_content()    the bytes of one live attachment of one document.
--
--   Storage choice: the file bytes live in this table (bytea). Simple and private: there is no bucket, no public or
--   signed URL, the same backup and the same access rule as the accounting data, and a file is only ever served
--   through the authenticated API. Trade-off: it is not meant for large archives. Every file is at most 4 MB (a Vercel
--   request body is limited to 4.5 MB) and files travel through the API and the database connection, so bulk scans or
--   many thousands of files belong in object storage; the table can be moved there later without changing the API.
--   The database enforces the limits itself: size, the content-type allow-list, size = length of the content and
--   sha256 = hash of the content. A soft-deleted file keeps its bytes until an administrator purges it. Deleting a
--   draft document (the only documents that can be deleted) removes its attachments with it.
--
-- Rollback: drop function if exists acc_party_statement(text,text,date,date), acc_statement_parties(text,text,integer,integer),
--   acc_attachment_add(jsonb,text,text,text,text,uuid), acc_attachment_delete(jsonb,uuid,uuid), acc_attachment_content(jsonb,uuid),
--   acc_attachment_json(acc_attachments); drop view if exists acc_party_statement_lines; drop table if exists acc_attachments (export the files first).

begin;

-- ====================================================================== A. statements
create or replace view public.acc_party_statement_lines
with (security_invoker = true) as
with d as (
  -- The documents of the totals, as the register decides them, plus reversed native documents (original + reversal).
  select case g.doc_type when 'sale' then 'customer' else 'supplier' end as side,
         case g.doc_type when 'sale' then 'invoice' else 'bill' end as doc_kind,
         lower(btrim(coalesce(g.party, ''))) as party_key, btrim(g.party) as party,
         g.source, g.doc_key, g.native_id, g.external_id, g.number, g.doc_date,
         g.total_amount, g.balance_amount, g.totals_reason, g.reversed_at, g.reversal_number, g.source_status
    from public.acc_document_register g
   where g.in_totals or g.totals_reason = 'reversed'
),
base as (
  select d.*,
         -- A native document keeps its original total; its notes are separate lines. The register shows it net of notes.
         case when d.source = 'native' then coalesce(i.total_amount, b.total_amount, 0) else coalesce(d.total_amount, 0) end as doc_amount,
         d.source = 'smartlife' and (coalesce(d.total_amount, 0) < 0
           or concat_ws(' ', d.source_status, s.raw_payload->>'sale_status', s.raw_payload->>'status') like '%مرتجع%') as is_return
    from d
    left join public.acc_invoices i on d.source = 'native' and d.doc_kind = 'invoice' and i.id = d.native_id
    left join public.acc_bills b on d.source = 'native' and d.doc_kind = 'bill' and b.id = d.native_id
    left join public.erp_financial_source_records s on d.source = 'smartlife' and s.tenant_id = 'alfarooque' and s.source_system = 'smartlife'
         and s.record_type = case d.doc_kind when 'invoice' then 'sales_invoice' else 'purchase_invoice' end and s.external_id = d.external_id
),
h as (
  -- Imported payment rows with the running four-decimal sum of their document.
  select p.*, sum(p.amount) over (partition by p.doc_type, p.document_external_id order by p.paid_at, p.row_source, p.external_id
                                  rows between unbounded preceding and current row) as cum
    from public.acc_source_payment_history p
   where p.document_external_id is not null
),
l as (
  -- `amount` is signed towards the balance: positive raises what the customer owes us (or what we owe the supplier).
  select b.side, b.party_key, b.party, b.doc_date as line_date, 10 as sort_group,
         case when b.is_return then 'return' else b.doc_kind end as kind,
         b.source, b.doc_key, b.number as doc_number, b.number as reference, null::text as description,
         b.doc_amount as amount, null::numeric as source_amount, null::text as method, b.doc_key as line_id
    from base b
  union all
  select b.side, b.party_key, b.party, (b.reversed_at at time zone 'UTC')::date, 20, 'reversal',
         b.source, b.doc_key, b.number, coalesce(b.reversal_number, b.number), null,
         -b.doc_amount, null, null, b.doc_key || ':reversal'
    from base b
   where b.totals_reason = 'reversed'
  union all
  select b.side, b.party_key, b.party, n.note_date, 30, n.note_type || '_note',
         b.source, b.doc_key, b.number, n.note_number, n.reason,
         case n.note_type when 'credit' then -n.total_amount else n.total_amount end, null, null, 'note:' || n.id::text
    from public.acc_adjustment_notes n
    join base b on b.source = 'native' and b.totals_reason = 'counted' and b.native_id = coalesce(n.invoice_id, n.bill_id)
  union all
  select b.side, b.party_key, b.party, p.payment_date, 40,
         case p.purpose when 'refund' then 'refund' when 'credit_applied' then 'credit_applied' else 'payment' end,
         b.source, b.doc_key, b.number, p.payment_number, nullif(concat_ws(' · ', nullif(btrim(p.reference), ''), nullif(btrim(p.notes), '')), ''),
         -a.amount, null, p.account_key, 'alloc:' || a.id::text
    from public.acc_payment_allocations a
    join public.acc_payments p on p.id = a.payment_id and p.reversed_at is null
    join base b on b.source = 'native' and b.totals_reason = 'counted' and b.native_id = coalesce(a.invoice_id, a.bill_id)
  union all
  select b.side, b.party_key, b.party, h.paid_at::date, 40,
         case when h.payment_kind = 'returned' or h.amount < 0 then 'refund' else 'payment' end,
         b.source, b.doc_key, b.number, coalesce(nullif(btrim(h.voucher_number), ''), nullif(btrim(h.payment_reference), '')), nullif(btrim(h.note), ''),
         -(round(h.cum, 2) - round(h.cum - h.amount, 2)), h.amount, coalesce(nullif(btrim(h.payment_method), ''), nullif(btrim(h.cash_account_name), '')),
         'pay:' || h.row_source || ':' || h.external_id
    from h
    join base b on b.source = 'smartlife' and b.doc_kind = h.doc_type and b.external_id = h.document_external_id
),
t as (select side, doc_key, sum(amount) as s from l group by side, doc_key)
select l.side, l.party_key, l.party, l.line_date, l.sort_group, l.kind, l.source, l.doc_key, l.doc_number, l.reference,
       l.description, round(l.amount, 2) as amount, l.source_amount, l.method, l.line_id
  from l
union all
-- What the document's own balance says beyond its lines (see the header). Never fires for a consistent document.
select b.side, b.party_key, b.party, b.doc_date, 90, 'difference', b.source, b.doc_key, b.number, b.number, null,
       round(coalesce(b.balance_amount, 0) - coalesce(t.s, 0), 2), null, null, b.doc_key || ':difference'
  from base b
  left join t on t.side = b.side and t.doc_key = b.doc_key
 where round(coalesce(b.balance_amount, 0) - coalesce(t.s, 0), 2) <> 0;

comment on view public.acc_party_statement_lines is
  'Statement lines by documents and their payments (v16), for the documents the register counts in totals. Read-only.';

create or replace function public.acc_party_statement(p_side text, p_party text, p_from date default null, p_to date default null)
returns jsonb language sql stable as $$
  with l as (
    select * from public.acc_party_statement_lines
     where side = p_side and party_key = lower(btrim(coalesce(p_party, '')))
  ),
  -- Everything before the range. A line without a date cannot be placed, so it opens the statement.
  o as (select coalesce(sum(amount), 0) as v from l where p_from is not null and (line_date is null or line_date < p_from)),
  r as (
    select l.*, row_number() over (order by l.line_date nulls first, l.sort_group, l.doc_number nulls last, l.line_id) as n
      from l
     where case when l.line_date is null then p_from is null
                else (p_from is null or l.line_date >= p_from) and (p_to is null or l.line_date <= p_to) end
  ),
  x as (select r.*, (select v from o) + sum(r.amount) over (order by r.n) as running from r),
  t as (
    select coalesce(sum(amount) filter (where amount > 0), 0) as up, coalesce(-sum(amount) filter (where amount < 0), 0) as down,
           count(*) as n, count(*) filter (where kind in ('invoice', 'bill', 'return')) as docs,
           count(*) filter (where kind = 'difference') as diffs
      from r
  )
  select jsonb_build_object(
    'side', p_side,
    'party', coalesce((select party from l order by line_date desc nulls last, line_id limit 1), btrim(coalesce(p_party, ''))),
    'party_key', lower(btrim(coalesce(p_party, ''))),
    'found', exists (select 1 from l),
    'from', p_from, 'to', p_to,
    'cutover_date', (select cutover_date from public.acc_settings order by id limit 1),
    -- A customer balance is a debit balance (they owe us); a supplier balance is a credit balance (we owe them).
    'balance_side', case p_side when 'customer' then 'debit' else 'credit' end,
    'opening_balance', round((select v from o), 2),
    'total_debit', round(case p_side when 'customer' then t.up else t.down end, 2),
    'total_credit', round(case p_side when 'customer' then t.down else t.up end, 2),
    'closing_balance', round((select v from o) + t.up - t.down, 2),
    'current_balance', round(coalesce((select sum(amount) from l), 0), 2),
    'line_count', t.n, 'document_count', t.docs, 'difference_lines', t.diffs,
    'unlinked_payments', (
      select jsonb_build_object('count', count(*), 'amount', round(coalesce(sum(sp.amount), 0), 2))
        from public.acc_source_payments sp
       where sp.document_external_id is null and sp.doc_type = case p_side when 'customer' then 'invoice' else 'bill' end
         and lower(btrim(coalesce(sp.party_name, ''))) = lower(btrim(coalesce(p_party, ''))) and btrim(coalesce(p_party, '')) <> ''),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'n', x.n, 'date', x.line_date, 'kind', x.kind, 'source', x.source, 'doc_key', x.doc_key, 'doc_number', x.doc_number,
               'reference', x.reference, 'description', x.description,
               'debit', case when (p_side = 'customer') = (x.amount > 0) and x.amount <> 0 then abs(x.amount) else 0 end,
               'credit', case when (p_side = 'customer') = (x.amount < 0) and x.amount <> 0 then abs(x.amount) else 0 end,
               'balance', round(x.running, 2), 'source_amount', x.source_amount, 'method', x.method) order by x.n)
        from x), '[]'::jsonb))
  from t;
$$;

create or replace function public.acc_statement_parties(p_side text, p_q text default null, p_limit integer default 25, p_offset integer default 0)
returns jsonb language sql stable as $$
  with g as (
    select lower(btrim(coalesce(party, ''))) as party_key, btrim(party) as party, doc_date, balance_amount, in_totals
      from public.acc_document_register
     where doc_type = case p_side when 'customer' then 'sale' when 'supplier' then 'purchase' end
       and (in_totals or totals_reason = 'reversed')
  ),
  p as (
    select party_key, mode() within group (order by party) as party, count(*) filter (where in_totals) as documents,
           round(coalesce(sum(balance_amount) filter (where in_totals), 0), 2) as balance, max(doc_date) as last_date
      from g where party_key <> '' group by party_key
  ),
  f as (select * from p where nullif(btrim(coalesce(p_q, '')), '') is null or position(lower(btrim(p_q)) in party_key) > 0),
  k as (select least(greatest(coalesce(p_limit, 25), 1), 200) as lim, greatest(coalesce(p_offset, 0), 0) as off)
  select jsonb_build_object(
    'side', p_side, 'total', (select count(*) from f), 'limit', k.lim, 'offset', k.off,
    'side_parties', (select count(*) from p),
    'side_documents', (select count(*) from g where in_totals),
    'side_balance', (select round(coalesce(sum(balance_amount), 0), 2) from g where in_totals),
    'unnamed_documents', (select count(*) from g where in_totals and party_key = ''),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object('party', s.party, 'party_key', s.party_key, 'documents', s.documents, 'balance', s.balance, 'last_date', s.last_date)
                       order by s.documents desc, s.party_key)
        from (select * from f order by documents desc, party_key limit (select lim from k) offset (select off from k)) s), '[]'::jsonb))
  from k;
$$;

-- ====================================================================== B. attachments
create table if not exists public.acc_attachments (
  id            uuid primary key default gen_random_uuid(),
  -- Exactly one scope: a native invoice, a native bill, or an imported document (record_type + external_id).
  invoice_id    uuid references public.acc_invoices (id) on delete cascade,
  bill_id       uuid references public.acc_bills (id) on delete cascade,
  record_type   text check (record_type in ('sales_invoice', 'purchase_invoice')),
  external_id   text,
  file_name     text not null check (length(file_name) between 1 and 200 and file_name !~ '[/\\[:cntrl:]]'),
  content_type  text not null check (content_type in (
                  'application/pdf', 'image/png', 'image/jpeg', 'image/webp',
                  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  'text/csv', 'text/plain')),
  byte_size     integer not null check (byte_size between 1 and 4194304),
  sha256        text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  content       bytea not null,
  note          text check (note is null or length(note) <= 500),
  uploaded_by   uuid,
  created_at    timestamptz not null default now(),
  deleted_at    timestamptz,
  deleted_by    uuid,
  constraint acc_attachments_scope_chk check (num_nonnulls(invoice_id, bill_id, external_id) = 1 and (external_id is null) = (record_type is null)),
  constraint acc_attachments_size_chk check (byte_size = octet_length(content)),
  constraint acc_attachments_hash_chk check (sha256 = encode(sha256(content), 'hex'))
);
-- Files are already compressed (PDF, images, Office); keep them out of line without another compression pass.
alter table public.acc_attachments alter column content set storage external;
-- The same file is stored once per document while it is live.
create unique index if not exists acc_attachments_invoice_file_uk on public.acc_attachments (invoice_id, sha256) where invoice_id is not null and deleted_at is null;
create unique index if not exists acc_attachments_bill_file_uk on public.acc_attachments (bill_id, sha256) where bill_id is not null and deleted_at is null;
create unique index if not exists acc_attachments_source_file_uk on public.acc_attachments (record_type, external_id, sha256) where external_id is not null and deleted_at is null;
alter table public.acc_attachments enable row level security;

-- Attachment row without its bytes.
create or replace function public.acc_attachment_json(a public.acc_attachments) returns jsonb language sql immutable as $$
  select jsonb_build_object('id', a.id, 'invoice_id', a.invoice_id, 'bill_id', a.bill_id, 'record_type', a.record_type, 'external_id', a.external_id,
    'file_name', a.file_name, 'content_type', a.content_type, 'byte_size', a.byte_size, 'sha256', a.sha256, 'note', a.note,
    'uploaded_by', a.uploaded_by, 'created_at', a.created_at, 'deleted_at', a.deleted_at, 'deleted_by', a.deleted_by);
$$;

-- p_scope: {"kind": "invoice" | "bill" | "sales_invoice" | "purchase_invoice", "id": "<uuid or SmartLife id>"}.
create or replace function public.acc_attachment_add(p_scope jsonb, p_file_name text, p_content_type text, p_content_base64 text,
                                                     p_note text default null, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_kind text := p_scope->>'kind';
  v_id text := nullif(btrim(p_scope->>'id'), '');
  v_name text := nullif(btrim(p_file_name), '');
  v_note text := nullif(btrim(p_note), '');
  v_content bytea; v_sha text; v_doc uuid; v_audit_type text; v_row public.acc_attachments%rowtype;
begin
  if v_kind is null or v_kind not in ('invoice', 'bill', 'sales_invoice', 'purchase_invoice') or v_id is null then raise exception 'ACC:INVALID_ATTACHMENT_TARGET'; end if;
  if v_name is null or length(v_name) > 200 or v_name ~ '[/\\[:cntrl:]]' then raise exception 'ACC:INVALID_FILE_NAME'; end if;
  if v_note is not null and length(v_note) > 500 then raise exception 'ACC:NOTE_TOO_LONG'; end if;
  if p_content_type is null or p_content_type not in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp',
       'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
       'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/csv', 'text/plain') then
    raise exception 'ACC:FILE_TYPE_NOT_ALLOWED';
  end if;
  begin
    v_content := decode(coalesce(p_content_base64, ''), 'base64');
  exception when others then raise exception 'ACC:INVALID_FILE';
  end;
  if octet_length(v_content) = 0 then raise exception 'ACC:FILE_EMPTY'; end if;
  if octet_length(v_content) > 4194304 then raise exception 'ACC:FILE_TOO_LARGE'; end if;
  v_sha := encode(sha256(v_content), 'hex');

  if v_kind = 'invoice' then
    select id into v_doc from public.acc_invoices where id = v_id::uuid;
  elsif v_kind = 'bill' then
    select id into v_doc from public.acc_bills where id = v_id::uuid;
  else
    select id into v_doc from public.erp_financial_source_records
     where tenant_id = 'alfarooque' and source_system = 'smartlife' and record_type = v_kind and external_id = v_id;
  end if;
  if v_doc is null then raise exception 'ACC:NOT_FOUND'; end if;
  v_audit_type := case when v_kind in ('invoice', 'sales_invoice') then 'invoice' else 'bill' end;

  -- Two uploads of the same file to the same document wait for each other; the second finds the first.
  perform pg_advisory_xact_lock(hashtextextended('acc_attachment:' || v_kind || ':' || v_id || ':' || v_sha, 0));
  select * into v_row from public.acc_attachments a
   where a.sha256 = v_sha and a.deleted_at is null
     and case v_kind when 'invoice' then a.invoice_id = v_doc when 'bill' then a.bill_id = v_doc
              else a.record_type = v_kind and a.external_id = v_id end;
  if found then return jsonb_build_object('attachment', public.acc_attachment_json(v_row), 'duplicate', true); end if;

  insert into public.acc_attachments (invoice_id, bill_id, record_type, external_id, file_name, content_type, byte_size, sha256, content, note, uploaded_by)
  values (case when v_kind = 'invoice' then v_doc end, case when v_kind = 'bill' then v_doc end,
          case when v_kind in ('sales_invoice', 'purchase_invoice') then v_kind end, case when v_kind in ('sales_invoice', 'purchase_invoice') then v_id end,
          v_name, p_content_type, octet_length(v_content), v_sha, v_content, v_note, p_actor)
  returning * into v_row;
  -- An imported document has no native id: its audit row carries the source record's id and names the source.
  insert into public.acc_document_audit (doc_type, doc_id, action, actor, detail)
  values (v_audit_type, v_doc, 'attachment_upload', p_actor, jsonb_build_object('attachment_id', v_row.id, 'file_name', v_row.file_name,
          'content_type', v_row.content_type, 'byte_size', v_row.byte_size, 'sha256', v_row.sha256)
          || case when v_kind in ('sales_invoice', 'purchase_invoice') then jsonb_build_object('source', 'smartlife', 'record_type', v_kind, 'external_id', v_id) else '{}'::jsonb end);
  return jsonb_build_object('attachment', public.acc_attachment_json(v_row), 'duplicate', false);
exception when invalid_text_representation then raise exception 'ACC:NOT_FOUND';
end $$;

create or replace function public.acc_attachment_delete(p_scope jsonb, p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_kind text := p_scope->>'kind';
  v_id text := nullif(btrim(p_scope->>'id'), '');
  v_row public.acc_attachments%rowtype; v_doc uuid;
begin
  if v_kind is null or v_kind not in ('invoice', 'bill', 'sales_invoice', 'purchase_invoice') or v_id is null then raise exception 'ACC:INVALID_ATTACHMENT_TARGET'; end if;
  -- The attachment must belong to the document named in the request, so one module's permission never reaches another's files.
  select * into v_row from public.acc_attachments a
   where a.id = p_id
     and case v_kind when 'invoice' then a.invoice_id::text = v_id when 'bill' then a.bill_id::text = v_id
              else a.record_type = v_kind and a.external_id = v_id end
   for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_row.deleted_at is not null then return jsonb_build_object('attachment', public.acc_attachment_json(v_row), 'replayed', true); end if;
  update public.acc_attachments set deleted_at = now(), deleted_by = p_actor where id = p_id returning * into v_row;
  v_doc := coalesce(v_row.invoice_id, v_row.bill_id, (select id from public.erp_financial_source_records
             where tenant_id = 'alfarooque' and source_system = 'smartlife' and record_type = v_row.record_type and external_id = v_row.external_id));
  if v_doc is not null then
    insert into public.acc_document_audit (doc_type, doc_id, action, actor, detail)
    values (case when v_kind in ('invoice', 'sales_invoice') then 'invoice' else 'bill' end, v_doc, 'attachment_delete', p_actor,
            jsonb_build_object('attachment_id', v_row.id, 'file_name', v_row.file_name, 'byte_size', v_row.byte_size, 'sha256', v_row.sha256)
            || case when v_row.external_id is not null then jsonb_build_object('source', 'smartlife', 'record_type', v_row.record_type, 'external_id', v_row.external_id) else '{}'::jsonb end);
  end if;
  return jsonb_build_object('attachment', public.acc_attachment_json(v_row), 'replayed', false);
end $$;

-- The bytes of one live attachment of the named document, base64 (PostgREST carries JSON).
create or replace function public.acc_attachment_content(p_scope jsonb, p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object('id', a.id, 'file_name', a.file_name, 'content_type', a.content_type, 'byte_size', a.byte_size,
                            'sha256', a.sha256, 'content_base64', encode(a.content, 'base64'))
    from public.acc_attachments a
   where a.id = p_id and a.deleted_at is null
     and case p_scope->>'kind' when 'invoice' then a.invoice_id::text = btrim(p_scope->>'id') when 'bill' then a.bill_id::text = btrim(p_scope->>'id')
              when 'sales_invoice' then a.record_type = 'sales_invoice' and a.external_id = btrim(p_scope->>'id')
              when 'purchase_invoice' then a.record_type = 'purchase_invoice' and a.external_id = btrim(p_scope->>'id')
              else false end;
$$;

-- ====================================================================== access: the server (service role) only
do $$
declare r text; f text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.acc_party_statement_lines from %I', r);
      execute format('revoke all on public.acc_attachments from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select on public.acc_party_statement_lines to service_role;
    grant select, insert, update on public.acc_attachments to service_role;
  end if;
  foreach f in array array['acc_party_statement(text,text,date,date)', 'acc_statement_parties(text,text,integer,integer)',
    'acc_attachment_json(public.acc_attachments)', 'acc_attachment_add(jsonb,text,text,text,text,uuid)',
    'acc_attachment_delete(jsonb,uuid,uuid)', 'acc_attachment_content(jsonb,uuid)'] loop
    execute format('revoke all on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.%s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function public.%s to service_role', f); end if;
  end loop;
end $$;

commit;
