-- Row 12, slice R12-5 — Migration 12c:
--   1. OD-4 A (Decisions.md 2026-12-05): refuse `public.reissue_guest_access`
--      inside its locked `contracts FOR UPDATE` boundary when
--      `c.counterpart_account_id is not null` (`counterpart_account_bound`).
--   2. OD-5b (Decisions.md 2026-12-05): add `public.lookup_guest_contract_by_token`
--      (`service_role` POST RPC) so `guest-contract-events` never places
--      `guest_access_token` in a PostgREST GET URL query string.
--
-- Additive / replace-in-place only. Zero changes to tables, columns, triggers,
-- RLS policies, or prior migrations.

create or replace function public.reissue_guest_access(
  p_contract_id         uuid,
  p_earner_user_id      uuid,
  p_guest_token         text,
  p_guest_token_expires timestamptz,
  p_prev_event_hash     text,
  p_event               jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c       record;
  v_tip   text;
  v_event public.events;
begin
  perform public.require_read_committed('reissue_guest_access');

  -- Lock order: public.contracts FOR UPDATE (serializes with accept_invitation,
  -- delegated counterpart acceptance, and concurrent reissues).
  select * into c
    from public.contracts
   where id = p_contract_id
   for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if c.earner_user_id is distinct from p_earner_user_id then
    return jsonb_build_object('status', 'not_owner');
  end if;

  if c.invite_token_used_at is null or c.hirer_email is null then
    return jsonb_build_object('status', 'not_accepted');
  end if;

  -- OD-4 A: an agreement accepted by a verified counterpart account cannot be
  -- converted into or supplemented by a guest capability token.
  if c.counterpart_account_id is not null then
    return jsonb_build_object('status', 'counterpart_account_bound');
  end if;

  select e.event_hash into v_tip
    from public.events e
   where e.contract_id = c.id::text
     and e.event_hash is not null
   order by e.created_at desc, e.id desc
   limit 1;

  if coalesce(v_tip, 'GENESIS') is distinct from coalesce(p_prev_event_hash, 'GENESIS') then
    return jsonb_build_object('status', 'chain_conflict');
  end if;

  update public.contracts
     set guest_access_token            = p_guest_token::uuid,
         guest_access_token_expires_at = p_guest_token_expires
   where id = c.id;

  insert into public.events
  select *
    from jsonb_populate_record(
      null::public.events,
      p_event || jsonb_build_object('server_recorded_at', now())
    )
  returning * into v_event;

  return jsonb_build_object(
    'status', 'reissued',
    'event',  to_jsonb(v_event)
  );
end;
$$;

revoke all on function public.reissue_guest_access(uuid, uuid, text, timestamptz, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.reissue_guest_access(uuid, uuid, text, timestamptz, text, jsonb)
  to service_role;

-- OD-5b: service_role POST RPC for guest-contract-events contract lookup so
-- `guest_access_token` is never passed in a PostgREST GET URL query string.
-- Returns the exact 14-column projection guest-contract-events needs (never
-- `guest_access_token` or `invite_token`), or NULL when not found.
create or replace function public.lookup_guest_contract_by_token(
  p_guest_token uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c record;
begin
  if p_guest_token is null then
    return null;
  end if;

  select
    id,
    project_name,
    dod,
    amount_jpy,
    amount_minor,
    currency,
    deadline,
    state,
    performed_by,
    earner_user_id,
    counterpart_account_id,
    earner_display_name,
    hirer_email,
    guest_access_token_expires_at
  into c
  from public.contracts
  where guest_access_token = p_guest_token
  limit 1;

  if not found then
    return null;
  end if;

  return jsonb_build_object(
    'id',                            c.id,
    'project_name',                  c.project_name,
    'dod',                           c.dod,
    'amount_jpy',                    c.amount_jpy,
    'amount_minor',                  c.amount_minor,
    'currency',                      c.currency,
    'deadline',                      c.deadline,
    'state',                         c.state,
    'performed_by',                  c.performed_by,
    'earner_user_id',                c.earner_user_id,
    'counterpart_account_id',        c.counterpart_account_id,
    'earner_display_name',           c.earner_display_name,
    'hirer_email',                   c.hirer_email,
    'guest_access_token_expires_at', c.guest_access_token_expires_at
  );
end;
$$;

revoke all on function public.lookup_guest_contract_by_token(uuid)
  from public, anon, authenticated;
grant execute on function public.lookup_guest_contract_by_token(uuid)
  to service_role;

-- ── Apply-time self-test (TF971..TF972) ─────────────────────────────────────
do $$
declare
  r text;
  f text;
  v_rpcs constant text[] := array[
    'public.reissue_guest_access(uuid,uuid,text,timestamptz,text,jsonb)',
    'public.lookup_guest_contract_by_token(uuid)'
  ];
begin
  foreach f in array v_rpcs loop
    foreach r in array array['anon', 'authenticated', 'public'] loop
      if has_function_privilege(r, f, 'EXECUTE') then
        raise exception 'SELF-TEST FAILED: % may execute %', r, f using errcode = 'TF971';
      end if;
    end loop;
    if not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: service_role cannot execute %', f using errcode = 'TF971';
    end if;
    if exists (select 1 from pg_proc p where p.oid = f::regprocedure
               and (not p.prosecdef or not ('search_path=""' = any(coalesce(p.proconfig, '{}'))))) then
      raise exception 'SELF-TEST FAILED: % is not SECURITY DEFINER with empty search_path', f
        using errcode = 'TF972';
    end if;
  end loop;
end
$$;
