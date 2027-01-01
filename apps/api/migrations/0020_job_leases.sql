-- A worker holds a job on a lease that it keeps renewing. When the lease has run out, its worker is taken for lost, and
-- any worker may claim the job again. Each claim gets a new token, and every write of a worker requires it.
alter table jobs
  drop constraint jobs_status_check,
  add constraint jobs_status_check check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  add column attempts integer not null default 0 check (attempts >= 0),
  add column run_after timestamptz not null default now(),
  add column lease_token uuid,
  add column lease_expires_at timestamptz;

drop function app.claim_job();
drop policy job_claiming on jobs;
-- See 0005_investigations.sql for what this policy and `job_lookup` allow the owner.
create policy job_claiming on jobs for update to opspilot_migrator
  using (status in ('queued', 'running')) with check (status = 'running');

-- Until now, a job whose worker was lost stayed `running` forever. These are claimed again.
update jobs set lease_token = gen_random_uuid(), lease_expires_at = now(), attempts = 1 where status = 'running';

alter table jobs
  add check ((status = 'running') = (lease_token is not null)),
  add check ((lease_token is null) = (lease_expires_at is null));

drop index jobs_created_at_id_idx;
create index on jobs (created_at, id) where status in ('queued', 'running');
create index on jobs (organization_id) where status = 'running';

grant update (attempts, run_after, lease_token, lease_expires_at) on jobs to opspilot_worker;

create function app.claim_job()
  returns table (organization_id uuid, investigation_id uuid, lease_token uuid, attempt integer)
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
as $$
declare
  picked uuid;
begin
  -- One claim after the other. Two at once could both count one running job, and then start a third.
  perform pg_advisory_xact_lock(7301003);
  -- Not now(), which is when the wait for the lock began.
  select j.id into picked from public.jobs j
    where ((j.status = 'queued' and j.run_after <= clock_timestamp())
        or (j.status = 'running' and j.lease_expires_at <= clock_timestamp()))
      and (select count(*) from public.jobs r
           where r.organization_id = j.organization_id and r.status = 'running'
             and r.lease_expires_at > clock_timestamp()) < 2
    order by j.created_at, j.id limit 1 for update of j skip locked;
  return query
    update public.jobs j
    set status = 'running', started_at = coalesce(j.started_at, clock_timestamp()), attempts = j.attempts + 1,
      lease_token = gen_random_uuid(),
      -- The same length as in apps/ai-engine/app/job.py, which renews it.
      lease_expires_at = clock_timestamp() + interval '60 seconds'
    where j.id = picked
    returning j.organization_id, j.investigation_id, j.lease_token, j.attempts;
end
$$;
revoke execute on function app.claim_job() from public;
grant execute on function app.claim_job() to opspilot_worker;

-- Ends an unfinished investigation of the current organization, and its job. Returns the status from before, or null if
-- there is no such investigation. The API may not change either table itself.
create function app.cancel_investigation(id uuid) returns text
  language plpgsql volatile security definer set search_path = pg_catalog, pg_temp
as $$
declare
  earlier text;
begin
  -- Locked before the job, as the worker does. What is being saved at this moment is waited for.
  select v.status into earlier from public.investigations v
    where v.organization_id = app.current_org_id() and v.id = cancel_investigation.id for update;
  if earlier in ('queued', 'running') then
    update public.investigations v set status = 'cancelled', error_code = null, finished_at = now()
      where v.organization_id = app.current_org_id() and v.id = cancel_investigation.id;
    update public.jobs j
      set status = 'cancelled', finished_at = now(), lease_token = null, lease_expires_at = null
      where j.organization_id = app.current_org_id() and j.investigation_id = cancel_investigation.id;
  end if;
  return earlier;
end
$$;
revoke execute on function app.cancel_investigation(uuid) from public;
grant execute on function app.cancel_investigation(uuid) to opspilot_api;
