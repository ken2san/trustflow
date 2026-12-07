T430: PASS — the smoke dir is deleted, the card is at rev 12 (K4/K5 corrected), and the schedule and roadmap rows are listed below (read-only).

Authority: Kenji 2026-12-06 9:15 PM ET 「ええ、作業フォルダ消して手順書直させろ。pushはまだ」. No push, no production commands.

## 1. `/tmp/tf-r14-smoke.jc3hTn` deleted
- **Checked before deleting:**
  - reports 426–429 already carry the deal id, counterpart user id, every grant and event id, the stage timestamps, the logout record and the verdicts;
  - the state file holds no token (asserted: no `refresh_token` or `access_token`);
  - its full contents, plus the claim timestamps, are archived in the appendix below, because the claim times, requested expiries and scopes were not in the reports;
  - `smoke-state.json` sha256 was `dbdbb07f5271d590fe9f4656295dccdc15bc610ab5dbebc29498d70f3f6fa40a` at deletion.
- **What was deleted:**
  - `counterpart-key.json` (a dead token; contained per T429);
  - `deal.json` (the invite token; never printed);
  - `pub.json` (the public key);
  - the state file and the three `.claim-*` files.
- **Deletion:** one `rm -rf`. `ls` now answers "No such file or directory".

## 2. Card `.ada/r14-prod-runbook.md`, rev 12 (git-ignored; sha256 prefix 85145244cecacd03)
- New **Rev 12** note at the top. Once a stage has run, a browser sign-out does not contain the staged session: stage refreshes rotate it away from the tab, and the app's sign-out is `scope: 'local'`. **K5 = `$S logout` then `$S session-check` (must exit 0).**
- K-steps:
  - a new **"K4 timing"** bullet: stage K4 immediately before the first stage;
  - **K5** rewritten: step 1 `logout` (scope global, 204 only; `counterpart_session_gone` → go to step 2); step 2 `session-check`;
  - browser sign-out stated as not containment.
- The R14-8 row's "after the last stage, or on any stop" line now says `$S logout` then `$S session-check`. No "browser session out" wording remains.
- Docs only, per the task, so there was no Codex review.

## 3. Rows that correspond to Row 14 / R14-8 (not edited)
**`docs/schedule.md`**
- line 33: **Row 14** "Phase 2 production release with reviewed rollout, rollback and smoke. Requires Kenji's separate OK." Planned 2026-12-16/2026-12-16. **Actual column empty.**
- line 34: **M4** "Phase 2 production release, contingent on 14". Planned 2026-12-16. Actual empty.
- line 10: the milestone summary table row **"M4 — Phase 2 production, separately approved"** (2026-12-15 → 2026-12-16, +1 working day).
- For context, line 31: Row 13's Actual was filled 2026-12-06. Line 32 is M3.

**`Roadmap.md`**
- line 4: the dated **"Update … (棟梁)"** header paragraph (last one 2026-12-05, Row 10). This is where a Row 14 / M4 status line would go.
- line 6: **"Last updated 2026-11-29 …"**. Stale; it predates Rows 10–14.
- There is no dedicated Row 14 section. The per-row narrative stops at "Row 9 P1–P4(c) done on production" (line 64).

**Suggested facts for 棟梁's update:**
- Row 14 production: R14-1…R14-7 done (T90 M4-ready);
- R14-8 done 2026-12-06 ET:
  - ENTRY_DELEGATED_ACCEPT 01:09:08Z;
  - ENTRY_DELEGATED_COUNTERPART_READ 01:11:20Z;
  - ENTRY_DELEGATED_COUNTERPART_APPEND 02:05:28Z (all UTC 2026-12-07);
- each smoke stage PASS with its grant REVOKED, and `$P smoke` 16/0 each time;
- K5 contained via logout at 02:12:40Z (T426–T429).
- **Not pushed** (Kenji: 「pushはまだ」).

## Appendix — archived `smoke-state.json` and claims (non-secret)
```json
{
 "smoke_state": {
  "counterpart_user_id": "d35f36d4-9edc-4f48-af18-ed47be2d6deb",
  "recovery_required": false,
  "accept": {
   "stage": "accept",
   "status": "ok",
   "contract_id": "abe3037b-5db4-41e2-8d61-98541c6c9b0b",
   "issuer_id": "d35f36d4-9edc-4f48-af18-ed47be2d6deb",
   "scopes": [
    "read",
    "accept"
   ],
   "requested_expires_at": "2026-12-07T02:09:29.749Z",
   "started_at": "2026-12-07T01:09:29.749Z",
   "grant_id": "67c50512-37de-4e6c-afad-a4e807580351",
   "revocation": {
    "revoked_status": 200,
    "revoked": true,
    "none_live": true,
    "confirmed": true
   },
   "finished_at": "2026-12-07T01:09:35.605Z",
   "event_id": "a66496ea-76da-41b6-b1b3-df4abd66a7db",
   "event_type": "dod.consent_recorded"
  },
  "read": {
   "stage": "read",
   "status": "ok",
   "contract_id": "abe3037b-5db4-41e2-8d61-98541c6c9b0b",
   "issuer_id": "d35f36d4-9edc-4f48-af18-ed47be2d6deb",
   "scopes": [
    "read"
   ],
   "requested_expires_at": "2026-12-07T02:11:30.382Z",
   "started_at": "2026-12-07T01:11:30.382Z",
   "grant_id": "e4580327-5c38-4a22-9d43-333d76aa9dab",
   "revocation": {
    "revoked_status": 200,
    "revoked": true,
    "none_live": true,
    "confirmed": true
   },
   "finished_at": "2026-12-07T01:11:32.706Z",
   "events_seen": 1,
   "acceptance_event": "a66496ea-76da-41b6-b1b3-df4abd66a7db"
  },
  "append": {
   "stage": "append",
   "status": "ok",
   "contract_id": "abe3037b-5db4-41e2-8d61-98541c6c9b0b",
   "issuer_id": "d35f36d4-9edc-4f48-af18-ed47be2d6deb",
   "scopes": [
    "payment.reported"
   ],
   "requested_expires_at": "2026-12-07T03:05:43.088Z",
   "started_at": "2026-12-07T02:05:43.088Z",
   "grant_id": "95750856-06da-4099-a1cc-f85ba813d49a",
   "revocation": {
    "revoked_status": 200,
    "revoked": true,
    "none_live": true,
    "confirmed": true
   },
   "finished_at": "2026-12-07T02:05:51.642Z",
   "event_id": "dd88c972-656f-4a8d-a7cd-716ead0d362a",
   "event_type": "payment.reported"
  },
  "logout": {
   "at": "2026-12-07T02:12:40.093Z",
   "scope": "global",
   "user_id": "d35f36d4-9edc-4f48-af18-ed47be2d6deb",
   "status": "done",
   "http_status": 204
  }
 },
 "claims": {
  ".claim-accept": "2026-12-07T01:09:29.202Z",
  ".claim-append": "2026-12-07T02:05:41.973Z",
  ".claim-read": "2026-12-07T01:11:29.343Z"
 }
}
```
