-- Tamper evidence, Lean v1: isolation guard for the cutoff reads (Codex T378, T472).
-- 20261213090000/100000/110000 are applied on E2E (0 rows) and are not edited.
--
-- Key admission (signing_keys_guard) and checkpoint_record read the committed
-- cutoff (max checkpoints.created_at) and the key rows after taking the shared
-- advisory lock. Under READ COMMITTED each of those statements takes a fresh
-- snapshot after the lock, so it sees every checkpoint committed before it.
-- Under REPEATABLE READ or SERIALIZABLE the snapshot is fixed at the
-- transaction's first statement and can predate a checkpoint committed while
-- the transaction waited, so a key row could land inside a signed cutoff.
-- Both paths therefore refuse to run unless the transaction is READ COMMITTED
-- (TF023), rather than trust a stale snapshot.
--
-- No data changes. Rollback while 0 rows: re-run the two function bodies of 20261213110000.

create or replace function public.checkpoint_require_read_committed()
returns void language plpgsql set search_path = '' as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'checkpoint evidence requires READ COMMITTED, not %', current_setting('transaction_isolation')
      using errcode = 'TF023';
  end if;
end $$;

create or replace function public.signing_keys_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_cutoff timestamptz;
begin
  perform public.checkpoint_require_read_committed();
  -- Same lock as checkpoint_record: no key is admitted while a checkpoint is being recorded.
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  new.recorded_at := date_trunc('milliseconds', clock_timestamp());
  -- A fresh READ COMMITTED snapshot, taken after the lock: every committed checkpoint is visible.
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

-- checkpoint_record: the v3 body, guarded. Locks are still taken before the advisory lock.
do $$
declare
  v_src text;
begin
  select pg_get_functiondef('public.checkpoint_record(jsonb, jsonb, text)'::regprocedure) into v_src;
  if position('checkpoint_require_read_committed' in v_src) > 0 then
    return;
  end if;
  v_src := replace(v_src,
    '  lock table public.events, public.signing_keys in share mode;',
    '  perform public.checkpoint_require_read_committed();' || chr(10) || '  lock table public.events, public.signing_keys in share mode;');
  if position('checkpoint_require_read_committed' in v_src) = 0 then
    raise exception 'SELF-TEST FAILED: could not place the isolation guard in checkpoint_record';
  end if;
  execute v_src;
end $$;

revoke all on function public.checkpoint_require_read_committed() from public, anon, authenticated;
revoke all on function public.signing_keys_guard() from public, anon, authenticated;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
begin
  if position('checkpoint_require_read_committed' in pg_get_functiondef('public.checkpoint_record(jsonb, jsonb, text)'::regprocedure)) = 0
     or position('checkpoint_require_read_committed' in pg_get_functiondef('public.signing_keys_guard()'::regprocedure)) = 0 then
    raise exception 'SELF-TEST FAILED: isolation guard missing';
  end if;
  if has_function_privilege('anon', 'public.checkpoint_record(jsonb, jsonb, text)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.checkpoint_record(jsonb, jsonb, text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.checkpoint_record(jsonb, jsonb, text)', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: checkpoint_record ACL changed';
  end if;
end $$;
