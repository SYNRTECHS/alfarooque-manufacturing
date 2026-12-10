-- Accounting v15: ZATCA Phase 2 (Fatoora) onboarding and submission plumbing.
--
-- Additive. Run after v05–v12 (it references acc_invoices and acc_adjustment_notes). Creates acc_zatca_* objects only;
-- no existing table, view or function is changed, and nothing here posts, issues or sends anything. Posting stays
-- gated exactly as before (acc_settings.native_invoice_issuing_enabled is not touched). Re-runnable.
--
-- What is stored
--   acc_zatca_config        one row: which environment is active and the hard production switch.
--                           production_enabled is false until someone sets it deliberately in SQL; the app has no
--                           screen or API that turns it on. database_is_test marks a test / isolated database: such a
--                           database can never have production enabled or active (CHECK below), whatever the app does.
--   acc_zatca_devices       one row per environment (sandbox | simulation | production): the device fields entered by
--                           an administrator, the CSR, the compliance and production CSID certificates (public) and
--                           their request ids. The private key and the CSID secrets exist ONLY as AES-256-GCM
--                           ciphertext (secret_ciphertext / secret_iv / secret_tag, made by
--                           apps/shared/integrationPlatform.js encryptSecrets, the same scheme acc_integrations uses).
--                           The one-time password (OTP) is never stored anywhere.
--   acc_zatca_chain_heads   one row per environment: the last invoice counter (ICV) and the last invoice hash. It is
--                           read and advanced only inside acc_zatca_commit_submission, under a row lock.
--   acc_zatca_submissions   one row per document per environment: the signed XML exactly as it will be sent, its
--                           hash, QR, ICV and previous hash, and the state of sending it (attempts, back-off,
--                           authority response, cleared XML). The signed content of a row never changes (trigger).
--
-- Why the chain cannot fork: the application signs a document for counter N+1 and previous hash H, then asks
-- acc_zatca_commit_submission to store it. The function locks the environment's chain head and stores the row only
-- if the head still is (N, H); otherwise it answers 'chain_moved' and the application signs again on the new head.
-- UNIQUE (environment, icv) and UNIQUE (environment, previous_hash) make a fork impossible even for a direct insert.
-- UNIQUE (environment, document_key) means a document is stored, and therefore sent, once per environment.
--
-- All four tables: RLS on with no policies; only the server's service role can read or write them.
--
-- Rollback: drop function acc_zatca_claim_submission(uuid, timestamptz, integer);
--           drop function acc_zatca_commit_submission(jsonb);
--           drop table acc_zatca_submissions; drop function acc_zatca_submission_guard();
--           drop table acc_zatca_chain_heads; drop table acc_zatca_devices; drop table acc_zatca_config;

begin;

create table if not exists acc_zatca_config (
  id                 boolean primary key default true check (id),
  active_environment text not null default 'sandbox' check (active_environment in ('sandbox', 'simulation', 'production')),
  production_enabled boolean not null default false,
  database_is_test   boolean not null default false,
  -- Loopback-only stand-in for ZATCA's gateway, for isolated tests. Only a database flagged as test may hold one.
  test_api_base_url  text,
  updated_by         uuid,
  updated_at         timestamptz not null default now(),
  constraint acc_zatca_config_production_gate check (active_environment <> 'production' or production_enabled),
  constraint acc_zatca_config_test_never_production check (not (database_is_test and production_enabled)),
  constraint acc_zatca_config_stub_loopback check (test_api_base_url is null or
    (database_is_test and test_api_base_url ~ '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$'))
);
insert into acc_zatca_config (id) values (true) on conflict (id) do nothing;

create table if not exists acc_zatca_devices (
  environment             text primary key check (environment in ('sandbox', 'simulation', 'production')),
  status                  text not null default 'not_configured'
                            check (status in ('not_configured', 'csr_generated', 'compliance_csid', 'compliance_passed', 'onboarded')),
  device_fields           jsonb not null default '{}'::jsonb,   -- branch / unit fields typed by the administrator
  csr_subject             jsonb,                                -- the exact fields the stored CSR was built from
  csr_pem                 text,
  compliance_certificate  text,                                 -- compliance CSID certificate (base64 DER, public)
  compliance_request_id   text,
  compliance_results      jsonb,
  certificate             text,                                 -- production CSID certificate of this environment (public)
  certificate_request_id  text,
  certificate_expires_at  timestamptz,
  secret_ciphertext       text,                                 -- { private_key, compliance_secret, api_secret } encrypted
  secret_iv               text,
  secret_tag              text,
  last_error              text,
  updated_by              uuid,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint acc_zatca_devices_secret_complete check ((secret_ciphertext is null) = (secret_iv is null) and (secret_ciphertext is null) = (secret_tag is null))
);

create table if not exists acc_zatca_chain_heads (
  environment text primary key check (environment in ('sandbox', 'simulation', 'production')),
  last_icv    bigint not null default 0 check (last_icv >= 0),
  -- ZATCA's fixed previous-invoice-hash for the first document of a chain: base64 of the hex SHA-256 of "0".
  last_hash   text not null default 'NWZlY2ViNjZmZmM4NmYzOGQ5NTI3ODZjNmQ2OTZjNzljMmRiYzIzOWRkNGU5MWI0NjcyOWQ3M2EyN2ZiNTdlOQ==',
  updated_at  timestamptz not null default now()
);
insert into acc_zatca_chain_heads (environment) values ('sandbox'), ('simulation'), ('production') on conflict (environment) do nothing;

create table if not exists acc_zatca_submissions (
  id              uuid primary key default gen_random_uuid(),
  environment     text not null check (environment in ('sandbox', 'simulation', 'production')),
  -- reporting: simplified documents, within 24 hours of issue. clearance: standard documents, before sharing.
  -- compliance: the sample documents of the onboarding compliance check (no native document behind them).
  mode            text not null check (mode in ('reporting', 'clearance', 'compliance')),
  document_type   text not null check (document_type in ('invoice', 'credit_note', 'debit_note')),
  document_key    text not null,
  invoice_id      uuid references acc_invoices (id),
  note_id         uuid references acc_adjustment_notes (id),
  document_number text not null,
  document_uuid   uuid not null,
  icv             bigint not null check (icv > 0),
  previous_hash   text not null,
  invoice_hash    text not null,
  qr              text not null,
  signed_xml      text not null,
  status          text not null default 'queued'
                    check (status in ('queued', 'submitted', 'accepted', 'accepted_with_warnings', 'rejected', 'failed')),
  attempt_count   integer not null default 0 check (attempt_count >= 0),
  next_attempt_at timestamptz,
  last_attempt_at timestamptz,
  last_error      text,
  http_status     integer,
  zatca_response  jsonb,
  cleared_xml     text,
  issued_at       timestamptz not null,
  deadline_at     timestamptz,           -- simplified documents: issue time + 24 hours
  prepared_by     uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  completed_at    timestamptz,
  constraint acc_zatca_submissions_document_uk unique (environment, document_key),
  constraint acc_zatca_submissions_icv_uk unique (environment, icv),
  constraint acc_zatca_submissions_pih_uk unique (environment, previous_hash),
  constraint acc_zatca_submissions_native_chk check ((mode = 'compliance') = (invoice_id is null)),
  constraint acc_zatca_submissions_note_chk check (note_id is null or invoice_id is not null),
  constraint acc_zatca_submissions_deadline_chk check (mode <> 'reporting' or deadline_at is not null)
);
create index if not exists acc_zatca_submissions_invoice_idx on acc_zatca_submissions (invoice_id, created_at desc);
create index if not exists acc_zatca_submissions_status_idx on acc_zatca_submissions (environment, status, next_attempt_at);
create index if not exists acc_zatca_submissions_deadline_idx on acc_zatca_submissions (deadline_at) where deadline_at is not null;

-- The signed document of a row is what was (or will be) sent; a retry must send the very same bytes.
create or replace function acc_zatca_submission_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if (new.environment, new.mode, new.document_type, new.document_key, new.document_number, new.document_uuid, new.icv,
      new.previous_hash, new.invoice_hash, new.qr, new.signed_xml, new.issued_at)
     is distinct from
     (old.environment, old.mode, old.document_type, old.document_key, old.document_number, old.document_uuid, old.icv,
      old.previous_hash, old.invoice_hash, old.qr, old.signed_xml, old.issued_at)
     or new.invoice_id is distinct from old.invoice_id or new.note_id is distinct from old.note_id
     or new.deadline_at is distinct from old.deadline_at then
    raise exception 'ACC:ZATCA_SUBMISSION_IMMUTABLE';
  end if;
  return new;
end $$;
drop trigger if exists acc_zatca_submissions_guard on acc_zatca_submissions;
create trigger acc_zatca_submissions_guard before update on acc_zatca_submissions
  for each row execute function acc_zatca_submission_guard();

-- Stores a signed document and advances the chain head, or says why it did not.
--   p: { environment, mode, document_type, document_key, invoice_id, note_id, document_number, document_uuid, icv,
--        previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at, prepared_by }
--   returns { outcome: 'created' | 'exists', submission } or { outcome: 'chain_moved', last_icv, last_hash }
create or replace function acc_zatca_commit_submission(p jsonb) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_env  text := p->>'environment';
  v_head acc_zatca_chain_heads%rowtype;
  v_row  acc_zatca_submissions%rowtype;
begin
  if v_env = 'production' and not exists (select 1 from acc_zatca_config where production_enabled and not database_is_test) then
    raise exception 'ACC:ZATCA_PRODUCTION_DISABLED';
  end if;
  select * into v_head from acc_zatca_chain_heads where environment = v_env for update;
  if not found then raise exception 'ACC:ZATCA_UNKNOWN_ENVIRONMENT'; end if;

  select * into v_row from acc_zatca_submissions where environment = v_env and document_key = p->>'document_key';
  if found then return jsonb_build_object('outcome', 'exists', 'submission', to_jsonb(v_row)); end if;

  if (p->>'icv')::bigint is distinct from v_head.last_icv + 1 or p->>'previous_hash' is distinct from v_head.last_hash then
    return jsonb_build_object('outcome', 'chain_moved', 'last_icv', v_head.last_icv, 'last_hash', v_head.last_hash);
  end if;

  insert into acc_zatca_submissions (environment, mode, document_type, document_key, invoice_id, note_id, document_number,
      document_uuid, icv, previous_hash, invoice_hash, qr, signed_xml, issued_at, deadline_at, prepared_by)
    values (v_env, p->>'mode', p->>'document_type', p->>'document_key', nullif(p->>'invoice_id', '')::uuid, nullif(p->>'note_id', '')::uuid,
      p->>'document_number', (p->>'document_uuid')::uuid, (p->>'icv')::bigint, p->>'previous_hash', p->>'invoice_hash', p->>'qr',
      p->>'signed_xml', (p->>'issued_at')::timestamptz, nullif(p->>'deadline_at', '')::timestamptz, nullif(p->>'prepared_by', '')::uuid)
    returning * into v_row;
  update acc_zatca_chain_heads set last_icv = v_row.icv, last_hash = v_row.invoice_hash, updated_at = now() where environment = v_env;
  return jsonb_build_object('outcome', 'created', 'submission', to_jsonb(v_row));
end $$;

-- Takes a submission for one sending attempt. Only one caller gets it: a queued or failed row, or a row left in
-- 'submitted' by an attempt that never finished (older than p_stale_seconds). Accepted and rejected rows are final.
--   returns { claimed: true, submission } or { claimed: false, status } or null when the row does not exist
create or replace function acc_zatca_claim_submission(p_id uuid, p_now timestamptz, p_stale_seconds integer) returns jsonb
language plpgsql set search_path = public as $$
declare v_row acc_zatca_submissions%rowtype;
begin
  select * into v_row from acc_zatca_submissions where id = p_id for update;
  if not found then return null; end if;
  if v_row.environment = 'production' and not exists (select 1 from acc_zatca_config where production_enabled and not database_is_test) then
    raise exception 'ACC:ZATCA_PRODUCTION_DISABLED';
  end if;
  if v_row.status in ('queued', 'failed')
     or (v_row.status = 'submitted' and v_row.last_attempt_at is not null and v_row.last_attempt_at < p_now - make_interval(secs => greatest(p_stale_seconds, 0))) then
    update acc_zatca_submissions set status = 'submitted', attempt_count = attempt_count + 1, last_attempt_at = p_now,
        next_attempt_at = null, updated_at = now()
      where id = p_id returning * into v_row;
    return jsonb_build_object('claimed', true, 'submission', to_jsonb(v_row));
  end if;
  return jsonb_build_object('claimed', false, 'status', v_row.status);
end $$;

alter table acc_zatca_config enable row level security;
alter table acc_zatca_devices enable row level security;
alter table acc_zatca_chain_heads enable row level security;
alter table acc_zatca_submissions enable row level security;

-- Only the server (service role) may read these tables or call these functions.
do $$
declare r text; t text; f text;
begin
  foreach t in array array['acc_zatca_config', 'acc_zatca_devices', 'acc_zatca_chain_heads', 'acc_zatca_submissions'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant select, insert, update, delete on public.%I to service_role', t);
    end if;
  end loop;
  foreach f in array array['acc_zatca_commit_submission(jsonb)', 'acc_zatca_claim_submission(uuid,timestamptz,integer)', 'acc_zatca_submission_guard()'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;
