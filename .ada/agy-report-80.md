T80: PASS

R14-2 (E2E rollback rehearsal of all 4 existing routes) **PASS** under `.ada/r14-prod-runbook.md` rev 7 (`2f141e2`, Kenji OK 2026-12-06 1:43 PM ET). Every rollback reproduced production's exact B0 `ezbr_sha256` bytes on E2E (`yqjtawffpesplqyurlpj`), and every redeploy restored exact M3 bytes (`7d20bcc`). Production `fqgpzhwvvfsxswlnbbgg` untouched; stopped before R14-3 (no push).

## 1. Pre-Checks
- Fresh `0700` `E2E_RUN_DIR`: `/tmp/tf-r14-e2e2.q69Dd9`
- `git status --porcelain`: empty; `git diff --quiet 7d20bcc -- supabase/`: CLEAN
- `$E fn-read --label rh-pre`: exit 0, 8/8 `ACTIVE`, `verify_jwt: true`
- Rev 7 E2E-at-M3 gate (`jq -e` on `fn-rh-pre.json`): **PASS** (all 8 slugs match pinned M3 digests)

## 2. Per-Route Results (E2E `yqjtawffpesplqyurlpj`)

| Route | Rollback Source | Rollback Ver / `ezbr_sha256` | vs Prod B0 | Redeploy Ver / `ezbr_sha256` (`7d20bcc`) | vs M3 Pin | Checkout Clean |
|---|---|---|---|---|---|---|
| `guest-contract-events` | `724d75a` | v48 `410153bc1569e8fa2704f1b238ac1a05005340d9036b3b3b85eec182c6288af1` | **EXACT MATCH** | v49 `5affc2414d51b2f466f4881efbf0f2b1b04d846c5ea9fca6e958966faa71d56e` | **EXACT MATCH** | `restored: true` |
| `validate-invite-token` | `4b571bf` | v48 `6ae1e8dd42362aa4e33a97014578cfabc0126e49266f70025e73ed8c1b4cb58d` | **EXACT MATCH** | v49 `1884a7ab4056d5f322b1ea431b45014f2d3f0c3590feeb1ec53def132b8aba6a` | **EXACT MATCH** | `restored: true` |
| `reissue-guest-access` | `4b571bf` | v40 `4c063dd2d16609121d9719f2a9bc049d7b1fb492121726ba4790309de2463ab1` | **EXACT MATCH** | v41 `490865df5d762cadc3c908f9f60bcf192c0a8eb3ac5f65fa36e6c4f6ab3e2e96` | **EXACT MATCH** | `restored: true` |
| `log-event` | `724d75a` | v47 `32733aae32860028ed07da74cdcd1971a801451845024f22b69f13e80b17689f` | **EXACT MATCH** | v48 `ccaf7bef06e42cb6310ead5f8ca8d438c2f4072a72be82243c2756a195ddc2b6` | **EXACT MATCH** | `restored: true` |

## 3. New-Route Secrets, 503 Probes & End-State Verification
- `$E secrets-read --label rh --expect ""`: **PASS** (exit 0; `names: []`, 0 `ENTRY_*` secrets)
- E2E 503 probes (`https://yqjtawffpesplqyurlpj.supabase.co/functions/v1`): **ALL PASS**
  - `delegated-counterpart-read` OPTIONS: `200`
  - `delegated-counterpart-read` POST (fake grant): `503` `{"error":"delegated_counterpart_read_unavailable"}` + `cache-control: private, no-store`
  - `delegated-counterpart-accept` OPTIONS: `200`
  - `delegated-counterpart-accept` POST (fake grant): `503` `{"error":"delegated_accept_unavailable"}`
- End-state `$E fn-read --label rh-post` + rev 7 E2E-at-M3 gate (`jq -e`): **PASS** (8/8 `ACTIVE`, `verify_jwt: true`, all 8 `ezbr_sha256` match pinned M3 values)
- `git status --porcelain`: empty (clean checkout)

## 4. Containment
- None required (0 failures, 0 exit 3).

## 5. Git State
- Base `HEAD` during rehearsal: `2f141e2` (this report + `HANDOFF.md` committed locally on top; not pushed)
