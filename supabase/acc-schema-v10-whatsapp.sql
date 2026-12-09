-- acc-schema-v10: WhatsApp Cloud API settings and invoice send log for the Accounting app.
-- Additive only. Not applied to the shared Supabase project until the release decision.
--
-- acc_integrations: one row per Accounting integration. Secrets (access token, app secret, webhook verify token) are
--   stored only as AES-256-GCM ciphertext made with apps/shared/integrationPlatform.js encryptSecrets(); the plain
--   config holds non-secret identifiers and verification timestamps. Kept apart from crm_integrations so the CRM
--   integration screens and sync jobs never see it.
-- acc_whatsapp_messages: one row per send attempt. idempotency_key makes a double click or a retried request one
--   message. Provider acceptance (Meta returned a message id) and delivery (a webhook said delivered/read) are
--   separate columns and statuses; status only moves forward (see lib/whatsapp.js nextStatus).
-- Both tables: RLS on with no policies, so only the server's service role can read or write them.
--
-- Rollback: drop table acc_whatsapp_messages; drop table acc_integrations;

create table if not exists acc_integrations (
  integration_key text primary key,
  provider text not null,
  enabled boolean not null default false,
  config jsonb not null default '{}'::jsonb,
  secret_ciphertext text,
  secret_iv text,
  secret_tag text,
  last_error text,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists acc_whatsapp_messages (
  id uuid primary key default gen_random_uuid(),
  doc_type text not null check (doc_type in ('invoice')),
  doc_id uuid not null,
  recipient text not null check (recipient ~ '^[0-9]{8,15}$'),
  template_name text not null,
  template_language text not null,
  idempotency_key text not null unique,
  status text not null default 'sending' check (status in ('sending', 'accepted', 'sent', 'delivered', 'read', 'failed')),
  provider_message_id text unique,
  error_code text,
  error_message text,
  actor uuid,
  created_at timestamptz not null default now(),
  accepted_at timestamptz,
  sent_at timestamptz,
  delivered_at timestamptz,
  read_at timestamptz,
  failed_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists acc_whatsapp_messages_doc_idx on acc_whatsapp_messages (doc_type, doc_id, created_at desc);

alter table acc_integrations enable row level security;
alter table acc_whatsapp_messages enable row level security;
