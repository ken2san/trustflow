T82: FAIL

R14-4 (`node scripts/r14/prod-release.mjs migrate --pin 7d20bcc --run-dir /tmp/tf-r14-prod.MtSzFe`) exited **1** with exact error label **`dry_run_list_mismatch`** (`ambiguous: false`). Zero writes occurred on production (`fqgpzhwvvfsxswlnbbgg`). Stopped immediately; no retry; no R14-5.

## 1. Command & Exit Code
- Command: `node scripts/r14/prod-release.mjs migrate --pin 7d20bcc --run-dir /tmp/tf-r14-prod.MtSzFe`
- Exit code: **1**
- Wrapper JSON output: `{"target":"production","ok":false,"error":"dry_run_list_mismatch","ambiguous":false}`

## 2. Per-Gate Results (in `scripts/r14/lib.mjs` `migrate()`)
Because `migrate()` fails fast in order and wrote `/tmp/tf-r14-prod.MtSzFe/dryrun.txt`, every gate before `dryRunList()` passed:
1. `checkoutAtPin(7d20bcc)` (clean `supabase/` at pin): **PASS**
2. `checkCa` (`$HOME/.b5/supabase-prod-ca.crt` sha256 pin): **PASS**
3. `url-proof.sql` (over identical push URL: `lock_timeout` 5s, `statement_timeout` 2min, SSL, read committed; 1Password Touch ID approved): **PASS**
4. `quiet.sql` (`--gate true`): **PASS**
5. `supabase db push --db-url <url> --dry-run`: **exited 0** (saved `dryrun.txt`)
6. `dryRunList(dry.stdout)` vs `MIGRATIONS`: **FAIL (`dry_run_list_mismatch`)**

## 3. Exact `dryrun.txt` Contents & File List
- File: `/tmp/tf-r14-prod.MtSzFe/dryrun.txt` (1 line):
  ```
  Finished supabase db push.
  ```
- Parsed migration file list from `dryrun.txt`: **empty (`[]`)** — 0 of 5 expected files (`20261209120000`, `20261209130000`, `20261211120000`, `20261211130000`, `20261211140000`).
- **Diagnosis (read-only code inspection):** In `scripts/r14/lib.mjs`, `migrate()` saves and parses only `dry.stdout` (`save(ctx, 'dryrun.txt', dry.stdout)` / `dryRunList(dry.stdout)`). Supabase CLI `2.105.0` appears to emit the `Would push these migrations: …` list on **`stderr`** (leaving only `Finished supabase db push.` on `stdout`), or else prod has no pending migrations (unlikely given R14-1 `baseline.sql` confirmed 58 migrations, tip `20261201120000`, and no `>= 20261209`). Wrapper needs a reviewed fix to capture/check `stderr` (or `stdout + stderr`) before re-running R14-4.

## 4. Git State
- Base `HEAD` during R14-4: `8b2fdb9` (this report + `HANDOFF.md` committed locally on top; not pushed)
