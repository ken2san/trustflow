-- p2-verify.sql: P2 readback items that reconcile.sql does not cover (tamper-evidence runbook P2 "Verify").
-- Read-only, owner path. One read-only repeatable-read transaction, rolled back. Prints one JSON line:
--   {"f3_acls": {"<signature>": ["grantee|grantor|privilege|grantable", ...] | null, ...},
--    "guard_definitions_sha256": {"checkpoint_unanchorable_guard": "<hex>" | null,
--                                 "checkpoint_unanchorable_one_per_statement": "<hex>" | null},
--    "service_role_table_privs": {"<table>": ["SELECT", ...] | null, ...},
--    "service_role_column_privs": {"<table>": ["SELECT", ...] | null, ...}}
-- F3 (T[12]): each of the seven functions' canonical ACL, the same encoding as the migration's self-test (grantee
-- 'PUBLIC' for 0, sorted bytewise); the expected value is exactly the four explicit entries, no PUBLIC entry.
-- v10: the SHA-256 of pg_get_functiondef for the two owner-side guard functions, compared by the tool with the
-- digests frozen in the release manifest. A missing function reads null.
-- service_role (runbook P2 "service_role SELECT-only"): every table privilege service_role holds on each of the seven
-- checkpoint-family tables, in a fixed order; a missing table reads null. Column-level grants are not table privileges,
-- so service_role_column_privs lists every privilege has_any_column_privilege reports (table-level OR any column).
\set ON_ERROR_STOP on
\set QUIET on
\pset tuples_only on
\pset format unaligned

begin isolation level repeatable read read only;
do $$
begin
  if current_setting('transaction_isolation') <> 'repeatable read' or current_setting('transaction_read_only') <> 'on' then
    raise exception 'p2-verify: not in a read-only repeatable read transaction';
  end if;
end $$;

select jsonb_build_object(
  'f3_acls', (
    select jsonb_object_agg(s.sig, (
      select case when to_regprocedure(s.sig) is null then null else coalesce(jsonb_agg(e order by e collate "C"), '[]'::jsonb) end
        from (select (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end)
                     || '|' || a.grantor::regrole::text || '|' || a.privilege_type || '|' || a.is_grantable as e
                from pg_catalog.pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(s.sig)) x))
    from unnest(array[
      'public.enforce_event_created_at_follows()',
      'public.enforce_event_parent_contract()',
      'public.enforce_performance_order()',
      'public.refuse_delete_of_contract_with_evidence()',
      'public.require_read_committed(text)',
      'public.set_updated_at()',
      'public.validate_contract_creation_only()']) as s(sig)),
  'guard_definitions_sha256', jsonb_build_object(
    'checkpoint_unanchorable_guard', (select encode(sha256(convert_to(pg_get_functiondef(p), 'UTF8')), 'hex')
      from to_regprocedure('public.checkpoint_unanchorable_guard()') p where p is not null),
    'checkpoint_unanchorable_one_per_statement', (select encode(sha256(convert_to(pg_get_functiondef(p), 'UTF8')), 'hex')
      from to_regprocedure('public.checkpoint_unanchorable_one_per_statement()') p where p is not null)),
  'service_role_table_privs', (
    select jsonb_object_agg(t.name, (
      select case when to_regclass('public.' || t.name) is null then null else coalesce(jsonb_agg(pv.priv order by pv.ord), '[]'::jsonb) end
        from (values (1, 'SELECT'), (2, 'INSERT'), (3, 'UPDATE'), (4, 'DELETE'), (5, 'TRUNCATE'), (6, 'REFERENCES'), (7, 'TRIGGER')) as pv(ord, priv)
       where to_regclass('public.' || t.name) is not null and has_table_privilege('service_role', to_regclass('public.' || t.name), pv.priv)))
    from unnest(array['signing_keys', 'checkpoints', 'checkpoint_anchors', 'checkpoint_unanchorable', 'checkpoint_recovery_pins',
      'checkpoint_recovery_pin_revocations', 'checkpoint_signer_fence']) as t(name)),
  'service_role_column_privs', (
    select jsonb_object_agg(t.name, (
      select case when to_regclass('public.' || t.name) is null then null else coalesce(jsonb_agg(pv.priv order by pv.ord), '[]'::jsonb) end
        from (values (1, 'SELECT'), (2, 'INSERT'), (3, 'UPDATE'), (4, 'REFERENCES')) as pv(ord, priv)
       where to_regclass('public.' || t.name) is not null and has_any_column_privilege('service_role', to_regclass('public.' || t.name), pv.priv)))
    from unnest(array['signing_keys', 'checkpoints', 'checkpoint_anchors', 'checkpoint_unanchorable', 'checkpoint_recovery_pins',
      'checkpoint_recovery_pin_revocations', 'checkpoint_signer_fence']) as t(name)))::text;

rollback;
