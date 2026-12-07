T451: BLOCKED at item 6. Items 1–5 PASS. The E2E apply of the reviewed migration was **refused by the Claude Code permission classifier** ("Destructive or Unwanted Actions"). Nothing was applied, and I did not route around it (e.g. via the Supabase connector's apply_migration). Production untouched.

| # | Item | Result | Evidence |
|---|---|---|---|
| 1 | Delete E2E draft `4f7026c4` | **PASS** | Read first: owner = E2E test earner, `AWAITING_ACCEPTANCE`, invite unused, project "Sandbox walk-through 2026-12-06". Deleted via the app's own owner path (`DELETE /rest/v1/contracts?id=eq.…`, `Prefer: count=exact`, as `deleteDraftContract` does): **204, `content-range */1`**. After: draft gone; `4af55b54` / `5c6577db` / `a204fa08` still `TERMS_ACCEPTED`. E2E only. |
| 2 | Delete T435 preview `dpl_2u721KyV246UaMPv6T3mzp3K1ua5` | **PASS** | Confirmed `target: null` (Preview), project `project-trustflow`, ref `tf-sandbox` @ `c491d39`. Its record still listed `tf-sandbox.loveharu.ca` (historical); a lookup showed that hostname resolves to the **tf-sandbox project's production** `dpl_AsVpiDi9G2P5sWjD9rru94iNYmxL`, so it was not affected. `vercel remove project-trustflow-10czznj2t-team-kenji.vercel.app --confirm-name …` (the CLI requires a confirm-name for agents after human approval; Kenji's OK named this deletion): **"Removed 1 deployment"**. After: `tf-sandbox.loveharu.ca` 200, `project-trustflow.vercel.app` 200. |
| 3 | Push report commits | **PASS** | `git push origin main`: **`cb48339..a49ee24`** (no force; items 1–2 made no commits). GHA `verify` **47760264684 success**. Production **`dpl_3Hq4FpM2Cu7SreiSh2n7ZukVtnVQ` READY** on `a49ee24` (docs-only, so no smoke). `git push origin main:tf-sandbox`: **`cb48339..a49ee24`** (ff). |
| 4 | Migration (revoke anon on `runtime_snapshots`) | **PASS** | **`f8fff32`** adds `supabase/migrations/20261212090000_runtime_snapshots_revoke_anon.sql` (`revoke all privileges on table public.runtime_snapshots from anon;` plus a self-test) and `tests/sql/runtime_snapshots_revoke_anon.sh`. Proved on a disposable copy of the `trustflow-localdb` schema: anon select / insert / upsert / update **denied (42501)**; authenticated upsert ×2 then own-row read OK; RLS still isolates actors. `runtimeState` 34/34; `check:migrations` OK. |
| 5 | Codex review | **GO (2 rounds)** | **T365 NO-GO** (test artifacts in shared /tmp; self-test checked direct grants only and counted policies), fixed in **`51f6aea`**: private `mktemp -d` container dir; effective-privilege checks (`has_table_privilege` / `has_any_column_privilege`, covering PUBLIC, inherited and column grants); RLS-on plus exact policy definitions. The expected policy text was verified identical on E2E and production (read-only catalog). **T366 GO.** |
| 6 | Apply to E2E | **BLOCKED** | Pre-check (E2E, read-only): anon SELECT=t, INSERT=t; authenticated SELECT,INSERT=t, UPDATE(payload)=t; migration head `20261211140000`. An earlier read-only `supabase db push --linked --dry-run` showed the link = E2E (`●`, `supabase/.temp/project-ref` = `yqjtawffpesplqyurlpj`), a temporary login role (no DB password, no 1Password), and **exactly one** pending file: `20261212090000_runtime_snapshots_revoke_anon.sql`. The apply call (`supabase db push --linked`) was **denied by the permission classifier** before it ran. No change on E2E; the sandbox check and smoke were not run. |
| 7 | Report | this file | Committed locally, not pushed. HANDOFF line added. `touryou-wake … blocked` run. |

## To finish item 6 (Kenji / 棟梁)
- **Option (a):** Kenji runs it himself, by typing `! supabase db push --linked` in this session (the link is E2E; confirm with `cat supabase/.temp/project-ref`). Then I do the post-check and the sandbox signed-out check.
- **Option (b):** allow this command in Claude Code permissions, then ask me to retry.

Not proposed: applying through another tool. The refusal covers the action, not the tool.

Production apply waits for Kenji in the morning, as instructed.

## Local commits (unpushed)
`f8fff32`, `51f6aea` (migration + fix), and this report commit. Item 3's push happened before them.
