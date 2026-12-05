-- Row 12, slice R12-4 (Migration 12b): delegated counterpart append
-- (docs/plans/row12-counterpart-delegated.md, Decisions.md 2026-12-05 OD-1..OD-6).
--
-- Additive only: no existing table, column, trigger, RLS policy or function is
-- altered. Row 4's owner append (`append_delegated_event`), Row 5's owner read,
-- Row 11's counterpart accept, and Migration 12a's counterpart read stay untouched.
--
-- Frozen authority rules enforced under locks:
--   - Post-acceptance only (`c.invite_token_used_at IS NOT NULL`, state not in
--     `DRAFTING`/`AWAITING_ACCEPTANCE`, `c.counterpart_account_id = d.issuer_id`,
--     `d.issuer_id <> c.earner_user_id`).
--   - OD-2 (B): generation cutoff at acceptance (`d.invite_hash IS NULL`).
--   - OD-3 (A): live verified `auth.users` account; no continuous post-accept email match.
--   - Allowlisted post-acceptance performance/payment types only (never `read`,
--     `accept`, `dod.consent_recorded`, or `access.reissued`), constrained by
--     locked `c.performed_by` party role (`creator` -> counterpart is `receiver`;
--     `counterparty` -> counterpart is `performer`).
--   - Enforces `private.v5_write_gate` and existing one-use `private.v5_write_tickets`
--     triggers (`TF011`..`TF014`).
--   - Existing `(contract_id, idempotency_key)` uniqueness (`20260924000001`) is
--     separated from the locked replay authority predicate: replay returns the
--     prior event ONLY when live grant/scope/role pass AND stored row matches
--     same `type`, `actor_id`, `credential_id`, `issuer_kind = 'counterpart_account'`,
--     `hash_version = 5`, `payload`, and `payload_hash`.
--
-- Lock order (matches Row 11 and serializes with `revoke_entry_agent_credential`):
--   contracts FOR UPDATE -> entry_agent_credentials FOR SHARE -> auth.users FOR SHARE
--   -> private.v5_write_gate FOR SHARE, then ONE `clock_timestamp()` sample.

-- ── Pure helpers ────────────────────────────────────────────────────────────

create function private.v5_counterpart_reserved_fields_status(p_payload jsonb, p_proposed text, p_locked text)
returns text language sql immutable set search_path = '' as $$
  select case
    when p_payload is null or jsonb_typeof(p_payload) <> 'object' then 'reserved_fields_mismatch'
    when (select coalesce(array_agg(k order by k collate "C"), '{}') from jsonb_object_keys(p_payload) k where left(k, 1) = '_')
         is distinct from array['_actor_role', '_auth_method', '_authentication', '_role_in_agreement']
      then 'reserved_fields_mismatch'
    when p_payload->'_actor_role' is distinct from '"counterpart_account"'::jsonb then 'reserved_fields_mismatch'
    when p_payload->'_auth_method' is distinct from '"entry_agent_grant"'::jsonb then 'reserved_fields_mismatch'
    when p_payload->'_authentication' is distinct from private.v5_grant_authentication() then 'reserved_fields_mismatch'
    when p_proposed is null or p_proposed not in ('creator', 'counterparty') then 'reserved_fields_mismatch'
    when p_payload->'_role_in_agreement' is distinct from
         to_jsonb(case p_proposed when 'counterparty' then 'performer' else 'receiver' end)
      then 'reserved_fields_mismatch'
    when p_locked is distinct from p_proposed then 'context_changed'
    else 'ok'
  end
$$;
revoke all on function private.v5_counterpart_reserved_fields_status(jsonb, text, text)
  from public, anon, authenticated, service_role;

-- Whether the counterpart may write `p_type` under the LOCKED `c.performed_by`.
-- Exact mirror of `private.v5_role_permits` for the counterparty side.
create function private.v5_counterpart_role_permits(p_type text, p_performed_by text)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(
    case p_type
      when 'performance.asserted' then 'performer' when 'payment.acknowledged' then 'performer'
      when 'payment.disputed' then 'performer'
      when 'performance.accepted' then 'receiver' when 'performance.rejected' then 'receiver'
      when 'payment.reported' then 'receiver'
    end = case p_performed_by when 'counterparty' then 'performer' else 'receiver' end,
    false)
$$;
revoke all on function private.v5_counterpart_role_permits(text, text)
  from public, anon, authenticated, service_role;

-- ── Locked resolver ─────────────────────────────────────────────────────────

create function private.resolve_counterpart_append_grant(
  p_contract_id uuid, p_credential_id uuid, p_secret_hash text, p_operation text, p_for_insert boolean
) returns table (status text, issuer_id uuid, issuer_kind text, now timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  c public.contracts%rowtype;
  d public.entry_agent_credentials%rowtype;
  u auth.users%rowtype;
  v_gate_open boolean;
  v_now timestamptz;
  v_allowlist constant text[] := array[
    'performance.asserted', 'performance.accepted', 'performance.rejected',
    'payment.reported', 'payment.acknowledged', 'payment.disputed'
  ];
begin
  perform public.require_read_committed('resolving a delegated counterpart append');
  if p_contract_id is null or p_credential_id is null or p_operation is null or p_for_insert is null
     or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    return query select 'malformed'::text, null::uuid, null::text, null::timestamptz;
    return;
  end if;

  select * into c from public.contracts k where k.id = p_contract_id for update;
  if not found then
    return query select 'grant_unknown'::text, null::uuid, null::text, null::timestamptz;
    return;
  end if;
  select * into d from public.entry_agent_credentials g
    where g.id = p_credential_id and g.contract_id = c.id for share;
  if d.id is not null then
    select * into u from auth.users au where au.id = d.issuer_id for share;
  end if;
  if p_for_insert then
    select w.open into v_gate_open from private.v5_write_gate w where w.id for share;
  end if;
  v_now := pg_catalog.clock_timestamp();

  status := case
    when d.id is null or d.contract_id is distinct from c.id        then 'grant_unknown'
    when d.secret_hash is distinct from p_secret_hash               then 'secret_mismatch'
    when d.issuer_kind is distinct from 'counterpart_account'       then 'issuer_kind'
    when d.issuer_id is not distinct from c.earner_user_id          then 'issuer_is_owner'
    when c.invite_token_used_at is null
      or c.state in ('DRAFTING', 'AWAITING_ACCEPTANCE')             then 'not_accepted'
    when c.counterpart_account_id is null
      or c.counterpart_account_id is distinct from d.issuer_id      then 'account_bound'
    when d.invite_hash is not null                                  then 'invite_generation'
    when d.revoked_at is not null                                   then 'revoked'
    when d.expires_at is null or d.expires_at <= v_now              then 'expired'
    when not (p_operation = any(v_allowlist))                       then 'allowlist'
    when (p_operation = any(d.scopes)) is distinct from true        then 'scope'
    when u.id is null or u.is_anonymous is distinct from false
      or u.email_confirmed_at is null or u.deleted_at is not null
      or (u.banned_until is not null and u.banned_until > v_now)    then 'account'
    when p_for_insert and v_gate_open is null                       then 'gate_missing'
    when p_for_insert and v_gate_open is distinct from true         then 'gate_closed'
    else 'ok'
  end;
  if status = 'ok' then
    issuer_id := d.issuer_id;
    issuer_kind := d.issuer_kind;
  end if;
  now := v_now;
  return next;
end $$;
revoke all on function private.resolve_counterpart_append_grant(uuid, uuid, text, text, boolean)
  from public, anon, authenticated, service_role;

-- ── Authoritative writer (service_role only) ────────────────────────────────

create function public.append_delegated_counterpart_event(
  p_contract_id uuid, p_credential_id uuid, p_secret_hash text,
  p_performed_by text, p_hashed_inputs jsonb, p_event jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c public.contracts%rowtype;
  g record;
  v_status text;
  v_type text := p_event->>'type';
  v_id uuid;
  v_actor uuid;
  v_created_at timestamptz;
  v_tip public.events%rowtype;
  v_prev text;
  v_existing public.events%rowtype;
  v_last_at timestamptz;
  v_accepted_agreement jsonb;
  v_accepted_agreement_hash text;
  v_row public.events%rowtype;
  v_key text := p_event->>'idempotency_key';
begin
  perform public.require_read_committed('append_delegated_counterpart_event');

  -- Shape checks (unlocked): exact key sets, strictly non-null agreement_hash & agreement snapshot.
  if p_event is null or jsonb_typeof(p_event) <> 'object'
     or p_hashed_inputs is null or jsonb_typeof(p_hashed_inputs) <> 'object' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  if (select array_agg(k order by k collate "C") from jsonb_object_keys(p_event) k) is distinct from
        array['actor_id', 'agreement_hash', 'contract_id', 'created_at', 'dod_hash', 'event_hash',
              'id', 'idempotency_key', 'payload', 'payload_hash', 'prev_event_hash', 'type']
     or (select array_agg(k order by k collate "C") from jsonb_object_keys(p_hashed_inputs) k)
        is distinct from array['agreement', 'dod'] then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  if coalesce(p_event->>'id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_event->>'actor_id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_event->>'contract_id' is distinct from p_contract_id::text
     or coalesce(v_type, '') !~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
     or coalesce(p_event->>'dod_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'payload_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'event_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'prev_event_hash', '') !~ '^([0-9a-f]{64}|GENESIS)$'
     or coalesce(p_event->>'agreement_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'created_at', '') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
     or jsonb_typeof(p_event->'payload') is distinct from 'object'
     or (p_event->'idempotency_key' <> 'null'::jsonb and jsonb_typeof(p_event->'idempotency_key') <> 'string')
     or p_event->>'idempotency_key' = ''
     or jsonb_typeof(p_hashed_inputs->'dod') <> 'array'
     or jsonb_typeof(p_hashed_inputs->'agreement') <> 'object' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  if (select array_agg(k order by k collate "C") from jsonb_object_keys(p_hashed_inputs->'agreement') k) is distinct from
        array['amount', 'currency', 'deadline', 'dod', 'offered_by', 'performed_by', 'project_name', 'snapshot_version']
     or p_hashed_inputs->'agreement'->'snapshot_version' is distinct from '1'::jsonb then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  v_id := (p_event->>'id')::uuid;
  v_actor := (p_event->>'actor_id')::uuid;
  begin
    v_created_at := (p_event->>'created_at')::timestamptz;
  exception when others then
    return jsonb_build_object('status', 'binding_mismatch');
  end;
  if to_char(v_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> p_event->>'created_at' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  -- Unlocked possession optimization only; never an authority decision.
  v_status := private.v5_grant_precheck(p_contract_id, p_credential_id, p_secret_hash);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  -- Authoritative locked resolution: contract -> grant -> auth.users -> v5_write_gate.
  select * into c from public.contracts k where k.id = p_contract_id for update;
  if not found then
    return jsonb_build_object('status', 'grant_unknown');
  end if;
  select * into g from private.resolve_counterpart_append_grant(p_contract_id, p_credential_id, p_secret_hash, v_type, true);
  if g.status <> 'ok' then
    return jsonb_build_object('status', g.status);
  end if;

  -- Reserved payload fields: well-formed, then fresh against locked performed_by.
  v_status := private.v5_counterpart_reserved_fields_status(p_event->'payload', p_performed_by, c.performed_by);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  -- Party/role authorization under locked performed_by.
  if not private.v5_counterpart_role_permits(v_type, c.performed_by) then
    return jsonb_build_object('status', 'wrong_party_for_event_type');
  end if;
  if v_actor is distinct from g.issuer_id or g.issuer_id is distinct from c.counterpart_account_id then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  -- Verify payload_hash matches payload under frozen canonical stable_stringify
  -- before replay lookup so intent comparison uses verified payload & digest.
  if encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(p_event->'payload'), 'UTF8')), 'hex')
     is distinct from p_event->>'payload_hash' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  -- Locked replay lookup on existing (contract_id, idempotency_key) unique index.
  -- Replay authority predicate: same type, actor, credential, issuer_kind,
  -- hash_version = 5, AND same payload/payload_hash (intent). Never discloses
  -- another grant's event; mismatched intent returns idempotency_key_in_use.
  if v_key is not null then
    select * into v_existing from public.events e
     where e.contract_id = c.id::text and e.idempotency_key = v_key;
    if found then
      if v_existing.type = v_type
         and v_existing.actor_id = g.issuer_id::text
         and v_existing.credential_id is not distinct from p_credential_id
         and v_existing.issuer_kind is not distinct from 'counterpart_account'
         and v_existing.hash_version = 5
         and v_existing.payload is not distinct from p_event->'payload'
         and v_existing.payload_hash is not distinct from p_event->>'payload_hash' then
        return jsonb_build_object('status', 'replayed', 'event', to_jsonb(v_existing));
      end if;
      return jsonb_build_object('status', 'idempotency_key_in_use');
    end if;
  end if;

  -- Chain tip & post-lock clock window.
  select * into v_tip from public.events e
   where e.contract_id = c.id::text and e.event_hash is not null
   order by e.created_at desc, e.id desc limit 1;
  select max(e.created_at) into v_last_at from public.events e where e.contract_id = c.id::text;

  if not private.v5_created_at_ok(v_created_at, g.now, v_last_at) then
    return jsonb_build_object('status', 'clock_window');
  end if;

  v_prev := coalesce(v_tip.event_hash, 'GENESIS');
  if p_event->>'prev_event_hash' is distinct from v_prev then
    return jsonb_build_object('status', 'chain_conflict');
  end if;
  if p_hashed_inputs->'dod' is distinct from coalesce(c.dod, '[]'::jsonb) then
    return jsonb_build_object('status', 'context_changed');
  end if;
  if encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(p_hashed_inputs->'dod'), 'UTF8')), 'hex')
     is distinct from p_event->>'dod_hash' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  select e.payload->'_agreement', e.agreement_hash
    into v_accepted_agreement, v_accepted_agreement_hash
    from public.events e
   where e.contract_id = c.id::text and e.type = 'dod.consent_recorded'
   order by e.created_at asc, e.id asc limit 1;
  if v_accepted_agreement is null
     or jsonb_typeof(v_accepted_agreement) <> 'object'
     or v_accepted_agreement->'snapshot_version' is distinct from '1'::jsonb then
    return jsonb_build_object('status', 'agreement_unavailable');
  end if;
  if p_hashed_inputs->'agreement' is distinct from jsonb_build_object(
       'snapshot_version', 1,
       'project_name', c.project_name,
       'dod', coalesce(c.dod, '[]'::jsonb),
       'amount', coalesce(c.amount_minor, c.amount_jpy),
       'currency', c.currency,
       'deadline', c.deadline,
       'performed_by', coalesce(c.performed_by, 'creator'),
       'offered_by', c.earner_display_name) then
    return jsonb_build_object('status', 'context_changed');
  end if;
  if encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(p_hashed_inputs->'agreement'), 'UTF8')), 'hex')
     is distinct from p_event->>'agreement_hash' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  if encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(v_accepted_agreement), 'UTF8')), 'hex')
     is distinct from p_event->>'agreement_hash'
     or (v_accepted_agreement_hash is not null
         and v_accepted_agreement_hash is distinct from p_event->>'agreement_hash') then
    return jsonb_build_object('status', 'agreement_unavailable');
  end if;

  if encode(pg_catalog.sha256(pg_catalog.convert_to(private.v5_outer_canonical(
       v_id, v_type, c.id, g.issuer_id, p_event->>'dod_hash', v_created_at, v_prev,
       p_event->>'payload_hash', p_event->>'agreement_hash', p_credential_id, g.issuer_kind), 'UTF8')), 'hex')
     is distinct from p_event->>'event_hash' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  insert into private.v5_write_tickets (txid, event_id) values (pg_catalog.txid_current(), v_id);
  insert into public.events (id, type, contract_id, actor_id, payload, dod_hash, created_at, event_hash,
      tsa_token, prev_event_hash, hash_version, idempotency_key, server_recorded_at, payload_hash,
      agreement_hash, credential_id, issuer_kind)
  values (v_id, v_type, c.id::text, g.issuer_id::text, p_event->'payload', p_event->>'dod_hash', v_created_at,
      p_event->>'event_hash', null, v_prev, 5, v_key, now(), p_event->>'payload_hash',
      p_event->>'agreement_hash', p_credential_id, g.issuer_kind)
  returning * into v_row;

  if v_row.id is distinct from v_id or v_row.type is distinct from v_type
     or v_row.contract_id is distinct from c.id::text or v_row.actor_id is distinct from g.issuer_id::text
     or v_row.payload is distinct from p_event->'payload' or v_row.dod_hash is distinct from p_event->>'dod_hash'
     or v_row.created_at is distinct from v_created_at or v_row.event_hash is distinct from p_event->>'event_hash'
     or v_row.tsa_token is not null or v_row.prev_event_hash is distinct from v_prev
     or v_row.hash_version is distinct from 5 or v_row.idempotency_key is distinct from v_key
     or v_row.payload_hash is distinct from p_event->>'payload_hash'
     or v_row.agreement_hash is distinct from p_event->>'agreement_hash'
     or v_row.credential_id is distinct from p_credential_id or v_row.issuer_kind is distinct from g.issuer_kind then
    raise exception 'delegated counterpart event % was stored differently from its proposal', v_id using errcode = 'TF010';
  end if;
  return jsonb_build_object('status', 'appended', 'event', to_jsonb(v_row));
end $$;
revoke all on function public.append_delegated_counterpart_event(uuid, uuid, text, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.append_delegated_counterpart_event(uuid, uuid, text, text, jsonb, jsonb)
  to service_role;

-- ── Apply-time self-test (TF961..TF962) ─────────────────────────────────────
do $$
declare
  r text;
  f text;
  v_rpc constant text := 'public.append_delegated_counterpart_event(uuid,uuid,text,text,jsonb,jsonb)';
  v_private constant text[] := array[
    'private.resolve_counterpart_append_grant(uuid,uuid,text,text,boolean)',
    'private.v5_counterpart_reserved_fields_status(jsonb,text,text)',
    'private.v5_counterpart_role_permits(text,text)'
  ];
begin
  foreach r in array array['anon', 'authenticated', 'public'] loop
    if has_function_privilege(r, v_rpc, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % may execute counterpart append RPC', r using errcode = 'TF961';
    end if;
  end loop;
  if not has_function_privilege('service_role', v_rpc, 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: service_role cannot execute counterpart append RPC' using errcode = 'TF961';
  end if;
  foreach f in array v_private loop
    foreach r in array array['anon', 'authenticated', 'service_role', 'public'] loop
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'SELF-TEST FAILED: % may execute %', r, f using errcode = 'TF961';
      end if;
    end loop;
  end loop;
  if exists (select 1 from pg_proc p where p.oid in (v_rpc::regprocedure, v_private[1]::regprocedure)
             and (not p.prosecdef or not ('search_path=""' = any(coalesce(p.proconfig, '{}'))))) then
    raise exception 'SELF-TEST FAILED: a counterpart append function is not SECURITY DEFINER with an empty search_path'
      using errcode = 'TF962';
  end if;
  if exists (select 1 from unnest(v_private[2:]) h(sig) join pg_proc p on p.oid = h.sig::regprocedure
             where not ('search_path=""' = any(coalesce(p.proconfig, '{}')))) then
    raise exception 'SELF-TEST FAILED: a counterpart append helper has a non-empty search_path' using errcode = 'TF962';
  end if;
end
$$;
