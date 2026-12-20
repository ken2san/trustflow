#!/usr/bin/env node
// Run evidence E, E2E variant, offline (tamper-evidence runbook section E).
// Reads captured artifact files only: no network, database, CLI or credential.
// The verification is scripts/lib/runEvidenceAdapter.mjs (the project's checkpoint
// and RFC 3161 verifiers, the pinned TSA profiles) feeding the comparator in
// scripts/lib/verifyRunEvidence.mjs.
//
// Not yet here: the production acceptance check (decision 15, the acceptance
// record) and the manifest binding (R1/R3). This tool always prints
// "ACCEPTANCE N/A (E2E)" and must not be used for a production run.
//
// --schema-prefix is the target's last applied tamper migration (an entry of
// TAMPER_MIGRATIONS in scripts/lib/verifyRunEvidence.mjs), taken from the
// manifest or the recorded state read: every table it creates must be present
// in S0 and S1, every later one absent.
//
// USAGE
//   node scripts/verify-run-evidence.mjs --schema-prefix <version> --trigger <file> --s0 <file> --s1 <file> --v <file> --registration <file>
// Exit 0: EVIDENCE PASS. Exit 1: EVIDENCE HOLD (also on any unexpected error,
// which prints only a fixed line). Exit 2: usage error.

import { pathToFileURL } from 'node:url'
import { evaluateFiles } from './lib/runEvidenceAdapter.mjs'

const FILES = ['trigger', 's0', 's1', 'v', 'registration']
const NAMES = ['schema-prefix', ...FILES]
const USAGE = `usage: node scripts/verify-run-evidence.mjs --schema-prefix <version> ${FILES.map(n => `--${n} <file>`).join(' ')}`

export async function main(argv, log = console.log) {
  const args = {}
  for (let i = 0; i < argv.length; i += 2) {
    const name = /^--([\w-]+)$/.exec(argv[i])?.[1]
    if (!NAMES.includes(name) || Object.hasOwn(args, name) || typeof argv[i + 1] !== 'string') { log(USAGE); return 2 }
    args[name] = argv[i + 1]
  }
  if (NAMES.some(n => !Object.hasOwn(args, n))) { log(USAGE); return 2 }
  let result
  try {
    result = await evaluateFiles(args, { schemaPrefix: args['schema-prefix'] })
  } catch {
    // Never reached in normal operation (the adapter contains its own errors); the error text is not printed.
    log('EVIDENCE HOLD: internal_error')
    log('ACCEPTANCE N/A (E2E)')
    return 1
  }
  log(result.evidenceLine)
  log(result.acceptanceLine)
  if (result.authCheck) log(`authenticate: ${result.authCheck.ok ? 'ok' : `failed (${result.authCheck.reason})`}`)
  if (result.anchorCheck) log(`anchor: ${result.anchorCheck.ok ? `ok (${result.anchorCheck.provider}, ${result.anchorCheck.genTime})` : `failed (${result.anchorCheck.reason})`}`)
  if (result.vEvidence) log(`v-evidence: ${JSON.stringify(result.vEvidence)}`)
  return result.ok ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    process.exitCode = await main(process.argv.slice(2))
  } catch {
    console.log('EVIDENCE HOLD: internal_error')
    console.log('ACCEPTANCE N/A (E2E)')
    process.exitCode = 1
  }
}
