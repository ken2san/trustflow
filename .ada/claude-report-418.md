T418: GO — R14-4 dry-run parsing fixed: the list is read from stderr (where CLI 2.105.0 prints it), both streams are saved, and the parse is stricter than before. Codex T349 GO (after T348 NO-GO).

TASK: 418
STATE: DONE
OWNER: touryou
NEXT_ACTION: Re-run R14-4 (`$P migrate --pin <M3_PIN>`) under Kenji's OK. Not started.
EVIDENCE: below; local only: no hosted calls, no prod/E2E, no keychain/op, no push
BLOCKER: none (the next step needs Kenji's OK)
TURN: done

## Root cause (confirmed locally)
- **Method:** CLI 2.105.0 run against a **throwaway local `postgres:17` container** (random 127.0.0.1 port, throwaway password, `PGSSLMODE=disable`) and a temp project with 2 dummy migrations, streams split. The container and temp dir were removed afterwards.
- **stdout:** only `Finished supabase db push.` (exactly what T82's `dryrun.txt` held).
- **stderr:** `DRY RUN: …`, `Connecting to remote database...`, **`Would push these migrations:`**, then one ` • <file>.sql` line per migration, then the CLI update notice.
- `migrate()` saved and parsed only stdout → `dry_run_list_mismatch`. Production was not written: the dry run is before any write.

## Fix
| Commit | Change |
|---|---|
| `038d79d` | read the list from the stream that carries it; save both streams; strict parse |
| `e5520eb` | Codex T348: every bullet is an item |

- **`dryRunList(stdout, stderr)`:**
  - the header must appear **exactly once** across both streams (`dry_run_list_missing` / `dry_run_list_ambiguous`);
  - **every contiguous `•` line** under it is an item, and each must be a strict migration name (`dry_run_list_unrecognized_item`);
  - any migration-like token elsewhere, in any case, is refused (`dry_run_list_stray_names`).
- **`migrate`** requires the result to equal the 5 files in order (extra, missing, duplicated, reordered or empty all fail).
- **Stricter than before:** the old parse took any matching name anywhere and deduplicated.
- **Evidence:** `dryrun[-apply].stdout.txt` / `.stderr.txt` and `apply.stdout.txt` / `.stderr.txt`, all 0600, saved before the status check. `apply`'s pre-write no-clobber list covers the new names. Post-push ambiguity handling is unchanged.
- **Card `.ada/r14-prod-runbook.md` rev 8:** a Rev 8 note, and the R14-4/R14-5 rows name the new evidence files.

## Tests and checks
| Check | Result |
|---|---|
| `tests/unit/r14Wrappers.test.js` | 41/41 |
| `npm test` | 2052/2052 |
| R14-0b deno baseline gate | match |

- **Cases:**
  - the real CLI shape (stderr-only) passes;
  - stdout-only passes;
  - CRLF;
  - a header with no items → empty → fails;
  - reordered → fails;
  - missing/ambiguous/stray/unrecognized bullets refuse;
  - extra/missing/duplicated files fail `migrate`;
  - both streams saved 0600.
- **Mutations, each caught:** stdout-only parsing, stray check off, header-once check off, the comparison off, unrecognized bullet → break, narrow stray regex.
- **sha256** `scripts/r14/lib.mjs` = `482d28d4626c6a85de3eccf1cd7f408943d028bd97d5f9633122fcdefbd5be33`.

## Codex verdicts
| Round | Verdict | Content |
|---|---|---|
| T348 | NO-GO | an unrecognized sixth bullet could end the parse silently; the 5-file compare would pass |
| **T349** | **GO** | |

## Note
**The R14-4 re-run must use a run dir without the new evidence names.** The T82 run dir holds the old `dryrun.txt` name, which does not conflict, but `migrate` refuses an existing `dryrun.stdout.txt`.
