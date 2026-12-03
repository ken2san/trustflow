-- R1 only (local Docker): one issuer, two deals.
--   pair A: 5 live grants (the live cap).
--   pair B: 10 issued in the window, 4 of them live (the window cap).
set session_replication_role = replica;
insert into auth.users (instance_id, id, aud, role, email, email_confirmed_at, is_anonymous, created_at, updated_at)
values ('00000000-0000-0000-0000-000000000000', '11111111-1111-1111-1111-111111111111',
        'authenticated', 'authenticated', 'r1-owner@example.com', now(), false, now(), now());
insert into public.contracts (id, project_name, dod, amount_minor, amount_jpy, earner_user_id) values
  ('aaaaaaaa-0000-0000-0000-00000000000a', 'R1 pair A', '["x"]', 1000, 1000, '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-0000-0000-0000-00000000000b', 'R1 pair B', '["x"]', 1000, 1000, '11111111-1111-1111-1111-111111111111');
insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, scopes, created_at, expires_at)
select gen_random_uuid(), 'aaaaaaaa-0000-0000-0000-00000000000a', '11111111-1111-1111-1111-111111111111',
       'owner_account', md5('a' || g) || md5('A' || g), array['read'], now() - interval '1 hour', now() + interval '1 day'
from generate_series(1, 5) g;
insert into public.entry_agent_credentials (id, contract_id, issuer_id, issuer_kind, secret_hash, scopes, created_at, expires_at, revoked_at)
select gen_random_uuid(), 'bbbbbbbb-0000-0000-0000-00000000000b', '11111111-1111-1111-1111-111111111111',
       'owner_account', md5('b' || g) || md5('B' || g), array['read'], now() - interval '1 hour', now() + interval '1 day',
       case when g <= 6 then now() - interval '30 minutes' end
from generate_series(1, 10) g;
