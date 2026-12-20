// Tamper-evidence P4 registration runner (runbook .ada/prod-tamper-evidence-runbook.md R1, R3 dual-pin, P4; Route A
// batch 5). Shared by scripts/prod-setup-keys.mjs and scripts/prod-pin-incident.mjs. Production only, through the
// C-prod channel of scripts/lib/prodTamper.mjs (guarded commands, owner password only in the psql child env, pinned CA).
// Run only by Kenji under the 🔑 for P4 (or the incident's execution 🔑); P4 is the point of no return.
//
// Dual-pin check (R3), before anything connects:
//   - HEAD = the quoted child pin (PIN_REG or PIN_INC); the parent pin (PIN_REL or PIN_REG) is its ancestor;
//   - `git diff --name-status <parent> <child>` is exactly `A <filled sql>` and `M <manifest>`;
//   - the child manifest equals the quoted digest; every earlier section is byte-equal (canonical JSON) to the parent's;
//   - the new section's constants derive from its public keys, and the committed filled file equals the template
//     (committed at the child) rendered with them, byte for byte;
//   - the release-only check (prodTamper.releaseCheck) at the child.
// Then DNS (production's and E2E's AAAA sets, both non-empty and disjoint), one psql session (probe → pre-read → apply →
// readback; see prodRegistration.buildSessionScript), and the runbook's exit for the outcome. Never retries.
import { spawnSync } from 'node:child_process'
import { promises as dns } from 'node:dns'
import { E2E, guardCommand, refuseForeignTarget } from '../r14/lib.mjs'
import { canonicalJson } from '../local-proof/p0aPolicySnapshot.mjs'
import { MANIFEST_PATH, PROD, R14Error, checkProdCa, execGuarded, fail, prodConnInfo, releaseCheck, save, withOwnerPassword } from './prodTamper.mjs'
import {
  EXIT, buildSessionScript, checkAddressSets, classifySession, incidentConstants, isExactIncidentPost, isExactSetup, renderTemplate, setupConstants,
} from './prodRegistration.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const SHA40 = /^[0-9a-f]{40}$/
const sameJson = (a, b) => a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b)

/** The two P4 kinds: which section, filled file, template, constants and exact post-state each uses. */
export const KINDS = Object.freeze({
  setup: Object.freeze({ section: 'registration', earlier: ['release'], filled: 'ops/prod/prod-checkpoint-setup-keys.sql',
    template: 'ops/prod/prod-checkpoint-setup-keys.template.sql', label: 'p4-setup' }),
  incident: Object.freeze({ section: 'incident', earlier: ['release', 'registration'], filled: 'ops/prod/prod-pin-incident.sql',
    template: 'ops/prod/prod-pin-incident.template.sql', label: 'p4-incident' }),
})

/** Constants for a kind from the child manifest (registration keys; incident's wrong pin and reason). */
export function constantsFor(kind, manifest) {
  const reg = manifest.registration
  if (!reg || typeof reg !== 'object') fail('registration_section_missing')
  const terminalVersion = manifest.release.terminal_migration_version
  if (kind === 'setup') return setupConstants({ signingPublicKey: reg.signing_public_key, recoveryPublicKey: reg.recovery_public_key, terminalVersion })
  const inc = manifest.incident
  if (!inc || typeof inc !== 'object') fail('incident_section_missing')
  return incidentConstants({ signingPublicKey: reg.signing_public_key, recoveryPublicKey: reg.recovery_public_key, terminalVersion,
    wrongPinFingerprint: inc.wrong_pin_fingerprint, reason: inc.reason })
}

/** R3 dual-pin check (no database contact). Returns { constants, filledSql, release }. */
export function dualPinCheck(ctx, { kind, pin, parentPin, manifestSha256 }) {
  const k = KINDS[kind]
  if (!k) fail('kind_invalid')
  if (!SHA40.test(pin ?? '') || !SHA40.test(parentPin ?? '')) fail('pins_required')
  if (!HEX64.test(manifestSha256 ?? '')) fail('manifest_sha256_required')
  const anc = execGuarded(ctx, 'git', ['merge-base', '--is-ancestor', parentPin, pin], { allowFail: true })
  if (anc.status !== 0) fail('parent_not_ancestor')
  const diff = execGuarded(ctx, 'git', ['diff', '--name-status', parentPin, pin]).stdout.split('\n').filter(Boolean).sort()
  if (JSON.stringify(diff) !== JSON.stringify([`A\t${k.filled}`, `M\t${MANIFEST_PATH}`].sort())) fail('dual_pin_diff_not_exact')
  const rel = releaseCheck(ctx, { pin, manifestSha256 }) // HEAD = pin, clean tree, release artifacts, CLI, migrations
  const show = (p, file) => {
    const r = execGuarded(ctx, 'git', ['show', `${p}:${file}`], { allowFail: true })
    if (r.status !== 0) fail(`not_committed:${file}`)
    return r.stdout
  }
  let child, parent
  try { child = JSON.parse(show(pin, MANIFEST_PATH)); parent = JSON.parse(show(parentPin, MANIFEST_PATH)) } catch (e) {
    if (e instanceof R14Error) throw e
    fail('manifest_not_json')
  }
  for (const s of k.earlier) if (!sameJson(child[s], parent[s])) fail(`earlier_section_changed:${s}`)
  if (Object.hasOwn(parent, k.section)) fail(`section_already_in_parent:${k.section}`)
  const allowed = new Set(['status', 'release', 'registration', ...(kind === 'incident' ? ['incident'] : [])])
  if (!Object.keys(child).every(x => allowed.has(x)) || !Object.hasOwn(child, k.section)) fail('manifest_sections_unexpected')
  let constants
  try { constants = constantsFor(kind, child) } catch (e) {
    if (e instanceof R14Error) throw e
    fail(`constants_invalid:${e.message}`)
  }
  for (const [field, name] of [['signing_key_id', 'PROD_SIGNING_KEY_ID'], ['recovery_key_id', 'PROD_RECOVERY_KEY_ID'],
    ['recovery_fingerprint', kind === 'setup' ? 'PROD_RECOVERY_FINGERPRINT' : 'CORRECT_PIN_FINGERPRINT']]) {
    if (child.registration[field] !== constants[name]) fail(`registration_derivation_mismatch:${field}`)
  }
  const filledSql = show(pin, k.filled)
  let rendered
  try { rendered = renderTemplate(show(pin, k.template), constants) } catch (e) {
    if (e instanceof R14Error) throw e
    fail(`template_render_failed:${e.message}`)
  }
  if (rendered !== filledSql) fail('filled_file_not_template_render')
  return { constants, filledSql, release: rel }
}

/** Production's and E2E's AAAA sets (DNS only; no connection). */
export async function resolveSets(resolve6 = name => dns.resolve6(name)) {
  const look = async name => { try { return await resolve6(name) } catch { return [] } }
  return checkAddressSets(await look(`db.${PROD.ref}.supabase.co`), await look(`db.${E2E.ref}.supabase.co`))
}

/** psql with the script on stdin (never a file it reopens); the default for `runInput`. */
export const defaultRunInput = (cmd, args, { env, input }) => {
  const r = spawnSync(cmd, args, { env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}
const CHILD_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM']

/**
 * One P4 run: dual-pin check, DNS, one psql session, classification. Returns { exit, reason, ... } with the runbook's
 * exit; never throws for a database outcome (only for a refusal before any contact, which main maps to exit 2).
 */
export async function runRegistration(ctx, { kind, pin, parentPin, manifestSha256, resolve6, runInput = defaultRunInput }) {
  const { constants, filledSql, release } = dualPinCheck(ctx, { kind, pin, parentPin, manifestSha256 })
  const sets = await resolveSets(resolve6)
  if (!sets.ok) fail(`dns:${sets.reason}`)
  const script = buildSessionScript(filledSql, { allowed: sets.prod })
  const k = KINDS[kind]
  save(ctx, `${k.label}-session.sql`, script) // evidence only; psql receives the verified in-memory bytes on stdin
  const ca = checkProdCa(ctx)
  const args = ['-X', '-w', '-v', 'ON_ERROR_STOP=1', '-At', prodConnInfo(ca), '-f', '-']
  guardCommand(PROD, 'psql', args)
  let dispatched = false
  let r
  try {
    r = withOwnerPassword(ctx, pw => {
      const env = { ...Object.fromEntries(CHILD_ENV.filter(x => ctx.env[x] !== undefined).map(x => [x, ctx.env[x]])), ...pw }
      dispatched = true
      return runInput('psql', args, { env, input: script })
    })
  } catch (e) {
    if (!dispatched) throw e // the credential read failed: nothing was sent
    r = { status: null, stdout: '', stderr: '' } // lost after dispatch: classified UNKNOWN
  }
  try { save(ctx, `${k.label}-session.stdout.txt`, r.stdout ?? '') } catch { /* evidence only; the classification decides */ }
  const isExact = kind === 'setup' ? s => isExactSetup(s, constants) : (s, pre) => isExactIncidentPost(s, constants, pre)
  const c = classifySession(r, { isExact, expectedTerminal: release.release.terminal_migration_version, allowed: sets.prod })
  return { exit: c.exit, reason: c.reason, kind, signing_key_id: constants.PROD_SIGNING_KEY_ID, recovery_key_id: constants.PROD_RECOVERY_KEY_ID }
}

/** CLI for both entry points: one JSON line; exit code = the runbook's P4 exit. */
export async function registrationMain({ kind, argv = process.argv.slice(2), env = process.env, ctxFactory, resolve6, out = s => console.log(s),
  exit = c => process.exit(c) }) {
  try {
    refuseForeignTarget(PROD, argv, env)
    const opts = {}
    for (let i = 0; i < argv.length; i += 2) {
      const key = argv[i]?.slice(2)
      if (!argv[i]?.startsWith('--') || !['run-dir', 'pin', 'parent-pin', 'manifest-sha256'].includes(key) || argv[i + 1] === undefined || Object.hasOwn(opts, key)) {
        fail(`bad_argument:${argv[i] ?? ''}`)
      }
      opts[key] = argv[i + 1]
    }
    const ctx = ctxFactory({ runDir: opts['run-dir'], env })
    const r = await runRegistration(ctx, { kind, pin: opts.pin, parentPin: opts['parent-pin'], manifestSha256: opts['manifest-sha256'], resolve6 })
    out(JSON.stringify({ target: PROD.name, op: KINDS[kind].label, ...r }))
    exit(r.exit)
  } catch (e) {
    out(JSON.stringify({ target: PROD.name, op: KINDS[kind]?.label ?? kind, ok: false, exit: EXIT.REFUSED, error: e instanceof R14Error ? e.label : 'unexpected_error' }))
    exit(EXIT.REFUSED)
  }
}
