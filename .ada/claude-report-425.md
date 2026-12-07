T425: PASS (K4 staged) — with one timing risk for the smoke (see "Risk"). ADA's browser is still down until its launcher brings it back (as in T424; not relaunched by hand).

## ADA's browser (steps 1 and 4)
- It was still down from T424: pid 4033 is a zombie, port closed, nothing else on its profile. So there was nothing to quit.
- System Events showed only Kenji's Chrome (pid 2867), and AppleScript reached it.
- **Not relaunched by hand,** for the same reason as T424. `ada-commander` (pid 3778) relaunches it with its recorded argv on ADA's next browser call. A hand-started copy would collide with that relaunch on the profile singleton.
- **It is not running at the time of this report.** Any ADA browser call brings it back.

## Account creation (step 2)
- **The path.** The source has exactly two account-creating paths:
  - the invite page's counterpart section (`counterpartAuth.js`, `shouldCreateUser: true`), which is excluded;
  - the "New contract" form's email verification (`ensureActorIdentity`, an anonymous session after Turnstile, then `updateUser({email})` and `verifyEarnerOtp`). That path calls `persistContractAndLink` right after a successful verify.
  - Normal sign-in (`SignInView`) uses `shouldCreateUser: false`.
  - The form path has a designed guard: closing the dialog bumps `byocRunRef`, and `handleVerifyEarnerCode` returns on `stale()` **before** `persistContractAndLink` (App.jsx:1016–1031, Codex T231).
- **What I did.**
  1. In the `Default` profile: New contract, Me does the work; earner ken2san@gmail.com; client ken2san@loveharu.ca (our own); "Account setup (not sent)"; ¥1; criteria "account setup".
  2. Turnstile (`WAITING_TURNSTILE cp`): Kenji completed it in 25 s.
  3. Send Invite created the anonymous session and sent the code.
  4. Code (`WAITING_CODE cp`): `/tmp/tf-otp-cp.txt` appeared after 20 s. I read it (8 digits), deleted it and typed it. It was never printed.
  5. "Confirm & create contract" and the dialog's Close button were clicked **in the same JS tick**, so the verify completed while the contract write was skipped.
- **Result.**
  - localStorage session: `ken2san@gmail.com`, `is_anonymous false`;
  - the home page shows "No contracts yet";
  - the account's own REST read of `contracts` returns `[]`;
  - **no deal was created.** The smoke deal `abe3037b-…` and `deal.json` are unchanged.
  - There was no onboarding to answer.
- I did not open or accept the invite.

## K4 (step 3)
- The gmail profile was signed in through the normal client.
- `execute javascript` read localStorage `sb-fqgpzhwvvfsxswlnbbgg-auth-token` and piped it straight into `node scripts/r14/phase2-smoke.mjs stage-key --run-dir /tmp/tf-r14-smoke.jc3hTn --project-ref fqgpzhwvvfsxswlnbbgg`. **Exit 0**, `counterpart-key.json` 0600.
- No print, no file, no clipboard.
- The window is left signed in (for K5).
- `SMOKE_DIR` now holds `pub.json`, `deal.json` and `counterpart-key.json`.

## Risk: the staged refresh token and the open tab share one session
- The tab's supabase-js auto-refreshes before its access token expires, about hourly, and sooner on wake or focus. Each refresh **uses** the current refresh token, which is the one staged.
- Once the tab has refreshed, the tool's later refresh presents an already-used token. GoTrue then refuses it, and outside its short reuse window may revoke the whole session family. That would sign out the tab too.
- The tool fails closed: the refresh is refused before any grant is issued (`counterpart_refresh_failed` or the marker path). So this is a **liveness** problem, not a safety one.
- **Options:**
  - (a) run the first smoke stage within minutes of staging;
  - (b) re-stage right before R14-8: a fresh `SMOKE_DIR`, or remove `counterpart-key.json` (needs its own OK) and pipe again;
  - (c) after staging, leave the tab closed or idle (Chrome background-throttles it, but that is not guaranteed).

  I recommend (b): re-run K4 immediately before the first flag. Card K4 should say this. The card is not edited in this task.

## Not done
No flags, no smoke stages, no push. Nothing touched the "Deploy check" deal.
