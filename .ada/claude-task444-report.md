T444: PASS, with step 1 a **no-op (my T441 note was wrong)** and step 2 **UNKNOWN** (headless is challenged; no domain error). Pushed `abbf626..724e55d`; CI green; production `dpl_GQ7SorskBEZvibXhxLRoYqzWhSpe` READY on `724e55d`; `smoke:prod` passed 16/0 on `trustflow.loveharu.ca`.

## 1. R14 expected secret lists: no change needed (correction)
- `secretsRead` (`scripts/r14/lib.mjs:286–294`) compares **only names starting with `ENTRY_`**: `names = rows.map(s => s.name).filter(n => n.startsWith('ENTRY_'))`. `TF_ALLOWED_ORIGINS` is never part of the check, on production or E2E.
- The existing test `r14Wrappers.test.js:123` already lists a non-`ENTRY_` name (`OTHER`) and expects a pass (suite 41/41).
- **Adding `TF_ALLOWED_ORIGINS` to `--expect` would cause `entry_secrets_mismatch`.** So I changed nothing and made no commit.
- My T441 and T440 notes saying the lists "need `TF_ALLOWED_ORIGINS` added" were wrong; this corrects them.

## 2. Turnstile on https://trustflow.loveharu.ca: UNKNOWN (token), no hostname error seen
- Fresh headless Chromium (intro preset), Sign in screen. No email, no account.
- **Widget renders:** `cf-turnstile-response` input present. Network: `api.js` 302 → 200, the challenge-platform frames 200, `challenges.cloudflare.com` frame 200, plus the usual Private Access Token probe 401.
- **No token after 20 s, and no Turnstile error** in the console: no `110200` / "invalid domain".
- **Control:** the same script on `https://project-trustflow.vercel.app`, where Turnstile is known to work, shows the **identical** pattern (widget, frames 200, PAT 401, no token).
- So headless is being challenged interactively, and the new domain behaves exactly like the working one.
- A real interactive sign-in screen in a normal browser would confirm the token. It needs no code to be sent: the widget turning green is enough.

## 3. Push, CI, deploy, smoke
- Tree clean. `main` was 0 behind and 1 ahead (`724e55d`). **`git push origin main`: `abbf626..724e55d`** (no force).
- GHA `verify` run 47750916568: **success**.
- Vercel `project-trustflow` **`dpl_GQ7SorskBEZvibXhxLRoYqzWhSpe` READY**, production, `724e55d`.
- `TF_PROD_URL=https://trustflow.loveharu.ca npm run smoke:prod`: **16 checks, 0 failed**.
- `tf-sandbox` branch left at `abbf626`, as instructed.

**Last commit pushed: `724e55d`.** This report's commit is written after the push and **stays local**.

No force push, rollback, migrations, SQL, secret, production data or app code changes, and no deletions: E2E draft `4f7026c4` and the T435 preview remain.
