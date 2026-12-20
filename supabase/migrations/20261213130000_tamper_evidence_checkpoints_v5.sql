-- Tamper evidence, Lean v1: live key status at record and anchor time (Codex T381, T474).
-- 20261213090000/100000/110000/120000 are applied on E2E (0 rows) and are not edited.
--
-- checkpoint_record judges the signing key at the proposed cutoff (created_at):
-- status rows recorded after it are, correctly, outside the signed key history.
-- But a retirement or compromise committed between prepare and record, and
-- already effective, must still stop the record. A separate CURRENT-status gate
-- is added after the historical check, read under the recorder lock (key
-- admission takes the same lock, and READ COMMITTED gives a fresh snapshot).
--
-- checkpoint_anchor_record refuses ('key_compromised') when the checkpoint's
-- key has a compromise effective at or before the token's genTime, read under
-- the same lock, so a compromise admitted concurrently is either seen or waits.
-- An existing anchor stays idempotent (already_anchored).
--
-- No data changes. Rollback while 0 rows: re-run checkpoint_record from 20261213120000
-- (v4 patch) and checkpoint_anchor_record from 20261213100000.

do $$
declare
  v_src text;
  v_gate constant text :=
    '  -- T474: the key''s CURRENT status, under the recorder lock: a retirement or compromise' || chr(10) ||
    '  -- already effective refuses, even when recorded after the signed cutoff.' || chr(10) ||
    '  if exists (select 1 from public.signing_keys s where s.kind = ''status'' and s.key_id = p_header->>''key_id''' || chr(10) ||
    '      and s.effective_at <= clock_timestamp()) then' || chr(10) ||
    '    return jsonb_build_object(''status'', ''refused'', ''reason'', ''signing_key_not_active'');' || chr(10) ||
    '  end if;' || chr(10);
begin
  select pg_get_functiondef('public.checkpoint_record(jsonb, jsonb, text)'::regprocedure) into v_src;
  if position('T474: the key''s CURRENT status' in v_src) > 0 then
    return;
  end if;
  if position('checkpoint_require_read_committed' in v_src) = 0 then
    raise exception 'SELF-TEST FAILED: checkpoint_record is not the v4 body';
  end if;
  v_src := replace(v_src, '  v_typed := jsonb_build_object(', v_gate || '  v_typed := jsonb_build_object(');
  if position('T474: the key''s CURRENT status' in v_src) = 0 then
    raise exception 'SELF-TEST FAILED: could not place the current-status gate in checkpoint_record';
  end if;
  execute v_src;
end $$;

create or replace function public.checkpoint_anchor_record(p_seq bigint, p_checkpoint_hash text, p_tsa_url text,
  p_token_der_b64 text, p_gen_time timestamptz, p_tsa_chain_pem text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_key text;
begin
  perform public.checkpoint_require_read_committed();
  -- Key admission takes this lock: no status row commits while the anchor is decided.
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  perform pg_advisory_xact_lock(hashtextextended('public.checkpoint_anchor_record:' || p_seq::text, 0));
  select c.key_id into v_key from public.checkpoints c where c.seq = p_seq and c.checkpoint_hash = p_checkpoint_hash;
  if v_key is null then
    return jsonb_build_object('status', 'refused', 'reason', 'checkpoint_mismatch');
  end if;
  select a.id into v_id from public.checkpoint_anchors a where a.seq = p_seq and a.kind = 'rfc3161';
  if v_id is not null then
    return jsonb_build_object('status', 'already_anchored', 'id', v_id);
  end if;
  if exists (select 1 from public.signing_keys s where s.kind = 'status' and s.status = 'compromised'
      and s.key_id = v_key and s.effective_at <= p_gen_time) then
    return jsonb_build_object('status', 'refused', 'reason', 'key_compromised');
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
  f text;
begin
  if position('T474: the key''s CURRENT status' in pg_get_functiondef('public.checkpoint_record(jsonb, jsonb, text)'::regprocedure)) = 0
     or position('checkpoint_require_read_committed' in pg_get_functiondef('public.checkpoint_record(jsonb, jsonb, text)'::regprocedure)) = 0
     or position('key_compromised' in pg_get_functiondef('public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)'::regprocedure)) = 0 then
    raise exception 'SELF-TEST FAILED: live key-status gates missing';
  end if;
  foreach f in array array['public.checkpoint_record(jsonb, jsonb, text)',
    'public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)'] loop
    if has_function_privilege('anon', f, 'EXECUTE') or has_function_privilege('authenticated', f, 'EXECUTE')
       or not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % ACL changed', f;
    end if;
  end loop;
end $$;
