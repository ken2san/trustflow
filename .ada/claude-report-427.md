T427: PASS — R14-8 flag 2, ENTRY_DELEGATED_COUNTERPART_READ, is on, and all five steps were verified.

**Authority:** Kenji, 2026-12-06 8:10 PM ET: 「ええ、READ入れてClaudeに確認まで流させろ。Touch ID押す」.

**Scope:** ACCEPT left on. APPEND not touched. No push.

| # | Step | Result |
|---|---|---|
| 1 | `supabase secrets set ENTRY_DELEGATED_COUNTERPART_READ=on --project-ref fqgpzhwvvfsxswlnbbgg` | exit 0, 2026-12-07T01:11:20Z |
| 2 | `$P secrets-read --label r148-read --expect ENTRY_CREDENTIAL_ISSUANCE,ENTRY_DELEGATED_ACCEPT,ENTRY_DELEGATED_APPEND,ENTRY_DELEGATED_COUNTERPART_READ,ENTRY_DELEGATED_READ` | exit 0, names exactly the B0 set plus ACCEPT and COUNTERPART_READ |
| 3 | read probe, flag-on form (`r148-read`) | **403** `{"error":"delegation_refused"}`, `cache-control: private, no-store` |
| 4 | `$S read` | **exit 0** `{"ok":true,"stage":"read","contract_id":"abe3037b-5db4-41e2-8d61-98541c6c9b0b","grant_id":"e4580327-5c38-4a22-9d43-333d76aa9dab","revoked":true,"events_seen":1,"acceptance_event":"a66496ea-76da-41b6-b1b3-df4abd66a7db"}` |
| 5 | `$P smoke` | exit 0, 16 checks, 0 failed |

**`smoke-state.json`, `read` record:**
- `status: ok`;
- revocation: revoke 200, `revoked`, `none_live`, `confirmed: true`;
- `recovery_required: false`;
- ran 01:11:30.382Z–01:11:32.706Z;
- no lock or refresh marker left.

**What the read returned:**
- The tool verified `private, no-store`.
- The response held the acceptance event `a66496ea-…` (`dod.consent_recorded`) from T426.
- It returned 1 event in total.

**Permanent evidence:** grant `e4580327-…` was issued and then REVOKED. The read stage writes no contract event.

**Gmail window:** left signed in. This is a pass, not a stop, so K5 was not run.

**Next (APPEND):** the stage's refresh rotated the staged key again, so the open tab's copy is stale. As before, APPEND should run soon, or after a K4 re-stage with Kenji's OK. After APPEND, the card's K5 applies, because that is the last stage.
