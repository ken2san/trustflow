-- PRODUCTION ONLY (fqgpzhwvvfsxswlnbbgg): TEMPLATE for P4 setup keys and recovery pin.
-- DRAFT TEMPLATE — contains placeholders only; never execute directly.
-- Rendered into `prod-checkpoint-setup-keys.sql` at PIN_REG after P3c, verified
-- byte-for-byte against this template by the dual-pin check (runbook R1, R3, P4).
--
-- Placeholders (all 64-hex / derived public material; no private key material):
--   {{PROD_SIGNING_PUBLIC_KEY}}      64-hex Ed25519 signing public key
--   {{PROD_SIGNING_KEY_ID}}          ed25519:<first 16 hex of SHA-256(signing pubkey)>
--   {{PROD_RECOVERY_PUBLIC_KEY}}     64-hex Ed25519 recovery public key
--   {{PROD_RECOVERY_KEY_ID}}         ed25519:<first 16 hex of SHA-256(recovery pubkey)>
--   {{PROD_RECOVERY_FINGERPRINT}}    64-hex SHA-256(recovery pubkey)
--   {{TERMINAL_MIGRATION_VERSION}}   frozen T[N] version (planned: 20261213210000)

begin;

do $$
declare
  c_signing     constant text := '{{PROD_SIGNING_PUBLIC_KEY}}';
  c_signing_id  constant text := '{{PROD_SIGNING_KEY_ID}}';
  c_recovery    constant text := '{{PROD_RECOVERY_PUBLIC_KEY}}';
  c_recovery_id constant text := '{{PROD_RECOVERY_KEY_ID}}';
  c_recovery_fp constant text := '{{PROD_RECOVERY_FINGERPRINT}}';
  c_terminal    constant text := '{{TERMINAL_MIGRATION_VERSION}}';
  v_valid_from  timestamptz := date_trunc('milliseconds', clock_timestamp());
begin
  -- 00. Continuity check with C-prod probe.
  if coalesce(current_setting('tf.prod_setup_server_addr', true), '') = ''
     or host(inet_server_addr()) is distinct from current_setting('tf.prod_setup_server_addr', true) then
    raise exception 'PROD SETUP REFUSED: server address does not match C-prod probe (continuity check)';
  end if;
  -- 0. Owner connection.
  if (select tableowner from pg_tables where schemaname = 'public' and tablename = 'checkpoint_recovery_pins') is distinct from current_user then
    raise exception 'PROD SETUP REFUSED: run as the owner of the checkpoint tables';
  end if;
  -- 1. Secondary guard: E2E marker contracts must be absent on production.
  if exists (select 1 from public.contracts c
      where c.id in ('0853c261-035a-4703-b78a-52180e1765e3', '465e4fd6-32d9-4a5c-aa44-0df1c62a54de')) then
    raise exception 'PROD SETUP REFUSED: E2E marker contracts are present; this is not production';
  end if;
  -- 2. Latest migration equals frozen terminal migration T[N].
  if (select max(version) from supabase_migrations.schema_migrations) is distinct from c_terminal then
    raise exception 'PROD SETUP REFUSED: latest applied migration is not %', c_terminal;
  end if;
  -- 3. Every checkpoint-family table is empty.
  if exists (select 1 from public.signing_keys)
     or exists (select 1 from public.checkpoints)
     or exists (select 1 from public.checkpoint_anchors)
     or exists (select 1 from public.checkpoint_recovery_pins)
     or exists (select 1 from public.checkpoint_recovery_pin_revocations)
     or exists (select 1 from public.checkpoint_unanchorable) then
    raise exception 'PROD SETUP REFUSED: checkpoint-family tables must all be empty';
  end if;
  -- 4. Constants derive from their public keys.
  if c_signing_id <> 'ed25519:' || left(encode(sha256(decode(c_signing, 'hex')), 'hex'), 16)
     or c_recovery_id <> 'ed25519:' || left(encode(sha256(decode(c_recovery, 'hex')), 'hex'), 16)
     or c_recovery_fp <> encode(sha256(decode(c_recovery, 'hex')), 'hex') then
    raise exception 'PROD SETUP REFUSED: a key_id or the pin does not derive from its public key';
  end if;

  -- Writes (one transaction).
  insert into public.signing_keys (kind, key_id, alg, purpose, public_key, valid_from) values
    ('key', c_signing_id, 'ed25519', 'signing', c_signing, v_valid_from),
    ('key', c_recovery_id, 'ed25519', 'recovery', c_recovery, v_valid_from);
  insert into public.checkpoint_recovery_pins (fingerprint, note)
    values (c_recovery_fp, 'Production setup recovery key');

  -- Self-test (raises to roll back on any mismatch).
  if (select count(*) from public.signing_keys) <> 2
     or (select count(*) from public.signing_keys k where k.kind = 'key' and k.authorized_by is null and k.purpose = 'signing'
         and k.key_id = c_signing_id and k.public_key = c_signing) <> 1
     or (select count(*) from public.signing_keys k where k.kind = 'key' and k.authorized_by is null and k.purpose = 'recovery'
         and k.key_id = c_recovery_id and k.public_key = c_recovery) <> 1 then
    raise exception 'PROD SETUP SELF-TEST FAILED: the two setup keys';
  end if;
  if (select count(*) from public.checkpoint_recovery_pins) <> 1
     or not exists (select 1 from public.checkpoint_recovery_pins r where r.fingerprint = c_recovery_fp) then
    raise exception 'PROD SETUP SELF-TEST FAILED: recovery pin';
  end if;
  if exists (select 1 from public.checkpoints)
     or exists (select 1 from public.checkpoint_anchors)
     or exists (select 1 from public.checkpoint_recovery_pin_revocations)
     or exists (select 1 from public.checkpoint_unanchorable)
     or exists (select 1 from public.signing_keys where kind = 'status') then
    raise exception 'PROD SETUP SELF-TEST FAILED: unexpected rows in checkpoint family';
  end if;
  if public.checkpoint_key_history_hash(clock_timestamp()) !~ '^[0-9a-f]{64}$' then
    raise exception 'PROD SETUP SELF-TEST FAILED: key_history_hash';
  end if;
end $$;

commit;
