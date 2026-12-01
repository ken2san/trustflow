-- Slice 3 prerequisite: bound the credential list and issuance per (deal, issuer).
-- Plan: .ada/claude-report-321.md (Codex T239 GO with conditions).
--
-- * Issue: at most 5 live grants and 10 issued in the rolling 24 hours per
--   (contract, issuer). Refusals return {status:'limit', kind, retry_at}.
-- * List: every live grant (refused above 50: the old array cannot say it is
--   short), plus the 20 most recently inactive, ordered by when each became
--   inactive, so a grant just revoked never drops out.
-- * The old list RPC keeps its array shape and the same bound, so the deployed
--   Edge function, and any Edge rollback, can only reach a bounded list.
--
-- Errcodes: TF015 list overflow, TF016 existing data over a cap at migration
-- time, TF017 the migrating role or the functions' owner cannot see every row,
-- or the functions would not share one owner. TF005 (require_read_committed)
-- refuses a REPEATABLE READ or SERIALIZABLE migration transaction. (TF010 is
-- taken by the delegated append writer.)
--
-- ROLLBACK: deploy the previous Edge version only. Restoring the old SQL bodies
-- is NOT a rollback route: it reopens the unbounded list and uncapped issuance.
--
-- Must apply in ONE transaction (`supabase db push`, or `psql -1 -f -`). The
-- lock is taken by the first DO block, not a top-level LOCK TABLE (T267).

-- 1. Lock, prove every row is visible, and refuse existing data over a cap.
do $$
declare
  v_now timestamptz;
  v_owner oid;
  v_force boolean;
  v_bypass boolean;
  v_super boolean;
  v_pair record;
begin
  -- The recount below must see rows committed while this waited for the lock,
  -- which only a per-statement snapshot gives (Codex T240): refuse REPEATABLE
  -- READ and SERIALIZABLE before taking it.
  perform public.require_read_committed('migrating the credential caps');
  -- Blocks concurrent issue (insert) and revoke (update) until commit.
  lock table public.entry_agent_credentials in share row exclusive mode;
  v_now := clock_timestamp();

  select c.relowner, c.relforcerowsecurity into v_owner, v_force
    from pg_class c where c.oid = 'public.entry_agent_credentials'::regclass;
  select r.rolbypassrls, r.rolsuper into v_bypass, v_super
    from pg_roles r where r.rolname = current_user;
  -- RLS is on with no policies: a role that neither bypasses RLS nor acts as an
  -- owner without FORCE sees zero rows and no error, which would pass any count.
  if not (coalesce(v_super, false) or coalesce(v_bypass, false)
          or (pg_has_role(current_user, v_owner, 'USAGE') and not v_force)) then
    raise exception 'role % cannot see every entry_agent_credentials row', current_user
      using errcode = 'TF017';
  end if;

  select d.contract_id, d.issuer_id,
         count(*) filter (where d.revoked_at is null and d.expires_at > v_now) as live,
         count(*) filter (where d.created_at > v_now - interval '24 hours') as in_window
    into v_pair
    from public.entry_agent_credentials d
    group by d.contract_id, d.issuer_id
    having count(*) filter (where d.revoked_at is null and d.expires_at > v_now) > 5
        or count(*) filter (where d.created_at > v_now - interval '24 hours') > 10
    limit 1;
  if found then
    raise exception 'a (contract, issuer) pair is over the cap: % live, % in the current 24 h',
      v_pair.live, v_pair.in_window using errcode = 'TF016';
  end if;
end $$;

-- 2. The issuer's own grants on one deal, from one statement: one snapshot and
-- one instant, read inside that statement (Codex T240).
create function public.list_entry_agent_credentials_bounded(p_contract_id uuid, p_issuer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  with t as materialized (select clock_timestamp() as now),
  mine as (
    select d.*, (d.revoked_at is null and d.expires_at > t.now) as live
    from public.entry_agent_credentials d cross join t
    where d.contract_id = p_contract_id and d.issuer_id = p_issuer_id
  ),
  live as (
    select m.*, row_number() over (order by m.created_at, m.id) as n from mine m where m.live
  ),
  inactive as (
    select m.*, row_number() over (
      order by coalesce(m.revoked_at, m.expires_at) desc, m.created_at desc, m.id desc) as n
    from mine m where not m.live
  ),
  shown as (
    select * from live where n <= 50
    union all
    select * from inactive where n <= 20
  )
  select jsonb_build_object(
    'grants', coalesce((select jsonb_agg(jsonb_build_object(
        'id', s.id, 'contract_id', s.contract_id, 'issuer_kind', s.issuer_kind,
        'scopes', s.scopes, 'created_at', s.created_at, 'expires_at', s.expires_at,
        'revoked_at', s.revoked_at) order by s.created_at, s.id) from shown s), '[]'::jsonb),
    'live_count', (select count(*) from live),
    'live_omitted', greatest((select count(*) from live) - 50, 0),
    'inactive_omitted', greatest((select count(*) from inactive) - 20, 0))
  into r;
  return r;
end $$;

-- 3. The old entry point: same signature and array shape, same bound. It
-- refuses rather than return a list it cannot mark as short.
create or replace function public.list_entry_agent_credentials(p_contract_id uuid, p_issuer_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb;
begin
  r := public.list_entry_agent_credentials_bounded(p_contract_id, p_issuer_id);
  if (r->>'live_omitted')::bigint > 0 then
    raise exception 'too many live credentials to list' using errcode = 'TF015';
  end if;
  return r->'grants';
end $$;

-- 4. Issue with the per-(deal, issuer) caps. Lock order and validation are the
-- original's; the one clock reading after the locks now also drives the caps.
create or replace function public.issue_entry_agent_credential(
  p_id uuid, p_contract_id uuid, p_issuer_id uuid, p_issuer_kind text,
  p_secret_hash text, p_scopes text[], p_expires_at timestamptz, p_invite text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.contracts%rowtype;
  u auth.users%rowtype;
  v_invite_hash text := null;
  v_now timestamptz;
  v_live bigint;
  v_window bigint;
  v_retry_at timestamptz;
begin
  perform public.require_read_committed('issuing a credential');
  select * into c from public.contracts where id = p_contract_id for update;
  if not found then return jsonb_build_object('status', 'not_authorized'); end if;
  select * into u from auth.users where id = p_issuer_id for share;
  if not found or u.is_anonymous is distinct from false or u.email_confirmed_at is null then
    return jsonb_build_object('status', 'not_authorized');
  end if;
  v_now := clock_timestamp();
  if p_id is null or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$'
    or p_expires_at is null or not isfinite(p_expires_at) or p_expires_at <= v_now
    or p_expires_at > v_now + interval '30 days'
    or p_scopes is null or cardinality(p_scopes) = 0
    or array_position(p_scopes, null) is not null
    or not (p_scopes <@ array['read','accept','performance.asserted','performance.accepted',
       'performance.rejected','payment.reported','payment.acknowledged','payment.disputed']::text[])
    or cardinality(p_scopes) <> (select count(distinct x) from unnest(p_scopes) as s(x)) then
    return jsonb_build_object('status', 'invalid_grant');
  end if;
  if p_issuer_kind = 'owner_account' then
    if c.earner_user_id is distinct from p_issuer_id or 'accept' = any(p_scopes) then
      return jsonb_build_object('status', 'not_authorized');
    end if;
  elsif p_issuer_kind = 'counterpart_account' then
    if c.earner_user_id = p_issuer_id then return jsonb_build_object('status', 'not_authorized'); end if;
    if c.invite_token_used_at is null then
      if p_invite is null or c.invite_token::text is distinct from p_invite
        or c.invite_token_expires_at is null or c.invite_token_expires_at <= v_now
        or u.email is null or c.invited_hirer_email is null
        or btrim(u.email) = '' or btrim(c.invited_hirer_email) = ''
        or lower(btrim(u.email)) <> lower(btrim(c.invited_hirer_email)) then
        return jsonb_build_object('status', 'not_authorized');
      end if;
      v_invite_hash := encode(pg_catalog.sha256(pg_catalog.convert_to(p_invite, 'UTF8')), 'hex');
    elsif c.counterpart_account_id is distinct from p_issuer_id then
      return jsonb_build_object('status', 'not_authorized');
    end if;
  else
    return jsonb_build_object('status', 'not_authorized');
  end if;

  -- Caps, checked only for an authorized caller, under the contract lock that
  -- serializes every issue on this deal. The window has no upper bound, so a
  -- future-dated row counts; revoked and expired rows count too.
  select count(*) into v_window from public.entry_agent_credentials
    where contract_id = p_contract_id and issuer_id = p_issuer_id
      and created_at > v_now - interval '24 hours';
  if v_window >= 10 then
    -- The count drops below 10 when the row at offset n-10 leaves the window.
    select created_at + interval '24 hours' into v_retry_at from public.entry_agent_credentials
      where contract_id = p_contract_id and issuer_id = p_issuer_id
        and created_at > v_now - interval '24 hours'
      order by created_at, id offset v_window - 10 limit 1;
    return jsonb_build_object('status', 'limit', 'kind', 'window', 'retry_at', v_retry_at);
  end if;
  select count(*) into v_live from public.entry_agent_credentials
    where contract_id = p_contract_id and issuer_id = p_issuer_id
      and revoked_at is null and expires_at > v_now;
  if v_live >= 5 then
    return jsonb_build_object('status', 'limit', 'kind', 'live', 'retry_at', null);
  end if;

  insert into public.entry_agent_credentials
    (id, contract_id, issuer_id, issuer_kind, secret_hash, invite_hash, scopes, created_at, expires_at)
  values (p_id, p_contract_id, p_issuer_id, p_issuer_kind, p_secret_hash, v_invite_hash, p_scopes, v_now, p_expires_at);
  return jsonb_build_object('status','issued', 'id',p_id, 'contract_id',p_contract_id,
    'issuer_id',p_issuer_id, 'issuer_kind',p_issuer_kind, 'scopes',p_scopes, 'expires_at',p_expires_at);
end $$;

create index entry_agent_credentials_pair_created
  on public.entry_agent_credentials (contract_id, issuer_id, created_at);

-- 5. Ownership. CREATE OR REPLACE keeps each old SECURITY DEFINER function's
-- owner, while the new one would belong to whoever runs this migration. The
-- old list runs as its owner and calls the new one, so the new one takes the
-- old owner (Codex T240). ALTER OWNER needs membership in that role: a runner
-- without it fails here and the whole migration aborts. The owner must also
-- see every row of the table, or the bounded list would read zero rows.
do $$
declare
  v_old oid := (select proowner from pg_proc where oid = 'public.list_entry_agent_credentials(uuid,uuid)'::regprocedure);
  v_tab oid;
  v_force boolean;
  v_r pg_roles%rowtype;
begin
  execute format('alter function public.list_entry_agent_credentials_bounded(uuid,uuid) owner to %I',
    (select rolname from pg_roles where oid = v_old));
  select relowner, relforcerowsecurity into v_tab, v_force
    from pg_class where oid = 'public.entry_agent_credentials'::regclass;
  select * into v_r from pg_roles where oid = v_old;
  if not (v_r.rolsuper or v_r.rolbypassrls or (pg_has_role(v_old, v_tab, 'USAGE') and not v_force)) then
    raise exception 'list owner % cannot see every entry_agent_credentials row', v_r.rolname
      using errcode = 'TF017';
  end if;
  if (select proowner from pg_proc where oid = 'public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text)'::regprocedure) <> v_old
    or (select proowner from pg_proc where oid = 'public.list_entry_agent_credentials_bounded(uuid,uuid)'::regprocedure) <> v_old then
    raise exception 'credential functions do not share one owner' using errcode = 'TF017';
  end if;
end $$;

-- 6. Privileges: a new function is executable by PUBLIC until revoked.
revoke all on function public.list_entry_agent_credentials_bounded(uuid,uuid) from public, anon, authenticated;
revoke all on function public.list_entry_agent_credentials(uuid,uuid) from public, anon, authenticated;
revoke all on function public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text) from public, anon, authenticated;
grant execute on function public.list_entry_agent_credentials_bounded(uuid,uuid) to service_role;
grant execute on function public.list_entry_agent_credentials(uuid,uuid) to service_role;
grant execute on function public.issue_entry_agent_credential(uuid,uuid,uuid,text,text,text[],timestamptz,text) to service_role;

-- 7. Self-test: the old list's owner can run what it now calls.
do $$
begin
  if not has_function_privilege(
      (select proowner from pg_proc where oid = 'public.list_entry_agent_credentials(uuid,uuid)'::regprocedure),
      'public.list_entry_agent_credentials_bounded(uuid,uuid)', 'EXECUTE') then
    raise exception 'the old list owner cannot execute the bounded list' using errcode = 'TF017';
  end if;
end $$;
