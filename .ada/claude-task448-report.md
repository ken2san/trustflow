T448: DONE with one fix round. Codex T361 returned **NO-GO** on `8445779`. I applied the single allowed fix round in **`d1b3cce`**. **`d1b3cce` has not been re-reviewed by Codex**; that needs a decision before the push. All local, not pushed.

## Commits
1. **`8445779`**: `App.jsx` keeps a separate `syncActorId` (the session user id when `identity.source === 'supabase-auth'`, else null) for snapshot load and save. `actorId`, which falls back to a device id, keeps its other uses. New browser spec: a signed-out visit makes **zero** `runtime_snapshots` requests (5 before the fix).
2. **`d1b3cce`** (fix round for Codex T361):
   - **The finding:** `syncActorId` was not bound to the live session. An SDK sign-out, an expiry or a cross-tab account switch could leave a stale id, and the hydrate result was not epoch-checked.
   - **Single writer:** `syncActorId` is now set **only by the auth listener**: `event === 'SIGNED_OUT' ? null : session?.user?.id ?? null`. supabase-js replays `INITIAL_SESSION` to a new subscriber and relays other tabs' events over its BroadcastChannel, so the listener covers load, sign-in, sign-out, expiry and cross-tab switches. The hydrate, publish and sign-out setters are removed.
   - **Debounce follows it:** the save effect depends on `syncActorId`, so an identity change cancels a pending debounced save and reschedules it under the new id (or local only).
   - **Hydrate is fenced:** the remote load runs only if the identity epoch has not moved since the read began; otherwise it is local only.
   - **New browser spec:** start signed in as A (saves go out under A only). A `SIGNED_OUT` broadcast from another tab means no further saves. A `SIGNED_IN` broadcast as B means later saves go out under **B only**, never A. It **fails on `8445779`** and passes on `d1b3cce`.
   - The source-wiring test in `tests/unit/counterpartEntry.test.js` now matches the listener's block form. Its invariant is unchanged: the listener feeds `tracker.observe` before the bootstrap read.

## Tests (at `d1b3cce`)
- browser harness **23/23**, including both new specs;
- `npm test` **2088/2088**;
- lint 0 errors (9 warnings, down from 10);
- build OK.

## Review
- Codex T361 (`.ada/codex-task361-prompt.md`, including the caller lines): **NO-GO**, 1 finding, addressed in `d1b3cce` as above.
- **The fix round has not been re-reviewed.** Options:
  - (a) a short diff-only Codex re-review of `d1b3cce` before the push (recommended: auth-session plumbing);
  - (b) push on the strength of the new transition test.

## Not done
No push, deploy, migration, SQL, grant, policy or secret change. Signed-out 42501s continue on production and the sandbox until the push (Kenji's OK).
