-- Tamper evidence, Lean v1: remove PUBLIC EXECUTE from exactly seven public
-- functions (F3; Kenji's approval 2026-12-10 UTC; Codex T418–T421).
-- Ordered after v12 (20261213200000) and before v11 (20261213210000), whose strict
-- direct-access function gate would otherwise stop on these PUBLIC grants.
--
-- The seven functions keep their explicit grants (postgres, anon, authenticated and
-- service_role each hold EXECUTE in their own ACL entry); only the PUBLIC entry is removed:
--   * six trigger functions, which PostgreSQL checks for EXECUTE when a trigger is
--     created, not when it fires: enforce_event_created_at_follows(),
--     enforce_event_parent_contract(), enforce_performance_order(),
--     refuse_delete_of_contract_with_evidence() (SECURITY DEFINER), set_updated_at() and
--     validate_contract_creation_only() (invoker rights);
--   * require_read_committed(text) (SECURITY DEFINER), whose exact callers are all
--     SECURITY DEFINER functions owned by postgres, so their nested call is checked
--     against postgres's explicit grant.
-- Roles that held EXECUTE only through PUBLIC lose it (an inventory of candidates, not a
-- verified list of callers: authenticator, dashboard_user, pgbouncer and the platform
-- admin roles; authenticator switches to anon/authenticated/service_role).
--
-- One statement (Codex T421): the precheck, the revoke and the postcheck run in a single
-- DO block, so any failure leaves every ACL as it was, inside a migration transaction or
-- in autocommit. The precheck requires each function to be owned by postgres and its ACL
-- to equal the reviewed starting ACL exactly (every grantee, grantor, privilege and grant
-- option); the postcheck requires the reviewed ending ACL exactly: the same entries
-- without PUBLIC. Any other starting surface refuses with nothing changed.
--
-- No data changes. Reverting is not a one-line recipe: it needs its own approval, comes
-- AFTER v11 is reverted or its readiness is withdrawn (v11's function gate and the P2/P2b
-- readbacks refuse PUBLIC EXECUTE on these functions), runs as postgres
-- (`grant execute on function <the seven> to public`, grantor postgres), and must then
-- read each ACL back equal to the reviewed starting ACL below.

do $$
declare
  -- Canonical ACL entry: grantee|grantor|privilege|grantable, grantee 'PUBLIC' for 0, sorted bytewise (collate "C").
  c_start constant text[] := array[
    'PUBLIC|postgres|EXECUTE|false',
    'anon|postgres|EXECUTE|false',
    'authenticated|postgres|EXECUTE|false',
    'postgres|postgres|EXECUTE|false',
    'service_role|postgres|EXECUTE|false'
  ];
  c_end constant text[] := array[
    'anon|postgres|EXECUTE|false',
    'authenticated|postgres|EXECUTE|false',
    'postgres|postgres|EXECUTE|false',
    'service_role|postgres|EXECUTE|false'
  ];
  c_seven constant text[] := array[
    'public.enforce_event_created_at_follows()',
    'public.enforce_event_parent_contract()',
    'public.enforce_performance_order()',
    'public.refuse_delete_of_contract_with_evidence()',
    'public.require_read_committed(text)',
    'public.set_updated_at()',
    'public.validate_contract_creation_only()'
  ];
  v_sig text;
  v_fn regprocedure;
  v_acl text[];
begin
  -- Precheck: every function exists, is owned by postgres, and has exactly the reviewed ACL.
  foreach v_sig in array c_seven loop
    v_fn := to_regprocedure(v_sig);
    if v_fn is null then
      raise exception 'F3 REFUSED: % does not exist', v_sig;
    end if;
    if (select proowner::regrole::text from pg_catalog.pg_proc where oid = v_fn) <> 'postgres' then
      raise exception 'F3 REFUSED: % is not owned by postgres', v_sig;
    end if;
    select coalesce(array_agg(e order by e collate "C"), '{}') into v_acl
      from (select (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end)
                   || '|' || a.grantor::regrole::text || '|' || a.privilege_type || '|' || a.is_grantable as e
            from pg_catalog.pg_proc p, aclexplode(p.proacl) a where p.oid = v_fn) x;
    if v_acl is distinct from c_start then
      raise exception 'F3 REFUSED: % ACL is not the reviewed starting ACL: %', v_sig, v_acl;
    end if;
  end loop;

  -- Revoke: only the PUBLIC entry, on exactly these seven.
  foreach v_sig in array c_seven loop
    execute format('revoke execute on function %s from public', v_sig);
  end loop;

  -- Postcheck: exactly the reviewed ending ACL (the explicit entries, unchanged).
  foreach v_sig in array c_seven loop
    select coalesce(array_agg(e order by e collate "C"), '{}') into v_acl
      from (select (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end)
                   || '|' || a.grantor::regrole::text || '|' || a.privilege_type || '|' || a.is_grantable as e
            from pg_catalog.pg_proc p, aclexplode(p.proacl) a where p.oid = to_regprocedure(v_sig)) x;
    if v_acl is distinct from c_end then
      raise exception 'SELF-TEST FAILED: % ACL after the revoke is not the reviewed ending ACL: %', v_sig, v_acl;
    end if;
  end loop;
end $$;
