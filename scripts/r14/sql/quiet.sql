-- Immediately before the dry run and again before the push. PASS or FAIL:<labels>.
select case when x = '' then 'PASS' else 'FAIL:' || x end from (select concat_ws(',',
  case when (select count(*) from pg_stat_activity where datname = 'postgres' and state = 'idle in transaction' and pid <> pg_backend_pid()) > 0 then 'idle_in_tx' end,
  case when (select count(*) from pg_stat_activity where datname = 'postgres' and state <> 'idle' and pid <> pg_backend_pid()
             and xact_start < now() - interval '5 seconds') > 0 then 'long_tx' end,
  case when (select count(*) from pg_locks l where l.pid <> pg_backend_pid() and l.relation in
             ('public.events'::regclass, 'public.contracts'::regclass, 'public.entry_agent_credentials'::regclass)) > 0 then 'hot_locks' end) as x) s;
