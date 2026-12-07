T434: STOPPED before any change. Vercel Deployment Protection (Vercel Authentication) is on for every preview. Friends would hit a Vercel login, so there is **no URL yet**. Nothing was created or changed: no env vars, no branch, no deployment, no Supabase or Turnstile settings.

## The blocker (read-only, Vercel `get_project`)
- `project-trustflow` (`prj_T6yXoI5wDvJKNfzlmgWAyF4tErAm`): **`ssoProtection: { enabled: true, deploymentType: "all_except_custom_domains" }`**. Password protection off; trusted IPs off.
- **Effect:** every deployment URL needs a Vercel login, including preview branch aliases such as `project-trustflow-git-<branch>-team-kenji.vercel.app`. **Custom domains** are the only exception.
- Production works publicly because its URL is the project's production domain.
- Where to change it: Vercel → project-trustflow → Settings → **Deployment Protection → Vercel Authentication**.

## Options (Kenji to choose; none taken)
1. **A custom domain for the play branch only** (smallest scope; recommended).
   - Add e.g. `play.loveharu.ca` to the project, assigned to Git branch `play`, plus a DNS CNAME at loveharu.ca's DNS.
   - Under the current `all_except_custom_domains` mode it is public, while every other preview stays protected.
   - **No protection setting changes.** Undo by removing the domain and the CNAME.
2. **A Vercel "Shareable Link" for one deployment.**
   - No project setting changes. The link grants access to that one deployment only.
   - Each rebuild needs a new link, so it is not stable across updates.
3. **Turn Vercel Authentication down or off.**
   - E.g. switch to "Only Production Deployments" or disable it.
   - **Project-wide:** it exposes every preview. Not recommended.

## Everything else checked, ready once (1) or (2) is chosen
- **Captcha:** E2E Auth does **not** enforce captcha right now. A read-only probe `POST /auth/v1/otp` (no token, a `.invalid` address, `create_user:false`) answered `422 otp_disabled`, not `captcha_failed`. So the preview build needs **no Turnstile key and no hostname change**.
  - The production `VITE_TURNSTILE_SITE_KEY` is production-target only, so a preview build doesn't get it.
  - If Kenji turns E2E captcha back on, the widget's hostnames (Cloudflare) must include the play host, and the build needs that widget's site key.
- **Auth redirect allowlist:** the app signs in with emailed **codes only**. `src/` has no `redirectTo`, `emailRedirectTo` or OAuth, so the Site URL/redirect list is not on the sign-in path.
  - Not changed. If the E2E email template includes a link, it points at E2E's Site URL; only that would need updating.
- **Planned setup** (follows the git rule: one main line, with `play` only a pointer):
  - **Preview env vars scoped to Git branch `play` only:** `VITE_SUPABASE_URL` (E2E's public URL) and `VITE_SUPABASE_ANON_KEY` (E2E's anon key, public). Branch-scoped values override the general preview ones, and Production env stays untouched. No service-role key.
  - **Branch `play`:** created at `origin/main`, never committed to, fast-forwarded to `main` when the play site should update. It is a deployment pointer, not a second line of work.
  - **Verify:** `window.__TF_SUPABASE_URL__` must be `https://yqjtawffpesplqyurlpj.supabase.co`; the page loads; the Sign in screen appears.
  - **Undo:** delete the two branch-scoped env vars, the `play` branch and its deployments (and the domain/CNAME, if option 1).
- **Unrelated finding:** the existing general Preview `VITE_SUPABASE_URL` / `ANON_KEY` values are encrypted, and I did not decrypt them. Whatever they point at, the branch-scoped ones would override them for `play`.
