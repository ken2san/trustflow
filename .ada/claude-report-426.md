T426: PASS — R14-8 flag 1 ENTRY_DELEGATED_ACCEPT is on, and all five steps verified.

Authority: Kenji 2026-12-06 8:08 PM ET 「ええ、ACCEPT入れてClaudeに確認まで流させろ。Touch ID押す」. READ and APPEND were not touched. No push.

| # | Step | Result |
|---|---|---|
| 1 | `supabase secrets set ENTRY_DELEGATED_ACCEPT=on --project-ref fqgpzhwvvfsxswlnbbgg` | exit 0 ("Finished supabase secrets set."), 2026-12-07T01:09:08Z |
| 2 | `$P secrets-read --label r148-accept --expect ENTRY_CREDENTIAL_ISSUANCE,ENTRY_DELEGATED_ACCEPT,ENTRY_DELEGATED_APPEND,ENTRY_DELEGATED_READ` | exit 0. Names are exactly the B0 set plus `ENTRY_DELEGATED_ACCEPT` |
| 3 | accept probe, flag-on form (`r148-acc` in `/tmp/tf-r14-prod.MtSzFe`) | **403** `{"error":"delegation_refused"}`, matching the table |
| 4 | `$S accept` | **exit 0**: `{"ok":true,"stage":"accept","contract_id":"abe3037b-5db4-41e2-8d61-98541c6c9b0b","grant_id":"67c50512-37de-4e6c-afad-a4e807580351","revoked":true,"event_id":"a66496ea-76da-41b6-b1b3-df4abd66a7db","event_type":"dod.consent_recorded"}` |
| 5 | `$P smoke` | exit 0, 16 checks, 0 failed. As before, it skipped the contract-create refusal probes (no `--backstops-verified`) |

**Accept stage, per `smoke-state.json`:**
- the `accept` record shows `status: ok`;
- the revocation readback shows revoke 200, `revoked: true`, `none_live: true` and `confirmed: true`;
- `recovery_required: false`;
- the counterpart is bound to user `d35f36d4-9edc-4f48-af18-ed47be2d6deb` (ken2san@gmail.com);
- the stage ran from 01:09:29.749Z to 01:09:35.605Z;
- there is no lock and no `.refresh-unresolved` marker left behind.

**Permanent evidence** (as the card's procedure section lists): on deal `abe3037b-…`, the delegated acceptance event `a66496ea-…` (`dod.consent_recorded`), plus grant `67c50512-…` issued and then REVOKED.

**Gmail window:** left signed in. This was a pass, not a stop, so K5 was not run.

## Before READ: the session tokens no longer match
- The stage's refresh rotated the counterpart session. `counterpart-key.json` now holds the new refresh token, and the open gmail tab still holds the old one.
- When the tab next auto-refreshes, GoTrue refuses the old token. Past its reuse window, it may also revoke the session family, which would kill the staged token as well.
- If that happens, `$S read` fails closed before any grant is issued.
- **Recommendation:** run READ soon, or re-stage K4 (from the tab) right before it. A re-stage needs a fresh key file: an OK to remove `counterpart-key.json`, or a fresh `SMOKE_DIR`.
- The second option does not work with the current tool: READ requires the accept stage's state, so it would have to stay in this `SMOKE_DIR`. So for READ, re-staging means removing only `counterpart-key.json`, with Kenji's OK, and piping again.
