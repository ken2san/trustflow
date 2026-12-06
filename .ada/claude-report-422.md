T422: GO

# T422 — production Phase 2 smoke + revoke (R14-8 "Build needed #1")

Codex review result: **GO at T357**. The rounds were T352 → T353 → T354 → T355 → T356 (NO-GO, each with a new set of findings, one fix round each), then T357 GO. Offline only throughout. Nothing hosted, no keychain or `op`, no deploys, no push. **Nothing ran on production.**

## Built
- **`scripts/r14/phase2-smoke.mjs`**
  - Commits: dfb81bf, then fixes d51b5b7, 1419781, 016caf8 and a2b1d90. sha256 `c86acdf0…7975`.
  - It is production-only: `refuseForeignTarget(PROD)` and an explicit `--project-ref fqgpzhwvvfsxswlnbbgg`. It needs a 0700 run dir outside the repo.
  - All requests use a fetch pinned to the production origin (the app origin for `stage-pub`), and redirects are errors.
  - Operations:
    - setup: `stage-pub` (the publishable key from the served bundle, with no key inventory), `stage-deal --contract --counterpart-email`, `stage-key`;
    - flag stages: `accept`, `read`, `append`;
    - recovery and closeout: `revoke-all`, `session-check [--attest signed-out-everywhere]`.
  - No service_role and no sign-in: it uses the counterpart account's handed-over refresh token, and issues, lists and revokes through `manage-entry-agent-credential`.
- **Guarantees (from the review rounds):**
  - stages are single-shot and ordered;
  - a stage counts as done only when its grant is confirmed REVOKED (revoke 200, plus the row's `revoked_at` in a re-list, plus `live_count 0`);
  - `recovery_required` is written before every issue, and only an affirmative success clears it;
  - a 2xx with unverified evidence, a 5xx, a throw or a failed state write after the issue is ambiguous (exit 3);
  - a no-clobber lock covers the whole state transaction (stages, `revoke-all`, `session-check`);
  - sessions must belong to the approved counterpart email, and the invite must name that email;
  - issued grants must match the deal, issuer, kind and scopes;
  - a durable refresh-rotation marker blocks everything after an uncertain refresh;
  - `session-check` treats only GoTrue `refresh_token_not_found` or `session_not_found` as containment;
  - `revoke-all` revokes every listed grant independently and never clears an unknown issue. The API exposes no database clock, so that case is an **unresolved end state**, contained by the flag being off.
- **Tests:** `tests/unit/r14Phase2Smoke.test.js` passes 29/29 against a stateful fake production API. npm test passes 2081/2081.
  - Mutation checks on every new guard were all caught: 9 in the T352 round, 5 in T353, 6 in T354, 2 in T355.
  - Codex independently ran the scoped suites: 70/70.
- **Decisions.md** (61b90b5): grant issuer FK kept as is, citing Kenji's 「削除の件はこのままでええ」 (2026-12-06).

## Card (.ada/r14-prod-runbook.md, rev 10, git-ignored; sha256 `5ffed2b8…975`)
- The R14-8 row has the per-flag sequence and exit handling: exit 3 means **unset the flag first**, then `revoke-all`.
- The "R14-8 smoke procedure" section covers:
  - the deal choice: a NEW dedicated deal, "Phase 2 production smoke", with the owner performing and the counterpart as receiver;
  - Kenji's K1–K5: create the deal; `stage-pub`, `stage-deal`, `stage-key`; clear the clipboard; sign out, then `session-check`;
  - the permanent evidence each stage leaves;
  - exit codes;
  - the per-flag evidence for the unresolved end state (accept and read: secrets-read plus a 503 probe; append: secrets-read only, since the synthetic 403 proves reachability only).
- Build needed #1 is marked built. After T357 I also fixed Codex's adjacent note in step 4: revoke-all "never clears an unknown issue".

## Residuals
1. An unknown issue, or an uncertain refresh, ends the run unresolved. The flag stays off, and any grant expires within 1 h (a bound, not an observation). Kenji decides any retry, with a fresh `SMOKE_DIR`.
2. Actual production behaviour is unverified until R14-8 runs. That includes refresh transport, the bundle key extraction, and the server answer shapes against the tool's checks.

## Next
R14-8 needs Kenji's OK per flag: K1–K4 setup, then ENTRY_DELEGATED_ACCEPT → COUNTERPART_READ → COUNTERPART_APPEND, then K5.
