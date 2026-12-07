T442: PASS — first-time invitees now stay on the invite after the intro. Fix commit `7caac70` (local, not pushed). Codex T359: **GO** (no fix round needed).

## Root cause
`src/App.jsx`:
- `view` starts as `'invite'` when the URL has `?token=` (line ~206), but on a first visit the onboarding overlay sits on top of it.
- `handleOnboardingComplete` then always called `setView('home')`. By then the token had already been stripped from the address bar, so the invite was unreachable: the visitor landed on "No contracts yet" (T438/T440).
- A re-issued `?guest=` link had the same exposure. The snapshot-restore code already knew not to override a link's screen (`hasInviteParams`), but the onboarding handler did not.

## Fix (single commit `7caac70`)
- One `openedFromLink` predicate: the captured `initialParams` has `token`, `invite` or `guest`, the exact set the restore guard used. It now drives both:
  - the snapshot-restore guard (unchanged behaviour);
  - `handleOnboardingComplete`, which sets `'home'` only when `!openedFromLink`; otherwise it leaves the link's view alone.
- A first visit with no link still goes Home.
- Routing only. Codex confirmed it does not touch acceptance or recorded evidence.

## Tests
- **New** `tests/browser/invite-onboarding.spec.js`, in the offline browser harness, tagged `@flag-off`:
  1. a first-time invitee who finishes the intro lands on the invite;
  2. a first-time invitee who skips the intro lands on the invite;
  3. a first visit with no link lands on Home.
- **Before the fix:** 1 and 2 **failed**, 3 passed. **After:** 3/3 pass.
- Full browser harness 21/21; `npm test` 2085/2085; lint 0 errors (10 existing warnings); build OK.
- Codex noted that legacy `?invite=` and `?guest=` links are covered by inspection of the predicate, not by a test.

## Not done
- No push or deploy. Production and the sandbox keep the bug until the next push and deploy, which needs Kenji's OK. After that, a real first-time-invitee re-walk on the sandbox would confirm it live.
- No secrets, migrations, SQL or data changes.
