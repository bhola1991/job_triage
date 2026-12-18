-- Market signals (2026-12-18): news events, read once a night for everyone by
-- the edge function's signal_refresh (src/signals.mjs). Shared like job_index:
-- anyone signed in reads, only the service role writes. An article with no
-- event is kept as event 'none' so it is not sent to the model again.
create table if not exists public.signal (
  url         text primary key,
  title       text not null,
  source      text,
  published   date,
  company     text,
  company_key text generated always as (public.company_key(coalesce(company, ''))) stored,
  sector      text,
  city        text,
  event       text not null,
  summary     text,
  feed        text,
  created_at  timestamptz not null default now()
);
create index if not exists signal_recent  on public.signal (published desc) where event <> 'none';
create index if not exists signal_by_company on public.signal (company_key) where event <> 'none';
alter table public.signal enable row level security;
drop policy if exists "shared: select" on public.signal;
create policy "shared: select" on public.signal for select to authenticated using (true);

-- The latest positive event per company in the last 30 days: what makes a
-- company a need when no job board has it, and where it is.
create or replace view public.signal_company as
select distinct on (company_key) company_key, company, sector, city, event, summary, title, url, published
from public.signal
where event not in ('none', 'layoff') and company_key <> '' and published >= current_date - 30
order by company_key, published desc;
grant select on public.signal_company to authenticated;

-- refresh_needs, plus: a company in the news gets a need of its own (the
-- headline and its link), and one that already has a job-board need keeps it.
create or replace function public.refresh_needs(burst int default 3) returns int
language plpgsql security definer set search_path = public as $$
declare done_rows int;
begin
  insert into organisation (company_key)
  select s.company_key from company_stats s
   where not s.is_agency and (s.new_7d >= burst or s.repeat_titles > 0 or s.open_roles > 0)
  on conflict (company_key) do nothing;
  insert into need (org_id, signal, seen_at)
  select o.id, concat_ws('; ',
           case when s.new_7d >= burst then s.new_7d || ' new roles this week' end,
           case when s.repeat_titles > 0 then 'posted more than once: ' || array_to_string(s.repeated[1:3], ', ') end,
           case when s.new_7d < burst and s.repeat_titles = 0 then s.open_roles || ' open role' || case when s.open_roles > 1 then 's' else '' end end),
         now()
  from company_stats s join organisation o on o.company_key = s.company_key
  where not s.is_agency and (s.new_7d >= burst or s.repeat_titles > 0 or s.open_roles > 0)
  on conflict (org_id) where owner_person_id is null
  do update set signal = excluded.signal, seen_at = excluded.seen_at;
  get diagnostics done_rows = row_count;
  insert into organisation (company_key) select company_key from signal_company on conflict (company_key) do nothing;
  insert into need (org_id, signal, source_url, seen_at)
  select o.id, c.summary || ' (' || to_char(c.published, 'DD Mon') || ')', c.url, now()
  from signal_company c join organisation o on o.company_key = c.company_key
  on conflict (org_id) where owner_person_id is null do nothing;
  return done_rows;
end $$;
revoke all on function public.refresh_needs(int) from public, anon, authenticated;
grant execute on function public.refresh_needs(int) to service_role;

-- Which search found a lead: the list is the latest search, not every lead
-- ever found (a sector or a new place showed the old ten again).
alter table public.lead add column if not exists found_at timestamptz not null default now();
