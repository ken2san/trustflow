-- Recorded only (production is live; totals are not compared for equality).
select (select count(*) from public.contracts) contracts, (select count(*) from public.events) events,
       (select count(*) from public.entry_agent_credentials) grants,
       (select count(*) from public.entry_agent_credentials where issuer_kind = 'counterpart_account') cp_grants,
       (select count(*) from public.contracts where counterpart_account_id is not null) cp_bound_contracts;
