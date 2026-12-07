T447: Steps 1–5 PASS (pushed, CI green, production READY, smoke:prod 16/0, tf-sandbox fast-forwarded and READY). **Step 6 FAILED: signed-out visitors still get the `runtime_snapshots` 42501 on production.** The T446 fix is ineffective because **my T445 premise was wrong**. Stopped there; no rollback (nothing regressed). This report commit stays **local (unpushed)**.

| # | Step | Result |
|---|---|---|
| 1 | Push | Tree clean. `main` was 0 behind and 4 ahead. **`git push origin main`: `724e55d..c80e714`** (no force). |
| 2 | CI | GHA `verify` run 47752176252: **success**. |
| 3 | Production | Vercel `project-trustflow` **`dpl_ahjBKybgpofhYrZYn5srkLQoVKDA` READY**, production, `c80e714`. |
| 4 | smoke:prod (`TF_PROD_URL=https://trustflow.loveharu.ca`) | **16 checks, 0 failed** (bundle `index-CZjTJsCR.js`). |
| 5 | tf-sandbox | Ancestor check OK. **`git push origin main:tf-sandbox`: `abbf626..c80e714`** (ff, no force). Vercel `tf-sandbox` **`dpl_FqDxuFMU1dzJG6H1tsBREpDEFreS` READY** on `c80e714`. The sandbox serves `index-DzW4LExL.js`. |
| 6 | Signed-out 42501 check | **Still present.** See below. |

## Step 6 detail
- Fresh headless browser on `https://trustflow.loveharu.ca`: Skip intro, then Sign in.
- `runtime_snapshots` requests: `GET` 200 (empty), then `POST` **401** twice.
- Console: `[TrustFlow] runtime snapshot persist failed: permission denied for table runtime_snapshots` ×2.
- The UI is fine (the Sign in screen shows).

## Why T446 did not work (my error)
- T445 and T446 assumed the callers pass `null` when signed out. They do not:
  - `src/lib/identity.js:28–36`: `currentActorIdentity()` returns `{ actorId: getDeviceId(), source: 'local' }` when there is no session;
  - `src/App.jsx:375–377`: the hydrate does `setActorId(identity.actorId)` and `loadRuntimeSnapshot(identity?.actorId)`, so the **device id** is passed;
  - `src/App.jsx:284`: `actorId` state defaults to `'user'`;
  - the debounced save (`App.jsx:440`) passes that `actorId`.
- So `actorId` is never empty, and `runtimeState.js`'s new `!actorId` guard never fires.
- The unit tests passed because they call the functions with `null` directly. Codex's diff-only review took the caller claim from my prompt ("caller identity plumbing taken from the supplied context").
- **Effect:** no regression. Behaviour is identical to before T446. The guard is simply unreachable from `App.jsx`.

## Proposed correct fix (needs a new task; not done here, since no code changes were allowed)
- Sync only when the identity is a real auth session. In `App.jsx`, derive a `syncActorId` that is the user id when `identity.source === 'supabase-auth'` and otherwise `null`. Pass it to `loadRuntimeSnapshot` and `saveRuntimeSnapshot`; keep `actorId` as it is for its other uses (event self-check, etc.).
- Also update it when a session appears later (email claim or sign-in), where `setActorId(identity.actorId)` is already called with a `supabase-auth` identity.
- The T446 guard in `runtimeState.js` then does its job.
- **Test at the App level:** an offline browser-harness spec. Load signed-out, skip intro, open Sign in, and assert **zero** `runtime_snapshots` requests. That is the check that would have caught this.
- Codex review: **not diff-only.** It must include the caller lines (`App.jsx:284, 375–377, 433–441`, `identity.js:28–36`).
- No migration needed.
