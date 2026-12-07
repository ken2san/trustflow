T436: PARTIAL — https://tf-sandbox.vercel.app is live, public (no Vercel login) and on the E2E backend. The custom domain is **not attached yet**: `tf-sandbox.loveharu.ca` is still on `project-trustflow`, and this MCP has no tool to detach a domain or delete env vars. That takes one dashboard step from Kenji (below), and only then the CNAME.

## Created
- **Vercel project `tf-sandbox`** (`prj_fyQYe2IpJgNecslamyizKurUJ3EG`):
  - linked to `ken2san/trustflow`, framework vite, Node 24.x (to match production; it defaulted to 26.x);
  - protection is the team default, Standard (`all_except_custom_domains`), not changed.
- **Env:** `VITE_SUPABASE_URL` (E2E) and `VITE_SUPABASE_ANON_KEY` (E2E anon, not printed), targets **Production + Preview**. No build in this project can point at production.
- **Production deployment `dpl_3PNNMCwBjhjNWTJrDGQpV5ARFBP7`:** from ref `tf-sandbox` @ `c491d39`, READY, serving `tf-sandbox.vercel.app`.
- **Evidence:**
  - `curl https://tf-sandbox.vercel.app/` → **200, no SSO redirect**;
  - its bundle `assets/index-BieFB0d6.js` contains the E2E ref (`yqjtawffpesplqyurlpj`) and **no** production ref;
  - `window.__TF_SUPABASE_URL__` is set from that single URL, so it is E2E.
- **Deviation: production branch.** The project's production branch is the repo default, **`main`**, not `tf-sandbox`; the create/update API here has no production-branch field.
  - Effect: every push to `main` also redeploys the sandbox from `main`, with E2E env. That is the same "tracks main" behaviour, just automatic.
  - If Kenji wants it pinned instead: Vercel → tf-sandbox → Settings → Git → Production Branch = `tf-sandbox`.
  - The `tf-sandbox` branch (@ `c491d39`, no commits) is then only needed in that case; otherwise it can be deleted (`git push origin :tf-sandbox`).

## Not done (tool gap) — Kenji, in the Vercel dashboard, project **project-trustflow**
1. **Settings → Domains:** remove `tf-sandbox.loveharu.ca` (the branch domain added in T435).
2. **Settings → Environment Variables:** delete the two Preview vars for branch `tf-sandbox` (ids `e6yJBUW0b1tQdmi9` `VITE_SUPABASE_URL`, `ZrqLJnEH3XOBuGMv` `VITE_SUPABASE_ANON_KEY`).
3. **Optional:** delete the T435 preview deployment `dpl_2u721KyV246UaMPv6T3mzp3K1ua5`. It is behind Vercel login and harmless.

After step 1, I (or 棟梁) can attach the domain to `tf-sandbox` with `add_project_domain`; that call currently returns `409 domain_already_in_use`.

## DNS for 棟梁 (Cloudflare, zone loveharu.ca), after the domain is attached to the new project
- **Type `CNAME`, Name `tf-sandbox`, Target `58290a23931472eb.vercel-dns-017.com`, Proxy: DNS only (grey cloud).**
- This is the new project's recommended target; it differs from T435's `8d192466…`, so don't use that one.
- Vercel's fallback target is `cname.vercel-dns.com`.

## Production unchanged
`project-trustflow.vercel.app` is 200, and its bundle has the production ref and no E2E ref. `smoke:prod` passed 16 checks, 0 failed. No production env, deployment, domain or project setting was touched. No push to main.

## Undo
Delete Vercel project `tf-sandbox`, which removes its env, deployments and `tf-sandbox.vercel.app`. Delete branch `tf-sandbox`. Then the `project-trustflow` steps above.
