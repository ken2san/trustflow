-- Tamper evidence, Lean v1: the permanent unanchorable mark is authorized inside
-- the database (Codex T385, T478). 20261213090000 … 150000 are applied on E2E
-- (0 rows) and are not edited.
--
-- v7 bound the mark to the exact compromise row the signer verified, but the
-- mark RPC is callable by service_role and took the signer's word for the
-- Ed25519 check. Now the RPC itself refuses unless:
--   * the authorizer is a key of purpose 'recovery' whose full fingerprint
--     (SHA-256 of the raw public key) is in checkpoint_recovery_pins, a table
--     only migrations can write (no role has any privilege; append-only);
--   * the authorizer was active at the row's effective_at; and
--   * the row's authorization_signature verifies, in SQL, over the exact
--     tf-key-status/v1 bytes (design §1) under the authorizer's public key.
-- So a direct service_role call cannot mark a row that is unpinned or unsigned.
--
-- Ed25519 is verified by checkpoint_ed25519_verify, an RFC 8032 §5.1.7
-- implementation in PL/pgSQL over pgcrypto's SHA-512 (already installed in the
-- `extensions` schema). pgsodium would provide one, but Supabase does not
-- recommend any new use of it (pending deprecation), so no extension is added.
-- The verifier is proven against the RFC 8032 vectors and a differential test
-- against WebCrypto (tests/sql). See Decisions.md (2026-12-08).
--
-- checkpoint_recovery_pins is empty until Kenji's setup recovery key exists;
-- until a migration pins it, no mark can be written.
--
-- No data changes. Rollback while 0 rows: drop checkpoint_recovery_pins and the
-- three helper functions, re-run checkpoint_mark_unanchorable from 20261213150000.

create table public.checkpoint_recovery_pins (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  note        text not null check (length(note) between 1 and 200),
  recorded_at timestamptz not null default clock_timestamp()
);
create rule no_update_checkpoint_recovery_pins as on update to public.checkpoint_recovery_pins do instead nothing;
create rule no_delete_checkpoint_recovery_pins as on delete to public.checkpoint_recovery_pins do instead nothing;
create trigger checkpoint_recovery_pins_no_truncate before truncate on public.checkpoint_recovery_pins
  for each statement execute function public.checkpoint_evidence_no_truncate();
alter table public.checkpoint_recovery_pins enable row level security;
revoke all on public.checkpoint_recovery_pins from public, anon, authenticated, service_role;

-- Little-endian unsigned integer of a bytea.
create function public.checkpoint_le_int(b bytea)
returns numeric language plpgsql immutable strict set search_path = '' as $$
declare
  v numeric := 0;
  i int;
begin
  for i in reverse length(b) - 1 .. 0 loop
    v := v * 256 + get_byte(b, i);
  end loop;
  return v;
end $$;

-- (b ^ e) mod m, square-and-multiply.
create function public.checkpoint_powmod(b numeric, e numeric, m numeric)
returns numeric language plpgsql immutable strict set search_path = '' as $$
declare
  r numeric := 1;
  x numeric := mod(b, m);
  k numeric := e;
begin
  while k > 0 loop
    if mod(k, 2) = 1 then r := mod(r * x, m); end if;
    x := mod(x * x, m);
    k := div(k, 2);
  end loop;
  return r;
end $$;

/**
 * RFC 8032 §5.1.7 Ed25519 verification (cofactorless, as OpenSSL/WebCrypto):
 * S < L, A decodes canonically, and encode([S]B - [k]A) = R with
 * k = SHA-512(R || A || M) mod L. Public inputs only, so no constant-time
 * concern. Malformed input is false, never an error.
 */
create function public.checkpoint_ed25519_verify(p_public_key_hex text, p_message text, p_signature_hex text)
returns boolean language plpgsql immutable set search_path = '' as $$
declare
  p constant numeric := 2^255::numeric - 19;
  l constant numeric := 2^252::numeric + 27742317777372353535851937790883648493;
  d constant numeric := 37095705934669439343138083508754565189542113879843219016388785533085940283555;
  sqrtm1 constant numeric := 19681161376707505956807079304988542015446066515923890162744021073123829784752;
  gx constant numeric := 15112221349535400772501151409588531511454012693041857206046113283949847762202;
  gy constant numeric := 46316835694926478169428394003475163141307993866256225615783033603165251855960;
  a_b bytea; sig bytea; r_b bytea;
  s numeric; k numeric; ay numeric; ax numeric; x0 int; u numeric; v numeric; vx2 numeric;
  -- extended coordinates: P1 = B, P2 = -A, P3 = B + (-A), Q = accumulator
  x1 numeric; y1 numeric; z1 numeric; t1 numeric;
  x2 numeric; y2 numeric; z2 numeric; t2 numeric;
  x3 numeric; y3 numeric; z3 numeric; t3 numeric;
  qx numeric := 0; qy numeric := 1; qz numeric := 1; qt numeric := 0;
  px numeric; py numeric; pz numeric; pt numeric;
  ea numeric; eb numeric; ec numeric; ed numeric; ee numeric; ef numeric; eg numeric; eh numeric;
  bits_s text; bits_k text; i int; sel int; zi numeric; ox numeric; oy numeric; enc bytea; j int; n numeric;
begin
  if p_public_key_hex is null or p_message is null or p_signature_hex is null
     or p_public_key_hex !~ '^[0-9a-f]{64}$' or p_signature_hex !~ '^[0-9a-f]{128}$' then
    return false;
  end if;
  a_b := decode(p_public_key_hex, 'hex');
  sig := decode(p_signature_hex, 'hex');
  r_b := substring(sig from 1 for 32);
  s := public.checkpoint_le_int(substring(sig from 33 for 32));
  if s >= l then return false; end if;

  -- Decode A (RFC 8032 §5.1.3).
  x0 := get_byte(a_b, 31) >> 7;
  ay := public.checkpoint_le_int(set_byte(a_b, 31, get_byte(a_b, 31) & 127));
  if ay >= p then return false; end if;
  u := mod(ay * ay - 1 + p, p);
  v := mod(d * ay * ay + 1, p);
  ax := mod(u * public.checkpoint_powmod(v, 3, p), p);
  ax := mod(ax * public.checkpoint_powmod(mod(u * public.checkpoint_powmod(v, 7, p), p), (p - 5) / 8, p), p);
  vx2 := mod(v * ax * ax, p);
  if vx2 = u then
    null;
  elsif vx2 = mod(p - u, p) then
    ax := mod(ax * sqrtm1, p);
  else
    return false;
  end if;
  if ax = 0 and x0 = 1 then return false; end if;
  if mod(ax, 2) <> x0 then ax := p - ax; end if;

  k := mod(public.checkpoint_le_int(extensions.digest(r_b || a_b || convert_to(p_message, 'UTF8'), 'sha512')), l);

  -- P1 = B, P2 = -A, P3 = P1 + P2.
  x1 := gx; y1 := gy; z1 := 1; t1 := mod(gx * gy, p);
  x2 := mod(p - ax, p); y2 := ay; z2 := 1; t2 := mod(x2 * ay, p);
  ea := mod((y1 - x1 + p) * (y2 - x2 + p), p); eb := mod((y1 + x1) * (y2 + x2), p);
  ec := mod(t1 * 2 * d * t2, p); ed := mod(z1 * 2 * z2, p);
  ee := mod(eb - ea + p, p); ef := mod(ed - ec + p, p); eg := mod(ed + ec, p); eh := mod(eb + ea, p);
  x3 := mod(ee * ef, p); y3 := mod(eg * eh, p); t3 := mod(ee * eh, p); z3 := mod(ef * eg, p);

  -- Bits of S and k, most significant first, 256 each.
  bits_s := ''; n := s;
  for i in 1 .. 256 loop bits_s := mod(n, 2)::text || bits_s; n := div(n, 2); end loop;
  bits_k := ''; n := k;
  for i in 1 .. 256 loop bits_k := mod(n, 2)::text || bits_k; n := div(n, 2); end loop;

  -- Straus: Q = [S]B + [k](-A), one doubling chain. The add formula
  -- (add-2008-hwcd-3, a = -1) is complete, so it also doubles.
  for i in 1 .. 256 loop
    ea := mod((qy - qx + p) * (qy - qx + p), p); eb := mod((qy + qx) * (qy + qx), p);
    ec := mod(qt * 2 * d * qt, p); ed := mod(qz * 2 * qz, p);
    ee := mod(eb - ea + p, p); ef := mod(ed - ec + p, p); eg := mod(ed + ec, p); eh := mod(eb + ea, p);
    qx := mod(ee * ef, p); qy := mod(eg * eh, p); qt := mod(ee * eh, p); qz := mod(ef * eg, p);
    sel := substr(bits_s, i, 1)::int + 2 * substr(bits_k, i, 1)::int;
    if sel <> 0 then
      if sel = 1 then px := x1; py := y1; pz := z1; pt := t1;
      elsif sel = 2 then px := x2; py := y2; pz := z2; pt := t2;
      else px := x3; py := y3; pz := z3; pt := t3; end if;
      ea := mod((qy - qx + p) * (py - px + p), p); eb := mod((qy + qx) * (py + px), p);
      ec := mod(qt * 2 * d * pt, p); ed := mod(qz * 2 * pz, p);
      ee := mod(eb - ea + p, p); ef := mod(ed - ec + p, p); eg := mod(ed + ec, p); eh := mod(eb + ea, p);
      qx := mod(ee * ef, p); qy := mod(eg * eh, p); qt := mod(ee * eh, p); qz := mod(ef * eg, p);
    end if;
  end loop;

  -- Encode Q and compare with R byte for byte.
  zi := public.checkpoint_powmod(qz, p - 2, p);
  ox := mod(qx * zi, p); oy := mod(qy * zi, p);
  enc := '\x'::bytea; n := oy;
  for j in 1 .. 32 loop enc := enc || set_byte('\x00'::bytea, 0, mod(n, 256)::int); n := div(n, 256); end loop;
  if mod(ox, 2) = 1 then enc := set_byte(enc, 31, get_byte(enc, 31) | 128); end if;
  return enc = r_b;
exception
  when others then return false;
end $$;

create or replace function public.checkpoint_mark_unanchorable(p_seq bigint, p_checkpoint_hash text,
  p_status_authorized_by text, p_status_authorization_signature text, p_status_effective_at timestamptz)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_key text;
  v_st public.signing_keys;
  v_auth public.signing_keys;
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
  select k.* into v_auth from public.signing_keys k
    where k.kind = 'key' and k.key_id = v_st.authorized_by and k.purpose = 'recovery';
  if v_auth.id is null then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'not_recovery_authorized');
  end if;
  -- T478: the authorization itself, checked here rather than trusted from the caller.
  if not exists (select 1 from public.checkpoint_recovery_pins r
      where r.fingerprint = encode(sha256(decode(v_auth.public_key, 'hex')), 'hex')) then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'recovery_key_not_pinned');
  end if;
  if v_auth.valid_from > v_st.effective_at or exists (select 1 from public.signing_keys s
      where s.kind = 'status' and s.key_id = v_auth.key_id and s.effective_at <= v_st.effective_at) then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'authorization_invalid');
  end if;
  if not public.checkpoint_ed25519_verify(v_auth.public_key,
      'tf-key-status/v1' || chr(10) || 'key_id ' || v_st.key_id || chr(10) || 'status compromised' || chr(10)
      || 'effective_at ' || public.checkpoint_ts(v_st.effective_at) || chr(10),
      v_st.authorization_signature) then
    return v_ack || jsonb_build_object('status', 'refused', 'reason', 'authorization_invalid');
  end if;
  insert into public.checkpoint_unanchorable (seq, checkpoint_hash, reason, key_id, compromise_effective_at,
    status_authorized_by, status_authorization_signature)
  select c.seq, c.checkpoint_hash, 'key_compromised', c.key_id, v_st.effective_at, v_st.authorized_by, v_st.authorization_signature
  from public.checkpoints c where c.seq = p_seq;
  return v_ack || jsonb_build_object('status', 'marked', 'compromise_effective_at', public.checkpoint_ts(v_st.effective_at));
end $$;

revoke all on function public.checkpoint_le_int(bytea), public.checkpoint_powmod(numeric, numeric, numeric),
  public.checkpoint_ed25519_verify(text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz) to service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
begin
  -- RFC 8032 §7.1 TEST 1 and TEST 2, and TEST 2 with another message.
  if not public.checkpoint_ed25519_verify('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', '',
       'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b')
     or not public.checkpoint_ed25519_verify('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c', 'r',
       '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00')
     or public.checkpoint_ed25519_verify('3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c', 's',
       '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00') then
    raise exception 'SELF-TEST FAILED: Ed25519 RFC 8032 vectors';
  end if;
  if exists (select 1 from public.checkpoint_recovery_pins) then
    raise exception 'SELF-TEST FAILED: recovery pins must start empty';
  end if;
  if has_table_privilege('service_role', 'public.checkpoint_recovery_pins', 'INSERT')
     or has_table_privilege('service_role', 'public.checkpoint_recovery_pins', 'SELECT')
     or has_table_privilege('anon', 'public.checkpoint_recovery_pins', 'SELECT')
     or has_table_privilege('authenticated', 'public.checkpoint_recovery_pins', 'SELECT') then
    raise exception 'SELF-TEST FAILED: checkpoint_recovery_pins grants';
  end if;
  if has_function_privilege('service_role', 'public.checkpoint_ed25519_verify(text, text, text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: function ACLs';
  end if;
  if position('checkpoint_ed25519_verify' in pg_get_functiondef(
       'public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)'::regprocedure)) = 0 then
    raise exception 'SELF-TEST FAILED: the mark RPC does not verify the authorization';
  end if;
end $$;
