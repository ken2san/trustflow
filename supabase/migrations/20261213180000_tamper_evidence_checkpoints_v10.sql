-- Tamper evidence, Lean v1: recovery pin revocation (decision 8 A; runbook P0, R2).
-- 20261213090000 … 170000 are applied on E2E and are not edited.
--
-- Adds an append-only, owner-only table `checkpoint_recovery_pin_revocations`
-- and tightens `checkpoint_unanchorable_guard()` so an unanchorable mark is
-- admitted only when the recovery authorizer's fingerprint is pinned AND not
-- revoked (refused with SQLSTATE TF024 if revoked).
--
-- No data changes (0 revocations). Rollback while 0 rows: restore
-- checkpoint_unanchorable_guard() from 20261213170000 and drop
-- checkpoint_recovery_pin_revocations.

create table public.checkpoint_recovery_pin_revocations (
  fingerprint text primary key
    references public.checkpoint_recovery_pins (fingerprint)
    check (fingerprint ~ '^[0-9a-f]{64}$'),
  reason      text not null check (length(reason) between 1 and 200),
  recorded_at timestamptz not null default clock_timestamp()
);
create rule no_update_checkpoint_recovery_pin_revocations as on update to public.checkpoint_recovery_pin_revocations do instead nothing;
create rule no_delete_checkpoint_recovery_pin_revocations as on delete to public.checkpoint_recovery_pin_revocations do instead nothing;
create trigger checkpoint_recovery_pin_revocations_no_truncate before truncate on public.checkpoint_recovery_pin_revocations
  for each statement execute function public.checkpoint_evidence_no_truncate();
alter table public.checkpoint_recovery_pin_revocations enable row level security;
revoke all on public.checkpoint_recovery_pin_revocations from public, anon, authenticated, service_role;

/** Every admitted mark rests on a pinned, unrevoked, recovery-authorized compromise in effect (signature verified offline). */
create or replace function public.checkpoint_unanchorable_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_cp public.checkpoints;
  v_st public.signing_keys;
  v_auth public.signing_keys;
  v_fp text;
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
  if v_auth.id is null then
    raise exception 'mark: authorizer is not a pinned, unrevoked recovery key active at effective_at' using errcode = 'TF024';
  end if;
  v_fp := encode(sha256(decode(v_auth.public_key, 'hex')), 'hex');
  if not exists (select 1 from public.checkpoint_recovery_pins r where r.fingerprint = v_fp)
     or exists (select 1 from public.checkpoint_recovery_pin_revocations rev where rev.fingerprint = v_fp)
     or v_auth.valid_from > v_st.effective_at
     or exists (select 1 from public.signing_keys s
       where s.kind = 'status' and s.key_id = v_auth.key_id and s.effective_at <= v_st.effective_at) then
    raise exception 'mark: authorizer is not a pinned, unrevoked recovery key active at effective_at' using errcode = 'TF024';
  end if;
  return new;
end $$;

revoke all on function public.checkpoint_unanchorable_guard()
  from public, anon, authenticated, service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  v_def text;
begin
  if exists (select 1 from public.checkpoint_recovery_pin_revocations) then
    raise exception 'SELF-TEST FAILED: recovery pin revocations must start empty';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.checkpoint_recovery_pin_revocations'::regclass) then
    raise exception 'SELF-TEST FAILED: RLS not enabled on checkpoint_recovery_pin_revocations';
  end if;
  if has_table_privilege('service_role', 'public.checkpoint_recovery_pin_revocations', 'SELECT')
     or has_table_privilege('service_role', 'public.checkpoint_recovery_pin_revocations', 'INSERT')
     or has_table_privilege('anon', 'public.checkpoint_recovery_pin_revocations', 'SELECT')
     or has_table_privilege('authenticated', 'public.checkpoint_recovery_pin_revocations', 'SELECT') then
    raise exception 'SELF-TEST FAILED: checkpoint_recovery_pin_revocations grants';
  end if;
  if has_function_privilege('service_role', 'public.checkpoint_unanchorable_guard()', 'EXECUTE')
     or has_function_privilege('anon', 'public.checkpoint_unanchorable_guard()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.checkpoint_unanchorable_guard()', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: checkpoint_unanchorable_guard grants';
  end if;
  v_def := pg_get_functiondef('public.checkpoint_unanchorable_guard()'::regprocedure);
  if position('checkpoint_recovery_pin_revocations' in v_def) = 0
     or position('TF024' in v_def) = 0 then
    raise exception 'SELF-TEST FAILED: checkpoint_unanchorable_guard does not enforce pin revocation';
  end if;
end $$;
