-- Accounting v25: cash and bank vouchers kept in this application's own books: receipt vouchers, payment vouchers,
-- expenses, transfers between cash/bank accounts and manual journal entries.
--
-- Additive and re-runnable. Run after v05-v24. After applying on Supabase, RE-RUN acc-schema-v20-function-grants.sql
-- (the access block at the end of this file already does the same for the objects below).
-- No imported row (erp_financial_source_records, erp_smartlife_*) is written, updated or locked by this file or by its
-- functions. No function or view of an earlier migration is re-created.
--
-- APPLYING THIS FILE GIVES A DRAFT-ONLY SYSTEM. Vouchers can be saved as drafts; nothing can be posted to the ledger
-- until the owner switches on acc_settings.native_voucher_posting_enabled (default false). Posting also needs: a cutover
-- date, a voucher date on or after it, an open period, the mapped posting accounts and a valid cash/bank account.
-- A reversal is not held by the switch (it must always be possible) but obeys the period lock and the cutover date.
--
-- What it adds
--   acc_settings.native_voucher_posting_enabled   the release switch for all five kinds, default false.
--   acc_money_accounts      the cash boxes and bank accounts money is received into and paid from: a chart account
--                           plus a kind (cash | bank). Two posting keys (cash, bank) cannot express a transfer between
--                           two bank accounts.
--   acc_vouchers            one document table. kind: receipt | payment | expense | transfer | journal.
--                           status: Draft -> Posted -> Reversed. A draft may be changed or deleted; a posted voucher is
--                           never edited or deleted, only reversed.
--   acc_voucher_lines       allocation lines (which invoice, bill or imported document a party voucher settles) and
--                           account lines (the accounts of an account voucher, an expense or a manual journal).
--   acc_voucher_audit       every create, update, post, allocation, reversal, draft delete and attachment change.
--   acc_voucher_register    read-only view: voucher, allocated, unallocated, account names, journal numbers.
--   acc_payments.voucher_id a posted receipt, payment or expense voucher writes exactly ONE acc_payments row (unique).
--                           A party voucher also writes one acc_payment_allocations row per document, so the paid
--                           amount, the register, the statements, the ageing and the payments report of v12-v23 read
--                           it with no change. Transfers and manual journals write no payment row.
--   acc_payments_voucher_guard   trigger: the payment row of a voucher can only be reversed by acc_reverse_voucher.
--                           acc_reverse_payment (v19) derives the side of a payment from ONE document; for a voucher
--                           over several documents, or over none, it would post a wrong reversal. It now stops with
--                           ACC:USE_VOUCHER_REVERSAL and its transaction rolls back. A trigger, not a new body of
--                           acc_reverse_payment, so re-running v14 or v19 cannot remove the guard.
--   acc_attachments.voucher_id   a file may be attached to a voucher. The scope check becomes
--                           acc_attachments_scope_v25_chk (invoice, bill, imported document or voucher: exactly one);
--                           it REPLACES acc_attachments_scope_chk (v16), the only existing object this file removes.
--                           For the three older scopes the rule is the same. The v16 functions are untouched.
--
-- Journal entries (all through acc_post_journal_by_account, v18: period lock, balance rule, journal numbering)
--   receipt from a customer      Dr cash/bank (amount)            Cr receivables (amount)        source_type payment
--   payment to a supplier        Dr payables (amount)             Cr cash/bank (amount)          source_type payment
--   receipt, account lines       Dr cash/bank (sum)               Cr each line account           source_type payment
--   payment, account lines       Dr each line account             Cr cash/bank (sum)             source_type payment
--   expense                      Dr line accounts (net), Dr input_vat (tax)   Cr cash/bank (gross)   source_type expense
--   transfer                     Dr destination account           Cr source account              source_type transfer
--   manual journal               the lines as entered, total debit = total credit               source_type manual_journal
--   reversal                     the posted entry's own lines with the sides swapped, reverses_entry_id set,
--                                source_type payment_reversal | expense_reversal | transfer_reversal | manual_journal_reversal
--   Amounts have two decimals; a third decimal is refused, never rounded.
--
-- Rules (the functions below are the single definition)
--   Advance   a party voucher posts its WHOLE amount to the control account (receivables / payables). What is not
--             allocated to a document is the party's advance = amount - live allocations, computed, never stored.
--             Allocating it later (acc_allocate_voucher) moves no ledger: the same control account would be debited
--             and credited (precedent: acc_apply_credit, v14).
--   Scope     a receipt is from a customer, a payment is to a supplier. An unallocated advance is refunded by
--             reversing the voucher.
--   Control accounts in account lines and manual journals: the accounts mapped to receivables and payables are always
--             refused (the party statement is built from documents; a hand-posted line would be invisible there).
--             output_vat, input_vat and inventory are refused unless the caller passes p_allow_control, and that is
--             honoured for a manual journal only. An account without a type, a heading and an inactive account are
--             refused. A cash/bank account cannot be a line of a receipt, payment or expense (that is a transfer); a
--             manual journal may post to one.
--   Numbering RCPT- and PAY- share the receipt / payment sequences of v05 and v19. EXP-, TRF- and JV- have their own.
--             The number is drawn inside the posting transaction: a refused posting consumes no number.
--   Idempotency   save by idempotency_key; post and reverse by state (a second call returns the same voucher);
--             allocate by idempotency_key. acc_payments.idempotency_key = 'voucher:<id>' and the unique voucher_id are
--             a second barrier against two payment rows for one voucher.
--   Every call that names a voucher also names its kind; a different kind answers ACC:NOT_FOUND, so the permission of
--             one module never reaches another module's document.
--   Isolation every writing function locks first (a row, or an advisory lock for an imported document) and then reads
--             what is owed. That is only correct when the read sees what was committed while the lock was awaited,
--             which is READ COMMITTED, the level the API uses. Under any other level they stop with
--             ACC:ISOLATION_NOT_SUPPORTED before anything is read or written.
--   Amounts   NaN and infinity are numbers to Postgres and pass a plain "> 0" test; acc_voucher_amount_ok is the one
--             test every amount goes through, and the tables refuse NaN by themselves as well.
--   A deleted draft keeps its create key in the audit: a late retry of that create answers ACC:VOUCHER_DELETED and
--             never makes a second voucher.
--   A reversal is dated from the voucher date up to today (for a voucher dated ahead: on its own date), never later:
--             its allocations leave the documents the moment it is posted.
--   A cash/bank account keeps its chart account once any voucher (a draft too) names it or any entry was posted to
--             that chart account; posting and saving a voucher share a lock with acc_save_money_account.
--
-- Rollback (safe while no voucher has been posted; otherwise reverse the posted vouchers and export first):
--   drop trigger if exists acc_payments_voucher_guard on acc_payments;
--   drop function if exists acc_voucher_attachment_content(uuid, text, uuid), acc_voucher_attachment_delete(uuid, text, uuid, uuid),
--     acc_voucher_attachment_add(uuid, text, text, text, text, text, uuid), acc_report_voucher_vat(date, date), acc_party_advances(text, text),
--     acc_voucher_open_documents(text, text), acc_voucher_blockers(uuid, boolean), acc_delete_draft_voucher(uuid, text, uuid),
--     acc_allocate_voucher(jsonb, uuid), acc_reverse_voucher(uuid, text, text, integer, uuid, date),
--     acc_post_voucher(uuid, text, integer, uuid, boolean), acc_save_voucher(jsonb, uuid), acc_voucher_doc(uuid),
--     acc_money_account_balances(date), acc_save_money_account(jsonb, uuid), acc_voucher_assert_allocation(text, text, uuid, uuid, text, text, numeric),
--     acc_assert_voucher_account(uuid, text, boolean), acc_voucher_amount_ok(numeric, boolean), acc_voucher_assert_read_committed(),
--     acc_payments_voucher_guard();
--   drop view if exists acc_voucher_register;
--   delete from acc_attachments where voucher_id is not null;   (export the files first)
--   alter table acc_attachments add constraint acc_attachments_scope_chk check (num_nonnulls(invoice_id, bill_id, external_id) = 1 and (external_id is null) = (record_type is null));
--   alter table acc_attachments drop constraint acc_attachments_scope_v25_chk, drop column voucher_id;
--   alter table acc_payments drop column voucher_id;
--   drop table if exists acc_voucher_audit, acc_voucher_lines, acc_vouchers, acc_money_accounts;
--   The acc_settings column is defaulted and can stay.

begin;

-- ------------------------------------------------------------------ structure
alter table acc_settings add column if not exists native_voucher_posting_enabled boolean not null default false;
comment on column acc_settings.native_voucher_posting_enabled is 'Release switch (v25): receipt, payment, expense, transfer and manual-journal vouchers can be posted to the ledger. Default false = drafts only.';

create table if not exists acc_money_accounts (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (btrim(name) <> '' and length(name) <= 120),
  name_ar     text,
  kind        text not null check (kind in ('cash', 'bank')),
  account_id  uuid not null unique references acc_chart_of_accounts(id),
  is_active   boolean not null default true,
  created_by  uuid,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
comment on table acc_money_accounts is 'Cash boxes and bank accounts used by vouchers (v25): one chart account each. The balance is the ledger balance of that account; nothing is stored here.';

create table if not exists acc_vouchers (
  id                      uuid primary key default gen_random_uuid(),
  kind                    text not null check (kind in ('receipt', 'payment', 'expense', 'transfer', 'journal')),
  counterpart             text check (counterpart in ('party', 'account')),
  status                  text not null default 'Draft' check (status in ('Draft', 'Posted', 'Reversed')),
  voucher_number          text unique,
  voucher_date            date not null default current_date,
  amount                  numeric(16,2) not null default 0 check (amount >= 0 and amount <> 'NaN'::numeric),
  currency                text not null default 'SAR' check (currency = 'SAR'),
  money_account_id        uuid references acc_money_accounts(id),
  to_money_account_id     uuid references acc_money_accounts(id),
  party_type              text check (party_type in ('customer', 'supplier')),
  party_name              text,
  party_ref               text,
  party_vat_number        text,
  supplier_invoice_number text,
  reference               text,
  notes                   text,
  payment_id              uuid references acc_payments(id),
  journal_entry_id        uuid references acc_journal_entries(id),
  reversal_entry_id       uuid references acc_journal_entries(id),
  idempotency_key         text,
  version                 integer not null default 1,
  created_by              uuid,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  posted_by               uuid,
  posted_at               timestamptz,
  reversed_by             uuid,
  reversed_at             timestamptz,
  reversal_reason         text,
  -- A receipt or payment is either from/to a party or against accounts; the other kinds have no counterpart.
  constraint acc_vouchers_counterpart_chk check ((kind in ('receipt', 'payment')) = (counterpart is not null)),
  -- v25 scope: a receipt is from a customer, a payment (or an expense) is to a supplier.
  constraint acc_vouchers_party_chk check (
    (party_type is null or (kind = 'receipt' and party_type = 'customer') or (kind in ('payment', 'expense') and party_type = 'supplier'))
    and (counterpart is distinct from 'party' or party_type is not null)),
  constraint acc_vouchers_money_chk check (
    (kind <> 'journal' or money_account_id is null)
    and (kind = 'transfer' or to_money_account_id is null)
    and (to_money_account_id is null or to_money_account_id is distinct from money_account_id)),
  -- A voucher that left Draft has its number, its journal entry and, for a cash voucher, its one payment row.
  constraint acc_vouchers_posted_chk check (
    status = 'Draft'
    or (voucher_number is not null and journal_entry_id is not null and posted_at is not null
        and (payment_id is not null) = (kind in ('receipt', 'payment', 'expense')))),
  constraint acc_vouchers_draft_chk check (
    status <> 'Draft' or (voucher_number is null and journal_entry_id is null and payment_id is null and posted_at is null)),
  constraint acc_vouchers_reversed_chk check ((status = 'Reversed') = (reversal_entry_id is not null) and (status = 'Reversed') = (reversed_at is not null))
);
create unique index if not exists acc_vouchers_idempotency_uk on acc_vouchers (idempotency_key) where idempotency_key is not null;
create index if not exists acc_vouchers_kind_idx on acc_vouchers (kind, status, voucher_date desc);
create index if not exists acc_vouchers_party_idx on acc_vouchers (party_type, lower(btrim(party_name))) where party_name is not null;
create index if not exists acc_vouchers_money_idx on acc_vouchers (money_account_id);
comment on table acc_vouchers is 'Receipt, payment, expense, transfer and manual-journal vouchers (v25). Written only through the acc_*_voucher functions.';

create table if not exists acc_voucher_lines (
  id                  uuid primary key default gen_random_uuid(),
  voucher_id          uuid not null references acc_vouchers(id) on delete cascade,
  sort_order          integer not null default 0,
  line_type           text not null check (line_type in ('allocation', 'account')),
  -- allocation: exactly one document
  invoice_id          uuid references acc_invoices(id) on delete restrict,
  bill_id             uuid references acc_bills(id) on delete restrict,
  source_record_type  text,
  source_external_id  text,
  amount              numeric(16,2),
  -- account line
  account_id          uuid references acc_chart_of_accounts(id),
  description         text,
  debit               numeric(16,2) not null default 0,
  credit              numeric(16,2) not null default 0,
  tax_code_id         uuid,
  tax_rate            numeric,
  tax_amount          numeric(16,2) not null default 0,
  cost_center_id      uuid,
  constraint acc_voucher_lines_shape_chk check (
    (line_type = 'allocation'
       and num_nonnulls(invoice_id, bill_id, source_external_id) = 1
       and (source_external_id is null) = (source_record_type is null)
       and (source_record_type is null or source_record_type in ('sales_invoice', 'purchase_invoice'))
       and (source_external_id is null or btrim(source_external_id) <> '')
       and amount is not null and amount > 0 and amount <> 'NaN'::numeric
       and account_id is null and debit = 0 and credit = 0 and tax_amount = 0 and tax_code_id is null)
    or (line_type = 'account'
       and account_id is not null
       and invoice_id is null and bill_id is null and source_external_id is null and source_record_type is null and amount is null
       and debit >= 0 and credit >= 0 and tax_amount >= 0
       and debit <> 'NaN'::numeric and credit <> 'NaN'::numeric and tax_amount <> 'NaN'::numeric))
);
create index if not exists acc_voucher_lines_voucher_idx on acc_voucher_lines (voucher_id, sort_order);
-- One line per document on a voucher, so the limit of a document is checked against one figure, never split over two lines.
create unique index if not exists acc_voucher_lines_invoice_uk on acc_voucher_lines (voucher_id, invoice_id) where invoice_id is not null;
create unique index if not exists acc_voucher_lines_bill_uk on acc_voucher_lines (voucher_id, bill_id) where bill_id is not null;
create unique index if not exists acc_voucher_lines_source_uk on acc_voucher_lines (voucher_id, source_record_type, source_external_id) where source_external_id is not null;
create index if not exists acc_voucher_lines_account_idx on acc_voucher_lines (account_id) where account_id is not null;
comment on column acc_voucher_lines.cost_center_id is 'Reserved (v25): stored on the voucher line only. acc_journal_lines has no cost-centre column, so it does not reach the ledger yet.';

create table if not exists acc_voucher_audit (
  id          bigint generated always as identity primary key,
  voucher_id  uuid,
  kind        text not null check (kind in ('receipt', 'payment', 'expense', 'transfer', 'journal', 'money_account')),
  action      text not null,
  actor       uuid,
  request_key text,
  detail      jsonb not null default '{}'::jsonb,
  at          timestamptz not null default now()
);
create index if not exists acc_voucher_audit_voucher_idx on acc_voucher_audit (voucher_id, at);
create unique index if not exists acc_voucher_audit_request_uk on acc_voucher_audit (request_key) where request_key is not null;
comment on table acc_voucher_audit is 'Audit of vouchers (v25). No foreign key: the row of a deleted draft is kept. kind money_account = a change of acc_money_accounts (voucher_id is null, the account is in detail).';

alter table acc_money_accounts enable row level security;
alter table acc_vouchers enable row level security;
alter table acc_voucher_lines enable row level security;
alter table acc_voucher_audit enable row level security;

-- A posted cash voucher owns exactly one payment row. The foreign key is added NOT VALID and then validated, so the
-- existing rows (all null) are checked without holding the stronger lock for the scan.
alter table acc_payments add column if not exists voucher_id uuid;
comment on column acc_payments.voucher_id is 'The voucher (v25) this payment row belongs to. Null for a payment recorded on a document (v05), a refund or credit application (v14) and a settlement of an imported document (v19).';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_payments_voucher_fk' and conrelid = 'acc_payments'::regclass) then
    alter table acc_payments add constraint acc_payments_voucher_fk foreign key (voucher_id) references acc_vouchers(id) not valid;
  end if;
  alter table acc_payments validate constraint acc_payments_voucher_fk;
end $$;
create unique index if not exists acc_payments_voucher_uk on acc_payments (voucher_id) where voucher_id is not null;

-- Attachments gain a fourth scope. The new check is added NOT VALID and validated (every existing row passed the old
-- check with voucher_id null, so it passes the new one); the old check is dropped only after the new one exists, and
-- only when it is the rule v16 created. Anything else under that name stops the migration: nothing is applied.
alter table acc_attachments add column if not exists voucher_id uuid;
do $$
declare v_def text;
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_attachments_voucher_fk' and conrelid = 'acc_attachments'::regclass) then
    alter table acc_attachments add constraint acc_attachments_voucher_fk foreign key (voucher_id) references acc_vouchers(id) on delete cascade not valid;
  end if;
  alter table acc_attachments validate constraint acc_attachments_voucher_fk;
  if not exists (select 1 from pg_constraint where conname = 'acc_attachments_scope_v25_chk' and conrelid = 'acc_attachments'::regclass) then
    alter table acc_attachments add constraint acc_attachments_scope_v25_chk check (
      num_nonnulls(invoice_id, bill_id, external_id, voucher_id) = 1 and (external_id is null) = (record_type is null)) not valid;
  end if;
  alter table acc_attachments validate constraint acc_attachments_scope_v25_chk;
  select pg_get_constraintdef(oid) into v_def from pg_constraint where conname = 'acc_attachments_scope_chk' and conrelid = 'acc_attachments'::regclass;
  if found then
    -- Compared without spaces, brackets and case, so the way a Postgres version prints the rule does not matter.
    if lower(regexp_replace(regexp_replace(v_def, '\s*NOT VALID\s*$', ''), '[[:space:]()]', '', 'g'))
       <> 'checknum_nonnullsinvoice_id,bill_id,external_id=1andexternal_idisnull=record_typeisnull' then
      raise exception 'acc_attachments_scope_chk is not the rule of v16 (found: %). v25 replaces only that rule; review the constraint before applying.', v_def;
    end if;
    alter table acc_attachments drop constraint acc_attachments_scope_chk;
  end if;
end $$;
create unique index if not exists acc_attachments_voucher_file_uk on acc_attachments (voucher_id, sha256) where voucher_id is not null and deleted_at is null;

-- ------------------------------------------------------------------ guard: a voucher's payment row is reversed by its voucher only
-- acc_reverse_voucher sets acc.voucher_reversal to the payment's id for the one update it makes (transaction-local).
create or replace function acc_payments_voucher_guard() returns trigger language plpgsql as $$
begin
  if old.voucher_id is not null and new.reversed_at is distinct from old.reversed_at
     and coalesce(current_setting('acc.voucher_reversal', true), '') <> old.id::text then
    raise exception 'ACC:USE_VOUCHER_REVERSAL';
  end if;
  return new;
end $$;
drop trigger if exists acc_payments_voucher_guard on acc_payments;
create trigger acc_payments_voucher_guard before update of reversed_at on acc_payments
  for each row execute function acc_payments_voucher_guard();

-- ------------------------------------------------------------------ register
create or replace view public.acc_voucher_register
with (security_invoker = true) as
select v.id, v.kind, v.counterpart, v.status, v.voucher_number, v.voucher_date, v.amount, v.currency,
       v.money_account_id, m.name as money_account_name, m.name_ar as money_account_name_ar, m.kind as money_account_kind,
       mc.account_code as money_account_code,
       v.to_money_account_id, t.name as to_money_account_name, t.name_ar as to_money_account_name_ar,
       v.party_type, v.party_name, lower(btrim(coalesce(v.party_name, ''))) as party_key, v.party_ref, v.party_vat_number,
       v.supplier_invoice_number, v.reference, v.notes,
       v.payment_id, v.journal_entry_id, je.journal_number, v.reversal_entry_id, re.journal_number as reversal_journal_number,
       x.allocated,
       case when v.counterpart = 'party' then case when v.status = 'Reversed' then 0::numeric else v.amount - x.allocated end end as unallocated,
       lt.tax_amount, lt.line_count,
       v.version, v.created_by, v.created_at, v.updated_at, v.posted_by, v.posted_at, v.reversed_by, v.reversed_at, v.reversal_reason,
       lower(concat_ws(' ', v.voucher_number, v.party_name, v.reference, v.supplier_invoice_number, je.journal_number)) as search_text
  from public.acc_vouchers v
  left join public.acc_money_accounts m on m.id = v.money_account_id
  left join public.acc_chart_of_accounts mc on mc.id = m.account_id
  left join public.acc_money_accounts t on t.id = v.to_money_account_id
  left join public.acc_journal_entries je on je.id = v.journal_entry_id
  left join public.acc_journal_entries re on re.id = v.reversal_entry_id
  cross join lateral (
    -- Draft: what the draft intends to allocate. Posted: the live allocations of its payment row (the figure every
    -- other screen reads). Reversed: nothing.
    select case v.status
             when 'Draft' then (select coalesce(sum(l.amount), 0) from public.acc_voucher_lines l where l.voucher_id = v.id and l.line_type = 'allocation')
             when 'Posted' then (select coalesce(sum(a.amount), 0) from public.acc_payment_allocations a
                                   join public.acc_payments p on p.id = a.payment_id and p.reversed_at is null
                                  where a.payment_id = v.payment_id)
             else 0::numeric end as allocated) x
  cross join lateral (
    select coalesce(sum(l.tax_amount), 0) as tax_amount, count(*) as line_count from public.acc_voucher_lines l where l.voucher_id = v.id) lt;

comment on view public.acc_voucher_register is
  'Vouchers (v25) with allocated and unallocated amounts, cash/bank account names and journal numbers. Read-only.';

-- ------------------------------------------------------------------ rules every function below shares
-- The functions below lock (a row, or an advisory lock for an imported document) and then read what is owed. The read
-- must see what was committed while the lock was awaited: READ COMMITTED. Under REPEATABLE READ or SERIALIZABLE the
-- read after the lock still sees the older snapshot, and two allocations could together exceed what is open.
create or replace function acc_voucher_assert_read_committed() returns void language plpgsql stable as $$
begin
  if current_setting('transaction_isolation') is distinct from 'read committed' then raise exception 'ACC:ISOLATION_NOT_SUPPORTED'; end if;
end $$;

-- An amount a voucher may carry: a real number that fits numeric(16,2), with at most two decimals, above zero (or
-- zero where a side of a line may be empty). NaN is greater than every number and infinity is a number too, so
-- "> 0" alone admits both; they fail here because neither is below the upper bound. Null is refused.
create or replace function acc_voucher_amount_ok(p_value numeric, p_allow_zero boolean default false) returns boolean language sql immutable as $$
  select coalesce(p_value >= 0 and p_value < 100000000000000 and (coalesce(p_allow_zero, false) or p_value > 0) and scale(p_value) <= 2, false);
$$;

-- ------------------------------------------------------------------ account rules
-- p_role: 'money'   the chart account of a cash/bank account;
--         'line'    an account line of a receipt or payment;  'expense'  an account line of an expense;
--         'journal' a line of a manual journal.
-- p_allow_control admits the accounts mapped to output_vat, input_vat and inventory, for a manual journal only.
create or replace function acc_assert_voucher_account(p_account uuid, p_role text, p_allow_control boolean default false)
returns void language plpgsql stable as $$
declare v_acc acc_chart_of_accounts%rowtype; v_key text;
begin
  if p_role is null or p_role not in ('money', 'line', 'expense', 'journal') then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
  if p_account is null then
    raise exception 'ACC:%', case p_role when 'money' then 'MONEY_ACCOUNT_REQUIRED' when 'expense' then 'EXPENSE_ACCOUNT_REQUIRED' else 'INVALID_VOUCHER_LINE' end;
  end if;
  select * into v_acc from acc_chart_of_accounts where id = p_account;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  if not v_acc.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
  if not v_acc.is_postable then raise exception 'ACC:ACCOUNT_NOT_POSTABLE'; end if;
  if v_acc.account_type is null then raise exception 'ACC:ACCOUNT_TYPE_MISSING'; end if;

  if p_role = 'money' then
    -- A cash/bank account may carry the cash or bank posting key and no other.
    select key into v_key from acc_posting_accounts where account_id = p_account and key not in ('cash', 'bank') order by key limit 1;
    if v_key is not null then raise exception 'ACC:CONTROL_ACCOUNT_BLOCKED:%', v_key; end if;
    -- Same rule as the cash and bank posting keys (v18, acc_posting_type_ok).
    if not acc_posting_type_ok('cash', v_acc.account_type) then raise exception 'ACC:ACCOUNT_TYPE_NOT_PLAUSIBLE:money'; end if;
    return;
  end if;

  select key into v_key from acc_posting_accounts where account_id = p_account and key in ('receivables', 'payables') order by key limit 1;
  if v_key is not null then raise exception 'ACC:CONTROL_ACCOUNT_BLOCKED:%', v_key; end if;
  if not (p_role = 'journal' and coalesce(p_allow_control, false)) then
    select key into v_key from acc_posting_accounts where account_id = p_account and key in ('output_vat', 'input_vat', 'inventory') order by key limit 1;
    if v_key is not null then raise exception 'ACC:CONTROL_ACCOUNT_BLOCKED:%', v_key; end if;
  end if;
  if p_role in ('line', 'expense') then
    if exists (select 1 from acc_money_accounts where account_id = p_account)
       or exists (select 1 from acc_posting_accounts where account_id = p_account and key in ('cash', 'bank')) then
      raise exception 'ACC:MONEY_ACCOUNT_AS_LINE';
    end if;
  end if;
  -- Same rule as the purchases posting key (v18): an expense is charged to an expense account, or to an asset account
  -- (a prepayment, a small asset).
  if p_role = 'expense' and v_acc.account_type not in ('Expense', 'Asset') then raise exception 'ACC:EXPENSE_ACCOUNT_REQUIRED'; end if;
end $$;

-- One allocation of a party voucher against what the document owes NOW. The caller holds the document's lock (row lock
-- of a native invoice or bill, the v19 advisory lock of an imported document) before it calls this. Used by posting,
-- by a later allocation and by the read-only list of blockers, so the rule exists once.
create or replace function acc_voucher_assert_allocation(p_party_type text, p_party_name text, p_invoice uuid, p_bill uuid,
                                                         p_source_type text, p_source_ext text, p_amount numeric)
returns void language plpgsql stable as $$
declare v_status text; v_owed numeric; v_paid numeric; v_party text; v_state jsonb; v_open numeric;
begin
  if not acc_voucher_amount_ok(p_amount) then raise exception 'ACC:INVALID_AMOUNT'; end if;
  if p_party_type is null or p_party_type not in ('customer', 'supplier') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if num_nonnulls(p_invoice, p_bill, p_source_ext) <> 1 or (p_source_ext is null) <> (p_source_type is null)
     or (p_source_type is not null and p_source_type not in ('sales_invoice', 'purchase_invoice')) then
    raise exception 'ACC:INVALID_PAYMENT_TARGET';
  end if;
  if p_source_ext is null then
    if (p_invoice is not null) <> (p_party_type = 'customer') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
    if p_invoice is not null then
      select status, total_amount + adjusted_total, customer_name into v_status, v_owed, v_party from acc_invoices where id = p_invoice;
      v_paid := acc_document_paid('invoice', p_invoice);
    else
      select status, total_amount + adjusted_total, vendor_name into v_status, v_owed, v_party from acc_bills where id = p_bill;
      v_paid := acc_document_paid('bill', p_bill);
    end if;
    if v_status is null then raise exception 'ACC:NOT_FOUND'; end if;
    if v_status not in ('Posted', 'Partially Paid') then raise exception 'ACC:NOT_PAYABLE'; end if;
    -- What is owed or paid must be a known number (every number is below NaN; null is unknown): otherwise the
    -- comparison below would be null or true-by-NaN and let anything through.
    if not coalesce(v_owed < 'NaN'::numeric and v_paid < 'NaN'::numeric, false) then raise exception 'ACC:NOT_PAYABLE'; end if;
    if v_paid + p_amount > v_owed then raise exception 'ACC:OVERPAYMENT'; end if;
  else
    if (p_source_type = 'sales_invoice') <> (p_party_type = 'customer') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
    v_state := acc_source_settlement_state(case p_source_type when 'sales_invoice' then 'invoice' else 'bill' end, p_source_ext);
    if v_state is null or not coalesce((v_state->>'can_settle')::boolean, false) then raise exception 'ACC:%', coalesce(v_state->>'reason', 'NOT_PAYABLE'); end if;
    v_open := (v_state->>'open_amount')::numeric;
    -- A credit on an imported document is paid out through the document itself (v19), not through a voucher. An
    -- open amount that is not a known number is not payable either.
    if not coalesce(v_open < 'NaN'::numeric, false) or v_open <= 0 then raise exception 'ACC:NOT_PAYABLE'; end if;
    if p_amount > v_open then raise exception 'ACC:EXCEEDS_OPEN'; end if;
    v_party := v_state->>'party';
  end if;
  if nullif(btrim(coalesce(p_party_name, '')), '') is null then raise exception 'ACC:PARTY_REQUIRED'; end if;
  if lower(btrim(coalesce(v_party, ''))) <> lower(btrim(p_party_name)) then raise exception 'ACC:DIFFERENT_PARTY'; end if;
end $$;

-- ------------------------------------------------------------------ cash and bank accounts
-- p_payload: { id?, name, name_ar?, kind: 'cash'|'bank', account_id, is_active? }. With id only the keys present change.
create or replace function acc_save_money_account(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_id uuid; v_old acc_money_accounts%rowtype; v_new acc_money_accounts%rowtype;
  v_name text; v_name_ar text; v_kind text; v_account uuid; v_active boolean;
begin
  perform acc_voucher_assert_read_committed();
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  v_id := nullif(p_payload->>'id', '')::uuid;
  -- Exclusive: saving and posting a voucher take the same lock shared, so neither runs while an account is re-pointed.
  perform pg_advisory_xact_lock(hashtext('acc_money_accounts'));
  if v_id is not null then
    select * into v_old from acc_money_accounts where id = v_id for update;
    if not found then raise exception 'ACC:NOT_FOUND'; end if;
  end if;
  if p_payload ? 'is_active' and jsonb_typeof(p_payload->'is_active') <> 'boolean' then raise exception 'ACC:INVALID_PATCH'; end if;
  v_name := case when p_payload ? 'name' or v_id is null then nullif(btrim(p_payload->>'name'), '') else v_old.name end;
  v_name_ar := case when p_payload ? 'name_ar' or v_id is null then nullif(btrim(p_payload->>'name_ar'), '') else v_old.name_ar end;
  v_kind := case when p_payload ? 'kind' or v_id is null then p_payload->>'kind' else v_old.kind end;
  v_account := case when p_payload ? 'account_id' or v_id is null then nullif(p_payload->>'account_id', '')::uuid else v_old.account_id end;
  v_active := case when p_payload ? 'is_active' then (p_payload->>'is_active')::boolean when v_id is null then true else v_old.is_active end;
  if v_name is null or length(v_name) > 120 then raise exception 'ACC:MONEY_ACCOUNT_NAME_REQUIRED'; end if;
  if v_kind is null or v_kind not in ('cash', 'bank') then raise exception 'ACC:INVALID_MONEY_ACCOUNT_KIND'; end if;
  if v_account is null then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  -- The chart account is checked when it is chosen and when the cash/bank account is switched back on.
  if v_id is null or v_account <> v_old.account_id or (v_active and not v_old.is_active) then
    perform acc_assert_voucher_account(v_account, 'money', false);
  end if;
  if exists (select 1 from acc_money_accounts where account_id = v_account and (v_id is null or id <> v_id)) then
    raise exception 'ACC:ACCOUNT_ALREADY_MAPPED:money_account';
  end if;
  -- The chart account stays once the cash/bank account is in use:
  --   a voucher names it, a draft included (the draft would post to another account than the one its user saw);
  --   or any entry was posted to its chart account, by a voucher, a manual journal or the opening balance (those
  --   lines stay where they are, so the balance shown for this cash/bank account would silently change).
  if v_id is not null and v_account <> v_old.account_id then
    if exists (select 1 from acc_vouchers where money_account_id = v_id or to_money_account_id = v_id) then
      raise exception 'ACC:MONEY_ACCOUNT_IN_USE';
    end if;
    if exists (select 1 from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
                where l.account_id = v_old.account_id and e.status = 'Posted') then
      raise exception 'ACC:MONEY_ACCOUNT_IN_USE';
    end if;
  end if;

  if v_id is null then
    insert into acc_money_accounts (name, name_ar, kind, account_id, is_active, created_by)
    values (v_name, v_name_ar, v_kind, v_account, v_active, p_actor) returning * into v_new;
  else
    update acc_money_accounts set name = v_name, name_ar = v_name_ar, kind = v_kind, account_id = v_account, is_active = v_active, updated_at = now()
     where id = v_id returning * into v_new;
  end if;
  insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
  values (null, 'money_account', case when v_id is null then 'create' else 'update' end, p_actor,
          jsonb_build_object('money_account_id', v_new.id, 'before', case when v_id is null then null else to_jsonb(v_old) end, 'after', to_jsonb(v_new)));
  return jsonb_build_object('money_account', to_jsonb(v_new));
end $$;

-- Ledger balance of every cash/bank account as of a day: posted native entries on its chart account, the opening
-- balance entry included. in_cash_flow says whether the cash-flow report counts the account without a heading being
-- named (it counts the accounts mapped to the posting keys cash and bank, v23).
create or replace function acc_money_account_balances(p_as_of date default current_date) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'as_of', coalesce(p_as_of, current_date),
    'cutover_date', (select cutover_date from acc_settings order by id limit 1),
    'accounts', coalesce(jsonb_agg(jsonb_build_object(
        'id', x.id, 'name', x.name, 'name_ar', x.name_ar, 'kind', x.kind, 'is_active', x.is_active,
        'account_id', x.account_id, 'account_code', x.account_code, 'account_name', x.account_name, 'account_name_ar', x.account_name_ar,
        'balance', x.balance, 'entries', x.entries, 'last_entry_date', x.last_entry_date, 'in_cash_flow', x.in_cash_flow)
        order by x.kind, lower(x.name), x.id), '[]'::jsonb),
    'total', coalesce(sum(x.balance), 0))
  from (
    select m.id, m.name, m.name_ar, m.kind, m.is_active, m.account_id, c.account_code, c.name as account_name, c.name_ar as account_name_ar,
           coalesce(b.balance, 0) as balance, coalesce(b.entries, 0) as entries, b.last_entry_date,
           exists (select 1 from acc_posting_accounts p where p.account_id = m.account_id and p.key in ('cash', 'bank')) as in_cash_flow
      from acc_money_accounts m
      join acc_chart_of_accounts c on c.id = m.account_id
      left join lateral (
        select sum(l.debit - l.credit) as balance, count(distinct e.id) as entries, max(e.entry_date) as last_entry_date
          from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
         where l.account_id = m.account_id and e.status = 'Posted' and e.entry_date <= coalesce(p_as_of, current_date)) b on true) x
$$;

-- ------------------------------------------------------------------ voucher document
create or replace function acc_voucher_doc(p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'voucher', to_jsonb(v),
    'lines', coalesce((select jsonb_agg(to_jsonb(l) || jsonb_build_object('account_code', c.account_code, 'account_name', c.name, 'account_name_ar', c.name_ar)
                                        order by l.sort_order, l.id)
                         from acc_voucher_lines l left join acc_chart_of_accounts c on c.id = l.account_id
                        where l.voucher_id = v.id), '[]'::jsonb),
    'allocated', r.allocated, 'unallocated', r.unallocated, 'tax_amount', r.tax_amount,
    'money_account', (select to_jsonb(m) from acc_money_accounts m where m.id = v.money_account_id),
    'to_money_account', (select to_jsonb(m) from acc_money_accounts m where m.id = v.to_money_account_id),
    'journal_number', r.journal_number, 'reversal_journal_number', r.reversal_journal_number)
  from acc_vouchers v join acc_voucher_register r on r.id = v.id
  where v.id = p_id
$$;

-- ------------------------------------------------------------------ save a draft
-- p_payload: { id?, expected_version?, idempotency_key?, kind, counterpart?, voucher_date?, amount?, money_account_id?,
--              to_money_account_id?, party_name?, party_ref?, party_vat_number?, supplier_invoice_number?, reference?, notes?,
--              lines: allocation { invoice_id | bill_id | source_record_type + source_external_id, amount }
--                     account    { account_id, description?, debit, credit, tax_code_id?, cost_center_id? } }
-- A draft only: no switch, no cutover date, no period and no posting account is needed to save one. The tax of an
-- expense line is computed here from its tax code (net x rate, two decimals); it is never taken from the caller.
create or replace function acc_save_voucher(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_id uuid; v_key text; v_kind text; v_cp text; v_ptype text; v_party text; v_amount numeric; v_money uuid; v_to uuid;
  v_lines jsonb; v acc_vouchers%rowtype; v_line jsonb; v_i integer := 0; v_action text;
  v_ltype text; v_inv uuid; v_bill uuid; v_stype text; v_sext text; v_lamount numeric; v_acct uuid; v_dr numeric; v_cr numeric;
  v_code uuid; v_rate numeric; v_tax numeric; v_status text;
  v_sum numeric := 0; v_sum_dr numeric := 0; v_sum_cr numeric := 0; v_doc jsonb;
begin
  perform acc_voucher_assert_read_committed();
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  -- Shared with posting; acc_save_money_account takes it exclusively. Taken before any row lock.
  perform pg_advisory_xact_lock_shared(hashtext('acc_money_accounts'));
  v_id := nullif(p_payload->>'id', '')::uuid;
  v_key := nullif(btrim(p_payload->>'idempotency_key'), '');
  v_kind := p_payload->>'kind';
  if v_kind is null or v_kind not in ('receipt', 'payment', 'expense', 'transfer', 'journal') then raise exception 'ACC:INVALID_VOUCHER_KIND'; end if;
  v_cp := case when v_kind in ('receipt', 'payment') then coalesce(nullif(p_payload->>'counterpart', ''), 'party') end;
  if v_cp is not null and v_cp not in ('party', 'account') then raise exception 'ACC:INVALID_VOUCHER_KIND'; end if;
  v_party := nullif(btrim(p_payload->>'party_name'), '');
  v_ptype := case when v_cp = 'party' then case v_kind when 'receipt' then 'customer' else 'supplier' end
                  when v_kind = 'expense' and v_party is not null then 'supplier' end;
  -- v25 scope: a receipt is from a customer, a payment or an expense is to a supplier.
  if nullif(p_payload->>'party_type', '') is not null and (p_payload->>'party_type') is distinct from v_ptype then
    raise exception 'ACC:INVALID_PAYMENT_TARGET';
  end if;
  if v_cp = 'party' and v_party is null then raise exception 'ACC:PARTY_REQUIRED'; end if;
  -- A receipt or payment against accounts may still name who paid or was paid (printed on the voucher); it has no party type.
  if v_kind in ('transfer', 'journal') then v_party := null; end if;
  v_amount := nullif(p_payload->>'amount', '')::numeric;
  if v_amount is not null and not acc_voucher_amount_ok(v_amount) then raise exception 'ACC:INVALID_AMOUNT'; end if;
  v_money := case when v_kind <> 'journal' then nullif(p_payload->>'money_account_id', '')::uuid end;
  v_to := case when v_kind = 'transfer' then nullif(p_payload->>'to_money_account_id', '')::uuid end;
  if v_money is not null and not exists (select 1 from acc_money_accounts where id = v_money) then raise exception 'ACC:MONEY_ACCOUNT_REQUIRED'; end if;
  if v_to is not null and (v_to = v_money or not exists (select 1 from acc_money_accounts where id = v_to)) then raise exception 'ACC:TRANSFER_ACCOUNTS_INVALID'; end if;
  v_lines := coalesce(p_payload->'lines', '[]'::jsonb);
  if jsonb_typeof(v_lines) <> 'array' then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
  if v_kind = 'transfer' and jsonb_array_length(v_lines) > 0 then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
  if (v_kind in ('expense', 'journal') or v_cp = 'account') and jsonb_array_length(v_lines) = 0 then raise exception 'ACC:NO_LINES'; end if;

  if v_id is null then
    if v_key is not null then
      select * into v from acc_vouchers where idempotency_key = v_key;
      if found then
        if v.kind <> v_kind then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
        v_doc := acc_voucher_doc(v.id);
        if v_doc is null then raise exception 'ACC:VOUCHER_DELETED'; end if;       -- deleted between the two reads
        return v_doc || jsonb_build_object('replayed', true);
      end if;
      -- The draft this key created was deleted: a late retry of that create must not make a second voucher.
      if exists (select 1 from acc_voucher_audit where request_key = 'deleted-create:' || v_key) then raise exception 'ACC:VOUCHER_DELETED'; end if;
    end if;
    insert into acc_vouchers (kind, counterpart, status, party_type, party_name, idempotency_key, created_by, version)
    values (v_kind, v_cp, 'Draft', v_ptype, v_party, v_key, p_actor, 1)
    on conflict (idempotency_key) where idempotency_key is not null do nothing
    returning * into v;
    if not found then
      select * into v from acc_vouchers where idempotency_key = v_key;
      if not found then raise exception 'ACC:VOUCHER_DELETED'; end if;             -- created and deleted meanwhile
      if v.kind <> v_kind then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
      return acc_voucher_doc(v.id) || jsonb_build_object('replayed', true);
    end if;
    v_action := 'create';
  else
    select * into v from acc_vouchers where id = v_id for update;
    if not found or v.kind <> v_kind then raise exception 'ACC:NOT_FOUND'; end if;
    if v.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
    if nullif(p_payload->>'expected_version', '') is null or (p_payload->>'expected_version')::integer <> v.version then
      raise exception 'ACC:STALE_VERSION';
    end if;
    delete from acc_voucher_lines where voucher_id = v_id;
    v_action := 'update';
  end if;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    v_i := v_i + 1;
    if jsonb_typeof(v_line) <> 'object' then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    v_ltype := coalesce(nullif(v_line->>'line_type', ''), case when nullif(v_line->>'account_id', '') is not null then 'account' else 'allocation' end);
    -- A party voucher carries allocations only; every other voucher carries account lines only.
    if v_ltype is distinct from (case when v_cp = 'party' then 'allocation' else 'account' end) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;

    if v_ltype = 'allocation' then
      v_inv := nullif(v_line->>'invoice_id', '')::uuid;
      v_bill := nullif(v_line->>'bill_id', '')::uuid;
      v_stype := nullif(btrim(v_line->>'source_record_type'), '');
      v_sext := nullif(btrim(v_line->>'source_external_id'), '');
      v_lamount := nullif(v_line->>'amount', '')::numeric;
      if not acc_voucher_amount_ok(v_lamount) then raise exception 'ACC:INVALID_AMOUNT'; end if;
      if num_nonnulls(v_inv, v_bill, v_sext) <> 1 or (v_sext is null) <> (v_stype is null)
         or (v_stype is not null and v_stype not in ('sales_invoice', 'purchase_invoice')) then
        raise exception 'ACC:INVALID_PAYMENT_TARGET';
      end if;
      if (v_inv is not null or coalesce(v_stype = 'sales_invoice', false)) <> (v_ptype = 'customer') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
      if v_sext is null then
        if v_inv is not null then select status into v_status from acc_invoices where id = v_inv;
        else select status into v_status from acc_bills where id = v_bill; end if;
        if not found then raise exception 'ACC:NOT_FOUND'; end if;
        -- Only a posted document can be named, so a draft document is never held by a voucher line.
        if v_status not in ('Posted', 'Partially Paid') then raise exception 'ACC:NOT_PAYABLE'; end if;
      elsif not exists (select 1 from erp_financial_source_records r where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife'
                                                                   and r.record_type = v_stype and r.external_id = v_sext) then
        raise exception 'ACC:NOT_FOUND';
      end if;
      if exists (select 1 from acc_voucher_lines l where l.voucher_id = v.id and l.line_type = 'allocation'
                    and l.invoice_id is not distinct from v_inv and l.bill_id is not distinct from v_bill
                    and l.source_record_type is not distinct from v_stype and l.source_external_id is not distinct from v_sext) then
        raise exception 'ACC:DUPLICATE_LINE';
      end if;
      insert into acc_voucher_lines (voucher_id, sort_order, line_type, invoice_id, bill_id, source_record_type, source_external_id, amount)
      values (v.id, v_i, 'allocation', v_inv, v_bill, v_stype, v_sext, v_lamount);
    else
      v_acct := nullif(v_line->>'account_id', '')::uuid;
      if v_acct is null then raise exception 'ACC:%', case when v_kind = 'expense' then 'EXPENSE_ACCOUNT_REQUIRED' else 'INVALID_VOUCHER_LINE' end; end if;
      if not exists (select 1 from acc_chart_of_accounts where id = v_acct) then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
      v_dr := coalesce(nullif(v_line->>'debit', '')::numeric, 0);
      v_cr := coalesce(nullif(v_line->>'credit', '')::numeric, 0);
      if not acc_voucher_amount_ok(v_dr, true) or not acc_voucher_amount_ok(v_cr, true) then raise exception 'ACC:INVALID_AMOUNT'; end if;
      if (v_dr > 0) = (v_cr > 0) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
      -- A receipt credits its line accounts; a payment and an expense debit them; a journal carries both sides.
      if (v_kind = 'receipt' and v_dr > 0) or (v_kind in ('payment', 'expense') and v_cr > 0) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
      v_code := nullif(v_line->>'tax_code_id', '')::uuid;
      v_rate := null; v_tax := 0;
      if v_code is not null then
        if v_kind <> 'expense' then raise exception 'ACC:TAX_NOT_ALLOWED'; end if;
        select rate_pct into v_rate from acc_tax_codes where id = v_code and is_active;
        if not found then raise exception 'ACC:UNKNOWN_TAX_CODE'; end if;
        v_tax := round(v_dr * v_rate / 100, 2);
        if not acc_voucher_amount_ok(v_tax, true) then raise exception 'ACC:INVALID_AMOUNT'; end if;
      end if;
      insert into acc_voucher_lines (voucher_id, sort_order, line_type, account_id, description, debit, credit, tax_code_id, tax_rate, tax_amount, cost_center_id)
      values (v.id, v_i, 'account', v_acct, nullif(btrim(v_line->>'description'), ''), v_dr, v_cr, v_code, v_rate, v_tax,
              nullif(v_line->>'cost_center_id', '')::uuid);
      v_sum := v_sum + v_dr + v_cr + v_tax; v_sum_dr := v_sum_dr + v_dr; v_sum_cr := v_sum_cr + v_cr;
    end if;
  end loop;

  -- The amount: as given; where it follows from the lines and was not given, the total of the lines.
  if v_amount is null then
    v_amount := case when v_kind = 'journal' then greatest(v_sum_dr, v_sum_cr) when v_kind = 'expense' or v_cp = 'account' then v_sum end;
  end if;
  if not acc_voucher_amount_ok(v_amount) then raise exception 'ACC:INVALID_AMOUNT'; end if;

  update acc_vouchers set
    counterpart = v_cp, party_type = v_ptype, party_name = v_party,
    party_ref = case when v_party is not null then nullif(btrim(p_payload->>'party_ref'), '') end,
    party_vat_number = case when v_party is not null then nullif(btrim(p_payload->>'party_vat_number'), '') end,
    supplier_invoice_number = case when v_kind = 'expense' then nullif(btrim(p_payload->>'supplier_invoice_number'), '') end,
    voucher_date = coalesce(nullif(p_payload->>'voucher_date', '')::date, case when v_action = 'create' then current_date else voucher_date end),
    amount = v_amount, money_account_id = v_money, to_money_account_id = v_to,
    reference = nullif(btrim(p_payload->>'reference'), ''), notes = nullif(btrim(p_payload->>'notes'), ''),
    version = case when v_action = 'update' then version + 1 else version end,
    updated_at = now()
  where id = v.id;

  insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
  values (v.id, v_kind, v_action, p_actor, jsonb_build_object('lines', v_i, 'amount', v_amount));
  return acc_voucher_doc(v.id);
end $$;

-- ------------------------------------------------------------------ post
-- p_allow_control: the caller may post a manual journal to the accounts mapped to output_vat, input_vat and inventory.
create or replace function acc_post_voucher(p_id uuid, p_kind text, p_expected_version integer, p_actor uuid default null,
                                            p_allow_control boolean default false) returns jsonb
language plpgsql as $$
declare
  v acc_vouchers%rowtype; v_enabled boolean; v_cutover date; v_money acc_money_accounts%rowtype; v_to acc_money_accounts%rowtype;
  v_line record; v_ctrl_key text; v_ctrl uuid; v_vat uuid;
  v_alloc numeric := 0; v_dr numeric := 0; v_cr numeric := 0; v_tax numeric := 0; v_n integer := 0;
  v_lines jsonb := '[]'::jsonb; v_in boolean; v_number text; v_entry uuid; v_pay uuid;
begin
  perform acc_voucher_assert_read_committed();
  -- 1. The voucher row. A second click waits here, then finds it posted and gets the same voucher back.
  select * into v from acc_vouchers where id = p_id for update;
  if not found or v.kind is distinct from p_kind then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status = 'Posted' then return acc_voucher_doc(p_id) || jsonb_build_object('replayed', true); end if;
  if v.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;

  -- 2. Gates, before a number is drawn or a row is written. The settings row is share-locked for the rest of the
  --    transaction, so the cutover date cannot move meanwhile (acc_set_cutover_date takes it for update).
  select native_voucher_posting_enabled, cutover_date into v_enabled, v_cutover from acc_settings order by id limit 1 for share;
  if not coalesce(v_enabled, false) then raise exception 'ACC:VOUCHER_POSTING_DISABLED'; end if;
  if v_cutover is null then raise exception 'ACC:NO_CUTOVER_DATE'; end if;
  if v.voucher_date < v_cutover then raise exception 'ACC:DATE_BEFORE_CUTOVER'; end if;
  if p_expected_version is null or p_expected_version <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
  perform acc_assert_period_open(v.voucher_date);
  if not acc_voucher_amount_ok(v.amount) then raise exception 'ACC:INVALID_AMOUNT'; end if;

  -- 3. The cash or bank account (every kind except a manual journal). The cash/bank accounts cannot be re-pointed or
  --    created while this posting reads them: acc_save_money_account takes the same lock exclusively.
  perform pg_advisory_xact_lock_shared(hashtext('acc_money_accounts'));
  if v.kind <> 'journal' then
    select * into v_money from acc_money_accounts where id = v.money_account_id for share;
    if not found then raise exception 'ACC:MONEY_ACCOUNT_REQUIRED'; end if;
    if not v_money.is_active then raise exception 'ACC:MONEY_ACCOUNT_INACTIVE'; end if;
    perform acc_assert_voucher_account(v_money.account_id, 'money', false);
  end if;
  v_in := v.kind = 'receipt';

  if v.kind in ('receipt', 'payment') and v.counterpart = 'party' then
    if nullif(btrim(v.party_name), '') is null then raise exception 'ACC:PARTY_REQUIRED'; end if;
    if exists (select 1 from acc_voucher_lines where voucher_id = p_id and line_type <> 'allocation') then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    v_ctrl_key := case v.party_type when 'customer' then 'receivables' else 'payables' end;
    select account_id into v_ctrl from acc_posting_accounts where key = v_ctrl_key;
    if v_ctrl is null then raise exception 'ACC:POSTING_ACCOUNT_MISSING:%', v_ctrl_key; end if;

    -- 4. Lock every allocated document in one fixed order: invoices by id, bills by id, imported documents by key
    --    (the same advisory lock a settlement of that document takes, v19).
    perform 1 from acc_invoices where id in (select invoice_id from acc_voucher_lines where voucher_id = p_id and invoice_id is not null) order by id for update;
    perform 1 from acc_bills where id in (select bill_id from acc_voucher_lines where voucher_id = p_id and bill_id is not null) order by id for update;
    for v_line in select distinct source_record_type as t, source_external_id as x from acc_voucher_lines
                   where voucher_id = p_id and source_external_id is not null order by 1, 2 loop
      perform pg_advisory_xact_lock(hashtextextended('acc_source_settlement:' || v_line.t || ':' || v_line.x, 0));
    end loop;

    -- 5. Each allocation against what is owed now, read after the locks. A document appears once per voucher
    --    (unique indexes on acc_voucher_lines), so this check cannot be split across two lines.
    for v_line in select * from acc_voucher_lines where voucher_id = p_id and line_type = 'allocation' order by sort_order, id loop
      perform acc_voucher_assert_allocation(v.party_type, v.party_name, v_line.invoice_id, v_line.bill_id,
                                            v_line.source_record_type, v_line.source_external_id, v_line.amount);
      v_alloc := v_alloc + v_line.amount;
    end loop;
    if v_alloc > v.amount then raise exception 'ACC:ALLOCATION_EXCEEDS_VOUCHER'; end if;

    -- The whole amount goes to the control account; what is not allocated stays there as the party's advance.
    v_lines := jsonb_build_array(
      jsonb_build_object('account_id', v_money.account_id, 'debit', case when v_in then v.amount else 0 end,
                         'credit', case when v_in then 0 else v.amount end, 'description', v.party_name),
      jsonb_build_object('account_id', v_ctrl, 'debit', case when v_in then 0 else v.amount end,
                         'credit', case when v_in then v.amount else 0 end,
                         'description', case when v_alloc < v.amount then 'On account ' || (v.amount - v_alloc)::text else 'Allocated in full' end));

  elsif v.kind = 'transfer' then
    if exists (select 1 from acc_voucher_lines where voucher_id = p_id) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    select * into v_to from acc_money_accounts where id = v.to_money_account_id for share;
    if not found or v_to.id = v_money.id or not v_to.is_active then raise exception 'ACC:TRANSFER_ACCOUNTS_INVALID'; end if;
    perform acc_assert_voucher_account(v_to.account_id, 'money', false);
    v_lines := jsonb_build_array(
      jsonb_build_object('account_id', v_to.account_id, 'debit', v.amount, 'credit', 0, 'description', 'Transfer from ' || v_money.name),
      jsonb_build_object('account_id', v_money.account_id, 'debit', 0, 'credit', v.amount, 'description', 'Transfer to ' || v_to.name));

  else
    -- Account lines: a receipt credits them, a payment or an expense debits them, a journal carries both sides.
    if exists (select 1 from acc_voucher_lines where voucher_id = p_id and line_type <> 'account') then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    for v_line in select * from acc_voucher_lines where voucher_id = p_id and line_type = 'account' order by sort_order, id loop
      perform acc_assert_voucher_account(v_line.account_id, case v.kind when 'expense' then 'expense' when 'journal' then 'journal' else 'line' end, p_allow_control);
      if not acc_voucher_amount_ok(v_line.debit, true) or not acc_voucher_amount_ok(v_line.credit, true) or not acc_voucher_amount_ok(v_line.tax_amount, true) then
        raise exception 'ACC:INVALID_AMOUNT';
      end if;
      if (v_line.debit > 0) = (v_line.credit > 0) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
      if (v.kind = 'receipt' and v_line.debit > 0) or (v.kind in ('payment', 'expense') and v_line.credit > 0) then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
      if v_line.tax_amount <> 0 and v.kind <> 'expense' then raise exception 'ACC:TAX_NOT_ALLOWED'; end if;
      v_lines := v_lines || jsonb_build_object('account_id', v_line.account_id, 'debit', v_line.debit, 'credit', v_line.credit, 'description', v_line.description);
      v_dr := v_dr + v_line.debit; v_cr := v_cr + v_line.credit; v_tax := v_tax + v_line.tax_amount; v_n := v_n + 1;
    end loop;
    if v_n = 0 then raise exception 'ACC:NO_LINES'; end if;
    if v.kind = 'journal' then
      if v_n < 2 or v_dr <> v_cr or v.amount <> v_dr then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
    else
      if v.amount <> v_dr + v_cr + v_tax then raise exception 'ACC:VOUCHER_TOTAL_MISMATCH'; end if;
      if v_tax > 0 then
        if nullif(btrim(v.party_name), '') is null or nullif(btrim(v.party_vat_number), '') is null or nullif(btrim(v.supplier_invoice_number), '') is null then
          raise exception 'ACC:EXPENSE_VAT_NEEDS_SUPPLIER';
        end if;
        select account_id into v_vat from acc_posting_accounts where key = 'input_vat';
        if v_vat is null then raise exception 'ACC:POSTING_ACCOUNT_MISSING:%', 'input_vat'; end if;
        v_lines := v_lines || jsonb_build_object('account_id', v_vat, 'debit', v_tax, 'credit', 0, 'description', 'Input VAT');
      end if;
      v_lines := v_lines || jsonb_build_object('account_id', v_money.account_id, 'debit', case when v_in then v.amount else 0 end,
                                               'credit', case when v_in then 0 else v.amount end, 'description', coalesce(v.party_name, v.reference, v.kind));
    end if;
  end if;

  -- 6. Number, payment row, allocations, journal entry and status in this one transaction: anything that fails
  --    below rolls the number back with everything else.
  v_number := acc_next_document_number(
    case v.kind when 'journal' then 'manual_journal' else v.kind end, extract(year from v.voucher_date)::integer,
    case v.kind when 'receipt' then 'RCPT-' when 'payment' then 'PAY-' when 'expense' then 'EXP-' when 'transfer' then 'TRF-' else 'JV-' end);
  if v.kind in ('receipt', 'payment', 'expense') then
    insert into acc_payments (payment_number, payment_type, purpose, payment_date, amount, currency, reference, party_name, notes,
                              created_by, idempotency_key, account_key, voucher_id)
    values (v_number, case when v_in then 'receipt' else 'payment' end, 'payment', v.voucher_date, v.amount, 'SAR', v.reference,
            nullif(btrim(v.party_name), ''), v.notes, p_actor, 'voucher:' || v.id::text, v_money.kind, v.id)
    returning id into v_pay;
    insert into acc_payment_allocations (payment_id, invoice_id, bill_id, source_record_type, source_external_id, amount)
    select v_pay, invoice_id, bill_id, source_record_type, source_external_id, amount
      from acc_voucher_lines where voucher_id = p_id and line_type = 'allocation' order by sort_order, id;
  end if;
  v_entry := acc_post_journal_by_account(v.voucher_date,
    initcap(v.kind) || ' voucher ' || v_number || coalesce(' — ' || nullif(btrim(v.party_name), ''), ''), v_number,
    case when v.kind in ('receipt', 'payment') then 'payment' when v.kind = 'journal' then 'manual_journal' else v.kind end,
    case when v.kind in ('receipt', 'payment') then v_pay else v.id end, v_lines, p_actor);
  if v_pay is not null then update acc_payments set journal_entry_id = v_entry where id = v_pay; end if;
  for v_line in select invoice_id, bill_id from acc_voucher_lines where voucher_id = p_id and coalesce(invoice_id, bill_id) is not null loop
    perform acc_refresh_document_status(case when v_line.invoice_id is not null then 'invoice' else 'bill' end, coalesce(v_line.invoice_id, v_line.bill_id));
  end loop;
  update acc_vouchers set voucher_number = v_number, status = 'Posted', posted_at = now(), posted_by = p_actor, payment_id = v_pay,
    journal_entry_id = v_entry, version = version + 1, updated_at = now() where id = p_id;
  insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
  values (p_id, v.kind, 'post', p_actor, jsonb_build_object('number', v_number, 'amount', v.amount, 'allocated', v_alloc,
          'unallocated', case when v.counterpart = 'party' then v.amount - v_alloc end, 'journal_entry_id', v_entry,
          'allow_control', coalesce(p_allow_control, false)));
  if v_pay is not null then
    insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
    values ('payment', v_pay, 'voucher_post', p_actor, jsonb_build_object('voucher_id', p_id, 'number', v_number, 'amount', v.amount));
  end if;
  return acc_voucher_doc(p_id);
end $$;

-- ------------------------------------------------------------------ reverse
-- The posted entry's own lines with the sides swapped, dated p_date (today when not given). Not held by the release
-- switch. A reversed voucher keeps its number; its allocations leave every paid amount because its payment row is
-- marked reversed.
create or replace function acc_reverse_voucher(p_id uuid, p_kind text, p_reason text, p_expected_version integer,
                                               p_actor uuid default null, p_date date default current_date) returns jsonb
language plpgsql as $$
declare
  v acc_vouchers%rowtype; v_pay acc_payments%rowtype; v_cutover date; v_date date := coalesce(p_date, current_date);
  -- Today: the later of the session's date and the company's (UTC+3, the application's own "today"), so the date the
  -- application sends just after midnight in Riyadh is not taken for tomorrow.
  v_today date := greatest(current_date, ((now() at time zone 'UTC') + interval '3 hours')::date);
  v_alloc record; v_lines jsonb; v_entry uuid; v_left numeric;
begin
  perform acc_voucher_assert_read_committed();
  if nullif(btrim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v from acc_vouchers where id = p_id for update;
  if not found or v.kind is distinct from p_kind then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status = 'Reversed' then return acc_voucher_doc(p_id) || jsonb_build_object('replayed', true); end if;
  if v.status <> 'Posted' then raise exception 'ACC:NOT_REVERSIBLE'; end if;
  if p_expected_version is null or p_expected_version <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
  select cutover_date into v_cutover from acc_settings order by id limit 1 for share;
  if v_cutover is null then raise exception 'ACC:NO_CUTOVER_DATE'; end if;
  -- Not before the voucher or the cutover, and not after today: the allocations leave their documents the moment the
  -- reversal is posted, so an entry dated later would say otherwise. (A voucher dated ahead is reversed on its own date.)
  if v_date < v.voucher_date or v_date < v_cutover or v_date > greatest(v_today, v.voucher_date) then raise exception 'ACC:REVERSAL_DATE_INVALID'; end if;
  perform acc_assert_period_open(v_date);

  if v.payment_id is not null then
    -- The payment row, then its documents in the same fixed order posting uses.
    select * into v_pay from acc_payments where id = v.payment_id for update;
    if not found or v_pay.reversed_at is not null or v_pay.voucher_id is distinct from p_id then raise exception 'ACC:NOT_REVERSIBLE'; end if;
    perform 1 from acc_invoices where id in (select invoice_id from acc_payment_allocations where payment_id = v.payment_id and invoice_id is not null) order by id for update;
    perform 1 from acc_bills where id in (select bill_id from acc_payment_allocations where payment_id = v.payment_id and bill_id is not null) order by id for update;
    for v_alloc in select distinct source_record_type as t, source_external_id as x from acc_payment_allocations
                    where payment_id = v.payment_id and source_external_id is not null order by 1, 2 loop
      perform pg_advisory_xact_lock(hashtextextended('acc_source_settlement:' || v_alloc.t || ':' || v_alloc.x, 0));
    end loop;
    -- Taking this voucher away must not leave a native document with less than nothing paid: that happens when
    -- credit that rests on it has since been refunded or applied elsewhere (same rule as acc_reverse_payment, v19).
    for v_alloc in select invoice_id, bill_id, sum(amount) as amount from acc_payment_allocations
                    where payment_id = v.payment_id and coalesce(invoice_id, bill_id) is not null
                    group by invoice_id, bill_id having sum(amount) > 0 loop
      v_left := acc_document_paid(case when v_alloc.invoice_id is not null then 'invoice' else 'bill' end, coalesce(v_alloc.invoice_id, v_alloc.bill_id)) - v_alloc.amount;
      -- Refused unless what stays paid is a known number that is not negative (null and NaN do not pass).
      if not coalesce(v_left >= 0 and v_left < 'NaN'::numeric, false) then raise exception 'ACC:CREDIT_ALREADY_USED'; end if;
    end loop;
    -- The same for an imported document. A voucher never allocates more than is open, so it cannot create a credit
    -- there; but when SmartLife later lowers the document's balance below zero, v19 pays the credit out and that
    -- payout may include what this voucher received. Taking the voucher away would then leave more paid out here
    -- than received here: reverse the payout first. (acc_reverse_payment, v19, leaves this to the register's
    -- over_settled flag for its own settlements; a voucher is stricter.)
    for v_alloc in select source_record_type as t, source_external_id as x, sum(amount) as amount from acc_payment_allocations
                    where payment_id = v.payment_id and source_external_id is not null
                    group by source_record_type, source_external_id having sum(amount) > 0 loop
      v_left := acc_source_settled(v_alloc.t, v_alloc.x) - v_alloc.amount;
      if not coalesce(v_left >= 0 and v_left < 'NaN'::numeric, false) then raise exception 'ACC:CREDIT_ALREADY_USED'; end if;
    end loop;
  end if;

  select jsonb_agg(jsonb_build_object('account_id', l.account_id, 'debit', l.credit, 'credit', l.debit,
                                      'description', 'Reversal' || coalesce(': ' || nullif(btrim(l.description), ''), '')) order by l.created_at, l.id)
    into v_lines from acc_journal_lines l where l.entry_id = v.journal_entry_id;
  if v_lines is null then raise exception 'ACC:NOT_REVERSIBLE'; end if;
  v_entry := acc_post_journal_by_account(v_date, 'Reversal of ' || v.kind || ' voucher ' || v.voucher_number, v.voucher_number,
    case when v.kind in ('receipt', 'payment') then 'payment_reversal' when v.kind = 'journal' then 'manual_journal_reversal' else v.kind || '_reversal' end,
    case when v.kind in ('receipt', 'payment') then v.payment_id else v.id end, v_lines, p_actor, v.journal_entry_id);

  if v.payment_id is not null then
    perform set_config('acc.voucher_reversal', v.payment_id::text, true);
    update acc_payments set reversed_at = now(), reversal_reason = btrim(p_reason), reversal_entry_id = v_entry, updated_at = now()
     where id = v.payment_id;
    perform set_config('acc.voucher_reversal', '', true);
    for v_alloc in select distinct invoice_id, bill_id from acc_payment_allocations
                    where payment_id = v.payment_id and coalesce(invoice_id, bill_id) is not null loop
      perform acc_refresh_document_status(case when v_alloc.invoice_id is not null then 'invoice' else 'bill' end, coalesce(v_alloc.invoice_id, v_alloc.bill_id));
    end loop;
    insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
    values ('payment', v.payment_id, 'voucher_reverse', p_actor, jsonb_build_object('voucher_id', p_id, 'reason', btrim(p_reason), 'journal_entry_id', v_entry));
  end if;
  update acc_vouchers set status = 'Reversed', reversed_at = now(), reversed_by = p_actor, reversal_reason = btrim(p_reason),
    reversal_entry_id = v_entry, version = version + 1, updated_at = now() where id = p_id;
  insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
  values (p_id, v.kind, 'reverse', p_actor, jsonb_build_object('number', v.voucher_number, 'reason', btrim(p_reason), 'date', v_date,
          'journal_entry_id', v_entry, 'reverses_entry_id', v.journal_entry_id));
  return acc_voucher_doc(p_id);
end $$;

-- ------------------------------------------------------------------ allocate an advance later
-- p_payload: { voucher_id, kind, expected_version, idempotency_key,
--              allocations: [{ invoice_id | bill_id | source_record_type + source_external_id, amount }] }
-- The same checks as posting, document by document, and no journal entry: the whole amount is already on the control
-- account. No period check for that reason. A document already on the voucher takes the added amount on its one line.
create or replace function acc_allocate_voucher(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_id uuid; v_kind text; v_key text; v_expected integer; v_allocs jsonb;
  v acc_vouchers%rowtype; v_seen acc_voucher_audit%rowtype; v_pay acc_payments%rowtype; v_enabled boolean; v_cutover date;
  v_a jsonb; v_inv uuid; v_bill uuid; v_stype text; v_sext text; v_amount numeric; v_live numeric; v_new numeric := 0;
  v_keys text[] := '{}'; v_k text; v_line uuid; v_t record;
begin
  perform acc_voucher_assert_read_committed();
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  v_id := nullif(p_payload->>'voucher_id', '')::uuid;
  v_kind := p_payload->>'kind';
  v_key := nullif(btrim(p_payload->>'idempotency_key'), '');
  v_expected := nullif(p_payload->>'expected_version', '')::integer;
  v_allocs := p_payload->'allocations';
  if v_id is null then raise exception 'ACC:NOT_FOUND'; end if;
  if v_key is null then raise exception 'ACC:IDEMPOTENCY_KEY_REQUIRED'; end if;
  if v_allocs is null or jsonb_typeof(v_allocs) <> 'array' or jsonb_array_length(v_allocs) = 0 then raise exception 'ACC:NO_LINES'; end if;

  select * into v from acc_vouchers where id = v_id for update;
  if not found or v.kind is distinct from v_kind then raise exception 'ACC:NOT_FOUND'; end if;
  -- After the lock: a retry that waited behind the first request finds its allocation here and gets the voucher back.
  select * into v_seen from acc_voucher_audit where request_key = v_key;
  if found then
    if v_seen.voucher_id is distinct from v_id or v_seen.action <> 'allocate' then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
    return acc_voucher_doc(v_id) || jsonb_build_object('replayed', true);
  end if;
  if v.kind not in ('receipt', 'payment') or v.counterpart is distinct from 'party' then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if v.status <> 'Posted' then raise exception 'ACC:NOT_POSTED'; end if;
  select native_voucher_posting_enabled, cutover_date into v_enabled, v_cutover from acc_settings order by id limit 1 for share;
  if not coalesce(v_enabled, false) then raise exception 'ACC:VOUCHER_POSTING_DISABLED'; end if;
  if v_cutover is null then raise exception 'ACC:NO_CUTOVER_DATE'; end if;
  -- acc_set_cutover_date refuses a date later than a posted entry, so this cannot happen through it; it stops an
  -- allocation all the same if the date was changed another way.
  if v.voucher_date < v_cutover then raise exception 'ACC:DATE_BEFORE_CUTOVER'; end if;
  if v_expected is null or v_expected <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
  select * into v_pay from acc_payments where id = v.payment_id for update;
  if not found or v_pay.reversed_at is not null then raise exception 'ACC:NOT_POSTED'; end if;

  -- The documents, in the fixed order posting uses.
  perform 1 from acc_invoices where id in (select nullif(a->>'invoice_id', '')::uuid from jsonb_array_elements(v_allocs) a) order by id for update;
  perform 1 from acc_bills where id in (select nullif(a->>'bill_id', '')::uuid from jsonb_array_elements(v_allocs) a) order by id for update;
  for v_t in select distinct nullif(btrim(a->>'source_record_type'), '') as t, nullif(btrim(a->>'source_external_id'), '') as x
               from jsonb_array_elements(v_allocs) a where nullif(btrim(a->>'source_external_id'), '') is not null order by 1, 2 loop
    perform pg_advisory_xact_lock(hashtextextended('acc_source_settlement:' || coalesce(v_t.t, '') || ':' || v_t.x, 0));
  end loop;

  select coalesce(sum(amount), 0) into v_live from acc_payment_allocations where payment_id = v.payment_id;
  for v_a in select value from jsonb_array_elements(v_allocs) loop
    if jsonb_typeof(v_a) <> 'object' then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    v_inv := nullif(v_a->>'invoice_id', '')::uuid;
    v_bill := nullif(v_a->>'bill_id', '')::uuid;
    v_stype := nullif(btrim(v_a->>'source_record_type'), '');
    v_sext := nullif(btrim(v_a->>'source_external_id'), '');
    v_amount := nullif(v_a->>'amount', '')::numeric;
    -- A document once per request, so its limit is checked against one figure.
    v_k := coalesce(v_inv::text, v_bill::text, coalesce(v_stype, '') || ':' || coalesce(v_sext, ''));
    if v_k = any (v_keys) then raise exception 'ACC:DUPLICATE_LINE'; end if;
    v_keys := v_keys || v_k;
    perform acc_voucher_assert_allocation(v.party_type, v.party_name, v_inv, v_bill, v_stype, v_sext, v_amount);
    v_new := v_new + v_amount;
  end loop;
  if not coalesce(v_live + v_new <= v.amount and v_live < 'NaN'::numeric, false) then raise exception 'ACC:ALLOCATION_EXCEEDS_VOUCHER'; end if;

  for v_a in select value from jsonb_array_elements(v_allocs) loop
    v_inv := nullif(v_a->>'invoice_id', '')::uuid;
    v_bill := nullif(v_a->>'bill_id', '')::uuid;
    v_stype := nullif(btrim(v_a->>'source_record_type'), '');
    v_sext := nullif(btrim(v_a->>'source_external_id'), '');
    v_amount := (v_a->>'amount')::numeric;
    insert into acc_payment_allocations (payment_id, invoice_id, bill_id, source_record_type, source_external_id, amount)
    values (v.payment_id, v_inv, v_bill, v_stype, v_sext, v_amount);
    select id into v_line from acc_voucher_lines l
     where l.voucher_id = v_id and l.line_type = 'allocation'
       and l.invoice_id is not distinct from v_inv and l.bill_id is not distinct from v_bill
       and l.source_record_type is not distinct from v_stype and l.source_external_id is not distinct from v_sext;
    if found then
      update acc_voucher_lines set amount = amount + v_amount where id = v_line;
    else
      insert into acc_voucher_lines (voucher_id, sort_order, line_type, invoice_id, bill_id, source_record_type, source_external_id, amount)
      values (v_id, (select coalesce(max(sort_order), 0) + 1 from acc_voucher_lines where voucher_id = v_id), 'allocation', v_inv, v_bill, v_stype, v_sext, v_amount);
    end if;
    if coalesce(v_inv, v_bill) is not null then
      perform acc_refresh_document_status(case when v_inv is not null then 'invoice' else 'bill' end, coalesce(v_inv, v_bill));
    end if;
  end loop;

  update acc_vouchers set version = version + 1, updated_at = now() where id = v_id;
  insert into acc_voucher_audit (voucher_id, kind, action, actor, request_key, detail)
  values (v_id, v.kind, 'allocate', p_actor, v_key, jsonb_build_object('number', v.voucher_number, 'allocations', v_allocs,
          'allocated_now', v_new, 'allocated_before', v_live, 'unallocated_after', v.amount - v_live - v_new));
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', v.payment_id, 'voucher_allocate', p_actor, jsonb_build_object('voucher_id', v_id, 'allocations', v_allocs, 'allocated_now', v_new));
  return acc_voucher_doc(v_id);
end $$;

-- ------------------------------------------------------------------ delete a draft
create or replace function acc_delete_draft_voucher(p_id uuid, p_kind text, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v acc_vouchers%rowtype;
begin
  perform acc_voucher_assert_read_committed();
  select * into v from acc_vouchers where id = p_id for update;
  if not found or v.kind is distinct from p_kind then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'Draft' or v.posted_at is not null then raise exception 'ACC:NOT_DRAFT'; end if;
  delete from acc_vouchers where id = p_id;     -- its lines and attachments go with it (on delete cascade)
  -- The key that created the draft stays consumed (request_key 'deleted-create:<key>'): acc_save_voucher answers a
  -- late retry of that create with ACC:VOUCHER_DELETED instead of making the voucher again.
  insert into acc_voucher_audit (voucher_id, kind, action, actor, request_key, detail)
  values (p_id, v.kind, 'delete_draft', p_actor, 'deleted-create:' || v.idempotency_key,
          jsonb_build_object('amount', v.amount, 'voucher_date', v.voucher_date, 'party_name', v.party_name, 'idempotency_key', v.idempotency_key));
  return jsonb_build_object('deleted', true, 'id', p_id);
end $$;

-- ------------------------------------------------------------------ why a draft cannot be posted today
-- Read-only: every code acc_post_voucher would raise for this draft as things stand, not only the first. Takes no
-- lock and writes nothing, so it is an explanation, never a promise: posting checks again.
create or replace function acc_voucher_blockers(p_id uuid, p_allow_control boolean default false) returns jsonb
language plpgsql stable as $$
declare
  v acc_vouchers%rowtype; v_codes text[] := '{}'; v_enabled boolean; v_cutover date;
  v_money acc_money_accounts%rowtype; v_to acc_money_accounts%rowtype; v_line record;
  v_alloc numeric := 0; v_dr numeric := 0; v_cr numeric := 0; v_tax numeric := 0; v_n integer := 0; v_out jsonb;
begin
  select * into v from acc_vouchers where id = p_id;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'Draft' then
    return jsonb_build_object('voucher_id', p_id, 'kind', v.kind, 'status', v.status, 'can_post', false, 'blockers', jsonb_build_array('NOT_DRAFT'));
  end if;
  select native_voucher_posting_enabled, cutover_date into v_enabled, v_cutover from acc_settings order by id limit 1;
  if not coalesce(v_enabled, false) then v_codes := v_codes || 'VOUCHER_POSTING_DISABLED'::text; end if;
  if v_cutover is null then v_codes := v_codes || 'NO_CUTOVER_DATE'::text;
  elsif v.voucher_date < v_cutover then v_codes := v_codes || 'DATE_BEFORE_CUTOVER'::text; end if;
  if exists (select 1 from acc_periods where is_closed and v.voucher_date between start_date and end_date) then v_codes := v_codes || 'PERIOD_CLOSED'::text; end if;
  if not acc_voucher_amount_ok(v.amount) then v_codes := v_codes || 'INVALID_AMOUNT'::text; end if;

  if v.kind <> 'journal' then
    select * into v_money from acc_money_accounts where id = v.money_account_id;
    if not found then v_codes := v_codes || 'MONEY_ACCOUNT_REQUIRED'::text;
    elsif not v_money.is_active then v_codes := v_codes || 'MONEY_ACCOUNT_INACTIVE'::text;
    else
      begin perform acc_assert_voucher_account(v_money.account_id, 'money', false);
      exception when raise_exception then v_codes := v_codes || regexp_replace(sqlerrm, '^ACC:', ''); end;
    end if;
  end if;

  if v.kind in ('receipt', 'payment') and v.counterpart = 'party' then
    if nullif(btrim(v.party_name), '') is null then v_codes := v_codes || 'PARTY_REQUIRED'::text; end if;
    if not exists (select 1 from acc_posting_accounts where key = case v.party_type when 'customer' then 'receivables' else 'payables' end) then
      v_codes := v_codes || ('POSTING_ACCOUNT_MISSING:' || case v.party_type when 'customer' then 'receivables' else 'payables' end);
    end if;
    for v_line in select * from acc_voucher_lines where voucher_id = p_id order by sort_order, id loop
      if v_line.line_type <> 'allocation' then v_codes := v_codes || 'INVALID_VOUCHER_LINE'::text; continue; end if;
      begin perform acc_voucher_assert_allocation(v.party_type, v.party_name, v_line.invoice_id, v_line.bill_id,
                                                  v_line.source_record_type, v_line.source_external_id, v_line.amount);
      exception when raise_exception then v_codes := v_codes || regexp_replace(sqlerrm, '^ACC:', ''); end;
      v_alloc := v_alloc + v_line.amount;
    end loop;
    if v_alloc > v.amount then v_codes := v_codes || 'ALLOCATION_EXCEEDS_VOUCHER'::text; end if;

  elsif v.kind = 'transfer' then
    if exists (select 1 from acc_voucher_lines where voucher_id = p_id) then v_codes := v_codes || 'INVALID_VOUCHER_LINE'::text; end if;
    select * into v_to from acc_money_accounts where id = v.to_money_account_id;
    if not found or v_to.id = v.money_account_id or not v_to.is_active then v_codes := v_codes || 'TRANSFER_ACCOUNTS_INVALID'::text;
    else
      begin perform acc_assert_voucher_account(v_to.account_id, 'money', false);
      exception when raise_exception then v_codes := v_codes || regexp_replace(sqlerrm, '^ACC:', ''); end;
    end if;

  else
    for v_line in select * from acc_voucher_lines where voucher_id = p_id order by sort_order, id loop
      if v_line.line_type <> 'account' then v_codes := v_codes || 'INVALID_VOUCHER_LINE'::text; continue; end if;
      begin perform acc_assert_voucher_account(v_line.account_id, case v.kind when 'expense' then 'expense' when 'journal' then 'journal' else 'line' end, p_allow_control);
      exception when raise_exception then v_codes := v_codes || regexp_replace(sqlerrm, '^ACC:', ''); end;
      if (v_line.debit > 0) = (v_line.credit > 0)
         or (v.kind = 'receipt' and v_line.debit > 0) or (v.kind in ('payment', 'expense') and v_line.credit > 0) then
        v_codes := v_codes || 'INVALID_VOUCHER_LINE'::text;
      end if;
      if v_line.tax_amount <> 0 and v.kind <> 'expense' then v_codes := v_codes || 'TAX_NOT_ALLOWED'::text; end if;
      v_dr := v_dr + v_line.debit; v_cr := v_cr + v_line.credit; v_tax := v_tax + v_line.tax_amount; v_n := v_n + 1;
    end loop;
    if v_n = 0 then v_codes := v_codes || 'NO_LINES'::text;
    elsif v.kind = 'journal' then
      if v_n < 2 or v_dr <> v_cr or v.amount <> v_dr then v_codes := v_codes || 'UNBALANCED_JOURNAL'::text; end if;
    else
      if v.amount <> v_dr + v_cr + v_tax then v_codes := v_codes || 'VOUCHER_TOTAL_MISMATCH'::text; end if;
      if v_tax > 0 then
        if nullif(btrim(v.party_name), '') is null or nullif(btrim(v.party_vat_number), '') is null or nullif(btrim(v.supplier_invoice_number), '') is null then
          v_codes := v_codes || 'EXPENSE_VAT_NEEDS_SUPPLIER'::text;
        end if;
        if not exists (select 1 from acc_posting_accounts where key = 'input_vat') then v_codes := v_codes || 'POSTING_ACCOUNT_MISSING:input_vat'::text; end if;
      end if;
    end if;
  end if;

  select coalesce(jsonb_agg(c order by ord), '[]'::jsonb) into v_out
    from (select c, min(ord) as ord from unnest(v_codes) with ordinality as u(c, ord) group by c) d;
  return jsonb_build_object('voucher_id', p_id, 'kind', v.kind, 'status', v.status, 'can_post', jsonb_array_length(v_out) = 0, 'blockers', v_out);
end $$;

-- ------------------------------------------------------------------ what a party voucher may be allocated to
-- The open documents of one party as the register shows them: counted in totals, balance above zero. Posting decides;
-- this only lists.
create or replace function acc_voucher_open_documents(p_party_type text, p_party_name text) returns jsonb
language plpgsql stable as $$
declare v_party text := nullif(lower(btrim(coalesce(p_party_name, ''))), ''); v_docs jsonb;
begin
  if p_party_type is null or p_party_type not in ('customer', 'supplier') then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if v_party is null then raise exception 'ACC:PARTY_REQUIRED'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'doc_key', r.doc_key, 'source', r.source,
           'kind', case when r.source = 'native' then case r.doc_type when 'sale' then 'invoice' else 'bill' end else 'imported' end,
           'invoice_id', case when r.source = 'native' and r.doc_type = 'sale' then r.native_id end,
           'bill_id', case when r.source = 'native' and r.doc_type = 'purchase' then r.native_id end,
           'source_record_type', case when r.source <> 'native' then case r.doc_type when 'sale' then 'sales_invoice' else 'purchase_invoice' end end,
           'source_external_id', case when r.source <> 'native' then r.external_id end,
           'number', r.number, 'party', r.party, 'doc_date', r.doc_date, 'due_date', r.due_date,
           'total_amount', round(r.total_amount, 2), 'paid_amount', round(r.paid_amount, 2), 'balance', round(r.balance_amount, 2),
           'status', r.status, 'settlement_state', r.settlement_state)
           order by r.doc_date, r.doc_key), '[]'::jsonb)
    into v_docs
    from public.acc_document_register r
   where r.doc_type = case p_party_type when 'customer' then 'sale' else 'purchase' end
     and r.in_totals and round(coalesce(r.balance_amount, 0), 2) > 0
     and lower(btrim(coalesce(r.party, ''))) = v_party
     and (r.source <> 'native' or r.status in ('Posted', 'Partially Paid'))
     and coalesce(r.settlement_state, 'none') <> 'over_settled';
  return jsonb_build_object('party_type', p_party_type, 'party', btrim(p_party_name), 'documents', v_docs,
    'open_total', (select coalesce(sum((d->>'balance')::numeric), 0) from jsonb_array_elements(v_docs) d),
    'cutover_date', (select cutover_date from acc_settings order by id limit 1));
end $$;

-- Advances on account: what posted, not reversed party vouchers have not allocated to a document.
-- p_side: 'customer' (we owe the customer that much against future invoices) | 'supplier' (the supplier owes us).
-- p_party: one party, matched trimmed and case-insensitively; null or empty = every party of the side.
create or replace function acc_party_advances(p_side text, p_party text) returns jsonb
language plpgsql stable as $$
declare v_party text := nullif(lower(btrim(coalesce(p_party, ''))), ''); v_rows jsonb; v_total numeric;
begin
  if p_side is null or p_side not in ('customer', 'supplier') then raise exception 'ACC:INVALID_SIDE'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'voucher_id', r.id, 'kind', r.kind, 'voucher_number', r.voucher_number, 'voucher_date', r.voucher_date,
           'party', r.party_name, 'party_key', r.party_key, 'amount', r.amount, 'allocated', r.allocated, 'unallocated', r.unallocated,
           'payment_id', r.payment_id, 'money_account_name', r.money_account_name, 'reference', r.reference)
           order by r.voucher_date, r.voucher_number), '[]'::jsonb),
         coalesce(sum(r.unallocated), 0)
    into v_rows, v_total
    from public.acc_voucher_register r
   where r.status = 'Posted' and r.counterpart = 'party' and r.party_type = p_side and r.unallocated > 0
     and (v_party is null or r.party_key = v_party);
  return jsonb_build_object('side', p_side, 'party', nullif(btrim(coalesce(p_party, '')), ''), 'total', v_total, 'vouchers', v_rows);
end $$;

-- ------------------------------------------------------------------ VAT of expenses, for the VAT check of v23
-- acc_report_vat_check (v23) counts the VAT of native invoices and bills. The input VAT of expense vouchers reaches the
-- ledger without a bill, so it is reported here in the same shape: documents = posted expenses on their date and their
-- reversals on the date of the reversal entry; ledger = the movement of the input_vat account in the entries those
-- vouchers posted. The two are equal by construction; a difference means a ledger line was written another way.
create or replace function acc_report_voucher_vat(p_from date, p_to date) returns jsonb language plpgsql stable as $$
declare v_c date; v_in uuid; v_from date; v_docs jsonb; v_ledger jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select cutover_date into v_c from acc_settings order by id limit 1;
  if v_c is null then
    return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'cutover_date', null, 'available', false, 'reason', 'NO_CUTOVER_DATE');
  end if;
  v_from := greatest(p_from, v_c);
  select account_id into v_in from acc_posting_accounts where key = 'input_vat';

  with t as (
    select l.voucher_id, coalesce(sum(l.tax_amount), 0) as vat, coalesce(sum(l.debit), 0) as net
      from acc_voucher_lines l where l.line_type = 'account' group by l.voucher_id),
  x as (
    select v.id, v.voucher_date as d, t.vat, t.net from acc_vouchers v join t on t.voucher_id = v.id
     where v.kind = 'expense' and v.status in ('Posted', 'Reversed') and v.voucher_date >= v_c
    union all
    select v.id, coalesce(e.entry_date, v.reversed_at::date), -t.vat, -t.net from acc_vouchers v join t on t.voucher_id = v.id
      left join acc_journal_entries e on e.id = v.reversal_entry_id
     where v.kind = 'expense' and v.status = 'Reversed' and v.voucher_date >= v_c)
  select jsonb_build_object('input_vat', coalesce(sum(vat), 0), 'input_net', coalesce(sum(net), 0), 'input_rows', count(*),
                            'taxed_rows', count(*) filter (where vat <> 0))
    into v_docs from x where d >= v_from and d <= p_to;

  select jsonb_build_object('input_account_movement', coalesce(sum(l.debit - l.credit), 0), 'entries', count(distinct e.id))
    into v_ledger
    from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
   where e.status = 'Posted' and e.entry_date >= v_from and e.entry_date <= p_to
     and e.source_type in ('expense', 'expense_reversal') and l.account_id = v_in;

  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'counted_from', v_from, 'cutover_date', v_c, 'available', true,
    'input_account', (select jsonb_build_object('account_code', account_code, 'name', name, 'name_ar', name_ar) from acc_chart_of_accounts where id = v_in),
    'documents', v_docs, 'ledger', v_ledger);
end $$;

-- ------------------------------------------------------------------ attachments of a voucher
-- New functions for the voucher scope only; acc_attachment_add / _delete / _content (v16) are untouched and keep
-- serving invoices, bills and imported documents. Same limits; the table enforces them as well.
create or replace function acc_voucher_attachment_add(p_voucher uuid, p_kind text, p_file_name text, p_content_type text, p_content_base64 text,
                                                      p_note text default null, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_name text := nullif(btrim(p_file_name), '');
  v_note text := nullif(btrim(p_note), '');
  v_kind text; v_content bytea; v_sha text; v_row acc_attachments%rowtype; v_dup boolean := false;
begin
  perform acc_voucher_assert_read_committed();
  select kind into v_kind from acc_vouchers where id = p_voucher;
  if not found or v_kind is distinct from p_kind then raise exception 'ACC:NOT_FOUND'; end if;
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

  -- Two uploads of the same file to the same voucher wait for each other; the second finds the first.
  perform pg_advisory_xact_lock(hashtextextended('acc_attachment:voucher:' || p_voucher::text || ':' || v_sha, 0));
  select * into v_row from acc_attachments a where a.voucher_id = p_voucher and a.sha256 = v_sha and a.deleted_at is null;
  if found then
    v_dup := true;
  else
    insert into acc_attachments (voucher_id, file_name, content_type, byte_size, sha256, content, note, uploaded_by)
    values (p_voucher, v_name, p_content_type, octet_length(v_content), v_sha, v_content, v_note, p_actor)
    returning * into v_row;
    insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
    values (p_voucher, v_kind, 'attachment_upload', p_actor, jsonb_build_object('attachment_id', v_row.id, 'file_name', v_row.file_name,
            'content_type', v_row.content_type, 'byte_size', v_row.byte_size, 'sha256', v_row.sha256));
  end if;
  return jsonb_build_object('duplicate', v_dup, 'attachment', jsonb_build_object('id', v_row.id, 'voucher_id', v_row.voucher_id,
    'file_name', v_row.file_name, 'content_type', v_row.content_type, 'byte_size', v_row.byte_size, 'sha256', v_row.sha256, 'note', v_row.note,
    'uploaded_by', v_row.uploaded_by, 'created_at', v_row.created_at, 'deleted_at', v_row.deleted_at, 'deleted_by', v_row.deleted_by));
end $$;

-- Soft delete. The attachment must belong to the voucher named in the request, and the voucher to the named kind.
create or replace function acc_voucher_attachment_delete(p_voucher uuid, p_kind text, p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_kind text; v_row acc_attachments%rowtype; v_replayed boolean := false;
begin
  perform acc_voucher_assert_read_committed();
  select kind into v_kind from acc_vouchers where id = p_voucher;
  if not found or v_kind is distinct from p_kind then raise exception 'ACC:NOT_FOUND'; end if;
  select * into v_row from acc_attachments a where a.id = p_id and a.voucher_id = p_voucher for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_row.deleted_at is not null then
    v_replayed := true;
  else
    update acc_attachments set deleted_at = now(), deleted_by = p_actor where id = p_id returning * into v_row;
    insert into acc_voucher_audit (voucher_id, kind, action, actor, detail)
    values (p_voucher, v_kind, 'attachment_delete', p_actor, jsonb_build_object('attachment_id', v_row.id, 'file_name', v_row.file_name,
            'byte_size', v_row.byte_size, 'sha256', v_row.sha256));
  end if;
  return jsonb_build_object('replayed', v_replayed, 'attachment', jsonb_build_object('id', v_row.id, 'voucher_id', v_row.voucher_id,
    'file_name', v_row.file_name, 'content_type', v_row.content_type, 'byte_size', v_row.byte_size, 'sha256', v_row.sha256, 'note', v_row.note,
    'uploaded_by', v_row.uploaded_by, 'created_at', v_row.created_at, 'deleted_at', v_row.deleted_at, 'deleted_by', v_row.deleted_by));
end $$;

-- The bytes of one live attachment of the named voucher of the named kind, base64 (PostgREST carries JSON).
create or replace function acc_voucher_attachment_content(p_voucher uuid, p_kind text, p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object('id', a.id, 'file_name', a.file_name, 'content_type', a.content_type, 'byte_size', a.byte_size,
                            'sha256', a.sha256, 'content_base64', encode(a.content, 'base64'))
    from acc_attachments a join acc_vouchers v on v.id = a.voucher_id
   where a.id = p_id and a.voucher_id = p_voucher and v.kind = p_kind and a.deleted_at is null;
$$;

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read these tables and the view or call these functions. Row level security is on
-- for every new table and there is no policy, so the public API roles see no row even if a grant were added by mistake.
do $$
declare r text; f text; t text;
begin
  foreach t in array array['acc_money_accounts', 'acc_vouchers', 'acc_voucher_lines', 'acc_voucher_audit', 'acc_voucher_register'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_money_accounts, public.acc_vouchers, public.acc_voucher_lines, public.acc_voucher_audit to service_role;
    grant select on public.acc_voucher_register to service_role;
  end if;
  foreach f in array array[
    'acc_payments_voucher_guard()', 'acc_voucher_assert_read_committed()', 'acc_voucher_amount_ok(numeric,boolean)',
    'acc_assert_voucher_account(uuid,text,boolean)',
    'acc_voucher_assert_allocation(text,text,uuid,uuid,text,text,numeric)',
    'acc_save_money_account(jsonb,uuid)', 'acc_money_account_balances(date)', 'acc_voucher_doc(uuid)',
    'acc_save_voucher(jsonb,uuid)', 'acc_post_voucher(uuid,text,integer,uuid,boolean)',
    'acc_reverse_voucher(uuid,text,text,integer,uuid,date)', 'acc_allocate_voucher(jsonb,uuid)',
    'acc_delete_draft_voucher(uuid,text,uuid)', 'acc_voucher_blockers(uuid,boolean)',
    'acc_voucher_open_documents(text,text)', 'acc_party_advances(text,text)', 'acc_report_voucher_vat(date,date)',
    'acc_voucher_attachment_add(uuid,text,text,text,text,text,uuid)', 'acc_voucher_attachment_delete(uuid,text,uuid,uuid)',
    'acc_voucher_attachment_content(uuid,text,uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;
