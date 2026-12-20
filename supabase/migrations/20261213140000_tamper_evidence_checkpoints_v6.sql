-- Tamper evidence, Lean v1: terminal "unanchorable" mark for a checkpoint whose
-- signing key is compromised (Codex T383, T474 follow-up; Kenji decision
-- 2026-12-08 2:18 PM ET). 20261213090000 … 130000 are applied on E2E (0 rows)
-- and are not edited.
--
-- A checkpoint whose key has a compromise already in effect can never be
-- anchored again (every future genTime is at or after the compromise), so it
-- would sit at the head of the pending queue for ever. It is marked, append
-- only and permanently, in checkpoint_unanchorable; pending excludes it, so later
-- checkpoints anchor and recovery-key signing proceeds. The checkpoint row itself
-- is never changed. Re-attestation with the recovery key is deferred.
--
-- Only the recorder functions (security definer, under the recorder lock) write
-- the mark, and only when the compromise rule holds: a 'compromised' status row
-- for the checkpoint's key with effective_at <= now. No role has INSERT.
-- checkpoint_anchor_record now acknowledges success with seq, checkpoint_hash
-- and the anchor id on both success paths.
--
-- No data changes. Rollback while 0 rows: drop checkpoint_mark_unanchorable and
-- checkpoint_unanchorable, re-run checkpoint_prepare (20261213100000) and
-- checkpoint_anchor_record (20261213130000).

create table public.checkpoint_unanchorable (
  seq                    bigint primary key references public.checkpoints(seq),
  checkpoint_hash        text not null check (checkpoint_hash ~ '^[0-9a-f]{64}$'),
  reason                 text not null check (reason = 'key_compromised'),
  key_id                 text not null,
  compromise_effective_at timestamptz not null,
  recorded_at            timestamptz not null default clock_timestamp()
);
create rule no_update_checkpoint_unanchorable as on update to public.checkpoint_unanchorable do instead nothing;
create rule no_delete_checkpoint_unanchorable as on delete to public.checkpoint_unanchorable do instead nothing;
create trigger checkpoint_unanchorable_no_truncate before truncate on public.checkpoint_unanchorable
  for each statement execute function public.checkpoint_evidence_no_truncate();
alter table public.checkpoint_unanchorable enable row level security;
revoke all on public.checkpoint_unanchorable from public, anon, authenticated, service_role;
grant select on public.checkpoint_unanchorable to service_role;

/** The mark, if the rule holds. Caller holds the recorder lock. Returns the effective compromise or null. */
create function public.checkpoint_unanchorable_mark(p_seq bigint)
returns timestamptz language plpgsql security definer set search_path = '' as $$
declare
  v_cp public.checkpoints;
  v_at timestamptz;
begin
  select * into v_cp from public.checkpoints c where c.seq = p_seq;
  if v_cp.seq is null then
    return null;
  end if;
  select min(s.effective_at) into v_at from public.signing_keys s
    where s.kind = 'status' and s.status = 'compromised' and s.key_id = v_cp.key_id and s.effective_at <= clock_timestamp();
  if v_at is null then
    return null;
  end if;
  -- Callers hold the recorder lock and the per-seq lock: the existence check cannot race.
  -- (ON CONFLICT is not allowed on a table with rules.)
  if not exists (select 1 from public.checkpoint_unanchorable u where u.seq = v_cp.seq) then
    insert into public.checkpoint_unanchorable (seq, checkpoint_hash, reason, key_id, compromise_effective_at)
    values (v_cp.seq, v_cp.checkpoint_hash, 'key_compromised', v_cp.key_id, v_at);
  end if;
  return v_at;
end $$;

/** Mark a pending checkpoint unanchorable when its key's compromise is already in effect. */
create function public.checkpoint_mark_unanchorable(p_seq bigint, p_checkpoint_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_at timestamptz;
begin
  perform public.checkpoint_require_read_committed();
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  perform pg_advisory_xact_lock(hashtextextended('public.checkpoint_anchor_record:' || p_seq::text, 0));
  if not exists (select 1 from public.checkpoints c where c.seq = p_seq and c.checkpoint_hash = p_checkpoint_hash) then
    return jsonb_build_object('status', 'refused', 'reason', 'checkpoint_mismatch', 'seq', p_seq, 'checkpoint_hash', p_checkpoint_hash);
  end if;
  if exists (select 1 from public.checkpoint_unanchorable u where u.seq = p_seq) then
    return jsonb_build_object('status', 'already_marked', 'seq', p_seq, 'checkpoint_hash', p_checkpoint_hash);
  end if;
  if exists (select 1 from public.checkpoint_anchors a where a.seq = p_seq and a.kind = 'rfc3161') then
    return jsonb_build_object('status', 'refused', 'reason', 'already_anchored', 'seq', p_seq, 'checkpoint_hash', p_checkpoint_hash);
  end if;
  v_at := public.checkpoint_unanchorable_mark(p_seq);
  if v_at is null then
    return jsonb_build_object('status', 'refused', 'reason', 'not_compromised', 'seq', p_seq, 'checkpoint_hash', p_checkpoint_hash);
  end if;
  return jsonb_build_object('status', 'marked', 'seq', p_seq, 'checkpoint_hash', p_checkpoint_hash,
    'compromise_effective_at', public.checkpoint_ts(v_at));
end $$;

create or replace function public.checkpoint_anchor_record(p_seq bigint, p_checkpoint_hash text, p_tsa_url text,
  p_token_der_b64 text, p_gen_time timestamptz, p_tsa_chain_pem text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_key text;
  v_ack jsonb := jsonb_build_object('seq', p_seq, 'checkpoint_hash', p_checkpoint_hash);
begin
  perform public.checkpoint_require_read_committed();
  -- Key admission takes this lock: no status row commits while the anchor is decided.
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  perform pg_advisory_xact_lock(hashtextextended('public.checkpoint_anchor_record:' || p_seq::text, 0));
  select c.key_id into v_key from public.checkpoints c where c.seq = p_seq and c.checkpoint_hash = p_checkpoint_hash;
  if v_key is null then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'checkpoint_mismatch');
  end if;
  select a.id into v_id from public.checkpoint_anchors a where a.seq = p_seq and a.kind = 'rfc3161';
  if v_id is not null then
    return v_ack || jsonb_build_object('status', 'already_anchored', 'id', v_id);
  end if;
  if exists (select 1 from public.checkpoint_unanchorable u where u.seq = p_seq) then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'key_compromised', 'unanchorable', true);
  end if;
  if exists (select 1 from public.signing_keys s where s.kind = 'status' and s.status = 'compromised'
      and s.key_id = v_key and s.effective_at <= p_gen_time) then
    -- Marked only if the compromise is in effect now (no later timestamp can help).
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'key_compromised',
      'unanchorable', public.checkpoint_unanchorable_mark(p_seq) is not null);
  end if;
  insert into public.checkpoint_anchors (seq, kind, tsa_url, token_der, gen_time, tsa_chain_pem)
  values (p_seq, 'rfc3161', p_tsa_url, decode(p_token_der_b64, 'base64'), p_gen_time, p_tsa_chain_pem)
  returning id into v_id;
  return v_ack || jsonb_build_object('status', 'anchored', 'id', v_id);
exception
  when unique_violation then
    select a.id into v_id from public.checkpoint_anchors a where a.seq = p_seq and a.kind = 'rfc3161';
    return v_ack || jsonb_build_object('status', 'already_anchored', 'id', v_id);
  when invalid_parameter_value or check_violation then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'malformed');
end $$;

-- prepare: pending excludes marked checkpoints; the marks are listed.
do $$
declare
  v_src text;
  v_old constant text := 'where not exists (select 1 from public.checkpoint_anchors a where a.seq = c.seq and a.kind = ''rfc3161'')), ''[]''::jsonb),';
begin
  select pg_get_functiondef('public.checkpoint_prepare()'::regprocedure) into v_src;
  if position('checkpoint_unanchorable' in v_src) > 0 then
    return;
  end if;
  if position(v_old in v_src) = 0 then
    raise exception 'SELF-TEST FAILED: checkpoint_prepare is not the v2 body';
  end if;
  v_src := replace(v_src, v_old,
    'where not exists (select 1 from public.checkpoint_anchors a where a.seq = c.seq and a.kind = ''rfc3161'')' || chr(10) ||
    '        and not exists (select 1 from public.checkpoint_unanchorable u where u.seq = c.seq)), ''[]''::jsonb),' || chr(10) ||
    '    ''unanchorable'', coalesce((select jsonb_agg(jsonb_build_object(''seq'', u.seq, ''checkpoint_hash'', u.checkpoint_hash,' || chr(10) ||
    '        ''reason'', u.reason, ''key_id'', u.key_id, ''compromise_effective_at'', public.checkpoint_ts(u.compromise_effective_at)) order by u.seq)' || chr(10) ||
    '      from public.checkpoint_unanchorable u), ''[]''::jsonb),');
  execute v_src;
end $$;

revoke all on function public.checkpoint_unanchorable_mark(bigint) from public, anon, authenticated, service_role;
revoke all on function public.checkpoint_mark_unanchorable(bigint, text) from public, anon, authenticated;
grant execute on function public.checkpoint_mark_unanchorable(bigint, text) to service_role;
revoke all on function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) from public, anon, authenticated;
grant execute on function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) to service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  f text;
begin
  if position('checkpoint_unanchorable' in pg_get_functiondef('public.checkpoint_prepare()'::regprocedure)) = 0 then
    raise exception 'SELF-TEST FAILED: prepare does not exclude unanchorable checkpoints';
  end if;
  if (select provolatile from pg_proc where oid = 'public.checkpoint_prepare()'::regprocedure) <> 's' then
    raise exception 'SELF-TEST FAILED: checkpoint_prepare is not STABLE';
  end if;
  if has_table_privilege('service_role', 'public.checkpoint_unanchorable', 'INSERT')
     or has_table_privilege('anon', 'public.checkpoint_unanchorable', 'SELECT')
     or has_table_privilege('authenticated', 'public.checkpoint_unanchorable', 'SELECT')
     or not has_table_privilege('service_role', 'public.checkpoint_unanchorable', 'SELECT') then
    raise exception 'SELF-TEST FAILED: checkpoint_unanchorable grants';
  end if;
  if has_function_privilege('service_role', 'public.checkpoint_unanchorable_mark(bigint)', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: the mark helper is callable directly';
  end if;
  foreach f in array array['public.checkpoint_mark_unanchorable(bigint, text)',
    'public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)', 'public.checkpoint_prepare()'] loop
    if has_function_privilege('anon', f, 'EXECUTE') or has_function_privilege('authenticated', f, 'EXECUTE')
       or not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % ACL', f;
    end if;
  end loop;
end $$;
