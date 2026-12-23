-- Private bucket for the actual files (certificates, tender PDFs, letterhead, signed letters).
-- Nobody gets direct access: the Edge Function (service role) uploads, and hands out
-- short-lived signed download links.
insert into storage.buckets (id, name, public, file_size_limit)
values ('tender-files', 'tender-files', false, 52428800)
on conflict (id) do update set public = false, file_size_limit = 52428800;

-- our letterhead (and optionally logo / signature / stamp) live on the company profile
alter table public.company_profile
  add column if not exists letterhead_path text,
  add column if not exists logo_path text,
  add column if not exists signature_path text,
  add column if not exists stamp_path text;

-- one row per "please upload a file" link handed to the user. The link is single-use
-- and expires, and it fixes WHERE the file will be stored and WHAT it is attached to.
create table if not exists public.upload_requests (
  id           uuid primary key default gen_random_uuid(),
  purpose      text not null check (purpose in
                 ('company_document','tender_file','letterhead','logo','signature','stamp','generated_letter','other')),
  file_name    text not null,
  storage_path text not null,
  attach_to    jsonb not null default '{}'::jsonb,  -- e.g. {"company_document_id": "..."} / {"tender_id": "...", "role": "tender"}
  expires_at   timestamptz not null default (now() + interval '2 hours'),
  used_at      timestamptz,
  created_at   timestamptz not null default now()
);
alter table public.upload_requests enable row level security;
