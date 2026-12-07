T445: DONE (investigation only; nothing changed). **Cause:** a signed-out visitor's debounced runtime-snapshot **upsert** runs as the `anon` role. `anon` has no UPDATE privilege (which `ON CONFLICT DO UPDATE` needs) and no RLS policy at all, so it always fails with 42501. **Fix:** client-side; skip the remote snapshot when there is no signed-in actor. **No migration, no grant change.** A small Codex diff review is advisable.

## 1. Which code, what trigger, a loop or not
- **The write.** `src/App.jsx:427–450` is a `useEffect` that calls `saveRuntimeSnapshot({hasOnboarded, mode, view, selectedItem, byocForm, activityLog}, actorId)` after a **900 ms debounce** whenever one of those changes.
- **The actor id.** `src/lib/runtimeState.js:224–225`: `resolvedActorId = actorId || getDeviceId()`.
  - A signed-out visitor has no session; since T231 no anonymous session is created per page view (`App.jsx:363–367`).
  - So `actorId` is null and it falls back to a random **device id**.
- **The request.** `runtimeState.js:254`: `supabase.from('runtime_snapshots').upsert({actor_id, payload}, { onConflict: 'actor_id' })`, sent with the anon key only, so the role is `anon`.
- **The read.** `runtimeState.js:275–281`, `loadRuntimeSnapshot`: one SELECT on hydrate (`App.jsx:377`). As `anon` it **succeeds with zero rows** (RLS has no anon policy), so it causes no error, just a wasted request per page load.
- **Not a retry loop.** It fires **once per state change**, after 900 ms: "Skip intro" (`hasOnboarded`), opening Sign in (`view`), typing in New contract (`byocForm`), toasts and the activity log. That is why the box browser shows a 401 after each step.
- The client only `console.warn`s and keeps the local cache (`runtimeState.js:259–262`), so there is no user-visible effect.

## 2. What the table intends (repo + live catalog, read-only)
- **Migrations:**
  - `20260924000000_runtime_snapshots_table.sql:35–46`: policies `own_runtime_snapshot_insert` / `_read` are **`to authenticated`**, `actor_id = auth.uid()::text`. UPDATE/DELETE/TRUNCATE are revoked from anon and authenticated.
  - `20261106160737_runtime_snapshot_upsert_grant.sql:45–47`: `grant update (actor_id, payload) … to authenticated` plus the `own_runtime_snapshot_update` policy, **authenticated only**.
- **Live catalog, identical on production and E2E** (catalog SELECTs via the Supabase connector):
  - table privileges: `anon` INSERT,SELECT and `authenticated` INSERT,SELECT;
  - column UPDATE: **only** `authenticated` (actor_id, payload);
  - policies: insert / read / update, all **`authenticated`**.
- **So the design is: snapshots exist only for a signed-in (or anonymous-session) user, keyed to `auth.uid()`.**
  - For `anon`, the upsert fails at the privilege check (no UPDATE): "permission denied for table runtime_snapshots", 42501, HTTP 401.
  - Even with UPDATE it would fail RLS, since no anon policy exists and `auth.uid()` is null.
  - The device-id path has **never** been able to persist remotely. A grant or policy change would be wrong: it would let unauthenticated clients write rows keyed by arbitrary strings.

## 3. Sandbox (E2E) and cost
- **Same grants and policies on E2E,** so the same behaviour on `tf-sandbox.loveharu.ca` for signed-out visitors.
- **User-visible effect:** none. The UI works; the local snapshot is written first.
- **Cost:** about one failed POST per state change per signed-out visitor, plus one wasted SELECT per page load. A handful of requests per visit. No data is written, so no storage cost. The real cost is console and API-log noise, which can hide real errors, as it did today.

## Proposed fix (smallest; not applied)
- **Client only, in `src/lib/runtimeState.js`:** `saveRuntimeSnapshot` and `loadRuntimeSnapshot` skip the Supabase call when no `actorId` is passed, i.e. no session. Write and read the local cache only.
  - `if (!supabase || !actorId) return …local…` instead of falling back to `getDeviceId()` for the remote call.
  - Keep `getDeviceId` for anything local that needs it.
- The `App.jsx` call sites already pass `actorId` (the auth uid or null), so they need no change.
- **Test:** a unit test that no `from('runtime_snapshots')` call happens with a null actor, and that one still happens with a user id.
- **Migration:** **not needed.** Optional later hardening, needing Kenji's OK: revoke the vestigial `anon` INSERT,SELECT on `runtime_snapshots`. It changes nothing functionally (no anon policy exists), but it is a grant change, so it would need a migration and review.
- **Codex:** a small diff-only review is advisable, because it changes when client state syncs. It does not touch evidence or acceptance.
