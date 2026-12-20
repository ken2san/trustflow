-- Tamper evidence, Lean v1: forward fixes to 20261213090000 (Codex T374, T468).
-- That migration is applied on E2E with 0 rows and is not edited.
--
--   #1 checkpoint_record checks the header's JSON types and canonical integer
--      values, then hashes and stores the TYPED values (the same header the
--      row readback reconstructs), not the caller's JSON text.
--   #2 key-history status rows sort by (recorded_at, key_id, status): a total
--      order even for two statuses of one key in the same millisecond. Same
--      rule in checkpointCanonical.ts and design §1.
--   #3 checkpoint_prepare is STABLE, so all of its reads share one snapshot.
--      checkpoint_record takes SHARE locks on events and signing_keys after
--      the recorder lock, so every input it checks is frozen until it commits
--      (concurrent event and key inserts wait, for milliseconds, once a run).
--   #4 checkpoint_anchor_record is bound to the expected checkpoint_hash,
--      serialised per seq, and idempotent: one baseline (rfc3161) anchor per
--      checkpoint, enforced by a unique index; a retry returns already_anchored.
--   #7 one integer limit (the integer maximum 2147483647) for seq, tree_size
--      and event_count, as in checkpointCanonical.ts.
--
-- No table data, event or hash changes. Rollback: re-run the function bodies of
-- 20261213090000 and drop checkpoint_anchors_one_baseline (only while 0 rows).

-- #4: at most one baseline anchor per checkpoint. Later evidence (renewal)
-- will use another kind and stays append-only beside it.
create unique index checkpoint_anchors_one_baseline on public.checkpoint_anchors (seq) where kind = 'rfc3161';

-- #2: status tie-breaker.
create or replace function public.checkpoint_key_history_hash(p_at timestamptz)
returns text language sql stable set search_path = '' as $$
  select encode(sha256(convert_to(
    'tf-key-history/v1' || chr(10)
    || coalesce((
      select string_agg(concat_ws(chr(9), 'key', k.key_id, k.alg, k.purpose, k.public_key,
        public.checkpoint_ts(k.valid_from), coalesce(k.authorized_by, '-'), coalesce(k.authorization_signature, '-')) || chr(10), ''
        order by k.valid_from, k.key_id collate "C")
      from public.signing_keys k where k.kind = 'key' and k.recorded_at <= p_at), '')
    || coalesce((
      select string_agg(concat_ws(chr(9), 'status', k.key_id, k.status, public.checkpoint_ts(k.effective_at),
        public.checkpoint_ts(k.recorded_at), k.authorized_by, k.authorization_signature) || chr(10), ''
        order by k.recorded_at, k.key_id collate "C", k.status collate "C")
      from public.signing_keys k where k.kind = 'status' and k.recorded_at <= p_at), ''),
    'UTF8')), 'hex')
$$;

-- #3: one snapshot for every read (STABLE functions use the calling query's snapshot).
create or replace function public.checkpoint_prepare()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_now timestamptz := date_trunc('milliseconds', clock_timestamp());
  v_prev public.checkpoints;
begin
  select * into v_prev from public.checkpoints order by seq desc limit 1;
  return jsonb_build_object(
    'now', public.checkpoint_ts(v_now),
    'next_seq', coalesce(v_prev.seq, 0) + 1,
    'previous', case when v_prev.seq is null then null else public.checkpoint_row_json(v_prev) end,
    'pending', coalesce((
      select jsonb_agg(public.checkpoint_row_json(c) order by c.seq)
      from public.checkpoints c
      where not exists (select 1 from public.checkpoint_anchors a where a.seq = c.seq and a.kind = 'rfc3161')), '[]'::jsonb),
    'recheck_events', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', e.id, 'type', e.type, 'contract_id', e.contract_id, 'actor_id', e.actor_id, 'dod_hash', e.dod_hash,
          'created_at', e.created_at, 'prev_event_hash', e.prev_event_hash, 'payload_hash', e.payload_hash,
          'agreement_hash', e.agreement_hash, 'hash_version', e.hash_version, 'credential_id', e.credential_id,
          'issuer_kind', e.issuer_kind, 'event_hash', e.event_hash)
        order by e.contract_id, e.created_at, e.id)
      from public.events e
      where v_prev.seq is not null
        and e.contract_id in (select l->>'contract_id' from jsonb_array_elements(v_prev.leaves) l)), '[]'::jsonb),
    'leaves', coalesce((
      select jsonb_agg(jsonb_build_object('contract_id', s.contract_id, 'head_event_id', s.head_event_id,
          'head_event_hash', s.head_event_hash, 'event_count', s.event_count) order by s.contract_id collate "C")
      from public.checkpoint_leaf_set(v_now) s where s.qualifies), '[]'::jsonb),
    'uncovered', (select count(*) from public.checkpoint_leaf_set(v_now) s where not s.qualifies),
    'key_rows', coalesce((
      select jsonb_agg(case when k.kind = 'key' then jsonb_build_object(
          'kind', 'key', 'key_id', k.key_id, 'alg', k.alg, 'purpose', k.purpose, 'public_key', k.public_key,
          'valid_from', public.checkpoint_ts(k.valid_from), 'authorized_by', k.authorized_by,
          'authorization_signature', k.authorization_signature, 'recorded_at', public.checkpoint_ts(k.recorded_at))
        else jsonb_build_object(
          'kind', 'status', 'key_id', k.key_id, 'status', k.status, 'effective_at', public.checkpoint_ts(k.effective_at),
          'recorded_at', public.checkpoint_ts(k.recorded_at), 'authorized_by', k.authorized_by,
          'authorization_signature', k.authorization_signature) end order by k.id)
      from public.signing_keys k), '[]'::jsonb));
end $$;

-- #1, #3, #7: typed header, frozen inputs, one integer limit.
create or replace function public.checkpoint_record(p_header jsonb, p_leaves jsonb, p_signature text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_prev public.checkpoints;
  v_created timestamptz;
  v_seq bigint;
  v_tree integer;
  v_typed jsonb;
  v_hash text;
  v_expected jsonb;
  f text;
begin
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  -- Freeze every input: no event or key row can be added until this commits.
  lock table public.events, public.signing_keys in share mode;

  if jsonb_typeof(p_header) is distinct from 'object' or jsonb_typeof(p_leaves) is distinct from 'array'
     or p_signature is null or p_signature !~ '^[0-9a-f]{128}$' then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed');
  end if;
  foreach f in array array['checkpoint_version', 'seq', 'tree_size'] loop
    if jsonb_typeof(p_header->f) is distinct from 'number' or (p_header->>f) !~ '^(0|[1-9][0-9]{0,9})$'
       or (p_header->>f)::bigint > 2147483647 then
      return jsonb_build_object('status', 'refused', 'reason', 'malformed', 'field', f);
    end if;
  end loop;
  foreach f in array array['hash_alg', 'sig_alg', 'created_at', 'root', 'prev_checkpoint_hash', 'key_id', 'key_history_hash', 'checkpoint_hash'] loop
    if jsonb_typeof(p_header->f) is distinct from 'string' then
      return jsonb_build_object('status', 'refused', 'reason', 'malformed', 'field', f);
    end if;
  end loop;
  if (p_header->>'checkpoint_version') <> '1' or (p_header->>'hash_alg') <> 'sha-256' or (p_header->>'sig_alg') <> 'ed25519' then
    return jsonb_build_object('status', 'refused', 'reason', 'unsupported_version');
  end if;
  if (p_header->>'root') !~ '^[0-9a-f]{64}$' or (p_header->>'key_history_hash') !~ '^[0-9a-f]{64}$'
     or (p_header->>'checkpoint_hash') !~ '^[0-9a-f]{64}$' or (p_header->>'key_id') !~ '^ed25519:[0-9a-f]{16}$'
     or (p_header->>'prev_checkpoint_hash') !~ '^(GENESIS|[0-9a-f]{64})$'
     or (p_header->>'created_at') !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$' then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed');
  end if;
  begin
    v_created := (p_header->>'created_at')::timestamptz;
  exception when others then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed', 'field', 'created_at');
  end;
  if public.checkpoint_ts(v_created) <> (p_header->>'created_at') then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed', 'field', 'created_at');
  end if;
  v_seq := (p_header->>'seq')::bigint;
  v_tree := (p_header->>'tree_size')::integer;

  select * into v_prev from public.checkpoints order by seq desc limit 1;
  if v_seq <> coalesce(v_prev.seq, 0) + 1
     or (p_header->>'prev_checkpoint_hash') <> coalesce(v_prev.checkpoint_hash, 'GENESIS') then
    return jsonb_build_object('status', 'refused', 'reason', 'already_done');
  end if;
  if v_prev.seq is not null and v_created < v_prev.created_at + interval '1 hour' then
    return jsonb_build_object('status', 'refused', 'reason', 'too_soon');
  end if;
  if v_created > clock_timestamp() + interval '1 minute' or v_created < clock_timestamp() - interval '5 minutes' then
    return jsonb_build_object('status', 'refused', 'reason', 'created_at_out_of_window');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('contract_id', s.contract_id, 'head_event_id', s.head_event_id,
      'head_event_hash', s.head_event_hash, 'event_count', s.event_count) order by s.contract_id collate "C"), '[]'::jsonb)
    into v_expected
    from public.checkpoint_leaf_set(v_created) s where s.qualifies;
  if v_expected <> p_leaves or jsonb_array_length(v_expected) <> v_tree then
    return jsonb_build_object('status', 'refused', 'reason', 'stale_leaf');
  end if;
  if (p_header->>'key_history_hash') <> public.checkpoint_key_history_hash(v_created) then
    return jsonb_build_object('status', 'refused', 'reason', 'key_history_mismatch');
  end if;
  if not exists (
    select 1 from public.signing_keys k
    where k.kind = 'key' and k.key_id = p_header->>'key_id' and k.purpose = 'signing'
      and k.valid_from <= v_created and k.recorded_at <= v_created
      and not exists (select 1 from public.signing_keys s where s.kind = 'status' and s.key_id = k.key_id
        and s.effective_at <= v_created and s.recorded_at <= v_created)) then
    return jsonb_build_object('status', 'refused', 'reason', 'signing_key_not_active');
  end if;
  -- Hash the typed values, exactly what checkpoint_row_json reads back.
  v_typed := jsonb_build_object(
    'checkpoint_version', 1, 'hash_alg', 'sha-256', 'sig_alg', 'ed25519', 'seq', v_seq,
    'created_at', public.checkpoint_ts(v_created), 'tree_size', v_tree, 'root', p_header->>'root',
    'prev_checkpoint_hash', p_header->>'prev_checkpoint_hash', 'key_id', p_header->>'key_id',
    'key_history_hash', p_header->>'key_history_hash');
  v_hash := encode(sha256(convert_to(public.checkpoint_payload(v_typed), 'UTF8')), 'hex');
  if v_hash <> (p_header->>'checkpoint_hash') then
    return jsonb_build_object('status', 'refused', 'reason', 'hash_mismatch');
  end if;
  insert into public.checkpoints (seq, checkpoint_version, created_at, tree_size, root, prev_checkpoint_hash,
    key_id, key_history_hash, checkpoint_hash, signature, leaves)
  values (v_seq, 1, v_created, v_tree, v_typed->>'root', v_typed->>'prev_checkpoint_hash',
    v_typed->>'key_id', v_typed->>'key_history_hash', v_hash, p_signature, v_expected);
  return jsonb_build_object('status', 'created', 'seq', v_seq, 'checkpoint_hash', v_hash);
exception
  when unique_violation then return jsonb_build_object('status', 'refused', 'reason', 'already_done');
  when check_violation then return jsonb_build_object('status', 'refused', 'reason', 'malformed');
end $$;

-- #4: bound to the expected checkpoint, serialised per seq, idempotent.
drop function public.checkpoint_anchor_record(bigint, text, text, timestamptz, text);
create function public.checkpoint_anchor_record(p_seq bigint, p_checkpoint_hash text, p_tsa_url text,
  p_token_der_b64 text, p_gen_time timestamptz, p_tsa_chain_pem text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('public.checkpoint_anchor_record:' || p_seq::text, 0));
  if not exists (select 1 from public.checkpoints c where c.seq = p_seq and c.checkpoint_hash = p_checkpoint_hash) then
    return jsonb_build_object('status', 'refused', 'reason', 'checkpoint_mismatch');
  end if;
  select a.id into v_id from public.checkpoint_anchors a where a.seq = p_seq and a.kind = 'rfc3161';
  if v_id is not null then
    return jsonb_build_object('status', 'already_anchored', 'id', v_id);
  end if;
  insert into public.checkpoint_anchors (seq, kind, tsa_url, token_der, gen_time, tsa_chain_pem)
  values (p_seq, 'rfc3161', p_tsa_url, decode(p_token_der_b64, 'base64'), p_gen_time, p_tsa_chain_pem)
  returning id into v_id;
  return jsonb_build_object('status', 'anchored', 'id', v_id);
exception
  when unique_violation then
    return jsonb_build_object('status', 'already_anchored');
  when invalid_parameter_value or check_violation then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed');
end $$;

revoke all on function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) from public, anon, authenticated;
grant execute on function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) to service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  fn text;
  r text;
begin
  foreach fn in array array[
    'public.checkpoint_prepare()', 'public.checkpoint_record(jsonb, jsonb, text)',
    'public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)',
    'public.checkpoint_key_history_hash(timestamptz)', 'public.checkpoint_payload(jsonb)',
    'public.checkpoint_ts(timestamptz)', 'public.checkpoint_leaf_set(timestamptz)'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if has_function_privilege(r, fn, 'EXECUTE') then
        raise exception 'SELF-TEST FAILED: % can execute %', r, fn;
      end if;
    end loop;
  end loop;
  foreach fn in array array['public.checkpoint_prepare()', 'public.checkpoint_record(jsonb, jsonb, text)',
    'public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)'] loop
    if not has_function_privilege('service_role', fn, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: service_role cannot execute %', fn;
    end if;
  end loop;
  if (select provolatile from pg_proc where oid = 'public.checkpoint_prepare()'::regprocedure) <> 's' then
    raise exception 'SELF-TEST FAILED: checkpoint_prepare is not STABLE (one snapshot)';
  end if;
  if to_regprocedure('public.checkpoint_anchor_record(bigint, text, text, timestamptz, text)') is not null then
    raise exception 'SELF-TEST FAILED: the unbound anchor RPC still exists';
  end if;
end $$;
