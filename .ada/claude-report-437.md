T437: PASS — all 4 steps done with the Vercel CLI (`npx vercel@latest` 68.6.0, logged in as `ken2san-8765` via device approval, team `team-kenji`). No tokens printed, no git push, no project-trustflow production changes.

| # | Step | How | Result |
|---|---|---|---|
| 1 | project-trustflow: remove domain `tf-sandbox.loveharu.ca` | `vercel api /v9/projects/prj_T6yXoI5wDvJKNfzlmgWAyF4tErAm/domains/tf-sandbox.loveharu.ca -X DELETE` (project-scoped; not `vercel domains rm`, which would remove it from the account) | `{}`. Readback domains are exactly `project-trustflow.vercel.app`, `project-trustflow-team-kenji.vercel.app`, `project-trustflow-git-main-team-kenji.vercel.app` (the pre-T435 set) |
| 2 | project-trustflow: delete the two Preview vars on branch `tf-sandbox` | `vercel api /v9/projects/…/env/<id> -X DELETE` | `deleted e6yJBUW0b1tQdmi9 VITE_SUPABASE_URL ['preview'] tf-sandbox`, `deleted ZrqLJnEH3XOBuGMv VITE_SUPABASE_ANON_KEY ['preview'] tf-sandbox`. Readback: no env for branch `tf-sandbox` |
| 3 | tf-sandbox: Production Branch = `tf-sandbox` | `vercel api /v9/projects/prj_fyQYe2IpJgNecslamyizKurUJ3EG/branch -X PATCH -f branch=tf-sandbox`. This endpoint is not in `vercel api list`, but it is the one the dashboard uses. | response `link.productionBranch = tf-sandbox`. Pushes to `main` no longer redeploy the sandbox; move the `tf-sandbox` pointer to update it |
| 4 | tf-sandbox: add `tf-sandbox.loveharu.ca` (production) | Vercel `add_project_domain` (no gitBranch, so production) | `verified: true`, `misconfigured: true` until DNS |

## DNS for 棟梁 (Cloudflare zone loveharu.ca)
- **Type `CNAME`, Name `tf-sandbox`, Target `58290a23931472eb.vercel-dns-017.com`, Proxy: DNS only (grey cloud).**
- Fallback target: `cname.vercel-dns.com`.

## Evidence
- `curl -sI https://tf-sandbox.vercel.app` → **HTTP/2 200**.
- `curl -sI https://project-trustflow.vercel.app` → **HTTP/2 200**.
- The custom domain over HTTP via Vercel's edge (`--resolve` 76.76.21.21) now answers **200**, with no SSO redirect (in T435 it was a 302 to `vercel.com/sso-api`). As a production custom domain, it is exempt from Standard Protection. HTTPS follows once DNS lets Vercel issue the certificate.

## Undo
1. Re-add the domain to project-trustflow with `gitBranch: tf-sandbox` (not wanted).
2. Re-create the two Preview branch vars (not wanted).
3. Set the tf-sandbox production branch back with the same `PATCH …/branch` and `branch=main`.
4. Remove the domain from tf-sandbox with `vercel api /v9/projects/prj_fyQYe2IpJgNecslamyizKurUJ3EG/domains/tf-sandbox.loveharu.ca -X DELETE`.

The CLI login stays on this machine; `npx vercel@latest logout` removes it.

## Notes
- **2FA.** The CLI warned the Vercel account has **no 2FA**. Kenji can enable it at https://vercel.com/account/settings/authentication?setup=authenticator. Recommended, since this account can deploy production.
- **Not committed.** "commit along with any uncommitted .ada files": `.ada/` is git-ignored and holds many unrelated files, including inventories (e.g. `ada-apikey-inventory.md`). So I committed only this report, as before; a blanket force-add could commit sensitive notes.
- **Left over.** The T435 preview deployment `dpl_2u721KyV246UaMPv6T3mzp3K1ua5` still exists on project-trustflow. It is behind Vercel login and has no custom domain now. Delete it if wanted: `vercel remove dpl_2u721KyV246UaMPv6T3mzp3K1ua5`.
