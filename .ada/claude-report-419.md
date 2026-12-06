T419: DIAGNOSED — the card's M3 target for `delegated-counterpart-accept` (`fd6b750c…`) is an R11-6 build from `f30fdc3`, not a build of the pin `7d20bcc`. Two `_shared` files it bundles changed in Row 12, and R12-6 deliberately did not redeploy accept. So `229eaeea…` (the pin, built today) was never on E2E and never tested. 6e and 6f are not affected.

TASK: 419
STATE: DONE (diagnosis only)
OWNER: touryou
NEXT_ACTION: Kenji/棟梁 choose the path below. Each hosted step listed under "needs Kenji" needs its own OK. Card and wrappers not edited.
EVIDENCE: below; offline only: git blob/closure comparison, no hosted calls, no deploys, no keychain/op, no push
BLOCKER: plan decision (Kenji)
TURN: done

## 1. What built E2E accept `fd6b750c…` vs what `7d20bcc` builds
- **E2E `fd6b750c…` = R11-6 R1** (2026-12-05): "redeployed ONLY `delegated-counterpart-accept` and `validate-invite-token` from reviewed `f30fdc3`" (HANDOFF R11-6 R0+R1). Later E2E version numbers (v10 at R14-0c) rose without byte changes; the R14-0c snapshot still shows `fd6b750c…`.
- **R12-6 left it there on purpose:** its card lists `delegated-counterpart-accept` under "Unchanged functions (must NOT be redeployed in R12-6)". Row 13 redeployed nothing, and R14-2 rehearsed only the 4 pre-existing routes.
- **Accept's bundle closure, `f30fdc3` vs `7d20bcc`** (git blob per file, 9 files):
  - same: `index.ts`, `authAssurance`, `cors`, `eventCanonical`, `eventCanonicalV5`, `eventRecord`, `shownTerms`;
  - **DIFFERS: `_shared/delegatedAuth.ts`** (`9255a70`/`2f507de`/`4c79070`): +1 line adding Row 12 statuses to the shared `AUTHORIZATION_REFUSALS` set used by `refusalAnswer()`;
  - **DIFFERS: `_shared/delegatedEvent.ts`**: +122 lines of new exports (`expectedCounterpartReservedFields`, `finalCounterpartRecordedTree`, `buildDelegatedCounterpartEventV5`) and one import-list line.
- **Toolchain is ruled out.** `validate-invite-token` was also deployed to E2E from `f30fdc3`, but its 7-file closure is blob-identical to `7d20bcc`, and the prod deploy (6b) reproduced its E2E bytes `1884a7ab…` exactly with CLI 2.105.0. The same holds for 6a and 6c. So `229eaeea…` vs `fd6b750c…` is a **source** difference, not a CLI one.

## 2. Which bytes are the correct M3 for accept
- **The M3/Row 13 evidence tested `fd6b750c…`:** the `f30fdc3` closure. Row 13 Row 4 (accept, canary, mixed-bearer refusals) ran on E2E while accept was `fd6b750c…`, as the R14-0c snapshot taken after Row 13 shows.
- **`229eaeea…` (the pin's bytes) was never deployed or tested on E2E.** The card's M3 table therefore mixes a non-pin build into "the pin's targets"; that was my error in T406 and was not caught later.
- **Behaviourally the difference does not reach accept's code** (offline reading, not a test):
  - accept imports only `DELEGATION_REFUSED`, `delegatedAdmission`, `publishableKeys` (delegatedAuth) and `buildCounterpartAcceptanceV5`, `normalizedAccountEmail`, `validCounterpartyName` (delegatedEvent);
  - it keeps its **own** `AUTHORIZATION_REFUSALS`/`GATE_STATES` and never calls the shared `refusalAnswer`;
  - the delegatedEvent diff only adds new exports after `buildCounterpartAcceptanceV5` and extends one import list.

  So the executed paths are unchanged. That is an equivalence argument, not byte-tested evidence, and Kenji required byte identity for rollbacks (plan B rejected).

## 3. 6e `reissue-guest-access` and 6f `log-event`
**Not at risk.** Their M3 targets (`490865df…`, `ccaf7bef…`) were built **from `7d20bcc`** in R12-6 4c/4d (HANDOFF R12-6 PASS, code pin `7d20bcc`). R14-2 (T80) re-deployed both on E2E from `7d20bcc` and matched those digests exactly. The same applies to `guest-contract-events` (R12-6 4a; 6a matched) and `delegated-counterpart-read` (R12-6 4b; 6c matched). **Accept is the only target built from a different commit.**

## 4. Proposed path
**(a) Recommended: make E2E run the pin's accept bytes, re-prove accept there, re-pin.**
1. **E2E write (OK):** `$E deploy --fn delegated-counterpart-accept --ezbr 229eaeeaa5fa001b6caa0cea9f4b86240cf93b9050995991653807abe8e2912e --prev <fresh rh-pre> --pin 7d20bcc` in a fresh E2E run dir. Expected exact `229eaeea…`, confirming toolchain parity on E2E as for the other routes.
2. **E2E accept checks (OK):** re-run the accept proof on the new bytes. That is the Row 13 Row 2a–4 sequence, or the R11-6 R3 harness (`counterpart-accept-agent.mjs`, 10 checks: 3 pre-write refusals, accept 201, replay 200, real grant + bearer 403, intent 409, preview 410), with gate open + `ENTRY_DELEGATED_ACCEPT` on, then the usual containment. Optionally the Row 11 log check.
3. **Card (Codex review):** re-pin accept's M3 target to `229eaeea…`, in the table and in the E2E-at-M3 check's 8-digest JSON. Record why (R11-6 `f30fdc3` build vs pin), and add a rule that every M3 target must be a build of the pin, verified on E2E.
4. **Prod:** accept is **already** `229eaeea…` (v1). Re-run R14-6d as verification only:
   - `$P fn-read`, then the digest check against the new target;
   - the flag-off probes (`OPTIONS` 200; POST `503 delegated_accept_unavailable`).

   No redeploy. Then continue 6e and 6f under their OKs.
- This keeps "production runs exactly the bytes E2E tested" with no equivalence argument.

**(b) Not recommended:** redeploy prod accept from the `f30fdc3` closure to get `fd6b750c…`. That puts pre-Row 12 shared code on production, needs a per-route deploy-source mechanism like the rollback map, and makes production run a non-pin build.

**(c) Cheapest, weakest:** accept `229eaeea…` on the reviewed "executed code unchanged" argument (section 2) without E2E testing. In spirit this is the plan-B kind of claim Kenji rejected for rollbacks. Only if Kenji explicitly accepts it.

## Production meanwhile
- **Prod accept v1 (`229eaeea…`): keep it, inert.**
  - `ENTRY_DELEGATED_ACCEPT` is absent, so the route answers 503 before any body, admission or RPC logic;
  - its bytes are the pin's, so under (a) they become the target;
  - removing it (`functions delete`) needs its own OK and then a redeploy later, which gains nothing.
- **12c interval:** `reissue-guest-access` is still the B0 build while migration 12c is applied. This is the card's safe stop state: counterpart-bound reissue answers `500 reissue_failed`, with no write. It lasts until 6e. It is acceptable, but it should not be left open indefinitely.
- **rc1's two UNRESOLVED DB checks** (`postapply.sql`, `record.sql`: Touch ID timed out) **must be re-run.** They are read-only, but each needs the production DB password, so Kenji must be present for the Touch ID prompt. Until then the post-6d DB state is unverified (functions and secrets were verified).

## Needs Kenji
1. **Re-run rc1's read-only DB checks on production:** `$P assert-sql --sql postapply.sql --gate true` and `$P query-sql --sql record.sql --label rc2` (Touch ID).
2. **Choose (a), (b) or (c).** Under (a):
   - (i) the E2E redeploy of accept from `7d20bcc`;
   - (ii) the E2E accept test run (gate open, flag on, a fixture grant/invite; its own containment);
   - (iii) after Codex GO on the re-pinned card, the R14-6d verification on production (read-only + probes), then 6e and 6f as already planned.
3. **Keep prod accept v1 in place** (inert) meanwhile, or remove it (own OK; not recommended).
