T440: PASS — the E2E allowed origins now include both sandbox URLs, CORS is verified, and a friend accepted a deal on `https://tf-sandbox.loveharu.ca` (the deal is `TERMS_ACCEPTED`). Blocker 2 still bites first-time invitees.

## 1. E2E `TF_ALLOWED_ORIGINS` (E2E `yqjtawffpesplqyurlpj` only)
- **Before:** the secret was **absent**: E2E secret names were only `SUPABASE_*`, confirmed live before setting. The effective allowlist was only `cors.ts`'s hardcoded list (production vercel.app aliases + `http://localhost:5173`, `http://127.0.0.1:5173`). So nothing extra existed to preserve.
- **After:** `TF_ALLOWED_ORIGINS=https://tf-sandbox.loveharu.ca,https://tf-sandbox.vercel.app` (`supabase secrets set`, exit 0). The hardcoded list still applies on top.
- **Undo:** `supabase secrets unset TF_ALLOWED_ORIGINS --project-ref yqjtawffpesplqyurlpj`, which restores the previous state exactly. Any E2E baseline that compares exact secret names needs `TF_ALLOWED_ORIGINS` added.

## 2. CORS preflight (`OPTIONS validate-invite-token`)

| Origin | `Access-Control-Allow-Origin` |
|---|---|
| `https://tf-sandbox.loveharu.ca` | ✓ echoed |
| `https://tf-sandbox.vercel.app` | ✓ echoed |
| `http://localhost:5173` (existing) | ✓ still echoed |
| `https://evil.example.com` (control) | none |

## 3. Friend re-walk (headless, fresh browsers; owner = the E2E test earner's leftover draft `a204fa08-0fcc-4d10-af9c-aa73f133b5e8`)
- **Returning visitor (intro already seen): works.**
  - Invite page "YOU'VE BEEN INVITED — Sandbox owner (test) is offering to do this work for you".
  - Review Agreement → name + email + consent → **"Agreement accepted — Your acceptance of Sandbox walk-through 2026-12-06 has been timestamped and recorded."**
  - Owner-side readback: `AWAITING_ACCEPTANCE` → **`TERMS_ACCEPTED`**, invite used, `hirer_email` recorded.
- **First-time visitor: Blocker 2 still bites.** Opening the invite link shows the onboarding intro. After it ("Next" ×3), the friend lands on "Contracts — No contracts yet" and **the invite is gone**. Workaround: open the invite link a second time after the intro. Fixing it is a code change: skip onboarding or keep the invite view when `?token=` is present. Not done here.

## Left on E2E
- `a204fa08…` is now an accepted test deal.
- Three unaccepted test drafts remain from T438: `4af55b54…`, `5c6577db…`, `4f7026c4…`.
- No flags, gate, production, Vercel or Cloudflare changes. No code change, no push.
