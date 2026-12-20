#!/usr/bin/env node
// Tamper-evidence production entry point (runbook .ada/prod-tamper-evidence-runbook.md P1, P2, R5, R6, R7). Bound to
// fqgpzhwvvfsxswlnbbgg and nothing else; it refuses the E2E ref, --linked, or a credential in the environment before
// doing anything. Run only by Kenji, under his 🔑 for the step that names the operation:
//
//   node scripts/prod-tamper.mjs <op> --run-dir <0700 dir outside the repo> [...]
//   release-check     --pin <PIN_REL> --manifest-sha256 <hex>          (R1/R3; no database contact)
//   state-read        --pin --manifest-sha256 [--label d-p1]           (P1: R4 + table presence; saves D-P1)
//   functions-read    [--label d-p1] [--expect absent|present]         (P1: R5)
//   edge-secrets-read [--label d-p1]                                   (P1: no TF_CHECKPOINT_* at Edge scope)
//   migrate           --pin --manifest-sha256                          (P2: gate + dry run listing exactly T[k+1..N])
//   apply             --pin --manifest-sha256 --p1 <D-P1 file> --p1-sha256 <hex>   (P2: push + readback verdict)
//   assert-r7         --pin --manifest-sha256 --signer-timezone <tz> --label L     (R7 PASS)
//   reconcile         --pin --manifest-sha256 --label L                (R6)
// Exit 0 verified (unchanged or increased counts recorded); 1 refused/failed (known state); 3 AMBIGUOUS (reconcile,
// never retry); 4 event/deal count decreased since P1 (pre-apply: nothing applied; post-apply: stop for Kenji).
import { pathToFileURL } from 'node:url'
import { main } from './lib/prodTamper.mjs'

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main()
