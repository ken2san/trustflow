-- reconcile.sql: R6 read-only reconciliation snapshot (tamper-evidence runbook
-- Ground rules, R2, R6, P2b).
-- Read-only. Run with psql (it uses \gset and \if), on the reader or owner path:
--   psql -X -f ops/prod/reconcile.sql
-- Prints one JSON line containing server timestamps (clock_timestamp and
-- transaction_timestamp), applied migration history, catalog object presence
-- and read-only self-test checks, all checkpoint-family rows (or "absent" when
-- to_regclass is null), newest fence row (generation and state), and event/deal
-- counts. Everything runs in one read-only repeatable-read transaction, rolled
-- back at the end. Reader checks use v11's definitions (F1: outbound and the exact
-- pinned inbound creator row; F2: direct access = object privilege AND schema USAGE,
-- schema USAGE exactly pg_catalog, information_schema, public, supabase_migrations). unexpected_table_privs,
-- unexpected_public_fn_exec and unexpected_policies also count each v11 requirement that is missing or mismatched (Codex P2 R1 ③), so an
-- incomplete reader never reads as zero.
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
    raise exception 'reconcile: not in a read-only repeatable read transaction';
  end if;
end $$;

select coalesce(jsonb_agg(version order by version), '[]')::text as history
  from supabase_migrations.schema_migrations \gset

select to_regclass('public.signing_keys') is not null as present_signing_keys,
       to_regclass('public.checkpoints') is not null as present_checkpoints,
       to_regclass('public.checkpoint_anchors') is not null as present_checkpoint_anchors,
       to_regclass('public.checkpoint_unanchorable') is not null as present_checkpoint_unanchorable,
       to_regclass('public.checkpoint_recovery_pins') is not null as present_checkpoint_recovery_pins,
       to_regclass('public.checkpoint_recovery_pin_revocations') is not null as present_checkpoint_recovery_pin_revocations,
       to_regclass('public.checkpoint_signer_fence') is not null as present_checkpoint_signer_fence \gset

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
  'null'::jsonb)::text as fence_head \gset
\else
\set fence_head '"absent"'
\endif

select jsonb_build_object(
  'clock_timestamp', :'clock_at',
  'transaction_timestamp', :'tx_at',
  'history', :'history'::jsonb,
  'objects', jsonb_build_object(
    'tables', jsonb_build_object(
      'signing_keys', to_regclass('public.signing_keys') is not null,
      'checkpoints', to_regclass('public.checkpoints') is not null,
      'checkpoint_anchors', to_regclass('public.checkpoint_anchors') is not null,
      'checkpoint_unanchorable', to_regclass('public.checkpoint_unanchorable') is not null,
      'checkpoint_recovery_pins', to_regclass('public.checkpoint_recovery_pins') is not null,
      'checkpoint_recovery_pin_revocations', to_regclass('public.checkpoint_recovery_pin_revocations') is not null,
      'checkpoint_signer_fence', to_regclass('public.checkpoint_signer_fence') is not null),
    'functions', jsonb_build_object(
      'checkpoint_record_v12', to_regprocedure('public.checkpoint_record(bigint, jsonb, jsonb, text)') is not null,
      'checkpoint_anchor_record_v12', to_regprocedure('public.checkpoint_anchor_record(bigint, bigint, text, text, text, timestamptz, text)') is not null,
      'checkpoint_signer_fence_admit', to_regprocedure('public.checkpoint_signer_fence_admit(bigint)') is not null,
      'checkpoint_signer_fence_transition', to_regprocedure('public.checkpoint_signer_fence_transition(text, bigint)') is not null,
      'checkpoint_unanchorable_guard', to_regprocedure('public.checkpoint_unanchorable_guard()') is not null,
      'checkpoint_unanchorable_one_per_statement', to_regprocedure('public.checkpoint_unanchorable_one_per_statement()') is not null,
      'checkpoint_mark_unanchorable_dropped', to_regprocedure('public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)') is null),
    'reader_role', (
      select case
        when r.oid is not null then jsonb_build_object(
          'exists', true,
          'rolcanlogin', r.rolcanlogin,
          'rolbypassrls', r.rolbypassrls,
          'rolsuper', r.rolsuper,
          'rolcreaterole', r.rolcreaterole,
          'rolcreatedb', r.rolcreatedb,
          'rolreplication', r.rolreplication,
          -- F1 (v11, runbook P2/P2b): outbound and inbound reported separately.
          'outbound_memberships', (select count(*) from pg_catalog.pg_auth_members m where m.member = r.oid),
          'inbound_memberships', (
            select coalesce(jsonb_agg(jsonb_build_object(
                'member', m.member::regrole::text, 'grantor_oid', m.grantor::oid::bigint, 'grantor', m.grantor::regrole::text,
                'admin_option', m.admin_option, 'inherit_option', m.inherit_option, 'set_option', m.set_option)
              order by m.member::regrole::text), '[]'::jsonb)
            from pg_catalog.pg_auth_members m where m.roleid = r.oid),
          -- True only for exactly the pinned creator row: postgres, from oid 10 = supabase_admin (superuser),
          -- ADMIN only, no INHERIT/SET, and postgres holding none of the reader's privileges.
          'inbound_matches_pinned', (
            (select count(*) from pg_catalog.pg_auth_members m where m.roleid = r.oid) = 1
            and exists (select 1 from pg_catalog.pg_auth_members m
              where m.roleid = r.oid and m.member = (select oid from pg_catalog.pg_roles where rolname = 'postgres')
                and m.grantor = 10::oid and m.admin_option and not m.inherit_option and not m.set_option)
            and (select rolname = 'supabase_admin' and rolsuper from pg_catalog.pg_roles where oid = 10)
            and not pg_has_role('postgres', r.oid, 'USAGE')
            and not pg_has_role('postgres', r.oid, 'SET')))
        else jsonb_build_object('exists', false)
      end
      from (select 1) one
      left join pg_catalog.pg_roles r on r.rolname = 'tf_evidence_reader')),
  'self_tests', jsonb_build_object(
    'rls_enabled', (
      select coalesce(jsonb_object_agg(c.relname, c.relrowsecurity order by c.relname), '{}'::jsonb)
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'
        and c.relname in (
          'signing_keys', 'checkpoints', 'checkpoint_anchors', 'checkpoint_unanchorable',
          'checkpoint_recovery_pins', 'checkpoint_recovery_pin_revocations', 'checkpoint_signer_fence')),
    'mark_rpc_absent', to_regprocedure('public.checkpoint_mark_unanchorable(bigint, text, text, text, timestamptz)') is null,
    'reader_effective_privileges', (
      select case
        when r.oid is not null then jsonb_build_object(
          'unexpected_table_privs', (
            select count(*)
            from pg_catalog.pg_class c
            join pg_catalog.pg_namespace n on n.oid = c.relnamespace
            cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as p(priv)
            where n.nspname not in ('pg_catalog', 'information_schema')
              and c.relkind in ('r', 'p', 'v', 'm', 'f')
              and has_table_privilege('tf_evidence_reader', c.oid, p.priv)
              -- F2 option A: direct access needs USAGE on the schema too.
              and has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')
              and not (
                p.priv = 'SELECT'
                and (n.nspname || '.' || c.relname) in (
                  'public.signing_keys', 'public.checkpoints', 'public.checkpoint_anchors',
                  'public.checkpoint_unanchorable', 'public.checkpoint_recovery_pins',
                  'public.checkpoint_recovery_pin_revocations', 'public.checkpoint_signer_fence',
                  'public.events', 'public.contracts', 'supabase_migrations.schema_migrations')))
            -- Plus each required SELECT (v11) that is missing, or whose relation or schema USAGE is absent (Codex P2 R1 ③).
            + (select count(*)
               from (values ('public.signing_keys'), ('public.checkpoints'), ('public.checkpoint_anchors'),
                            ('public.checkpoint_unanchorable'), ('public.checkpoint_recovery_pins'),
                            ('public.checkpoint_recovery_pin_revocations'), ('public.checkpoint_signer_fence'),
                            ('public.events'), ('public.contracts'), ('supabase_migrations.schema_migrations')) as req(rel)
               where not coalesce(
                 has_table_privilege('tf_evidence_reader', to_regclass(req.rel)::oid, 'SELECT')
                 and has_schema_privilege('tf_evidence_reader',
                   (select n.oid from pg_catalog.pg_namespace n where n.nspname = split_part(req.rel, '.', 1)), 'USAGE'),
                 false)),
          'unexpected_public_fn_exec', (
            select count(*)
            from pg_catalog.pg_proc pr
            join pg_catalog.pg_namespace n on n.oid = pr.pronamespace
            where n.nspname = 'public'
              and has_function_privilege('tf_evidence_reader', pr.oid, 'EXECUTE')
              and has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')
              and pr.oid is distinct from to_regprocedure('public.checkpoint_leaf_set(timestamptz)')::oid
              and pr.oid is distinct from to_regprocedure('public.checkpoint_key_history_hash(timestamptz)')::oid
              and pr.oid is distinct from to_regprocedure('public.checkpoint_ts(timestamptz)')::oid)
            -- Plus each required helper EXECUTE (v11) that is missing, or whose function or schema USAGE is absent.
            + (select count(*)
               from (values ('public.checkpoint_leaf_set(timestamptz)'), ('public.checkpoint_key_history_hash(timestamptz)'),
                            ('public.checkpoint_ts(timestamptz)')) as req(fn)
               where not coalesce(
                 has_function_privilege('tf_evidence_reader', to_regprocedure(req.fn)::oid, 'EXECUTE')
                 and has_schema_privilege('tf_evidence_reader',
                   (select n.oid from pg_catalog.pg_namespace n where n.nspname = 'public'), 'USAGE'),
                 false)),
          'unexpected_secdef_exec', (
            select count(*)
            from pg_catalog.pg_proc pr
            join pg_catalog.pg_namespace n on n.oid = pr.pronamespace
            where pr.prosecdef
              and n.nspname not in ('pg_catalog', 'information_schema')
              and has_function_privilege('tf_evidence_reader', pr.oid, 'EXECUTE')
              and has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')
              and pr.oid is distinct from to_regprocedure('public.checkpoint_leaf_set(timestamptz)')::oid
              and pr.oid is distinct from to_regprocedure('public.checkpoint_key_history_hash(timestamptz)')::oid
              and pr.oid is distinct from to_regprocedure('public.checkpoint_ts(timestamptz)')::oid),
          -- The reader's schema USAGE, which must be exactly these four.
          'schema_usage', (
            select coalesce(jsonb_agg(n.nspname order by n.nspname), '[]'::jsonb)
            from pg_catalog.pg_namespace n where has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')),
          'schema_usage_exact', (
            select coalesce(array_agg(n.nspname::text order by n.nspname), '{}')
            from pg_catalog.pg_namespace n where has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE'))
            = array['information_schema', 'pg_catalog', 'public', 'supabase_migrations'],
          'unexpected_policies', (
            select count(*)
            from pg_catalog.pg_policies pol
            where pol.roles @> array['tf_evidence_reader']::name[]
              and (
                pol.schemaname <> 'public'
                or pol.cmd <> 'SELECT'
                or ('public.' || pol.tablename) not in (
                  'public.signing_keys', 'public.checkpoints', 'public.checkpoint_anchors',
                  'public.checkpoint_unanchorable', 'public.checkpoint_recovery_pins',
                  'public.checkpoint_recovery_pin_revocations', 'public.checkpoint_signer_fence',
                  'public.events', 'public.contracts')))
            -- Plus each of v11's nine required policies not present exactly once as `tf_evidence_reader_select`:
            -- permissive, FOR SELECT, TO tf_evidence_reader only, USING (true), no WITH CHECK.
            + (select count(*)
               from (values ('signing_keys'), ('checkpoints'), ('checkpoint_anchors'), ('checkpoint_unanchorable'),
                            ('checkpoint_recovery_pins'), ('checkpoint_recovery_pin_revocations'), ('checkpoint_signer_fence'),
                            ('events'), ('contracts')) as req(tbl)
               where (select count(*) from pg_catalog.pg_policies pol
                      where pol.schemaname = 'public' and pol.tablename = req.tbl and pol.policyname = 'tf_evidence_reader_select'
                        and pol.permissive = 'PERMISSIVE' and pol.cmd = 'SELECT'
                        and pol.roles = array['tf_evidence_reader']::name[]
                        and pol.qual = 'true' and pol.with_check is null) <> 1))
        else null
      end
      from (select 1) one
      left join pg_catalog.pg_roles r on r.rolname = 'tf_evidence_reader')),
  -- Raw ACL evidence for F2, recorded and never changed: the extensions schema and its two PUBLIC-readable views.
  'extension_acls', jsonb_build_object(
    'extensions_schema', (select nspacl::text from pg_catalog.pg_namespace where nspname = 'extensions'),
    'pg_stat_statements', (select c.relacl::text from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'extensions' and c.relname = 'pg_stat_statements'),
    'pg_stat_statements_info', (select c.relacl::text from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'extensions' and c.relname = 'pg_stat_statements_info')),
  'signing_keys', :'rows_signing_keys'::jsonb,
  'checkpoint_recovery_pins', :'rows_checkpoint_recovery_pins'::jsonb,
  'checkpoint_recovery_pin_revocations', :'rows_checkpoint_recovery_pin_revocations'::jsonb,
  'checkpoints', :'rows_checkpoints'::jsonb,
  'checkpoint_anchors', :'rows_checkpoint_anchors'::jsonb,
  'checkpoint_unanchorable', :'rows_checkpoint_unanchorable'::jsonb,
  'fence', :'fence_head'::jsonb,
  'event_count', (select count(*) from public.events),
  'deal_count', (select count(distinct contract_id) from public.events));

rollback;
