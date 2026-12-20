-- signer-fence.sql: the pinned owner-side fence transition (tamper-evidence runbook decision 24 A; P0b step 3b,
-- P8 drains, P10). Owner path only (the transition function has no grant to any API role).
--   psql -X -v action=close|open -v expected_generation=<n> -f ops/prod/signer-fence.sql
-- close: ends the OPEN generation <n>. open: issues generation <n>+1 after the CLOSED generation <n>.
-- The transition runs in its own READ COMMITTED transaction (the function refuses any other isolation) and commits;
-- the readback is a separate read-only repeatable-read transaction. Prints one JSON line:
--   {"transition": {"state": ..., "generation": ...}, "head": {"seq": ..., "generation": ..., "state": ...}}
-- A missing or malformed variable, a wrong expected generation or state (TF030) stops with a non-zero exit and nothing
-- written. Operators must read the head back and compare it with the transition before relying on it.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

select set_config('tf.fence_action', :'action', false) is not null as action_set,
       set_config('tf.fence_expected', :'expected_generation', false) is not null as expected_set \gset
do $$
begin
  if current_setting('tf.fence_action') not in ('close', 'open')
     or current_setting('tf.fence_expected') !~ '^[1-9][0-9]{0,17}$' then
    raise exception 'signer-fence: -v action=close|open and -v expected_generation=<positive integer> are required';
  end if;
end $$;

begin isolation level read committed;
select public.checkpoint_signer_fence_transition(current_setting('tf.fence_action'),
         current_setting('tf.fence_expected')::bigint)::text as transition_result \gset
commit;

begin isolation level repeatable read read only;
select jsonb_build_object(
  'transition', :'transition_result'::jsonb,
  'head', (select jsonb_build_object('seq', f.seq, 'generation', f.generation, 'state', f.state)
             from public.checkpoint_signer_fence f order by f.seq desc limit 1))::text;
rollback;
