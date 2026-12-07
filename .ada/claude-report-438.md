T438: BLOCKED at the friend's step. The sandbox loads, it is on E2E, and sign-up is allowed, but **a friend cannot open or accept an invite**. E2E's Edge Functions refuse the sandbox origins under CORS. There is also a second, product-wide problem: a first-time visitor loses the invite behind the onboarding intro. Nothing was changed on E2E, Vercel, Cloudflare or production.

## What works
- **Both URLs serve the E2E build.** `https://tf-sandbox.loveharu.ca` (valid certificate) and `https://tf-sandbox.vercel.app` return 200 with no Vercel login. `window.__TF_SUPABASE_URL__` = `https://yqjtawffpesplqyurlpj.supabase.co` on both, the bundle has no production ref, and there is no Turnstile widget.
- **Sign-up is allowed on E2E** (`/auth/v1/settings`: `disable_signup:false`, email on, anonymous on, `mailer_autoconfirm:false`, so an emailed code is required).
  - T434's `otp_disabled` came from the **sign-in** path (`create_user:false`). That is intended for unknown addresses and does not block sign-up.
  - New owners sign up through "New contract": anonymous session, then an email code. That path uses Auth and PostgREST only, which allow any origin.
- **Headless walk** (fresh browser, not Kenji's profiles): onboarding → Sign in screen with "Send me a code" → New contract dialog, all on both URLs.

## Blocker 1 — CORS on E2E Edge Functions (the friend can't use invites)
- `supabase/functions/_shared/cors.ts` allows a fixed origin list (the production aliases and localhost:5173) plus `TF_ALLOWED_ORIGINS`.
- A preflight to E2E `validate-invite-token`:
  - from `https://tf-sandbox.loveharu.ca` and `https://tf-sandbox.vercel.app`: 200 with **no `Access-Control-Allow-Origin`**;
  - from `http://localhost:5173`: the header is present.
- So in the browser every Edge Function call from the sandbox fails: invite preview, acceptance, guest evidence, log-event. The friend sees **"Invalid invite link."** for a valid invite. Server-side, the same token previews fine (200, correct deal).
- **Smallest fix (not done; needs an OK):** set on **E2E only**
  `supabase secrets set TF_ALLOWED_ORIGINS=https://tf-sandbox.loveharu.ca,https://tf-sandbox.vercel.app --project-ref yqjtawffpesplqyurlpj`
  - It is read on each call, so no redeploy is needed.
  - Undo: `supabase secrets unset TF_ALLOWED_ORIGINS --project-ref yqjtawffpesplqyurlpj`.
  - `cors.ts` calls this variable "part of the security configuration, to be reviewed when it is set".
  - It adds a name to E2E's secret list, so any E2E baseline that compares the exact secret set would need it added.

## Blocker 2 — the first visit loses the invite (product bug; production too)
- A brand-new visitor opening an invite link (`?token=…`) first gets the onboarding intro on top of the invite. Finishing it ("Next" ×3, or "Skip intro") calls `handleOnboardingComplete` → `setView('home')` (`src/App.jsx` ~496). The friend lands on an empty "Contracts / No contracts yet" page, and **the invite is gone**, because its token was already stripped from the address bar.
- Same code as production: real first-time counterparties hit this there too.
- Fix direction (not done; a code change): don't show onboarding when an invite or guest token is present, or don't force `view: 'home'` on completion.
- Minor, probably test timing: a reload within ~900 ms showed onboarding again, because the debounced runtime snapshot restored `hasOnboarded:false`.

## Not walked: the owner's code step
Creating a deal through the UI needs an emailed code. No relay was set up for this task, so I stopped rather than guess. For the owner side I used the **existing E2E test earner** (an account I control, password grant) to create the deal through the same RPC the app uses. That is enough to test the friend side, which is where it broke.

To finish once Blocker 1 is fixed:
- 棟梁 relays a code for a plus-address, e.g. `ken2san+tfsb-owner@gmail.com` (sender `noreply-e2e@loveharu.ca`), via `/tmp/tf-otp-sb-owner.txt` (0600), and I walk sign-up → create deal → friend accepts.
- With Blocker 2 still in place, the friend must already have dismissed onboarding, or reopen the invite link after it.

## Test data left on E2E (test earner's deals, all `AWAITING_ACCEPTANCE`, invite to `tf-sandbox-friend@example.test`)
`4af55b54-b3fd-422c-9431-cd4925abb81e`, `5c6577db-ef6a-40f4-975d-5c6ab8773f28`, `4f7026c4-9b4f-4f19-9c60-fb7a7294cbac`, `a204fa08-0fcc-4d10-af9c-aa73f133b5e8`
- Project "Sandbox walk-through 2026-12-06". Three came from script retries before I made it reuse one deal.
- They are unaccepted drafts, so the owner can delete them.
