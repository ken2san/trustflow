-- Tamper evidence, Lean v1: no automatic permanent marking (Codex T386, T479).
-- 20261213090000 … 160000 are applied on E2E (0 rows) and are not edited.
--
-- A maintained strict Ed25519 verifier is not available at the database
-- boundary (pgsodium is not recommended for new use; the PL/pgSQL verifier of
-- v8 does not reject small-order or mixed-order keys). So the irreversible
-- unanchorable mark is no longer written by any API path:
--   * checkpoint_mark_unanchorable is dropped; no role but the owner can write
--     checkpoint_unanchorable (already: service_role has SELECT only);
--   * the v8 verifier functions are dropped;
--   * a mark is admitted only by a reviewed migration (table owner), one row
--     per statement, after the compromise row's recovery authorization has been
--     verified offline. A guard re-checks under the recorder lock what SQL can:
--     the checkpoint and its hash, not anchored, the key's single compromise
--     row in effect and copied exactly, its authorizer a recovery key whose
--     fingerprint is in checkpoint_recovery_pins (the one authoritative pin
--     set, migration-owned) and active at effective_at.
-- The signer halts on any compromise of a pending checkpoint's key until such
-- a migration lands; prepare then excludes the marked checkpoint (Kenji: mark
-- and skip; re-attestation in the next version). See Decisions.md (2026-12-08).
--
-- No data changes (0 marks, 0 pins). Rollback while 0 rows: drop the two guard
-- triggers and functions, re-run checkpoint_mark_unanchorable and the verifier
-- functions from 20261213160000.

do $$
begin
  if exists (select 1 from public.checkpoint_unanchorable) or exists (select 1 from public.checkpoint_recovery_pins) then
    raise exception 'v9 expects no marks and no pins yet';
  end if;
end $$;

drop function public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz);
drop function public.checkpoint_ed25519_verify(text, text, text);
drop function public.checkpoint_powmod(numeric, numeric, numeric);
drop function public.checkpoint_le_int(bytea);

/** Every admitted mark rests on a pinned, recovery-authorized compromise in effect (signature verified offline). */
create function public.checkpoint_unanchorable_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_cp public.checkpoints;
  v_st public.signing_keys;
  v_auth public.signing_keys;
begin
  perform public.checkpoint_require_read_committed();
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  perform pg_advisory_xact_lock(hashtextextended('public.checkpoint_anchor_record:' || new.seq::text, 0));
  select c.* into v_cp from public.checkpoints c where c.seq = new.seq;
  if v_cp.seq is null or v_cp.checkpoint_hash <> new.checkpoint_hash or v_cp.key_id <> new.key_id then
    raise exception 'mark: checkpoint, hash or key does not match' using errcode = 'TF024';
  end if;
  if exists (select 1 from public.checkpoint_anchors a where a.seq = new.seq and a.kind = 'rfc3161') then
    raise exception 'mark: checkpoint is already anchored' using errcode = 'TF024';
  end if;
  select s.* into v_st from public.signing_keys s
    where s.kind = 'status' and s.status = 'compromised' and s.key_id = v_cp.key_id;
  if v_st.id is null or v_st.effective_at > clock_timestamp() then
    raise exception 'mark: no compromise of the key in effect' using errcode = 'TF024';
  end if;
  if new.compromise_effective_at is distinct from v_st.effective_at
     or new.status_authorized_by is distinct from v_st.authorized_by
     or new.status_authorization_signature is distinct from v_st.authorization_signature then
    raise exception 'mark: not the stored compromise row' using errcode = 'TF024';
  end if;
  select k.* into v_auth from public.signing_keys k
    where k.kind = 'key' and k.key_id = v_st.authorized_by and k.purpose = 'recovery';
  if v_auth.id is null
     or not exists (select 1 from public.checkpoint_recovery_pins r
       where r.fingerprint = encode(sha256(decode(v_auth.public_key, 'hex')), 'hex'))
     or v_auth.valid_from > v_st.effective_at
     or exists (select 1 from public.signing_keys s
       where s.kind = 'status' and s.key_id = v_auth.key_id and s.effective_at <= v_st.effective_at) then
    raise exception 'mark: authorizer is not a pinned recovery key active at effective_at' using errcode = 'TF024';
  end if;
  return new;
end $$;

/** One mark per reviewed statement. */
create function public.checkpoint_unanchorable_one_per_statement()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (select count(*) from admitted) > 1 then
    raise exception 'mark: one checkpoint per statement' using errcode = 'TF024';
  end if;
  return null;
end $$;

create trigger checkpoint_unanchorable_guard before insert on public.checkpoint_unanchorable
  for each row execute function public.checkpoint_unanchorable_guard();
create trigger checkpoint_unanchorable_one_per_statement after insert on public.checkpoint_unanchorable
  referencing new table as admitted for each statement execute function public.checkpoint_unanchorable_one_per_statement();

revoke all on function public.checkpoint_unanchorable_guard(), public.checkpoint_unanchorable_one_per_statement()
  from public, anon, authenticated, service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
begin
  if to_regprocedure('public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)') is not null
     or to_regprocedure('public.checkpoint_ed25519_verify(text, text, text)') is not null then
    raise exception 'SELF-TEST FAILED: an API mark path or the PL/pgSQL verifier remains';
  end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname like 'checkpoint%mark%') then
    raise exception 'SELF-TEST FAILED: a mark function remains';
  end if;
  if has_table_privilege('service_role', 'public.checkpoint_unanchorable', 'INSERT')
     or has_table_privilege('authenticated', 'public.checkpoint_unanchorable', 'INSERT')
     or has_table_privilege('anon', 'public.checkpoint_unanchorable', 'INSERT')
     or has_table_privilege('service_role', 'public.checkpoint_recovery_pins', 'INSERT') then
    raise exception 'SELF-TEST FAILED: a role other than the owner can write marks or pins';
  end if;
end $$;
