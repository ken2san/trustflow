# Row 10 Slice 2 — auth/session isolation, design v2

Author: Claude (T296 proposal; T297 final), 2026-11-30.
Status: **accepted.** Codex T225 said GO with changes; its three must-fixes are folded in (§2.1, §2.2, §3 K1). Kenji chose Option A with K1, K2 and K3 all yes (2026-11-30 13:38 ET).

## 0. Why a new design
- Codex has said NO four times (T221–T224). Each round added client-side coordination to the **shared** supabase-js session: an App lock, then a module boundary, then Web Locks, localStorage markers and blocked-session lists.
- Each layer opened the next hole, and the last one changed owner flows with the flag off: owners can no longer sign in or claim an email without Web Locks.
- The root cause is one design choice: the counterpart OTP writes into the same SDK session that Home, the owner flows and every other tab read.
- **Proposal:** stop doing that. The counterpart proves their mailbox in a separate, in-memory auth client that nothing else reads.

## 1. Threats (T221–T224)
1. **T1 · Home row leak.** A list read begun as account A publishes A's rows (private terms, `invite_token`) into shared Home state after a switch or sign-out. This was reachable through bootstrap, Retry, `refreshContracts` and the agreement follow-up. (T221 F1, T222 F1–2, T223 F1)
2. **T2 · Tentative session drives UI.** supabase-js saves the session and emits `SIGNED_IN` before the caller can classify it. A superseded or overtaken verify can install a session that App, bootstrap, other tabs or a reload then treat as real. (T221 F2, T222 F3, T223 F2, T224 F1)
3. **T3 · Cross-tab / remount overlap.** A counterpart verify can overlap:
   - a form remount (guest identify, then back);
   - a switch-account;
   - an owner SignInView verify or sign-out;
   - another tab.

   The older operation can then land last. (T221 F2, T222 F3)
4. **T4 · Detector and cleanup gaps.** The overtake detector keyed on user id, missed new same-user sessions, and was not atomic. Cleanup removed "the current session" rather than the exact rejected one. (T223 F3, T224 F3)
5. **T5 · Coordination state fails open or gets stuck.** Storage writes are swallowed, a single marker gets clobbered, orphan recovery races, the bearer is persisted as a fallback key, and blocking is client-only. (T224 F2)
6. **T6 · Uncoordinated writers.** Anonymous sign-in, the BYOC `updateUser` and `email_change` verify, and `isEarnerVerified`'s refresh were outside the boundary. Owner agreement reads and writes had no dispatch-time gate. (T223 F4, T224 F3)
7. **T7 · Owner regression with the flag off.** Sign-out exception behavior (T221 F3) is restored. Still open:
   - no Web Locks means no owner sign-in or claim (T224, a release must-fix);
   - bootstrap ordering changed;
   - the anonymous-then-recommit UX.

T2–T6 exist only because Row 10 made a second, concurrent writer of the shared session. Before Row 10 the only writers were owner actions in the owner's own UI.

## 2. Options

### Option A — isolated in-memory counterpart auth client (recommended)
**What it is:** a new `src/lib/counterpartAuth.js` exports `createCounterpartAuthClient()`. It returns `createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'tf-counterpart-' + randomUUID() } })`.

**What supabase-js 2.99.1 does with those options** (`GoTrueClient.ts:300–400`):
- `persistSession: false` means memory storage, no BroadcastChannel and a no-op lock;
- the unique storage key avoids the "Multiple GoTrueClient instances" warning;
- the client's `functions.invoke` sends its own bearer.

**Lifetime:** one client per counterpart form mount (per invite) and per account; the full rules are in §2.1.
- The counterpart's code request, `verifyOtp({ type: 'email' })`, live `getUser`, and later (Slice 3) issuance all go through that client.
- On unmount or switch-account the client is retired. Any in-flight operation is allowed to finish, then the client calls `signOut({ scope: 'local' })`. That sends `POST /logout` for that session, asking the server to revoke it.
- A new form or a new account gets a new client.

**How it closes each threat:**
- **T1:** the counterpart never writes `auth`, `myContracts` or the agreement. Home is read only through the shared client, exactly as before Row 10.
  - A counterpart switch is no longer a Home identity change.
  - The remaining T1 path, owner sign-out or a cross-tab owner switch during a Home read, existed before Row 10; see K1.
- **T2:**
  - A counterpart session lives only in its form's client. Nothing else can read it: not App, not other tabs, not after a reload.
  - The section shows an account only from its own client's `verifyOtp` result plus `getUser`, after the OTP flow (`createCounterpartOtpFlow`, already pinned) resolves.
  - A superseded verify lands in a disposed client and is signed out. It never drives UI or requests.
- **T3:** there is no shared session to race.
  - A remounted form has a fresh client.
  - Switch-account disposes the old client.
  - Owner SignInView and other tabs never see counterpart writes.
  - Within one form, the OTP flow already refuses a second send or verify while one is in flight.
- **T4–T6:** moot.
  - There is no detector, cleanup, marker, block list or lock.
  - Owner writers (anonymous sign-in, BYOC claim, `isEarnerVerified`) are again the only writers of the shared session, as before Row 10.
- **T7:** owner flows go back to their pre-Row-10 code (see §3), so there is no Web Locks requirement.

**Owner flows with the flag off:** identical to before Row 10 (`73b2072`/`9ec3b26` for `earnerAuth.js`, `ee7ec7c` for the owner paths in `App.jsx`), plus the pure Home guard (K1).

**Browser support:** anything that runs supabase-js today. No Web Locks, BroadcastChannel or storage needed for the counterpart path.

**Size (rough):**
- **Added:** about 80 lines (`counterpartAuth.js`) and about 60 lines for a small per-form controller replacing `createCounterpartSession`.
- **Removed:** about 350 lines from `earnerAuth.js`, about 100 net from `App.jsx`, about 250 from `counterpartEntry.js`, and about 500 lines of fake-SDK boundary tests.

**Risks and costs:**
- **Re-OTP when the owner is the same account.** A counterpart already signed in as the owner of that email must still OTP in the section; see K2. That is acceptable because C3 needs a fresh, confirmed mailbox anyway.
- **Reload loses the session.** A reload loses the counterpart session, so they re-OTP. The `?token=` invite survives.
- **Expiry.** With no auto-refresh, the access token expires after about 1 h; the section then asks for a new code. Slice 3 issuance is a single call within minutes.
- **Two clients per page** (the shared one plus at most one counterpart client). This is supported, and the unique key removes the warning.
- **Slice 3 needs a client parameter.** The issuance call must use the counterpart client: `entryCredentials` `issueFn` currently calls the shared `supabase.functions.invoke`, so Slice 3 must pass the client in. The server stays authoritative: `issue_entry_agent_credential` checks `auth.uid()`, confirmed email, C3, distinct owner and the invite.
- **D1(b)** (`shouldCreateUser: true` creating an OTP-able account) still needs the separately authorized hosted check.

### 2.1 The private client's identity and lifetime boundary (Codex T225 must-fix 1)
**Owner of the client:** a controller, `createCounterpartAuth({ onAccount })` in `src/lib/counterpartAuth.js`, created by `CounterpartEntrySection` in a mount effect and disposed in its cleanup. App renders the section with `key={invite contract_id}`, so a different invite is a new mount and a new controller. Creating it in an effect (not at render) means React StrictMode's mount, unmount, mount leaves a live controller; the discarded one never created a client.

**Generations:** the controller holds at most one *slot* `{ client, ops, retired, account }`.
- A slot is created lazily by the first send or verify, never at mount.
- `switchAccount()` and `dispose()` retire the current slot synchronously: it is marked retired and detached before any await, and `onAccount(none)` fires at once (switch only).
- Every operation captures its slot before its first await and re-checks it after every await. A result from a slot that is no longer current, or retired, is discarded (`superseded`), even if the server already acted on it.
- A disposed controller refuses every new operation.

**Exposing a verified account:** only after all of these, on the captured slot:
1. `verifyOtp({ type: 'email' })` returned a user without error;
2. a live `getUser()` on the same client succeeded (an SDK error return and a throw both count as failure);
3. the live user has the OTP result's id, is not anonymous, has a confirmed email (`counterpartAccountFromUser` → `verified`), and that email is the address the code was sent to;
4. the slot is still current.

Otherwise nothing is shown, and a slot whose session may exist (a verify that returned a user, or one that failed other than by the server refusing the code: a timeout, a network failure, a 5xx or a throw) is retired, so its session is asked to be revoked. When the outcome is unknown or the code was accepted but the account check then failed (a timeout, network failure, 5xx or throw on verify; no user returned; a failed live read; a different user id), the form returns to the address step, keeping the address, and asks for a new code (`needs_new_code`, Codex T227). An `unconfirmed` account (anonymous, unconfirmed, or at another address) stays on the code step, whose message already asks for a new code.

**No event publishing:** the controller subscribes to no auth events. The account comes only from step 3 above.

**Request timeout (Codex T226):** every request on the private client, auth and functions alike, is aborted after `COUNTERPART_REQUEST_TIMEOUT_MS` (20 s, provisional until the browser checks). The deadline runs until the body is fully read, so a response that stalls after its headers also ends (Codex T227); responses are buffered, so nothing on this client streams. An abort is a failed request; it says nothing about what the server did.

**Response body size cap (Codex T228, built T310):** every response body on the private client is capped at `COUNTERPART_RESPONSE_MAX_BYTES` (256 KiB, provisional like the deadline) in `boundedFetch`. A body-less status (204, 205, 304) is returned without a body before any size check, since a 304's `Content-Length` may describe the 200 representation (Codex T234). Otherwise the size is counted on the decoded chunks as they arrive, under the same deadline; a declared `Content-Length` over the cap only refuses early. **Exception:** a response with no readable stream (test doubles, some polyfills; not what browsers return) falls back to `arrayBuffer()`, which is checked only after the whole body is read, so the deadline bounds that path but memory does not. The cap bounds the body, not peak memory: chunks are kept until the end, and each read adds a handler to the shared abort promise, so a body sent in many tiny chunks can use more bookkeeping memory than its own size. On refusal the request is aborted with `CounterpartResponseTooLarge`, the stream cancelled and the chunks dropped, so nothing partial is returned and callers see a failed request: send gives `error`, verify or the live read gives `needs_new_code` and retires the slot. A refused verify body never reaches the SDK, so no logout is sent for it; a session the server may have created is unreachable from this browser, as with a timeout. The owner's shared client has no cap.

**Retirement:**
- first, without waiting on the network, `stopAutoRefresh()` (after the client's local initialization), which removes the SDK's browser `visibilitychange` listener (registered even with `autoRefreshToken: false`);
- waits for every in-flight operation on that slot to settle, each bounded by the timeout (a verify may still save a session there);
- then calls `signOut({ scope: 'local' })` on that client, also bounded, treating an error return and a throw alike, and drops the client;
- reports `signOutOk: true|false`, for tests and logs only: true means only that the SDK returned no error.

**What logout is and is not:** a local-scope logout is a *request* to revoke that session. If the logout is never sent (a closed tab, or a reload first), the server session stays usable for as long as the project's session settings allow, which can outlast the issued access token (about 1 h). If it failed on the network or timed out, whether the server revoked the session is unknown; if not, the same lifetime applies. A verify that timed out may also have created a session this client never received. A logout is never proof that the server revoked the session, or that an already-dispatched write was undone. Nothing in this browser can use the session afterwards, because the client and its memory storage are dropped.

**Same-origin script** can still read the private client while it lives. That is no worse than the shared session, which is in localStorage.

### 2.2 Transport rules for Slice 3 (Codex T225 must-fix 2; design only, Slice 3 stays off)
- **Which client:** issue, list and revoke all go through the active slot's client (`client.functions.invoke`, which sends that client's bearer). There is no fallback to the shared owner client and no unauthenticated call. The existing `entryCredentials.js` helpers use the shared singleton on all three paths, so Slice 3 adds a required client parameter to each; a missing client is an error, not a fallback.
- **Dispatch preconditions:** the slot is current and not retired, its verified account is the one shown, the form's invite is the one being issued for, and the captured session's `expires_at` is in the future. `autoRefreshToken: false` stops background refresh, but a session read can still refresh on demand, so expiry is checked against the session captured at verify, and an expired one asks for a new code (K2).
- **Issue:** sends the exact invite (`invite_token` from the form's own invite, not from App state). Before the one-time reveal, the result's issuer, kind and deal must match the slot's account, `counterpart` and the invite's deal; otherwise nothing is revealed.
- **List and revoke:** carry no issuer-kind selector on the wire, so the client must be the counterpart slot's; results are shown only while the slot is current.
- **Late results:** a result that arrives after the slot changed is discarded, and a reveal is cleared on any context loss (switch, unmount, invite change), even if the request already took effect on the server.
- **Authority:** the server's authenticated user, C3, the distinct-owner check and the invite checks stay authoritative (`manage-entry-agent-credential`, `issue_entry_agent_credential`).
- **Prerequisite before wiring (Codex T228):** the private client buffers every response body in full (§2.1 request timeout), so the 20 s deadline bounds time, not memory. Before Slice 3 connects any call, decide and build a response body size cap, and what happens when a response is rejected for size or deadline: the body stream is cancelled, the result is discarded as a failure (never revealed), and, for issue, the form says the outcome is unknown and offers the credential list rather than a retry that could issue twice. **Status:** the cap is built (§2.1, T310); the issue/list/revoke handling is Slice 3's. **Still open before Slice 3 wiring:** `list_entry_agent_credentials` returns every grant for the issuer and deal, revoked ones included, with no limit, and issue has no per-deal rate limit; bound both on the server (see Decisions.md, Open Questions), so the client cap can only be hit by a fault.

- **Unknown-outcome mark (B4, T332; Codex T239, T243, T245, T246).** This is the one exception to "issuance state lives in memory". Before any issue request is sent, a **non-secret** record keyed by deal and issuer account (`tf.credentialIssue.v2:<contract>:<issuer>`: version, warning flag and time, in-flight attempt id and time) is written to **this tab's `sessionStorage`** and read back. If either step fails, nothing is sent. Secrets, tokens, sessions and scopes never go there.
  - **What counts as an answer:** only exact (status, error word) pairs count as "not issued": `400 invalid_body/invalid_grant`, `403 not_authorized`, `429 issue_limit` (valid `kind`/`retry_at`), `503 issuance_disabled`. Everything else is an **unknown outcome**: other 5xx, relay errors, a gateway 401, a 201 with a malformed body or another `issuer_id`, a fetch failure, or no answer inside **one 30 s deadline** that covers the whole `invoke`, the token wait and the body read.
  - **The warning:** an unknown outcome leaves a warning for the rest of the tab, which survives a reload. Plain Issue stays off.
  - **The explicit action:** "Issue a new credential anyway" is allowed by the controller only after a list that **started after the last mark write** has succeeded, once per such list. Its own answer never clears the earlier warning.
  - **Responses and takeover:** a response changes the mark or reveals a secret only if its controller is still current and the stored attempt is its own. A new mount first invalidates any live controller for the same key, then turns a leftover attempt into a warning before its first list.
  - **Applies to:** `src/lib/entryCredentials.js` and `src/lib/issueOutcomeMark.js`, with the owner panel wired. Slice 3's counterpart form reuses the same controller, on the private client.

### Option B — shared session, reload into a clean state after verify or switch
**What it is:** revert the boundary. The counterpart verify runs on the shared client, as SignInView does, then `location.reload()` keeps `?token=`.

**How it does against the threats:**
- **T1 and T3 in this tab:** closed by the reload.
- **T2 and T3 across tabs:** not closed. Other tabs still see the swap mid-flight, and an in-flight Home read in another tab can publish.
- **Also:** the counterpart's sign-in replaces the owner's session in every tab, signing the owner out everywhere. It also breaks the standing "no location rewrite on counterpart handlers" rule.

**Owner flows with the flag off:** pre-Row-10.

**Size and risk:** small, but medium risk, and it only partly closes the threats. Not recommended.

### Option C — finish hardening the shared-session boundary (continue T295)
**What it would need:**
- durable, checked coordination writes before any SDK write;
- a per-operation marker set;
- orphan recovery under the lock;
- a non-secret session id;
- an exact-session check at every protected dispatch (Home, agreement, events, BYOC contract create);
- a claim flow bound to one session;
- a decision on browsers without Web Locks: either a release requirement or a separate fallback.

**Size:** another 600 or more lines, plus a dispatch gate threaded through `contracts.js`, `eventLog.js` and App.

**Risk:** high, as four NOs show, and it is still client-side coordination that same-origin script can alter. It also keeps changing owner flows with the flag off. Not recommended.

## 3. Recommendation: Option A
It removes the shared state the attacks need instead of guarding it. Owner flows go back to code that worked before Row 10, on every browser. The server stays the only authority for issuance.

**Baselines** (Codex T225 should-fix):
- `3b89823`: owner behavior before Slice 2;
- `9ec3b26`: function-level owner parity for `earnerAuth.js`;
- `ee7ec7c`: only for owner paths in `App.jsx` it did not change, never for its shared-session counterpart handlers.

**K1 is part of this candidate** (Codex T225 must-fix 3, Kenji K1 yes): owner epochs, the live-user and row-ownership checks, and the final publication check stay on every Home writer, including ordinary refresh and the agreement follow-up. Owner auth semantics, Retry and navigation stay as they were; only row publication goes through the guard. The live read tells "no session" (ok) from a failed read (not ok). Isolation removes the counterpart trigger for a late-row leak, not the owner sign-out or cross-tab trigger, so dropping the guard would reopen that owner-only path.

**Keep:**
- **From `ee7ec7c`/`9ec3b26`:** `canShowCounterpartEntry`, `counterpartAccountFromUser`, `c3Advisory` and the section UI. `requestCounterpartCode` keeps its logic but moves into the controller, on the counterpart client.
- **From `f84f9e4`:** `createCounterpartOtpFlow` (the pinned address, refusing a second operation in flight), and the invite-keyed lifetime (`counterpartInviteKey`, `key=`).
- **From `2ac54b9`:** the section's stage labels and softened C3 copy, and `signOutEarner` rethrow (that is, the original behavior).
- **From `a5f6bfe` (K1):** the pure Home guard:
  - `loadSessionSnapshot` with its row-ownership check;
  - `commitGuardedSession`;
  - `createIdentityEpochTracker`;
  - Retry going through the commit.
- **From `232baf8` (K1):** `refreshContracts` and the agreement follow-up going through that commit. Without `waitSettled`, markers or quarantine, it needs no browser features.

**Revert, by restoring the pre-Row-10 code** (forward commits, not `git revert`, because the three commits mix kept and dropped parts):
- **`earnerAuth.js`:**
  - restore `verifySignInCode`, `signOutEarner`, `requestEarnerVerification`, `verifyEarnerOtp` and `getAuthState` to `9ec3b26`;
  - delete `runAuthOperation`, the Web Locks handling, the pending marker, the blocked-session list, `sessionKeyOf`, `whenAuthSettled`, `settleAbandonedWrite`, `ensureClaimSession`, the `isAuthOperationPending`/`subscribeAuthOperations` pair, and `readLiveUser` (only the guard uses a live read; see below).
- **`App.jsx`:**
  - restore BYOC to `ensureActorIdentity`;
  - SignInView and `handleSignedIn` set `auth` as before;
  - restore the auth subscriber's `setAuth` (drop `gateAppAuthPublish`);
  - drop `counterpartAuthBusy`, `authOps` and `onOwnerCleared`.

- **App `handleSignedIn`:** sets `auth` from `getAuthState` as at `ee7ec7c`, then refreshes rows through the guard.

**Replace:** `createCounterpartSession` (the shared-session reconcile) becomes the per-mount controller of §2.1: `requestCode`, `verify`, `switchAccount` (retire the slot; the next operation makes a new client) and `dispose`. The section owns it, so App's counterpart wiring shrinks to rendering the section.

**Slice / commit plan** (each commit small, the named suites green, push hold kept, Codex reviews the combined C1–C4):
1. **C1** `feat(counterpart): isolated in-memory auth client for counterpart OTP`: `counterpartAuth.js` plus tests against the real supabase-js with a mocked `fetch`. Not wired.
2. **C2** `refactor(counterpart): run the section on its own client`: the section creates and disposes the controller. Remove `createCounterpartSession`, `onOwnerCleared`, the busy wiring and `requestCounterpartCode` from `earnerAuth.js`. The counterpart never calls `setAuth`, `setMyContracts` or `setAgreement`.
3. **C3** `revert(auth): owner flows back to pre-Row-10 session handling`: `earnerAuth.js` owner functions and the App owner paths as listed above. The review evidence is a diff of those functions against `9ec3b26`/`ee7ec7c`, which should be empty apart from the plain `readLiveUser` the guard needs.
4. **C4** (K1) `fix(home): keep the lock-free row-ownership guard on every Home writer`: the guard is `loadSessionSnapshot`, `commitGuardedSession` and the epoch tracker, without `waitSettled` or `gateAppAuthPublish`. The live read is a plain `getUser`: "no session" is ok, an error is not.
5. HANDOFF, then a Codex review of C1–C4 together. C2 and C3 are local integration steps.

Slice 3 then mounts issuance only inside the section, for its client's verified account, passing that client to `issueFn`.

## 4. Codex T224 must-fixes under Option A
1. **F1** (exact session on both sides of reads and publication, honoring settle failure): **moot.** There are no tentative counterpart sessions and no settle step. A same-user session change on the shared client returns the same user's rows, so it is not a cross-account leak. The K1 guard keeps the cross-account check: identity epoch plus `earner_user_id`.
2. **F2** (pending/block storage failing open or stuck, bearer persisted): **moot.** The marker, block list and fallback key are deleted.
3. **F3** (cleanup atomicity, binding the claim to one session, `isEarnerVerified`, the dispatch gate): **moot for Row 10.**
   - Counterpart cleanup is `signOut` on its own private client, so it can only remove that client's session.
   - The BYOC claim, `isEarnerVerified` and owner agreement requests return to the pre-Row-10 baseline, where the owner is the only writer. Whether concurrent multi-tab owner auth needs hardening is a pre-existing, separate item (K3).
4. **Open items:**
   - The Web Locks release must-fix is moot (no lock).
   - The brief anonymous display is moot (`gateAppAuthPublish` is removed).
   - The SignInView `superseded` message is moot (there is no `superseded` on the owner path).

## 5. Tests (named files only)
- **`tests/unit/counterpartAuth.test.js` (new),** against the real supabase-js with a mocked `fetch` (Codex T225 should-fix; source pins alone cannot show storage isolation):
  - the client is built with `persistSession: false`, `autoRefreshToken: false`, `detectSessionInUrl: false` and a unique `storageKey`;
  - request and verify use that client and its own bearer;
  - nothing is written to `localStorage`, and the shared client sees no request;
  - the account is exposed only after a matching live, confirmed, non-anonymous user;
  - a verify resolving after switch or dispose is discarded, and only then is `POST /logout` sent with that session's bearer;
  - a failed logout (error return or throw) still retires the slot;
  - remount and two simultaneous controllers have independent sessions;
  - `stopAutoRefresh` removes the visibility listener.
- **`tests/unit/counterpartEntry.test.js`:**
  - **Remove:** the T222/T223 fake-SDK boundary tests (they test deleted code).
  - **Keep:** the gate, account and C3 tests, the OTP flow tests and the InviteView byte-identity test.
  - **App source pins:**
    - counterpart handlers never call `setAuth`, `setMyContracts`, `setAgreement`, `setView` or `history`;
    - App does not import `verifySignInCode` or `signOutEarner` for the counterpart;
    - nothing references `navigator.locks` or `tf_auth_*`;
    - every `setMyContracts` with rows goes through `commitGuarded`.
  - **K1:** the guard tests from T294/T295 that do not depend on the boundary (row ownership, epoch at the write, a Retry or refresh begun before a sign-out).
- **`tests/unit/earnerAuth.test.js`:** back to its pre-T293 expectations. Add a test that the module has no lock requirement (a sign-in works with `navigator` lacking `locks`).
- **`tests/unit/entryCredentials.test.js`:** unchanged in C1–C4. Slice 3 adds the `issueFn` client parameter.

**Still needs the separately authorized two-tab browser check before the flag:**
- **Two tabs:** the counterpart OTP in tab A leaves tab B's owner session and Home unchanged, and nothing is written to localStorage or a BroadcastChannel by the counterpart client.
- **Reload:** a reload mid-verify leaves the owner session intact.
- **Owner flows, flag off and on:** owner sign-in, sign-out and BYOC claim work in a browser without Web Locks.
- **Hosted checks:** D1(b) (signup OTP, `email_confirmed_at`) and a fresh CAPTCHA per send.

## 6. Decisions (Kenji, 2026-11-30 13:38 ET)
- **K1 yes (required for this candidate):** keep the lock-free Home guard, row ownership plus epoch, on every Home writer.
- **K2 yes:** the counterpart always proves their mailbox in the section with a new OTP, even if the owner client already holds that account. This is the isolation policy; C3 on the server requires a confirmed matching account and invite, not a fresh OTP.
- **K3 yes:** owner-only concurrent verify, claim and protected-request races are pre-existing and tracked separately, with K1 as the Home mitigation. This design does not claim to resolve them, and it does not approve production.
