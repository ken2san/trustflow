T416: DIAGNOSED — the rollback source is wrong for 2 of the 4 routes. Production `validate-invite-token` (and `reissue-guest-access`) still run Task 36 artifacts built from `4b571bf` (2026-11-10), not `724d75a`. Their bundled `_shared` files differ, so a `724d75a` rollback cannot reproduce B0, and is not even behaviourally identical (CORS allow-headers).

TASK: 416
STATE: DONE (diagnosis only)
OWNER: touryou
NEXT_ACTION: Kenji/棟梁 choose the rollback plan below. Separately, restoring E2E `validate-invite-token` to its M3 bytes (`1884a7ab…`) awaits Kenji's OK (棟梁 is asking).
EVIDENCE: below. Offline only: no hosted calls, no deploys, no keychain/op, network-less Docker only. A temporary worktree under /tmp was removed. Card and wrappers not edited.
BLOCKER: a plan decision (Kenji)
TURN: done

## Root cause
1. **Production `validate-invite-token` v19 (`6ae1e8dd…`) is a Task 36 artifact built from `4b571bf`.**
   - HANDOFF "What is deployed, where": "`validate-invite-token` v16 (`6ae1e8dd42362aa4…`) … The other three are still the Task 36 artifacts (from `4b571bf`)".
   - Row 9 P3 (T22) left `validate-invite-token` and `reissue-guest-access` untouched. B5 and later work redeployed nothing there.
   - Production's version numbers rose (v16 → v19) without a byte change, which is why the record compares ezbr, not version.
2. **The wrappers restore one commit for all 4 routes:** `ROLLBACK_SOURCE = 724d75a`, from T406's premise that "production's function source = `724d75a`". That premise holds only for routes deployed in Row 9 P3 from `a8501f9` (functions tree ≡ `724d75a`): `guest-contract-events` and `log-event`.
3. **`validate-invite-token`'s bundle closure differs between `4b571bf` and `724d75a`** (git blob comparison of every local file it bundles):
   - `validate-invite-token/index.ts`, `eventRecord.ts`, `eventCanonical.ts`, `shownTerms.ts`: same;
   - **`_shared/authAssurance.ts`: differs** (`d07d4e9`: additive `entry_agent_grant` type, `grantAssurance()`, a new `assuranceMeaning` branch);
   - **`_shared/eventWriteRules.ts`: differs** (+71 lines: `0462ffe`, `caa109c`, `d07d4e9`);
   - **`_shared/cors.ts`: differs.** The allowed headers gain `x-trustflow-grant`, so the **CORS preflight response changes**: a behavioural difference, not just bytes.

   So the E2E rollback built a newer, pre-Phase-2 variant (`fac71c6b…`). The wrapper correctly refused it with exit 3.
4. **Toolchain is a possible second factor, not separable offline.** The Task 36 deploy's CLI/bundler version is not recorded. This machine has edge-runtime `v1.74.0` and `v1.74.3` cached. The bundle also embeds `esm.sh/@supabase/supabase-js@2.99.1` as fetched at bundle time, and its content may have changed since 2026-11-10.

## Offline reproduction attempt
- Method: `docker run --network none … edge-runtime:v1.74.3 bundle` on a `/tmp` worktree mounted at the main checkout's path (digests are path-bound).
- It **cannot bundle offline.** Every run fails resolving `https://esm.sh/@supabase/supabase-js@2.99.1` (DNS); the bundler does not use the host deno cache (tried `DENO_DIR` and the default cache paths).
- Consistent with T23: CLI 2.105.0 has no offline ezbr path. I did not allow network access (the task is offline-only), so `6ae1e8dd…` could not be recomputed or the `ezbr` = sha256(eszip) hypothesis tested.

## The other routes
| Route | Prod B0 | Built from | Closure vs `724d75a` | Expected R14-2 result |
|---|---|---|---|---|
| `reissue-guest-access` v9 `4c063dd2…` | Task 36 artifact | `4b571bf` | `authAssurance.ts`, `eventWriteRules.ts`, `cors.ts` differ (`index.ts` same) | **would fail the same way** |
| `log-event` v21 `32733aae…` | Row 9 P3 artifact | `a8501f9` ≡ `724d75a` for functions (only `manage-entry-agent-credential` differs) | none | **expected to reproduce**, like `guest-contract-events`, also a Row 9 P3 artifact, which matched exactly (not provable offline) |
| `guest-contract-events` v18 `410153bc…` | Row 9 P3 | `a8501f9` | none | **reproduced in T78** |

## Proposed plan (smallest sound criterion)
**A (recommended): per-route rollback source + an E2E rehearsal for byte identity.**
- Change the wrappers' single `ROLLBACK_SOURCE` to a per-route map:
  - `validate-invite-token`, `reissue-guest-access` → `4b571bf`;
  - `guest-contract-events`, `log-event` → `724d75a`.
- Restore the route's whole bundle closure (`<fn>/` + `_shared/`) from that commit, as now.
- Rehearse on E2E (R14-2) and require exact B0 ezbr.
- **If it reproduces `6ae1e8dd…` / `4c063dd2…`:** production keeps a real, byte-identical, rehearsed rollback. This is the only option that does.
- **Cost:** a small wrapper change + tests + Codex review, then the R14-2 E2E rehearsal under Kenji's OK.

**B (fallback, only if A's rehearsal does not reproduce the bytes, i.e. toolchain or esm.sh drift):** a Codex-reviewed "source-equivalent rollback" criterion, with a defined proof:
1. every local file in the route's bundle closure has a git blob identical to the deployed source commit (`4b571bf`);
2. remote imports have identical version-pinned specifiers;
3. same CLI 2.105.0 + Docker local bundling from the main-checkout path;
4. after the rehearsal on E2E, behavioural probes equal production's B0 behaviour (CORS preflight headers, method refusals, a refusal body).

This is a weaker, documented claim: "the same source, rebuilt", not "the same bytes". Kenji would have to accept it explicitly, because the card says production rollback must be rehearsed.

**C (not recommended): rebuild with the "matching CLI version".** The Task 36 CLI/bundler version is not recorded, and esm.sh content drift would remain. Speculative, and no better than B.

**Avoid:** keeping `724d75a` as the rollback for these 2 routes. It would "roll back" to code production never ran: different CORS allow-headers and a different `authAssurance` / `eventWriteRules`.

## What needs Kenji
1. **The OK to restore E2E `validate-invite-token` to M3** (`1884a7ab…` via `deploy --pin 7d20bcc`), already being asked by 棟梁. E2E is otherwise contained (rc1: 0 unresolved).
2. **Choosing A** (wrapper fix → Codex → R14-2 rehearsal again, a separate E2E OK), and **accepting B in advance as the fallback** if A cannot reproduce bytes, or not.
3. **R14-5 (production apply) stays blocked** until the production rollback is rehearsed under the chosen criterion, per the card.
