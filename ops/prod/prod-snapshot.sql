-- prod-snapshot.sql: the state projection of run evidence E (runbook E "Reads" and
-- "State projection", T403-3): S0 just before a trigger, S1 just after.
-- Read-only. Run with psql (it uses \gset and \if). It OPENS the read-only
-- repeatable-read transaction and leaves it open, so that V (coverage and history,
-- e.g. prod-leaf-prefix.sql) runs on the same snapshot; the caller ends it:
--   S0:     psql -X -f ops/prod/prod-snapshot.sql -c rollback
--   S1 + V: only through ops/prod/prod-s1v-capture.sql, which owns that transaction (Codex T415-4)
-- Prints one JSON line, the pinned shape (scripts/lib/verifyRunEvidence.mjs PROJECTION_TABLES):
--   {"timestamp": "<YYYY-MM-DDTHH:MI:SS.mmmZ>",  t0/t1: the transaction's first statement, millisecond-truncated
--    "event_count": <n>, "deal_count": <n>,
--    "checkpoints" | "checkpoint_anchors" | "signing_keys" | "checkpoint_recovery_pins" |
--    "checkpoint_recovery_pin_revocations" | "checkpoint_unanchorable": [<every column of every row>] | "absent"}
-- A table whose to_regclass is null is "absent" and is never read. Rows are to_jsonb of the
-- whole row (every column; bytea as \x hex), in a fixed order. deal_count is the number of
-- distinct events.contract_id values.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

begin isolation level repeatable read read only;
-- The first statement takes the snapshot; its clock is the projection's timestamp.
select to_char(date_trunc('milliseconds', clock_timestamp()) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as snapshot_at \gset
do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'prod-snapshot: not in a read-only repeatable read transaction';
  end if;
end $$;

select to_regclass('public.signing_keys') is not null as present_signing_keys,
       to_regclass('public.checkpoints') is not null as present_checkpoints,
       to_regclass('public.checkpoint_anchors') is not null as present_checkpoint_anchors,
       to_regclass('public.checkpoint_unanchorable') is not null as present_checkpoint_unanchorable,
       to_regclass('public.checkpoint_recovery_pins') is not null as present_checkpoint_recovery_pins,
       to_regclass('public.checkpoint_recovery_pin_revocations') is not null as present_checkpoint_recovery_pin_revocations \gset

\if :present_signing_keys
select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"), '[]')::text as rows_signing_keys from public.signing_keys t \gset
\else
\set rows_signing_keys '"absent"'
\endif
\if :present_checkpoints
select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"), '[]')::text as rows_checkpoints from public.checkpoints t \gset
\else
\set rows_checkpoints '"absent"'
\endif
\if :present_checkpoint_anchors
select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"), '[]')::text as rows_checkpoint_anchors from public.checkpoint_anchors t \gset
\else
\set rows_checkpoint_anchors '"absent"'
\endif
\if :present_checkpoint_unanchorable
select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"), '[]')::text as rows_checkpoint_unanchorable from public.checkpoint_unanchorable t \gset
\else
\set rows_checkpoint_unanchorable '"absent"'
\endif
\if :present_checkpoint_recovery_pins
select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"), '[]')::text as rows_checkpoint_recovery_pins from public.checkpoint_recovery_pins t \gset
\else
\set rows_checkpoint_recovery_pins '"absent"'
\endif
\if :present_checkpoint_recovery_pin_revocations
select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text collate "C"), '[]')::text as rows_checkpoint_recovery_pin_revocations from public.checkpoint_recovery_pin_revocations t \gset
\else
\set rows_checkpoint_recovery_pin_revocations '"absent"'
\endif

select jsonb_build_object(
  'timestamp', :'snapshot_at',
  'event_count', (select count(*) from public.events),
  'deal_count', (select count(distinct contract_id) from public.events),
  'checkpoints', :'rows_checkpoints'::jsonb,
  'checkpoint_anchors', :'rows_checkpoint_anchors'::jsonb,
  'signing_keys', :'rows_signing_keys'::jsonb,
  'checkpoint_recovery_pins', :'rows_checkpoint_recovery_pins'::jsonb,
  'checkpoint_recovery_pin_revocations', :'rows_checkpoint_recovery_pin_revocations'::jsonb,
  'checkpoint_unanchorable', :'rows_checkpoint_unanchorable'::jsonb);
