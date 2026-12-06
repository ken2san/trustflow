-- R14-1 baseline assertion (read-only; psql -v gate=true on prod). PASS or FAIL:<labels>.
with h as (select count(*) n, max(version) v, count(*) filter (where version >= '20261209') p2 from supabase_migrations.schema_migrations),
     g as (select (select open from private.v5_write_gate) gate, (select count(*) from private.v5_write_tickets) t),
     r as (select count(*) n from pg_proc p join pg_namespace s on s.oid = p.pronamespace where s.nspname = 'public' and p.proname in
           ('accept_invitation_delegated','counterpart_accept_receipt','read_delegated_counterpart_deal',
            'append_delegated_counterpart_event','authorize_delegated_counterpart_append','lookup_guest_contract_by_token')),
     e as (select count(*) n from public.events where issuer_kind = 'counterpart_account')
select case when x = '' then 'PASS' else 'FAIL:' || x end from (select concat_ws(',',
  case when h.n <> 58 then 'history_count' end, case when h.v <> '20261201120000' then 'history_tip' end,
  case when h.p2 <> 0 then 'phase2_migrations_present' end, case when g.gate is distinct from :'gate'::boolean then 'gate' end,
  case when g.t <> 0 then 'tickets' end, case when r.n <> 0 then 'phase2_rpcs_present' end,
  case when e.n <> 0 then 'cp_v5_events' end) as x from h, g, r, e) s;
