#!/usr/bin/env node
// Row 14 production entry point: bound to fqgpzhwvvfsxswlnbbgg and nothing else.
// It refuses the E2E ref, --linked, or a credential in the environment before
// doing anything. Runbook: .ada/r14-prod-runbook.md. Run only under Kenji's OK
// for the row that names the operation.
//
//   node scripts/r14/prod-release.mjs <op> --run-dir <0700 dir> [...]
//   fn-read      --label L
//   baseline-functions --label L          (R14-1: exactly the 6 pre-Row 14 slugs)
//   verify-final --label L --b0 <label> --e2e <fn-e2e-m3.json>   (R14-7)
//   secrets-read --label L --expect A,B,C
//   assert-sql   --sql baseline.sql|postapply.sql|quiet.sql --gate true|false [--expect-fail a,b]
//   query-sql    --sql privs.sql|record.sql --label L
//   push         --sha <40-hex>           (pushes exactly <sha>:refs/heads/main to the release repo URL)
//   migrate      --pin <sha>              (gate + dry run only)
//   apply        --pin <sha> --e2e-privs <file> --e2e-privs-sha256 <digest recorded at R14-0c>
//   deploy       --fn F --ezbr <target> --prev <label> --pin <sha>
//   rollback     --fn F --ezbr <B0 ezbr> --prev <label>
//   smoke                                  (preflight, then smoke-production.mjs)
// Exit 0 verified; 1 refused/failed (known state); 3 AMBIGUOUS (reconcile).
import { pathToFileURL } from 'node:url'
import { PROD, baselineFunctions, main, migrate, push, sharedOperations, smoke, verifyFinal } from './lib.mjs'

export const operations = {
  ...sharedOperations,
  push: (ctx, o) => push(ctx, { sha: o.sha }),
  migrate: (ctx, o) => migrate(ctx, { pin: o.pin }),
  apply: (ctx, o) => migrate(ctx, { apply: true, pin: o.pin, e2ePrivs: o['e2e-privs'], e2ePrivsSha256: o['e2e-privs-sha256'] }),
  smoke: ctx => smoke(ctx),
  'baseline-functions': (ctx, o) => baselineFunctions(ctx, o.label ?? 'b0'),
  'verify-final': (ctx, o) => verifyFinal(ctx, { label: o.label ?? 'final', b0Label: o.b0 ?? 'b0', e2eFile: o.e2e }),
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main({ target: PROD, operations })
