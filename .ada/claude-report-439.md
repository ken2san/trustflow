T439: PASS for step 1 and the step-4 check. `trustflow.loveharu.ca` is added to project-trustflow **production** (additive; nothing removed; `project-trustflow.vercel.app` is unchanged). Step 4 finds **one blocking item: production CORS** (and three to confirm). Nothing was changed on Supabase, env, deploys or DNS; no push.

## Step 1 — domain
- Vercel `add_project_domain` on `prj_T6yXoI5wDvJKNfzlmgWAyF4tErAm`, no gitBranch: `trustflow.loveharu.ca` `verified: true`, `misconfigured: true` until DNS.
- **DNS for 棟梁 (Cloudflare, zone loveharu.ca): `CNAME`, name `trustflow`, target `8d192466d351185c.vercel-dns-017.com`, Proxy: DNS only (grey cloud).** Fallback: `cname.vercel-dns.com`. (This project's target; the sandbox's is `58290a23…`.)

## Step 4 — what the new hostname needs on production (read-only)
1. **Edge Function CORS — will block, must be added.**
   - `supabase/functions/_shared/cors.ts` allows the fixed vercel.app aliases plus localhost, plus `TF_ALLOWED_ORIGINS`.
   - Production `fqgpzhwvvfsxswlnbbgg` secrets (names only): **`TF_ALLOWED_ORIGINS` is absent**.
   - So from `https://trustflow.loveharu.ca` every Edge Function call (invite preview and acceptance, guest evidence, log-event, delegated routes) is refused in the browser. A friend sees "Invalid invite link.", as in T438 on E2E.
   - **Two options:**
     - **(a)** `supabase secrets set TF_ALLOWED_ORIGINS=https://trustflow.loveharu.ca --project-ref fqgpzhwvvfsxswlnbbgg`. It is read per call, so there is no redeploy. Undo with `secrets unset`.
     - **(b)** Add the origin to the hardcoded `ALLOWED_ORIGINS` in `cors.ts`. This is a reviewed code change plus redeploys of every function, so heavier; it is the long-term home if the domain becomes primary.
   - Note: R14's `secrets-read --expect` lists would need the new name added.
2. **Turnstile — must be added (by 棟梁).** The production bundle carries one site key, prefix `0x4AAAAAAF2UdD…` (the public site key; no secret here). Production Auth enforces CAPTCHA (`captcha_failed` in `smoke-production.mjs`). Add `trustflow.loveharu.ca` to that widget's hostnames in Cloudflare Turnstile, or the widget fails on the new host and sign-in and sign-up are refused.
3. **Supabase Auth Site URL / redirect allow list — probably nothing, confirm in dashboard.**
   - The app signs in with emailed **codes**: `src/` has no `redirectTo`, `emailRedirectTo` or OAuth. So the allow list is not on any path.
   - The Site URL matters only if an Auth **email template** embeds `{{ .SiteURL }}` or `{{ .ConfirmationURL }}`. Templates and Site URL are not readable here (needs the Management API, not used).
   - If a template has a link, decide whether the Site URL should become `https://trustflow.loveharu.ca`.
4. **Hardcoded hostnames.**
   - Nothing a friend sees: `index.html`, `public/` (`llms.txt`, `agent-protocol.md`) and `src/` carry no absolute app URL.
   - Invite links use `window.location.origin` (`inviteUrlFor`), so they follow whichever host the owner used.
   - No Edge Function sends email or builds app links; Auth's own templates are covered in item 3.
   - Only `scripts/smoke-production.mjs:42` defaults to `https://project-trustflow.vercel.app` (overridable with `TF_PROD_URL`). That is fine while the vercel.app domain stays.

## Also relevant (from T438, applies to production)
A first-time visitor opening an invite link gets the onboarding intro. Finishing it lands on Home and drops the invite (`handleOnboardingComplete` → `setView('home')`). Friends invited to `trustflow.loveharu.ca` will hit this until it is fixed.

Undo for step 1: remove `trustflow.loveharu.ca` from project-trustflow (`vercel api /v9/projects/prj_T6yXoI5wDvJKNfzlmgWAyF4tErAm/domains/trustflow.loveharu.ca -X DELETE`).
