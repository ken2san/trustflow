-- R14-4 post-apply and R14-6 final assertion (read-only; psql -v gate=true on prod). PASS or FAIL:<labels>.
with h as (select count(*) n, max(version) v, array_agg(version order by version) filter (where version >= '20261209') p2
             from supabase_migrations.schema_migrations),
     g as (select (select open from private.v5_write_gate) gate, (select count(*) from private.v5_write_tickets) t),
     pub as (select p.oid from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname in
           ('accept_invitation_delegated','counterpart_accept_receipt','read_delegated_counterpart_deal',
            'append_delegated_counterpart_event','authorize_delegated_counterpart_append','lookup_guest_contract_by_token')),
     prv as (select p.oid from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'private' and p.proname in
           ('agreement_snapshot_v1','normalized_email','sha256_stable','shown_terms_v2','stable_stringify','valid_counterparty_name',
            'counterpart_accept_precheck','resolve_counterpart_accept_grant','shown_terms_v2_from_snapshot','counterpart_read_payload',
            'resolve_counterpart_read_grant','resolve_counterpart_append_grant','v5_counterpart_reserved_fields_status','v5_counterpart_role_permits')),
     e as (select count(*) n from public.events where issuer_kind = 'counterpart_account')
select case when x = '' then 'PASS' else 'FAIL:' || x end from (select concat_ws(',',
  case when h.n <> 63 then 'history_count' end, case when h.v <> '20261211140000' then 'history_tip' end,
  case when h.p2 is distinct from array['20261209120000','20261209130000','20261211120000','20261211130000','20261211140000']::text[] then 'phase2_versions' end,
  case when g.gate is distinct from :'gate'::boolean then 'gate' end, case when g.t <> 0 then 'tickets' end,
  case when (select count(*) from pub) <> 6 then 'public_rpc_count' end,
  case when (select count(*) from prv) < 14 then 'private_fn_count' end,
  case when exists (select 1 from pub where has_function_privilege('public', oid, 'EXECUTE') or has_function_privilege('anon', oid, 'EXECUTE')
       or has_function_privilege('authenticated', oid, 'EXECUTE') or not has_function_privilege('service_role', oid, 'EXECUTE')) then 'public_rpc_acl' end,
  case when exists (select 1 from prv where has_function_privilege('public', oid, 'EXECUTE') or has_function_privilege('anon', oid, 'EXECUTE')
       or has_function_privilege('authenticated', oid, 'EXECUTE') or has_function_privilege('service_role', oid, 'EXECUTE')) then 'private_fn_acl' end,
  case when e.n <> 0 then 'cp_v5_events' end) as x from h, g, e) s;
