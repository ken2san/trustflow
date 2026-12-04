-- Row 11, slice R11-3: the counterpart AI one-shot acceptance under a
-- counterpart_account agent grant (Decisions.md 2026-12-04 "Row 11", D1-D7,
-- Codex T281-T285; outline .ada/row11-accept-delegated-outline.sql).
--
-- Three functions, nothing else:
--   private.resolve_counterpart_accept_grant  authorization only, under locks
--   public.accept_invitation_delegated        the one-shot write (service_role)
--   public.counterpart_accept_receipt         an authorized receipt read (service_role)
--
-- WHAT DOES NOT CHANGE. No table, column, policy, trigger or existing function
-- is altered. The guest accept path (accept_invitation), the row 4 owner
-- resolver and writers, issuance, list and revoke are untouched. The v5 write
-- gate and its ticket triggers apply to this writer exactly as to row 4's. No
-- client role can call anything here: the two public RPCs are service_role
-- only, as every delegated RPC is, and the resolver is in the closed `private`
-- schema. The Edge route that will call them (R11-5) does not exist yet.
--
-- Lock order, the same in both RPCs: contract FOR UPDATE -> grant FOR SHARE ->
-- auth.users row FOR SHARE -> v5 gate FOR SHARE, then ONE clock sample. Revoke
-- and issue take the contract first too; GoTrue changes auth.users without
-- touching contracts; so no cycle. A wrong secret is refused by an unlocked
-- precheck before any lock (row 4's rule, Codex T193 must-fix 1).
--
-- Requires 20261209120000 (R11-2 canonical helpers).

-- ── Resolver: authorization only, shared by accept and receipt ─────────────
-- Invite state (used / expired) is NOT decided here: accept and receipt treat
-- it differently. Every refusal is an internal status, answered by the Edge
-- route as one uniform 403.
create function private.resolve_counterpart_accept_grant(
  p_invite_token text, p_credential_id uuid, p_secret_hash text
) returns table (status text, contract_row jsonb, row_version text, issuer_id uuid, issuer_email text, now timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_token uuid;
  c public.contracts%rowtype;
  v_xmin text;
  d public.entry_agent_credentials%rowtype;
  u auth.users%rowtype;
  v_gate boolean;
  v_now timestamptz;
begin
  perform public.require_read_committed('resolving a counterpart accept grant');
  if p_invite_token is null or p_invite_token !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_credential_id is null or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    return query select 'malformed'::text, null::jsonb, null::text, null::uuid, null::text, null::timestamptz;
    return;
  end if;
  v_token := p_invite_token::uuid;

  select ct.* into c from public.contracts ct where ct.invite_token = v_token for update;
  if c.id is not null then
    select ct.xmin::text into v_xmin from public.contracts ct where ct.id = c.id;
    select g.* into d from public.entry_agent_credentials g
     where g.id = p_credential_id and g.contract_id = c.id for share;
  end if;
  if d.id is not null then
    select au.* into u from auth.users au where au.id = d.issuer_id for share;
  end if;
  select w.open into v_gate from private.v5_write_gate w where w.id for share;
  v_now := pg_catalog.clock_timestamp();

  status := case
    when c.id is null                                            then 'invite_unknown'
    when d.id is null or d.contract_id is distinct from c.id     then 'grant_unknown'
    when d.secret_hash is distinct from p_secret_hash            then 'secret_mismatch'
    when d.issuer_kind is distinct from 'counterpart_account'    then 'issuer_kind'
    when d.issuer_id is not distinct from c.earner_user_id       then 'issuer_is_owner'
    when d.revoked_at is not null                                then 'revoked'
    when d.expires_at is null or d.expires_at <= v_now           then 'expired'
    -- Exact scope; SQL UNKNOWN (null scopes) fails closed (Codex T282).
    when ('accept' = any(d.scopes)) is distinct from true        then 'scope'
    -- Invite generation: the grant was issued for THIS invite value.
    when d.invite_hash is null or d.invite_hash is distinct from
         encode(pg_catalog.sha256(pg_catalog.convert_to(c.invite_token::text, 'UTF8')), 'hex')
                                                                 then 'invite_generation'
    when u.id is null or u.is_anonymous is distinct from false
      or u.email_confirmed_at is null or u.deleted_at is not null
      or (u.banned_until is not null and u.banned_until > v_now)  then 'account'
    -- C3 on the live email, under the frozen rule (R11-2), blank-safe.
    when private.normalized_email(u.email) is null
      or private.normalized_email(c.invited_hirer_email) is null
      or private.normalized_email(u.email) <> private.normalized_email(c.invited_hirer_email)
                                                                 then 'account_email'
    when c.counterpart_account_id is not null
     and c.counterpart_account_id is distinct from d.issuer_id   then 'account_bound'
    when v_gate is null                                          then 'gate_missing'
    when v_gate is distinct from true                            then 'gate_closed'
    else 'ok'
  end;
  if status = 'ok' then
    contract_row := to_jsonb(c);
    row_version := v_xmin;
    issuer_id := d.issuer_id;
    issuer_email := private.normalized_email(u.email);
  end if;
  now := v_now;
  return next;
end $$;
revoke all on function private.resolve_counterpart_accept_grant(text, uuid, text)
  from public, anon, authenticated, service_role;

-- The unlocked possession precheck: the deal an invite names, read without a
-- lock, then row 4's precheck. A wrong or unknown secret never queues on the
-- contract lock and learns nothing about whether the deal exists.
create function private.counterpart_accept_precheck(p_invite_token text, p_credential_id uuid, p_secret_hash text)
returns text language plpgsql stable set search_path = '' as $$
declare
  v_contract uuid;
begin
  if p_invite_token is null or p_invite_token !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or p_credential_id is null or p_secret_hash is null or p_secret_hash !~ '^[0-9a-f]{64}$' then
    return 'malformed';
  end if;
  select ct.id into v_contract from public.contracts ct where ct.invite_token = p_invite_token::uuid;
  if v_contract is null then
    return 'invite_unknown';
  end if;
  return private.v5_grant_precheck(v_contract, p_credential_id, p_secret_hash);
end $$;
revoke all on function private.counterpart_accept_precheck(text, uuid, text)
  from public, anon, authenticated, service_role;

-- The v2 shown terms recomputed from an accepted snapshot (v1), with the exact
-- shownTerms.ts v2 names; the snapshot already carries its defaults.
create function private.shown_terms_v2_from_snapshot(s jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'v', 2, 'project_name', s->'project_name', 'dod', s->'dod', 'amount_minor', s->'amount',
    'currency', s->'currency', 'deadline', s->'deadline', 'performed_by', s->'performed_by',
    'earner_display_name', s->'offered_by')
$$;
revoke all on function private.shown_terms_v2_from_snapshot(jsonb) from public, anon, authenticated, service_role;

-- ── Writer ─────────────────────────────────────────────────────────────────
-- Input is intent only: the caller's v2 digest and display name, the row
-- version the Edge digest-checked, and the Edge-built event proposal. No
-- caller digest is trusted: every hashed input is rebuilt from locked rows and
-- hashed here. Before the first write a refusal is a status; after it, any
-- mismatch RAISES TF941, so the ticket, the invite consumption, the account
-- binding, the accepted state and the event commit together or not at all.
create function public.accept_invitation_delegated(
  p_invite_token text, p_credential_id uuid, p_secret_hash text, p_row_version text,
  p_shown_terms_digest text, p_counterparty_name text, p_event jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
  g record;
  c public.contracts%rowtype;
  v_id uuid;
  v_created_at timestamptz;
  v_tip public.events%rowtype;
  v_last_at timestamptz;
  v_prev text;
  v_agreement jsonb;
  v_payload jsonb;
  v_dod_hash text;
  v_agreement_hash text;
  v_payload_hash text;
  v_after public.contracts%rowtype;
  v_row public.events%rowtype;
begin
  perform public.require_read_committed('accept_invitation_delegated');

  -- (a) Shape, with no lock and null-safe. Exact keys, so no authority field
  --     (credential_id, issuer_kind, hash_version) can ride along.
  if p_event is null or jsonb_typeof(p_event) <> 'object'
     or (select array_agg(k order by k collate "C") from jsonb_object_keys(p_event) k) is distinct from
        array['actor_id', 'agreement_hash', 'contract_id', 'created_at', 'dod_hash', 'event_hash',
              'id', 'idempotency_key', 'payload', 'payload_hash', 'prev_event_hash', 'type']
     or p_event->>'type' is distinct from 'dod.consent_recorded'
     or coalesce(p_event->>'id', '') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or coalesce(p_event->>'dod_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'payload_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'agreement_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'event_hash', '') !~ '^[0-9a-f]{64}$'
     or coalesce(p_event->>'prev_event_hash', '') !~ '^([0-9a-f]{64}|GENESIS)$'
     or coalesce(p_event->>'created_at', '') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
     or jsonb_typeof(p_event->'payload') is distinct from 'object'
     or coalesce(p_shown_terms_digest, '') !~ '^[0-9a-f]{64}$'
     or private.valid_counterparty_name(p_counterparty_name) is distinct from true then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  v_id := (p_event->>'id')::uuid;
  begin
    v_created_at := (p_event->>'created_at')::timestamptz;
  exception when others then
    return jsonb_build_object('status', 'binding_mismatch');
  end;
  if to_char(v_created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') <> p_event->>'created_at' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  -- (b) No lock for an invalid credential.
  v_status := private.counterpart_accept_precheck(p_invite_token, p_credential_id, p_secret_hash);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;

  -- (c) Authorization under the locks.
  select * into g from private.resolve_counterpart_accept_grant(p_invite_token, p_credential_id, p_secret_hash);
  if g.status is distinct from 'ok' then
    return jsonb_build_object('status', coalesce(g.status, 'grant_unknown'));
  end if;
  c := jsonb_populate_record(null::public.contracts, g.contract_row);

  -- (d) Invite state, on the locked row (accept only).
  if c.invite_token_used_at is not null then
    return jsonb_build_object('status', 'already_used');
  end if;
  if c.invite_token_expires_at is null or c.invite_token_expires_at <= g.now then
    return jsonb_build_object('status', 'expired');
  end if;

  -- (e) Freshness: the row the Edge digest-checked is the locked row.
  if p_row_version is distinct from g.row_version then
    return jsonb_build_object('status', 'contract_changed');
  end if;
  select * into v_tip from public.events e
   where e.contract_id = c.id::text and e.event_hash is not null
   order by e.created_at desc, e.id desc limit 1;
  select max(e.created_at) into v_last_at from public.events e where e.contract_id = c.id::text;
  v_prev := coalesce(v_tip.event_hash, 'GENESIS');
  if p_event->>'prev_event_hash' is distinct from v_prev then
    return jsonb_build_object('status', 'chain_conflict');
  end if;
  if not private.v5_created_at_ok(v_created_at, g.now, v_last_at) then
    return jsonb_build_object('status', 'clock_window');
  end if;

  -- (f) Shown terms at the write boundary: the caller's v2 digest against the
  --     locked row. Only after this match is the marker built (Codex T282).
  if private.sha256_stable(private.shown_terms_v2(c)) is distinct from p_shown_terms_digest then
    return jsonb_build_object('status', 'terms_changed');
  end if;

  -- (g) The meaning, rebuilt from locked rows: counterpartAcceptancePayload
  --     (delegatedEvent.ts) field for field. No caller digest is trusted.
  v_agreement := private.agreement_snapshot_v1(c);
  v_payload := jsonb_build_object(
    'counterparty_name', p_counterparty_name,
    'counterparty_email', g.issuer_email,
    'dod_items', coalesce(c.dod, '[]'::jsonb),
    '_actor_role', 'counterpart_account',
    '_role_in_agreement', case when coalesce(c.performed_by, 'creator') = 'counterparty' then 'performer' else 'receiver' end,
    '_auth_method', 'entry_agent_grant',
    '_authentication', private.v5_grant_authentication(),
    '_agreement', v_agreement,
    '_invited_recipient', c.invited_hirer_email,
    '_claimed_identity', g.issuer_email,
    '_claimed_identity_verified', true,
    '_shown_terms_check', jsonb_build_object('presented', true, 'verified', true, 'version', 2,
                                             'digest', p_shown_terms_digest));
  v_dod_hash := private.sha256_stable(coalesce(c.dod, '[]'::jsonb));
  v_agreement_hash := private.sha256_stable(v_agreement);
  v_payload_hash := private.sha256_stable(v_payload);
  if p_event->'payload' is distinct from v_payload
     or p_event->>'actor_id' is distinct from g.issuer_id::text
     or p_event->>'contract_id' is distinct from c.id::text
     or p_event->>'idempotency_key' is distinct from 'acceptance:' || c.id::text
     or p_event->>'dod_hash' is distinct from v_dod_hash
     or p_event->>'agreement_hash' is distinct from v_agreement_hash
     or p_event->>'payload_hash' is distinct from v_payload_hash
     or p_event->>'event_hash' is distinct from encode(pg_catalog.sha256(pg_catalog.convert_to(
          private.v5_outer_canonical(v_id, 'dod.consent_recorded', c.id, g.issuer_id, v_dod_hash, v_created_at,
            v_prev, v_payload_hash, v_agreement_hash, p_credential_id, 'counterpart_account'), 'UTF8')), 'hex') then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;

  -- (h) COMMIT POINT. Every check below raises TF941 on a mismatch.
  update public.contracts k
     set invite_token_used_at = g.now,
         hirer_email = g.issuer_email,
         counterpart_account_id = g.issuer_id,
         state = 'TERMS_ACCEPTED'
         -- guest_access_token and its expiry stay NULL (D2).
   where k.id = c.id and k.invite_token_used_at is null
  returning k.* into v_after;
  if not found
     or v_after.counterpart_account_id is distinct from g.issuer_id
     or v_after.hirer_email is distinct from g.issuer_email
     or v_after.state is distinct from 'TERMS_ACCEPTED'
     or v_after.invite_token_used_at is distinct from g.now
     or v_after.guest_access_token is not null or v_after.guest_access_token_expires_at is not null
     or private.sha256_stable(private.agreement_snapshot_v1(v_after)) is distinct from v_agreement_hash
     or private.sha256_stable(coalesce(v_after.dod, '[]'::jsonb)) is distinct from v_dod_hash then
    raise exception 'delegated acceptance: contract % not stored as decided', c.id using errcode = 'TF941';
  end if;

  insert into private.v5_write_tickets (txid, event_id) values (pg_catalog.txid_current(), v_id);
  insert into public.events (id, type, contract_id, actor_id, payload, dod_hash, created_at, event_hash,
      tsa_token, prev_event_hash, hash_version, idempotency_key, server_recorded_at, payload_hash,
      agreement_hash, credential_id, issuer_kind)
  values (v_id, 'dod.consent_recorded', c.id::text, g.issuer_id::text, v_payload, v_dod_hash, v_created_at,
      p_event->>'event_hash', null, v_prev, 5, 'acceptance:' || c.id::text, now(), v_payload_hash,
      v_agreement_hash, p_credential_id, 'counterpart_account')
  returning * into v_row;

  -- The stored row is the decided one, field by field, after every trigger.
  if v_row.id is distinct from v_id or v_row.type is distinct from 'dod.consent_recorded'
     or v_row.contract_id is distinct from c.id::text or v_row.actor_id is distinct from g.issuer_id::text
     or v_row.payload is distinct from v_payload or v_row.dod_hash is distinct from v_dod_hash
     or v_row.created_at is distinct from v_created_at or v_row.event_hash is distinct from p_event->>'event_hash'
     or v_row.tsa_token is not null or v_row.prev_event_hash is distinct from v_prev
     or v_row.hash_version is distinct from 5 or v_row.idempotency_key is distinct from 'acceptance:' || c.id::text
     or v_row.payload_hash is distinct from v_payload_hash or v_row.agreement_hash is distinct from v_agreement_hash
     or v_row.credential_id is distinct from p_credential_id or v_row.issuer_kind is distinct from 'counterpart_account' then
    raise exception 'delegated acceptance % was stored differently from its decision', v_id using errcode = 'TF941';
  end if;
  -- And the contract after the events trigger re-derived its state.
  select k.* into v_after from public.contracts k where k.id = c.id;
  if v_after.state is distinct from 'TERMS_ACCEPTED'
     or v_after.counterpart_account_id is distinct from g.issuer_id
     or v_after.invite_token_used_at is distinct from g.now
     or v_after.guest_access_token is not null or v_after.guest_access_token_expires_at is not null then
    raise exception 'delegated acceptance: contract % changed after the event', c.id using errcode = 'TF941';
  end if;
  return jsonb_build_object('status', 'accepted', 'event', to_jsonb(v_row));
end $$;
revoke all on function public.accept_invitation_delegated(text, uuid, text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.accept_invitation_delegated(text, uuid, text, text, text, text, jsonb) to service_role;

-- ── Receipt: a separately authorized read (Codex T281 H1, T283 F3; D7) ─────
-- The same resolver first, so possession, scope, generation, grant life, live
-- account, C3, binding and the gate are all re-checked before any lookup.
-- Then: the invite consumed AND bound to this issuer on the locked contract,
-- and the acceptance selected by key, deal, type, version, grant, kind and
-- actor. Anything else is 'not_found' (no oracle). Same intent only: the
-- caller's digest must equal the digest the acceptance PERSISTED, which must
-- itself re-derive from the acceptance's own snapshot (never the current
-- contract); the caller's display name, under the frozen rule, must equal the
-- recorded one. Invite expiry after the accept does not block the receipt.
create function public.counterpart_accept_receipt(
  p_invite_token text, p_credential_id uuid, p_secret_hash text,
  p_shown_terms_digest text, p_counterparty_name text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
  g record;
  c public.contracts%rowtype;
  e public.events%rowtype;
begin
  perform public.require_read_committed('counterpart_accept_receipt');
  if coalesce(p_shown_terms_digest, '') !~ '^[0-9a-f]{64}$'
     or private.valid_counterparty_name(p_counterparty_name) is distinct from true then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  v_status := private.counterpart_accept_precheck(p_invite_token, p_credential_id, p_secret_hash);
  if v_status <> 'ok' then
    return jsonb_build_object('status', v_status);
  end if;
  select * into g from private.resolve_counterpart_accept_grant(p_invite_token, p_credential_id, p_secret_hash);
  if g.status is distinct from 'ok' then
    return jsonb_build_object('status', coalesce(g.status, 'grant_unknown'));
  end if;
  c := jsonb_populate_record(null::public.contracts, g.contract_row);
  if c.invite_token_used_at is null or c.counterpart_account_id is distinct from g.issuer_id then
    return jsonb_build_object('status', 'not_found');
  end if;
  select ev.* into e from public.events ev
   where ev.contract_id = c.id::text
     and ev.idempotency_key = 'acceptance:' || c.id::text
     and ev.type = 'dod.consent_recorded' and ev.hash_version = 5
     and ev.credential_id = p_credential_id and ev.issuer_kind = 'counterpart_account'
     and ev.actor_id = g.issuer_id::text;
  if e.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  if private.sha256_stable(private.shown_terms_v2_from_snapshot(e.payload->'_agreement'))
       is distinct from e.payload->'_shown_terms_check'->>'digest' then
    return jsonb_build_object('status', 'binding_mismatch');
  end if;
  if e.payload->'_shown_terms_check'->>'digest' is distinct from p_shown_terms_digest
     or e.payload->'counterparty_name' is distinct from coalesce(to_jsonb(p_counterparty_name), 'null'::jsonb) then
    return jsonb_build_object('status', 'intent_mismatch');
  end if;
  return jsonb_build_object('status', 'replayed', 'event', to_jsonb(e));
end $$;
revoke all on function public.counterpart_accept_receipt(text, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.counterpart_accept_receipt(text, uuid, text, text, text) to service_role;

-- ── Apply-time self-test (TF954-TF956) ─────────────────────────────────────
do $$
declare
  f text;
  r text;
begin
  -- 1. Private functions: owner only. Public RPCs: service_role only.
  foreach f in array array['private.resolve_counterpart_accept_grant(text,uuid,text)',
    'private.counterpart_accept_precheck(text,uuid,text)', 'private.shown_terms_v2_from_snapshot(jsonb)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role', 'public'] loop
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'SELF-TEST FAILED: % may execute %', r, f using errcode = 'TF954';
      end if;
    end loop;
  end loop;
  foreach f in array array['public.accept_invitation_delegated(text,uuid,text,text,text,text,jsonb)',
    'public.counterpart_accept_receipt(text,uuid,text,text,text)'] loop
    foreach r in array array['anon', 'authenticated', 'public'] loop
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'SELF-TEST FAILED: % may execute %', r, f using errcode = 'TF954';
      end if;
    end loop;
    if not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: service_role cannot execute %', f using errcode = 'TF954';
    end if;
  end loop;
  -- 2. Every new function has an empty search_path; the three that lock are
  --    SECURITY DEFINER (they must reach the private schema and auth.users).
  foreach f in array array['private.resolve_counterpart_accept_grant(text,uuid,text)',
    'public.accept_invitation_delegated(text,uuid,text,text,text,text,jsonb)',
    'public.counterpart_accept_receipt(text,uuid,text,text,text)'] loop
    if (select p.prosecdef and 'search_path=""' = any(p.proconfig) from pg_proc p where p.oid = f::regprocedure)
       is distinct from true then
      raise exception 'SELF-TEST FAILED: % is not SECURITY DEFINER with an empty search_path', f using errcode = 'TF955';
    end if;
  end loop;
  foreach f in array array['private.counterpart_accept_precheck(text,uuid,text)',
    'private.shown_terms_v2_from_snapshot(jsonb)'] loop
    if (select not p.prosecdef and 'search_path=""' = any(p.proconfig) from pg_proc p where p.oid = f::regprocedure)
       is distinct from true then
      raise exception 'SELF-TEST FAILED: % is SECURITY DEFINER or lacks an empty search_path', f using errcode = 'TF955';
    end if;
  end loop;
  -- 3. The R11-2 helpers it depends on are present, and the gate row exists.
  if to_regprocedure('private.stable_stringify(jsonb)') is null
     or to_regprocedure('private.normalized_email(text)') is null
     or (select count(*) from private.v5_write_gate) <> 1 then
    raise exception 'SELF-TEST FAILED: R11-2 helpers or the v5 gate row are missing' using errcode = 'TF956';
  end if;
end $$;
