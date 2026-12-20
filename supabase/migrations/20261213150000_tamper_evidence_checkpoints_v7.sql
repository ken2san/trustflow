-- Tamper evidence, Lean v1: a permanent unanchorable mark only from a verified,
-- recovery-authorized compromise row (Codex T384, T477). 20261213090000 … 140000
-- are applied on E2E (0 rows) and are not edited.
--
-- v6 wrote the mark from any 'compromised' status row in effect, but SQL cannot
-- verify the row's Ed25519 authorization: signing_keys_guard checks shape and
-- references only. The mark is irreversible, so:
--   * the signer verifies the compromise row under a recovery key pinned in its
--     code, then passes the row's authorized_by, authorization_signature and
--     effective_at;
--   * checkpoint_mark_unanchorable re-reads the key's compromise row (at most one
--     per key, unique index) under the recorder lock and writes the mark only if
--     that row is exactly the one the signer verified, is in effect now, and is
--     authorized by a key of purpose 'recovery'. The mark stores the row's
--     authorizer and signature, so it names the evidence it rests on;
--   * checkpoint_anchor_record no longer writes a mark. A compromise at or before
--     genTime still refuses the anchor (fail closed), with unanchorable = true only
--     when the checkpoint is already marked.
--
-- No data changes (the mark table has 0 rows). Rollback while 0 rows: drop the
-- two new columns and the 5-argument function, then re-run checkpoint_anchor_record,
-- checkpoint_unanchorable_mark and checkpoint_mark_unanchorable from 20261213140000.

do $$
begin
  if exists (select 1 from public.checkpoint_unanchorable) then
    raise exception 'v7 expects no unanchorable marks yet';
  end if;
end $$;

alter table public.checkpoint_unanchorable
  add column status_authorized_by text not null check (status_authorized_by ~ '^ed25519:[0-9a-f]{16}$'),
  add column status_authorization_signature text not null check (status_authorization_signature ~ '^[0-9a-f]{128}$');

-- The anchor RPC: as v6, but it never marks.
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
    -- Fail closed, but no mark: SQL cannot verify the row's authorization (T477).
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'key_compromised', 'unanchorable', false);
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

drop function public.checkpoint_mark_unanchorable(bigint, text);
drop function public.checkpoint_unanchorable_mark(bigint);

/**
 * Mark a pending checkpoint unanchorable, bound to the exact compromise row the
 * signer verified under its pinned recovery key.
 */
create function public.checkpoint_mark_unanchorable(p_seq bigint, p_checkpoint_hash text,
  p_status_authorized_by text, p_status_authorization_signature text, p_status_effective_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_key text;
  v_st public.signing_keys;
  v_ack jsonb := jsonb_build_object('seq', p_seq, 'checkpoint_hash', p_checkpoint_hash);
begin
  perform public.checkpoint_require_read_committed();
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  perform pg_advisory_xact_lock(hashtextextended('public.checkpoint_anchor_record:' || p_seq::text, 0));
  select c.key_id into v_key from public.checkpoints c where c.seq = p_seq and c.checkpoint_hash = p_checkpoint_hash;
  if v_key is null then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'checkpoint_mismatch');
  end if;
  if exists (select 1 from public.checkpoint_unanchorable u where u.seq = p_seq) then
    return v_ack || jsonb_build_object('status', 'already_marked');
  end if;
  if exists (select 1 from public.checkpoint_anchors a where a.seq = p_seq and a.kind = 'rfc3161') then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'already_anchored');
  end if;
  -- At most one compromise row per key (signing_keys_one_status), re-read under the lock.
  select s.* into v_st from public.signing_keys s
    where s.kind = 'status' and s.status = 'compromised' and s.key_id = v_key;
  if v_st.id is null or v_st.effective_at > clock_timestamp() then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'not_compromised');
  end if;
  if v_st.authorized_by is distinct from p_status_authorized_by
     or v_st.authorization_signature is distinct from p_status_authorization_signature
     or v_st.effective_at is distinct from p_status_effective_at then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'status_mismatch');
  end if;
  if not exists (select 1 from public.signing_keys k
      where k.kind = 'key' and k.key_id = v_st.authorized_by and k.purpose = 'recovery') then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'not_recovery_authorized');
  end if;
  insert into public.checkpoint_unanchorable (seq, checkpoint_hash, reason, key_id, compromise_effective_at,
    status_authorized_by, status_authorization_signature)
  select c.seq, c.checkpoint_hash, 'key_compromised', c.key_id, v_st.effective_at, v_st.authorized_by, v_st.authorization_signature
  from public.checkpoints c where c.seq = p_seq;
  return v_ack || jsonb_build_object('status', 'marked', 'compromise_effective_at', public.checkpoint_ts(v_st.effective_at));
end $$;

revoke all on function public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz) to service_role;
revoke all on function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) from public, anon, authenticated;
grant execute on function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) to service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  f text;
begin
  if to_regprocedure('public.checkpoint_mark_unanchorable(bigint, text)') is not null
     or to_regprocedure('public.checkpoint_unanchorable_mark(bigint)') is not null then
    raise exception 'SELF-TEST FAILED: an unbound mark path remains';
  end if;
  if position('checkpoint_unanchorable_mark' in pg_get_functiondef(
       'public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)'::regprocedure)) > 0 then
    raise exception 'SELF-TEST FAILED: the anchor RPC still marks';
  end if;
  if has_table_privilege('service_role', 'public.checkpoint_unanchorable', 'INSERT') then
    raise exception 'SELF-TEST FAILED: checkpoint_unanchorable is writable';
  end if;
  foreach f in array array['public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)',
    'public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)'] loop
    if has_function_privilege('anon', f, 'EXECUTE') or has_function_privilege('authenticated', f, 'EXECUTE')
       or not has_function_privilege('service_role', f, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % ACL', f;
    end if;
  end loop;
end $$;
