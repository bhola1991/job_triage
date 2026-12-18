-- The story (2026-12-18): "who to talk to in my city" needs every company with an
-- open role there, not only the ones hiring hard. Small local employers post one
-- or two roles and never re-post, so under the old rule Kolkata had 1 need out of
-- ~19 companies with roles. Hiring hard still says so in the signal.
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
  return done_rows;
end $$;
