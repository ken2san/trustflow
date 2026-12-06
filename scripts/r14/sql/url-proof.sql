-- Run over the IDENTICAL push URL. One line: PASS or FAIL:<labels>.
select case when x = '' then 'PASS' else 'FAIL:' || x end from (select concat_ws(',',
  case when current_setting('lock_timeout') <> '5s' then 'lock_timeout' end,
  case when current_setting('statement_timeout') <> '2min' then 'statement_timeout' end,
  case when not coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false) then 'no_ssl' end,
  case when current_setting('transaction_isolation') <> 'read committed' then 'isolation' end) as x) s;
