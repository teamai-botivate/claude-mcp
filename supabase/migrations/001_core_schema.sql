-- =============================================================================
-- Tender FMS (Claude-first)  -  core schema
--
-- Claude (claude.ai + MCP) is the only "frontend". All writes go through the MCP
-- server (service role). RLS is enabled on every table with NO policies, so the
-- anon / authenticated keys can read or write nothing.
--
-- Safe to re-run (IF NOT EXISTS / OR REPLACE everywhere).
-- =============================================================================

create extension if not exists pgcrypto;
create extension if not exists vector with schema extensions;

-- ---------------------------------------------------------------------------
-- 0. helpers
-- ---------------------------------------------------------------------------
create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at = now();
  return new;
end $$;

-- ---------------------------------------------------------------------------
-- 1. workflow definition + rules Claude must follow
-- ---------------------------------------------------------------------------
create table if not exists public.stage_defs (
  stage_key   text primary key,
  seq         int  not null unique,
  label       text not null,
  description text
);

insert into public.stage_defs (stage_key, seq, label, description) values
  ('tender_details',  0, 'Tender Details',          'Read tender + corrigendum, create tender, packages, dates, fee/EMD'),
  ('eligibility',     1, 'Eligibility Check',       'Turnover / experience / net worth / other documents vs company records'),
  ('sample',          2, 'Sample Details',          'Sample display event, documents + equipment to carry, MAF + consent letter'),
  ('emd',             3, 'EMD Ready',               'EMD amount, tender fee (separate), tender''s own EMD form, payment + UTR'),
  ('documents',       4, 'Document Ready',          'Checklist of bid documents ready vs missing'),
  ('portal_upload',   5, 'Document Upload in portal','Files ready and ordered for portal upload'),
  ('submit',          6, 'Submit in website',       'Final submission confirmation (done by a human)'),
  ('technical_open',  7, 'Technical Open Check',    'Technical evaluation outcome'),
  ('financial_open',  8, 'Financial Open Check',    'Rates, L1, our rank'),
  ('negotiation',     9, 'Negotiation',             'Negotiation outcome'),
  ('work_order',     10, 'Work Order',              'Work order, bank guarantee, agreement')
on conflict (stage_key) do nothing;

-- Versioned instructions. Claude reads get_playbook(stage) before doing a stage.
create table if not exists public.playbook (
  id           uuid primary key default gen_random_uuid(),
  stage_key    text not null references public.stage_defs (stage_key),
  version      int  not null default 1,
  is_active    boolean not null default true,
  instructions text not null,
  created_at   timestamptz not null default now(),
  unique (stage_key, version)
);

-- ---------------------------------------------------------------------------
-- 2. bidder master data (single company: RBP Energy)
-- ---------------------------------------------------------------------------
create table if not exists public.company_profile (
  id              int primary key default 1 check (id = 1),   -- exactly one row
  legal_name      text not null,
  pan             text,
  gst             text,
  cin             text,
  address         text,
  authorised_signatory text,
  signatory_designation text,
  email           text,
  phone           text,
  extra           jsonb not null default '{}'::jsonb,
  updated_at      timestamptz not null default now()
);

create table if not exists public.bank_accounts (
  id             uuid primary key default gen_random_uuid(),
  label          text not null,
  account_holder text not null,
  bank_name      text not null,
  branch         text,
  account_no     text not null unique,
  ifsc           text not null,
  account_type   text,
  is_default     boolean not null default false,
  created_at     timestamptz not null default now()
);

-- Structured so eligibility can match amounts / years directly.
create table if not exists public.company_documents (
  id             uuid primary key default gen_random_uuid(),
  doc_type       text not null check (doc_type in (
                   'pan','gst','incorporation','turnover_certificate','audited_balance_sheet',
                   'net_worth_certificate','experience_certificate','work_order','bis_certificate',
                   'test_report','maf','iso','msme','power_of_attorney','board_resolution',
                   'bank_solvency','other')),
  title          text not null,
  financial_year text,                 -- e.g. '2023-24'
  amount_inr     numeric(18,2),        -- turnover / net worth / contract value
  quantity       numeric(18,3),        -- e.g. kWp supplied / installed
  quantity_unit  text,
  client_name    text,
  issued_by      text,
  issue_date     date,
  valid_till     date,
  scope_note     text,                 -- e.g. 'supply only', 'supply + installation'
  storage_path   text,
  file_hash      text,
  created_at     timestamptz not null default now()
);
create index if not exists company_documents_type_idx on public.company_documents (doc_type, financial_year);

-- ---------------------------------------------------------------------------
-- 3. tenders
-- ---------------------------------------------------------------------------
create table if not exists public.tenders (
  id              text primary key,                -- tender number / bid number as printed
  title           text not null,
  authority       text,
  department      text,
  state           text,
  tender_type     text,
  estimated_value_inr numeric(18,2),
  bid_due_at      timestamptz,
  pre_bid_at      timestamptz,
  bid_validity_days int,
  current_stage   text not null default 'tender_details' references public.stage_defs (stage_key),
  status          text not null default 'In Progress'
                  check (status in ('In Progress','Completed','On Hold','Rejected','Won','Lost')),
  owner           text,
  remarks         text,
  extra           jsonb not null default '{}'::jsonb,   -- tender-specific fields without a column
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
drop trigger if exists tenders_updated_at on public.tenders;
create trigger tenders_updated_at before update on public.tenders
  for each row execute function public.set_updated_at();

create table if not exists public.tender_packages (
  id            uuid primary key default gen_random_uuid(),
  tender_id     text not null references public.tenders (id) on delete cascade,
  code          text not null,
  region        text,
  description   text,
  capacity      text,
  emd_inr       numeric(18,2),
  selected      boolean not null default true,   -- are we bidding for this package?
  unique (tender_id, code)
);

-- Source files. tender / corrigendum come from the buyer, bidder = our own proofs.
create table if not exists public.tender_files (
  id            uuid primary key default gen_random_uuid(),
  tender_id     text not null references public.tenders (id) on delete cascade,
  role          text not null check (role in ('tender','corrigendum','bidder','generated','other')),
  file_name     text not null,
  storage_path  text,                          -- Supabase Storage object path
  file_hash     text,
  page_count    int,
  pages_loaded  int not null default 0,
  status        text not null default 'registered'
                check (status in ('registered','processing','ready','partial','failed')),
  note          text,
  created_at    timestamptz not null default now(),
  unique (tender_id, role, file_hash)
);

-- One row per physical PDF page. Quotes are verified against this text.
create table if not exists public.document_pages (
  id            uuid primary key default gen_random_uuid(),
  file_id       uuid not null references public.tender_files (id) on delete cascade,
  tender_id     text not null references public.tenders (id) on delete cascade,
  page_number   int  not null check (page_number > 0),
  content       text not null,
  extraction_method text not null default 'text',
  embedding     extensions.vector(1536),
  created_at    timestamptz not null default now(),
  unique (file_id, page_number)
);
create index if not exists document_pages_tender_idx on public.document_pages (tender_id, file_id);
create index if not exists document_pages_fts_idx
  on public.document_pages using gin (to_tsvector('simple', content));

-- ---------------------------------------------------------------------------
-- 4. corrigenda
-- ---------------------------------------------------------------------------
create table if not exists public.corrigenda (
  id            uuid primary key default gen_random_uuid(),
  tender_id     text not null references public.tenders (id) on delete cascade,
  file_id       uuid references public.tender_files (id) on delete set null,
  number        text not null,                 -- 'Corrigendum-1'
  issue_date    date,
  overview      text,
  created_at    timestamptz not null default now(),
  unique (tender_id, number)
);

-- ---------------------------------------------------------------------------
-- 5. requirements (ONE table; corrigendum = new row that supersedes an old one)
-- ---------------------------------------------------------------------------
create table if not exists public.tender_requirements (
  id             uuid primary key default gen_random_uuid(),
  tender_id      text not null references public.tenders (id) on delete cascade,
  kind           text not null check (kind in (
                   'turnover','experience','net_worth','technical','other_document',
                   'emd','tender_fee','sample_display','equipment','document_to_carry',
                   'bid_validity','other')),
  package_code   text,                         -- null = applies to the whole tender
  label          text not null,
  requirement_text text not null,              -- effective wording, in the tender's own words
  value_inr      numeric(18,2),                -- machine-readable figure when there is one
  value_json     jsonb not null default '{}'::jsonb,   -- years, kWp, counts, specs, ...
  level          text not null default 'required'
                 check (level in ('mandatory','required','conditional','info')),
  source         text not null default 'tender' check (source in ('tender','corrigendum')),
  file_id        uuid references public.tender_files (id) on delete set null,
  corrigendum_id uuid references public.corrigenda (id) on delete set null,
  page_number    int,
  clause_ref     text,
  quote          text,
  quote_verified boolean not null default false,
  supersedes_id  uuid references public.tender_requirements (id) on delete set null,
  is_effective   boolean not null default true,   -- false once amended by a corrigendum
  created_by     text,
  created_at     timestamptz not null default now()
);
create index if not exists tender_requirements_tender_idx on public.tender_requirements (tender_id, kind) where is_effective;

-- Corrigendum change log (what changed, old -> new). Requirement rows hold the result.
create table if not exists public.corrigendum_changes (
  id             uuid primary key default gen_random_uuid(),
  corrigendum_id uuid not null references public.corrigenda (id) on delete cascade,
  tender_id      text not null references public.tenders (id) on delete cascade,
  topic          text not null,
  old_value      text,
  new_value      text,
  description    text,
  page_number    int,
  clause_ref     text,
  is_critical    boolean not null default false,
  requirement_id uuid references public.tender_requirements (id) on delete set null
);

-- ---------------------------------------------------------------------------
-- 6. stage 1: eligibility
--    A "Pass" must point at proof (a company document or a quote).
-- ---------------------------------------------------------------------------
create table if not exists public.eligibility_results (
  id              uuid primary key default gen_random_uuid(),
  tender_id       text not null references public.tenders (id) on delete cascade,
  requirement_id  uuid not null references public.tender_requirements (id) on delete cascade,
  status          text not null check (status in ('Pass','Fail','Under Review','Pending')),
  company_document_id uuid references public.company_documents (id) on delete set null,
  our_value       text,                          -- what we have, e.g. 'Rs 4.2 Cr (FY 2023-24)'
  evidence_quote  text,
  reasoning       text not null,
  checked_by      text,
  checked_at      timestamptz not null default now(),
  unique (requirement_id),
  constraint pass_needs_evidence check (
    status <> 'Pass' or company_document_id is not null or evidence_quote is not null)
);

-- Checklist of documents the tender asks for (stage 1 "Other Documents", stage 4, stage 5)
create table if not exists public.required_documents (
  id              uuid primary key default gen_random_uuid(),
  tender_id       text not null references public.tenders (id) on delete cascade,
  requirement_id  uuid references public.tender_requirements (id) on delete set null,
  seq             int,
  name            text not null,
  level           text not null default 'required'
                  check (level in ('mandatory','required','conditional','info')),
  condition_text  text,
  clause_ref      text,
  page_number     int,
  quote           text,
  quote_verified  boolean not null default false,
  company_document_id uuid references public.company_documents (id) on delete set null,
  status          text not null default 'Missing'
                  check (status in ('Ready','Missing','Not Applicable','Under Review')),
  note            text,
  unique (tender_id, name)
);

-- ---------------------------------------------------------------------------
-- 7. stage 2: sample details
-- ---------------------------------------------------------------------------
create table if not exists public.sample_events (
  id             uuid primary key default gen_random_uuid(),
  tender_id      text not null references public.tenders (id) on delete cascade,
  event_type     text not null default 'sample_display'
                 check (event_type in ('sample_display','pre_bid','site_visit','other')),
  starts_at      timestamptz,
  ends_at        timestamptz,
  location       text,
  instructions   text,
  page_number    int,
  quote          text,
  quote_verified boolean not null default false
);

create table if not exists public.sample_carry_items (
  id             uuid primary key default gen_random_uuid(),
  tender_id      text not null references public.tenders (id) on delete cascade,
  item_type      text not null check (item_type in ('document','equipment')),
  name           text not null,
  specification  text,
  quantity       text,
  is_mandatory   boolean not null default true,
  ready          boolean not null default false,
  page_number    int,
  quote          text,
  quote_verified boolean not null default false
);

-- MAF, Consent Letter, EMD form, ... drafted by Claude; text is the source of truth.
create table if not exists public.generated_letters (
  id             uuid primary key default gen_random_uuid(),
  tender_id      text not null references public.tenders (id) on delete cascade,
  kind           text not null check (kind in ('maf','consent_letter','emd_form','undertaking','other')),
  title          text not null,
  body           text not null,
  version        int  not null default 1,
  status         text not null default 'draft' check (status in ('draft','approved','signed','submitted')),
  storage_path   text,                          -- .docx if one was uploaded
  created_by     text,
  created_at     timestamptz not null default now(),
  unique (tender_id, kind, version)
);

-- ---------------------------------------------------------------------------
-- 8. stage 3: EMD and tender fee (kept apart on purpose)
-- ---------------------------------------------------------------------------
create table if not exists public.emd_payments (
  id               uuid primary key default gen_random_uuid(),
  tender_id        text not null unique references public.tenders (id) on delete cascade,
  emd_amount_inr   numeric(18,2),
  emd_source_requirement_id uuid references public.tender_requirements (id) on delete set null,
  fee_applicable   boolean,                     -- null = not yet determined
  fee_amount_inr   numeric(18,2),
  fee_source_requirement_id uuid references public.tender_requirements (id) on delete set null,
  combined_payment boolean not null default false,
  dept_account_holder text, dept_bank_name text, dept_branch text, dept_account_no text, dept_ifsc text,
  self_bank_account_id uuid references public.bank_accounts (id) on delete set null,
  utr_number       text,
  payment_date     date,
  proof_path       text,
  form_spec        jsonb,                       -- the tender's own EMD form layout
  updated_at       timestamptz not null default now(),
  constraint fee_amount_needs_flag check (fee_amount_inr is null or fee_applicable is true)
);
drop trigger if exists emd_payments_updated_at on public.emd_payments;
create trigger emd_payments_updated_at before update on public.emd_payments
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------------
-- 9. stages 4-10: one generic progress row per tender per stage
-- ---------------------------------------------------------------------------
create table if not exists public.stage_progress (
  id            uuid primary key default gen_random_uuid(),
  tender_id     text not null references public.tenders (id) on delete cascade,
  stage_key     text not null references public.stage_defs (stage_key),
  status        text not null default 'Pending'
                check (status in ('Pending','In Progress','Done','Blocked','Not Applicable')),
  planned_date  date,
  actual_date   date,
  delay_days    int generated always as (
                  case when actual_date is not null and planned_date is not null
                       then greatest(actual_date - planned_date, 0) end) stored,
  done_by       text,
  remarks       text,
  data          jsonb not null default '{}'::jsonb,   -- stage-specific extras (portal ref, confirmation no, ...)
  updated_at    timestamptz not null default now(),
  unique (tender_id, stage_key)
);
drop trigger if exists stage_progress_updated_at on public.stage_progress;
create trigger stage_progress_updated_at before update on public.stage_progress
  for each row execute function public.set_updated_at();

create table if not exists public.bid_results (
  id            uuid primary key default gen_random_uuid(),
  tender_id     text not null references public.tenders (id) on delete cascade,
  package_code  text,
  bidder_name   text not null,
  is_us         boolean not null default false,
  technical_status text,
  disqualification_reason text,
  quoted_rate_inr numeric(18,2),
  rank          int,
  created_at    timestamptz not null default now()
);

create table if not exists public.work_orders (
  id            uuid primary key default gen_random_uuid(),
  tender_id     text not null unique references public.tenders (id) on delete cascade,
  wo_number     text,
  wo_date       date,
  contract_value_inr numeric(18,2),
  summary       text,
  bg_amount_inr numeric(18,2),
  bg_bank       text,
  bg_number     text,
  bg_valid_till date,
  affidavit_requirements text,
  file_path     text,
  updated_at    timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 10. audit: every MCP write lands here
-- ---------------------------------------------------------------------------
create table if not exists public.activity_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor       text,
  tool        text not null,
  tender_id   text,
  summary     text,
  payload     jsonb
);
create index if not exists activity_log_tender_idx on public.activity_log (tender_id, at desc);

-- ---------------------------------------------------------------------------
-- 11. "screens" = views Claude reads
-- ---------------------------------------------------------------------------

-- Eligibility per tender+kind, derived so the summary can never disagree with the rows.
create or replace view public.v_eligibility_summary as
select
  r.tender_id,
  r.kind,
  count(*)                                             as requirements,
  count(*) filter (where e.status = 'Fail')            as failed,
  count(*) filter (where e.status in ('Under Review') or e.id is null or e.status = 'Pending') as unresolved,
  count(*) filter (where e.status = 'Pass')            as passed,
  case
    when count(*) filter (where e.status = 'Fail') > 0 then 'Fail'
    when count(*) filter (where e.id is null or e.status in ('Under Review','Pending')) > 0 then 'Under Review'
    else 'Pass'
  end                                                  as status
from public.tender_requirements r
left join public.eligibility_results e on e.requirement_id = r.id
where r.is_effective
  and r.kind in ('turnover','experience','net_worth','technical')
group by r.tender_id, r.kind;

create or replace view public.v_missing_documents as
select tender_id, name, level, clause_ref, page_number, status, note
from public.required_documents
where status in ('Missing','Under Review');

create or replace view public.v_deadlines as
select id as tender_id, 'bid_due'::text as what, bid_due_at as at, title as detail
  from public.tenders where bid_due_at is not null and status = 'In Progress'
union all
select id, 'pre_bid', pre_bid_at, title
  from public.tenders where pre_bid_at is not null and status = 'In Progress'
union all
select tender_id, event_type, starts_at, coalesce(location, '')
  from public.sample_events where starts_at is not null;

create or replace view public.v_dashboard as
select
  t.id as tender_id, t.title, t.authority, t.state,
  t.current_stage, sd.label as stage_label, t.status,
  t.bid_due_at,
  (t.bid_due_at - now()) as time_left,
  (select count(*) from public.v_missing_documents m where m.tender_id = t.id) as missing_documents,
  (select string_agg(kind || ': ' || status, ', ' order by kind)
     from public.v_eligibility_summary s where s.tender_id = t.id) as eligibility,
  (select coalesce(sum(delay_days), 0) from public.stage_progress p where p.tender_id = t.id) as total_delay_days
from public.tenders t
join public.stage_defs sd on sd.stage_key = t.current_stage;

-- ---------------------------------------------------------------------------
-- 12. lock everything down: RLS on, no policies => service role only
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  for t in
    select tablename from pg_tables where schemaname = 'public'
  loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- views run with the caller's rights, so anon cannot read them through RLS either
alter view public.v_eligibility_summary set (security_invoker = true);
alter view public.v_missing_documents   set (security_invoker = true);
alter view public.v_deadlines           set (security_invoker = true);
alter view public.v_dashboard           set (security_invoker = true);
