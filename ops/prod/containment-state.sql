-- containment-state.sql: read-only containment watch snapshot (tamper-evidence
-- runbook Ground rules, decision 14, P2b, P10).
-- Read-only. Run with psql (it uses \gset and \if), on the reader or owner path:
--   psql -X -f ops/prod/containment-state.sql
-- Prints one JSON line summarizing server timestamps (clock_timestamp and
-- transaction_timestamp), newest checkpoint/anchor/fence state, checkpoint-family
-- row counts (or "absent" when to_regclass is null), and event/deal counts.
-- Everything runs in one read-only repeatable-read transaction, rolled back at
-- the end.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

begin isolation level repeatable read read only;
select to_char(date_trunc('milliseconds', clock_timestamp()) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as clock_at,
       to_char(date_trunc('milliseconds', transaction_timestamp()) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as tx_at \gset
do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'containment-state: not in a read-only repeatable read transaction';
  end if;
end $$;

select to_regclass('public.signing_keys') is not null as present_signing_keys,
       to_regclass('public.checkpoints') is not null as present_checkpoints,
       to_regclass('public.checkpoint_anchors') is not null as present_checkpoint_anchors,
       to_regclass('public.checkpoint_unanchorable') is not null as present_checkpoint_unanchorable,
       to_regclass('public.checkpoint_recovery_pins') is not null as present_checkpoint_recovery_pins,
       to_regclass('public.checkpoint_recovery_pin_revocations') is not null as present_checkpoint_recovery_pin_revocations,
       to_regclass('public.checkpoint_signer_fence') is not null as present_checkpoint_signer_fence \gset

\if :present_signing_keys
select jsonb_build_object(
  'count', count(*),
  'status_count', count(*) filter (where kind = 'status'))::text as sum_signing_keys
  from public.signing_keys \gset
\else
\set sum_signing_keys '"absent"'
\endif
\if :present_checkpoints
select jsonb_build_object(
  'count', count(*),
  'max_seq', coalesce(max(seq), 0),
  'latest_hash', (select c2.checkpoint_hash from public.checkpoints c2 order by c2.seq desc limit 1),
  'latest_created_at', (
    select to_char(date_trunc('milliseconds', c2.created_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    from public.checkpoints c2 order by c2.seq desc limit 1))::text as sum_checkpoints
  from public.checkpoints \gset
\else
\set sum_checkpoints '"absent"'
\endif
\if :present_checkpoint_anchors
select jsonb_build_object(
  'count', count(*),
  'max_seq', coalesce(max(seq), 0),
  'latest_recorded_at', (
    select to_char(date_trunc('milliseconds', a2.recorded_at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    from public.checkpoint_anchors a2 order by a2.seq desc, a2.recorded_at desc, a2.id desc limit 1))::text as sum_checkpoint_anchors
  from public.checkpoint_anchors \gset
\else
\set sum_checkpoint_anchors '"absent"'
\endif
\if :present_checkpoint_unanchorable
select jsonb_build_object('count', count(*))::text as sum_checkpoint_unanchorable
  from public.checkpoint_unanchorable \gset
\else
\set sum_checkpoint_unanchorable '"absent"'
\endif
\if :present_checkpoint_recovery_pins
select jsonb_build_object('count', count(*))::text as sum_checkpoint_recovery_pins
  from public.checkpoint_recovery_pins \gset
\else
\set sum_checkpoint_recovery_pins '"absent"'
\endif
\if :present_checkpoint_recovery_pin_revocations
select jsonb_build_object('count', count(*))::text as sum_checkpoint_recovery_pin_revocations
  from public.checkpoint_recovery_pin_revocations \gset
\else
\set sum_checkpoint_recovery_pin_revocations '"absent"'
\endif
\if :present_checkpoint_signer_fence
select coalesce(
  (select jsonb_build_object(
     'seq', f.seq,
     'generation', f.generation,
     'state', f.state,
     'at', to_char(date_trunc('milliseconds', f.at) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
   from public.checkpoint_signer_fence f
   order by f.seq desc
   limit 1),
  'null'::jsonb)::text as sum_fence \gset
\else
\set sum_fence '"absent"'
\endif

select jsonb_build_object(
  'clock_timestamp', :'clock_at',
  'transaction_timestamp', :'tx_at',
  'signing_keys', :'sum_signing_keys'::jsonb,
  'checkpoints', :'sum_checkpoints'::jsonb,
  'checkpoint_anchors', :'sum_checkpoint_anchors'::jsonb,
  'checkpoint_unanchorable', :'sum_checkpoint_unanchorable'::jsonb,
  'checkpoint_recovery_pins', :'sum_checkpoint_recovery_pins'::jsonb,
  'checkpoint_recovery_pin_revocations', :'sum_checkpoint_recovery_pin_revocations'::jsonb,
  'fence', :'sum_fence'::jsonb,
  'event_count', (select count(*) from public.events),
  'deal_count', (select count(distinct contract_id) from public.events));

rollback;
