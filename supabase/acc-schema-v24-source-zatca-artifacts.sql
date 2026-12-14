-- Accounting v24: original ZATCA artifacts of imported SmartLife sales documents.
--
-- Why: a historical invoice was issued, signed and cleared or reported to ZATCA by SmartLife. Its fiscal identity
-- (UUID, invoice hash, cryptographic stamp, the QR payload printed on it) belongs to that original document and
-- must never be rebuilt here. Until now the application rebuilt a 5-field QR from the invoice's figures, which is
-- not the code on the original document. This table keeps what SmartLife issued, as captured from SmartLife's own
-- invoice screens before access ends, so a reprint carries the authentic QR payload byte for byte.
--
-- Additive only. No existing table, function or row is changed. Rows are written by the service role through the
-- preservation import; nothing here is ever submitted to ZATCA. A changed capture keeps the previous version in
-- `revisions`; rows are never deleted.

begin;

create table if not exists acc_source_zatca_artifacts (
  id               bigserial primary key,
  tenant_id        text        not null default 'alfarooque',
  source_system    text        not null default 'smartlife',
  record_type      text        not null default 'sales_invoice',
  external_id      text        not null,                 -- SmartLife sale id
  reference_no     text,                                 -- SmartLife document number, as printed
  zatca_uuid       text,                                 -- UUID SmartLife reported for the document
  zatca_status     text,                                 -- CLEARED | REPORTED | REPORTED_S | NOT_CLEARED | ... as stored by SmartLife
  zatca_mode       text,                                 -- production | simulation | test
  zatca_logged_at  text,                                 -- SmartLife's own log time, verbatim
  -- (a) The signed XML SmartLife submitted to ZATCA: the official electronic document.
  xml_document     text,                                 -- the file exactly as SmartLife serves it
  xml_sha256       text,
  xml_file_name    text,
  qr_payload       text,                                 -- the QR element of that XML (Base64 TLV with the real hash and stamp)
  qr_phase         smallint,                             -- 1 = five fields; 2 = with hash and cryptographic stamp
  qr_fields        jsonb       not null default '{}'::jsonb, -- decoded text tags, for checks and display only
  invoice_hash     text,                                 -- digest of the signed invoice, as in the XML
  details          jsonb       not null default '{}'::jsonb, -- issue date and time, type code, counter, previous-hash present, signed
  -- (b) The QR SmartLife shows and prints on its own invoice document, exactly as encoded there.
  display_qr_payload text,
  display_qr_fields  jsonb     not null default '{}'::jsonb,
  qr_image_sha256  text,                                 -- SHA-256 of the captured QR image file
  exception        text,                                 -- why an artifact is missing or failed a check; null when sound
  captured_at      timestamptz not null default now(),
  revisions        jsonb       not null default '[]'::jsonb,
  constraint acc_source_zatca_artifacts_phase check (qr_phase is null or qr_phase in (1, 2)),
  constraint acc_source_zatca_artifacts_unique unique (tenant_id, source_system, record_type, external_id)
);

create index if not exists acc_source_zatca_artifacts_reference on acc_source_zatca_artifacts (reference_no);

comment on table acc_source_zatca_artifacts is
  'Original ZATCA artifacts (QR payload, hash, UUID, status, XML) of imported SmartLife documents. Never rebuilt, never resubmitted.';

alter table acc_source_zatca_artifacts enable row level security;

do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'public'] loop
    if r = 'public' or exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.acc_source_zatca_artifacts from %s', case when r = 'public' then 'public' else quote_ident(r) end);
      execute format('revoke all on sequence public.acc_source_zatca_artifacts_id_seq from %s', case when r = 'public' then 'public' else quote_ident(r) end);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update on public.acc_source_zatca_artifacts to service_role;
    grant usage, select on sequence public.acc_source_zatca_artifacts_id_seq to service_role;
  end if;
end $$;

commit;
