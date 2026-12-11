-- Accounting v22: ZATCA lifecycle — what happened to each sending attempt, re-issue after a rejection, certificate
-- history and renewal, and two database-level refusals (non-native documents; synthetic documents in production).
--
-- Additive. Run after v15 (it extends acc_zatca_submissions and acc_zatca_devices). No existing function, view or
-- constraint is replaced or dropped; v15's commit / claim functions and its immutability trigger are untouched and
-- keep working. Nothing here posts, issues or sends anything, and production stays exactly as gated as before
-- (acc_zatca_config.production_enabled is not touched). Re-runnable. Then run v20 again (function grant sweep).
--
-- What is added
--   acc_zatca_submissions      root_key / revision / supersedes_id: one native document can have a second (third …)
--                              signed document after ZATCA rejected the first. Every revision takes a NEW counter and
--                              chains on the current head; a rejected row is replaced at most once; only one revision
--                              of a document can be open at a time. failure_kind says why a failed attempt stopped:
--                              'transport' (no verdict from ZATCA: retried automatically, bounded) or 'held' (an answer
--                              that needs a person: never retried automatically).
--   acc_zatca_submission_events  append-only log: prepared, each sending attempt with ZATCA's messages, re-issued.
--                              A row cannot be updated or deleted; it disappears only with its submission.
--   acc_zatca_certificates     every CSID certificate a device has held (public part only), which one is active and
--                              the chain position at which it became active. Kept by a trigger on acc_zatca_devices.
--   acc_zatca_devices          certificate_generation (changes with the certificate) and the pending renewal CSR.
--                              The pending renewal key exists only inside the encrypted secret columns.
--   acc_zatca_finish_submission   records the outcome of one attempt and its log row in one transaction.
--   acc_zatca_reissue_submission  stores the replacement of a rejected document under the chain-head lock.
--   triggers                   a submission that is not a compliance sample must belong to a posted native invoice
--                              (and its note to that invoice); a production submission that carries a placeholder
--                              VAT number, a synthetic seller name or a test document number can never be taken for
--                              sending.
--
-- The invoice chain (acc_zatca_chain_heads) is not changed by a renewal or by a new certificate: the counter and the
-- previous hash belong to the environment, not to the certificate.
--
-- All new tables: RLS on with no policies; only the server's service role can read or write them.
--
-- Rollback: drop trigger acc_zatca_devices_certificates on acc_zatca_devices; drop function acc_zatca_device_certificate_history();
--           drop trigger acc_zatca_submissions_claim_guard on acc_zatca_submissions; drop function acc_zatca_submission_claim_guard();
--           drop trigger acc_zatca_submissions_lifecycle on acc_zatca_submissions; drop function acc_zatca_submission_lifecycle();
--           drop trigger acc_zatca_submissions_prepared on acc_zatca_submissions; drop function acc_zatca_submission_prepared();
--           drop function acc_zatca_reissue_submission(jsonb); drop function acc_zatca_finish_submission(uuid, integer, jsonb);
--           drop function acc_zatca_synthetic_marker(text, text);
--           drop table acc_zatca_submission_events; drop function acc_zatca_events_append_only(); drop table acc_zatca_certificates;
--           (the added columns and indexes can stay)

begin;

-- ---------------------------------------------------------------------------------------------------------------
-- 1. Submissions: revisions of one document
-- ---------------------------------------------------------------------------------------------------------------

alter table acc_zatca_submissions
  add column if not exists root_key      text,
  add column if not exists revision      integer not null default 1,
  add column if not exists supersedes_id uuid references acc_zatca_submissions (id),
  add column if not exists failure_kind  text;

update acc_zatca_submissions set root_key = document_key where root_key is null;
alter table acc_zatca_submissions alter column root_key set not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_zatca_submissions_revision_chk') then
    alter table acc_zatca_submissions add constraint acc_zatca_submissions_revision_chk
      check (revision >= 1 and (revision = 1) = (supersedes_id is null));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_zatca_submissions_failure_kind_chk') then
    alter table acc_zatca_submissions add constraint acc_zatca_submissions_failure_kind_chk
      check (failure_kind is null or (failure_kind in ('transport', 'held') and status = 'failed'));
  end if;
end $$;

create unique index if not exists acc_zatca_submissions_revision_uk on acc_zatca_submissions (environment, root_key, revision);
-- A rejected document is replaced at most once (its replacement, if rejected too, is replaced in turn).
create unique index if not exists acc_zatca_submissions_supersedes_uk on acc_zatca_submissions (supersedes_id) where supersedes_id is not null;
-- Only one revision of a document is open or accepted at any time.
create unique index if not exists acc_zatca_submissions_one_live_uk on acc_zatca_submissions (environment, root_key) where status <> 'rejected';

-- A placeholder marker that only test fixtures and ZATCA's own samples carry. Returns null for an ordinary document.
--   document numbers   CMP-… (compliance samples) and …-SYN-… (test fixtures)
--   VAT numbers        399999999xxxxxx (ZATCA sample placeholders), 300000000000003, 311111111111113 (test fixtures)
--   seller name        contains SYNTHETIC, TEST ONLY or TEST COMPANY (isolated)
-- Buyer names and line texts are deliberately not looked at: a real customer or product may carry such a word.
create or replace function acc_zatca_synthetic_marker(p_number text, p_xml text) returns text
language plpgsql immutable set search_path = public as $$
declare v_seller text;
begin
  if p_number ~ '^CMP-' or p_number ~ '-SYN-' then return 'test document number'; end if;
  if p_xml ~ '<cbc:CompanyID[^>]*>(399999999[0-9]{6}|300000000000003|311111111111113)</cbc:CompanyID>' then return 'placeholder VAT number'; end if;
  v_seller := substring(p_xml from '<cac:AccountingSupplierParty>(.*?)</cac:AccountingSupplierParty>');
  if v_seller ~ '<cbc:RegistrationName>[^<]*(SYNTHETIC|TEST ONLY|TEST COMPANY \(isolated\))' then return 'synthetic seller name'; end if;
  return null;
end $$;

-- On insert: defaults for the revision columns, and the document must be a posted native one.
-- On update: the revision columns never change.
create or replace function acc_zatca_submission_lifecycle() returns trigger
language plpgsql set search_path = public as $$
declare v_source text; v_posted timestamptz;
begin
  if tg_op = 'INSERT' then
    new.root_key := coalesce(new.root_key, new.document_key);
    if new.mode <> 'compliance' then
      select source, posted_at into v_source, v_posted from acc_invoices where id = new.invoice_id;
      if not found or v_source is distinct from 'native' or v_posted is null then
        raise exception 'ACC:ZATCA_NOT_NATIVE';
      end if;
      if new.note_id is not null and not exists (select 1 from acc_adjustment_notes n where n.id = new.note_id and n.invoice_id = new.invoice_id) then
        raise exception 'ACC:ZATCA_NOT_NATIVE';
      end if;
    end if;
    return new;
  end if;
  if new.root_key is distinct from old.root_key or new.revision is distinct from old.revision or new.supersedes_id is distinct from old.supersedes_id then
    raise exception 'ACC:ZATCA_SUBMISSION_IMMUTABLE';
  end if;
  if new.status <> 'failed' then new.failure_kind := null; end if; -- the reason of a failure does not outlive it
  return new;
end $$;
drop trigger if exists acc_zatca_submissions_lifecycle on acc_zatca_submissions;
create trigger acc_zatca_submissions_lifecycle before insert or update on acc_zatca_submissions
  for each row execute function acc_zatca_submission_lifecycle();

-- Taking a production document for sending (status -> submitted) is refused for anything that looks synthetic.
create or replace function acc_zatca_submission_claim_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.status = 'submitted' and old.status is distinct from 'submitted' and new.environment = 'production' and new.mode <> 'compliance'
     and acc_zatca_synthetic_marker(new.document_number, new.signed_xml) is not null then
    raise exception 'ACC:ZATCA_SYNTHETIC_DOCUMENT';
  end if;
  return new;
end $$;
drop trigger if exists acc_zatca_submissions_claim_guard on acc_zatca_submissions;
create trigger acc_zatca_submissions_claim_guard before update on acc_zatca_submissions
  for each row execute function acc_zatca_submission_claim_guard();

-- ---------------------------------------------------------------------------------------------------------------
-- 2. The log of what happened to a submission
-- ---------------------------------------------------------------------------------------------------------------

create table if not exists acc_zatca_submission_events (
  id               bigint generated always as identity primary key,
  submission_id    uuid not null references acc_zatca_submissions (id) on delete cascade,
  environment      text not null check (environment in ('sandbox', 'simulation', 'production')),
  event            text not null check (event in ('prepared', 'attempt', 'reissued')),
  attempt          integer,                                 -- the attempt number, for event = 'attempt'
  outcome          text,                                    -- the submission status the attempt ended in
  failure_kind     text check (failure_kind is null or failure_kind in ('transport', 'held')),
  http_status      integer,
  authority_status text,                                    -- clearanceStatus / reportingStatus exactly as answered
  messages         jsonb not null default '[]'::jsonb,      -- [{ type: error|warning|info, code, category, message }]
  detail           text,
  actor            uuid,
  created_at       timestamptz not null default now(),
  constraint acc_zatca_submission_events_attempt_chk check ((event = 'attempt') = (attempt is not null))
);
create unique index if not exists acc_zatca_submission_events_attempt_uk on acc_zatca_submission_events (submission_id, attempt) where event = 'attempt';
create index if not exists acc_zatca_submission_events_submission_idx on acc_zatca_submission_events (submission_id, id);

create or replace function acc_zatca_events_append_only() returns trigger
language plpgsql set search_path = public as $$
begin
  -- A log row is never changed and never removed on its own. It goes only together with its submission (the
  -- cascade of the foreign key runs inside another trigger); the application never deletes a submission.
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;
  raise exception 'ACC:ZATCA_EVENTS_APPEND_ONLY';
end $$;
drop trigger if exists acc_zatca_submission_events_append_only on acc_zatca_submission_events;
create trigger acc_zatca_submission_events_append_only before update or delete on acc_zatca_submission_events
  for each row execute function acc_zatca_events_append_only();

create or replace function acc_zatca_submission_prepared() returns trigger
language plpgsql set search_path = public as $$
begin
  insert into acc_zatca_submission_events (submission_id, environment, event, detail, actor)
    values (new.id, new.environment, 'prepared',
            case when new.revision > 1 then format('Revision %s, counter %s (replaces a rejected document).', new.revision, new.icv) else format('Counter %s.', new.icv) end,
            new.prepared_by);
  return new;
end $$;
drop trigger if exists acc_zatca_submissions_prepared on acc_zatca_submissions;
create trigger acc_zatca_submissions_prepared after insert on acc_zatca_submissions
  for each row execute function acc_zatca_submission_prepared();

-- Records the outcome of the attempt that acc_zatca_claim_submission handed out, together with its log row.
--   p: { status: accepted | accepted_with_warnings | rejected | failed, failure_kind, http_status, zatca_response,
--        last_error, cleared_xml, next_attempt_at, completed_at, authority_status, messages }
--   returns the submission (without its XML), or null when this attempt is no longer the current one.
create or replace function acc_zatca_finish_submission(p_id uuid, p_attempt integer, p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_row    acc_zatca_submissions%rowtype;
  v_status text := p->>'status';
  v_kind   text := nullif(p->>'failure_kind', '');
begin
  if v_status is null or v_status not in ('accepted', 'accepted_with_warnings', 'rejected', 'failed') then
    raise exception 'ACC:ZATCA_INVALID_OUTCOME';
  end if;
  if v_status <> 'failed' then v_kind := null; end if;
  update acc_zatca_submissions set
      status = v_status,
      failure_kind = v_kind,
      http_status = nullif(p->>'http_status', '')::integer,
      zatca_response = case when jsonb_typeof(p->'zatca_response') = 'object' then p->'zatca_response' else null end,
      last_error = nullif(p->>'last_error', ''),
      cleared_xml = coalesce(nullif(p->>'cleared_xml', ''), cleared_xml),
      -- only a transport failure is ever scheduled again
      next_attempt_at = case when v_status = 'failed' and v_kind = 'transport' then nullif(p->>'next_attempt_at', '')::timestamptz else null end,
      completed_at = case when v_status = 'failed' then null else coalesce(nullif(p->>'completed_at', '')::timestamptz, now()) end,
      updated_at = now()
    where id = p_id and status = 'submitted' and attempt_count = p_attempt
    returning * into v_row;
  if not found then return null; end if;
  insert into acc_zatca_submission_events (submission_id, environment, event, attempt, outcome, failure_kind, http_status, authority_status, messages, detail)
    values (v_row.id, v_row.environment, 'attempt', v_row.attempt_count, v_row.status, v_row.failure_kind, v_row.http_status,
            nullif(p->>'authority_status', ''), case when jsonb_typeof(p->'messages') = 'array' then p->'messages' else '[]'::jsonb end, v_row.last_error);
  return to_jsonb(v_row) - 'signed_xml' - 'cleared_xml';
end $$;

-- Stores the replacement of a rejected document and advances the chain head, or says why it did not.
--   p: { supersedes_id, mode, document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at,
--        prepared_by }
--   returns { outcome: 'created' | 'exists', submission } · { outcome: 'chain_moved', last_icv, last_hash }
--           · { outcome: 'not_rejected', status }
-- The rejected row keeps its counter and its hash: the chain is never rewound and no counter is used twice.
create or replace function acc_zatca_reissue_submission(p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_old  acc_zatca_submissions%rowtype;
  v_new  acc_zatca_submissions%rowtype;
  v_head acc_zatca_chain_heads%rowtype;
  v_env  text;
begin
  select environment into v_env from acc_zatca_submissions where id = nullif(p->>'supersedes_id', '')::uuid;
  if not found then raise exception 'ACC:ZATCA_SUBMISSION_NOT_FOUND'; end if;
  if v_env = 'production' and not exists (select 1 from acc_zatca_config where production_enabled and not database_is_test) then
    raise exception 'ACC:ZATCA_PRODUCTION_DISABLED';
  end if;
  -- Same lock order as acc_zatca_commit_submission: the chain head first, then the row.
  select * into v_head from acc_zatca_chain_heads where environment = v_env for update;
  if not found then raise exception 'ACC:ZATCA_UNKNOWN_ENVIRONMENT'; end if;
  select * into v_old from acc_zatca_submissions where id = (p->>'supersedes_id')::uuid for update;
  if v_old.mode = 'compliance' then raise exception 'ACC:ZATCA_NOT_REISSUABLE'; end if;

  select * into v_new from acc_zatca_submissions where supersedes_id = v_old.id;
  if found then return jsonb_build_object('outcome', 'exists', 'submission', to_jsonb(v_new) - 'signed_xml' - 'cleared_xml'); end if;
  if v_old.status <> 'rejected' then return jsonb_build_object('outcome', 'not_rejected', 'status', v_old.status); end if;

  if (p->>'icv')::bigint is distinct from v_head.last_icv + 1 or p->>'previous_hash' is distinct from v_head.last_hash then
    return jsonb_build_object('outcome', 'chain_moved', 'last_icv', v_head.last_icv, 'last_hash', v_head.last_hash);
  end if;
  if p->>'mode' is null or p->>'mode' not in ('reporting', 'clearance') then raise exception 'ACC:ZATCA_NOT_REISSUABLE'; end if;
  if v_env = 'production' and acc_zatca_synthetic_marker(v_old.document_number, p->>'signed_xml') is not null then
    raise exception 'ACC:ZATCA_SYNTHETIC_DOCUMENT';
  end if;

  insert into acc_zatca_submissions (environment, mode, document_type, document_key, root_key, revision, supersedes_id, invoice_id, note_id,
      document_number, document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at, prepared_by)
    values (v_env, p->>'mode', v_old.document_type, v_old.root_key || '#r' || (v_old.revision + 1), v_old.root_key, v_old.revision + 1, v_old.id,
      v_old.invoice_id, v_old.note_id, v_old.document_number, (p->>'document_uuid')::uuid, (p->>'icv')::bigint, p->>'previous_hash', p->>'invoice_hash',
      p->>'qr', p->>'signed_xml', (p->>'issued_at')::timestamptz, nullif(p->>'deadline_at', '')::timestamptz, nullif(p->>'prepared_by', '')::uuid)
    returning * into v_new;
  update acc_zatca_chain_heads set last_icv = v_new.icv, last_hash = v_new.invoice_hash, updated_at = now() where environment = v_env;
  insert into acc_zatca_submission_events (submission_id, environment, event, detail, actor)
    values (v_old.id, v_env, 'reissued', format('Replaced by revision %s with counter %s.', v_new.revision, v_new.icv), nullif(p->>'prepared_by', '')::uuid);
  return jsonb_build_object('outcome', 'created', 'submission', to_jsonb(v_new) - 'signed_xml' - 'cleared_xml');
end $$;

-- ---------------------------------------------------------------------------------------------------------------
-- 3. Certificates: history and renewal
-- ---------------------------------------------------------------------------------------------------------------

alter table acc_zatca_devices
  add column if not exists certificate_generation integer not null default 0,
  add column if not exists renewal_csr_pem        text,            -- CSR of a renewal that has been started, not finished
  add column if not exists renewal_requested_at   timestamptz,
  add column if not exists renewal_requested_by   uuid;

create table if not exists acc_zatca_certificates (
  id             uuid primary key default gen_random_uuid(),
  environment    text not null check (environment in ('sandbox', 'simulation', 'production')),
  generation     integer not null,
  certificate    text not null,                 -- the CSID certificate as ZATCA returned it (public)
  request_id     text,
  valid_to       timestamptz,
  status         text not null default 'active' check (status in ('active', 'retired')),
  origin         text not null check (origin in ('onboarding', 'renewal', 'existing')),
  first_icv      bigint not null default 0,     -- the counter of the chain when it became active: it signs what follows
  activated_at   timestamptz not null default now(),
  activated_by   uuid,
  retired_at     timestamptz,
  retired_reason text check (retired_reason is null or retired_reason in ('renewed', 'removed')),
  constraint acc_zatca_certificates_retired_chk check ((status = 'retired') = (retired_at is not null)),
  constraint acc_zatca_certificates_generation_uk unique (environment, generation)
);
create unique index if not exists acc_zatca_certificates_active_uk on acc_zatca_certificates (environment) where status = 'active';

-- Whenever a device's certificate changes, the old one is retired and the new one recorded, in the same statement.
-- The chain head is read, never written: a new certificate continues the same counter and previous hash.
create or replace function acc_zatca_device_certificate_history() returns trigger
language plpgsql set search_path = public as $$
declare v_old text; v_generation integer := 0;
begin
  if tg_op = 'UPDATE' then
    v_old := old.certificate; v_generation := old.certificate_generation;
    if new.certificate_generation is distinct from old.certificate_generation then
      raise exception 'ACC:ZATCA_CERTIFICATE_GENERATION_READ_ONLY';
    end if;
  else
    new.certificate_generation := 0;
  end if;
  if new.certificate is not distinct from v_old then return new; end if;
  new.certificate_generation := v_generation + 1;
  update acc_zatca_certificates set status = 'retired', retired_at = now(), retired_reason = case when new.certificate is null then 'removed' else 'renewed' end
    where environment = new.environment and status = 'active';
  if new.certificate is not null then
    insert into acc_zatca_certificates (environment, generation, certificate, request_id, valid_to, origin, first_icv, activated_by)
      values (new.environment, new.certificate_generation, new.certificate, new.certificate_request_id, new.certificate_expires_at,
              case when v_old is null then 'onboarding' else 'renewal' end,
              coalesce((select last_icv from acc_zatca_chain_heads where environment = new.environment), 0), new.updated_by);
    new.renewal_csr_pem := null; new.renewal_requested_at := null; new.renewal_requested_by := null;
  end if;
  return new;
end $$;
drop trigger if exists acc_zatca_devices_certificates on acc_zatca_devices;
create trigger acc_zatca_devices_certificates before insert or update on acc_zatca_devices
  for each row execute function acc_zatca_device_certificate_history();

-- Devices that already hold a certificate get their history row once.
insert into acc_zatca_certificates (environment, generation, certificate, request_id, valid_to, origin, first_icv)
  select d.environment, d.certificate_generation, d.certificate, d.certificate_request_id, d.certificate_expires_at, 'existing', 0
    from acc_zatca_devices d
   where d.certificate is not null
     and not exists (select 1 from acc_zatca_certificates c where c.environment = d.environment);

-- ---------------------------------------------------------------------------------------------------------------
-- 4. Row level security and grants: the server's service role only
-- ---------------------------------------------------------------------------------------------------------------

alter table acc_zatca_submission_events enable row level security;
alter table acc_zatca_certificates enable row level security;

do $$
declare r text; t text; f text;
begin
  foreach t in array array['acc_zatca_submission_events', 'acc_zatca_certificates'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant select, insert, update, delete on public.%I to service_role', t);
    end if;
  end loop;
  foreach f in array array['acc_zatca_synthetic_marker(text,text)', 'acc_zatca_submission_lifecycle()', 'acc_zatca_submission_claim_guard()',
      'acc_zatca_events_append_only()', 'acc_zatca_submission_prepared()', 'acc_zatca_finish_submission(uuid,integer,jsonb)',
      'acc_zatca_reissue_submission(jsonb)', 'acc_zatca_device_certificate_history()'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;
