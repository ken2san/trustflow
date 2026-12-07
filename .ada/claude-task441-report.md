T441: PASS — production `TF_ALLOWED_ORIGINS` set (additive). Both production origins pass CORS and an unlisted one does not. `smoke:prod` passed 16/0 against `https://trustflow.loveharu.ca` and 16/0 against the default `project-trustflow.vercel.app`.

Authority: Kenji 2026-12-06 10:54 PM ET 「ええ、本番のTF_ALLOWED_ORIGINSに今の初期値残してtrustflow.loveharu.ca足せ。両方確かめてsmoke:prodまで」.

## 1. How the list combines (`supabase/functions/_shared/cors.ts`)
`originAllowed(o) = ALLOWED_ORIGINS.has(o) || extraOrigins().has(o)`: a **union**. The secret can only add; it never removes a code default.
- The code defaults (unchanged, always in effect):
  - `https://project-trustflow.vercel.app`
  - `https://project-trustflow-team-kenji.vercel.app`
  - `https://project-trustflow-git-main-team-kenji.vercel.app`
  - `https://trustflow-team-kenji.vercel.app`
  - `https://trustflow-git-main-team-kenji.vercel.app`
  - `http://localhost:5173`
  - `http://127.0.0.1:5173`
- `TF_ALLOWED_ORIGINS` is read on each call, so no redeploy is needed.

## 2. Production secret (`fqgpzhwvvfsxswlnbbgg`, per `scripts/r14/lib.mjs` PROD)
- **Before:** `TF_ALLOWED_ORIGINS` **absent** (checked by name). The effective list was the 7 defaults above.
- **After** (2026-12-07T03:55:23Z, `supabase secrets set`, exit 0): `TF_ALLOWED_ORIGINS=https://project-trustflow.vercel.app,https://trustflow.loveharu.ca`. The effective list is the 7 defaults plus `https://trustflow.loveharu.ca`. `project-trustflow.vercel.app` is also listed explicitly, as asked.
- **Undo:** `supabase secrets unset TF_ALLOWED_ORIGINS --project-ref fqgpzhwvvfsxswlnbbgg`, which restores the exact previous state.

## 3. Preflight (`OPTIONS …/functions/v1/validate-invite-token`)

| Origin | Result |
|---|---|
| `https://trustflow.loveharu.ca` | 200, `access-control-allow-origin: https://trustflow.loveharu.ca` ✓ |
| `https://project-trustflow.vercel.app` | 200, `access-control-allow-origin: https://project-trustflow.vercel.app` ✓ |
| `https://evil.example.com` (control) | 200, **no** ACAO ✓ |

## 4. smoke:prod
- **Prerequisite:** DNS `trustflow.loveharu.ca` → CNAME `8d192466d351185c.vercel-dns-017.com`. The site returns 200 with a valid certificate.
- **`TF_PROD_URL=https://trustflow.loveharu.ca npm run smoke:prod`:** exit 0, **16 checks, 0 failed**.
  - The bundle points at the production project; CAPTCHA is enforced and the site key is present (`0x4AAAAAAF…`); every live function is serving and every retired one stays 404; `llms.txt` and `agent-protocol.md` are served.
  - As always, it skipped the contract-create refusal probes (`--backstops-verified`).
- **Default `npm run smoke:prod`** (vercel.app), one run: exit 0, 16 checks, 0 failed.

## Notes
- `smoke:prod` checks the site key and CAPTCHA enforcement, **not** whether the Turnstile widget accepts the new hostname. That is the Cloudflare widget hostname list (棟梁's step). A real sign-in on `trustflow.loveharu.ca` would confirm it.
- R14's `secrets-read --expect` lists for production now need `TF_ALLOWED_ORIGINS` added.
- The first-visit onboarding bug (an invite is lost after the intro; T438/T440) applies on this domain too.
- No code, deploys, migrations, SQL, other secrets or E2E changes. No push.
