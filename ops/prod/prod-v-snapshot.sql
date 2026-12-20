-- prod-v-snapshot.sql: the V capture of run evidence E (runbook E "Reads": V is the
-- coverage and history evaluation run INSIDE S1's transaction). Its output is the raw V
-- that scripts/lib/runEvidenceAdapter.mjs reads (RAW_V_KEYS, LEAF_SET_KEYS, PREFIX_EVENT_KEYS).
-- Read-only. Run it only through ops/prod/prod-s1v-capture.sql, the one capture path that
-- runs prod-snapshot.sql and this file in a single psql transaction and then ends it
-- (Codex T415-4); see that file for the invocation and the validity rule.
-- Provenance of each input, nothing invented here:
--   cutoff              the signer-attested c, copied from the trigger response (-v cutoff);
--   mode, seq           the trigger response's status and seq (-v mode, -v seq for created only);
--   snapshot_timestamp  prod-snapshot.sql's own :snapshot_at (the S1 timestamp t1), read from
--                       the psql variable it set; never recomputed.
-- It refuses to run outside a read-only repeatable-read transaction or without :snapshot_at.
-- It also compares this transaction's start with S1's millisecond timestamp. That is a
-- CONSISTENCY CHECK only (it catches a transaction begun after S1 in a later millisecond);
-- it cannot prove transaction identity. Identity comes from prod-s1v-capture.sql.
-- Prints one JSON line, the pinned shape:
--   {"cutoff": c, "snapshot_timestamp": t1,
--    "key_history_hash": checkpoint_key_history_hash(c),
--    "leaf_set": [{contract_id, head_event_id, head_event_hash, event_count, qualifies}],
--                every row of checkpoint_leaf_set(c), qualifying or not, by contract_id (C order);
--    "prefix_events": [{contract_id, rank, event_id, event_hash, created_at}]}
--                for each leaf of the earlier checkpoint (created: seq - 1, none for seq 1;
--                unchanged: the newest checkpoint in this snapshot), the deal's event at rank
--                event_count among its events with created_at <= c, ordered by (created_at, id);
--                a leaf with no such event has no row.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'prod-v-snapshot: run inside the read-only repeatable read transaction of prod-snapshot.sql';
  end if;
end $$;

\if :{?snapshot_at}
\else
do $$ begin raise exception 'prod-v-snapshot: :snapshot_at is not set; run prod-snapshot.sql first in this session'; end $$;
\endif
\if :{?cutoff}
\else
do $$ begin raise exception 'prod-v-snapshot: -v cutoff=<canonical instant> is required'; end $$;
\endif
\if :{?mode}
\else
do $$ begin raise exception 'prod-v-snapshot: -v mode=created|unchanged is required'; end $$;
\endif

-- Consistency check, not proof of identity: now() is this transaction's start, and S1's
-- transaction started before its snapshot_at was taken.
select :'cutoff' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$' as cutoff_ok,
       date_trunc('milliseconds', now()) <= :'snapshot_at'::timestamptz as same_transaction,
       :'mode' = 'created' as is_created,
       :'mode' = 'unchanged' as is_unchanged \gset
\if :cutoff_ok
\else
do $$ begin raise exception 'prod-v-snapshot: cutoff is not a canonical instant'; end $$;
\endif
\if :same_transaction
\else
do $$ begin raise exception 'prod-v-snapshot: consistency check failed (this transaction began after the S1 timestamp); capture through prod-s1v-capture.sql'; end $$;
\endif

\if :is_created
\if :{?seq}
select :'seq' ~ '^[1-9][0-9]{0,17}$' as seq_ok \gset
\if :seq_ok
select (:'seq'::bigint - 1)::text as prefix_seq \gset
\else
do $$ begin raise exception 'prod-v-snapshot: seq is not a positive integer'; end $$;
\endif
\else
do $$ begin raise exception 'prod-v-snapshot: mode=created needs -v seq=<n>'; end $$;
\endif
\elif :is_unchanged
\if :{?seq}
do $$ begin raise exception 'prod-v-snapshot: mode=unchanged takes no seq'; end $$;
\endif
select coalesce(max(seq), 0)::text as prefix_seq from public.checkpoints \gset
\else
do $$ begin raise exception 'prod-v-snapshot: mode must be created or unchanged'; end $$;
\endif

with leaf_set as (
  select s.contract_id, s.head_event_id, s.head_event_hash, s.event_count, s.qualifies
  from public.checkpoint_leaf_set(:'cutoff'::timestamptz) s
), earlier as (
  select l->>'contract_id' as contract_id, (l->>'event_count')::bigint as event_count
  from public.checkpoints c, jsonb_array_elements(c.leaves) l
  where c.seq = :'prefix_seq'::bigint
), ranked as (
  select e.contract_id, e.id, e.event_hash, e.created_at,
         row_number() over (partition by e.contract_id order by e.created_at, e.id) as rank
  from public.events e
  where e.contract_id in (select contract_id from earlier) and e.created_at <= :'cutoff'::timestamptz
)
select jsonb_build_object(
  'cutoff', :'cutoff',
  'snapshot_timestamp', :'snapshot_at',
  'key_history_hash', public.checkpoint_key_history_hash(:'cutoff'::timestamptz),
  'leaf_set', coalesce((select jsonb_agg(jsonb_build_object(
      'contract_id', s.contract_id, 'head_event_id', s.head_event_id, 'head_event_hash', s.head_event_hash,
      'event_count', s.event_count, 'qualifies', s.qualifies) order by s.contract_id collate "C") from leaf_set s), '[]'),
  'prefix_events', coalesce((select jsonb_agg(jsonb_build_object(
      'contract_id', r.contract_id, 'rank', r.rank, 'event_id', r.id, 'event_hash', r.event_hash,
      'created_at', r.created_at) order by r.contract_id collate "C")
    from earlier join ranked r on r.contract_id = earlier.contract_id and r.rank = earlier.event_count), '[]'));
