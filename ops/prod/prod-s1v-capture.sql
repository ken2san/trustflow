-- prod-s1v-capture.sql: THE capture path for S1 and V of run evidence E (runbook E
-- "Reads": V runs inside S1's transaction; Codex T415-4). One psql file owns the whole
-- transaction, so nothing can run between S1 and V and no second transaction can start:
--   prod-snapshot.sql opens the read-only REPEATABLE READ transaction and prints S1;
--   prod-v-snapshot.sql runs in that same transaction and prints V;
--   this file then ends it.
-- Usage (psql 10 or later; inputs copied from the trigger response):
--   psql -X -v cutoff=<c> -v mode=created -v seq=<n> -f ops/prod/prod-s1v-capture.sql
--   psql -X -v cutoff=<c> -v mode=unchanged          -f ops/prod/prod-s1v-capture.sql
-- A capture is valid only if psql exits 0 and printed exactly two JSON lines, S1 then V.
-- Any error stops psql (ON_ERROR_STOP) with a non-zero exit: treat that as no capture.
-- The timestamp comparison inside prod-v-snapshot.sql is a consistency check only; the
-- shared transaction is established by running both files from this one file.
\set ON_ERROR_STOP on
\ir prod-snapshot.sql
\ir prod-v-snapshot.sql
rollback;
