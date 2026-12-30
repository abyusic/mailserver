-- ============================================
-- MAILSERVER — SUPABASE SCHEMA
-- ============================================
-- Ye script Supabase mein saari tables banata hai jahan activity logs,
-- email history, quota snapshots aur runtime settings store hote hain.
--
-- KAISE CHALAYE:
--   1. Supabase dashboard kholo → SQL Editor
--   2. Is poori file ka content copy-paste karo
--   3. "Run" dabao
--
-- Ye script IDEMPOTENT hai — jitni baar bhi chalao, kuch nahi tootega.
-- (sab kuch "if not exists" / "or replace" hai)
--
-- SECURITY MODEL:
--   Har table pe RLS (Row Level Security) ON hai aur koi policy nahi hai.
--   Matlab: anon aur authenticated keys se ye data padha hi nahi ja sakta.
--   Sirf service_role key (jo RLS bypass karti hai) access kar sakti hai —
--   aur wo key sirf mailserver ke .env mein rehti hai, browser mein kabhi nahi.
-- ============================================


-- ============================================
-- 1. MAIL_LOGS — har bheji gayi email ka permanent record
-- ============================================
-- Redis mein sirf last 100 emails rehte the. Yahan sab kuch rehta hai,
-- poore routing trail ke saath (kaun try kiya, kaun fail hua, kitna time laga).

create table if not exists public.mail_logs (
  id             uuid        primary key,
  sent_at        timestamptz not null default now(),
  from_address   text        not null,
  to_addresses   text[]      not null default '{}',
  subject        text        not null,
  provider       text        not null,      -- jisne finally bheja ("none" agar sab fail)
  message_id     text,                      -- provider ka message ID
  status         text        not null check (status in ('delivered', 'failed')),
  error          text,                      -- fail hone ka reason
  strategy       text,                      -- priority / round-robin / failover
  attempt_count  integer     not null default 0,
  duration_ms    integer,                   -- poore send flow ka time
  attempts       jsonb       not null default '[]'::jsonb,  -- [{provider, success, error, durationMs}]
  skipped        jsonb       not null default '[]'::jsonb,  -- [{provider, reason}]
  recipient_count integer    not null default 1,            -- quota isi hisaab se kata
  created_at     timestamptz not null default now()
);

-- Purane installs ke liye (jinhone schema pehle chalayi thi) — nayi columns add karo.
-- "create table if not exists" existing table mein column nahi jodta.
alter table public.mail_logs
  add column if not exists recipient_count integer not null default 1;

create index if not exists mail_logs_sent_at_idx
  on public.mail_logs (sent_at desc);

create index if not exists mail_logs_provider_sent_at_idx
  on public.mail_logs (provider, sent_at desc);

create index if not exists mail_logs_status_sent_at_idx
  on public.mail_logs (status, sent_at desc);

comment on table public.mail_logs is
  'Permanent record of every email send attempt handled by mailserver.';


-- ============================================
-- 2. ACTIVITY_LOGS — general audit trail
-- ============================================
-- Sab kuch jo hota hai: email bheja, provider skip hua, strategy badli,
-- server start/stop hua, error aaya. event_type se filter kar sakte ho.

create table if not exists public.activity_logs (
  id          bigint      generated always as identity primary key,
  created_at  timestamptz not null default now(),
  event_type  text        not null,   -- "email.sent", "provider.skipped", etc.
  level       text        not null default 'info' check (level in ('info', 'warn', 'error')),
  message     text        not null,   -- human-readable summary
  provider    text,                   -- kis provider se related (optional)
  ref_id      uuid,                   -- mail_logs.id — email se link
  metadata    jsonb       not null default '{}'::jsonb
);

-- ref_id pe deliberately FOREIGN KEY nahi lagayi:
-- logger fire-and-forget writes karta hai, toh activity row mail_logs row se
-- pehle bhi land kar sakti hai. FK hoti toh wo write fail ho jaati.
-- Logging kabhi email bhejne ko fail nahi karna chahiye.

create index if not exists activity_logs_created_at_idx
  on public.activity_logs (created_at desc);

create index if not exists activity_logs_event_type_idx
  on public.activity_logs (event_type, created_at desc);

create index if not exists activity_logs_level_idx
  on public.activity_logs (level, created_at desc);

create index if not exists activity_logs_provider_idx
  on public.activity_logs (provider, created_at desc)
  where provider is not null;

create index if not exists activity_logs_ref_id_idx
  on public.activity_logs (ref_id)
  where ref_id is not null;

comment on table public.activity_logs is
  'Append-only audit trail of mailserver events (sends, routing decisions, config changes).';


-- ============================================
-- 3. QUOTA_SNAPSHOTS — quota usage ka time-series
-- ============================================
-- Redis counters midnight ko reset ho jaate hain, toh history gayab.
-- Ye table periodic snapshot rakhta hai — trend dekh sakte ho.

create table if not exists public.quota_snapshots (
  id            bigint      generated always as identity primary key,
  captured_at   timestamptz not null default now(),
  provider      text        not null,
  daily_used    integer     not null,
  daily_limit   integer     not null,
  monthly_used  integer     not null,
  monthly_limit integer     not null,
  is_available  boolean     not null
);

create index if not exists quota_snapshots_captured_at_idx
  on public.quota_snapshots (captured_at desc);

create index if not exists quota_snapshots_provider_captured_at_idx
  on public.quota_snapshots (provider, captured_at desc);

comment on table public.quota_snapshots is
  'Periodic snapshots of per-provider quota usage, since Redis counters reset daily.';


-- ============================================
-- 4. PROVIDER_SETTINGS — restart ke baad bhi yaad rahe
-- ============================================
-- Dashboard se provider toggle ya reorder karte the toh restart pe reset
-- ho jaata tha. Ab yahan save hota hai aur boot pe restore hota hai.

create table if not exists public.provider_settings (
  provider   text        primary key,
  priority   integer     not null,
  enabled    boolean     not null default true,
  updated_at timestamptz not null default now()
);

comment on table public.provider_settings is
  'Persisted provider priority/enabled state, restored on server boot.';


-- ============================================
-- 5. APP_SETTINGS — chhoti key/value settings
-- ============================================
-- Abhi sirf routing strategy store hoti hai, aage kuch bhi daal sakte ho.

create table if not exists public.app_settings (
  key        text        primary key,
  value      jsonb       not null,
  updated_at timestamptz not null default now()
);

comment on table public.app_settings is
  'Key/value store for mailserver runtime settings (e.g. routing strategy).';


-- ============================================
-- 5b. CONTACTS — saved from/to addresses
-- ============================================
-- Jo addresses tum use karte ho wo yahan save hote hain, taaki dashboard mein
-- dropdown se pick kar sako — har baar type na karna pade.
--
-- role batata hai address kis taraf use hota hai:
--   'from' → sender address (e.g. reply@servbiz.in)
--   'to'   → recipient
--   'both' → dono taraf use hua hai
--
-- email hamesha lowercase + trimmed store hoti hai (upsert_contact dekho),
-- isliye "A@X.com" aur "a@x.com" ek hi contact hain.

create table if not exists public.contacts (
  id         uuid        primary key default gen_random_uuid(),
  email      text        not null unique,
  name       text,
  role       text        not null default 'to' check (role in ('from', 'to', 'both')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists contacts_role_idx on public.contacts (role);
create index if not exists contacts_email_idx on public.contacts (email);

comment on table public.contacts is
  'Saved sender/recipient addresses, offered as dropdowns in the dashboard.';


-- ============================================
-- 5c. CONTACT GROUPS — mailing lists
-- ============================================
-- Ek group banao, usme emails add karo, phir poore group ko ek saath mail karo.

create table if not exists public.contact_groups (
  id          uuid        primary key default gen_random_uuid(),
  name        text        not null unique,
  description text,
  created_at  timestamptz not null default now()
);

comment on table public.contact_groups is
  'Named groups of contacts, so a whole list can be emailed at once.';

-- Join table. contact delete hone pe membership bhi chali jaati hai (cascade),
-- aur group delete hone pe uski saari memberships.
create table if not exists public.contact_group_members (
  group_id   uuid        not null references public.contact_groups(id) on delete cascade,
  contact_id uuid        not null references public.contacts(id)       on delete cascade,
  added_at   timestamptz not null default now(),
  primary key (group_id, contact_id)
);

create index if not exists contact_group_members_contact_idx
  on public.contact_group_members (contact_id);

comment on table public.contact_group_members is
  'Which contacts belong to which group.';


-- ============================================
-- 5d. upsert_contact() — add ya update, safely
-- ============================================
-- Email normalize karta hai, validate karta hai, aur role merge karta hai:
-- address pehle 'to' tha aur ab 'from' bhi use hua → 'both' ban jaata hai.
--
-- Ye function isliye hai (plain upsert ki jagah) kyunki role merge karna
-- atomic hona chahiye — do parallel sends race na karein.

create or replace function public.upsert_contact(
  p_email text,
  p_name  text default null,
  p_role  text default 'to'
)
returns public.contacts
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  v_name  text := nullif(trim(coalesce(p_name, '')), '');
  v_role  text := coalesce(nullif(trim(coalesce(p_role, '')), ''), 'to');
  v_row   public.contacts;
begin
  if v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[a-z]{2,}$' then
    raise exception 'Invalid email address: %', p_email;
  end if;

  if v_role not in ('from', 'to', 'both') then
    raise exception 'Invalid role: % (from, to, both)', p_role;
  end if;

  insert into public.contacts as c (email, name, role)
  values (v_email, v_name, v_role)
  on conflict (email) do update
    set name = coalesce(excluded.name, c.name),
        -- Role merge: same role rahe toh waisa hi, warna 'both'
        role = case
                 when c.role = excluded.role then c.role
                 else 'both'
               end,
        updated_at = now()
  returning * into v_row;

  return v_row;
end;
$$;

comment on function public.upsert_contact(text, text, text) is
  'Normalises and validates an email, then inserts or merges the contact (role becomes both when it is used as sender and recipient).';


-- ============================================
-- 5e. MESSAGE_TEMPLATES — save ki hui messages
-- ============================================
-- Jo message baar baar bhejna hota hai (welcome mail, monthly update) usko
-- ek naam ke neeche save kar lo — phir dashboard se ek click mein load ho
-- jaata hai. Contacts recipients yaad rakhte hain, ye content yaad rakhta hai.
--
-- Dono bodies store hoti hain kyunki compose form mein do tab hain:
--   body_plain → "Write (Auto-Markup)" wala raw text (isse HTML banta hai)
--   body_html  → jo actually send hota hai
-- Dono save karne se load pe form exactly waisa hi wapas aa jaata hai.
--
-- name unique hai: usi naam se dobara save karoge toh purana overwrite ho
-- jaayega (upsert), naya duplicate nahi banega.

create table if not exists public.message_templates (
  id         uuid        primary key default gen_random_uuid(),
  name       text        not null unique,
  subject    text,
  body_plain text,
  body_html  text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Dashboard list naam se sorted aati hai
create index if not exists message_templates_name_idx on public.message_templates (name);

comment on table public.message_templates is
  'Saved subject + body drafts, loaded into the dashboard compose form by name.';


-- ============================================
-- 6. ROW LEVEL SECURITY — sab lock down
-- ============================================
-- RLS on + zero policies = anon/authenticated keys ko kuch nahi milta.
-- service_role RLS bypass karti hai, isliye mailserver kaam karta rahega.

alter table public.mail_logs             enable row level security;
alter table public.activity_logs         enable row level security;
alter table public.quota_snapshots       enable row level security;
alter table public.provider_settings     enable row level security;
alter table public.app_settings          enable row level security;
alter table public.contacts              enable row level security;
alter table public.contact_groups        enable row level security;
alter table public.contact_group_members enable row level security;
alter table public.message_templates     enable row level security;

-- Grants explicitly set karte hain (role exist kare tabhi).
-- Supabase default privileges se service_role ko access mil jaata hai, par
-- us par depend karna risky hai — koi default privileges tighten kar de toh
-- app "permission denied" dene lagega. Isliye yahan likh dete hain.
do $$
declare
  v_tables constant text := 'public.mail_logs, public.activity_logs, public.quota_snapshots, '
                            || 'public.provider_settings, public.app_settings, '
                            || 'public.contacts, public.contact_groups, public.contact_group_members, '
                            || 'public.message_templates';
begin
  -- service_role = mailserver ki apni key. Isko full access chahiye.
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute format('grant all on %s to service_role', v_tables);
  end if;

  -- anon / authenticated keys browser mein expose hoti hain — inse sab chheen lo.
  -- RLS already block karta hai, ye double protection hai.
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute format('revoke all on %s from anon', v_tables);
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute format('revoke all on %s from authenticated', v_tables);
  end if;
end;
$$;


-- ============================================
-- 7. get_mail_stats() — dashboard ke liye aggregate
-- ============================================
-- Din + provider ke hisaab se delivered/failed count.
-- App isko .rpc("get_mail_stats", { p_days: 7 }) se call karta hai.

create or replace function public.get_mail_stats(p_days integer default 7)
returns table (
  day       date,
  provider  text,
  delivered bigint,
  failed    bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  select
    (m.sent_at at time zone 'UTC')::date                     as day,
    m.provider                                               as provider,
    count(*) filter (where m.status = 'delivered')            as delivered,
    count(*) filter (where m.status = 'failed')               as failed
  from public.mail_logs m
  where m.sent_at >= now() - (greatest(coalesce(p_days, 7), 1) || ' days')::interval
  group by 1, 2
  order by 1 desc, 2 asc;
$$;

-- Function bhi sirf service_role ke liye
do $$
begin
  revoke all on function public.get_mail_stats(integer) from public;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.get_mail_stats(integer) from anon';
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function public.get_mail_stats(integer) from authenticated';
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.get_mail_stats(integer) to service_role';
  end if;
end;
$$;

comment on function public.get_mail_stats(integer) is
  'Per-day, per-provider delivered/failed counts for the last N days.';


-- ============================================
-- 8. prune_mailserver_logs() — purane logs saaf karo
-- ============================================
-- Logs hamesha ke liye rakhne ki zarurat nahi. Ye function purane rows
-- delete karta hai. Manually chalao ya pg_cron se schedule kar do:
--
--   select cron.schedule(
--     'prune-mailserver-logs', '0 4 * * *',
--     $$ select public.prune_mailserver_logs(90) $$
--   );

create or replace function public.prune_mailserver_logs(p_keep_days integer default 90)
returns table (
  deleted_mail_logs       bigint,
  deleted_activity_logs   bigint,
  deleted_quota_snapshots bigint
)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_cutoff    timestamptz := now() - (greatest(coalesce(p_keep_days, 90), 1) || ' days')::interval;
  v_mails     bigint;
  v_activity  bigint;
  v_snapshots bigint;
begin
  delete from public.mail_logs where sent_at < v_cutoff;
  get diagnostics v_mails = row_count;

  delete from public.activity_logs where created_at < v_cutoff;
  get diagnostics v_activity = row_count;

  delete from public.quota_snapshots where captured_at < v_cutoff;
  get diagnostics v_snapshots = row_count;

  return query select v_mails, v_activity, v_snapshots;
end;
$$;

do $$
begin
  revoke all on function public.prune_mailserver_logs(integer) from public;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.prune_mailserver_logs(integer) from anon';
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function public.prune_mailserver_logs(integer) from authenticated';
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.prune_mailserver_logs(integer) to service_role';
  end if;
end;
$$;

comment on function public.prune_mailserver_logs(integer) is
  'Deletes mail_logs, activity_logs and quota_snapshots older than N days.';


-- upsert_contact() bhi sirf service_role ke liye
do $$
begin
  revoke all on function public.upsert_contact(text, text, text) from public;

  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on function public.upsert_contact(text, text, text) from anon';
  end if;

  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    execute 'revoke all on function public.upsert_contact(text, text, text) from authenticated';
  end if;

  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function public.upsert_contact(text, text, text) to service_role';
  end if;
end;
$$;


-- ============================================
-- DONE ✓
-- ============================================
-- Verify karne ke liye:
--   select table_name from information_schema.tables
--   where table_schema = 'public' order by table_name;
--
-- Expected: activity_logs, app_settings, contact_group_members, contact_groups,
--           contacts, mail_logs, message_templates, provider_settings,
--           quota_snapshots
-- ============================================
