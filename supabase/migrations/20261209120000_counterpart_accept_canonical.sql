-- Row 11, slice R11-2: the canonical bytes the counterpart-acceptance writer
-- (R11-3) will rebuild and hash in SQL (Decisions.md 2026-12-04, Codex
-- T281-T285; plan .ada/claude-report-390/391/392/393/394.md).
--
-- PURE HELPERS ONLY. Nothing here writes a row, reads a table, opens a gate or
-- changes a grant. Every function lives in the unexposed `private` schema
-- (20261124120000), whose USAGE no client role, PUBLIC or service_role holds,
-- and each one's EXECUTE is revoked from them as well. They are reachable only
-- by the schema owner and, later, by SECURITY DEFINER writers it owns.
--
-- Byte parity with TypeScript is the whole point, so each function names its
-- TS twin. tests/sql/counterpart_accept_canonical.sh checks every one against
-- the TS output on shared vectors, and the self-test below pins the integer
-- endpoints and a frozen snapshot so a drift aborts the apply.

-- ── stableStringify (supabase/functions/_shared/eventCanonical.ts) ─────────
-- Domain, narrower than JSON on purpose (Codex T282, T285): objects with
-- printable-ASCII keys, arrays, strings, booleans, null, and integers in the JS
-- safe range [-(2^53-1), 2^53-1] inclusive. Anything else raises TF940. Keys
-- sort with collate "C", which equals JS's UTF-16 order for ASCII. A string is
-- printed by jsonb's own escaping, which equals JSON.stringify for valid text
-- (pinned by the vectors: quotes, backslash, every C0 control, DEL, U+2028,
-- non-BMP). The OR in the number branch has no guaranteed evaluation order and
-- needs none: the text of any jsonb number is a valid numeric.
create function private.stable_stringify(p jsonb) returns text
language plpgsql immutable strict set search_path = '' as $$
declare
  k text;
  el jsonb;
  out text;
  first boolean := true;
begin
  case jsonb_typeof(p)
    when 'object' then
      out := '{';
      for k in select key from jsonb_object_keys(p) as key order by key collate "C" loop
        if k !~ '^[\x20-\x7e]*$' then
          raise exception 'stable_stringify: non-ASCII object key' using errcode = 'TF940';
        end if;
        out := out || case when first then '' else ',' end || to_jsonb(k)::text || ':' || private.stable_stringify(p -> k);
        first := false;
      end loop;
      return out || '}';
    when 'array' then
      out := '[';
      for el in select v from jsonb_array_elements(p) with ordinality as t(v, i) order by i loop
        out := out || case when first then '' else ',' end || private.stable_stringify(el);
        first := false;
      end loop;
      return out || ']';
    when 'string' then
      return p::text;
    when 'number' then
      if p::text !~ '^(0|-?[1-9][0-9]{0,15})$'
         or p::text::numeric < -9007199254740991 or p::text::numeric > 9007199254740991 then
        raise exception 'stable_stringify: non-integer or unsafe number' using errcode = 'TF940';
      end if;
      return p::text;
    when 'boolean' then
      return p::text;
    else
      return 'null';
  end case;
end $$;

-- sha256Hex(stableStringify(x)).
create function private.sha256_stable(p jsonb) returns text
language sql immutable strict set search_path = '' as $$
  select encode(pg_catalog.sha256(pg_catalog.convert_to(private.stable_stringify(p), 'UTF8')), 'hex')
$$;

-- ── buildAgreementSnapshot v1 (eventCanonical.ts buildSnapshotV1) ──────────
-- Field for field, defaults included. jsonb_build_object turns SQL NULL into
-- JSON null (TS `?? null`); dod and performed_by carry their TS defaults. A
-- date column becomes 'YYYY-MM-DD', as PostgREST returns it to TS.
create function private.agreement_snapshot_v1(c public.contracts) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'snapshot_version', 1,
    'project_name', c.project_name,
    'dod', coalesce(c.dod, '[]'::jsonb),
    'amount', coalesce(c.amount_minor, c.amount_jpy),
    'currency', c.currency,
    'deadline', c.deadline,
    'performed_by', coalesce(c.performed_by, 'creator'),
    'offered_by', c.earner_display_name)
$$;

-- ── shownTerms v2 (supabase/functions/_shared/shownTerms.ts) ───────────────
-- The v2 builder's names and defaults exactly: v, project_name, dod ?? [],
-- amount_minor ?? amount_jpy ?? null, currency, deadline, performed_by ??
-- 'creator', earner_display_name.
create function private.shown_terms_v2(c public.contracts) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'v', 2,
    'project_name', c.project_name,
    'dod', coalesce(c.dod, '[]'::jsonb),
    'amount_minor', coalesce(c.amount_minor, c.amount_jpy),
    'currency', c.currency,
    'deadline', c.deadline,
    'performed_by', coalesce(c.performed_by, 'creator'),
    'earner_display_name', c.earner_display_name)
$$;

-- ── Frozen normalization (delegatedEvent.ts; Codex T283, T284) ─────────────
-- normalizedAccountEmail: strip ASCII whitespace (space, U+0009, U+000A,
-- U+000B, U+000C, U+000D) at both ends, lowercase ASCII A-Z only, null when
-- empty. U+000B is written \x0b: escape strings have no \v and would trim a
-- literal 'v'. collate "C" makes lower() ASCII-only.
create function private.normalized_email(p text) returns text
language sql immutable set search_path = '' as $$
  select nullif(lower(btrim(p, E' \t\n\x0b\f\r') collate "C"), '')
$$;

-- validCounterpartyName: null, or 1..200 code points. A PostgreSQL text value
-- cannot hold NUL or a lone surrogate, the TS rule's other two refusals.
create function private.valid_counterparty_name(p text) returns boolean
language sql immutable set search_path = '' as $$
  select p is null or char_length(p) between 1 and 200
$$;

do $$
declare
  f text;
  r text;
begin
  foreach f in array array[
    'private.stable_stringify(jsonb)', 'private.sha256_stable(jsonb)',
    'private.agreement_snapshot_v1(public.contracts)', 'private.shown_terms_v2(public.contracts)',
    'private.normalized_email(text)', 'private.valid_counterparty_name(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
  end loop;
end $$;

-- Apply-time self-test. A failure raises TF951..TF953, uncaught, so a
-- one-batch apply rolls the whole migration back.
do $$
declare
  f text;
  r text;
  v_raised boolean;
begin
  -- 1. No client role, PUBLIC or service_role may execute any helper, and the
  --    schema is still closed to them.
  foreach f in array array[
    'private.stable_stringify(jsonb)', 'private.sha256_stable(jsonb)',
    'private.agreement_snapshot_v1(public.contracts)', 'private.shown_terms_v2(public.contracts)',
    'private.normalized_email(text)', 'private.valid_counterparty_name(text)'] loop
    foreach r in array array['anon', 'authenticated', 'service_role', 'public'] loop
      if has_function_privilege(r, f, 'EXECUTE') or has_schema_privilege(r, 'private', 'USAGE') then
        raise exception 'SELF-TEST FAILED: % may reach %', r, f using errcode = 'TF951';
      end if;
    end loop;
    if (select p2.prosecdef or not ('search_path=""' = any(p2.proconfig))
          from pg_proc p2 where p2.oid = f::regprocedure) is distinct from false then
      raise exception 'SELF-TEST FAILED: % is SECURITY DEFINER or lacks an empty search_path', f using errcode = 'TF951';
    end if;
  end loop;

  -- 2. Frozen bytes (TS-computed): key order, escaping, the integer endpoints.
  --    A refusal here is a self-test failure too, not a stray TF940.
  begin
    f := private.stable_stringify('{"b":[1,"x\"y"],"a":{"d":null,"c":true},"":-9007199254740991,"z":9007199254740991}'::jsonb);
  exception when sqlstate 'TF940' then
    raise exception 'SELF-TEST FAILED: stable_stringify refused the safe-integer endpoints' using errcode = 'TF952';
  end;
  if f is distinct from '{"":-9007199254740991,"a":{"c":true,"d":null},"b":[1,"x\"y"],"z":9007199254740991}' then
    raise exception 'SELF-TEST FAILED: stable_stringify bytes' using errcode = 'TF952';
  end if;
  if private.sha256_stable('{"presented":true,"verified":true,"version":2}'::jsonb)
     is distinct from encode(sha256(convert_to('{"presented":true,"verified":true,"version":2}', 'UTF8')), 'hex') then
    raise exception 'SELF-TEST FAILED: sha256_stable' using errcode = 'TF952';
  end if;
  foreach f in array array['9007199254740992', '-9007199254740992', '1.5', '1.0', '{"é":1}'] loop
    v_raised := false;
    begin
      perform private.stable_stringify(f::jsonb);
    exception when sqlstate 'TF940' then
      v_raised := true;
    end;
    if not v_raised then
      raise exception 'SELF-TEST FAILED: % was not refused', f using errcode = 'TF952';
    end if;
  end loop;

  -- 3. Normalization: vertical tab trimmed, edge 'v' kept, ASCII-only lower.
  if private.normalized_email(E'\x0b V@B.CV \t') is distinct from 'v@b.cv'
     or private.normalized_email(E'\x0b\f') is not null
     or private.normalized_email('İÉ@B.C') is distinct from 'İÉ@b.c'
     or private.valid_counterparty_name(repeat('😀', 200)) is distinct from true
     or private.valid_counterparty_name(repeat('a', 201)) is distinct from false
     or private.valid_counterparty_name('') is distinct from false then
    raise exception 'SELF-TEST FAILED: normalization' using errcode = 'TF953';
  end if;
end $$;
