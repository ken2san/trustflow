T421: GO — T419 plan (a) step 3 done: card rev 9 re-pins delegated-counterpart-accept's M3 target to `229eaeea…` (after agy T88 PASS). Codex T351 GO (after T350 NO-GO).

TASK: 421 (user request: "if agy-report-88 PASS, do T419 (a) step 3 with Codex review, nothing hosted")
STATE: DONE
OWNER: touryou
NEXT_ACTION: T419 (a) step 4, under Kenji's own OK: R14-6d re-run as verification only on production (fn-read v6d + digest/others predicate + flag-off probes), then 6e and 6f. Not started.
EVIDENCE: below; card-only, nothing hosted, no code change, no push
BLOCKER: none (the next step needs Kenji's OK)
TURN: done

## Precondition
`.ada/agy-report-88.md` first line **`T88: PASS`**:
- E2E accept v11 = `229eaeeaa5fa001b6caa0cea9f4b86240cf93b9050995991653807abe8e2912e` (built from `7d20bcc`, T87);
- 10/10 accept checks on those bytes;
- containment PASS with 0 unresolved (0 `ENTRY_*`, gate closed, grants revoked).

## Card `.ada/r14-prod-runbook.md` rev 9 (git-ignored)
- **Re-pin:** accept's M3 target `fd6b750c…` → **`229eaeea…`**, in the pinned table and in the E2E-at-M3 check's 8-digest JSON.
- **Rev 9 note:**
  - why: `fd6b750c` was the R11-6 `f30fdc3` build, and Row 12 changed `delegatedAuth.ts`/`delegatedEvent.ts` in its closure;
  - evidence: T87/T88, with digest continuity across T88 `t88-pre` v11 → `t88-post` v13.
- **Rule:** every M3 target is the pin's bytes, verified on E2E.
  - 5 routes were deployed from `7d20bcc`;
  - `validate-invite-token` meets it through the **identical-closure exception**: its `f30fdc3` E2E artifact's 7-file closure is blob-identical to `7d20bcc`, and production 6b reproduced `1884a7ab…`.
- **Provenance wording:** 5 of the 6 targets come from R12-6/R11-6 and the pre-T78 snapshot. That snapshot is kept unmodified; it holds the old accept digest and fails the rev 9 check.
- **M3 snapshot of record:** `/tmp/tf-r14-e2e3.UvqODU/fn-t88-post.json` (sha256 `be13537dece2349956e32cd06197a04b3549047d817ec2413ccf4729cde58bc8`). **R14-7** first runs the E2E-at-M3 check on it, then `verify-final --e2e` on the same file, not the pre-re-pin `fn-e2e-m3.json`. If the file is missing: a fresh E2E snapshot under its own OK, passing the same check.
- **R14-6d re-run is verification only** (production v1 already has `229eaeea…`):
  - `$P fn-read --label v6d`;
  - a `jq -e` predicate: accept present once with `229eaeea…`, and every other function equal to `fn-post-delegated-counterpart-read.json`;
  - the flag-off probes;
  - no deploy; 6e chains `--prev v6d`.

## Offline checks
- The rev 9 E2E-at-M3 check passes `fn-t88-post.json` and refuses the pre-T78 snapshot.
- The 6d predicate passes production `fn-rc1.json` (post-6d) and refuses a moved other function.
- `fn-t88-post.json` holds all 6 targets in `verify-final`'s input shape.

## Codex verdicts
| Round | Verdict | Content |
|---|---|---|
| T350 | NO-GO | R14-7 still used the pre-re-pin snapshot; provenance wording (validate-invite-token exception, 5 historical vs re-pinned) |
| **T351** | **GO** | Codex verified the snapshot sha256 and ran the predicate offline |
