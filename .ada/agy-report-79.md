T79: PASS

Restored ONLY `validate-invite-token` on E2E (`yqjtawffpesplqyurlpj`) to M3 (`7d20bcc`) under Kenji's 1:29 PM ET OK. Production `fqgpzhwvvfsxswlnbbgg` untouched; no other function modified; R14-2 not re-run.

## Deploy Result
- Command: `node scripts/r14/e2e-rehearsal.mjs deploy --fn validate-invite-token --ezbr 1884a7ab4056d5f322b1ea431b45014f2d3f0c3590feeb1ec53def132b8aba6a --prev rc1 --pin 7d20bcc --run-dir /tmp/tf-r14-e2e.swrG2Y`
- Result: exit 0 (`{"target":"e2e","op":"deploy","ok":true,"fn":"validate-invite-token","version":47,"ezbr":"1884a7ab4056d5f322b1ea431b45014f2d3f0c3590feeb1ec53def132b8aba6a"}`)
- New version: **v47**
- New `ezbr_sha256`: **`1884a7ab4056d5f322b1ea431b45014f2d3f0c3590feeb1ec53def132b8aba6a`** (exact match to M3 `fn-e2e-m3.json`)

## Read-Only Verification (`E2E_RUN_DIR`: `/tmp/tf-r14-e2e.swrG2Y`, label `post-restore-vit`)
- `fn-read --label post-restore-vit`: **PASS** (exit 0; 8/8 functions `ACTIVE`, `verify_jwt: true`; `validate-invite-token` v47 `1884a7ab4056d5f322b1ea431b45014f2d3f0c3590feeb1ec53def132b8aba6a`; all 7 other functions match M3)
- `secrets-read --label post-restore-vit --expect ""`: **PASS** (exit 0; `names: []`, 0 `ENTRY_*` secrets)
- `git status --porcelain`: **PASS** (empty; clean checkout)

## Handoff
- Pane `%7` (Claude) verified idle (`❯` prompt empty, no `esc to interrupt`, no dialog open); sent `Read .ada/claude-task417-prompt.md and do exactly what it asks.` + `Enter`.
