# Row 12 Plan — Counterpart Delegated Read, Append, Revoke & Guest Evidence

**Status:** **Spec FROZEN (R12-0 complete, 2026-12-05).** Plan reviewed GO by Codex T305 (`83731cd`); all 6 open decisions (`OD-1`..`OD-6`) resolved by Kenji (2026-12-05 5:07 PM ET, 「Row 12の6点、おすすめで行くわ」, recorded in `Decisions.md`). **Local work only — hosted E2E migrations/deploys remain gated on Row 11 sign-off and separate Kenji 🔑 OKs.**

**Schedule entry (`docs/schedule.md` Row 12):**
> Counterpart delegated read/append/revoke and guest evidence; correctly handle v1 provenance labels and grant/invite generation boundaries. Depends 5, 10–11.

**Normative sources:** `docs/entry-contract.md`, `Decisions.md` (2026-11-19 grant retention & v5 preimage; 2026-11-22/24 guest v2 & owner read/append; 2026-12-04 Row 11 D1–D7), `docs/plans/row11-r11-6-e2e.md` (§§1b, 4–7a, 10).

---

## 1. Goal

Complete the Phase 2 counterpart-account delegated lifecycle on a single deal so an authenticated counterpart's AI agent can:
1. **Read** the deal's authorized projection and portable receipt under a scoped `counterpart_account` grant (`read`);
2. **Append** post-acceptance performance and payment assertions as v5 events (`issuer_kind = 'counterpart_account'`, `_actor_role = 'counterpart_account'`) under explicit per-event-type scopes, `performed_by` party constraints, `private.v5_write_gate`, and grant-bound idempotency replay;
3. **Revoke** cleanly with lock-serialized cutoffs against both `read` and `append` (using the existing Row 1/Row 10 human-only revoke path);
4. **Preserve honest evidence** across guest v1/v2 readers, owner receipts, and `reissue-guest-access`, enforcing exact grant/invite generation boundaries and truthful v1/v2 provenance labels.

---

## 2. Scope & Non-Scope

### In scope
- Counterpart delegated `read` (additive SQL resolver/RPC + dedicated default-off Edge Function `delegated-counterpart-read`).
- Counterpart delegated `append` (additive SQL resolver/writer RPC under `private.v5_write_gate` + ticket triggers, wired into `log-event` delegated intake behind a feature flag).
- Lock-order and cutoff verification for existing `counterpart_account` `revoke` (`manage-entry-agent-credential` / `revoke_entry_agent_credential`) racing counterpart `read` and `append`.
- Grant and invite generation boundary enforcement across pre-accept, post-accept, and invite-reissue states.
- Guest evidence v1/v2 provenance label verification for **all** `counterpart_account` v5 event types (not only `dod.consent_recorded`), plus `reissue-guest-access` boundary on `counterpart_account`-accepted deals.
- Log-privacy invariant from R11-6 (`f30fdc3`): zero `secret_hash`, `invite_token`, or `guest_access_token` in any PostgREST `GET` URL query string on **every Row 12 new or modified path**, AND migrate the pre-existing `guest-contract-events/index.ts:108` `GET` `guest_access_token` filter to a `service_role` POST RPC **inside Row 12** (Migration 12c, per OD-5b).

### Out of scope (non-scope)
- Row 11 sign-off / Run 1 C4e closure (tracked separately).
- Row 13 (Phase 2 full bot E2E) and Row 14 / M4 (Phase 2 production release, separate Kenji 🔑 OK).
- Cross-contract or account-wide grants, agent-created deals, agent-managed grant issuance/revocation, or guest-bearer-derived delegation (`docs/entry-contract.md`).
- Payment execution, negotiation history, external timestamping/checkpoints, or UI redesign.
- Editing applied migrations (`20261118*`–`20261209*`) or altering historical v1–v4 event rows/hashes.

---

## 3. What Exists vs What Is New

| Capability | Existing code & SQL | Status | What Row 12 adds / verifies |
|---|---|---|---|
| **Grant store, issue, list, revoke** | `supabase/migrations/20261118214020_entry_agent_credentials.sql`, `20261201120000_entry_credential_caps.sql`, `supabase/functions/manage-entry-agent-credential/index.ts`, `src/lib/entryCredentials.js` | Live on prod (Rows 1 & 10); already supports `counterpart_account` issue/list/revoke, pre-accept `invite_hash` binding, post-accept `counterpart_account_id` binding, 30d cap, immutable evidence (`TF008`). | Verify lock serialization (`contract FOR UPDATE -> grant FOR SHARE/UPDATE`) between `revoke_entry_agent_credential` and new counterpart `read`/`append` RPCs; add race tests. No table schema change needed. |
| **Counterpart accept (Row 11)** | `20261209120000_counterpart_accept_canonical.sql`, `20261209130000_counterpart_delegated_accept.sql`, `supabase/functions/delegated-counterpart-accept/index.ts`, `_shared/delegatedEvent.ts` | Built & E2E-tested (`f30fdc3`, R3 PASS; Row 11 release NO-GO pending Run 1 C4e). Consumes invite, binds `counterpart_account_id`, writes v5 `dod.consent_recorded`, keeps guest-access columns `NULL`. | Unchanged. Serves as the binding boundary for post-accept counterpart `read`/`append`. |
| **Delegated read** | `20261124231214_delegated_owner_read.sql` (`resolve_owner_read_grant`, `read_delegated_owner_deal`), `supabase/functions/delegated-owner-read/index.ts`, `_shared/ownerReadResponse.ts` | **Owner-only** (`d.issuer_kind <> 'owner_account'` refused). Behind `ENTRY_DELEGATED_READ=on`. POST RPC only. | **New:** additive `private.resolve_counterpart_read_grant` + `public.read_delegated_counterpart_deal` + dedicated Edge route `delegated-counterpart-read` + `_shared/counterpartReadResponse.ts` (never touches owner read). |
| **Delegated append** | `20261124120000_entry_agent_resolver.sql` (`resolve_entry_agent_grant`), `20261124130000_delegated_owner_append.sql` (`append_delegated_event`), `supabase/functions/log-event/index.ts`, `_shared/delegatedEvent.ts` | **Owner-only** (`d.issuer_kind <> 'owner_account'` refused; `log-event` hardcodes `issuerKind: 'owner_account'` and `_actor_role: 'earner'`). Behind `ENTRY_DELEGATED_APPEND=on` + `v5_write_gate`. | **New:** additive `private.resolve_counterpart_append_grant` + `public.append_delegated_counterpart_event` (same `v5_write_gate` + ticket triggers; `_actor_role: 'counterpart_account'`; `performed_by` party check; grant-bound replay); extend `_shared/delegatedEvent.ts` & `log-event` intake. |
| **Guest evidence & v1/v2 provenance** | `supabase/functions/guest-contract-events/index.ts`, `_shared/guestEventView.ts`, `_shared/guestResponse.ts`, `scripts/make-receipt.mjs`, `scripts/verify-receipt.mjs` | Partial (Row 3 + R11-1). `guestResponse` v2 drops `trust_model`; `describeActor` recognizes `isCounterpartAccountRow` and `isVerifiedCounterpartAcceptance` (`dod.consent_recorded` only). `guest-contract-events/index.ts:108` still uses PostgREST `GET` `.eq('guest_access_token', ...)`. | Audit & test v1/v2 provenance labels for **post-accept** `counterpart_account` v5 rows (`performance.*`, `payment.*`); keep v1 wire byte-identical and direct new agents to `?response_version=2` (OD-5a-i); verify offline receipt recomputation of mixed owner+counterpart v5 trails; migrate `guest-contract-events` `GET` token filter to a POST RPC in Migration 12c (OD-5b). |
| **Guest access reissue** | `supabase/functions/reissue-guest-access/index.ts` | Owner-human-session only; checks `not_accepted`, overwrites `guest_access_token` + logs `access.reissued`. Does **not** currently check `counterpart_account_id IS NOT NULL`. | Enforce refusal inside the locked `reissue_guest_access` RPC (`contracts FOR UPDATE`) returning `counterpart_account_bound` (mapped to `409`) when `counterpart_account_id IS NOT NULL` (OD-4 A). |

---

## 4. Authorization Rules

### 4.1 Principal & Scope Matrix

| Operation | Allowed Principal | Required Scope | Deal State & Binding Preconditions | Transport & Failure Mode |
|---|---|---|---|---|
| **Counterpart delegated `read`** | `counterpart_account` grant only | `'read'` | **Post-accept only (OD-1 A):** `c.invite_token_used_at IS NOT NULL` AND `c.counterpart_account_id = d.issuer_id`; **post-accept grant only (OD-2 B):** `d.invite_hash IS NULL`; `d.issuer_id <> c.earner_user_id`; `d.revoked_at IS NULL`; `d.expires_at > v_now`; live verified `auth.users` row (`is_anonymous = false`, `email_confirmed_at IS NOT NULL`, `deleted_at IS NULL`, not banned; no continuous post-accept email match per OD-3 A). | `POST /functions/v1/delegated-counterpart-read`, `apikey` publishable key only, `x-trustflow-grant`, **zero** `Authorization` fallback. Uniform `403 delegation_refused`; `503` when `ENTRY_DELEGATED_COUNTERPART_READ` is off (OD-6 A); `Cache-Control: private, no-store`; 2 MiB cap. |
| **Counterpart delegated `append`** | `counterpart_account` grant only | Exact event type in `{'performance.asserted', 'performance.accepted', 'performance.rejected', 'payment.reported', 'payment.acknowledged', 'payment.disputed'}` | Deal MUST be accepted (`c.invite_token_used_at IS NOT NULL`) AND bound to this issuer (`c.counterpart_account_id = d.issuer_id`, never `NULL`, never owner); **post-accept grant only (OD-2 B):** `d.invite_hash IS NULL`; `performed_by` party & deal-state rules allow the counterpart to assert this event type (mirroring `eventRecord.ts` / `log-event`); `v5_write_gate.open = true`; `d.revoked_at IS NULL`; `d.expires_at > v_now`; live verified `auth.users` row (OD-3 A). **Never** `dod.consent_recorded` or `access.reissued`. | `POST /functions/v1/log-event`, `apikey` publishable key only, `x-trustflow-grant`, **zero** `Authorization`/guest fallback. Uniform `403 delegation_refused`; `503` when `ENTRY_DELEGATED_COUNTERPART_APPEND` (OD-6 A) or `v5_write_gate` is closed. Uses existing `(contract_id, idempotency_key)` uniqueness index (`20260924000001`), with locked replay predicate checking same `type`, `actor_id`, `credential_id`, `issuer_kind`, and intent before returning the prior event (conflict refused, zero cross-grant disclosure, `Decisions.md:44`). |
| **Counterpart `accept`** | `counterpart_account` grant only | `'accept'` | Unchanged Row 11 (`delegated-counterpart-accept`). Never admitted by `read` or `append`. | Unchanged (`ENTRY_DELEGATED_ACCEPT`). |
| **Issue / list / revoke** | Authenticated issuing human session only | None (human session) | Unchanged Row 1/Row 10 (`manage-entry-agent-credential`). Never callable by any agent delegation or guest bearer. | Unchanged. |
| **Guest reissue** | Authenticated owner human session only | None (human session) | Never callable by any agent delegation or guest bearer. Refuses `counterpart_account_id IS NOT NULL` (`counterpart_account_bound` → `409`) inside the locked `reissue_guest_access` RPC (OD-4 A). | Unchanged (`reissue-guest-access`). |

### 4.2 Locked Authority Checks, Lock Order & Generation Boundaries

- **Unlocked precheck is optimization only:** an unlocked possession check (`v5_grant_precheck`) may reject invalid/unknown secrets before queuing on a lock, but it is **never** an authority decision.
- **Authoritative locked recheck:** every `read`, `append`, and `replay` transaction MUST recheck exact deal (`c.id`), `issuer_kind`, `issuer_id`, `secret_hash`, `revoked_at`, `expires_at > v_now`, allowed operation/scope, live verified `auth.users` account, and generation/account binding **under the documented locks** BEFORE any projection, replay lookup, or mutation, with all authority fields derived strictly server-side from locked rows.
- **Consistent lock order:**
  - **Read:** `contracts FOR UPDATE -> entry_agent_credentials FOR SHARE -> auth.users FOR SHARE`, then **one** `clock_timestamp()` sample (`v_now`).
  - **Append & keyed replay:** `contracts FOR UPDATE -> entry_agent_credentials FOR SHARE -> auth.users FOR SHARE -> private.v5_write_gate FOR SHARE`, then **one** `clock_timestamp()` sample (`v_now`).
  - This order matches Row 11 (`resolve_counterpart_accept_grant`) and serializes with `revoke_entry_agent_credential` (`contracts FOR UPDATE -> entry_agent_credentials FOR UPDATE`). Every new path — including replay and any locked `reissue_guest_access` guard (OD-4) — must undergo explicit lock-order review rather than assuming deadlock freedom across external GoTrue transactions.

Generation rules by lifecycle phase (frozen per `Decisions.md` 2026-12-05 OD-1..OD-3):
1. **Guest-accepted deals (`invite_token_used_at IS NOT NULL` AND `counterpart_account_id IS NULL`):**
   - No `counterpart_account` grant may be issued (`issue_entry_agent_credential` already refuses), read, or appended (`docs/entry-contract.md` §2).
2. **Pre-accept deals (`invite_token_used_at IS NULL`):**
   - Both `read` (OD-1 A) and `append` are **always refused** (`not_accepted` / uniform `403 delegation_refused`). Pre-accept agents use `validate-invite-token` preview and Row 11 `delegated-counterpart-accept` only.
3. **Post-accept counterpart-bound deals (`invite_token_used_at IS NOT NULL` AND `counterpart_account_id = d.issuer_id`):**
   - Post-accept authority is **always** the bound account (`c.counterpart_account_id = d.issuer_id`) plus a live verified `auth.users` account (OD-3 A; no continuous post-accept email match) and a **post-accept grant (`d.invite_hash IS NULL`)** (OD-2 B).
   - **Generation cutoff at acceptance (OD-2 B):** pre-accept grants (`d.invite_hash IS NOT NULL`) **never** authorize post-accept `read` or `append`. Row 11 accept receipts (`Decisions.md` D7) remain preserved unchanged.
4. **Revocation, expiry & replay under lock:**
   - Once `revoke_entry_agent_credential` commits, no new `read` or `append` is admitted.
   - Expiry uses `v_now` sampled **after** all locks are acquired, so a grant that expires while waiting on a lock is never admitted.
   - Keyed replay on `append` rechecks live grant, scope, and generation **under lock before** looking up `(contract_id, idempotency_key)` (`20260924000001`), and returns the prior event only when the stored row satisfies the replay authority predicate (same `type`, `actor_id`, `credential_id`, `issuer_kind`, and intent/payload; `docs/entry-contract.md` §6; `Decisions.md:44`).

### 4.3 v1 & v2 Provenance Label Handling

Per `docs/entry-contract.md` ("The current guest API's v1 `server_attested` label is only a format label, not writer proof; use the separately planned safe API migration or a truthful client interpretation before external agent use") and `_shared/guestEventView.ts` / `_shared/guestResponse.ts`:
- **Stored record semantics for new counterpart-account v5 rows:**
  - `hash_version = 5`, `credential_id = d.id`, `issuer_kind = 'counterpart_account'`, `actor_id = d.issuer_id`.
  - Payload reserved fields (rebuilt/verified under lock in SQL): `_actor_role = 'counterpart_account'`, `_role_in_agreement = roleInAgreement('counterpart_account', c.performed_by)`, `_auth_method = legacyAuthMethod(grantAssurance())`, `_authentication = assuranceForRecord(grantAssurance())`.
  - Non-acceptance rows (`performance.*`, `payment.*`) do **not** claim `_claimed_identity_verified: true` (that remains specific to `dod.consent_recorded` verified-email acceptance binding per Codex T283/T284).
- **Guest v1 projection (`shapeGuestEventsV1`, default wire):**
  - Preserves byte-identical v1 wire structure (`trust_model: hashVersion >= 2 ? 'server_attested' : 'client_asserted'`).
  - `describeActor` already classifies valid v5 `counterpart_account` rows via `isCounterpartAccountRow` (`role: 'counterpart_account'`, never `'earner'` or `'guest_hirer'`), attaches `verified_account: true` **only** when `isVerifiedCounterpartAcceptance` holds (`dod.consent_recorded`), and refuses to pass through a spoofed `_actor_role: 'counterpart_account'` on any legacy/unmatched row (`role: 'unknown'`).
  - **Row 12 requirement:** prove by unit tests that every post-accept `counterpart_account` v5 event type renders truthfully in v1, v2, owner read, counterpart read, and offline receipts, and never infers writer identity from `trust_model: 'server_attested'` or `hash_version`.
- **Guest v2 projection (`?response_version=2`):**
  - Drops `trust_model`, `server_attested`/`client_asserted` counts, and `actor.role`/`label`; reports `recorded_id_class: 'matches_contract_counterpart_account_id'`, `recorded_credential: 'entry_agent_grant'`, 12-input v5 `canonical` block, and strict `server`/`local` verdicts.
  - External agents must use `?response_version=2` (or `delegated-counterpart-read`, which uses the strict v2/receipt boundary from day one — never v1's `trust_model`).
- **Frozen wire & privacy decisions (OD-5):** v1 wire stays byte-identical while external agents are directed to `?response_version=2` (OD-5a-i); `guest-contract-events/index.ts:108` `GET` `guest_access_token` query-string filter is migrated to a `service_role` POST RPC in Migration 12c (OD-5b).

---

## 5. Data & Migration Plan (Additive First)

Zero edits to existing tables, columns, triggers, RLS policies, or applied migrations. All DB changes are additive `SECURITY DEFINER` functions with `set search_path = ''`, revoked from `public`, `anon`, `authenticated`, and `service_role` (private resolvers) or granted to `service_role` only (public RPCs), with apply-time self-tests (`TF95x`–`TF96x`) verifying privileges, `prosecdef`, and `search_path`:

1. **Migration 12a (Readers first — counterpart delegated read):**
   - `private.resolve_counterpart_read_grant(p_contract_id uuid, p_credential_id uuid, p_secret_hash text)`
   - `public.read_delegated_counterpart_deal(p_contract_id uuid, p_credential_id uuid, p_secret_hash text)` (service_role only)
   - Reuses Row 5's `private.owner_read_statement_keys()` / `owner_read_snapshot_ok()` projection safety rules, stripping any owner-only fields, `invite_token`, and `guest_access_token`.
2. **Migration 12b (Counterpart delegated append):**
   - `private.resolve_counterpart_append_grant(p_contract_id uuid, p_credential_id uuid, p_secret_hash text, p_operation text, p_for_insert boolean)`
   - `public.append_delegated_counterpart_event(p_contract_id uuid, p_credential_id uuid, p_secret_hash text, p_event jsonb, p_hashed_inputs jsonb)` (service_role only)
   - Leaves Row 4's `resolve_entry_agent_grant` and `append_delegated_event` byte-identical (zero regression risk to live owner delegated append).
   - Enforces `private.v5_write_gate` + ticket triggers (`TF011`), `performed_by` party/state rules, reserved payload fields (`_actor_role = 'counterpart_account'`), exact key allowlist on `p_event`, and locked replay lookup on the existing `(contract_id, idempotency_key)` unique index (`20260924000001`) gated by the replay authority predicate (same `type`, `actor_id`, `credential_id`, `issuer_kind`, and intent).
3. **Migration 12c (Required per OD-4 A & OD-5b):**
   - Enforce refusal inside the existing locked `reissue_guest_access` RPC boundary (`contracts FOR UPDATE`) returning `counterpart_account_bound` (mapped to `409` in the Edge route) when `counterpart_account_id IS NOT NULL`.
   - Additive `service_role` POST RPC `lookup_guest_contract_by_token(p_guest_token uuid)` so `guest-contract-events` never puts `guest_access_token` in PostgREST `GET` URLs.

---

## 6. Build Slices & Done Evidence

| Slice | Work | Depends | Done Evidence (before next slice) |
|---|---|---|---|
| **R12-0** | **DONE (2026-12-05):** Kenji resolved `OD-1`..`OD-6` in `Decisions.md`; spec frozen. | Row 12 plan Codex GO (`83731cd`) | `Decisions.md` entry signed off by Kenji; zero unresolved record-meaning or rollout-containment questions. |
| **R12-1** | **Readers & canonicals first (local TS):** extend `_shared/delegatedEvent.ts` (counterpart append proposal builder), `_shared/counterpartReadResponse.ts`, verify `_shared/guestEventView.ts`, `_shared/guestResponse.ts`, `_shared/ownerReadResponse.ts`, `scripts/make-receipt.mjs` & `verify-receipt.mjs` on mixed owner + counterpart v5 trails (including v1 & v2 provenance labels). | R12-0 | Offline Vitest unit suites + KAT vectors PASS; ESLint clean; Codex GO. |
| **R12-2** | **Migration 12a (SQL counterpart read):** `resolve_counterpart_read_grant` + `read_delegated_counterpart_deal` + apply-time self-tests + local SQL unit & race tests (revoke-vs-read, expiry-under-lock, generation boundary, cross-issuer isolation). | R12-1 | Local Postgres SQL unit + race suites PASS; Codex GO. |
| **R12-3** | **Edge route `delegated-counterpart-read`:** default-off behind `ENTRY_DELEGATED_COUNTERPART_READ` (`503`, OD-6 A), POST RPC only (zero `secret_hash` in GET URLs), uniform `403`, 2 MiB cap, `private, no-store`, offline unit tests + `deno check`. | R12-2 | Offline unit tests + `deno check` PASS; Codex GO. |
| **R12-4** | **Migration 12b (SQL counterpart append):** `resolve_counterpart_append_grant` + `append_delegated_counterpart_event` + apply-time self-tests + TS↔SQL canonical parity vectors + local SQL unit & race suites (revoke-vs-append, replay-vs-revoke, cross-grant idempotency collision, expiry-while-waiting, `v5_write_gate` closed, `TF011`). | R12-1, R12-2 | Local Postgres SQL unit + race suites PASS; Codex GO. |
| **R12-5** | **Edge intake (`log-event` counterpart append) + Migration 12c (`reissue-guest-access` guard & `guest-contract-events` POST RPC):** wire `counterpart_account` delegated append into `log-event` behind `ENTRY_DELEGATED_COUNTERPART_APPEND` (`503`, OD-6 A; POST RPC only, zero `secret_hash` in GET URLs), enforce `reissue_guest_access` `counterpart_account_bound` → `409` (OD-4 A), and switch `guest-contract-events` to `lookup_guest_contract_by_token` POST RPC (OD-5b). | R12-3, R12-4 | Offline unit tests + `deno check` PASS; Codex GO. |
| **R12-6** | **Hosted E2E rehearsal (feeds Row 13):** only after Row 11 sign-off + separate Kenji 🔑 OKs per step: fresh E2E baseline, apply 12a/12b(/12c), deploy functions (flags off → 503 probes), hand off to Row 13 Phase 2 bot E2E. | Row 11 GO + R12-5 + Kenji 🔑 OKs | E2E readback vs baseline + flag-off probes PASS; zero unresolved containment items. |

---

## 7. Test Plan

### 7.1 Offline Unit & Parity Tests (Vitest + `deno check`)
- **Authorization & refusal matrix:** wrong issuer (`owner_account` calling counterpart read/append and vice versa), wrong deal, missing/extra scope, `accept` scope rejected by read/append, `read` scope rejected by append, `dod.consent_recorded` & `access.reissued` rejected by append, malformed body `400`, uniform `403 delegation_refused`, flag-off `503`, mixed grant+bearer `403` (zero fallback).
- **Party & state rules (`performed_by`):** verify both `performed_by = 'creator'` and `performed_by = 'counterparty'` permit only the counterpart's authorized performance/payment event types in valid post-acceptance states.
- **Provenance & receipt recomputation:** v1 and v2 `guest-contract-events`, `delegated-owner-read`, `delegated-counterpart-read`, and `scripts/verify-receipt.mjs` over mixed legacy + owner v5 + counterpart acceptance v5 + counterpart post-accept v5 trails; spoofed `_actor_role: 'counterpart_account'` on non-v5/unmatched rows fails closed.
- **Log privacy:** static/mock check that no PostgREST `GET` call passes `secret_hash`, `invite_token`, or `guest_access_token` in query parameters.

### 7.2 Local Postgres SQL Unit & Race Suites
- **Lock-serialized races:** `revoke_entry_agent_credential` racing `read_delegated_counterpart_deal` and `append_delegated_counterpart_event`; expiry elapsing while blocked on `contracts FOR UPDATE`.
- **Generation boundaries:** invite rotation invalidating pre-accept grants; guest-accepted deal refusing counterpart grants; pre-accept vs post-accept grant behavior per OD-1/OD-2; email-change behavior per OD-3.
- **Idempotency & gate:** same-grant keyed replay returns prior event (and rechecks live grant/scope before lookup); same key with different payload/type returns conflict; different grant with same key never discloses prior event; closed `v5_write_gate` refuses append; direct insert without ticket raises `TF011`.
- **No-regression:** existing Row 4 (`delegated_append`, `resolver`, `delegated_append_races`), Row 5 (`delegated_owner_read`), and Row 11 (`counterpart_delegated_accept`) SQL suites remain 100% green.

### 7.3 Hosted E2E (Row 12 rehearsal → Row 13 Phase 2 bot E2E)
- Fresh E2E baseline, flag-off 503 probes, then full AI2AI bot lifecycle in Row 13 (create → counterpart issue → accept → counterpart read → counterpart append → replay → revoke → post-revoke 403 → owner & counterpart receipts verified offline + 4-source structured log privacy scan).

---

## 8. Stop Conditions

- **No Row 12 build before OD-1..OD-6:** do not implement code that guesses any open record-meaning, generation-boundary, or flag-isolation question below.
- **No hosted E2E work before Row 11 sign-off:** Row 12 hosted migrations/deploys wait on Row 11 GO and separate Kenji 🔑 OKs.
- **Readers before writers:** never deploy or enable counterpart v5 append before all readers (`guest-contract-events`, `delegated-owner-read`, `delegated-counterpart-read`, `verify-receipt.mjs`) are verified for post-accept `counterpart_account` v5 rows.
- **Zero C4e regression on Row 12 paths:** any Row 12 new or modified code path putting `secret_hash`, `invite_token`, or `guest_access_token` in a PostgREST `GET` query string is an immediate NO-GO. The pre-existing `guest-contract-events/index.ts:108` `GET` filter is tracked explicitly under OD-5b (placement decision only, never a privacy exception).
- **No improvised hosted fixes:** on any failed E2E check, stop immediately, run unconditional containment (flags off, gate closed, revoke test grants), and report.
- **Production untouched:** Row 14 / M4 is strictly out of scope.

---

## 9. Resolved Decisions (Kenji, 2026-12-05 5:07 PM ET — `Decisions.md`)

All six decisions were resolved by Kenji (「Row 12の6点、おすすめで行くわ」) and recorded in `Decisions.md` (`[2026-12-05] — Row 12: counterpart delegated read/append/revoke & guest evidence decisions (OD-1..OD-6)`):

1. **OD-1 — A (RESOLVED):** Counterpart delegated `read` is **post-accept only** (`c.invite_token_used_at IS NOT NULL` AND `c.counterpart_account_id = d.issuer_id`). Pre-accept agents use `validate-invite-token` preview only.
2. **OD-2 — B (RESOLVED):** **Generation cutoff at acceptance.** Pre-accept grants (`invite_hash IS NOT NULL`) never authorize post-accept `read` or `append`; post-accept work requires a post-accept grant (`invite_hash IS NULL`). Row 11 D7 accept receipts are preserved unchanged.
3. **OD-3 — A (RESOLVED):** Keep established `docs/entry-contract.md` §2 post-accept account-ID binding (`c.counterpart_account_id = d.issuer_id` + live verified `auth.users` account); no continuous email match post-accept.
4. **OD-4 — A (RESOLVED):** Refuse `reissue_guest_access` inside the locked RPC (`contracts FOR UPDATE`) when `counterpart_account_id IS NOT NULL` (`counterpart_account_bound` → `409`).
5. **OD-5 — 5a (i) & 5b in Row 12 (RESOLVED):** Keep `guest-contract-events` v1 wire byte-identical and direct new/external agents to `?response_version=2`; migrate `guest-contract-events/index.ts:108` `GET` `guest_access_token` filter to a POST RPC inside Row 12 (Migration 12c).
6. **OD-6 — A (RESOLVED):** Dedicated default-off feature flags `ENTRY_DELEGATED_COUNTERPART_READ` and `ENTRY_DELEGATED_COUNTERPART_APPEND` (`503` when off) for independent rollout and containment separate from live Phase 1 owner flags.
