T429: PASS — K5 closed. The server-side logout returned 204, and `session-check` exited 0 (`contained`). R14-8 is complete: ACCEPT, READ and APPEND are all on, all three stages passed, every grant is confirmed REVOKED, and the counterpart session is contained.

**Authority:** Kenji, 2026-12-06 9:10 PM ET:
「ええ、Claudeにサーバー側ログアウト作らせてCodex査読、通ったら実行してsession-checkまでやらせろ」.

**Limits kept:** no flag changes, no deploys, no push.

## 1. Build (commit 1de11da, code only)
- **New op:** `logout` in `scripts/r14/phase2-smoke.mjs`.
- **Session handling:**
  - it holds the session lock;
  - it gets the session through `boundSession`, i.e. a marker-bracketed refresh, the approved counterpart email and the bound user id;
  - it writes `logout.status: requested` to the state before calling. If that write fails, it exits 1 and sends no request.
- **The call:** `POST /auth/v1/logout?scope=global` with that session's own access token.
- **Outcome:** only **204** counts as success. Any other status, a throw, or a failed save afterwards is exit 3. Non-R14 errors are exit 3. `counterpart_session_gone` at the refresh is a known exit 1.
- **No token anywhere:** the state records the user id, scope, status and HTTP status only.
- **Tests:** 4 new tests; `r14Phase2Smoke` 33/33; npm test 2085/2085. Five mutations, each caught: 204-only, global scope, identity binding, refusal before the write, ambiguity mapping.

## 2. Review
- Codex T358 (diff-only, `.ada/codex-task358-prompt.md`): **GO** on the first pass, so no fix round was needed. It independently ran 33/33.
- **Codex's note:** the 204 is evidence the logout operation succeeded, and `session-check` is the refresh-token readback. Neither proves that access JWTs already issued expire immediately. Those last at most until their own `exp`, about 1 h.

## 3. Run
- **`$S logout`:** **exit 0**, `{"ok":true,"logout":"global","user_id":"d35f36d4-9edc-4f48-af18-ed47be2d6deb"}`. The state shows `logout: {at: 2026-12-07T02:12:40.093Z, scope: global, status: done, http_status: 204}`.
- **`$S session-check`:** **exit 0**, `{"ok":true,"session":"contained"}`. GoTrue answered with a session-gone code for the staged refresh token.
- No lock or marker was left. No files were deleted and nothing was re-staged.

## Follow-ups (not done here)
1. **Card K4/K5 wording.** The tool's stage refreshes rotate the staged session away from the browser tab, so a browser sign-out (`scope: 'local'`) is not containment once a stage has run. K5 should be `$S logout`, then `$S session-check` exit 0. The staged token also goes stale as soon as the tab auto-refreshes, so K4 should be staged right before the first stage.
2. **Remaining local copies:**
   - `/tmp/tf-r14-smoke.jc3hTn` still holds `counterpart-key.json`. Its token is now dead.
   - It also holds `deal.json` (the invite token) and the state.
   - Deleting the directory needs its own OK.
3. **Rest-of-access-token window:** up to about 1 h for access JWTs already issued, per Codex's note. That window has lapsed by now, or soon will. Their last refresh happened during the `logout` call at 02:12:40Z.
4. **Gmail tab:** it still has the expired session item in localStorage. The UI already shows it signed out, and the server session is gone.
