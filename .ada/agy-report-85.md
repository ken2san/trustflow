T85: PASS

R14-6a (`guest-contract-events` deploy to production `fqgpzhwvvfsxswlnbbgg`) **PASS** under `.ada/r14-prod-runbook.md` rev 8 (Kenji OK 2026-12-06 2:49 PM ET). Stopped before R14-6b; no push.

## 1. Deploy Result
- Command: `node scripts/r14/prod-release.mjs deploy --fn guest-contract-events --ezbr 5affc2414d51b2f466f4881efbf0f2b1b04d846c5ea9fca6e958966faa71d56e --prev b0 --pin 7d20bcc --run-dir /tmp/tf-r14-prod.MtSzFe`
- Exit code: **0**
- Wrapper JSON output: `{"target":"production","op":"deploy","ok":true,"fn":"guest-contract-events","version":19,"ezbr":"5affc2414d51b2f466f4881efbf0f2b1b04d846c5ea9fca6e958966faa71d56e"}`
- New version: **v19**
- `ezbr_sha256` vs M3 target: **`5affc2414d51b2f466f4881efbf0f2b1b04d846c5ea9fca6e958966faa71d56e`** (**EXACT MATCH**; all 5 other prod functions unchanged)

## 2. After-Step Checks & Probes
- `$P smoke --run-dir /tmp/tf-r14-prod.MtSzFe`: **PASS** (exit 0; **`16 checks, 0 failed`**, including `ok guest-contract-events is serving — HTTP 401 {"error":"missing_guest_token"}`)
- (Note: `guest-contract-events` has no separate row in the card's Phase 2 Probes table; `$P smoke` is the card's after-6a check and probes `guest-contract-events` directly.)

## 3. Chaining Label for R14-6b
- `--prev`: **`post-guest-contract-events`** (`/tmp/tf-r14-prod.MtSzFe/fn-post-guest-contract-events.json`)

## 4. Git State
- Base `HEAD` during R14-6a: `cecd1b2` (this report + `HANDOFF.md` committed locally on top; not pushed)
