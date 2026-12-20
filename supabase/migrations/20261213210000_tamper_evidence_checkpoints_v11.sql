-- Tamper evidence, Lean v1: defensive read-only evidence reader role and narrow
-- RLS policies (decisions 18 A and 20; runbook R2, P2, P2b; Codex T413-4/T414).
-- Ordered AFTER v12 (20261213200000) so the fence log `checkpoint_signer_fence`
-- already exists and is included in the SELECT allowlist and RLS policies, and AFTER
-- 20261213205000 (F3), which removes the PUBLIC EXECUTE grants its function gate refuses.
--
-- Role `tf_evidence_reader`:
--   * NOLOGIN at creation (LOGIN and password are set only by Kenji at P2b);
--   * NOBYPASSRLS, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOINHERIT;
--   * CONNECT on the current database, USAGE on `public` (and `supabase_migrations`
--     when present);
--   * SELECT only on the exact allowlisted tables needed by R6, R7, E,
--     `containment-state.sql`, and fence log reads;
--   * EXECUTE only on the exact read-only checkpoint helper functions;
--   * one narrow `FOR SELECT TO tf_evidence_reader USING (true)` policy on each
--     allowlisted RLS-enabled `public` table, and on no other table.
--
-- Membership invariant (F1; Kenji's approval 2026-12-09, Codex T418/T419):
--   * outbound: the reader is a member of no role;
--   * inbound: PostgreSQL 16+ gives a non-superuser creator one ADMIN-only grant on
--     the role it creates, made by the bootstrap superuser (oid 10). The migration role
--     cannot revoke it, and the owner path needs it to manage the reader (P2b LOGIN,
--     rollback NOLOGIN, DROP). On the normal path (creator `postgres`) exactly that one
--     row must exist: member postgres, admin, no INHERIT, no SET, grantor oid 10, and it
--     must give postgres none of the reader's privileges. A superuser creator (local
--     diagnostics only) gets no such row, and zero rows are then required. Anything else
--     fails.
-- Direct access (F2 option A): a table or function counts as reachable when the reader
--   has its object privilege (PUBLIC included) AND USAGE on its schema. The reader's
--   schema USAGE is itself pinned, exactly: it must hold USAGE on pg_catalog,
--   information_schema, public and supabase_migrations, and on no other schema
--   (Codex T420-2). Raw PUBLIC grants are not changed here.
--
-- No data changes. Rollback while unused: drop the 9 policies, revoke grants,
-- and drop role `tf_evidence_reader`.

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'tf_evidence_reader') then
    raise exception 'v11 REFUSED: role tf_evidence_reader already exists';
  end if;
end $$;

create role tf_evidence_reader nologin nobypassrls nosuperuser nocreatedb nocreaterole noreplication noinherit;

do $$
begin
  execute format('grant connect on database %I to tf_evidence_reader', current_database());
end $$;

grant usage on schema public to tf_evidence_reader;

grant select on table
  public.signing_keys,
  public.checkpoints,
  public.checkpoint_anchors,
  public.checkpoint_unanchorable,
  public.checkpoint_recovery_pins,
  public.checkpoint_recovery_pin_revocations,
  public.checkpoint_signer_fence,
  public.events,
  public.contracts
to tf_evidence_reader;

do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    grant usage on schema supabase_migrations to tf_evidence_reader;
    grant select on table supabase_migrations.schema_migrations to tf_evidence_reader;
  end if;
end $$;

grant execute on function
  public.checkpoint_leaf_set(timestamptz),
  public.checkpoint_key_history_hash(timestamptz),
  public.checkpoint_ts(timestamptz)
to tf_evidence_reader;

create policy tf_evidence_reader_select on public.signing_keys
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.checkpoints
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.checkpoint_anchors
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.checkpoint_unanchorable
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.checkpoint_recovery_pins
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.checkpoint_recovery_pin_revocations
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.checkpoint_signer_fence
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.events
  for select to tf_evidence_reader using (true);
create policy tf_evidence_reader_select on public.contracts
  for select to tf_evidence_reader using (true);

-- ── Self-test ────────────────────────────────────────────────────────────────
do $$
declare
  v_role pg_roles;
  v_tbl  text;
  v_fn   text;
  v_allow_tables constant text[] := array[
    'public.signing_keys',
    'public.checkpoints',
    'public.checkpoint_anchors',
    'public.checkpoint_unanchorable',
    'public.checkpoint_recovery_pins',
    'public.checkpoint_recovery_pin_revocations',
    'public.checkpoint_signer_fence',
    'public.events',
    'public.contracts'
  ];
  v_allow_select_all constant text[] := array[
    'public.signing_keys',
    'public.checkpoints',
    'public.checkpoint_anchors',
    'public.checkpoint_unanchorable',
    'public.checkpoint_recovery_pins',
    'public.checkpoint_recovery_pin_revocations',
    'public.checkpoint_signer_fence',
    'public.events',
    'public.contracts',
    'supabase_migrations.schema_migrations'
  ];
  v_allow_funcs constant text[] := array[
    'public.checkpoint_leaf_set(timestamptz)',
    'public.checkpoint_key_history_hash(timestamptz)',
    'public.checkpoint_ts(timestamptz)'
  ];
  v_allow_func_oids oid[];
  v_unexpected text;
  v_creator pg_roles;
  -- Schemas the reader may use: the system schemas (PUBLIC USAGE by default) and its two grants.
  v_allow_schemas constant text[] := array['pg_catalog', 'information_schema', 'public', 'supabase_migrations'];
begin
  select * into v_creator from pg_roles where rolname = current_user;
  select * into v_role from pg_roles where rolname = 'tf_evidence_reader';
  if v_role.oid is null
     or v_role.rolcanlogin
     or v_role.rolbypassrls
     or v_role.rolsuper
     or v_role.rolcreaterole
     or v_role.rolcreatedb
     or v_role.rolreplication then
    raise exception 'SELF-TEST FAILED: tf_evidence_reader role attributes';
  end if;
  -- F1, outbound: a member of no role.
  if exists (select 1 from pg_auth_members where member = v_role.oid) then
    raise exception 'SELF-TEST FAILED: tf_evidence_reader must be a member of no role';
  end if;
  -- F1, inbound: exactly the mandated creator grant on the normal path, none for a superuser creator.
  if v_creator.rolsuper then
    if exists (select 1 from pg_auth_members where roleid = v_role.oid) then
      raise exception 'SELF-TEST FAILED: tf_evidence_reader has an unexpected inbound membership';
    end if;
  else
    if v_creator.rolname <> 'postgres'
       or (select rolname from pg_roles where oid = 10) is distinct from 'supabase_admin'
       or not (select rolsuper from pg_roles where oid = 10) then
      raise exception 'SELF-TEST FAILED: v11 must be applied by postgres under bootstrap superuser supabase_admin';
    end if;
    if (select count(*) from pg_auth_members where roleid = v_role.oid) <> 1
       or not exists (select 1 from pg_auth_members m
         where m.roleid = v_role.oid and m.member = v_creator.oid and m.grantor = 10::oid
           and m.admin_option and not m.inherit_option and not m.set_option)
       or pg_has_role(v_creator.oid, v_role.oid, 'USAGE')
       or pg_has_role(v_creator.oid, v_role.oid, 'SET') then
      raise exception 'SELF-TEST FAILED: tf_evidence_reader has an unexpected inbound membership';
    end if;
  end if;

  -- F2, schema USAGE is pinned exactly: every schema in v_allow_schemas (all four must exist) ...
  foreach v_tbl in array v_allow_schemas loop
    if to_regnamespace(v_tbl) is null then
      raise exception 'SELF-TEST FAILED: missing schema USAGE on % (schema absent)', v_tbl;
    end if;
    if not has_schema_privilege('tf_evidence_reader', v_tbl, 'USAGE') then
      raise exception 'SELF-TEST FAILED: missing schema USAGE on %', v_tbl;
    end if;
  end loop;
  if to_regclass('supabase_migrations.schema_migrations') is null then
    raise exception 'SELF-TEST FAILED: supabase_migrations.schema_migrations is absent';
  end if;
  if not has_table_privilege('tf_evidence_reader', 'supabase_migrations.schema_migrations', 'SELECT') then
    raise exception 'SELF-TEST FAILED: missing SELECT on supabase_migrations.schema_migrations';
  end if;
  -- ... and no schema outside it.
  select n.nspname into v_unexpected
  from pg_catalog.pg_namespace n
  where has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')
    and not (n.nspname = any(v_allow_schemas))
  limit 1;
  if v_unexpected is not null then
    raise exception 'SELF-TEST FAILED: unexpected schema USAGE on %', v_unexpected;
  end if;

  foreach v_tbl in array v_allow_tables loop
    if not has_table_privilege('tf_evidence_reader', v_tbl, 'SELECT') then
      raise exception 'SELF-TEST FAILED: missing SELECT on %', v_tbl;
    end if;
  end loop;

  -- Exact direct-access table gate (P2/P2b): every non-system table and every privilege,
  -- reachable when the reader has the privilege (PUBLIC included) and USAGE on the schema.
  select n.nspname || '.' || c.relname || ':' || p.priv into v_unexpected
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid = c.relnamespace
  cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) as p(priv)
  where n.nspname not in ('pg_catalog', 'information_schema')
    and c.relkind in ('r', 'p', 'v', 'm', 'f')
    and has_table_privilege('tf_evidence_reader', c.oid, p.priv)
    and has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')
    and not (p.priv = 'SELECT' and (n.nspname || '.' || c.relname) = any(v_allow_select_all))
  limit 1;
  if v_unexpected is not null then
    raise exception 'SELF-TEST FAILED: unexpected effective table privilege %', v_unexpected;
  end if;

  if (select count(*) from pg_policies
      where schemaname = 'public' and policyname = 'tf_evidence_reader_select'
        and roles = array['tf_evidence_reader']::name[] and cmd = 'SELECT') <> array_length(v_allow_tables, 1) then
    raise exception 'SELF-TEST FAILED: tf_evidence_reader_select policy count mismatch';
  end if;
  if exists (select 1 from pg_policies
      where roles @> array['tf_evidence_reader']::name[]
        and (schemaname <> 'public' or cmd <> 'SELECT'
             or not (('public.' || tablename) = any(v_allow_tables)))) then
    raise exception 'SELF-TEST FAILED: unexpected policy for tf_evidence_reader';
  end if;

  v_allow_func_oids := array[
    'public.checkpoint_leaf_set(timestamptz)'::regprocedure::oid,
    'public.checkpoint_key_history_hash(timestamptz)'::regprocedure::oid,
    'public.checkpoint_ts(timestamptz)'::regprocedure::oid
  ];

  foreach v_fn in array v_allow_funcs loop
    if not has_function_privilege('tf_evidence_reader', v_fn, 'EXECUTE') then
      raise exception 'SELF-TEST FAILED: missing EXECUTE on %', v_fn;
    end if;
  end loop;

  -- Exact direct-access function gate (P2/P2b, includes PUBLIC grants and schema USAGE).
  select n.nspname || '.' || p.oid::regprocedure::text into v_unexpected
  from pg_catalog.pg_proc p
  join pg_catalog.pg_namespace n on n.oid = p.pronamespace
  where has_function_privilege('tf_evidence_reader', p.oid, 'EXECUTE')
    and has_schema_privilege('tf_evidence_reader', n.oid, 'USAGE')
    and not (p.oid = any(v_allow_func_oids))
    and (
      n.nspname = 'public'
      or (p.prosecdef and n.nspname not in ('pg_catalog', 'information_schema')))
  limit 1;
  if v_unexpected is not null then
    raise exception 'SELF-TEST FAILED: unexpected effective EXECUTE privilege on %', v_unexpected;
  end if;
end $$;
