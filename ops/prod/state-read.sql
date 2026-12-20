-- state-read.sql: P1 production state read (tamper-evidence runbook P1, R4, T403-7).
-- Read-only. Run with psql (it uses \gset and \if), on the reader or owner path:
--   psql -X -f ops/prod/state-read.sql
-- Prints one JSON line, the pinned shape:
--   {"history": [<version>, ...],              applied history H, ascending by version
--    "tables": {"signing_keys": <n>|"absent", "checkpoints": ..., "checkpoint_anchors": ...,
--               "checkpoint_unanchorable": ..., "checkpoint_recovery_pins": ...,
--               "checkpoint_recovery_pin_revocations": ...},
--    "event_count": <n>, "deal_count": <n>}
-- A checkpoint-family table whose to_regclass is null is "absent" and is never read.
-- deal_count is the number of distinct events.contract_id values (the deals the leaf set groups by).
-- Everything runs in one read-only repeatable-read transaction, rolled back at the end.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

begin isolation level repeatable read read only;
do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'state-read: not in a read-only repeatable read transaction';
  end if;
end $$;

select coalesce(jsonb_agg(version order by version), '[]')::text as history
  from supabase_migrations.schema_migrations \gset

select to_regclass('public.signing_keys') is not null as present_signing_keys,
       to_regclass('public.checkpoints') is not null as present_checkpoints,
       to_regclass('public.checkpoint_anchors') is not null as present_checkpoint_anchors,
       to_regclass('public.checkpoint_unanchorable') is not null as present_checkpoint_unanchorable,
       to_regclass('public.checkpoint_recovery_pins') is not null as present_checkpoint_recovery_pins,
       to_regclass('public.checkpoint_recovery_pin_revocations') is not null as present_checkpoint_recovery_pin_revocations \gset

\if :present_signing_keys
select count(*) as n_signing_keys from public.signing_keys \gset
\else
\set n_signing_keys '"absent"'
\endif
\if :present_checkpoints
select count(*) as n_checkpoints from public.checkpoints \gset
\else
\set n_checkpoints '"absent"'
\endif
\if :present_checkpoint_anchors
select count(*) as n_checkpoint_anchors from public.checkpoint_anchors \gset
\else
\set n_checkpoint_anchors '"absent"'
\endif
\if :present_checkpoint_unanchorable
select count(*) as n_checkpoint_unanchorable from public.checkpoint_unanchorable \gset
\else
\set n_checkpoint_unanchorable '"absent"'
\endif
\if :present_checkpoint_recovery_pins
select count(*) as n_checkpoint_recovery_pins from public.checkpoint_recovery_pins \gset
\else
\set n_checkpoint_recovery_pins '"absent"'
\endif
\if :present_checkpoint_recovery_pin_revocations
select count(*) as n_checkpoint_recovery_pin_revocations from public.checkpoint_recovery_pin_revocations \gset
\else
\set n_checkpoint_recovery_pin_revocations '"absent"'
\endif

select jsonb_build_object(
  'history', :'history'::jsonb,
  'tables', jsonb_build_object(
    'signing_keys', :'n_signing_keys'::jsonb,
    'checkpoints', :'n_checkpoints'::jsonb,
    'checkpoint_anchors', :'n_checkpoint_anchors'::jsonb,
    'checkpoint_unanchorable', :'n_checkpoint_unanchorable'::jsonb,
    'checkpoint_recovery_pins', :'n_checkpoint_recovery_pins'::jsonb,
    'checkpoint_recovery_pin_revocations', :'n_checkpoint_recovery_pin_revocations'::jsonb),
  'event_count', (select count(*) from public.events),
  'deal_count', (select count(distinct contract_id) from public.events));

rollback;
