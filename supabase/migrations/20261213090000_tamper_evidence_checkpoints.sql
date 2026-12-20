-- Tamper evidence, Lean v1: signed checkpoints over every deal's chain head.
-- docs/plans/tamper-evidence-detailed-design.md §0–§3 (T465).
--
-- Adds three append-only tables and the service-role-only functions the
-- `sign-checkpoint` Edge Function calls. Nothing existing is altered: no event,
-- hash, table, grant or function outside these names changes.
--
--   signing_keys        key rows and status rows (kind), never updated
--   checkpoints         one signed row per checkpoint, leaves held as jsonb
--   checkpoint_anchors  one row per RFC 3161 timestamp, so an anchor obtained
--                       after a TSA outage (or a later renewal) is an insert
--
-- No key rows are inserted here: the signing and recovery public keys arrive
-- in a separate setup migration once Kenji has generated them offline.
--
-- Leaves cover every deal whose chain tip carries a 64-hex event_hash and whose
-- id is a lowercase UUID. Others (E2E gate fixtures with placeholder hashes)
-- are counted as `uncovered`, never silently dropped: a deal that was a leaf
-- and stops qualifying fails the signer's recheck of the previous checkpoint.
--
-- Rollback (only before any checkpoint row exists):
--   drop function public.checkpoint_prepare(), public.checkpoint_record(jsonb, jsonb, text),
--     public.checkpoint_anchor_record(bigint, text, text, timestamptz, text),
--     public.checkpoint_key_history_hash(timestamptz), public.checkpoint_payload(jsonb),
--     public.checkpoint_ts(timestamptz), public.checkpoint_leaf_set(timestamptz),
--     public.checkpoint_row_json(public.checkpoints), public.signing_keys_guard(),
--     public.checkpoint_evidence_no_truncate();
--   drop table public.checkpoint_anchors, public.checkpoints, public.signing_keys;

-- ── Canonical text helpers (design §1) ───────────────────────────────────────

-- The canonical timestamp: UTC, milliseconds, trailing Z.
create function public.checkpoint_ts(t timestamptz)
returns text language sql immutable strict set search_path = '' as $$
  select to_char(t at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
$$;

-- ── Tables (design §2, Lean v1) ──────────────────────────────────────────────

create table public.signing_keys (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('key', 'status')),
  key_id      text not null check (key_id ~ '^ed25519:[0-9a-f]{16}$'),
  alg         text check (alg = 'ed25519'),
  purpose     text check (purpose in ('signing', 'recovery')),
  public_key  text check (public_key ~ '^[0-9a-f]{64}$'),
  valid_from  timestamptz check (valid_from = date_trunc('milliseconds', valid_from)),
  status       text check (status in ('retired', 'compromised')),
  effective_at timestamptz check (effective_at = date_trunc('milliseconds', effective_at)),
  reason       text check (length(reason) between 1 and 500),
  authorized_by           text check (authorized_by ~ '^ed25519:[0-9a-f]{16}$'),
  authorization_signature text check (authorization_signature ~ '^[0-9a-f]{128}$'),
  recorded_at timestamptz not null default date_trunc('milliseconds', clock_timestamp())
    check (recorded_at = date_trunc('milliseconds', recorded_at)),
  check ((authorized_by is null) = (authorization_signature is null)),
  check (kind = 'key' or authorized_by is not null),
  check ((kind = 'key' and alg is not null and purpose is not null and public_key is not null and valid_from is not null
          and status is null and effective_at is null and reason is null)
      or (kind = 'status' and status is not null and effective_at is not null and reason is not null
          and alg is null and purpose is null and public_key is null and valid_from is null))
);
create unique index signing_keys_one_key_row on public.signing_keys (key_id) where kind = 'key';
create unique index signing_keys_public_key on public.signing_keys (public_key) where kind = 'key';
create unique index signing_keys_one_status on public.signing_keys (key_id, status) where kind = 'status';

create table public.checkpoints (
  seq                  bigint primary key check (seq >= 1),
  checkpoint_version   smallint not null check (checkpoint_version = 1),
  created_at           timestamptz not null check (created_at = date_trunc('milliseconds', created_at)),
  tree_size            integer not null check (tree_size >= 0),
  root                 text not null check (root ~ '^[0-9a-f]{64}$'),
  prev_checkpoint_hash text not null unique check (prev_checkpoint_hash = 'GENESIS' or prev_checkpoint_hash ~ '^[0-9a-f]{64}$'),
  key_id               text not null check (key_id ~ '^ed25519:[0-9a-f]{16}$'),
  key_history_hash     text not null check (key_history_hash ~ '^[0-9a-f]{64}$'),
  checkpoint_hash      text not null unique check (checkpoint_hash ~ '^[0-9a-f]{64}$'),
  signature            text not null check (signature ~ '^[0-9a-f]{128}$'),
  leaves               jsonb not null check (jsonb_typeof(leaves) = 'array' and jsonb_array_length(leaves) = tree_size),
  recorded_at          timestamptz not null default clock_timestamp(),
  check ((seq = 1) = (prev_checkpoint_hash = 'GENESIS'))
);

create table public.checkpoint_anchors (
  id             uuid primary key default gen_random_uuid(),
  seq            bigint not null references public.checkpoints(seq),
  kind           text not null check (kind = 'rfc3161'),
  tsa_url        text not null check (tsa_url ~ '^https?://'),
  token_der      bytea not null,
  gen_time       timestamptz not null,
  tsa_chain_pem  text not null check (tsa_chain_pem like '-----BEGIN CERTIFICATE-----%'),
  revocation_der bytea check (revocation_der is null), -- reserved; OCSP capture is deferred in v1
  recorded_at    timestamptz not null default clock_timestamp()
);
create index checkpoint_anchors_seq_idx on public.checkpoint_anchors (seq);

-- ── Append-only: no role may update or delete, as on public.events ──────────

create rule no_update_signing_keys as on update to public.signing_keys do instead nothing;
create rule no_delete_signing_keys as on delete to public.signing_keys do instead nothing;
create rule no_update_checkpoints as on update to public.checkpoints do instead nothing;
create rule no_delete_checkpoints as on delete to public.checkpoints do instead nothing;
create rule no_update_checkpoint_anchors as on update to public.checkpoint_anchors do instead nothing;
create rule no_delete_checkpoint_anchors as on delete to public.checkpoint_anchors do instead nothing;

-- Rules do not cover TRUNCATE.
create function public.checkpoint_evidence_no_truncate()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'checkpoint evidence cannot be truncated' using errcode = 'TF020';
end $$;
create trigger signing_keys_no_truncate before truncate on public.signing_keys
  for each statement execute function public.checkpoint_evidence_no_truncate();
create trigger checkpoints_no_truncate before truncate on public.checkpoints
  for each statement execute function public.checkpoint_evidence_no_truncate();
create trigger checkpoint_anchors_no_truncate before truncate on public.checkpoint_anchors
  for each statement execute function public.checkpoint_evidence_no_truncate();

-- Shape and references SQL can check. Ed25519 signatures are verified by the
-- signer and every verifier, not here (design §2).
create function public.signing_keys_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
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
create trigger signing_keys_guard before insert on public.signing_keys
  for each row execute function public.signing_keys_guard();

-- ── Grants: none for anon or authenticated; service_role reads only ─────────

alter table public.signing_keys enable row level security;
alter table public.checkpoints enable row level security;
alter table public.checkpoint_anchors enable row level security;
revoke all on public.signing_keys, public.checkpoints, public.checkpoint_anchors from public, anon, authenticated, service_role;
grant select on public.signing_keys, public.checkpoints, public.checkpoint_anchors to service_role;

-- ── Canonical computations in SQL (design §1) ───────────────────────────────

-- key_history_hash over every row recorded at or before p_at.
create function public.checkpoint_key_history_hash(p_at timestamptz)
returns text language sql stable set search_path = '' as $$
  select encode(sha256(convert_to(
    'tf-key-history/v1' || chr(10)
    || coalesce((
      select string_agg(concat_ws(chr(9), 'key', k.key_id, k.alg, k.purpose, k.public_key,
        public.checkpoint_ts(k.valid_from), coalesce(k.authorized_by, '-'), coalesce(k.authorization_signature, '-')) || chr(10), ''
        order by k.valid_from, k.key_id collate "C")
      from public.signing_keys k where k.kind = 'key' and k.recorded_at <= p_at), '')
    || coalesce((
      select string_agg(concat_ws(chr(9), 'status', k.key_id, k.status, public.checkpoint_ts(k.effective_at),
        public.checkpoint_ts(k.recorded_at), k.authorized_by, k.authorization_signature) || chr(10), ''
        order by k.recorded_at, k.key_id collate "C")
      from public.signing_keys k where k.kind = 'status' and k.recorded_at <= p_at), ''),
    'UTF8')), 'hex')
$$;

-- The 11-line signing payload from a header object.
create function public.checkpoint_payload(h jsonb)
returns text language sql immutable set search_path = '' as $$
  select concat_ws(chr(10),
    'tf-checkpoint/v1',
    'checkpoint_version ' || (h->>'checkpoint_version'),
    'hash_alg ' || (h->>'hash_alg'),
    'sig_alg ' || (h->>'sig_alg'),
    'seq ' || (h->>'seq'),
    'created_at ' || (h->>'created_at'),
    'tree_size ' || (h->>'tree_size'),
    'root ' || (h->>'root'),
    'prev_checkpoint_hash ' || (h->>'prev_checkpoint_hash'),
    'key_id ' || (h->>'key_id'),
    'key_history_hash ' || (h->>'key_history_hash')) || chr(10)
$$;

-- The leaf set as of p_at: every qualifying deal's tip by (created_at desc, id desc).
create function public.checkpoint_leaf_set(p_at timestamptz)
returns table (contract_id text, head_event_id uuid, head_event_hash text, event_count integer, qualifies boolean)
language sql stable set search_path = '' as $$
  select t.contract_id, t.id, t.event_hash, t.n::integer,
    t.contract_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and coalesce(t.event_hash ~ '^[0-9a-f]{64}$', false)
  from (
    select distinct on (e.contract_id) e.contract_id, e.id, e.event_hash,
      count(*) over (partition by e.contract_id) as n
    from public.events e
    where e.created_at <= p_at
    order by e.contract_id, e.created_at desc, e.id desc
  ) t
$$;

create function public.checkpoint_row_json(c public.checkpoints)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'checkpoint_version', c.checkpoint_version, 'hash_alg', 'sha-256', 'sig_alg', 'ed25519',
    'seq', c.seq, 'created_at', public.checkpoint_ts(c.created_at), 'tree_size', c.tree_size, 'root', c.root,
    'prev_checkpoint_hash', c.prev_checkpoint_hash, 'key_id', c.key_id, 'key_history_hash', c.key_history_hash,
    'checkpoint_hash', c.checkpoint_hash, 'signature', c.signature, 'leaves', c.leaves,
    'predecessor_hash', (select p.checkpoint_hash from public.checkpoints p where p.seq = c.seq - 1))
$$;

-- ── The signer's two writes and one read (service_role only) ─────────────────

-- Everything the signer needs, in one snapshot: previous and pending
-- checkpoints, the events under the previous leaves (for the recheck), the new
-- leaf set, and the key history.
create function public.checkpoint_prepare()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := date_trunc('milliseconds', clock_timestamp());
  v_prev public.checkpoints;
begin
  select * into v_prev from public.checkpoints order by seq desc limit 1;
  return jsonb_build_object(
    'now', public.checkpoint_ts(v_now),
    'next_seq', coalesce(v_prev.seq, 0) + 1,
    'previous', case when v_prev.seq is null then null else public.checkpoint_row_json(v_prev) end,
    'pending', coalesce((
      select jsonb_agg(public.checkpoint_row_json(c) order by c.seq)
      from public.checkpoints c
      where not exists (select 1 from public.checkpoint_anchors a where a.seq = c.seq)), '[]'::jsonb),
    'recheck_events', coalesce((
      select jsonb_agg(jsonb_build_object(
          'id', e.id, 'type', e.type, 'contract_id', e.contract_id, 'actor_id', e.actor_id, 'dod_hash', e.dod_hash,
          'created_at', e.created_at, 'prev_event_hash', e.prev_event_hash, 'payload_hash', e.payload_hash,
          'agreement_hash', e.agreement_hash, 'hash_version', e.hash_version, 'credential_id', e.credential_id,
          'issuer_kind', e.issuer_kind, 'event_hash', e.event_hash)
        order by e.contract_id, e.created_at, e.id)
      from public.events e
      where v_prev.seq is not null
        and e.contract_id in (select l->>'contract_id' from jsonb_array_elements(v_prev.leaves) l)), '[]'::jsonb),
    'leaves', coalesce((
      select jsonb_agg(jsonb_build_object('contract_id', s.contract_id, 'head_event_id', s.head_event_id,
          'head_event_hash', s.head_event_hash, 'event_count', s.event_count) order by s.contract_id collate "C")
      from public.checkpoint_leaf_set(v_now) s where s.qualifies), '[]'::jsonb),
    'uncovered', (select count(*) from public.checkpoint_leaf_set(v_now) s where not s.qualifies),
    'key_rows', coalesce((
      select jsonb_agg(case when k.kind = 'key' then jsonb_build_object(
          'kind', 'key', 'key_id', k.key_id, 'alg', k.alg, 'purpose', k.purpose, 'public_key', k.public_key,
          'valid_from', public.checkpoint_ts(k.valid_from), 'authorized_by', k.authorized_by,
          'authorization_signature', k.authorization_signature, 'recorded_at', public.checkpoint_ts(k.recorded_at))
        else jsonb_build_object(
          'kind', 'status', 'key_id', k.key_id, 'status', k.status, 'effective_at', public.checkpoint_ts(k.effective_at),
          'recorded_at', public.checkpoint_ts(k.recorded_at), 'authorized_by', k.authorized_by,
          'authorization_signature', k.authorization_signature) end order by k.id)
      from public.signing_keys k), '[]'::jsonb));
end $$;

-- Record a signed checkpoint after re-checking everything SQL can check
-- without the private key (design §3 step 9). Root and signature are checked
-- by the next run's Authenticate(C) and by every verifier.
create function public.checkpoint_record(p_header jsonb, p_leaves jsonb, p_signature text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_prev public.checkpoints;
  v_created timestamptz;
  v_payload text;
  v_hash text;
  v_expected jsonb;
  v_seq bigint;
begin
  perform pg_advisory_xact_lock(hashtext('public.checkpoint_record'));
  if jsonb_typeof(p_header) <> 'object' or jsonb_typeof(p_leaves) <> 'array' or p_signature !~ '^[0-9a-f]{128}$' then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed');
  end if;
  if (p_header->>'checkpoint_version') is distinct from '1' or (p_header->>'hash_alg') is distinct from 'sha-256'
     or (p_header->>'sig_alg') is distinct from 'ed25519' then
    return jsonb_build_object('status', 'refused', 'reason', 'unsupported_version');
  end if;
  begin
    v_created := (p_header->>'created_at')::timestamptz;
    v_seq := (p_header->>'seq')::bigint;
  exception when others then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed');
  end;
  if public.checkpoint_ts(v_created) is distinct from (p_header->>'created_at') then
    return jsonb_build_object('status', 'refused', 'reason', 'malformed');
  end if;
  select * into v_prev from public.checkpoints order by seq desc limit 1;
  if v_seq is distinct from coalesce(v_prev.seq, 0) + 1
     or (p_header->>'prev_checkpoint_hash') is distinct from coalesce(v_prev.checkpoint_hash, 'GENESIS') then
    return jsonb_build_object('status', 'refused', 'reason', 'already_done');
  end if;
  if v_prev.seq is not null and v_created < v_prev.created_at + interval '1 hour' then
    return jsonb_build_object('status', 'refused', 'reason', 'too_soon');
  end if;
  if v_created > clock_timestamp() + interval '1 minute' or v_created < clock_timestamp() - interval '5 minutes' then
    return jsonb_build_object('status', 'refused', 'reason', 'created_at_out_of_window');
  end if;
  -- The leaves must be exactly the qualifying tips as of created_at, in order.
  select coalesce(jsonb_agg(jsonb_build_object('contract_id', s.contract_id, 'head_event_id', s.head_event_id,
      'head_event_hash', s.head_event_hash, 'event_count', s.event_count) order by s.contract_id collate "C"), '[]'::jsonb)
    into v_expected
    from public.checkpoint_leaf_set(v_created) s where s.qualifies;
  if v_expected is distinct from p_leaves or jsonb_array_length(p_leaves)::text is distinct from (p_header->>'tree_size') then
    return jsonb_build_object('status', 'refused', 'reason', 'stale_leaf');
  end if;
  if (p_header->>'key_history_hash') is distinct from public.checkpoint_key_history_hash(v_created) then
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
  v_payload := public.checkpoint_payload(p_header);
  v_hash := encode(sha256(convert_to(v_payload, 'UTF8')), 'hex');
  if v_hash is distinct from (p_header->>'checkpoint_hash') then
    return jsonb_build_object('status', 'refused', 'reason', 'hash_mismatch');
  end if;
  insert into public.checkpoints (seq, checkpoint_version, created_at, tree_size, root, prev_checkpoint_hash,
    key_id, key_history_hash, checkpoint_hash, signature, leaves)
  values (v_seq, 1, v_created, (p_header->>'tree_size')::integer, p_header->>'root',
    p_header->>'prev_checkpoint_hash', p_header->>'key_id', p_header->>'key_history_hash', v_hash, p_signature, p_leaves);
  return jsonb_build_object('status', 'created', 'seq', v_seq, 'checkpoint_hash', v_hash);
exception
  when unique_violation then return jsonb_build_object('status', 'refused', 'reason', 'already_done');
  when check_violation then return jsonb_build_object('status', 'refused', 'reason', 'malformed');
end $$;

-- Record one RFC 3161 anchor for an existing checkpoint. The Edge Function has
-- already checked status, imprint, nonce and genTime against the response.
create function public.checkpoint_anchor_record(p_seq bigint, p_tsa_url text, p_token_der_b64 text,
  p_gen_time timestamptz, p_tsa_chain_pem text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if not exists (select 1 from public.checkpoints c where c.seq = p_seq) then
    return jsonb_build_object('status', 'refused', 'reason', 'unknown_checkpoint');
  end if;
  insert into public.checkpoint_anchors (seq, kind, tsa_url, token_der, gen_time, tsa_chain_pem)
  values (p_seq, 'rfc3161', p_tsa_url, decode(p_token_der_b64, 'base64'), p_gen_time, p_tsa_chain_pem)
  returning id into v_id;
  return jsonb_build_object('status', 'anchored', 'id', v_id);
exception when invalid_parameter_value or check_violation then
  return jsonb_build_object('status', 'refused', 'reason', 'malformed');
end $$;

revoke all on function public.checkpoint_ts(timestamptz) from public, anon, authenticated;
revoke all on function public.checkpoint_key_history_hash(timestamptz) from public, anon, authenticated;
revoke all on function public.checkpoint_payload(jsonb) from public, anon, authenticated;
revoke all on function public.checkpoint_leaf_set(timestamptz) from public, anon, authenticated;
revoke all on function public.checkpoint_row_json(public.checkpoints) from public, anon, authenticated;
revoke all on function public.checkpoint_prepare() from public, anon, authenticated;
revoke all on function public.checkpoint_record(jsonb, jsonb, text) from public, anon, authenticated;
revoke all on function public.checkpoint_anchor_record(bigint, text, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.signing_keys_guard() from public, anon, authenticated;
revoke all on function public.checkpoint_evidence_no_truncate() from public, anon, authenticated;
grant execute on function public.checkpoint_prepare() to service_role;
grant execute on function public.checkpoint_record(jsonb, jsonb, text) to service_role;
grant execute on function public.checkpoint_anchor_record(bigint, text, text, timestamptz, text) to service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────

do $$
declare
  t text;
begin
  foreach t in array array['public.signing_keys', 'public.checkpoints', 'public.checkpoint_anchors'] loop
    if has_table_privilege('anon', t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
       or has_table_privilege('authenticated', t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER') then
      raise exception 'SELF-TEST FAILED: anon or authenticated can access %', t;
    end if;
    if has_table_privilege('service_role', t, 'INSERT, UPDATE, DELETE, TRUNCATE') then
      raise exception 'SELF-TEST FAILED: service_role can write % directly', t;
    end if;
    if not (select relrowsecurity from pg_class where oid = t::regclass) then
      raise exception 'SELF-TEST FAILED: RLS is off on %', t;
    end if;
  end loop;
  if has_function_privilege('anon', 'public.checkpoint_prepare()', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.checkpoint_record(jsonb, jsonb, text)', 'EXECUTE')
     or has_function_privilege('anon', 'public.checkpoint_anchor_record(bigint, text, text, timestamptz, text)', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: a checkpoint function is executable by anon or authenticated';
  end if;
  -- The SQL payload and key-history text match the frozen §1 vectors.
  if encode(sha256(convert_to(public.checkpoint_payload(jsonb_build_object(
      'checkpoint_version', 1, 'hash_alg', 'sha-256', 'sig_alg', 'ed25519', 'seq', 1,
      'created_at', '2026-12-07T18:00:00.000Z', 'tree_size', 3,
      'root', 'a350fdd3c1e337d912f9b7d81bde6ffde4e3f53a9c6576fb81c74267b57d118e',
      'prev_checkpoint_hash', 'GENESIS', 'key_id', 'ed25519:21fe31dfa154a261',
      'key_history_hash', '19467c39b7a13183fa92496b7ac6063921479407c99071580e662b599c0a0795')), 'UTF8')), 'hex')
     <> '165a2bb64a2bafc7b06d84f67bbbb945294436909a8b8efd0b437cb36038e38e' then
    raise exception 'SELF-TEST FAILED: checkpoint payload does not match the design vector';
  end if;
  if public.checkpoint_ts('2026-12-07 18:00:00.123456+00') <> '2026-12-07T18:00:00.123Z' then
    raise exception 'SELF-TEST FAILED: canonical timestamp';
  end if;
end $$;
