#!/usr/bin/env node
// Row 14 E2E rehearsal entry point: bound to yqjtawffpesplqyurlpj and nothing
// else. It refuses the production ref, --linked, or a credential in the
// environment before doing anything. No push, migrate or smoke here.
//
//   node scripts/r14/e2e-rehearsal.mjs <op> --run-dir <0700 dir> [...]
//   fn-read | secrets-read | assert-sql | query-sql | deploy | rollback
//   (same arguments as prod-release.mjs). R14-0c proves the SQL with
//   `assert-sql --expect-fail <labels>`: exit 0 only on exactly that FAIL line. R14-2: rollback --ezbr = the
//   PRODUCTION B0 ezbr of that function; deploy back --ezbr = its M3 E2E ezbr.
// Exit 0 verified; 1 refused/failed (known state); 3 AMBIGUOUS (reconcile).
import { pathToFileURL } from 'node:url'
import { E2E, main, sharedOperations } from './lib.mjs'

export const operations = { ...sharedOperations }

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main({ target: E2E, operations })
