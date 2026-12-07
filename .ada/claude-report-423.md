T423: BLOCKED

# T423 — R14-8 setup K2–K4 in Kenji's existing Chrome profiles

Stopped before K2. **No deal was created, no `$S` call was made, and nothing was written to production.** No codes, tokens or invite link exist or were handled.

## Done
- **Step 1:**
  - `SMOKE_DIR=/tmp/tf-r14-smoke.jc3hTn` (0700) kept, with `pub.json` intact;
  - agy's Chrome (`--user-data-dir=$SMOKE_DIR/chrome-owner`, pid 77952) stopped;
  - `chrome-owner` deleted. There was no `profile-owner` or `drive-k2-k4.mjs`;
  - the dir now holds `pub.json` only.
- **Profiles** (`Local State` → `profile.info_cache`):
  - owner = `Profile 1` ("Loveharu.ca", ken2san@loveharu.ca);
  - counterpart = `Default` ("Kawahara", ken2san@gmail.com).
- Opened the app in the owner profile with `open -na "Google Chrome" --args --profile-directory="Profile 1" https://project-trustflow.vercel.app/`. The window "TrustFlow App - Google Chrome - Kenji (Loveharu.ca)" is in Kenji's Chrome, pid 2867. It is left open; nothing was done in it.

## Blocker
Two Google Chrome instances run from the same bundle:
- **pid 2867:** Kenji's normal Chrome, with his profiles and the new TrustFlow window;
- **pid 4033:** ADA's browser, `--user-data-dir=~/.local/share/ada-browser/profile --remote-debugging-port=0`.

`osascript -e 'tell application "Google Chrome" …'` is bound to **pid 4033**. Its windows are LINE and WhatsApp; System Events confirms the LINE window belongs to 4033. Kenji's windows are not visible to it. So every `execute javascript` would drive ADA's CDP browser, not Kenji's profiles, which the task forbids (no CDP; Kenji's existing profiles only).

Before I saw this, I made two read-only calls against 4033: a window list, and one `execute javascript` reading origin, path, title and a localStorage *presence* boolean on the LINE extension tab. Result: LINE, auth false. Nothing was changed there.

## Routes around it (Kenji / 棟梁 to choose)
1. **Quit ADA's browser (pid 4033) for the duration** (recommended).
   - AppleScript then binds to Kenji's Chrome. Re-check with System Events before any step.
   - Cost: ADA loses its browser session (LINE/WhatsApp) until relaunched. That is ADA's call, not mine.
2. **Kenji does K2 and K4's in-page parts by hand,** following the card's K2–K4.
   - Kenji pipes the invite into `stage-deal`, and the localStorage value into `stage-key` (DevTools `copy(...)` then `pbpaste |`, then `pbcopy < /dev/null`).
   - Cost: hands-on steps and clipboard exposure, which T423 was meant to avoid.
3. **Not offered:** addressing pid 2867 by remote Apple Events (`eppc://…?pid=`). That needs Remote Apple Events enabled, a system setting change.

## Card
The rev 11 note (the authorization) was added under the K steps as instructed.
