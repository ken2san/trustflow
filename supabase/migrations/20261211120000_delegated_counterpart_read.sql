-- Row 12, slice R12-2 (Migration 12a): delegated counterpart read
-- (docs/plans/row12-counterpart-delegated.md, Decisions.md 2026-12-05 OD-1..OD-3).
--
-- Additive only: no existing table, column, trigger, RLS policy or function is
-- altered. Row 5's owner read and Row 11's counterpart accept stay untouched.
--
-- Frozen authority rules enforced under locks:
--   - OD-1 (A): post-accept only (`c.invite_token_used_at IS NOT NULL`).
--   - OD-2 (B): generation cutoff at acceptance (`d.invite_hash IS NULL`);
--     pre-accept grants never authorize post-accept read.
--   - OD-3 (A): post-accept account-ID binding (`c.counterpart_account_id = d.issuer_id`
--     and `d.issuer_id <> c.earner_user_id`) + live verified `auth.users` account;
--     no continuous post-accept email match required.
--   - Guest-accepted deals (`c.counterpart_account_id IS NULL`) are refused.
--
-- Lock order matches Row 11 (`resolve_counterpart_accept_grant`) and serializes
-- with `revoke_entry_agent_credential` (`contracts FOR UPDATE -> grant FOR UPDATE`):
--   contracts FOR UPDATE -> entry_agent_credentials FOR SHARE -> auth.users FOR SHARE,
--   then ONE `clock_timestamp()` sample after all locks are held.

create function private.resolve_counterpart_read_grant(
  p_contract_id uuid, p_credential_id uuid, p_secret_hash text
) returns table (status text, issuer_id uuid, now timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  c public.contracts%rowtype;
  d public.entry_agent_credentials%rowtype;
  u auth.users%rowtype;
  v_now timestamptz;
begin
  perform public.require_read_committed('resolving a delegated counterpart read');
  if p_contract_id is null or p_credential_id is null
     or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    return query select 'malformed'::text, null::uuid, null::timestamptz;
    return;
  end if;

  select * into c from public.contracts k where k.id = p_contract_id for update;
  if not found then
    return query select 'grant_unknown'::text, null::uuid, null::timestamptz;
    return;
  end if;
  select * into d from public.entry_agent_credentials g
    where g.id = p_credential_id and g.contract_id = c.id for share;
  if d.id is not null then
    select * into u from auth.users au where au.id = d.issuer_id for share;
  end if;
  v_now := pg_catalog.clock_timestamp();

  status := case
    when d.id is null or d.contract_id is distinct from c.id        then 'grant_unknown'
    when d.secret_hash is distinct from p_secret_hash               then 'secret_mismatch'
    when d.issuer_kind is distinct from 'counterpart_account'       then 'issuer_kind'
    when d.issuer_id is not distinct from c.earner_user_id          then 'issuer_is_owner'
    when c.invite_token_used_at is null                             then 'not_accepted'
    when c.counterpart_account_id is null
      or c.counterpart_account_id is distinct from d.issuer_id      then 'account_bound'
    when d.invite_hash is not null                                  then 'invite_generation'
    when d.revoked_at is not null                                   then 'revoked'
    when d.expires_at is null or d.expires_at <= v_now              then 'expired'
    when ('read' = any(d.scopes)) is distinct from true             then 'scope'
    when u.id is null or u.is_anonymous is distinct from false
      or u.email_confirmed_at is null or u.deleted_at is not null
      or (u.banned_until is not null and u.banned_until > v_now)    then 'account'
    else 'ok'
  end;
  if status = 'ok' then issuer_id := d.issuer_id; end if;
  now := v_now;
  return next;
end $$;
revoke all on function private.resolve_counterpart_read_grant(uuid, uuid, text)
  from public, anon, authenticated, service_role;

-- Payload projection for counterpart read: identical allowlist and value
-- checks as `private.owner_read_payload`, additionally admitting
-- `_actor_role = 'counterpart_account'` so counterpart v5 rows are carried
-- verbatim rather than withheld.
create function private.counterpart_read_payload(p_type text, p_payload jsonb, out payload jsonb, out withheld text[])
language plpgsql immutable set search_path = '' as $$
declare
  v_keys jsonb := coalesce(private.owner_read_statement_keys() -> p_type, '[]'::jsonb);
  x record;
  v_ok boolean;
begin
  payload := '{}'::jsonb;
  withheld := '{}';
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then return; end if;
  for x in select * from jsonb_each(p_payload) loop
    v_ok := null;
    if left(x.key, 1) <> '_' then
      if v_keys ? x.key then v_ok := private.owner_read_value_ok(x.key, x.value); end if;
    elsif x.key = '_actor_role' then
      v_ok := x.value in ('"earner"'::jsonb, '"guest_hirer"'::jsonb, '"counterpart_account"'::jsonb);
    elsif x.key in ('_role_in_agreement', '_auth_method', '_claimed_identity_verified') then
      v_ok := private.owner_read_value_ok(x.key, x.value);
    elsif x.key = '_authentication' then
      v_ok := private.owner_read_authentication_ok(x.value);
    elsif x.key = '_agreement' and p_type = 'dod.consent_recorded' then
      v_ok := private.owner_read_snapshot_ok(x.value);
    end if;
    if v_ok then
      payload := payload || jsonb_build_object(x.key, x.value);
    elsif not v_ok then
      withheld := withheld || ('payload.' || x.key);
    end if;
  end loop;
end $$;
revoke all on function private.counterpart_read_payload(text, jsonb)
  from public, anon, authenticated, service_role;

-- Authoritative delegated counterpart read (service_role only).
-- Returns `{status}` alone on any refusal: no contract, event or boundary
-- data precedes or follows a failed authorization.
-- Unlocked `v5_grant_precheck` is an admission optimization only; every
-- authoritative decision is made inside `resolve_counterpart_read_grant`
-- under locks before projection.
create function public.read_delegated_counterpart_deal(
  p_contract_id uuid, p_credential_id uuid, p_secret_hash text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_cap_events constant int := 500;
  v_cap_bytes constant bigint := 1048576;
  v_status text;
  v_now timestamptz;
  v_contract jsonb;
  v_events jsonb;
  v_total bigint;
  v_returned bigint;
  v_bytes bigint;
  v_tail jsonb;
  v_anchor_id uuid;
  v_anchor_rn bigint;
  v_acceptances bigint;
begin
  perform public.require_read_committed('reading a deal under a delegated counterpart grant');
  v_status := private.v5_grant_precheck(p_contract_id, p_credential_id, p_secret_hash);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  select r.status, r.now into v_status, v_now
    from private.resolve_counterpart_read_grant(p_contract_id, p_credential_id, p_secret_hash) r;
  if v_status is distinct from 'ok' then
    return jsonb_build_object('status', coalesce(v_status, 'grant_unknown'));
  end if;

  -- The contract row is held FOR UPDATE by this transaction.
  -- Projection carries agreement-snapshot fields + id/state only: no contact
  -- addresses, invite token, guest-access token, payment-provider or account IDs.
  select jsonb_build_object(
      'id', k.id, 'state', k.state, 'project_name', k.project_name, 'dod', k.dod,
      'amount_minor', k.amount_minor, 'amount_jpy', k.amount_jpy, 'currency', k.currency,
      'deadline', k.deadline, 'performed_by', k.performed_by,
      'earner_display_name', k.earner_display_name)
    into v_contract
    from public.contracts k where k.id = p_contract_id;

  with base as (
    select e.id, e.type, row_number() over (order by e.created_at, e.id) as rn
      from public.events e
     where e.contract_id = p_contract_id::text
  ), projected as (
    select b.rn, e.id, e.event_hash,
      jsonb_build_object(
        'id', e.id, 'type', e.type, 'contract_id', e.contract_id,
        'dod_hash', e.dod_hash, 'created_at', e.created_at, 'prev_event_hash', e.prev_event_hash,
        'payload_hash', e.payload_hash, 'agreement_hash', e.agreement_hash,
        'hash_version', e.hash_version, 'credential_id', e.credential_id,
        'issuer_kind', e.issuer_kind, 'event_hash', e.event_hash,
        'timestamp_token_present', e.tsa_token is not null,
        'payload', p.payload,
        'canonical_inputs_complete', a.ok,
        'withheld', to_jsonb(array(select w from unnest(
            case when a.ok then '{}'::text[] else array['actor_id'] end || p.withheld) w order by w collate "C")))
      || case when a.ok then jsonb_build_object('actor_id', e.actor_id) else '{}'::jsonb end as j
      from base b
      join public.events e on e.id = b.id
      cross join lateral private.counterpart_read_payload(e.type, e.payload) p
      cross join lateral (select coalesce(e.actor_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false) as ok) a
     where b.rn <= v_cap_events
  ), sized as (
    select s.*, sum(octet_length(s.j::text) + 2) over (order by s.rn) as cum from projected s
  ), kept as (
    select * from sized where cum <= v_cap_bytes
  ), first_acceptance as (
    select b.id, b.rn from base b where b.type = 'dod.consent_recorded' order by b.rn limit 1
  )
  select
    (select coalesce(jsonb_agg(k.j order by k.rn), '[]'::jsonb) from kept k),
    (select count(*) from base),
    (select count(*) from kept),
    (select coalesce(max(k.cum), 2) from kept k),
    (select jsonb_build_object('id', k.id, 'event_hash', k.event_hash) from kept k order by k.rn desc limit 1),
    (select f.id from first_acceptance f),
    (select f.rn from first_acceptance f),
    (select count(*) from base b where b.type = 'dod.consent_recorded')
  into v_events, v_total, v_returned, v_bytes, v_tail, v_anchor_id, v_anchor_rn, v_acceptances;

  return jsonb_build_object(
    'status', 'ok',
    'authorized_at', v_now,
    'contract', v_contract,
    'events', v_events,
    'read_boundary', jsonb_build_object(
      'order', 'created_at,id',
      'total_count', v_total,
      'returned_count', v_returned,
      'returned_bytes', v_bytes,
      'truncated', v_returned < v_total,
      'cap_events', v_cap_events,
      'cap_bytes', v_cap_bytes,
      'tail', v_tail,
      'acceptance_count', v_acceptances,
      'acceptance_anchor', case when v_anchor_id is null then null else jsonb_build_object(
        'event_id', v_anchor_id, 'sequence', v_anchor_rn - 1, 'in_prefix', v_anchor_rn <= v_returned) end));
end $$;
revoke all on function public.read_delegated_counterpart_deal(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.read_delegated_counterpart_deal(uuid, uuid, text) to service_role;

-- Apply-time self-test. A failure raises TF951..TF952, uncaught, so a one-batch
-- apply rolls the whole migration back.
do $$
declare
  r text;
  f text;
  v_rpc constant text := 'public.read_delegated_counterpart_deal(uuid,uuid,text)';
  v_private constant text[] := array[
    'private.resolve_counterpart_read_grant(uuid,uuid,text)',
    'private.counterpart_read_payload(text,jsonb)'
  ];
begin
  foreach r in array array['anon', 'authenticated', 'public'] loop
    if has_function_privilege(r, v_rpc, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % may execute the counterpart read RPC', r using errcode = 'TF951';
    end if;
  end loop;
  if not has_function_privilege('service_role', v_rpc, 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: service_role cannot execute the counterpart read RPC' using errcode = 'TF951';
  end if;
  foreach f in array v_private loop
    foreach r in array array['anon', 'authenticated', 'service_role', 'public'] loop
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'SELF-TEST FAILED: % may execute %', r, f using errcode = 'TF951';
      end if;
    end loop;
  end loop;
  if exists (select 1 from pg_proc p where p.oid in (v_rpc::regprocedure, v_private[1]::regprocedure)
             and (not p.prosecdef or not ('search_path=""' = any(coalesce(p.proconfig, '{}'))))) then
    raise exception 'SELF-TEST FAILED: a counterpart read function is not SECURITY DEFINER with an empty search_path'
      using errcode = 'TF952';
  end if;
  if exists (select 1 from pg_proc p where p.oid = v_private[2]::regprocedure
             and not ('search_path=""' = any(coalesce(p.proconfig, '{}')))) then
    raise exception 'SELF-TEST FAILED: counterpart_read_payload has a non-empty search_path' using errcode = 'TF952';
  end if;
end
$$;
