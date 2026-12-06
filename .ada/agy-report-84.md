T84: PASS

R14-5 (apply migrations 11a→12c on production `fqgpzhwvvfsxswlnbbgg`) **PASS** under `.ada/r14-prod-runbook.md` rev 8 (Kenji OK 2026-12-06 2:42 PM ET). Stopped before R14-6 (no Edge Function deploys; no push).

## 1. Command & Exit Code
- Command: `node scripts/r14/prod-release.mjs apply --pin 7d20bcc --e2e-privs /tmp/tf-r14-e2e.swrG2Y/e2e-privs.txt --e2e-privs-sha256 70d6f5db2487d5d82e6554f12a6099ab6f22af4a64c6490468d53cb148bbe7c7 --run-dir /tmp/tf-r14-prod.MtSzFe`
- Exit code: **0**
- Wrapper JSON output: `{"target":"production","op":"apply","ok":true,"mode":"apply","files":5}`

## 2. Applied Versions (in exact order, `/tmp/tf-r14-prod.MtSzFe/apply.stderr.txt`)
1. `20261209120000_counterpart_accept_canonical.sql` (11a)
2. `20261209130000_counterpart_delegated_accept.sql` (11b)
3. `20261211120000_delegated_counterpart_read.sql` (12a)
4. `20261211130000_delegated_counterpart_append.sql` (12b)
5. `20261211140000_row12_reissue_and_guest_lookup.sql` (12c)

## 3. Post-Apply Verification (enforced by `apply` before exit 0)
- Pre-apply gates re-verified: `e2e-privs.txt` digest (`70d6f5db…`) & shape (21 functions, 8 fields), `checkoutAtPin(7d20bcc)`, CA pin, `url-proof.sql`, `quiet.sql`, strict `dryrun-apply` 5/5 file list — **PASS**
- `postapply.sql` (`--gate true`): **PASS**
  - Migration history count: **63** (all 5 versions `20261209120000`–`20261211140000` present)
  - `private.v5_write_gate`: **`open = true`** (unchanged)
  - ACLs: **PASS** (Phase 2 RPCs `service_role`-only)
  - `cp_v5_events`: **0**
- Privilege parity (`privs.sql` vs E2E): **PASS** — `/tmp/tf-r14-prod.MtSzFe/prod-privs.txt` sha256 `70d6f5db2487d5d82e6554f12a6099ab6f22af4a64c6490468d53cb148bbe7c7` is byte-equal to `/tmp/tf-r14-e2e.swrG2Y/e2e-privs.txt`

## 4. `r5` Record (`query-sql --sql record.sql --label r5`)
- Exit code: **0**
- File: `/tmp/tf-r14-prod.MtSzFe/r5-record.txt`
- `sha256`: `2b55ba5125f76d06ec094bda8acaa60eade5016c97619fc08e8ad6833fb82f1e`
- Values: `1322|2397|1|0|0` (`contracts=1322`, `events=2397`, `grants=1`, `cp_grants=0`, `cp_bound_contracts=0` — unchanged from B0)

## 5. Git State
- Base `HEAD` during R14-5: `9b95f67` (this report + `HANDOFF.md` committed locally on top; not pushed)
