-- Install once on a single control database. Worker logins are distinct per
-- region. Only the controller owns this schema and can advance the epoch.
begin;
create schema writer_guard;
revoke all on schema writer_guard from public;
create table writer_guard.sites (
  site text primary key check (site <> ''),
  owner_login name not null,
  epoch bigint not null default 1 check (epoch > 0),
  draining boolean not null default false,
  native_only boolean not null default true
);
create table writer_guard.members (
  site text references writer_guard.sites,
  login name not null,
  primary key (site, login)
);
create table writer_guard.claims (
  site text not null references writer_guard.sites,
  kind text not null check (kind in ('request','job')),
  job_name text not null,
  request_key text not null check (length(request_key) between 1 and 256),
  payload_hash text not null check (payload_hash ~ '^[a-f0-9]{64}$'),
  ticket uuid not null unique default gen_random_uuid(),
  epoch bigint not null,
  admitted_by name not null default session_user,
  process_ticket uuid references writer_guard.claims(ticket),
  started_at timestamptz not null default clock_timestamp(),
  receipt text check (length(receipt) between 1 and 256),
  primary key (site,kind,job_name,request_key),
  check ((kind='request' and job_name='') or (kind='job' and length(job_name) between 1 and 128))
);
create unique index one_job on writer_guard.claims(site,job_name)
  where kind='job' and receipt is null;
create index pending on writer_guard.claims(site) where receipt is null;
create table writer_guard.transfers (
  site text references writer_guard.sites,
  epoch bigint not null,
  previous_login name not null,
  next_login name not null,
  proof text not null unique check(proof ~ '^[a-f0-9]{64}$'),
  transferred_at timestamptz not null default clock_timestamp(),
  primary key(site,epoch)
);
create index open_children on writer_guard.claims(process_ticket) where receipt is null;
-- The controller assigns one slot per runtime. Only one background owner per site.
create table writer_guard.slots (
 site text references writer_guard.sites,
 login name not null,
 region_owner name not null,
 slot text not null check (slot ~ '^native-(owner|http-[a-z0-9-]{1,64})$'),
 primary key(site,login)
);
-- Keys must include the customer's stable billing namespace. Never expire an
-- ambiguous claim: a crash after dispatch requires reconciliation.
create function writer_guard.admit(s text, e bigint, job text, k text, digest text, parent uuid)
returns uuid language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
declare strict_site boolean; assigned text; t uuid; prior text; category text := case when job='' then 'request' else 'job' end;
begin
 select native_only into strict_site from writer_guard.sites where site=s and (owner_login=session_user or (native_only and exists(
 select from writer_guard.slots x where x.site=s and x.login=session_user and x.region_owner=owner_login))) and epoch=e and not draining for share;
 if not found then raise exception 'writer fenced'; end if;
 if strict_site or parent is not null then
  select slot into assigned from writer_guard.slots where site=s and login=session_user for share;
  if not found then raise exception 'unregistered runtime'; end if;
  if parent is null then
   if job is distinct from assigned then raise exception 'process ticket required'; end if;
  else
   if job is distinct from '' then raise exception 'request required'; end if;
   perform 1 from writer_guard.claims where ticket=parent and site=s and epoch=e
    and admitted_by=session_user and kind='job' and job_name=assigned and receipt is null for share;
   if not found then raise exception 'inactive process'; end if;
  end if;
 end if;
 insert into writer_guard.claims(site,epoch,kind,job_name,request_key,payload_hash,process_ticket)
 values(s,e,category,job,k,digest,parent)
 on conflict(site,kind,job_name,request_key) do nothing returning ticket into t;
 if t is null then
  select payload_hash into prior from writer_guard.claims where site=s and kind=category and job_name=job and request_key=k;
  if prior is distinct from digest then raise exception 'different payload'; end if;
 end if;
 return t;
end $$;
create function writer_guard.admit(s text,e bigint,job text,k text,digest text)
returns uuid language sql security definer set search_path=pg_catalog,pg_temp as $$
 select writer_guard.admit(s,e,job,k,digest,null::uuid)
$$;
create function writer_guard.finish(s text,e bigint,t uuid,r text)
returns void language plpgsql security definer set search_path=pg_catalog,pg_temp as $$
begin
 perform 1 from writer_guard.sites where site=s and (owner_login=session_user or (native_only and exists(
 select from writer_guard.slots x where x.site=s and x.login=session_user and x.region_owner=owner_login))) and epoch=e for share;
 if not found or r is null then raise exception 'invalid completion'; end if;
 perform 1 from writer_guard.claims where site=s and epoch=e and ticket=t and admitted_by=session_user for update;
 if not found then raise exception 'invalid receipt'; end if;
 if exists(select from writer_guard.claims where process_ticket=t and receipt is null) then
  raise exception 'requests pending';
 end if;
 update writer_guard.claims set receipt=r where site=s and epoch=e and ticket=t and (receipt is null or receipt=r);
 if not found then raise exception 'invalid receipt'; end if;
end $$;
-- Commit drain before waiting on pending claims. A separate controller must
-- verify database fencing, ledger parity and replication before handover.
create function writer_guard.drain(s text,e bigint) returns void language plpgsql as $$
begin
 update writer_guard.sites set draining=true where site=s and epoch=e;
 if not found then raise exception 'stale drain'; end if;
end $$;
create function writer_guard.handover(s text,e bigint,dest name,proof_hash text)
returns bigint language plpgsql as $$
declare old_login name;
begin
 if current_setting('transaction_isolation') <> 'read committed' then raise exception 'fresh snapshot required';end if;
 select owner_login into strict old_login from writer_guard.sites where site=s and epoch=e and draining for update;
 if not exists(select from writer_guard.members where site=s and login=dest)
    or exists(select from writer_guard.claims where site=s and receipt is null)
 then raise exception 'unsafe transfer'; end if;
 insert into writer_guard.transfers(site,epoch,previous_login,next_login,proof) values(s,e,old_login,dest,proof_hash);
 update writer_guard.sites set owner_login=dest,epoch=e+1,draining=false where site=s;
 return e+1;
end $$;
revoke all on all functions in schema writer_guard from public;
commit;
