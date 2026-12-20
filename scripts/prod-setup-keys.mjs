#!/usr/bin/env node
// Tamper-evidence P4 setup keys and pin (runbook P4; the point of no return). Production only;
// refuses the E2E ref, --linked or a credential in the environment first. Run only by Kenji under the 🔑 for this step:
//   node scripts/prod-setup-keys.mjs --run-dir <0700 dir outside the repo> --pin <PIN_REG> --parent-pin <PIN_REL> --manifest-sha256 <hex>
// Dual-pin check, DNS, one psql session (probe → pre-read → apply → readback); see scripts/lib/prodRegistrationRun.mjs.
// Exit: 0 exact; 2 refused before any write; 3 database refused (rolled back); 4 unknown (never retry, R6);
// 5 readback not exact (incident, R6); 6 exact but event/deal counts changed (Kenji decides).
import { pathToFileURL } from 'node:url'
import { makeContext } from './lib/prodTamper.mjs'
import { registrationMain } from './lib/prodRegistrationRun.mjs'

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) registrationMain({ kind: 'setup', ctxFactory: o => makeContext(o) })
