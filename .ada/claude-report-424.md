T424: BLOCKED at K4 — the counterpart ken2san@gmail.com has no production account (sign-in answers unknown_email). K2 and K3b PASS.

**ADA's browser is NOT running again yet.** I did not relaunch it by hand. Its launcher (`ada-commander`) relaunches it on its next browser call, and a hand relaunch would collide with that launcher (details below).

## ADA's browser (step 1, recorded before quitting)
- **pid 4033**, started Thu Dec 3 19:27:07 2026. Command line:
  `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/Users/kenji/.local/share/ada-browser/profile --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --no-first-run --no-default-browser-check --disable-background-networking --disable-background-timer-throttling --disable-renderer-backgrounding --window-size=1280,900 about:blank`
  This is "visible" mode, so there is no `--headless=new`.
- **Launcher chain:**
  - parent pid 3778 `python3 ~/.local/opt/ada-commander/current/bin/ada-commander`;
  - its parent, pid 3777 `~/.local/opt/tunnel-client/v0.0.16/tunnel-client run --profile-file ~/.config/ada-tunnels/profiles/ada-commander-primary.yaml`.
  - The browser is launched by `ada_commander/browser.py` `_launch()` (`subprocess.Popen`, `start_new_session=True`). It records `{pid, endpoint, mode}` in `profile/ada-browser.json` and `visible` in `profile/ada-browser-mode`.
  - No LaunchAgent starts it. `~/Library/LaunchAgents` has only `ca.loveharu.ada.bridge.plist`.
- **Quit:** SIGTERM to 4033 only. It exited; it shows as a zombie (`ZN`) until ada-commander reaps it.
  - Its port 49838 is closed.
  - pid 2867 and Kenji's windows were untouched.
  - System Events then showed `tell application "Google Chrome"` reaching Kenji's Chrome: the YouTube and "TrustFlow App" windows.
- **Why I didn't relaunch by hand (step 4):**
  - `browser.py` `_status()` treats a state whose Chrome is gone as stopped, and the next `ensure()` relaunches with the same argv. `_alive()` first `poll()`s its own child, which reaps the zombie, and then the new Chrome takes over the stale `SingletonLock`.
  - If I started the recorded command line myself, ada-commander would still see its recorded endpoint dead and launch its own Chrome. That Chrome would hand off to mine through the profile singleton and exit, which gives "Chrome did not start". The alternative is rewriting ADA's state file, which I won't do.
  - **So ADA's browser comes back on ADA's next browser tool call.** If 棟梁 wants it up now, any ADA browser call (e.g. a status or navigate) triggers it.

## Steps
- **Profiles:** owner = `Profile 1` ("Loveharu.ca", ken2san@loveharu.ca), already signed in to the app, so sign-in was skipped. Counterpart = `Default` ("Kawahara", ken2san@gmail.com).
- **K2 — PASS.** In the owner window, New contract, filled in:
  - Me does the work; earner Kenji Kawahara / ken2san@loveharu.ca; client ken2san@gmail.com;
  - project "Phase 2 production smoke 2026-12-06"; ¥1 JPY; no deadline; done-criteria "Phase 2 production smoke".
  - The form had kept values from the earlier "Deploy check" draft. I overwrote every field and checked the in-form summary before sending. Only a new contract was created; "Deploy check" was not touched.
  - Readback through the owner's own REST read: exactly one row, **contract `abe3037b-5db4-41e2-8d61-98541c6c9b0b`**, `performed_by creator`, `invited_hirer_email ken2san@gmail.com`, `AWAITING_ACCEPTANCE`, 1 JPY. The invite link's origin was the app.
- **K3b — PASS.** The invite link went straight from the page (`execute javascript`) into `$S stage-deal --contract abe3037b-… --counterpart-email ken2san@gmail.com`. **Exit 0.** `deal.json` is 0600. The link was never printed, filed or copied.
- **K4 — STOPPED before `stage-key`.**
  - In the `Default` profile the app was not signed in. Normal Sign in, email ken2san@gmail.com, "Send me a code".
  - The app answered **`unknown_email`**: "No account was found for that address…". Production sign-in only signs in existing accounts, so ken2san@gmail.com has no production account. No Turnstile was shown and no code was sent.
  - `stage-key` was **not** run, so there is no `counterpart-key.json`.
- I did not open or accept the invite. No flags, no stages, no push.

## State left
- `SMOKE_DIR=/tmp/tf-r14-smoke.jc3hTn`: `pub.json`, `deal.json`.
- **Owner window:** still on the New contract dialog, showing the created invite.
- **Gmail-profile window:** on the sign-in page, signed out (it never had a session).
- The invite email for the new deal went to ken2san@gmail.com (that is K2's effect).

## Needs (Kenji)
A counterpart **account** for K4. Options:
1. **Register ken2san@gmail.com as a production account, without touching the smoke deal.** It's unclear whether the app has an account-creation path that doesn't create a contract. The BYOC "verify your email" path converts an anonymous session, but only on creating a contract, which would make a second, unwanted deal. I need Kenji's choice before doing it.
2. **Use another address that already has a production account as the counterpart.** But `deal.json` binds ken2san@gmail.com, and the invite names it. That would mean a new deal, a new `SMOKE_DIR` and staging again.

I recommend Kenji decides which account is the counterpart before any further step.
