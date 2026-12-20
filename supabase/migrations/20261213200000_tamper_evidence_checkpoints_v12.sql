-- Tamper evidence, Lean v1: the signer write fence with admission generations
-- (decision 24 A, Kenji 2026-12-09 3:33 PM ET; Codex T411/T412).
-- 20261213090000 … 170000 are not edited. The planned v10 (pin revocation) and
-- v11 (read-only reader role) take the free versions between 170000 and 200000.
--
-- The signer writes only through checkpoint_record and checkpoint_anchor_record
-- (service_role). Revoking EXECUTE stops new calls while the fence is closed,
-- but restoring the same grant could admit a request that was sent before the
-- fence and was still queued in front of PostgreSQL. So the database keeps a
-- generation:
--   * checkpoint_signer_fence is an owner-only, append-only log; its newest row
--     is the current state: (generation, 'open' | 'closed');
--   * closing appends (g, 'closed'); reopening appends (g + 1, 'open');
--   * both write RPCs now take p_generation, which the signer copies unchanged
--     from the trigger request (x-tf-generation), and refuse unless the current
--     state is open with exactly that generation. A request carries the
--     generation it was sent with, so one that arrives after a close or a
--     reopen is refused, however late it starts or however long it queued;
--   * the check and the write run in one transaction: a write holds the fence
--     table in SHARE mode until it commits, and a transition takes it in
--     EXCLUSIVE mode, so a transition waits for every write in flight, and a
--     write that starts after a transition sees the committed new state.
-- The previous three- and six-argument functions are kept, renamed, owner only,
-- as the bodies the fenced wrappers call; no role but the owner can reach them.
-- No data changes besides the first fence row (generation 1, open), so a
-- signer sending generation 1 works as before.
-- Rollback, only while the fence log has only its first row and only under its
-- own admission stop and approval (it restores the unfenced signatures): drop
-- the two wrappers, rename the bodies back, re-grant EXECUTE on them to
-- service_role, drop the fence functions and the table.

create table public.checkpoint_signer_fence (
  seq bigint generated always as identity primary key,
  generation bigint not null check (generation >= 1),
  state text not null check (state in ('open', 'closed')),
  at timestamptz not null default clock_timestamp()
);
-- Each generation opens once and closes once, so a retired generation can never be reopened (Codex T413).
create unique index checkpoint_signer_fence_one_open on public.checkpoint_signer_fence (generation) where state = 'open';
create unique index checkpoint_signer_fence_one_close on public.checkpoint_signer_fence (generation) where state = 'closed';
create rule no_update_checkpoint_signer_fence as on update to public.checkpoint_signer_fence do instead nothing;
create rule no_delete_checkpoint_signer_fence as on delete to public.checkpoint_signer_fence do instead nothing;
create trigger checkpoint_signer_fence_no_truncate before truncate on public.checkpoint_signer_fence
  for each statement execute function public.checkpoint_evidence_no_truncate();
alter table public.checkpoint_signer_fence enable row level security;
revoke all on public.checkpoint_signer_fence from public, anon, authenticated, service_role;
insert into public.checkpoint_signer_fence (generation, state) values (1, 'open');

/**
 * Null when a write carrying p_generation is admitted, otherwise the refusal
 * reason. Holds the fence log in SHARE mode until the caller's transaction ends.
 */
create function public.checkpoint_signer_fence_admit(p_generation bigint)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v public.checkpoint_signer_fence;
begin
  perform public.checkpoint_require_read_committed();
  lock table public.checkpoint_signer_fence in share mode;
  -- Read committed: this statement's snapshot is taken after the lock, so it sees any transition that committed first.
  select * into v from public.checkpoint_signer_fence order by seq desc limit 1;
  if v.state is distinct from 'open' then
    return 'fence_closed';
  end if;
  if p_generation is null or p_generation <> v.generation then
    return 'generation_mismatch';
  end if;
  return null;
end $$;

/**
 * Owner only (pinned signer-fence SQL): 'close' ends the open generation the
 * caller names; 'open' issues the next generation after the closed one the
 * caller names. Waits for every fenced write in flight, then appends one row.
 */
create function public.checkpoint_signer_fence_transition(p_action text, p_expected_generation bigint)
returns jsonb language plpgsql set search_path = '' as $$
declare
  v public.checkpoint_signer_fence;
begin
  -- A repeatable-read caller would decide on a snapshot older than the lock (Codex T413): refused before the lock.
  perform public.checkpoint_require_read_committed();
  if p_expected_generation is null or p_expected_generation < 1 then
    raise exception 'fence: an expected generation is required' using errcode = 'TF030';
  end if;
  lock table public.checkpoint_signer_fence in exclusive mode;
  select * into v from public.checkpoint_signer_fence order by seq desc limit 1;
  if p_action = 'close' then
    if v.state <> 'open' or v.generation <> p_expected_generation then
      raise exception 'fence: close expects generation % open', p_expected_generation using errcode = 'TF030';
    end if;
    insert into public.checkpoint_signer_fence (generation, state) values (v.generation, 'closed');
    return jsonb_build_object('state', 'closed', 'generation', v.generation);
  elsif p_action = 'open' then
    if v.state <> 'closed' or v.generation <> p_expected_generation then
      raise exception 'fence: open expects generation % closed', p_expected_generation using errcode = 'TF030';
    end if;
    insert into public.checkpoint_signer_fence (generation, state) values (v.generation + 1, 'open');
    return jsonb_build_object('state', 'open', 'generation', v.generation + 1);
  end if;
  raise exception 'fence: action must be close or open' using errcode = 'TF030';
end $$;

alter function public.checkpoint_record(jsonb, jsonb, text) rename to checkpoint_record_unfenced;
alter function public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text) rename to checkpoint_anchor_record_unfenced;

/** checkpoint_record behind the fence: refused (nothing written) unless p_generation is the open generation. */
create function public.checkpoint_record(p_generation bigint, p_header jsonb, p_leaves jsonb, p_signature text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_refusal text;
begin
  v_refusal := public.checkpoint_signer_fence_admit(p_generation);
  if v_refusal is not null then
    return jsonb_build_object('status', 'refused', 'reason', v_refusal);
  end if;
  return public.checkpoint_record_unfenced(p_header, p_leaves, p_signature);
end $$;

/** checkpoint_anchor_record behind the fence; a refusal is bound to the seq and hash asked for. */
create function public.checkpoint_anchor_record(p_generation bigint, p_seq bigint, p_checkpoint_hash text, p_tsa_url text,
  p_token_der_b64 text, p_gen_time timestamptz, p_tsa_chain_pem text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_refusal text;
begin
  v_refusal := public.checkpoint_signer_fence_admit(p_generation);
  if v_refusal is not null then
    return jsonb_build_object('seq', p_seq, 'checkpoint_hash', p_checkpoint_hash, 'status', 'refused', 'reason', v_refusal);
  end if;
  return public.checkpoint_anchor_record_unfenced(p_seq, p_checkpoint_hash, p_tsa_url, p_token_der_b64, p_gen_time, p_tsa_chain_pem);
end $$;

revoke all on function public.checkpoint_record_unfenced(jsonb, jsonb, text),
  public.checkpoint_anchor_record_unfenced(bigint, text, text, text, timestamptz, text),
  public.checkpoint_signer_fence_admit(bigint),
  public.checkpoint_signer_fence_transition(text, bigint)
  from public, anon, authenticated, service_role;
revoke all on function public.checkpoint_record(bigint, jsonb, jsonb, text),
  public.checkpoint_anchor_record(bigint, bigint, text, text, text, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.checkpoint_record(bigint, jsonb, jsonb, text),
  public.checkpoint_anchor_record(bigint, bigint, text, text, text, timestamptz, text)
  to service_role;

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  r text;
begin
  if (select count(*) from public.checkpoint_signer_fence) <> 1
     or not exists (select 1 from public.checkpoint_signer_fence where generation = 1 and state = 'open') then
    raise exception 'SELF-TEST FAILED: the fence must start at generation 1, open';
  end if;
  foreach r in array array['anon', 'authenticated'] loop
    if has_function_privilege(r, 'public.checkpoint_record(bigint, jsonb, jsonb, text)', 'EXECUTE')
       or has_function_privilege(r, 'public.checkpoint_anchor_record(bigint, bigint, text, text, text, timestamptz, text)', 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % can call a fenced write', r;
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if has_table_privilege(r, 'public.checkpoint_signer_fence', 'SELECT')
       or has_table_privilege(r, 'public.checkpoint_signer_fence', 'INSERT')
       or has_function_privilege(r, 'public.checkpoint_record_unfenced(jsonb, jsonb, text)', 'EXECUTE')
       or has_function_privilege(r, 'public.checkpoint_anchor_record_unfenced(bigint, text, text, text, timestamptz, text)', 'EXECUTE')
       or has_function_privilege(r, 'public.checkpoint_signer_fence_admit(bigint)', 'EXECUTE')
       or has_function_privilege(r, 'public.checkpoint_signer_fence_transition(text, bigint)', 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: % reaches the fence or an unfenced write body', r;
    end if;
  end loop;
  if not has_function_privilege('service_role', 'public.checkpoint_record(bigint, jsonb, jsonb, text)', 'EXECUTE')
     or not has_function_privilege('service_role', 'public.checkpoint_anchor_record(bigint, bigint, text, text, text, timestamptz, text)', 'EXECUTE') then
    raise exception 'SELF-TEST FAILED: fenced write grants';
  end if;
  if to_regprocedure('public.checkpoint_record(jsonb, jsonb, text)') is not null
     or to_regprocedure('public.checkpoint_anchor_record(bigint, text, text, text, timestamptz, text)') is not null then
    raise exception 'SELF-TEST FAILED: an unfenced write signature is still callable by its old name';
  end if;
end $$;
