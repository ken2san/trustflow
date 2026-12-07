T428: BLOCKED at K5 — APPEND passed (R14-8 flags 1–3 all on, every smoke stage passed), but K5's `session-check` exited 1 `session_still_live`. The counterpart session behind the staged token is **still live**, and the browser can no longer sign it out.

Authority: Kenji 2026-12-06 8:15 PM ET (sent 9:05 PM ET), 「ええ、APPEND入れてClaudeに最後の確認まで流させろ。Touch ID押す」. ACCEPT and READ left on. No push.

| # | Step | Result |
|---|---|---|
| 0 | No-grant pre-check of the staged key | The card has none. `session-check` is K5's closeout and consumes the token, so I did not improvise one. The stage fails closed before any grant anyway |
| 1 | `supabase secrets set ENTRY_DELEGATED_COUNTERPART_APPEND=on --project-ref fqgpzhwvvfsxswlnbbgg` | exit 0, 2026-12-07T02:05:28Z |
| 2 | `$P secrets-read --label r148-append --expect ENTRY_CREDENTIAL_ISSUANCE,ENTRY_DELEGATED_ACCEPT,ENTRY_DELEGATED_APPEND,ENTRY_DELEGATED_COUNTERPART_APPEND,ENTRY_DELEGATED_COUNTERPART_READ,ENTRY_DELEGATED_READ` | exit 0, exactly those 6 names |
| 3 | append probe (synthetic, `r148-app`) | 403 `{"error":"delegation_refused"}` (reachability only, as the card says) |
| 4 | `$S append` | **exit 0** `{"ok":true,"stage":"append","contract_id":"abe3037b-5db4-41e2-8d61-98541c6c9b0b","grant_id":"95750856-06da-4099-a1cc-f85ba813d49a","revoked":true,"event_id":"dd88c972-656f-4a8d-a7cd-716ead0d362a","event_type":"payment.reported"}` |
| 5 | `$P smoke` | exit 0, 16 checks, 0 failed |
| 6 | K5 | **FAILED: `session-check` exit 1 `session_still_live`** (details below) |

**Append stage, `smoke-state.json`:**
- `status: ok`;
- revoke 200, `revoked`, `none_live`, `confirmed: true`;
- `recovery_required: false`;
- ran 02:05:43.088Z–02:05:51.642Z.

The tool's own checks covered the first write (201, own event, `payment.reported`) and the replay (200, same event).

**Permanent evidence:** on deal `abe3037b-…`, event `dd88c972-…` `payment.reported` (note "Phase 2 production smoke <runId>"), plus grant `95750856-…` issued and then REVOKED.

**All three stages are `ok`, with every grant confirmed REVOKED:** `67c50512` (accept), `e4580327` (read), `95750856` (append).

## K5 detail
- **AppleScript target:** System Events showed only Kenji's Chrome, pid 2867. The window ids had changed since T425, and the app tabs were no longer active tabs.
- I probed every app tab for its session email only; no token was printed.
  - window 1432586051, tab 3 is the ken2san@gmail.com session, with an access token expired at 01:56:48Z;
  - window 1432586142, tab 6 is the owner.
- **The gmail tab's UI already showed "Sign in", with no Sign out button.** The stages' refreshes rotated the session's refresh token, so the tab's own auto-refresh, using its older token, failed. The app then dropped to signed-out. An expired session item is still in its localStorage. So there was nothing to click.
- `$S session-check` answered **200** (live). The tool saved the rotated token (0600), cleared its marker and exited 1 `session_still_live`. No lock or marker is left.

## Why the card's K5 cannot close this as written
- The card's containment is "Kenji signs the counterpart browser session out". That assumes the browser still holds the session the staged token belongs to.
- The app's sign-out is `signOut({ scope: 'local' })` (`src/lib/earnerAuth.js:280`). It revokes only the session of the access token the tab holds, and it needs that token to be valid.
- Here the tab lost the session as a side effect of the tool's rotations. A fresh browser sign-in would create a **different** session, and signing that out would not touch this one.
- So **`counterpart-key.json` holds the only live credential of a live ken2san@gmail.com session.** It is 0600 in `/tmp/tf-r14-smoke.jc3hTn`, and carries account-wide authority, with the delegated flags on. This is the K5 gap; it has to be closed.

## Routes (Kenji to choose; none taken)
1. **Server-side logout with the staged token** (recommended).
   - Refresh it once, then `POST /auth/v1/logout?scope=global` with the resulting access token. That revokes every session of ken2san@gmail.com, this one included. Then `$S session-check` must exit 0.
   - The clean form is a reviewed `logout` op in `phase2-smoke.mjs`: offline TDD, then Codex review, then run under Kenji's OK. That takes about one review round.
   - Doing it as a one-off command now would be faster, but it is unreviewed credential handling, so I have not done it.
2. **Supabase dashboard (Kenji):** Authentication → Users → ken2san@gmail.com → sign the user out or remove their sessions, if that action is offered. Then `$S session-check`.
3. **Leave it for now.** The token stays live in a 0600 `/tmp` file until (1) or (2). I don't recommend this: R14-8 is not closed while it is live.

## Card follow-up (not edited in this task)
K4 and K5 should say three things:
- the tool's stage refreshes rotate the session away from the browser tab;
- browser sign-out therefore is **not** containment once a stage has run;
- K5 is a server-side logout of the staged session followed by `session-check`.
