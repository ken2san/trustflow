T431: DONE — HANDOFF current state rewritten; `.ada/issuer-fk-options.md` written. Premise correction: the issuer-FK question is **already decided** (2026-12-06, kept as is).

## 1. HANDOFF.md "Current state"
- **Row 14:** now PASS on production, 2026-12-06 ET.
  - R14-1..7 done, with R14-6g skipped by Kenji.
  - **R14-8 PASS**: ACCEPT, READ and APPEND are on; every smoke stage passed with its grant confirmed REVOKED; K5 was closed by server-side logout (T426–T430, card rev 12).
- **New bullet:** M4 awaits Kenji's sign-off. **44 local commits are unpushed**, counted with `git log origin/main..HEAD`. A push redeploys Vercel production, so it needs his OK.
- **Two stale lines in the same block, also corrected:**
  - Row 11 said "Production has **not** received Row 11". It now reads "shipped to production with Row 14";
  - the M3 bullet called the issuer FK an "open pre-M4 decision". It now reads "decided 2026-12-06, kept as is". The historical M3 record further down is left untouched.
- "Last updated" now reads "through T431; R14-8 PASS".

## 2. Issuer FK options (`.ada/issuer-fk-options.md`, git-ignored)
- **The premise was wrong.** `Decisions.md` [2026-12-06] already records Kenji's 「削除の件はこのままでええ」 (T422): kept as is. The "open" wording came from HANDOFF's stale M3 line, now fixed. So the note is framed as options for a **revisit**, not as an open M4 gate.
- **New fact found while writing it:**
  - the same migration also adds `contracts.counterpart_account_id references auth.users(id)` with no `ON DELETE`;
  - so any account that has accepted a deal as counterpart is undeletable regardless of grants, and changing only the issuer FK would not change deletability for them;
  - whether `contracts.earner_user_id` has an FK is not visible in `supabase/migrations`; check the catalog.
- **Options:**
  - **A:** keep as is. No migration; erasure requests can't be served by a plain delete.
  - **B:** `ON DELETE SET NULL` plus an issuer snapshot. It rewrites evidence, contradicts rule (b), and is one-way after the first deletion.
  - **C:** keep the FKs and add a reviewed "account retirement" procedure: ban, tombstone the email and identities, global logout, keep the uuid. The record is unchanged, but erasure is incomplete without an inventory of PII held outside `auth.users`.
- **Recommendation:** keep A; design C when the first real request arrives, or before public launch if Kenji prefers; reject B.

No code, no migration, no production commands, no push.
