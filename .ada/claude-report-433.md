T433: DONE (read-only). E2E is fully closed right now: 0 `ENTRY_*` flags, gate last recorded closed. **There is no hosted frontend for E2E.** Only `npm run dev:e2e` exists, which serves localhost on this machine, so friends can't reach it. The plain human flow (create deal → friend accepts) needs no flags at all.

## 1. E2E state now
- **Flags.** Live `supabase secrets list --project-ref yqjtawffpesplqyurlpj`, names only: the Supabase built-ins only (`SUPABASE_*`). **No `ENTRY_*` flag is set.**
- **Gate** (`private.v5_write_gate.open`): **closed** (`false`) as of the last containment, T88 2026-12-06 ("`ENTRY_DELEGATED_ACCEPT` unset → 0 ENTRY_*, `gate_open=false`, `ticket_count=0`"). Not re-read live; that needs the DB URL, which I kept out of a read-only task.

## 2. A URL humans can use against E2E
- **None hosted.**
  - Vercel has `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` for the **preview** target, but GitHub shows **no Preview deployments**: every push is to `main`, which deploys to production.
  - Where those preview values point is not visible without decrypting. Before relying on them, check the host only, e.g. by opening a preview and reading `window.__TF_SUPABASE_URL__`.
- **Local:** `npm run dev:e2e` (`scripts/dev-e2e.sh`) exports `VITE_SUPABASE_URL` and the anon key from `.env.e2e`, then runs Vite on localhost:5173. That is for this machine only.
- **Smallest hosted option** (not created):
  1. set the preview-target `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` in Vercel to the E2E project's values, or confirm they already are;
  2. push a branch, e.g. `play`, which gives a Preview deployment;
  3. share that URL, and turn off Vercel Deployment Protection for previews, or friends hit the Vercel login.
- **Also decide for that build:**
  - `VITE_TURNSTILE_SITE_KEY`: E2E has no captcha configured in `.env.e2e`;
  - `VITE_OWNER_CREDENTIALS_UI` / `VITE_COUNTERPART_CREDENTIALS_UI`: neither `.env` nor `.env.e2e` sets them, so the credential panels stay hidden unless they are set for preview.

## 3. What to open for the full Phase 2 flow, and how to close it
**Owner creates a deal → friend accepts → owner/friend see and record:** no flags. That is the Phase 1 web flow.

Flags and gate are needed only for the **delegated (agent) parts**:

| Needed for | Flag / gate | Open | Close |
|---|---|---|---|
| issuing any grant (owner or counterpart) | `ENTRY_CREDENTIAL_ISSUANCE` | `supabase secrets set ENTRY_CREDENTIAL_ISSUANCE=on --project-ref yqjtawffpesplqyurlpj` | `supabase secrets unset ENTRY_CREDENTIAL_ISSUANCE --project-ref yqjtawffpesplqyurlpj` |
| owner's agent reads the deal | `ENTRY_DELEGATED_READ` | same form | same form |
| owner's agent appends | `ENTRY_DELEGATED_APPEND` | same form | same form |
| friend's agent accepts | `ENTRY_DELEGATED_ACCEPT` | same form | same form |
| friend's agent reads | `ENTRY_DELEGATED_COUNTERPART_READ` | same form | same form |
| friend's agent appends | `ENTRY_DELEGATED_COUNTERPART_APPEND` | same form | same form |
| any delegated v5 write (owner append, counterpart accept/append) | `private.v5_write_gate.open` | `supabase db query --db-url "<E2E DB URL>" "update private.v5_write_gate set open = true where id returning open"` | same with `open = false` |
| UI panels for credentials (build-time, frontend) | `VITE_OWNER_CREDENTIALS_UI`, `VITE_COUNTERPART_CREDENTIALS_UI` | set in the preview env, then rebuild | remove, then rebuild |

For flags, the readback is `secrets list` (names). For the gate, it is `select open from private.v5_write_gate where id`, as in `scripts/lib/delegatedTrial.mjs`.

## 4. Risks
- **Containment closes everything after each test run.**
  - Every E2E run ends by unsetting `ENTRY_*` and closing the gate: R14-2, T88, Row 13.
  - Migrations' self-test **requires the gate closed** (TF958, `20261125214511_drop_v5_check.sql`).
  - So friends' delegated flows stop working after any test run, migration or rehearsal, and someone has to reopen them. The plain web flow is unaffected.
- **Baseline checks friends' data would trip.** The E2E baselines assert:
  - `gate_open=false`;
  - `ticket_count=0`;
  - zero live grants per run (`run_grants_live=0`);
  - fixed migration counts.

  Open gates and friends' live grants make those baselines fail or need to be scoped per run. The runners scope by contract or run where they can, but the gate and ticket counts are global.
- **Fixtures.**
  - The E2E suites (`contracts-home`, `earner-signin`, `guest-evidence`, … per `docs/e2e-project.md`) rely on the test earner account (`TF_TEST_EARNER_*`) and fixed fixture rows. Friends must never be given that account.
  - Friends creating contracts doesn't break the suites as far as the docs say, but the owner home list of a shared account would.
- **Mail quota.** E2E has its own Resend key (`noreply-e2e@loveharu.ca`). Friends' sign-in codes consume that quota, and an exhausted key would stall test sign-ins too.
- **"Permanent" applies on E2E too, within E2E.** The same FKs and append-only evidence rules hold. Friends' accounts become undeletable once they accept a deal or issue a grant.

## Correction to T431's options note
`docs/e2e-project.md:82` states `contracts.earner_user_id` **is** an FK into `auth.users`. So deal owners are undeletable as well; the T431 note had left this as "not verified". To fix in that note when Codex reviews it.
