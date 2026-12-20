-- R7 schema assertion. Run as a standalone file in a fresh psql -X session
-- through the verified owner or full-visibility evidence-reader path.
-- Accept only exit zero and exactly one JSON row with verdict PASS. A query
-- error, missing object, incomplete capture, or HOLD is a failed assertion.
-- Pass -v signer_timezone=<verified signer SQL TimeZone>. A mismatch is HOLD.
-- Check current qualifying deals plus the newest checkpoint's leaf deals,
-- including rows newer than the cutoff, as prepare does for previous leaves.
-- Verify checkpoint-table presence against the approved prefix before use.
-- This checks the event schema, not signature, hash, or chain validity.
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

begin isolation level repeatable read read only;

do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read'
     or current_setting('transaction_read_only') <> 'on' then
    raise exception 'R7 requires a read-only REPEATABLE READ transaction';
  end if;
end $$;

\if :{?signer_timezone}
\else
do $$ begin raise exception 'R7 requires -v signer_timezone=<verified signer SQL TimeZone>'; end $$;
\endif

select to_regclass('public.checkpoints') is not null as r7_checkpoints_present \gset
\if :r7_checkpoints_present
\set r7_previous_query 'select seq, leaves from public.checkpoints order by seq desc limit 1'
\else
\set r7_previous_query 'select null::bigint as seq, null::jsonb as leaves where false'
\endif

with
  anchor as materialized (
    select date_trunc('milliseconds', clock_timestamp()) as cutoff
  ),
  visibility as (
    -- Counts from two invoker reads can agree even under filtering. When RLS
    -- applies, require the pinned full reader policy and conservatively hold
    -- if any restrictive read policy exists.
    select bool_and(not pg_catalog.row_security_active(rel.oid) or (
      current_user = 'tf_evidence_reader'
      and exists (
        select 1 from pg_catalog.pg_policies
        where schemaname = 'public' and tablename = rel.relname
          and policyname = 'tf_evidence_reader_select'
          and permissive = 'PERMISSIVE' and cmd = 'SELECT'
          and roles = array['tf_evidence_reader']::name[] and qual = 'true'
      )
      and not exists (
        select 1 from pg_catalog.pg_policies
        where schemaname = 'public' and tablename = rel.relname
          and permissive = 'RESTRICTIVE' and cmd in ('SELECT', 'ALL')
      )
    )) as visible
    from pg_catalog.pg_class rel
    where rel.oid in (to_regclass('public.events'), to_regclass('public.checkpoints'))
  ),
  leaf_set as materialized (
    select l.contract_id, l.event_count, l.qualifies
    from anchor cross join lateral public.checkpoint_leaf_set(anchor.cutoff) l
  ),
  qualifying as materialized (
    select contract_id, event_count from leaf_set where qualifies is true
  ),
  previous_head as materialized (
    :r7_previous_query
  ),
  previous_leaves as materialized (
    select leaf ->> 'contract_id' as contract_id
    from previous_head cross join lateral jsonb_array_elements(
      case when jsonb_typeof(leaves) = 'array' then leaves else '[]'::jsonb end
    ) as item(leaf)
  ),
  cohort as materialized (
    select contract_id from qualifying
    union
    select contract_id from previous_leaves
  ),
  patterns as (
    select
      '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' as uuid,
      '^[0-9a-f]{64}$' as digest,
      -- Typed timestamptz already enforces the calendar; JS Date.UTC maps
      -- years 0..99 to 1900..1999, so snapshot.ts rejects those years.
      '^(0[1-9][0-9]{2}|[1-9][0-9]{3})-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?[+-]([01][0-9]|2[0-3]):[0-5][0-9]$' as pg_timestamp,
      '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$' as v5_type
  ),
  checked as materialized (
    -- Select the 13 fields in snapshot.ts EVENT_KEYS. PostgreSQL's typed
    -- columns plus explicit null checks enforce the prepare projection shape.
    select e.contract_id, (e.created_at <= anchor.cutoff) as at_cutoff,
      (
        e.id::text collate "C" ~ pat.uuid
        and e.contract_id collate "C" ~ pat.uuid
        and e.type <> ''
        and e.actor_id is not null
        and (to_jsonb(e.created_at) #>> '{}') collate "C" ~ pat.pg_timestamp
        and (e.dod_hash is null or e.dod_hash collate "C" ~ pat.digest)
        and (e.prev_event_hash is null or e.prev_event_hash = 'GENESIS' or e.prev_event_hash collate "C" ~ pat.digest)
        and (e.payload_hash is null or e.payload_hash collate "C" ~ pat.digest)
        and (e.agreement_hash is null or e.agreement_hash collate "C" ~ pat.digest)
        and (e.event_hash is null or e.event_hash collate "C" ~ pat.digest)
        and case when e.hash_version = 5 then
          e.actor_id collate "C" ~ pat.uuid
          and e.credential_id::text collate "C" ~ pat.uuid
          and e.type collate "C" ~ pat.v5_type
          and e.dod_hash is not null and e.payload_hash is not null and e.prev_event_hash is not null
          and e.issuer_kind in ('owner_account', 'counterpart_account')
          and e.created_at = date_trunc('milliseconds', e.created_at)
          and extract(year from e.created_at at time zone 'UTC') between 1 and 9999
        else
          (e.hash_version is null or e.hash_version in (1, 2, 3, 4))
          and e.credential_id is null and e.issuer_kind is null
        end
      ) is true as valid
    from public.events e
    join cohort q on q.contract_id = e.contract_id
    cross join anchor
    cross join patterns pat
  ),
  by_deal as (
    select contract_id, count(*) filter (where at_cutoff) as cutoff_events
    from checked
    group by contract_id
  ),
  coverage as (
    select count(*) filter (where q.event_count is distinct from b.cutoff_events) as count_mismatches
    from qualifying q left join by_deal b using (contract_id)
  ),
  counts as (
    select count(*) as checked_events, count(*) filter (where not valid) as violations
    from checked
  )
select jsonb_build_object(
  'verdict', case when current_setting('TimeZone') = :'signer_timezone'
    and visibility.visible and counts.violations = 0 and coverage.count_mismatches = 0
    and not exists (select 1 from leaf_set where qualifies is null or contract_id is null or event_count is null or event_count < 1)
    and (select count(*) = count(distinct contract_id) from leaf_set)
    and not exists (select 1 from previous_head where jsonb_typeof(leaves) is distinct from 'array')
    and not exists (
      select 1 from previous_leaves cross join patterns
      where (contract_id collate "C" ~ patterns.uuid) is not true
    )
    and (select count(*) = count(distinct contract_id) from previous_leaves)
    then 'PASS' else 'HOLD' end,
  'reader_role', current_user,
  'session_timezone', current_setting('TimeZone'),
  'expected_signer_timezone', :'signer_timezone',
  'checkpoints_present', :'r7_checkpoints_present'::boolean,
  'previous_checkpoint_seq', (select seq from previous_head),
  'cutoff', to_char(anchor.cutoff at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'qualifying_deals', (select count(*) from qualifying),
  'previous_leaf_deals', (select count(*) from previous_leaves),
  'cohort_deals', (select count(*) from cohort),
  'excluded_deals', (select count(*) from leaf_set where qualifies is false),
  'checked_events', counts.checked_events,
  'violations', counts.violations,
  'count_mismatches', coverage.count_mismatches,
  'visibility_confirmed', visibility.visible
)
from anchor cross join visibility cross join counts cross join coverage;

rollback;
