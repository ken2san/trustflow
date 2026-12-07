-- Revoke the `anon` role's unused grants on public.runtime_snapshots.
--
-- anon still holds table-level INSERT and SELECT from the table's creation
-- (20260924000000_runtime_snapshots_table.sql revoked only UPDATE, DELETE and
-- TRUNCATE). Nothing can use them: every policy on the table is `to
-- authenticated` (own_runtime_snapshot_insert / _read / _update, keyed to
-- auth.uid()), anon holds no column UPDATE, and since 8445779..cee18c4 the app
-- sends no runtime_snapshots request without a real auth session (T445–T450).
-- The grants only ever produced a wasted read and a 42501 on the write.
--
-- Unchanged: `authenticated` keeps INSERT, SELECT and UPDATE (actor_id,
-- payload); the three policies; every other table and role. A signed-in user,
-- including an anonymous-session user (role `authenticated`), syncs as before.
--
-- Rollback (if ever needed): grant insert, select on public.runtime_snapshots to anon;

revoke all privileges on table public.runtime_snapshots from anon;

do $$
begin
  -- Effective access, not only direct grants: has_*_privilege includes PUBLIC
  -- and inherited roles, and the column check catches standalone column grants.
  if has_table_privilege('anon', 'public.runtime_snapshots',
       'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
     or has_any_column_privilege('anon', 'public.runtime_snapshots',
       'SELECT, INSERT, UPDATE, REFERENCES') then
    raise exception 'SELF-TEST FAILED: anon still has effective access to runtime_snapshots';
  end if;
  if not (
    has_table_privilege('authenticated', 'public.runtime_snapshots', 'SELECT')
    and has_table_privilege('authenticated', 'public.runtime_snapshots', 'INSERT')
    and has_column_privilege('authenticated', 'public.runtime_snapshots', 'actor_id', 'UPDATE')
    and has_column_privilege('authenticated', 'public.runtime_snapshots', 'payload', 'UPDATE')
  ) then
    raise exception 'SELF-TEST FAILED: authenticated lost a runtime_snapshots privilege';
  end if;
  -- RLS on, and exactly the three owner policies as defined by
  -- 20260924000000_runtime_snapshots_table.sql and
  -- 20261106160737_runtime_snapshot_upsert_grant.sql: nothing added, removed or
  -- redefined.
  if not (select relrowsecurity from pg_class where oid = 'public.runtime_snapshots'::regclass) then
    raise exception 'SELF-TEST FAILED: RLS is not enabled on runtime_snapshots';
  end if;
  if (
    select string_agg(
             format('%s|%s|%s|%s|%s|%s', policyname, cmd, array_to_string(roles, ','),
                    coalesce(qual, ''), coalesce(with_check, ''), permissive),
             ';' order by policyname)
    from pg_policies where schemaname = 'public' and tablename = 'runtime_snapshots'
  ) is distinct from
    'own_runtime_snapshot_insert|INSERT|authenticated||(actor_id = (auth.uid())::text)|PERMISSIVE;'
    || 'own_runtime_snapshot_read|SELECT|authenticated|(actor_id = (auth.uid())::text)||PERMISSIVE;'
    || 'own_runtime_snapshot_update|UPDATE|authenticated|(actor_id = (auth.uid())::text)|(actor_id = (auth.uid())::text)|PERMISSIVE'
  then
    raise exception 'SELF-TEST FAILED: runtime_snapshots policies differ from the expected three';
  end if;
end $$;
