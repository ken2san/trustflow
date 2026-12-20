-- Tamper evidence, Lean v1: key admission is serialised with the recorder (Codex T376, T470).
-- 20261213090000 and 20261213100000 are applied on E2E (0 rows) and are not edited.
--
--   #1 A checkpoint commits to the key rows recorded at or before its created_at.
--      That membership must never change after commit, so:
--        * signing_keys.recorded_at is set by the server (clock_timestamp,
--          millisecond precision) in the insert trigger; any supplied value
--          is overwritten;
--        * key admission takes the recorder's advisory lock, and a key row is
--          refused unless its recorded_at is strictly after the last committed
--          checkpoint's created_at;
--        * checkpoint_record refuses a future created_at (no forward slack), and
--          takes its table locks before the advisory lock, the same order an
--          admitting insert uses (row lock on signing_keys, then the advisory
--          lock), so the two cannot deadlock.
--      A later key row can therefore never fall inside an already signed cutoff,
--      and Authenticate(C) of every historical checkpoint keeps recomputing.
--   #3 One unsigned setup key per purpose is enforced by a partial unique
--      index, not only by the trigger's query (which concurrent inserts could
--      both pass).
--
-- No data changes. Rollback while 0 rows: restore the 20261213090000 trigger
-- function and the 20261213100000 checkpoint_record; drop the index.

create unique index signing_keys_one_setup_per_purpose on public.signing_keys (purpose)
  where kind = 'key' and authorized_by is null;

create or replace function public.signing_keys_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_cutoff timestamptz;
begin
  -- Same lock as checkpoint_record: no key is admitted while a checkpoint is being recorded.
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  new.recorded_at := date_trunc('milliseconds', clock_timestamp());
  select max(c.created_at) into v_cutoff from public.checkpoints c;
  if v_cutoff is not null and new.recorded_at <= v_cutoff then
    raise exception 'key row would fall inside the signed cutoff %; retry', v_cutoff using errcode = 'TF022';
  end if;
  if new.kind = 'key' then
    if new.key_id <> 'ed25519:' || left(encode(sha256(decode(new.public_key, 'hex')), 'hex'), 16) then
      raise exception 'key_id does not derive from public_key' using errcode = 'TF021';
    end if;
    if new.authorized_by is null and exists (
      select 1 from public.signing_keys k where k.kind = 'key' and k.authorized_by is null and k.purpose = new.purpose) then
      raise exception 'only one unauthorized setup key per purpose' using errcode = 'TF021';
    end if;
  elsif not exists (select 1 from public.signing_keys k where k.kind = 'key' and k.key_id = new.key_id) then
    raise exception 'status row for an unknown key' using errcode = 'TF021';
  end if;
  if new.authorized_by is not null and not exists (
    select 1 from public.signing_keys k where k.kind = 'key' and k.key_id = new.authorized_by) then
    raise exception 'authorized_by is not a known key' using errcode = 'TF021';
  end if;
  return new;
end $$;

-- checkpoint_record from 20261213100000 with two changes: table locks are taken
-- before the advisory lock, and a created_at in the future is refused.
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
  -- Freeze every input, then serialise recorders and key admission.
  lock table public.events, public.signing_keys in share mode;
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));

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
  -- No future cutoff: a key admitted later always gets a recorded_at after it.
  if v_created > clock_timestamp() or v_created < clock_timestamp() - interval '5 minutes' then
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

revoke all on function public.signing_keys_guard() from public, anon, authenticated;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if has_function_privilege(r, 'public.checkpoint_record(jsonb, jsonb, text)', 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % can execute checkpoint_record', r;
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.checkpoint_record(jsonb, jsonb, text)', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: service_role cannot execute checkpoint_record';
  end if;
  if not exists (select 1 from pg_indexes where indexname = 'signing_keys_one_setup_per_purpose') then
    raise exception 'SELF-TEST FAILED: setup-key index missing';
  end if;
end $$;
