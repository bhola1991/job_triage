-- prune_index also forgets postings no crawl has refreshed in 7 days. See schema.sql.
create or replace function public.prune_index(p_days integer default 30)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_index integer; v_checks integer; v_stale integer; v_orphan integer;
begin
  with gone as (
    select c.job_key
      from public.job_checks c
     where c.closed_on is not null
       and c.closed_on < current_date - greatest(p_days, 7)
       and not exists (select 1 from public.jobs j where j.job_key = c.job_key)
  ),
  di as (delete from public.job_index  i using gone g where i.job_key = g.job_key returning 1),
  dc as (delete from public.job_checks c using gone g where c.job_key = g.job_key returning 1)
  select (select count(*) from di), (select count(*) from dc) into v_index, v_checks;

  -- Gone without a closure. Most sources (every API, most boards) never get a
  -- job_checks row, so the rule above never reaches them, and by 2026-12-14
  -- they had piled up to 225k rows and 1.3 GB. push-index stamps updated_at on
  -- every row each run, so a week without one means the source stopped listing
  -- it. Seven days, not three, so one missed crawl night deletes nothing live.
  -- Same exemption: a posting someone is tracking is never pruned.
  delete from public.job_index i
   where i.updated_at < now() - interval '7 days'
     and not exists (select 1 from public.jobs j where j.job_key = i.job_key);
  get diagnostics v_stale = row_count;
  delete from public.job_checks c
   where not exists (select 1 from public.job_index i where i.job_key = c.job_key)
     and not exists (select 1 from public.jobs j where j.job_key = c.job_key);
  get diagnostics v_orphan = row_count;

  return jsonb_build_object('index_deleted', v_index + v_stale, 'checks_deleted', v_checks + v_orphan,
                            'stale_deleted', v_stale, 'older_than_days', greatest(p_days, 7));
end $$;

revoke all on function public.prune_index(integer) from public, anon, authenticated;
grant execute on function public.prune_index(integer) to service_role;
