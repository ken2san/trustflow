T95: PASS

Closed Codex T362 NO-GO (`src/App.jsx` hydrate effect applying a stale remote snapshot after a session switch during `await loadRuntimeSnapshot`).

- **Fix commit:** `4024169` (`fix(runtime): discard stale snapshot when session changes during hydrate (Codex T362)`, local only, not pushed)
- **Changes:**
  - `src/App.jsx`: in the mount `hydrate()` effect, capture `const epoch = ownerEpochRef.current` right after `await currentActorIdentity()` (before `await loadRuntimeSnapshot(sessionActorId)` so the initial session's `onAuthStateChange` event does not falsely invalidate its own load) and check `if (!alive || ownerEpochRef.current !== epoch) return;` immediately after `await loadRuntimeSnapshot(sessionActorId)`.
  - `tests/browser/signed-out-snapshot.spec.js`: added `@flag-off delayed snapshot load for A is discarded after switching to B` — delays `GET /rest/v1/runtime_snapshots` for `USER_A`, switches the live session to `USER_B` via `BroadcastChannel` while the load is in flight, releases `USER_A`'s snapshot (`{ hasOnboarded: false, mode: 'hirer', view: 'home' }`), and asserts A's snapshot is not applied (`Skip intro` absent, `Switch to Hire` still visible) and zero `POST /rest/v1/runtime_snapshots` go out under `USER_A`.
- **Verification (targeted only, no full suites):**
  - `npx playwright test -c tests/browser/playwright.row6.config.js tests/browser/signed-out-snapshot.spec.js`: **PASS** (3/3 passed, 16.6s)
  - `npx vitest run tests/unit/counterpartEntry.test.js`: **PASS** (44/44 passed)
  - `npm run lint`: **PASS** (0 errors, 9 pre-existing warnings)
  - `npm run build`: **PASS** (`vite build`, 1.13s)
