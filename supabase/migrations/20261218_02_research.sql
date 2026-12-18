-- Web research on a lead (2026-12-18): saved so reopening a company is free,
-- and the company's own postings, read by company_key with an index.
alter table public.lead add column if not exists research jsonb;

create index if not exists job_index_company on public.job_index (public.company_key(company));

-- A company's postings, newest first: what "Why them" lists with date and link.
create or replace function public.company_postings(p_key text, p_limit int default 5)
returns table (title text, location text, posted date, url text)
language sql stable security definer set search_path = public as $$
  select j.title, j.location, coalesce(j.posted, j.first_indexed::date),
         case when j.job_key like 'u:%' then substr(j.job_key, 3) end
  from public.job_index j
  where public.company_key(j.company) = p_key
  order by coalesce(j.posted, j.first_indexed::date) desc nulls last
  limit least(greatest(p_limit, 1), 20)
$$;
revoke all on function public.company_postings(text, int) from public, anon;
grant execute on function public.company_postings(text, int) to authenticated, service_role;
