T449: DONE — Codex T363's two findings are addressed in fix commit **`cee18c4`** (local, not pushed), on top of agy's `4024169`. Ready for 棟梁 to send to Codex.

## The findings, and what changed (`src/App.jsx`)
1. **Epoch captured after the identity read** (A's id could be paired with B's epoch).
   - The epoch comparison is gone from hydrate. The **auth listener now records the live session id** in `liveSessionRef` (`{ known, id }`), next to `setSyncActorId`.
   - Hydrate reads the server copy for `liveId()`: the listener's id once it has reported, otherwise the identity read's `supabase-auth` id.
   - If the listener moved to B during the identity read, the first load is already for B. A returned identity id is never used as the load target over a known live id.
2. **A discarded stale load left `isRuntimeHydrated` false** (B could never save).
   - After **each** load, hydrate re-checks `liveId()`. If it moved, it **reads again for the current id**, at most 3 moves, then the local copy only.
   - It then always continues to apply the result and `setIsRuntimeHydrated(true)`, so B hydrates and saves.
   - The initial session's own `INITIAL_SESSION` event reports the same id the first load used, so it cannot invalidate its own load. This is what agy's late capture was working around.
- Unchanged:
  - a cold signed-out visitor has a live id of null, so local-only load and save, with zero requests;
  - `actorId`'s other uses;
  - acceptance and evidence paths.

## Test (`tests/browser/signed-out-snapshot.spec.js`)
- **Delayed-load case, strengthened** (it now also requires that B can save). Signed in as A, A's snapshot GET is held, and another tab switches to B over the auth BroadcastChannel. Then A's GET is released with a snapshot (`hasOnboarded:false`, `mode:'hirer'`). Assertions:
  - A's snapshot is **not applied**: no intro, still in the default mode;
  - **B's own read happened** (`actor_id=eq.B`);
  - after a state change, **at least one save goes out under B**;
  - **none under A**.
- **This case fails on `4024169`** and passes on `cee18c4`.
- **Switch during the identity read: not added as a separate test, because it can't be made deterministic.** `currentActorIdentity()` is `supabase.auth.getSession()`, which makes no network request the harness can hold. The fix covers it structurally: the load target is the listener's live id whenever it is known.
- The other two cases still pass: a cold signed-out visit makes zero requests, and sign-out / switch from another tab is followed.

## Checks (targeted only, as instructed)
- `npx playwright test -c tests/browser/playwright.row6.config.js tests/browser/signed-out-snapshot.spec.js`: **3/3**.
- `npx vitest run tests/unit/counterpartEntry.test.js` (the App wiring source checks): **44/44**.
- `npm run lint`: 0 errors, 9 warnings (unchanged baseline; one transient warning of mine, an unused initializer, was removed).
- `npm run build`: OK.

No push, deploy, Vercel, Supabase or secret changes; no other files.
