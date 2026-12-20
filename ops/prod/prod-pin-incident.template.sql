-- PRODUCTION ONLY (fqgpzhwvvfsxswlnbbgg): TEMPLATE for P4 wrong-pin incident
-- recovery (decision 8 A, v10 pin revocation; runbook R1, R3, P4).
-- DRAFT TEMPLATE — contains placeholders only; never execute directly.
-- Rendered into `prod-pin-incident.sql` ONLY on a classified "Known wrong-pin
-- state" at PIN_INC under a separate execution 🔑.
--
-- Placeholders:
--   {{PROD_SIGNING_KEY_ID}}          manifest signing key_id
--   {{PROD_SIGNING_PUBLIC_KEY}}      manifest signing public key (64-hex)
--   {{PROD_RECOVERY_KEY_ID}}         manifest recovery key_id
--   {{PROD_RECOVERY_PUBLIC_KEY}}     manifest recovery public key (64-hex)
--   {{WRONG_PIN_FINGERPRINT}}        64-hex wrong pin currently in checkpoint_recovery_pins
--   {{CORRECT_PIN_FINGERPRINT}}      64-hex SHA-256(recovery pubkey)
--   {{REVOCATION_REASON}}            short non-empty reason (1..200 chars)
--   {{TERMINAL_MIGRATION_VERSION}}   frozen T[N] version (planned: 20261213210000)

begin;

do $$
declare
  c_signing_id  constant text := '{{PROD_SIGNING_KEY_ID}}';
  c_signing     constant text := '{{PROD_SIGNING_PUBLIC_KEY}}';
  c_recovery_id constant text := '{{PROD_RECOVERY_KEY_ID}}';
  c_recovery    constant text := '{{PROD_RECOVERY_PUBLIC_KEY}}';
  c_wrong_fp    constant text := '{{WRONG_PIN_FINGERPRINT}}';
  c_correct_fp  constant text := '{{CORRECT_PIN_FINGERPRINT}}';
  c_reason      constant text := '{{REVOCATION_REASON}}';
  c_terminal    constant text := '{{TERMINAL_MIGRATION_VERSION}}';
begin
  -- 00. Continuity check with C-prod probe.
  if coalesce(current_setting('tf.prod_setup_server_addr', true), '') = ''
     or host(inet_server_addr()) is distinct from current_setting('tf.prod_setup_server_addr', true) then
    raise exception 'PROD PIN INCIDENT REFUSED: server address does not match C-prod probe';
  end if;
  -- 0. Owner connection.
  if (select tableowner from pg_tables where schemaname = 'public' and tablename = 'checkpoint_recovery_pin_revocations') is distinct from current_user then
    raise exception 'PROD PIN INCIDENT REFUSED: run as the owner of the checkpoint tables';
  end if;
  -- 1. Secondary guard: E2E marker contracts must be absent.
  if exists (select 1 from public.contracts c
      where c.id in ('0853c261-035a-4703-b78a-52180e1765e3', '465e4fd6-32d9-4a5c-aa44-0df1c62a54de')) then
    raise exception 'PROD PIN INCIDENT REFUSED: E2E marker contracts are present';
  end if;
  -- 2. Terminal migration check.
  if (select max(version) from supabase_migrations.schema_migrations) is distinct from c_terminal then
    raise exception 'PROD PIN INCIDENT REFUSED: latest applied migration is not %', c_terminal;
  end if;
  -- 3. Constant derivation and distinctness.
  if c_wrong_fp = c_correct_fp
     or c_correct_fp <> encode(sha256(decode(c_recovery, 'hex')), 'hex') then
    raise exception 'PROD PIN INCIDENT REFUSED: invalid pin constants';
  end if;
  -- 4. Exact occupied state: 2 manifest keys, exactly 1 wrong pin, 0 revocations/checkpoints/anchors/marks.
  if (select count(*) from public.signing_keys) <> 2
     or (select count(*) from public.signing_keys k where k.kind = 'key' and k.purpose = 'signing'
         and k.key_id = c_signing_id and k.public_key = c_signing) <> 1
     or (select count(*) from public.signing_keys k where k.kind = 'key' and k.purpose = 'recovery'
         and k.key_id = c_recovery_id and k.public_key = c_recovery) <> 1 then
    raise exception 'PROD PIN INCIDENT REFUSED: signing_keys does not match exact 2-key manifest state';
  end if;
  if (select count(*) from public.checkpoint_recovery_pins) <> 1
     or not exists (select 1 from public.checkpoint_recovery_pins r where r.fingerprint = c_wrong_fp) then
    raise exception 'PROD PIN INCIDENT REFUSED: checkpoint_recovery_pins does not hold exactly the single wrong pin';
  end if;
  if exists (select 1 from public.checkpoint_recovery_pin_revocations)
     or exists (select 1 from public.checkpoints)
     or exists (select 1 from public.checkpoint_anchors)
     or exists (select 1 from public.checkpoint_unanchorable) then
    raise exception 'PROD PIN INCIDENT REFUSED: revocations, checkpoints, anchors, and marks must be empty';
  end if;

  -- Writes (one transaction): revoke wrong pin and insert correct pin.
  insert into public.checkpoint_recovery_pin_revocations (fingerprint, reason)
    values (c_wrong_fp, c_reason);
  insert into public.checkpoint_recovery_pins (fingerprint, note)
    values (c_correct_fp, 'Production setup recovery key (pin incident replacement)');

  -- Self-test: exact post-state.
  if (select count(*) from public.checkpoint_recovery_pins) <> 2
     or not exists (select 1 from public.checkpoint_recovery_pins where fingerprint = c_wrong_fp)
     or not exists (select 1 from public.checkpoint_recovery_pins where fingerprint = c_correct_fp)
     or (select count(*) from public.checkpoint_recovery_pin_revocations) <> 1
     or not exists (select 1 from public.checkpoint_recovery_pin_revocations where fingerprint = c_wrong_fp) then
    raise exception 'PROD PIN INCIDENT SELF-TEST FAILED: post-state pins/revocations';
  end if;
end $$;

commit;
