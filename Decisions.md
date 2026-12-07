# TrustFlow — Architecture Decisions

_Last updated: 2026-12-06_

> This file records significant design decisions and the reasoning behind them.
> AI agents must read this before proposing changes to established patterns.
> Do not reverse a decision without explicit user instruction.
>
> A decision here is not evidence that the thing is built. Several older entries
> are annotated with a status line saying what the implementation actually does;
> `Protocol.md` describes the implemented protocol and `HANDOFF.md` the current
> operational state.

---

## Current scope

### [2026-12-06] — M4 signed off: Phase 2 production release complete

**Decision, by the owner** (Kenji, 2026-12-06 9:28 PM ET, quote: 「M4完了でええ。普通のpush（forceなし）もやらせて、デプロイとsmoke:prod確認まで」; relayed via 棟梁 in `.ada/claude-task432-prompt.md`).

- **M4 is met.** Row 14 (R14-1..R14-8) passed on production. ACCEPT, READ and APPEND are on, every smoke stage passed with its grant REVOKED, and K5 was contained by server-side logout (T426–T430).
- **The local commits are pushed** with a normal push (no force). Vercel production redeploys from `main`, followed by `smoke:prod`.

### [2026-12-06] — Grant issuer FK: account deletion stays blocked while the account has issued a grant (kept as is)

**Decision, by the owner** (Kenji, 2026-12-06, quote: 「削除の件はこのままでええ」; relayed via 棟梁 in `.ada/claude-task422-prompt.md`). This closes the open risk recorded on 2026-11-19 ("Account deletion blocked by the grant issuer FK"). That risk was raised again as an open pre-M4 decision in `.ada/claude-report-414.md` item 5 and HANDOFF's M3 record.

- **Kept as is:** `entry_agent_credentials.issuer_id` keeps its reference to `auth.users` with **no `ON DELETE`**. So an account that has issued any grant (owner or counterpart, revoked or expired included) cannot be deleted while that grant row exists.
- **Why it is consistent:** it follows from the 2026-11-19 decision (b), "grant evidence survives": a grant's issuer account, kind, deal, scopes and times are never rewritten or deleted. No migration, no code change.
- **Consequence, stated rather than softened:** Phase 2 adds counterpart-issued grants on production, so more accounts fall under this. An account-deletion request for such an account cannot be served by a plain delete; it would need a separate, reviewed procedure if one is ever required. That is not built and not planned now.

### [2026-12-05] — Row 12: counterpart delegated read/append/revoke & guest evidence decisions (OD-1..OD-6)

**Decision, by the owner** (Kenji, 2026-12-05 5:07 PM ET, quote: 「Row 12の6点、おすすめで行くわ」; relayed via 棟梁 in `.ada/agy-task45-prompt.md`). Freezes the Row 12 specification in `docs/plans/row12-counterpart-delegated.md` (plan reviewed GO by Codex T305 at `83731cd`). Local specification only; hosted E2E migrations/deploys remain gated on Row 11 sign-off and separate Kenji 🔑 OKs.

- **OD-1 (A) — Post-accept counterpart delegated `read` only:** `delegated-counterpart-read` requires `c.invite_token_used_at IS NOT NULL` and `c.counterpart_account_id = d.issuer_id`. Pre-accept agents continue using `validate-invite-token` preview only.
- **OD-2 (B) — Generation cutoff at acceptance:** pre-accept grants (`invite_hash IS NOT NULL`) are valid only for pre-accept/accept (and Row 11 D7 accept receipts) and **never** authorize post-accept `read` or `append`. Post-accept `read`/`append` require a post-accept grant (`invite_hash IS NULL`, issued after `counterpart_account_id` is bound).
- **OD-3 (A) — Keep established post-accept account-ID binding (`docs/entry-contract.md` §2):** once `c.counterpart_account_id = d.issuer_id` is persisted at acceptance, post-accept `read`/`append` checks `c.counterpart_account_id = d.issuer_id` + live verified `auth.users` account (no continuous C3 email match required post-accept).
- **OD-4 (A) — Refuse `reissue_guest_access` on `counterpart_account`-bound deals:** enforce inside the locked `reissue_guest_access` RPC (`contracts FOR UPDATE`) returning `counterpart_account_bound` (mapped to `409`), preserving separation between verified counterpart-account deals and unverified guest bearers (Row 11 D2).
- **OD-5 — Guest API v1 freeze (5a-i) & C4e log-privacy remediation in Row 12 (5b):**
  - **5a (i):** keep `guest-contract-events` v1 wire byte-identical for legacy compatibility; direct new/external agents to `?response_version=2` (and `delegated-counterpart-read` uses the strict v2/receipt boundary from day one).
  - **5b:** migrate the pre-existing `guest-contract-events/index.ts:108` `.eq('guest_access_token', guestToken)` PostgREST `GET` filter to a `service_role` POST RPC **inside Row 12** (Migration 12c) so `guest_access_token` never appears in `GET` URLs.
- **OD-6 (A) — Dedicated default-off feature flags:** `ENTRY_DELEGATED_COUNTERPART_READ` and `ENTRY_DELEGATED_COUNTERPART_APPEND`, defaulting off (`503`) for independent rollout and containment separate from live Phase 1 owner flags.

---

### [2026-12-05] — Row 11 R3 E2E approvals (Kenji via 棟梁)

**Decision / Approval Record** (Source: Kenji via 棟梁, Grok Bot chat, America/Toronto times, 2026-12-05; relayed verbatim in `.ada/agy-task43-prompt.md`). All approvals below apply to hosted E2E `yqjtawffpesplqyurlpj` (`trustflow-e2e`) only; production (`fqgpzhwvvfsxswlnbbgg`, Row 14) and git push remain out of scope.

| When (ET) | Kenji's words | What it approved |
|---|---|---|
| 1:43 PM | 「R3に進め。まずベースラインから」/「おすすめで行くわ」 | R3 card no-key rows Pins, 0, B3 |
| 2:01 PM | 「create-deal OK、agyに流せ」 | R2a `create-deal` once on E2E (run `r11-6-r3-01`) |
| 2:24 PM | 「mintとR3、止まる条件つきでまとめてOK」 | Batched step-enumerated OK with stop conditions (per `.ada/WORKER-RULES.md` rule 4): R2b-pre, R2b `mint-grant` (incl. `service_role`), R2c, R3-pre, R3a gate open, R3b flag on, R3c one-shot agent, R3d, R3e, R4a — each once, stop at first failure; L1 log fetch Kenji's own |
| 2:57 PM | 「R4c削除OK、agyに流せ」 | R4c delete `/tmp/tf-r116-r3.4wWeH5` |
| 3:21 PM | 「rerun-01の照合・無効化・削除とnormal-02削除、止まる条件つきでまとめてOK」 | rerun-01 R4 reconcile + cleanup revoke + dir delete; normal-02 dir delete |

- **L1 (keychain log fetch):** run by Kenji himself (`HANDOFF.md`, commit `5805827`).
- **Not approved yet:** Run 1 C4e closure sign-off, deletion of `/tmp/tf-r116-s3b.qxD15UUF`, Row 11 release GO, git push to `main`, and Row 14 production.

---

### [2026-12-04] — Row 11: counterpart AI one-shot accept, design decisions D1–D7 and Codex T281/T282 changes

**Decision, by the owner** (Kenji's standing rule for row 11: adopt Codex's verdicts; he weighs in on pre-production migration review results). Plan: `.ada/claude-report-390.md`, deltas `.ada/claude-report-391.md` and `.ada/claude-report-392.md`; SQL outline `.ada/row11-accept-delegated-outline.sql` (local, not applied). **Status:** plan GO-with-changes (Codex T281, T282); slice R11-1 (readers) is being built; nothing is applied anywhere.

- **D1:** a dedicated, default-off Edge route `delegated-counterpart-accept` (flag `ENTRY_DELEGATED_ACCEPT`), grant-only admission. The legacy guest accept stays an independent invite-authorized operation; a refused grant is never retried through it.
- **D2:** an agent accept leaves `guest_access_token` and its expiry NULL; neither response shape carries a guest capability. Owner reissue stays separate.
- **D3:** `actor_id` is the resolved issuer UUID; the payload records `_actor_role = 'counterpart_account'`, separate from `_authentication` provenance; `guest_hirer` keeps its legacy meaning. The recorded identity is the verified account email with `_claimed_identity_verified = true`.
- **D4:** explicit shown-terms v2 only. The writer recomputes the v2 digest from the locked contract (`shownTerms.ts` names and defaults), compares it, and builds `_shown_terms_check` itself.
- **D5:** reader support (R11-1) precedes every acceptance write, including local SQL test suites.
- **D6:** stable scope copy and no live badge. Live copy, if ever added, needs a server-derived capability reflecting the deployed route and the gate; missing or stale reads as unknown; service availability is described separately from deal eligibility.
- **D7:** grants and their recorded scopes are preserved; replay is a separately authorized receipt read.
- **Codex T281/T282 changes adopted:** replay authenticated before lookup with a same-intent rule; the writer rebuilds payload, snapshot, DoD and shown terms from locked rows and hashes them in SQL (`private.stable_stringify`, byte-identical to `stableStringify`, pinned TS↔SQL by vectors incl. nulls, integer boundaries, Unicode and control characters); any mismatch after the first mutation raises and rolls back, including both guest-access columns and the persisted snapshot inputs; lock order contract → grant → `auth.users` → gate with one clock sample; scope rejection `('accept' = any(d.scopes)) is distinct from true`.
- **Rejected:** a branch inside `validate-invite-token` (risk to the live guest path); copying a caller-supplied `verified: true`; a build-time availability badge.
- **Codex T283 fixes on R11-1 (adopted 2026-12-04, T393):** (1) a verified-account identity is read only from a recognised v5 counterpart acceptance with grant provenance and a coherent recorded identity (`isVerifiedCounterpartAcceptance`); a lone stored `true` on any other row is ignored, and the audit export (no contract to classify against) labels the raw claim `as_recorded_not_classified`. (2) A counterpart-account act is named in the third person on the guest bearer view ("the counterparty's verified account"), never "you": a guest link does not authenticate the recorded account. (3) The acceptance persists the server's v2 shown-terms digest in `_shown_terms_check.digest`; the receipt's same-intent check compares to it and re-derives it from the immutable accepted snapshot, never the current contract. One normalization is frozen for TS and SQL: emails strip ASCII whitespace and lowercase ASCII only; names are null or 1..200 code points, never trimmed or sliced.
- **Codex T284 fixes (adopted 2026-12-04, T394):** the SQL trim set writes U+000B as `\x0b` (`E' \t\n\x0b\f\r'`), since PostgreSQL has no `\v` escape and would strip a literal `v`; vertical-tab and edge-`v` vectors are pinned. A verified identity also requires a canonical lowercase-UUID `credential_id`. The shaped actor carries `verified_account: true` only when the identity classification passes; the client says "the counterparty's verified account" only then, and neutral "the counterparty" for the role alone.
- **R11-5 issuer identity path (2026-12-04, implementation choice inside the approved contract; for Codex review):** the Edge route reads the issuer id from `entry_agent_credentials` as service_role (its existing, self-test-pinned SELECT), filtered by credential id + deal + the secret's hash, so only a secret holder's request learns it; the recorded address is the invited address under the frozen normalization, because the writer accepts only when it equals the normalized account email (C3) and records that value. **Rejected:** a GoTrue admin user lookup by id (a new kind of identity access not in the contract) and a new prepare RPC (a new schema object). Neither was needed.
- **R11-5 expiry answer (2026-12-04, Codex R11-5 NO-GO 2):** the route answers no 410. With the reviewed SQL an unused-invite expiry cannot be established specifically under lock (the writer's `expired` also names a grant expiry; a receipt miss is ambiguous; the pre-read is unlocked), so every expiry and receipt miss is the uniform 403. **Open, not taken:** renaming the invite status in `20261209130000` (e.g. `invite_expired`) would allow a specific 410; recommended only if an agent workflow needs it.

### [2026-12-03] — B5 1c: "pg_cron preloaded, extension not created" is a recorded state, not a STOP

**Decision, by the owner** (Kenji, 2026-12-03 evening, in chat: 「そっちで実行できるやろ」, after Kenji's 1-a stopped on production with "the pg_cron extension is missing"). **Status:** implemented locally (T374); **needs Codex review before 4-pre**.

- **Production's state:** `cron.database_name = postgres`, so pg_cron is preloaded, but the `pg_cron` extension is not created in `postgres`. So `cron.job` doesn't exist, and no cron job can exist either.
- **Change:** `onec_records` now records `cron_db|postgres` + `cron|no-extension` instead of STOP. It first checks, as before, that `cron.job` is really absent; if it exists → STOP. In this state there is no visibility row and no jobs. 4-pre takes the records again in its own run, so creating the extension in between makes them differ and the run stops before any write.
- **Rejected:** creating the extension in production. That would be a schema write, and it would add exactly what 1c guards against. Also rejected: skipping 1c.
- **Why:** the earlier rule (Codex T265: the extension is required) assumed pg_cron is either fully absent or fully present. Production is neither, and the check that matters — "no job can write the table" — holds even more strongly when no `cron.job` table exists.

### [2026-12-03] — B5: R1 approved, G accepted in writing, one batched production OK

**Decision, by the owner** (Kenji, 2026-12-03, in chat, after Codex T270 GO on `667d831`). **Status:** recorded in T363; no production step has run yet. Runbook: `.ada/claude-report-353.md`, with step 4 now the psql Option A script (`scripts/b5/`).

- **R1 approved:** all 20 local cases (T362), Codex-reviewed (T270).
- **G accepted in writing, without the signed-in E2E old-list check** (Kenji 2:31 PM ET: 「G は書面で受け入れる」). **Accepted risk:** an old-list view on E2E was never checked before the migration.
- **One batched production OK for Claude's steps 1, 2v, 5, 5v, 6 and 7** (Kenji 2:28 PM ET: 「一括OKで、もうええやろ」), under the runbook's stop conditions: stop at the first failed condition, no retry, only listed steps run, a refused command means stop and report.
- **Still separate OKs:** 8a (gate on, which accepts the old-tab duplicate risk), 8b, every rollback, and any action after an abnormal step 4.
- **Still Kenji's own steps:** 1c, step 2 (gate off and the written confirmation), the step 4 script, `smoke:prod`.
- **Why:** R1 and Codex review cover the write path; the E2E old-list check would have needed two E2E Edge deploys for a risk Kenji judged acceptable; batching Claude's read-only and frozen steps avoids an approval round per step while the stop conditions keep each step bounded.

### [2026-11-30] — Row 10 counterpart auth runs on a private in-memory client; owner auth back to pre-Row-10

**Decision, by the owner** (Kenji, 2026-11-30 13:38 ET; design `docs/row10-auth-design-v2.md`, Codex T225 GO with changes). **Status:** built locally in T297 (`ee43c65`..`8b91a8a`), not pushed, flag off. Response body cap on the private client (256 KiB, Codex T228 prerequisite for Slice 3) built locally in T310 (`4a4cb12`), not pushed.

- **Option A:** the counterpart proves a mailbox on a private supabase client (`persistSession: false`, `autoRefreshToken: false`, `detectSessionInUrl: false`, unique `storageKey`), one per section mount (keyed by invite) and per account. Nothing else reads that session.
- **Redo, and why:** the T293–T295 session-write boundary (Web Locks, pending marker, blocked sessions) is removed. Four Codex NOs (T221–T224) traced to the counterpart writing into the shared session; the boundary also stopped owners without Web Locks from signing in.
- **K1 yes:** the lock-free Home row guard (epoch, live user, row ownership, checked at publication) stays on every Home writer.
- **K2 yes:** the counterpart always re-proves the mailbox in the section, even if the owner client holds that account.
- **K3 yes:** owner-only multi-tab verify/claim races are pre-existing and tracked separately.
- **Consequences:** Slice 3 must pass the section's client into issue, list and revoke, with no fallback to the shared client (design §2.2).
- **Slice 3 prerequisite** (Codex T228 should-fix, recorded in T300): because the private client buffers whole response bodies, Slice 3 must first add a response body size cap and define cleanup on rejection (cancel the body, discard the result, never reveal; for issue, report an unknown outcome instead of retrying). Design §2.2.

### [2026-11-28] — Phase 1 browser v5 owner exports accept `INDETERMINATE_INCOMPLETE_EVIDENCE` (Option A)

**Decision, by the owner** (Kenji, 2026-11-28 11:50 ET; Row 9 P2 prep, `.ada/row9-next-decision-plate.md` §2). **Status:** implemented (existing shipped behavior in `src/lib/auditExport.js:203-236`); documented here.

- **Option A accepted for Phase 1:** Browser-downloaded v5 owner exports (`Download the signed record`) keep reporting `INDETERMINATE_INCOMPLETE_EVIDENCE` when all per-row `hash`, `payload`, `link`, and `agreement` checks pass with `0` failure findings.
- **Reason:** `fetchContractEvents` (`src/lib/eventLog.js:242-271`) paginates `public.events` via PostgREST `.range(...)` without a single-transaction snapshot or server-asserted boundary, so `App.jsx` passes no `evidence` boundary to `buildAuditExport()`. Claiming `VERIFIED` without proven start/tail completeness would overclaim. Full 5-dimension `VERIFIED` completeness is provided by `delegated-owner-read` and the offline CLI (`make-receipt.mjs` / `verify-receipt.mjs` / `verify-chain.mjs`).
- **Consequences:** No new owner-session read RPC or migration is added to Row 9; Phase 1 ships honest browser verdicts without delaying M2.

### [2026-11-26] — Delegated trial: comparison deal and grant issuance for the closed run

**Decision**: The closed run uses `TF_DELEGATED_OTHER_DEAL=eaf3af86-acb1-4616-8cac-dae5cd1e812d`. Its trial grant is issued by Claude, inside the approved run, through `public.issue_entry_agent_credential` over SQL. The secret is generated locally into a 0600 file in the session scratchpad, and only its sha256 is sent. Kenji left the deal choice to the agents (2026-11-26 18:06 ET). Picked in T274.

**Context**: Codex T213 required a real, separately controlled deal for the cross-deal refusal, plus a safe issuance path. T274 read E2E without writing. The pick is an "Event Ingestion Probe" deal: same owner, `TERMS_ACCEPTED`, creator-performed, one v4 acceptance with a numeric snapshot version, no grants, and never written to again by its spec. A broken grant binding would be admitted there up to the gate, so a 403 is real evidence.

**Alternatives considered**:

- The expired-token fixture `fffffff0-…`. Rejected: other suites use it, it has no events and no acceptance, and so it proves nothing.
- The issuance endpoint. Rejected: it needs `ENTRY_CREDENTIAL_ISSUANCE` on, a second flag change, and it returns the secret in an HTTP body.
- A raw insert into `entry_agent_credentials`. Rejected: it skips the issuance function's validation.

**Consequences**:
- **Fallback deal:** `2bc71eb0-9f7c-46f8-a95e-e16ab277b2f8`, same shape.
- **One grant per run:** each run (closed, then open) gets a fresh grant and a fresh file. Cleanup revokes it, and the file is deleted afterwards.
- **No code change:** the spec re-checks the deal and the grant at run time.

### [2026-11-25] — A withheld canonical input is unavailable (exit 3), not a failure

**Decision**: On the delegated owner read, a receipt act may declare the one input withheld by design: a legacy guest `actor_id` (`guest:<address>`), via `canonical_withheld: ["actor_id"]`. The offline verifier then reports that act's hash as unavailable, and the receipt is incomplete (exit 3). Any other omission or declaration fails (exit 1). Kenji: "(a) でええ。伏せた項目は判定不能（exit 3）にして、2MiB上限も一緒に直して".

**Context**: The no-contact rule withholds the guest actor from the owner read. Without a declaration, today's verifier failed every guest-accepted deal's receipt with a hash mismatch (Codex T202). That reads as tampering when the record is intact.

**Alternatives considered**:

- (b) keep exit 1. Rejected: it conflates a deliberate omission with a failed integrity check.
- A redacted or hashed stand-in for the address. Rejected: it would claim a hash match over a value that is not the input.

**Consequences**:
- **The rules:** the declaration is honoured only on `source.api: "delegated-owner-read"`, only for a legacy act, and only when the declared set equals the absent set (`docs/v5-receipt-format.md`).
- **What it never does:** produce exit 0 or allow `compare`.
- **The route's budget:** the same change gives the route a 2 MiB UTF-8 ceiling on the whole response. An oversized read answers `500 response_too_large`, with no data.

---

### [2026-11-24] — Row 4 plan signed off; row 4 is built by Claude and reviewed by Codex

**Decision, by the owner** (Kenji, 2026-11-24 10:57 ET; Task 232, after Codex T191 YES). `docs/plans/row4-owner-append.md` is the row 4 design. **Status:** plan committed; 4a (resolver) in progress locally, nothing applied anywhere.

- **Q1–Q6 confirmed** as the plan records them, with Q5 (c): shared migrations carrying the ticket, gate and triggers, and v5 opened on E2E as one data change to the closed gate row. Opening the gate still needs its own approval after the staged proofs (§4c step 5). Production stays closed through row 4.
- **Agreed design points confirmed:** the 60-second created-at window on one post-lock clock sample; inner digests computed by `log-event` as the only trusted caller, with SQL comparing their inputs under lock; one final recorded payload tree, with the reserved fields predicted by Edge and verified by the append RPC.
- **`entry_agent_grant` is the recorded label** for delegated writes: `_auth_method = 'entry_agent_grant'`, and `_authentication` records `assurance 'bearer_capability'` with `credential 'entry_agent_grant'` and no authentication age. It records possession of the grant, not that the human owner acted.
- **Ownership:** row 4 is Claude builds, Codex reviews (it was Codex builds, Claude light-reviews). `docs/schedule.md` row 4 records the change.

### [2026-11-19] — Agent grants expire within 30 days; the counterpart path requires email confirmation

**Decision, by the owner** (Kenji, 2026-11-19 12:16 ET, trunk; Tasks 149–150). **Status:** built locally in row 1, not applied anywhere.

- **30-day technical cap on `expires_at`.** A grant's expiry must be later than its issuance and no more than 30 days after it. This is a security default, not a product term: a longer delegation is a new grant, never an open-ended one. Three layers enforce it: the table CHECK, `issue_entry_agent_credential` (against the clock re-read after the locks) and the `manage-entry-agent-credential` HTTP layer. The HTTP layer also accepts only a strict ISO-8601 instant and forwards it as canonical UTC, so a malformed timestamp is a 400, never a 500. The issuance UI (row 6) offers no longer expiry.
- **Precondition of the counterpart path: GoTrue email confirmation is required (`mailer_autoconfirm` off).** C3 trusts `auth.users.email` only when `email_confirmed_at` is set. That means proof of control only while sign-ups must confirm their address; with autoconfirm on, anyone could sign up as the invited address. Checked read-only through the public `GET /auth/v1/settings`: **E2E `mailer_autoconfirm=false`** (Task 149), **production `mailer_autoconfirm=false`** (Task 150). Turning autoconfirm on in either project breaks C3 there and must be treated as an auth change. Accounts the service role creates as confirmed are inside the trust boundary; such bot fixtures do not prove the OTP path.

### [2026-11-19] — Whole minimum-usable design signed off; execution authorized in schedule order

**Decision, by the owner** (Kenji, 2026-11-19 09:59 ET, "全体のOKは出す"; Task 146). `docs/minimum-usable-design.md`, with C1–C3, C5 and (a)–(c), is **confirmed**. `docs/schedule.md` baseline rev 3 (M1 2026-12-04) is the baseline for measuring delay. **Execution is authorized in schedule order.** Row 0 (design/security cross-review) starts 2026-11-19. The held step-2 code is reworked per the design in row 1, not before. Each production release still needs Kenji's separate OK. Payment stays parked. The first deal runs as a bot simulation.

**Still OPEN, not decided by this sign-off** (from `.ada/claude-report-145.md`):
- **Account deletion blocked by the grant issuer FK.** `entry_agent_credentials.issuer_id` references `auth.users` with no `ON DELETE`, so an issuer's account cannot be deleted while a grant exists. The (b) delete rule covers drafts only. **Decided 2026-12-06: kept as is** (Kenji; see the 2026-12-06 entry).
- **Pre-acceptance delegated events have no accepted snapshot.** A delegated v5 event written on a draft before acceptance binds who wrote it, but not the terms at that moment. (a) = later leaves this gap open.

### [2026-11-19] — Grant evidence is kept and blocks draft deletion; v5 preimage is fixed; creation snapshot deferred

**Decision, by the owner** (Kenji, 2026-11-19 09:56 ET, agreeing with `.ada/claude-report-144.md`; proposals (a)–(c) from Codex T125, Task 145). These are **decided, no longer proposed**. **Status:** not built.

- **(b) Trunk, built now: grant evidence survives.** Revoking a grant or deleting a draft never deletes or rewrites the grant's nonsecret id, issuer account and kind, deal, scopes, issuance, expiry or revocation time. **Delete rule:** a draft that has any grant, revoked or expired included, cannot be deleted. No grant outlives its deal. The grant FK to `contracts` is not changed to cascade or set null. Records always win over tidiness.
- **(c) Trunk, built now: the v5 preimage is fixed before the first v5 write.** It has a fixed key order, an explicit `hash_version`, and a domain separator inside the hashed object. The nonsecret credential id and issuer kind are inside it (C2). Existing v1–v4 rows are unchanged.
- **(a) Later: no immutable creation snapshot or event for now.** The reason: what TrustFlow attests is the agreement as accepted, and the acceptance snapshot already fixes those terms in the hash. A creation snapshot would only preserve the terms first offered. Adding it later loses that only for deals created before it ships.
- **Schedule:** row 4 (resolver + owner AI write path) was under-sized by about 1 working day. It is re-planned as baseline rev 3, with M1 = 2026-12-04 (`docs/schedule.md`).

### [2026-11-19] — Entry design: contract governs, credential inside the hash, email match normalised, issuance UI in the minimum

**Decision, by the owner** (Kenji, 2026-11-19 09:33 ET; open points C1–C3 of `docs/minimum-usable-design.md`, Task 143). **Status:** decided, not built.

- **C1 — `docs/entry-contract.md` governs delegation.** `docs/proposals/agent-first-access.md` and the 2026-11-16 line "Delegation follows `docs/proposals/agent-first-access.md`" are superseded for delegation: no account-wide keys, no always-granted `read`, no `create_agreement` scope, no `issuer_assurance` unless the entry contract adds it. TF006's lock order, revocation guarantee and disclosed replay exception from 2026-11-16 are restated by the entry contract and stand.
- **C2 — the credential id goes inside the event hash.** Each delegated event binds the nonsecret credential id and issuer kind into its canonical payload under a new canonical version, with verifiers in both exports and `eventFormat.js`. Record correctness is never traded for speed. Existing rows and their hash versions stay unchanged. This supersedes, for authority binding, `codex-report-121`'s "unchanged verifiable hash inputs" and any reading of 2026-11-16's "outside `event_hash`" as covering the credential reference.
- **C3 — the invited email match ignores case and surrounding whitespace:** `lower(btrim(...))` on both sides. HANDOFF's "compared case-sensitively" open decision is closed for this match.
- **The minimal issuance UI is part of the minimum:** issue (scopes, expiry), show the secret once, list, revoke.
- **C5 (2026-11-19):** build server-side deal creation and close direct client insert paths at cutover; authority checks and recording happen on the server. C3 applies to all relevant email matches, including RLS `hirer_email` checks, using `lower(btrim())` _(factual note, Task 147: per migration source no RLS policy compares `hirer_email` today; `20261011212432` made events owner-only)_; it does not make a self-claimed email proof of authority. No `issuer_assurance` column. C2 binds the credential ID and issuer kind inside v5; exact proposed inputs are in `docs/minimum-usable-design.md`.

### [2026-11-18] — The first deal runs through bot simulations; design does not wait for real deals

**Decision, by the owner** (Kenji, stated for the third time; Task 142). The first real deal is run with bots acting as the parties. "We can't design without real deals (or real users)" is **wrong** and must not be used as a reason to wait, or to defer design, the entry path or the roadmap. Where a decision needs evidence of how parties behave, produce it with bot-driven parties (`sim:two-agents`, `sim:counterparty`, AI-driven counterparties), not by waiting. Older entries that make design wait on a real transaction, a real second party or a real invitation are superseded on that point and marked below. Payment stays parked; nothing is based on old payment specs.

### [2026-11-18] — Event labels state the hash format, never the writer; guest response version 2

**Decision, by the owner** (rank 1 of Codex 109; plan `.ada/claude-report-128.md`, reviewed by Codex 110-113; D1-D5 decided 2026-11-18). **Status:** commit 1 (frontend, both exports, public docs) built locally in Tasks 129-130 (Codex 114 fixes), not pushed. The public docs describe response version 2 as planned, not deployed. The function's version 2 (commit 2) and the later flip (commit 3) are not built.

- `trust_model` (`server_attested` / `client_asserted`) was set from `hash_version >= 2` alone, and read as authorship. Before the 2026-09-24 lockdown any client could write that format, actor and time included. It is **removed**, not aliased. Readers use `canonical_version` for the format; no field claims a writer, and `provenance` is `unknown` until a server-recorded marker exists (a separate, reviewed task).
- **Opt-in, then flip (D1, D2):** `?response_version=2` returns version 2; a request without it gets version 1 until a release announced at least 7 days ahead (D3), then `400 response_version_required`. Old clients never parse version 2.
- The screen states each check's true/false/null result over the returned events and never paraphrases `verified`, which covers format v2+ rows only. A response whose shape does not validate is refused whole.
- The counterparty document (2.0) is built from fixed key lists, never copied from the response. Recorded values are kept as received; absent canonical inputs stay absent.
- Rollback: roll forward first (D5). Rolling the function back below the opt-in release restores the version 1 overclaim on the API for every caller.

### [2026-11-17] — Objects `postgres` creates no longer default to the client roles; payout profiles lose client writes

**Decision, by the owner** (after the A0 catalog audit, `.ada/claude-report-A0.md`; revised per Codex 105). **Status:** `20261118010000_close_client_default_privileges.sql`, verified on the local disposable DB (Tasks 117-119: exact before/after ACL comparison, column-level grants included; forced-failure rollback both with `psql -1` and with the real `supabase db push` 2.105.0 binary), then **applied to E2E (Task 121) and production (Task 123)** on 2026-11-18.

- Tables, sequences and functions that **`postgres`** creates in schema `public` no longer default to `anon`/`authenticated`. Every object this project's migrations create is created by `postgres`; any object a client needs is granted explicitly in its own migration.
- **Role-wide, not public-only:** functions `postgres` creates in **any** schema no longer get EXECUTE for PUBLIC. It cannot be scoped to `public` — a per-schema revoke does not remove the built-in global PUBLIC grant (measured on PostgreSQL 17.6). Any such future function, including from a `CREATE EXTENSION` run as `postgres`, needs explicit grants.
- **Not every new public object is closed:** defaults owned by `supabase_admin` stay open, because `postgres` cannot alter them; they apply to objects the platform role creates.
- `earner_payout_profiles` loses client INSERT/UPDATE/DELETE (RLS and policies unchanged); every public table and view loses client REFERENCES/TRIGGER/MAINTAIN. `service_role`, and every other existing grant, are unchanged — the migration's self-test compares every public relation, column, function and default ACL before and after, as multisets with grantor and grant option (not ACLs outside `public`).

### [2026-11-16] — Who acted: a server assertion, with scoped delegation; clients lose TRUNCATE

**Decision, by the owner** (Tasks 99-106; design `.ada/claude-report-105.md`, reviewed by Codex 96-100). **Status: decided, not built** — except the TRUNCATE revoke, written as `20261117030000_revoke_client_truncate.sql` and not yet applied anywhere.

- **No actor is named without per-event provenance (option A, in production since `231dbc2`).** Every record row reads "a party" until the marker below exists, because no existing field proves who wrote an event: everything the server sets was client-writable while events were world-writable, and date or migration-order heuristics are not accepted as proof.
- **The marker is `server_asserted_v1`, and it is a server assertion, not proof.** It means *inserted through TrustFlow's API with the service-role credential, after the migration that introduces it*. Stamped only for a PostgREST session (`authenticator`) carrying a service-role JWT, so dashboard, CLI, migration and self-test inserts are never stamped. That a credential was checked is an operational claim of TrustFlow's code; anyone holding the service-role key or database ownership can forge the marker. It is outside `event_hash`. _(2026-11-19, C2: this does not cover authority binding — a delegated event's credential id goes inside the hash.)_ Independent proof is a later step: Ed25519 signatures by a signer whose key the database cannot read.
- **Every record screen carries one footnote**: who acted is as recorded by TrustFlow's server and is not independently verifiable. The same sentence goes into `agent-protocol.md` and Protocol §1.
- _(Superseded 2026-11-19, C1: `docs/entry-contract.md` governs delegation, not the proposal below.)_ **Delegation follows `docs/proposals/agent-first-access.md`**, with TF006 as specified in Task 105: lock order contract → delegation (`for share`), `clock_timestamp()` after the lock, owner/contract/scope/actor rebound under the lock. **Revocation guarantee:** no new event and no delegated read is admitted after a revoke commits. **Disclosed exception:** a keyed replay already in flight may return the bearer's own earlier event after a revoke commits; it discloses nothing that bearer did not write.
- **`anon` and `authenticated` lose TRUNCATE** on `contracts` and `earner_payout_profiles`, in a small migration of its own, E2E first, after Codex review. TRUNCATE ignores RLS; nothing intends it. REFERENCES/TRIGGER defaults on all tables are a separate, later cleanup.

### [2026-11-09] — What a date-only deadline means, and what may be judged from it

**Decision, by the owner.** A `deadline` is a **calendar date with no recorded
zone and no recorded cutoff**. `YYYY-MM-DD` is exactly what both parties
accepted and exactly what is hashed into the agreement.

TrustFlow does **not** interpret it as UTC midnight, as the viewer's local
end-of-day, or as the counterparty's end-of-day. No zone or cutoff was ever
presented to either party, so none is part of the agreement. A day-only promise
is a legitimate thing to agree, and it stays possible.

**Nothing is judged automatically from it.** No lateness, no expiry, no payment
consequence. Any such consequence requires a deadline whose meaning was itself
presented and accepted as a term.

**Existing rows cannot be timezone-backfilled.** The intended instant was never
observed; inferring one from the owner's browser, the server's zone or the
counterparty's address would be inventing a term nobody agreed to.

Where a specific cutoff genuinely matters today, write it into the agreement
text, which is already hashed and accepted. That is more honest than a field
nobody was shown.

**What this does not settle.** A richer representation — date-only versus
instant, with an agreed IANA zone or local cutoff where those are part of the
promise — stays reserved, not built. It would need a new snapshot and
shown-terms version, and the version-evolution guards exist so that adding one
cannot disturb the agreements already accepted. Source: `.ada/claude-report-26.md`.

The creation-time validation floor (`DEADLINE_TIMEZONE_SLACK_DAYS`, one day) is
unaffected and is not a statement about meaning: it exists so a user west of
Greenwich is not told that today is already past.

---

### [2026-11-09] — What the agreed amount denotes, and what a payment assertion proves

**Decision, by the owner.** The agreed `amount` is **the single number the two
parties accepted**, in the stated currency's minor unit. The record says
nothing else about it.

It is **not** stated to be tax-inclusive or tax-exclusive, **not** gross or net
of fees, and it allocates nothing between instalments or between the parties.
**Silence is silence**: an omitted tax or fee treatment must never be read as
"tax-free", "tax included", or "the performer receives this much net".

**A payment assertion does not prove the full amount was paid.**
`payment.reported`, `payment.acknowledged` and `payment.disputed` are a party's
claim about a transfer, carrying a free-text note. They state no amount. The
agreement hash on such an event binds the agreed price; it is not evidence that
the price was transferred, in whole or in part. No interface may describe one
as "paid in full".

Where a tax or fee treatment matters, write it into the agreement text, which is
hashed and accepted. A field nobody was shown is not an agreed term.

**What this does not settle.** A structured total basis with optional
components, and an obligation reference plus a stated amount on payment
assertions, stay reserved for whenever partial payment is introduced. This
entry adds no tax engine, no jurisdiction or country collection, no FX and no
settlement rail — consistent with the currency-only decision. Source:
`.ada/claude-report-26.md`.

---

### [2026-11-09] — A later act re-derives the agreement hash; it does not reuse the accepted one

**Decision, by the owner.** Every act after acceptance derives its
`agreement_hash` from the **current contract row**, under the snapshot version
the agreement was accepted with. It does **not** copy the hash recorded at
acceptance.

**Why, and this is the point of the entry.** If the owner edits the agreement
after acceptance, a later act then carries a **different** `agreement_hash`
from the acceptance — and that mismatch is how a reader learns the terms moved.
Both verifiers already rest on it: the receipt verifier and the guest trail each
report whether every act was bound to the same agreement. Pinning the accepted
hash onto later acts would make every act agree **by construction** and destroy
that signal.

So the two properties are kept apart deliberately:

- **which shape** a later act's terms are read in — the accepted snapshot
  version, which is read rather than assumed;
- **which values** they hold — the current row, so an edit shows up.

**Consequence to state plainly:** a later act's `agreement_hash` is therefore
*not* a promise that it refers to the accepted terms. It is a fingerprint of
the terms as they stood when that act was recorded, and comparing it with the
acceptance's is what tells a reader whether anything changed in between.
Source: `.ada/claude-report-28.md`.

---

### [2026-11-09] — The accepted snapshot version is stored on `contracts`

**Decision, by the owner.** `contracts.accepted_snapshot_version` records which
agreement-snapshot version a contract's acceptance bound, so a writer finds it
on the row it already fetches.

**Applied on E2E and production, 2026-11-10.**
`supabase/migrations/20261109210000_contracts_accepted_snapshot_version.sql`,
each application approved by the owner separately:

- **E2E** (Task 32), with `supabase db push`: 1,478 rows set to 1, which is
  exactly the number of acceptances.
- **Production** (Task 34): 129 rows set to 1, 1,192 left NULL. 731 of the NULLs
  are accepted contracts with no usable version: 263 have no acceptance event,
  and 468 have acceptances written before `_agreement` existed (`60b30b3`). All
  were QA data from September (Task 33).
- **How production was applied:** through `execute_sql`, which is outside the
  HANDOFF rule ("`supabase db push` only"). The history row was written with the
  file's own version and with statements md5-identical to E2E's `db push` row,
  so the ledger matches. **The rule stands, with no exception.** The next
  production migration goes through `db push`.

The Edge Functions do **not** read the column yet; they read the acceptance
event. NULL means "ask the evidence". The follow-up
`20261110150000_accept_writes_snapshot_version.sql` was applied to production
on 2026-11-10 after the owner's approval, following E2E. Task 45's recorded
read-only post-check reported 46 migrations, 130 rows set, and zero mismatches.
The related `a263e61` commit updates the E2E link documentation; the apply and
post-check evidence is in `.ada/claude-report-45.md`, not in that commit. The
writer reads the **earliest** acceptance after the insert, not
the event being written, so the column agrees with the reader on contracts that
already held an acceptance, and it re-runs the backfill for rows accepted in
between.

**The column is stricter than the reader, never looser (owner's decision,
2026-11-10, on Codex's P2).** The SQL rule checks the exact numeric stored;
`acceptedSnapshotVersion` checks the value after `JSON.parse` has rounded it to
a double. A near-integer such as `1.00000000000000001` is NULL in the column and
1 in the reader, and that is accepted, because NULL sends a consumer to the
reader. The reverse cannot occur: the column yields `n` only when the stored
number is exactly the integer `n`, which a double represents exactly. The rule
is kept exact because the column copies the evidence and must not assert more
than it says. No writer produces such a payload. The migration's self-test and
`tests/unit/eventRecord.test.js` pin the two halves.

**Rule for anything that reads the column:** check a number against the
supported snapshot versions (the column keeps an unsupported one, such as 2, as
recorded), and treat NULL as "ask the acceptance event", never as "version 1".
The column comment says the same. When a reader is built, it reads the column
in one helper in `_shared/eventRecord.ts`, next to `acceptedSnapshotVersion` and
falling back to it, so the rule is enforced in one place.

**What it is not.** Not a rehash: no event is rewritten and no stored hash
recomputed. Not an agreed term: it is absent from the agreement snapshot, so it
is hashed into nothing and changes no digest. Not a backfill of anything
unobserved: the value is copied out of the acceptance event that already
exists, and a contract with no acceptance event keeps a NULL — which the
functions treat as a refusal where an acceptance must exist, rather than
guessing 1.

**What it buys.** The extra read per write goes away, and so does the
interleaving it created: a draft accepted mid-write currently forces the
version to be re-read on every retry, because the first read's answer can be
stale. A value arriving in the same row snapshot as the state it belongs to has
no such window.

---

### [2026-11-06] — The money promise is recorded; settlement operations are out of current scope

**Decision, by the owner, stated so it stops being re-derived.** TrustFlow
records *the promise about money* and *what each party says happened*. It does
not move, hold, capture or refund anything. In the owner's words: the record of
the agreement about money should exist, but **touching settlement creates a wall
that has to be crossed** — the 資金移動業 / 前払式支払手段 question in the Stripe
Connect entry below, and the deliberate abandonment of "record, don't block" that
holding funds would require.

**This is a scope decision, not a reversal.** The Stripe Connect entry stays
"decided, not built" and is **not** reversed; it remains what should be built if
payment is ever wired. Nothing here promotes Stripe into the development queue,
and nothing here forbids it later.

**It is also not what the 2026-09-27 reframe says.** That entry opens by calling
itself "a design conversation, not a decision to implement anything" and reasons
from *if* payment management is abandoned. A session on 2026-11-06 read it as an
established descoping and was corrected. The reframe is a line of reasoning; this
entry is the decision.

**What is in scope follows from that, and is narrower than "no money" implies:**

- `amount` and `currency` are part of `buildAgreementSnapshot`, hashed into
  `agreement_hash` and bound to the acceptance. **Agreeing to a sum is squarely
  in scope** even though no sum ever moves — how it is shown, understood,
  approved and recorded is central, not peripheral.
- Settlement is recorded as assertion only: `payment.reported`,
  `payment.acknowledged`, `payment.disputed` — the three types a party may write
  (`log-event/index.ts:76-87`). Nothing claims a payment was verified.
- Predicting whether real people accept such a sum is a market question, not a
  development gate. See HANDOFF's Next Priority #1.

**Two things found while writing this, both measured, both corrected from a
claim this project had been making:**

1. **The three payment Edge Functions write no events at all.** Not one.
   `payment.intent_created` / `captured` / `refunded` exist only as unused
   constants in `src/lib/eventLog.js:61-63`, and the comment in
   `log-event/index.ts:79-83` saying service-role functions write them describes
   something that was never implemented. A comment is not evidence of an
   implementation.
2. **`cancel-payment` changes the agreement with no money involved and leaves no
   record.** `cancel-payment/index.ts:73-99` takes *one* party's authorization,
   sets `state = 'CANCELLED'` before touching Stripe at all, and only refunds
   `if (contract.stripe_payment_intent_id)`. It writes a `trustpoints_ledger`
   penalty to both parties and **appends no event**. So one side can cancel an
   accepted agreement and the append-only record says nothing happened. For a
   product whose only claim is the record, that is worse than a money bug, and
   "blast radius is nil because no money has moved" — said by a session on
   2026-11-06 — is false.

**Consequence.** Retiring the live payment surface is a scope-alignment task, not
a feature removal, and it is more urgent than the money angle suggested. It does
**not** require deciding the cancellation semantics first: stopping a dangerous
writer and choosing what cancellation should mean are separate, and the latter
stays open (see the 2026-09-25 entry). Retirement needs its own approval and is
not performed by this entry.

---

## Open Questions — recorded, deliberately not acted on

### [2026-11-30] — Slice 3 prerequisite: bound the credential list and issue on the server

**Status:** open, not built. Must be settled before Slice 3 wires issue, list or revoke.
`list_entry_agent_credentials` returns every grant for the issuer and deal, revoked rows
included, with no limit, and `manage-entry-agent-credential` / `issue_entry_agent_credential`
have no per-deal rate limit on issue. The counterpart's private client refuses any body over
256 KiB (T310), so an issuer with enough history would make the list fail legitimately, and
the list is how an issue whose outcome is unknown gets checked. Proposed: return active
grants only, or the newest N with a count of the rest, and cap or rate-limit issue per deal,
so the client cap can only be hit by a fault (T309 §7).

### [2026-09-27] — What trust means here, and what "Client email" is for

**Status**: a design conversation, not a decision to implement anything. Two
concrete things came out of it and are recorded below; nothing else should be
built from this entry without a separate, later decision.

**The core reframe**: if payment management is abandoned entirely (money
already moves outside TrustFlow — see the Stripe Connect entry below), what is
left is exactly one thing: a tamper-evident record of what a pseudonymous
identifier — an email address, nothing more — has agreed to and done in the
past, independent of the real person's name, age, or relationship to anyone.
That is not a missing feature; per Roadmap.md's own mission statement, it is
the whole point. The email address is the unit trust accumulates on, which is
also why a party has a live incentive to keep reusing the same one rather than
treating each transaction as truly disposable — the disposable *account
overhead* (no password, no signup) and the non-disposable *identity underneath
it* are deliberately different things.

**Identity succession — possible to record, impossible to detect.** The same
identifier can end up controlled by a different real person over time (the
inbox is sold, handed off, or compromised) — structurally the same problem as
a game account being sold, a business's 屋号 changing hands, or a verified
X/YouTube account changing who is actually posting. Two honest conclusions,
not to be conflated:

- A **voluntary, disclosed** succession is cheap to support if ever wanted: one
  new party-writable event (e.g. `identity.succeeded`), the outgoing holder
  attesting "as of time T, this identifier passes to someone else." Same
  shape as every other event in this system.
- A **silent** takeover cannot be detected from here, and no system anywhere
  reliably solves this (verified social accounts get sold and hijacked
  constantly). The honest response is not detection — it's not pretending the
  problem is solved, and making honest disclosure the easy path rather than
  building surveillance to catch the dishonest one.

**Abuse potential, assessed and currently low.** Could this be used to lend a
false air of legitimacy to a bad-faith recruitment (the pattern known in Japan
as 闇バイト)? The core mechanism is actually poorly suited to it — an
append-only, tamper-evident record is close to the opposite of what that kind
of coordination wants, which is deniability. The more realistic risk is the
platform's trust *signal* being used as a legitimacy prop for a pitch whose
real instructions live elsewhere, off-platform entirely — but that is a
generic risk shared by every reputation system (Upwork, LinkedIn, a bank's
"verified" badge included), not something content moderation would catch, and
not something the current BYOC-only, single-operator, no-stranger-discovery
shape of the product actually exposes yet. Worth real design attention only if
this ever opens to strangers finding each other.

**"Client email" (`invited_hirer_email`) stays required, not made optional.**
It was tempting to make it optional — nothing in the app uses it for delivery,
the link is copy-pasted through whatever channel regardless. But the field
earns its place a different way: asking for it up front is the natural first
step before starting real work anyway, and asking for it *deliberately* — a
human choosing to hand over the identifier that is about to become their
signature — is a stronger moment than a stranger picking whatever address
occurs to them at acceptance time with no prior commitment. Required stays
required. Revisit this if a real workflow shows up where the sender genuinely
cannot know who will open the link (e.g. a QR code posted somewhere, forwarded
through an unknown chain) — that shape does not exist yet.
_(Superseded on the trigger, 2026-11-18: that shape is a design question, not
something to wait for real users to show.)_

---

### [2026-09-29] — An agreement cannot be called off, and CANCELLED is unreachable

**Status**: partly decided on 2026-09-25, and **not implemented**.

**What was decided**: the question splits, and only the uncontested half is in
scope. Withdrawing an invitation that has **not** been accepted is a party
retracting an offer nobody has yet relied on, and it is the case that actually
occurs — a mistyped address, a client who never answers. That may be built.

**What remains undecided**: whether a party may void an agreement the other side
has **accepted**. Nothing below approves a design for that, and the reasoning
that follows is why it is still open.

**Not built yet.** Projecting a withdrawal into the contract state means
changing `derive_contract_state()`. The reason for the delay has changed: the
deploy backlog that originally blocked it is applied and both projects are
reachable, so what remains is simply that the work has not been done.

Three facts, each confirmed in code:

1. `AgreementView` — the screen every database-backed agreement uses — is never
   given a cancel action. Cancellation exists only on the legacy mock
   `ContractView`, reachable through the command-palette entries already
   labelled "(legacy)".
2. `log-event` accepts `contract.cancelled` from a party, but
   `derive_contract_state()` projects only `performance.asserted`,
   `performance.accepted` and `performance.rejected`. A cancellation event would
   be recorded and the contract's state would never move.
3. The only writer of `state = 'CANCELLED'` is `cancel-payment`, which nothing
   in `src/` calls. Meanwhile `contractStatus.js` carries a full presentation for
   `CANCELLED` — a label, terminal handling, a progress reading. **The product
   renders a state it can never enter.**

**The undecided question is not plumbing.** It is whether one party may
unilaterally void an agreement the other accepted. TrustFlow's whole stance is
that a party's assertion is not a fact, so "cancelled" asserted by one side sits
awkwardly beside `performance.asserted`, which is deliberately *not* treated as
"delivered". Plausible readings — a unilateral withdrawal before performance, a
request the other side must answer, or a mutual release needing both — produce
different evidence, not just different buttons.

Do not record that any of these is the chosen model. Do not wire a cancel button
before the semantics are decided, because the event it writes is permanent.

**Decided 2026-11-04 — the counterparty's 404 is the accepted answer, for now.**
**Superseded in part on 2026-11-08 — see the next entry. The 404 still stands;
"delete the draft" is no longer the intended answer to a wrong address.**
Kenji's instruction, given the first goal is a product he can use himself: if
withdrawal is costly to specify, a retracted offer may leave the counterparty
with the bare `not_found` that `validate-invite-token` already returns. So the
withdraw half stays unbuilt, and `owner_delete_unaccepted_draft` is the whole
answer to "I sent this to the wrong person".

What that accepts, stated so it can be revisited rather than rediscovered: a
counterparty who was sent a link, opened it, and had not yet accepted gets a
404 indistinguishable from a mistyped URL, and nothing anywhere records that an
offer was made. **Revisit when a real second party is confused by it** — which
is Next Priority #1, and is the first time this will be observed rather than
reasoned about.
_(Superseded on the trigger, 2026-11-18: this is observed with bot-driven
parties, not by waiting for a real second party.)_

**The question that made withdrawal expensive is still unanswered**, and is why
it was not simply built: the correct split is hard delete where nothing was
shared and withdrawal where a link went out, but the product cannot tell those
apart. `invite_token` exists from the moment the row is created — the row is
what the link lives on — and copying the link is client-side, so "was it sent"
is not knowable server-side. Answering that is the real prerequisite, not
choosing between withdrawal semantics.

**Decided in the same breath: the delete predicate is hardened anyway**
(`20261104204009_delete_requires_no_events.sql`, applied to both projects
2026-11-04). Not building withdrawal does
not make the hazard go away. `log-event` has no acceptance check and
`derive_contract_state()` does not move a contract out of `AWAITING_ACCEPTANCE`,
so an event-bearing deletable contract is reachable today; `events.contract_id`
is text with no foreign key and `delete on events` is revoked from
`authenticated`, so deleting such a contract leaves permanent undeletable
orphan rows. The predicate now also requires `not exists (select 1 from events
…)`. It changes nothing about which contracts are deletable today — all of them
have zero events — and makes that equivalence structural instead of a property
of which code paths happen to be called.

---

### [2026-11-08] — A wrong address is kept on the record, not deleted away

**Status**: direction decided by Kenji; the mechanism is designed and **not
built**. This narrows the 2026-09-29 entry above rather than reversing it.

Kenji, 09:28: *「直さないってのもあり、間違った記録として、再送とかね。記録が大事な
システムだから」* — records are what this system is for. The intended answer to an
invitation addressed to the wrong person is therefore **to keep the mistake and
append the re-send**, not to delete the agreement so that nothing records the
offer was ever made.

**So "`owner_delete_unaccepted_draft` is the whole answer to 'I sent this to the
wrong person'" is withdrawn as a statement of intent.** The policy itself is
unchanged and is still the right predicate for withdrawing a draft nobody has
responded to; what changes is that deleting is no longer described as the answer
to a wrong address, because it destroys the only trace of the mistake.

**What is true today, measured** (`docs/proposals/web-ux-waiting-and-wrong-email.md`,
2026-11-08, with file and line citations):

- `authenticated` holds **no UPDATE privilege on `contracts`**, on any column,
  and there is **no UPDATE policy**. Correcting the address is therefore not a
  UI change; it needs a new server-side writer.
- Nothing rotates `invite_token`. A link that reached the wrong person stays
  usable until it is used or the 72 hours run out.
- So keeping the agreement and stopping that link **now** are not both possible
  today. Waiting is a third path — the acceptance RPC refuses an expired token
  — but it does not stop the wrong person accepting in the meantime.
- Before acceptance nothing records the invitation at all: `createContract`
  writes no event, so in practice there is no mistake on the record to keep.
  (`contract.initiated` *is* accepted on an unaccepted agreement, so the gap is
  a missing caller rather than a missing destination — but appending one makes
  the contract undeletable, since the delete predicate requires no events.)

**The planned design, if a real case appears: option B2 of that proposal.** One
new Edge Function plus one `SECURITY DEFINER` RPC, modelled on
`reissue_guest_access`, which in a single transaction appends an `invite.resent`
event carrying the old and the new address as server-derived fields, corrects
`invited_hirer_email`, and rotates `invite_token` with a fresh 72-hour window —
so the mistake is permanent **and** the wrong link stops working. Conditions
that came out of review and are part of the design rather than footnotes to it:

- The row must be locked (`for update`) and owner / `AWAITING_ACCEPTANCE` /
  `invite_token_used_at is null` re-checked **under that lock**, because the
  acceptance RPC takes the same lock. A pre-check in the Edge Function races it.
- It must **not** copy the delete predicate's `not exists (… events …)` clause:
  an unaccepted agreement that already carries evidence is exactly the case B2
  has to serve.
- `freeze_accepted_terms` does not protect `invited_hirer_email` or
  `hirer_email`, so nothing in the database would stop a service-role writer
  rewriting who was invited on an **accepted** agreement — which would
  contradict the hashed `_invited_recipient` in that agreement's acceptance
  event. The state check above is what prevents it, and that is a property of
  this writer, not a database guarantee.
- The wrong address must not reach the new counterparty. The per-event payload
  allowlist is not sufficient on its own: `guest-contract-events` returns
  `acceptance_identity.invited_recipient` as a separate block outside that
  filter, so the projection and the export both have to be checked.

**Not scheduled.** The frequency is unmeasured — the invited-vs-claimed mismatch
holds on 723 of production's 859 accepted contracts, but all of that is QA data,
so the real rate is unknown. Build B2 the first time a real invitation goes to
the wrong person. _(Superseded on the trigger, 2026-11-18: whether B2 is needed
is a design call, made with bot-driven parties if evidence is wanted, not
deferred until a real mistake happens.)_ Until then the manual path is to leave the agreement alone and
send a new invitation; deleting the draft remains available for the case where
nothing was shared at all, and is simply no longer the recommended answer to a
wrong address.

**After acceptance this entry does not apply.** The counterparty's access is
replaced with `reissue-guest-access`, which records `access.reissued`, and the
divergence between the invited and the claimed address is already shown to the
owner by `AgreementView`'s mismatch banner. History is not rewritten either way.

---

### [2026-09-26] — What TrustFlow actually knows about the guest, and what it does not

**Status**: Facts about the current implementation, plus unresolved identity
questions. **No recovery mechanism has been chosen, and none is implemented.**
Nothing below approves a design.

#### 1. `hirer_email` is self-asserted

At invite acceptance, `validate-invite-token` format-validates the submitted
`hirer_email` and stores it. **Nothing proves the accepting party controls that
address.** The invitation was *sent* to `invited_hirer_email`, but the guest may
type any address when accepting — the two are recorded separately precisely
because they can differ.

The strongest accurate statement the current system supports is therefore:

> Someone possessing the invitation capability claimed email X and accepted
> agreement H at time T.

Do **not** describe this, in code, comments, UI copy or exported evidence, as:

> X accepted the agreement.

The evidence chain reflects this already: the guest actor is recorded as
`guest:<claimed email>`.

#### 2. Evidence viewing and protocol action are distinct authorities

These are two different capabilities and must stay separable:

| | Evidence viewing | Protocol action |
|---|---|---|
| Effect | Read-only, idempotent | Alters protocol position, appends attested evidence |
| Nature | Retrieval of an existing record | Creation of new record with legal weight |

**Recovering one must never automatically confer the other.** A mechanism that
restores the ability to read a historical record is not thereby a mechanism to
emit new assertions, acceptances or rejections on a live agreement.

#### 3. Later email verification must not rewrite the meaning of the acceptance

This is the subtlest point here and the easiest to lose.

If at some later time T2 a person proves control of `X@example.com` via OTP, the
system then knows one additional fact:

> At T2, an authenticated actor demonstrated control of X@example.com.

That is **not** proof that the same person possessed the invitation and accepted
the agreement at T1. Email control at T2 says nothing about who held a link at
T1. The two remain separate facts and must be recorded, displayed and reasoned
about separately.

Specifically, do not allow this reinterpretation to happen silently:

> *"the invite holder claimed X at T1"* → *"the verified owner of X performed the
> T1 acceptance"*

A future verification step may legitimately add a new attested fact. It may not
retroactively strengthen an existing one.

#### 4. Architectural facts discovered in the code

Observed while reviewing, recorded because they are currently implicit:

- The **event** read policy (`party_read_contract_events`) already recognises a
  JWT whose email matches `contracts.hirer_email`.
- The **contract** read policy (`parties_read_own_contracts`) relies on
  `hirer_user_id`, not on email.
- `contracts.hirer_user_id` exists and is referenced by that policy and by
  `_shared/partyAuth.ts`, but **nothing populates it**. It was renamed from
  `counterparty_id` in `20260921000000`.
- `log-event` resolves a JWT only against `earner_user_id`, so an authenticated
  user who merely matches `hirer_email` is **not** granted guest protocol-action
  authority.

Taken together, the architecture already contains a **partial separation between
durable identity binding, evidence reading, and protocol action authority**.
That separation is currently incidental rather than designed, which is why it is
written down here — a future change could erase it without anyone noticing.

`hirer_user_id` is an existing architectural affordance found in the code. It is
**not** an approved recovery mechanism.

#### 5. Unresolved product and security questions

- Whether later verified control of a self-asserted email is sufficient to grant
  durable read-only access to historical records associated with that claimed
  email.
- Whether guest recovery should notify the agreement owner.
- Whether future invite acceptance should verify email ownership at acceptance
  time. This would materially strengthen actor attribution, at the cost of
  adding a step to the acceptance screen, and is a larger question than recovery
  itself.
- Whether losing access to the original email address should have any fallback.
- Custom SMTP remains a prerequisite for dependable OTP-based recovery; the
  built-in mailer caps sends at a few per hour.

---


### [2026-09-26] — Performance that unfolds across several real-world steps

**Status**: Recorded for later inspection. **No implementation. No schema,
vocabulary, or UI change was made from this.**

**The case**: the first real TrustFlow transaction is a professional certified
translation. It is not obviously a single "digital file delivered → customer
accepts" exchange. Depending on the deal it may involve preparing the certified
translation, delivering a digital version, certification/stamp/seal
requirements, preparing a physical certified copy, how the source document is
treated or attached, physical shipment, and eventual physical receipt.

**Do not encode those particular steps.** They are transaction-specific. The
general question they raise is:

> What happens when an agreement has several promised outcomes, and the
> transaction cannot honestly be described by one instantaneous
> "Mark as delivered"?

The performer may be able to say truthfully *"the certified PDF is ready and
sent"* while being unable to say truthfully *"everything promised is complete"*.
Later they may truthfully say *"the package has shipped"* — which is not the
same fact as the customer having received it.

**Why this is an Evidence Core question, not a features question.** The steps
above are different KINDS of evidence, and the existing distinction must not be
collapsed into a single stronger claim than the evidence supports:

| Statement | Kind |
|---|---|
| Performer: "I shipped it." | party assertion |
| Receiver: "I received it." | counterparty statement |
| Carrier API: "Delivered 14:32." | external/system observation |
| "The translation is correct and complete." | world fact TrustFlow cannot establish |

**The question to answer when we return** — by inspecting the implementation as
it exists at that time, not from this note:

> Can the `performance.asserted → accepted/rejected` model represent this
> naturally without making the product cumbersome?

Do not assume the answer is no. Any of these may turn out to be sufficient:
clear enough agreement terms; repeated assertions; a small vocabulary change;
lightweight deliverables or checkpoints; a genuinely justified commitment
concept; or a separate mechanism for external observations.

**Do not pre-emptively build**: a Commitment table, a deliverables framework,
milestones, workflow builders, shipment tracking, project management, a
generalised state machine, or an Exchange Socket. This is evidence for a future
design decision, not a specification.

**The method this illustrates**, and which should govern how TrustFlow evolves:

> real transaction → real friction → inspect the existing model → decide whether
> the friction is specific or general → make the smallest justified
> generalisation

_(Superseded in part, 2026-11-18: the "real transaction" in this method may be,
and for the first deal is, a bot simulation. It is not a reason to wait for real
deals or to defer design. The rest — inspect the existing model, generalise only
as far as justified — stands.)_

The certified-translation job is simply the first concrete case showing that
real-world performance may unfold across several events rather than one digital
delivery.

---

## Decision Log

### [2026-11-05] — The reputation and escrow layer is removed, not deferred

**Decision**: the legacy local contract flow and the reputation surface built
on it leave the product. That is: the mock marketplace, `ContractStep1-5` and
`handleNextStep`, points and staking, the tier gates, blind rating, `WalletView`
and the Trust Passport (`ProfileModal`). What stays is the evidence path and
nothing else — contracts home → agreement → record of agreement → signed-record
export → guest evidence view.

**Why now, and why removal rather than deferral.** The first goal is whether the
owner can actually use this; everything else is downstream of that. Three things
made deferral the wrong shape:

1. **It was not idle code, it was asserting things.** The header avatar rendered
   `USER_PROFILE.name[0]` — a hardcoded fixture, "Felix", from the 2026-02
   marketplace prototype (`34f9b9f`) — on every screen including a guest's
   record of agreement, so the app named the wrong account in a product whose
   only claim is recording who did what. `ProfileModal.jsx:10` fires a toast
   saying "Trust Passport downloaded as PDF" and downloads nothing. The modal
   clamps the displayed trust score with `Math.max(70, …)`, so it is
   structurally incapable of showing a low one. A screen that cannot express a
   bad result is not a deferred feature; it is a claim.

2. **The numbers behind it are not evidence and never were.** `runtimeState.js`
   says so itself of the eight `uiProfile` counters: "mock Trust Ladder
   counters, not evidence of anything". They are written by
   `ContractView.jsx:141` (staking) and `:188` (blind rating) — the legacy flow
   — and are derived from the event chain nowhere. Keeping the passport while
   removing the flow would leave a screen of numbers nothing writes.

3. **The seam is not where the feature names are.** Writers, readers and the
   `CLOUD_SAFE_SHAPE` sync cross every "feature" boundary, which is why the
   removal is sequenced entry-first (see `HANDOFF.md`) rather than
   feature-by-feature.

**What is deliberately preserved here, because the code will not be.** If a
reputation layer is ever built again, start from these rather than from the
removed code:

- **Non-redeemability is binding, not a preference.** Redeemable points trigger
  前払式支払手段 registration. See the 2026-05-27 entry below; that constraint
  survives this removal.
- **The unit trust accumulates on is an email address**, not an account — see
  the 2026-09-27 open question. A guest has no `auth.users` row and the address
  is self-claimed, so any future score is a score about an identifier, not a
  person.
- **A score must be derivable from the event chain, or it must not be shown.**
  The failure recorded above was not that the numbers were small or fake; it
  was that the screen presented numbers whose provenance was a local counter as
  though they were findings. Anything rebuilt has to answer "which events is
  this computed from" before it renders.
- **`trustpoints_ledger` is written by the server, not by `src/`.** The older
  status line below said only that nothing in `src/` writes it, which is true
  and misleading: `capture-payment/index.ts:172,183` and
  `cancel-payment/index.ts:128` insert into it, and `evidence-core.spec.js:96`
  calls `capture-payment` directly. So the points ledger has a live server-side
  writer with no UI in front of it, and removing the UI layer does not retire
  it. The table is not dropped by this decision — DB changes are a separate
  approval — but what the backend still does must be decided separately from
  what the screens do.
- **`PaymentModal` is already dead code**: `setIsPaymentModalOpen(true)` appears
  nowhere in `src/`, only the close path and the render. It goes with the rest,
  but it was never reachable.

**What this does not decide**: whether `uiProfile`'s eight fields stay in
`CLOUD_SAFE_SHAPE` and the `runtime_snapshots` table. That touches the database
and needs its own approval.

**Follow-through, later the same day — the client half only.** `CLOUD_SAFE_SHAPE`
no longer declares `uiProfile` or `step`, and the six states that had lost
their last writer are out of `App.jsx` (`uiProfile`, `internalProfile`,
`acceptanceProtocol`, `badActorFlags`, `contractHistory`, `step`). The shape is
flat now, and `runtimeState.js`'s per-leaf descent is kept anyway — a top-level
allowlist is the defect that file exists for, so `filterToShape` is exported
and the depth tests declare their own shape. **The database is untouched**:
existing rows keep the old keys and are filtered on read, exactly as
pre-allowlist rows already were, and whether to delete them is still the open
approval above.

Two claims this layer left behind on screens were also corrected, because a
removed feature that is still being promised is worse than one still shipping:
`InviteView`'s cards offered the counterparty a Trust Passport that "builds"
with every contract, records "you own permanently", and an agreement "locked
before any money moves" — and the footer offered an account to save the
passport. A guest gets a link, not an account, and TrustFlow does not hold
money. The copy now states what acceptance does. This is the same failure as
the Felix avatar in point 1: the screen was asserting, not idling.

---

### [2026-09-29] — An export is built from rows that can be re-verified

**Invariant**: an evidence export is always built from the raw `events` rows, never
from the shaped view a screen is rendering. A document built from shaped events
would recompute each payload hash over a payload the UI had already filtered or
truncated, and report every untouched event as tampered with. **An evidence
export that falsely cries tampering is worse than no export at all.**

**Context**: `downloadAuditTrail()` has existed since early on but was reachable
only from the legacy five-step mock flow — `DisputeModal` and `ContractStep5`.
No database-backed agreement could produce one, so the single artefact TrustFlow
promises — a self-contained record a third party can verify without us — was not
obtainable by anyone actually using the product. `AgreementView` now offers it.

**Consequences future work must not undo**:

- The handler re-fetches with `fetchContractEvents()` rather than exporting
  `agreement.events`, which has been through `shapeOwnerEvents` and carries no
  hashes and reduced payloads. Wiring the export to the screen's own array is
  the obvious-looking change and is the one that breaks it.
- An empty result raises instead of producing a document. A record with nothing
  in it still looks like a signed record.
- **Only the owning account is offered the export.** A guest has no `auth.users`
  row, so RLS returns them nothing from `events`; their trail arrives already
  shaped from `guest-contract-events`. Offering them a button would produce
  either an empty document or an unverifiable one.

**Resolved 2026-09-25**: the guest now has an export. It is a different
document, not a widened version of this one — see "Two records, two things they
can claim".

---

### [2026-09-28] — Acceptance and its evidence commit together

**Invariant**: TrustFlow never records that an agreement was accepted unless the
authoritative acceptance evidence for that exact agreement — the canonical v4
event carrying the agreement snapshot, the invited recipient, the claimed
identity and the authentication method — was durably written in the same
database transaction. Neither can exist without the other.

**Context**: accepting an invitation was two independent requests.
`validate-invite-token` consumed the one-time invite and moved the contract to
`TERMS_ACCEPTED`; the browser then called `log-event` to write
`dod.consent_recorded`. Anything failing in between — a dropped connection, a
closed tab, a rejected CORS preflight — left a contract that was accepted with
no record of what had been accepted. That was tolerable while the acceptance
event added little the contract row did not already hold. It stopped being
tolerable on 2026-09-27, when the acceptance event became the only place the
agreed deal is preserved: its absence is now the absence of the evidence, not of
a log line.

**Where the boundary was drawn**: the transaction covers the invite validity
check, the single-use consumption, the state transition, the claimed identity,
the guest access credential, and the acceptance event with its snapshot, hashes
and chain link. The guest credential is inside it for free — it is a column on
the same row — but the load-bearing pair is the accepted state and the evidence.

**Why a SQL function and not SQL-side hashing**: the event hash is computed in
Deno over the canonical defined once in `_shared/eventCanonical.ts`.
Recomputing it in plpgsql would create a second implementation of that
canonical, which is exactly the drift that produced this project's one
production bug. So the hash stays in one place and the database is given only
the job it is uniquely good at — committing several writes or none.
`invite_acceptance_context()` reads the terms, the chain tip and an opaque row
version; the Edge Function builds and hashes; `accept_invitation()` re-checks
all three under a row lock and commits.

**Consequences that future work must not undo**:

- **`dod.consent_recorded` is no longer writable by a party.** `log-event`
  refuses it with `type_is_server_recorded`. A guest who could append a second
  acceptance could record a snapshot taken at a different moment, leaving two
  records and no rule for which is the agreement. Existing rows are untouched
  and verify exactly as before.
- **The client must never regain a second call on this path.** Correctness may
  not depend on the browser completing a follow-up request; a test asserts that
  nothing reaches `log-event` during acceptance.
- **The row lock is what makes concurrency safe.** `select … for update` in
  `accept_invitation` serializes concurrent accepts of one invitation. The
  previous conditional update guarded the contract row but not the event, so two
  racing accepts could each have gone on to append their own acceptance.
- **Evidence must not come to depend on the transaction succeeding quietly.**
  A refused acceptance returns a status before anything is written; a failed one
  raises and rolls back. There is no ordering that writes one half.

**Known limit, not fixed here**: a client that loses the response to a
successful acceptance cannot retry. The invitation is spent, so the retry gets
`already_used`, and the guest access credential issued to the first attempt is
lost with the response. Re-issuing it on demand would let anyone holding the
invite token mint a credential, so it is a recovery problem rather than an
atomicity one, and guest recovery remains unaddressed.

---

### [2026-09-27] — Three things an agreement record holds, kept apart

**Decision**: An acceptance binds a deterministic **agreement snapshot**, not
just the completion criteria. The snapshot, the **acceptance evidence** and the
**mutable protocol state** are three separate things and must not be merged.

**Context**: Until canonical v3, `dod_hash` was the only agreement reference an
event carried. It covers `dod` and nothing else, so TrustFlow could prove which
completion criteria an acceptance referred to while being unable to detect a
later change to the price, the deadline or which side performs. For a product
whose whole claim is transaction evidence, that is a defect in the core, not a
missing feature.

**The distinction**, now authoritative in code:

1. **Agreement snapshot** — *what was agreed*. Built by
   `buildAgreementSnapshot()` in `supabase/functions/_shared/eventCanonical.ts`
   from server-trusted contract data: `project_name`, `dod`, `amount`,
   `currency`, `deadline`, `performed_by`, `offered_by`, plus its own
   `snapshot_version`. The test for membership is semantic, not structural:
   *would a reasonable participant say they agreed to a different deal if this
   field differed?* Database ids, protocol `state`, tokens, internal timestamps
   and Stripe columns all fail that test and are excluded — binding them would
   make an ordinary state transition look like a changed agreement.
2. **Acceptance evidence** — *who accepted, with what authority, and what they
   claimed*. Recorded in the acceptance event's payload as `_invited_recipient`
   (who the invitation was addressed to), `_claimed_identity` (the address the
   accepting party gave), `_claimed_identity_verified` (always `false` today)
   and `_auth_method` (`invite_capability` for a guest). These are deliberately
   separate fields: an invitation can legitimately be forwarded, the divergence
   is itself evidence, and neither address has ever been verified.
3. **Mutable protocol state** — *where the transaction currently is*. Lives on
   the `contracts` row and must keep changing. It is not evidence of anything
   that was agreed.

**Canonical v4** adds `agreement_hash` to the hashed event. Versions are
permanent: a v1, v2 or v3 row is verified forever under the rules that created
it, and the arrival of v4 does not reinterpret it. `bindsWholeAgreement()` and
the `binds_whole_agreement` flag in the guest trail and the audit export say
which rows bind the whole deal and which bind only the criteria, so a reader is
never left assuming the newer rule applied throughout.

**The snapshot is embedded as well as hashed.** A hash proves that content
matches; it cannot reproduce content that has since changed. The acceptance
event therefore carries the snapshot itself, which is what lets TrustFlow *show*
the accepted terms years later without consulting the contract row.

**Two independent protections, not one.** The evidence stands on its own. The
`contracts_freeze_accepted_terms` trigger, added alongside it, refuses a change
to an agreed term once the contract is past `DRAFTING`/`AWAITING_ACCEPTANCE`,
including from a privileged role. It is defence in depth, deliberately
term-specific so that protocol state can still move. **Do not let a future
change make the evidence depend on that trigger** — a mutation that somehow
occurs must leave the historical record intact and detectable, which is why
`guest-contract-events` reports `terms_changed_since_acceptance` by re-deriving
the snapshot from the current row rather than by trusting it.

**The server owns its own namespace.** `log-event` strips underscore-prefixed
keys from any client-supplied payload. Everything under one is a fact TrustFlow
derived; a caller could never forge `agreement_hash`, but without this it could
leave a reader looking at terms nobody agreed to.

**Known gap, not fixed here**: the acceptance *evidence* is a second write. The
browser calls `validate-invite-token` (which consumes the invitation and moves
the contract to `TERMS_ACCEPTED`) and then calls `log-event` to record
`dod.consent_recorded`. If the second call fails, the contract is accepted with
no acceptance event, and therefore no agreement snapshot — the UI warns the
user, but the evidence is simply absent. Making acceptance and its record a
single server-side act is the obvious repair and has not been done.

---

### [2026-09-25] — Two records, two things they can claim

**Decision**: both parties can export the record, and they are given **different
documents**. The owner gets the self-contained, re-verifiable audit trail
(`auditExport.js`). The counterparty gets a **server-verified record**
(`guestRecordExport.js`) that reports what TrustFlow checked and does not invite
the reader to recompute anything.

**Context**: the guest is the party who most needs the record and was the only
one unable to obtain it. The obvious repair — hand them the same document — is
the one that breaks: a guest has no `auth.users` row, so their trail arrives
from `guest-contract-events` with every payload allowlist-filtered. A document
instructing its reader to recompute each hash would mismatch on **every
untouched event**, and an export that falsely cries tampering is worse than no
export at all.

**Updated 2026-11-06.** The response later gained a `canonical` block per
event — every input that event's hash was taken over — so the guest's document
*is* recomputable after all, for the event hashes and the chain. The exception
is the one that drove the original decision: `payload_hash` is a single digest
over the whole payload, and the guest is shown part of it, so that one value
cannot be reproduced and the document says so rather than inviting a check
that would fail. Three places still described the old state until Codex found
them; what makes the distinction load-bearing is that it is the difference
between "you must trust us" and "trust us about one field".

**The alternative considered and rejected**: widening what the guest may see so
their document could be re-verified like the owner's. Rejected for now because
it moves an access-control boundary that exists deliberately, to solve a problem
that does not require moving it.

**What makes the guest document honest**:

- It is named `trustflow_counterparty_record`, never `trustflow_audit_trail`, so
  the two cannot be confused by a reader or by a future code path.
- The verdicts are the server's, carried through untouched. The client only
  names the *reason* for a verdict from the same per-event results.
- It states in the document that its results **cannot be reproduced from the
  file**, and why. The absence of verification instructions is not a statement a
  reader will notice.
- `truncated` is surfaced: if the record was cut short, the absence of an event
  means nothing.
- A record with no events raises instead of producing a document, exactly as the
  owner's export does.
- A chain with nothing server-attested reports `NOT_SERVER_ATTESTED`, not
  "unverified" — there was never an attestation to check, which is a different
  statement. (Superseded 2026-11-18: "server-attested" meant hash format v2 or
  later, not a proven writer; document 2.0 calls the state
  `NO_EVENTS_FORMAT_V2_OR_LATER`.)

**Consequences future work must not undo**: do not converge these two documents.
The damaging regression is not a missing button, it is a guest handed the
owner's document — one that would cry tampering on an intact record.

---


### [2026-05-27] — Payment rail: Stripe Connect (no internal payment token)

**Status: decided, not built.** Nothing in the live flow opens `PaymentModal`,
`VITE_STRIPE_PUBLISHABLE_KEY` is unset, and money moves outside TrustFlow. The
three payment Edge Functions are deployed but unreachable from the app. This
decision is not reversed — it is what should be implemented when payment is
wired — and `SETTLED` being unreachable is a direct consequence of it being
unbuilt.

**A marker for whenever this is picked back up (2026-09-27):** every security
posture built so far — the email mismatch surfaced rather than blocked,
identity succession left disclosable rather than preventable, payment left as
an unverified party assertion — shares one shape: *record, don't gatekeep*,
because TrustFlow has neither the authority nor the information to gatekeep
honestly. That shape is only correct as long as nothing is actually held.
Wiring Stripe Connect is the one place it must be abandoned on purpose: real
escrow means blocking and holding in the moment, not attesting after the fact.
Treat that as a genuinely different category of engineering from everything
built so far, not an extension of it — the day this is built is the day the
"record, don't block" posture gets its one deliberate exception.

**Decision**: All contract payments flow through Stripe Connect. TrustFlow never holds funds. The platform account holds payments and transfers to Earner's Connected Account on DoD confirmation.

**Context**: Internal payment token ("deposit PTS and exchange for cash") would require 資金移動業 or 前払式支払手段 registration under Japanese payment law. Stripe is already a licensed 資金移動業 operator.

**Alternatives considered**:

- Stripe manual capture — rejected: 7-day auth hold limit makes it unsuitable for long contracts
- Immediate capture + platform balance — selected: funds sit in Stripe platform account; Transfer issued at completion. No hold expiry.
- Internal escrow token — rejected: regulatory registration required

**Consequences**:

- `supabase/functions/create-payment-intent` must be deployed before payment flows work
- `VITE_STRIPE_PUBLISHABLE_KEY` must be set in `.env`
- Contract amounts are in JPY integers (Stripe uses smallest currency unit = 円 = no subunit)

---

### [2026-05-27] — Reputation layer: TrustPoints (non-redeemable)

**Status: superseded 2026-11-05 — the layer is being removed from the product.**
See the 2026-11-05 entry at the top of this log. `src/lib/trustpoints.js`,
`WalletView` and `ProfileModal` operated on local mock profile state; the
`trustpoints_ledger` table exists in migrations but nothing in `src/` ever wrote
to it. **Non-redeemability stands and is binding if a reputation layer is ever
wired again** — it is a regulatory constraint, not a feature preference, and it
outlives the code below.

**Decision**: TrustPoints are a non-redeemable reputation score. They cannot be converted to cash or fiat equivalents. Earned through good behavior; spent on platform benefits (fee discounts, priority arbitration).

**Context**: Redeemable points would trigger 前払式支払手段 registration. Non-redeemable system (like airline miles) has no such requirement as long as points cannot be exchanged for legal tender.

**Alternatives considered**:

- Redeemable PTS — rejected: regulatory overhead
- Pure Trust Score (no spend mechanic) — deferred; spend mechanic adds a loop that makes score meaningful

**Consequences**:

- TrustPoints logic in `src/lib/trustpoints.js`
- Ledger persisted in Supabase `trustpoints_ledger` table (append-only)
- WalletView now shows Trust Passport (TrustPoints + Trust Score + badges) instead of fiat wallet

---

### [2026-05-27] — Counterparty onboarding: asymmetric guest model (Type 2)

**Status: partly implemented, partly superseded. Read these corrections before
the decision below.**

- **Implemented**: the counterparty needs no account; a one-time invite token
  with an expiry is consumed inside the acceptance transaction; the identity
  anchor is an email address. But that address is **self-asserted and never
  verified** — the guest-identity note under Open Questions is authoritative on
  exactly what the system may and may not claim from it.
- **"Hirer has no dispute rights in-app" no longer describes the product, and
  the offsets named for it never existed.** The counterparty reads the full
  evidence trail (`GuestEvidenceView` / `guest-contract-events`) and exports
  their own record (see the 2026-09-25 entry). When they are the receiver they
  may also record `performance.accepted` / `performance.rejected`; `log-event`'s
  role check is what grants that, and a rejection is recorded disagreement, not
  an adjudicated dispute. There is no timeout auto-refund and no escrow, because
  no money flows. **Whether a formal dispute mechanism should exist at all is
  OPEN and undesigned.**
- Stripe card data as a secondary identity does not exist; that path is unwired.
- The upgrade path — prior contracts attributed to an account created later — is
  **not implemented**. `contracts.hirer_user_id` exists and nothing populates it,
  and it is explicitly not an approved recovery mechanism.

**Decision**: The invited counterparty (Hirer) does not need a TrustFlow account. They participate via a one-time invite link: review DoD → enter email → pay via Stripe. Email address is the identity anchor.

**Context**: Requiring the Hirer to register creates friction that kills adoption. The DocuSign/HoneyBook/Bonsai pattern proves "sign/pay without account" is legally and practically accepted. The core guarantee (Stripe escrow + DoD hash) does not require both parties to be registered users.

**Trade-offs accepted**:

- Hirer earns no TrustPoints (no reputation stake) — offset by financial stake in escrow
- Hirer has no dispute rights in-app — offset by timeout auto-refund and email token access to a confirmation page
- Hirer identity is email only — offset by Stripe card data (real name / billing address) as secondary identity

**Upgrade path**: If Hirer creates a TrustFlow account later (or on next contract), all prior contracts linked by email are attributed to that account.

**Alternatives considered**:

- Full registration required for both parties — rejected: adoption barrier too high for counterparty
- Guest checkout (card only, no email) — rejected: no DoD confirmation path, no audit record, TrustFlow's core value proposition disappears

**Consequences**:

- `contracts` table needs `hirer_email` and `invite_token` (one-time, 72h expiry) fields
- Invite token must be invalidated after first use
- DoD acceptance confirmation email must be sent to Hirer's email on payment (timestamped, DoD hash included)
- Guest Hirer needs an email-token-gated confirmation page to approve DoD or trigger dispute

---

### [2026-05-27] — Threat model: guest Hirer flows

**Status: the baseline stands; three parts have since been settled by fact.**

- **T2 ("Edge Function called directly", marked ❓ Verify) was verified, and
  failed.** `send-acceptance-email` and `timestamp-event` were public and
  unauthenticated; both were deleted from Supabase on 2026-09-26. `verify_jwt` is
  on for every remaining function. Being unreachable from `src/` protects
  nothing: an Edge Function is a public HTTPS endpoint and the anon key ships in
  the bundle.
- **T1 (invite reuse) is implemented, and more strongly than written here.** The
  invitation is consumed inside `accept_invitation()` under a row lock, so
  concurrent accepts serialise.
- **H1, H2, E1 and every auto-capture / auto-refund mitigation presuppose escrow
  that is not wired.** None of them is implemented and none can be while money
  moves outside TrustFlow. Do not read "❌ MVP required" as a live to-do list.
- The **"cancel + new contract" scope-change policy** has no cancel half: there
  is no reachable cancellation. In practice an agreed term cannot change at all
  once accepted — `contracts_freeze_accepted_terms` refuses it — so a change
  means a new agreement while the old one stays open.

**Decision**: Document accepted risks, required mitigations, and deferred items for the guest Hirer architecture. This is the binding security baseline for all Type 2 implementation.

**Threats and mitigations:**

| ID  | Threat                          | Actor     | Severity  | Mitigation                                                                                     | Status          |
| --- | ------------------------------- | --------- | --------- | ---------------------------------------------------------------------------------------------- | --------------- |
| H1  | Chargeback after delivery       | Hirer     | 🔴 High   | DoD acceptance email (timestamped + DoD hash) sent on payment; used as Stripe Dispute evidence | ❌ MVP required |
| H2  | Deliberate DoD non-confirmation | Hirer     | 🔴 High   | Timeout auto-capture: N days after Earner's delivery declaration → auto-release to Earner      | ❌ MVP required |
| H3  | Retroactive scope expansion     | Hirer     | 🟡 Medium | DoD hash is immutable; additional scope = new contract                                         | ✅ Design       |
| H4  | Disposable email + chargeback   | Hirer     | 🟡 Medium | Stripe card data is real identity; disposable domain blocklist as secondary filter             | ⚠️ Partial      |
| T1  | Invite URL reuse / interception | 3rd party | 🔴 High   | Invite token is one-time + 72h expiry; used_at recorded in DB                                  | ❌ MVP required |
| T2  | Edge Function called directly   | 3rd party | 🟡 Medium | All Edge Functions require Supabase Auth; unauthenticated requests → 401                       | ❓ Verify       |
| T3  | URL parameter tampering         | 3rd party | 🟢 Low    | Amount/DoD sanitized in App.jsx BYOC parsing                                                   | ✅ Implemented  |
| E1  | Earner ghost after payment      | Earner    | 🟢 Low    | Escrow: Earner cannot receive funds until DoD confirmed or timeout                             | ✅ Design       |
| E2  | Fraudulent quality claim        | Earner    | 🟡 Medium | DoD granularity guidance in UI (acceptance criteria templates)                                 | ⚠️ UX task      |
| E3  | TrustPoints self-dealing        | Earner    | 🟢 Low    | Real Stripe payment required (fee cost) makes self-dealing economically irrational             | ✅ Design       |

**DoD scope change policy (MVP)**: Changes handled as cancel + new contract. Amendment flow deferred to Phase 4.

**Stripe fee burden policy (MVP)**: Fees absorbed by Earner (deducted from transfer amount). Must be disclosed in PaymentModal and invite page before Hirer pays.

**Delivery deadline**: ContractStep1 must include a required `deadline` field. This is the trigger reference for timeout auto-refund (deadline + grace period).

**Deferred**:

- Disposable email domain blocklist
- Earner Stripe Connect KYC state check before contract creation
- Multi-milestone guest payment flows
- Guest Hirer in-app chat (replaced by email notifications for MVP)

---

### [2026-03-14] — Timestamp integrity: Supabase Edge Function + RFC 3161 TSA

**Status (2026-11-09): superseded by removal, and both halves are now gone from
the repository.** `timestamp-event` was deleted from Supabase on 2026-09-26 — a
public, unauthenticated endpoint that nothing in `src/` called — and its client,
`src/lib/tsa.js`, was removed in Task 17 once nothing imported it. The
function's own source went in Task 20. **Neither path exists any more**, and
`scripts/smoke-production.mjs` asserts the slug stays 404 on every release.

**There is no external timestamping today**, and no decision has been taken to
restore it. The reasoning below still governs *how* it would have to be done if
it returns (server-side; never browser → TSA), and the paths it names are
historical. The consequence that matters now: with no external notary, the
operator is inside the trust boundary. `events.tsa_token` remains a nullable
column and any historical value in it is preserved; the exported
`tsa_token_present` is a boolean, so a row with no token exports `false`, which
means "no token is recorded" and not that one was never obtained.

**Decision**: Contract lifecycle events timestamped via the `timestamp-event` Supabase Edge Function, which calls an RFC 3161-compliant TSA (FreeTSA.org) server-side. Clients must never call the TSA directly.

**Context**: Core protocol requirement — the event log must be tamper-evident and verifiable by third parties without trusting TrustFlow servers. Direct browser → TSA calls are blocked by CORS in production environments. The Edge Function acts as a transparent proxy: it receives `{ hashHex }` from the client, forwards the DER-encoded TimeStampReq to FreeTSA, and returns the base64 token.

**Implementation (2026-05-28, both files since deleted — see Status above)**:
- `supabase/functions/timestamp-event/index.ts` — proxy function deployed to Supabase (Mumbai). Un-deployed 2026-09-26, source deleted in Task 20.
- `src/lib/tsa.js` — `requestTimestamp()` called the Edge Function first, falling back to a direct freetsa.org call in dev. Removed in Task 17.

**Alternatives considered**:

- Client-side timestamps — rejected; trivially forgeable
- DB `created_at` only — rejected; mutable by DB admin, not independently verifiable
- Direct browser → freetsa.org — rejected; CORS-blocked in production browsers
- On-chain timestamping — deferred to Phase 4+ (cost and complexity unjustified at prototype stage)

**Consequences (historical)**: while it existed, all contract events went through the Edge Function and `src/lib/tsa.js` selected the path. Neither is present now, so **there is no current writer that obtains or stores a token** — no new event can carry one. That is a statement about writers, not about history: `events.tsa_token` is a nullable column, any value written while the proxy existed is preserved untouched, and this entry does not assert that every historical row is empty. The exported `tsa_token_present` is a boolean, so a row with no token exports `false`, meaning "no token is recorded on this event" and not that one was never obtained.

---

---

### [2026-03-06] — State management: App.jsx + custom hooks

**Status: still the decision, and now at its limit.** `src/App.jsx` is ~1,740
lines with two hooks extracted. Decomposing it is on the priority list in
`HANDOFF.md`; no external state library has become necessary.

**Decision**: All state centralized in `src/App.jsx`; logic exceeding ~50 lines extracted into custom hooks in `src/hooks/`. No external state library.

**Context**: Prototype-phase solo dev project. External libraries add a dependency with no benefit at current scale (<10 stores).

**Alternatives considered**:

- Zustand — rejected because it adds a dependency without solving any current problem
- Redux — rejected because overhead is unjustifiable for a prototype

**Consequences**: Simple and auditable now. If state grows beyond ~10 stores, migrate to Zustand.

---

### [2026-03-06] — Modal system: single ModalDialog component

**Decision**: All modal dialogs rendered through `src/components/ui/ModalDialog.jsx`. No ad-hoc modal markup anywhere else.

**Context**: Early development saw z-index stacking conflicts from inline modal markup. Centralizing ensures consistent backdrop, animation, and keyboard behavior.

**Alternatives considered**:

- Inline ad-hoc modal markup — rejected; caused z-index conflicts in early development
- React portals per component — rejected; harder to audit and test

**Consequences**: All modal content must flow through ModalDialog. New modal UI belongs in `src/components/modals/`.

---

_Add new decisions above this line, newest first._

Row 11 GO — Kenji sign-off 2026-12-05 9:36 PM ET (Run 1 C4e closed, logs aged out 0 rows, local dirs deleted).
