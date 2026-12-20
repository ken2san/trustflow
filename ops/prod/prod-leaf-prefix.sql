-- prod-leaf-prefix.sql: the leaf prefix check of run evidence E ("created" check 4,
-- "unchanged" check 3): every leaf of checkpoint :seq is still the prefix of its deal at
-- cutoff :cutoff. For each leaf, among the deal's events with created_at <= cutoff ordered
-- by (created_at, id), the event at rank event_count must exist and be the leaf's head
-- (head_event_id, head_event_hash); later events are allowed.
-- Read-only. Run with psql INSIDE the transaction prod-snapshot.sql opened (V runs in S1's
-- snapshot); this file neither begins nor ends a transaction and refuses to run outside a
-- read-only repeatable-read one:
--   psql -X -f ops/prod/prod-snapshot.sql -v seq=<n> -v cutoff=<YYYY-MM-DDTHH:MI:SS.mmmZ> -f ops/prod/prod-leaf-prefix.sql -c rollback
-- This is a supplementary operator check. The evidence path (the adapter's S1 and V) is
-- captured only through ops/prod/prod-s1v-capture.sql (Codex T415-4).
-- Prints one JSON line, the pinned shape:
--   {"seq": <n>, "cutoff": "<instant>", "checkpoint": "present"|"absent",
--    "cutoff_before_checkpoint": <bool>, "leaves": <n>, "violations": <n>,
--    "violating_contracts": [<contract_id>, ...], "verdict": "PASS"|"FAIL"}
-- PASS only when the checkpoint exists, the cutoff is not before its created_at, and no leaf violates.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'prod-leaf-prefix: run inside the read-only repeatable read transaction of prod-snapshot.sql';
  end if;
end $$;

select (:'seq' ~ '^[1-9][0-9]{0,17}$' and :'cutoff' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$') as args_ok \gset
\if :args_ok
\else
do $$ begin raise exception 'prod-leaf-prefix: -v seq=<n> and -v cutoff=<canonical instant> are required'; end $$;
\endif

with c as (
  select seq, created_at, leaves from public.checkpoints where seq = :'seq'::bigint
), leaf as (
  select l->>'contract_id' as contract_id, l->>'head_event_id' as head_event_id,
         l->>'head_event_hash' as head_event_hash, (l->>'event_count')::bigint as event_count
  from c, jsonb_array_elements(c.leaves) l
), ranked as (
  select e.contract_id, e.id::text as id, e.event_hash,
         row_number() over (partition by e.contract_id order by e.created_at, e.id) as rank
  from public.events e
  where e.contract_id in (select contract_id from leaf) and e.created_at <= :'cutoff'::timestamptz
), checked as (
  select leaf.contract_id,
         r.id is distinct from leaf.head_event_id or r.event_hash is distinct from leaf.head_event_hash as violates
  from leaf left join ranked r on r.contract_id = leaf.contract_id and r.rank = leaf.event_count
), summary as (
  select exists (select 1 from c) as present,
         coalesce((select :'cutoff'::timestamptz < created_at from c), false) as before,
         (select count(*) from leaf) as leaves,
         (select count(*) from checked where violates) as violations,
         coalesce((select jsonb_agg(contract_id order by contract_id collate "C") from checked where violates), '[]') as violating
)
select jsonb_build_object(
  'seq', :'seq'::bigint,
  'cutoff', :'cutoff',
  'checkpoint', case when present then 'present' else 'absent' end,
  'cutoff_before_checkpoint', before,
  'leaves', leaves,
  'violations', violations,
  'violating_contracts', violating,
  'verdict', case when present and not before and violations = 0 then 'PASS' else 'FAIL' end)
from summary;
