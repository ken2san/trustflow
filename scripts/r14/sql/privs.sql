-- Same query on E2E (R14-0a) and prod (R14-4): `diff` of the two outputs must be empty.
select n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', p.prosecdef,
       coalesce(array_to_string(p.proconfig, ';'), ''), pg_get_userbyid(p.proowner),
       has_function_privilege('public', p.oid, 'EXECUTE'), has_function_privilege('anon', p.oid, 'EXECUTE'),
       has_function_privilege('authenticated', p.oid, 'EXECUTE'), has_function_privilege('service_role', p.oid, 'EXECUTE')
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where (n.nspname = 'public' and p.proname in ('accept_invitation_delegated','counterpart_accept_receipt','read_delegated_counterpart_deal',
         'append_delegated_counterpart_event','authorize_delegated_counterpart_append','lookup_guest_contract_by_token','reissue_guest_access'))
   or (n.nspname = 'private' and p.proname in ('agreement_snapshot_v1','normalized_email','sha256_stable','shown_terms_v2','stable_stringify',
         'valid_counterparty_name','counterpart_accept_precheck','resolve_counterpart_accept_grant','shown_terms_v2_from_snapshot',
         'counterpart_read_payload','resolve_counterpart_read_grant','resolve_counterpart_append_grant',
         'v5_counterpart_reserved_fields_status','v5_counterpart_role_permits'))
order by 1;
