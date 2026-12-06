T417: GO — plan A implemented: per-route rollback sources (byte-identical B0 still required), card rev 7 with an immutable E2E-at-M3 gate; Codex T347 GO (after T346 NO-GO on the card only).

TASK: 417
STATE: DONE
OWNER: touryou
NEXT_ACTION: Rehearse R14-2 again on E2E, all 4 routes, under Kenji's own OK. Precondition: a fresh run dir, `rh-pre` passing the E2E-at-M3 check. Not started.
EVIDENCE: below; local only: no hosted calls, no deploys, no keychain/op, no push
BLOCKER: none (the next step needs Kenji's OK)
TURN: done

## Commits (local, not pushed)
`8de32df` fix(row14): per-route rollback sources so rollbacks reproduce production B0.
- **`ROLLBACK_SOURCES`** (frozen) replaces the single `ROLLBACK_SOURCE`:
  - `validate-invite-token`, `reissue-guest-access` → `4b571bf709c2…` (still the Task 36 production artifacts);
  - `guest-contract-events`, `log-event` → `724d75abde5a…` (≡ Row 9 P3 source `a8501f9`).
- **The source commit must exist locally**, exactly as named (`git rev-parse --verify`), before anything is restored (`rollback_source_unavailable`).
- **Unchanged:** exit 0 only when the deploy succeeds **and** the fresh ezbr equals the production B0 digest **and** the other functions are unchanged; otherwise exit 1/3. `HEAD` is always restored (in `finally` and on signals). **No rebuilt-source criterion:** Kenji rejected plan B.
- **Tests (`tests/unit/r14Wrappers.test.js`, 39/39):**
  - the map's exact contents and frozenness;
  - each route restores its own commit;
  - every route refuses a non-B0 digest with exit 3 (the T78 case) and restores `HEAD`;
  - a missing or wrong source refuses before any restore or deploy.
- **Mutations (each caught):** a map entry swapped, the source-existence check removed, the ezbr equality removed.
- **sha256** `scripts/r14/lib.mjs` = `f280090726bdb1c474273eb5b5727d6b7c597b20fd4865c2ae05e5bc1432c48e` (`prod-release.mjs`, `e2e-rehearsal.mjs`, `smokePinPreload.mjs` unchanged).

## Card `.ada/r14-prod-runbook.md` rev 7 (git-ignored)
- **Per-route rollback sources:** in the facts table, the wrappers section (rollback step 2) and the R14-2 row.
- **Facts:** `origin/main` = **`e3dd2a3`** (Row 13 T74 push; Phase 2 code and `src/` already on origin and in the Vercel build, `supabase/` pushed but not deployed). This is the push baseline, distinct from the rollback sources. The 6-route diff is now stated as `724d75a..HEAD`.
- **Wording:** the deno baseline provenance and the 12c "old route" (the `4b571bf` build; `reissue-guest-access/index.ts` is the same blob at `724d75a`).
- **(Codex T346) Immutable M3 targets:**
  - the 6 digests are pinned and equal the pre-T78 snapshot `/tmp/tf-r14-e2e.swrG2Y/fn-e2e-m3.json` (12:02 ET, sha256 `cd254ea1…`);
  - a readback only confirms them, never replaces them;
  - the new **E2E-at-M3 check** (`jq -e`) requires exactly the 8 M3 functions at the pinned digests, `ACTIVE`, with `verify_jwt`; versions are ignored.
- **R14-0c** must pass it.
- **R14-2 precondition** (every attempt):
  - (a) restoration of any off-M3 route under its own OK, with readback (T79 did `validate-invite-token` → `1884a7ab…`);
  - (b) a fresh `E2E_RUN_DIR` and fresh labels;
  - (c) `rh-pre` passes the E2E-at-M3 check, and the first rollback chains from it.
- **Verified locally:** the gate passes the pre-T78 snapshot and refuses the T78 state (`fac71c6b…`). Codex also verified that it refuses a missing slug and `verify_jwt` off.

## Local checks
| Check | Result |
|---|---|
| `npm test` | 79 files, 2050/2050 |
| R14-0b deno baseline gate | match (8 known type-only errors) |
| `r14Wrappers` | 39/39 |

## Codex verdicts
| Round | Verdict | Content |
|---|---|---|
| T346 | NO-GO | card only: a rehearsal could capture a non-M3 E2E bundle as the target; it also needed fresh evidence paths. Code side verified: unchanged success predicate, source map confirmed from HANDOFF and git, restore semantics sound |
| **T347** | **GO** | |

## Not done (needs Kenji)
- The R14-2 re-rehearsal (E2E write, all 4 routes).
- **R14-5 stays blocked until it passes** byte-identically. Whether the `4b571bf` rebuilds reproduce `6ae1e8dd…`/`4c063dd2…` (bundler and esm.sh drift since 2026-11-10) is only knowable from that rehearsal. If they don't, the wrapper refuses with exit 3. Plan B was rejected, so a further decision would then be needed.
