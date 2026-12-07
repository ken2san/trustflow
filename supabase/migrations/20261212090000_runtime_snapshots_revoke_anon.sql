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
  if exists (
    select 1 from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'runtime_snapshots' and grantee = 'anon'
  ) or exists (
    select 1 from information_schema.column_privileges
    where table_schema = 'public' and table_name = 'runtime_snapshots' and grantee = 'anon'
  ) then
    raise exception 'SELF-TEST FAILED: anon still holds a privilege on runtime_snapshots';
  end if;
  if not (
    has_table_privilege('authenticated', 'public.runtime_snapshots', 'SELECT')
    and has_table_privilege('authenticated', 'public.runtime_snapshots', 'INSERT')
    and has_column_privilege('authenticated', 'public.runtime_snapshots', 'actor_id', 'UPDATE')
    and has_column_privilege('authenticated', 'public.runtime_snapshots', 'payload', 'UPDATE')
  ) then
    raise exception 'SELF-TEST FAILED: authenticated lost a runtime_snapshots privilege';
  end if;
  if (select count(*) from pg_policies
      where schemaname = 'public' and tablename = 'runtime_snapshots'
        and roles = '{authenticated}') <> 3 then
    raise exception 'SELF-TEST FAILED: runtime_snapshots policies changed';
  end if;
end $$;
