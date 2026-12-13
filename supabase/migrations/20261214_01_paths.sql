-- Paths to people (2026-12-14). See src/paths.mjs for the logic, schema.sql for the copy.
-- Who the seeker knows (person, link), where people work (organisation,
-- affiliation), who is hiring (need), and the work of reaching them: the best
-- chain of people to each need (lead, path_step), the next thing to do
-- (task), what the seeker wrote (message) and what came of it (log_entry).
--
-- The seeker writes every message; nothing here or in the app generates one.
--
-- Ownership: person.seeker_id, link.seeker_id and lead.seeker_id say whose a
-- row is; affiliation hangs off person, path_step/task off lead, message and
-- log_entry off task. A person with no seeker_id, every organisation and every
-- need are shared facts: readable by any signed-in user, written only by the
-- service role (the edge function). The seeker's own person row has id = their
-- auth uid, so "me" in a path is auth.uid().

create table if not exists public.person (
  id        uuid primary key default gen_random_uuid(),
  seeker_id uuid references auth.users(id) on delete cascade,   -- null = shared
  name      text not null check (char_length(name) between 1 and 200),
  handles   jsonb not null default '{}' check (pg_column_size(handles) < 4000)  -- {key, emails[], linkedin, title}
);
create unique index if not exists person_key on public.person (seeker_id, (handles->>'key'));

create table if not exists public.organisation (
  id          uuid primary key default gen_random_uuid(),
  company_key text not null unique,     -- public.company_key(name)
  kind        text not null default 'company' check (kind in ('company','agency'))
);

create table if not exists public.affiliation (
  person_id uuid not null references public.person(id) on delete cascade,
  org_id    uuid not null references public.organisation(id) on delete cascade,
  role      text,
  source    text,                       -- linkedin | google | ...
  primary key (person_id, org_id)
);

create table if not exists public.link (
  id           uuid primary key default gen_random_uuid(),
  seeker_id    uuid not null references auth.users(id) on delete cascade,
  from_person  uuid not null references public.person(id) on delete cascade,
  to_person    uuid not null references public.person(id) on delete cascade,
  kind         text not null,           -- linkedin | google | reached | ...
  -- No state column: a link exists only for a real tie, and its state is read
  -- off strength (warm >= 0.6, else weak). 'missing' = no link at all.
  strength     real check (strength > 0 and strength <= 1),  -- base; linkStrength() decays it, never to 0
  last_contact timestamptz,
  unique (seeker_id, from_person, to_person)
);

create table if not exists public.need (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organisation(id) on delete cascade,
  owner_person_id uuid references public.person(id) on delete set null,
  signal          text not null,
  source_url      text,
  seen_at         timestamptz not null default now()
);
-- One company_stats-derived need per organisation, refreshed in place.
create unique index if not exists need_from_stats on public.need (org_id) where owner_person_id is null;

create table if not exists public.lead (
  id            uuid primary key default gen_random_uuid(),
  seeker_id     uuid not null references auth.users(id) on delete cascade,
  need_id       uuid not null references public.need(id) on delete cascade,
  fit           real not null default 0,
  path_strength real not null default 0.05,
  cold          boolean not null default true,
  unique (seeker_id, need_id)
);

create table if not exists public.path_step (
  lead_id  uuid not null references public.lead(id) on delete cascade,
  position int  not null check (position >= 0),
  link_id  uuid references public.link(id) on delete set null,   -- null <=> state 'missing'
  state    text not null check (state in ('missing','weak','warm')),
  primary key (lead_id, position)
);

-- A task points at its step by (lead_id, position) WITHOUT a foreign key to
-- path_step: recomputing a path replaces its steps, and that must never take
-- the seeker's messages with it.
create table if not exists public.task (
  id       uuid primary key default gen_random_uuid(),
  lead_id  uuid not null references public.lead(id) on delete cascade,
  position int  not null,
  kind     text not null check (kind in ('engage','soft_ask','intro_ask')),
  channel  text,
  status   text not null default 'open' check (status in ('open','sent','done'))
);

create table if not exists public.message (
  id           uuid primary key default gen_random_uuid(),
  task_id      uuid not null references public.task(id) on delete cascade,
  to_person_id uuid references public.person(id) on delete set null,
  channel      text,
  body         text not null check (char_length(body) between 1 and 10000),  -- written by the seeker
  sent_at      timestamptz not null default now(),
  replied      boolean not null default false
);

create table if not exists public.log_entry (
  id      uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.task(id) on delete cascade,
  tldr    text not null check (char_length(tldr) between 1 and 2000),
  outcome text not null check (outcome in ('replied','no_reply','not_now')),
  at      timestamptz not null default now()
);

-- RLS: a seeker reads and writes only their own rows. One `for all` policy per
-- table is the same four policies schema.sql writes out for user_state.
alter table public.person       enable row level security;
alter table public.organisation enable row level security;
alter table public.affiliation  enable row level security;
alter table public.link         enable row level security;
alter table public.need         enable row level security;
alter table public.lead         enable row level security;
alter table public.path_step    enable row level security;
alter table public.task         enable row level security;
alter table public.message      enable row level security;
alter table public.log_entry    enable row level security;

drop policy if exists "own rows" on public.person;
create policy "own rows" on public.person for all to authenticated
  using (seeker_id = auth.uid()) with check (seeker_id = auth.uid());
drop policy if exists "shared: select" on public.person;
create policy "shared: select" on public.person for select to authenticated using (seeker_id is null);

drop policy if exists "shared: select" on public.organisation;
create policy "shared: select" on public.organisation for select to authenticated using (true);
drop policy if exists "shared: select" on public.need;
create policy "shared: select" on public.need for select to authenticated using (true);

drop policy if exists "own rows" on public.affiliation;
create policy "own rows" on public.affiliation for all to authenticated
  using (exists (select 1 from public.person p where p.id = person_id and p.seeker_id = auth.uid()))
  with check (exists (select 1 from public.person p where p.id = person_id and p.seeker_id = auth.uid()));
drop policy if exists "shared: select" on public.affiliation;
create policy "shared: select" on public.affiliation for select to authenticated
  using (exists (select 1 from public.person p where p.id = person_id and p.seeker_id is null));

-- A link's two ends must be people the seeker can see, or it could point into
-- another seeker's private contacts.
drop policy if exists "own rows" on public.link;
create policy "own rows" on public.link for all to authenticated
  using (seeker_id = auth.uid())
  with check (seeker_id = auth.uid()
    and exists (select 1 from public.person p where p.id = from_person and (p.seeker_id = auth.uid() or p.seeker_id is null))
    and exists (select 1 from public.person p where p.id = to_person   and (p.seeker_id = auth.uid() or p.seeker_id is null)));

drop policy if exists "own rows" on public.lead;
create policy "own rows" on public.lead for all to authenticated
  using (seeker_id = auth.uid()) with check (seeker_id = auth.uid());

drop policy if exists "own rows" on public.path_step;
create policy "own rows" on public.path_step for all to authenticated
  using (exists (select 1 from public.lead l where l.id = lead_id and l.seeker_id = auth.uid()))
  with check (exists (select 1 from public.lead l where l.id = lead_id and l.seeker_id = auth.uid())
    and (link_id is null or exists (select 1 from public.link k where k.id = link_id and k.seeker_id = auth.uid())));

drop policy if exists "own rows" on public.task;
create policy "own rows" on public.task for all to authenticated
  using (exists (select 1 from public.lead l where l.id = lead_id and l.seeker_id = auth.uid()))
  with check (exists (select 1 from public.lead l where l.id = lead_id and l.seeker_id = auth.uid()));

drop policy if exists "own rows" on public.message;
create policy "own rows" on public.message for all to authenticated
  using (exists (select 1 from public.task t join public.lead l on l.id = t.lead_id where t.id = task_id and l.seeker_id = auth.uid()))
  with check (exists (select 1 from public.task t join public.lead l on l.id = t.lead_id where t.id = task_id and l.seeker_id = auth.uid())
    and (to_person_id is null or exists (select 1 from public.person p where p.id = to_person_id and p.seeker_id = auth.uid())));

drop policy if exists "own rows" on public.log_entry;
create policy "own rows" on public.log_entry for all to authenticated
  using (exists (select 1 from public.task t join public.lead l on l.id = t.lead_id where t.id = task_id and l.seeker_id = auth.uid()))
  with check (exists (select 1 from public.task t join public.lead l on l.id = t.lead_id where t.id = task_id and l.seeker_id = auth.uid()));

-- Organisations for a list of company names, made if missing. Service role
-- only: organisation is shared, and the edge function is its one writer.
create or replace function public.orgs_for(names text[]) returns table (name text, id uuid)
language sql volatile security definer set search_path = public as $$
  with n as (select distinct x, company_key(x) ck from unnest(names[1:5000]) x
             where length(company_key(x)) >= 2),
  ins as (insert into organisation (company_key, kind)
          select distinct ck, case when exists (select 1 from company_stats s where s.company_key = n.ck and s.is_agency) then 'agency' else 'company' end
          from n on conflict (company_key) do nothing returning id, company_key)
  select x, coalesce(ins.id, o.id) from n
  left join ins on ins.company_key = n.ck left join organisation o on o.company_key = n.ck
$$;
revoke all on function public.orgs_for(text[]) from public, anon, authenticated;
grant execute on function public.orgs_for(text[]) to service_role;

-- company_stats -> need. A need is a company hiring now: a burst of new roles
-- this week, or the same title posted more than once. Agencies are not needs
-- (a middleman, not the employer). Upserted in place, never deleted: a lead
-- and the seeker's messages hang off it. seen_at says how fresh it is.
create or replace function public.refresh_needs(burst int default 3) returns int
language plpgsql security definer set search_path = public as $$
declare done_rows int;
begin
  insert into organisation (company_key)
  select s.company_key from company_stats s
   where not s.is_agency and (s.new_7d >= burst or s.repeat_titles > 0)
  on conflict (company_key) do nothing;
  insert into need (org_id, signal, seen_at)
  select o.id, concat_ws('; ',
           case when s.new_7d >= burst then s.new_7d || ' new roles this week' end,
           case when s.repeat_titles > 0 then 'posted more than once: ' || array_to_string(s.repeated[1:3], ', ') end),
         now()
  from company_stats s join organisation o on o.company_key = s.company_key
  where not s.is_agency and (s.new_7d >= burst or s.repeat_titles > 0)
  on conflict (org_id) where owner_person_id is null
  do update set signal = excluded.signal, seen_at = excluded.seen_at;
  get diagnostics done_rows = row_count;
  return done_rows;
end $$;
revoke all on function public.refresh_needs(int) from public, anon, authenticated;
grant execute on function public.refresh_needs(int) to service_role;

-- "Delete everything in my account" reaches the new tables too. person and
-- link and lead cascade the rest (affiliation, path_step, task, message, log_entry).
create or replace function public.delete_my_data()
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then
    raise exception 'not signed in';
  end if;
  delete from public.jobs       where user_id = auth.uid();
  delete from public.profiles   where user_id = auth.uid();
  delete from public.user_state where user_id = auth.uid();
  delete from public.activity   where user_id = auth.uid();
  delete from public.lead       where seeker_id = auth.uid();
  delete from public.link       where seeker_id = auth.uid();
  delete from public.person     where seeker_id = auth.uid();
end $$;
revoke all on function public.delete_my_data() from public, anon;
grant execute on function public.delete_my_data() to authenticated;
