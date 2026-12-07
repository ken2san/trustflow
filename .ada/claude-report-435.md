T435: STOPPED — `tf-sandbox.loveharu.ca` is still behind Vercel's login wall. **My T434 premise was wrong.** This project's protection mode (`ssoProtection: all_except_custom_domains`, Vercel's "Standard Protection") exempts only **production** custom domains. A custom domain attached to a preview branch is protected too. Making it public needs a decision (options below). DNS is also still to add (Kenji, Cloudflare). Production is unchanged.

## What was created (all non-production)
1. **Git branch `tf-sandbox`** on GitHub, at `c491d39` (= `origin/main`, already pushed; no new commits left the machine).
   - It is a deploy-only pointer, never committed to; fast-forward it to `main` to update the sandbox.
   - Vercel did not auto-build it, because the same SHA was already deployed, so there is no stray deployment.
   - Undo: `git push origin :tf-sandbox`.
2. **Vercel env vars**, target **Preview, Git branch `tf-sandbox` only**:
   - `VITE_SUPABASE_URL` = E2E's URL (id `e6yJBUW0b1tQdmi9`);
   - `VITE_SUPABASE_ANON_KEY` = E2E's anon key (id `ZrqLJnEH3XOBuGMv`; checked `role: anon`, `ref: yqjtawffpesplqyurlpj`; not printed here).
   - No Turnstile key: E2E Auth does not enforce captcha (T434 probe).
   - Production and general-Preview env vars untouched.
   - Undo: delete those two ids (Vercel → Settings → Environment Variables).
3. **Preview deployment `dpl_2u721KyV246UaMPv6T3mzp3K1ua5`** (target preview, ref `tf-sandbox`, READY), built from the Git connection.
   - Aliases: `project-trustflow-git-tf-sandbox-team-kenji.vercel.app` and `tf-sandbox.loveharu.ca`.
   - The index loads (200, through Vercel's authenticated fetch).
   - **Not yet verified:** that the bundle carries the E2E ref. It needs a public fetch, which the login wall blocks.
   - Undo: delete the deployment.
4. **Project domain `tf-sandbox.loveharu.ca`**, Git branch `tf-sandbox` (verified for the project, `misconfigured: true` until DNS).
   - Undo: remove the domain from the project.

## DNS (not done: Cloudflare needs Kenji's login; no CLI or token here)
- Cloudflare zone `loveharu.ca`, record **`CNAME tf-sandbox` → `8d192466d351185c.vercel-dns-017.com`**, **Proxy status: DNS only** (grey cloud), so Vercel can issue the certificate.
- Vercel's fallback alternative is `cname.vercel-dns.com`.
- Undo: delete the record.

## The blocker, measured
- Over HTTP via Vercel's edge (`--resolve` to 76.76.21.21 and 216.198.79.1): **302 → `https://vercel.com/sso-api?url=https://tf-sandbox.loveharu.ca/…`**.
- HTTPS cannot be tested until DNS exists (no certificate yet). But the redirect is the protection itself, and DNS will not lift it.

## Options (Kenji to choose; none taken)
1. **A separate Vercel project for the sandbox** (recommended).
   - E.g. `trustflow-sandbox`, linked to the same repo with **production branch `tf-sandbox`** and Production env = E2E URL + anon key. Then `tf-sandbox.loveharu.ca` is that project's **production** custom domain, which Standard Protection exempts.
   - No project-wide setting on `project-trustflow` changes, and the real production project is untouched.
   - Cost: a second project, and two builds per update.
   - Move: remove the domain and the two branch env vars from `project-trustflow`, then add them to the new project.
2. **Shareable Link for this one deployment.** No setting change, but the URL changes with every rebuild, and Vercel's agent share links expire.
3. **Change `project-trustflow` Deployment Protection** (e.g. off, or "Only production deployments" off for previews). Project-wide: it exposes every preview. Not recommended.

## Not done (because of the stop)
- The friend walk-through (sign-up, create deal, accept).
- Auth allowlist and Turnstile hostnames: not needed. E2E sign-in is code-based, with no redirect URLs in `src/`, and E2E captcha is off.

## Production unchanged
`https://project-trustflow.vercel.app` is 200, and its bundle contains the production ref, not E2E's. `npm run smoke:prod` passed: 16 checks, 0 failed. No push to `main`.
