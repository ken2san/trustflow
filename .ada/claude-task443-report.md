T443: PASS — pushed, CI green, production READY, smoke:prod 16/0 on both domains, `tf-sandbox` advanced and READY, and **first-time invitees now land on the invite and can accept it** (finish and skip both verified live on the sandbox).

Authority: Kenji 2026-12-06 11:22 PM ET 「ええ、mainに普通のpush（forceなし）…遊び場で初めての招待をもう一回試させろ。最初の失敗で止めろ」.

| # | Step | Result |
|---|---|---|
| 1 | Pre-checks + push | Tree clean. `main` was 0 behind and 12 ahead of `origin/main` (fast-forward). npm test 2085/2085, lint 0 errors, build OK. **`git push origin main`: `c491d39..abbf626`** (no force). |
| 2 | CI | GHA `verify` run 47748882162 on `abbf626`: **success**. |
| 3 | Production deploy | Vercel `project-trustflow` **`dpl_Aepu61c6oieLcEsJe98WLjJXonvz` READY**, target production, `githubCommitSha abbf626…`. |
| 4 | smoke:prod | Default (`project-trustflow.vercel.app`): **16 checks, 0 failed**. `TF_PROD_URL=https://trustflow.loveharu.ca`: **16 checks, 0 failed** (new bundle `index-BmwSF5t9.js`). |
| 5 | tf-sandbox branch | `origin/tf-sandbox` was an ancestor of `main`. **`git push origin main:tf-sandbox`: `c491d39..abbf626`** (fast-forward, no force). |
| 6 | Sandbox deploy | Vercel `tf-sandbox` **`dpl_3PiDp8aWEm8NstLdPkrCTnozCi9S` READY**, production, `abbf626`. `https://tf-sandbox.loveharu.ca` serves the new bundle `index-3DOHJrr6.js`, E2E ref only (no production ref). |
| 7 | First-time invitee walk | Fresh headless browsers with no stored state, on `https://tf-sandbox.loveharu.ca`; `window.__TF_SUPABASE_URL__` is E2E. Details below. |

**Step 7 detail**
- **Finish the intro**, draft `4af55b54…`:
  - the intro shows;
  - "Next" ×3, then "Start protecting my work";
  - it lands on **"YOU'VE BEEN INVITED"**;
  - Review Agreement → name, email, consent → **"Agreement accepted … timestamped and recorded"**;
  - the deal went `AWAITING_ACCEPTANCE` → **`TERMS_ACCEPTED`**.
- **Skip the intro**, draft `5c6577db…`: the intro shows; "Skip intro" → **lands on the invite**; accepted; **`TERMS_ACCEPTED`**.

The T438 bug is fixed live.

## Notes
- **Step 3 tooling.** The GitHub "Production" deployment lookup for the head SHA never appeared, so I stopped that waiter. With two Vercel projects on the repo, the GitHub environment names now differ per project. READY was confirmed directly in Vercel instead; no action was taken on the deployment.
- **E2E test data now:** `4af55b54`, `5c6577db` and `a204fa08` are accepted test deals; `4f7026c4` is still an unaccepted draft. Owner is the E2E test earner; friend email is `tf-sandbox-friend@example.test`.
- **Report commit.** Written after the push, so it is a **local commit only (not pushed)**.
- No rollback, migrations, SQL, secrets, production data or code changes.
