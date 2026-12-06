T420: PASS — rc1's two UNRESOLVED read-only production DB checks re-run once each (Kenji's OK 3:54 PM ET, Touch ID approved): postapply PASS; rc2 record equals r5.

TASK: 420
STATE: DONE
OWNER: touryou
NEXT_ACTION: none from this task. The T86 rc1 containment is now fully resolved (functions, secrets, checkout and both DB checks).
EVIDENCE: below; production read-only only. No deploys, rollbacks, secrets, db push, card or wrapper edits; E2E untouched (agy T87 owns it).
BLOCKER: none
TURN: done

Wrapper `node scripts/r14/prod-release.mjs` (card rev 8), production run dir `/tmp/tf-r14-prod.MtSzFe` (0700), `PATH` with libpq. Each command ran exactly once.

1. **`assert-sql --sql postapply.sql --gate true`:** exit 0, `{"target":"production","op":"assert-sql","ok":true,"sql":"postapply.sql"}`. That means:
   - history exactly 63, all 5 Phase 2 versions;
   - gate open (unchanged);
   - tickets 0;
   - the 6 public RPCs present with `service_role`-only EXECUTE;
   - the 14 private functions with no API-role EXECUTE;
   - `cp_v5_events` = 0.
2. **`query-sql --sql record.sql --label rc2`:** exit 0, file `rc2-record.txt` (0600), sha256 `2b55ba5125f76d06ec094bda8acaa60eade5016c97619fc08e8ad6833fb82f1e`.

| Record | contracts \| events \| grants \| cp_grants \| cp_bound_contracts |
|---|---|
| r5 (after the R14-5 apply) | `1322\|2397\|1\|0\|0` |
| **rc2 (now)** | **`1322\|2397\|1\|0\|0`** (identical) |
| b0 (baseline) | `1322\|2397\|1\|0\|0` |

**No data changed** since the baseline and the migration apply:
- no counterpart grants and no counterpart-bound contracts;
- the R14-6a…6d deploys (including inert accept v1) wrote nothing.

The run dir was not otherwise modified, and the checkout was clean before the runs.
