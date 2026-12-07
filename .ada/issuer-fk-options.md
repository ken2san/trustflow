# Grant issuer FK — options (T431)

**Status first:** this is **already decided**. `Decisions.md` [2026-12-06] records Kenji's 「削除の件はこのままでええ」 (via T422): **kept as is**. HANDOFF's M3 line still called it "open"; T431 corrected that line. This note therefore lays out the options **for a revisit**, should Kenji want one. It is not a pending gate for M4. Kenji decides; Codex reviews the options. No code or migration is proposed here.

## The facts the options rest on
- `public.entry_agent_credentials.issuer_id uuid not null references auth.users(id)`, with no `ON DELETE` (`supabase/migrations/20261118214020_entry_agent_credentials.sql:11`). A user who has issued any grant, revoked and expired ones included, cannot be deleted from `auth.users`.
- **The same migration** adds `contracts.counterpart_account_id uuid references auth.users(id)`, also with no `ON DELETE` (line 3). So **any account that has accepted a deal as counterpart is undeletable as well, grants or not.** Changing only the issuer FK would not make those accounts deletable.
  - Whether `contracts.earner_user_id` has an FK is not visible in `supabase/migrations` (the table predates it). Check the catalog before relying on either answer.
- **Rule (b), `Decisions.md` 2026-11-19:** grant evidence survives. A grant's issuer, kind, deal, scopes and times are never deleted or rewritten. The delegated RPCs bind on `issuer_id`, e.g. `c.counterpart_account_id = d.issuer_id`.
- Phase 2 is live (R14-8, 2026-12-06), so counterpart-issued grants now exist in production. The test account ken2san@gmail.com is already in this population.

## Option A — keep as is (the current decision)
- **Record:** unchanged. Every grant keeps a hard link to the account that issued it, so attribution can be re-verified forever.
- **Migration / rollback:** none / none.
- **Risk:**
  - A deletion request from an affected account cannot be served by a plain delete; the database refuses with an FK error, which fails safe.
  - The affected population grows with every grant and every accepted deal (the counterpart FK above).
  - If a legal erasure duty applies, A alone does not meet it. It needs Option C behind it when the first request arrives.

## Option B — `ON DELETE SET NULL`, plus an issuer snapshot taken at issue time
- **What changes:**
  - `issuer_id` becomes nullable, and the FK becomes `ON DELETE SET NULL`;
  - a non-PII snapshot column (e.g. `issuer_ref`, a copy of the uuid or a keyed hash) is written at issue time, so a deleted issuer is still identifiable as "the same issuer" across grants;
  - the counterpart FK would need the same treatment.
- **Record:** after a deletion, the grant no longer links to an account; attribution becomes pseudonymous. **This rewrites grant rows**, which contradicts rule (b), so B needs a new decision that supersedes (b), not just a migration. Every RPC that compares against `issuer_id` must then fail closed on null.
- **Migration / rollback:**
  - an additive column, a backfill, then dropping NOT NULL and swapping the FK; the backfill and FK swap are table-wide;
  - rollback works only **until the first deletion**. After any row is nulled, `NOT NULL` cannot be restored without inventing data, so B is effectively one-way.
- **Risk:**
  - it touches canonical evidence semantics, i.e. what a record means;
  - it needs a full review across the read, append and accept RPCs and the exports;
  - the largest change, and the hardest to undo.

## Option C — keep the FKs; add a reviewed "account retirement" procedure
- **What it is:** for an erasure request, do not delete the `auth.users` row. Instead, a reviewed, service-side procedure:
  - bans or disables the account;
  - replaces its email and identities with a tombstone;
  - revokes its sessions (`logout` scope global, as K5 now does);
  - leaves the uuid in place.
- **Record:** unchanged. Grants and deals keep their links, but those links no longer resolve to a person.
- **Migration / rollback:**
  - no schema change to any evidence table; a procedure (plus maybe a function) that is built and reviewed once;
  - per account, it is irreversible by design;
  - the procedure itself can be withdrawn at any time.
- **Risk:**
  - **Incomplete erasure.** PII also lives outside `auth.users`: `contracts.invited_hirer_email` / `hirer_email`, earner display names, and possibly free-text event payloads. That needs its own inventory and decision.
  - It is a privileged operation, so it needs the same review bar as an auth change.

## Recommendation
- **Keep A (already decided). Design C only when the first real deletion request arrives, or if Kenji wants it ready before public launch. Do not adopt B.**
- **Against B:** it is the only option that rewrites evidence. It contradicts rule (b), and it becomes irreversible after its first use, which is exactly the class of change the project gates hardest.
- **For C over B:** C keeps every hash, binding and RPC invariant intact, and still serves the substance of an erasure request.
- **The PII inventory** that C needs is worth doing anyway. It is the real erasure question, and the FK is only its most visible symptom.
