#!/usr/bin/env node
// Production readiness gate for sign-checkpoint (runbook .ada/prod-tamper-evidence-runbook.md P7; Route A batch 5). The
// production twin of scripts/check-sign-checkpoint-ready.mjs (E2E, unchanged). Read-only: nothing is written, the
// function is never triggered, no database is read. Fixed target fqgpzhwvvfsxswlnbbgg. Release-only (R3): it runs the
// release check at the quoted PIN_REL first (prodTamper.releaseCheck: committed blobs, clean tree, pinned CLI).
//
// Checks, in the runbook's order; the first failure stops with one `NOT READY: …` line and exit 2:
//   1. deployment: the raw functions-list row (fnObserve) is present, ACTIVE, verify_jwt true; the `--use-api` download
//      is exactly the manifest's bundle (every supabase/functions/ artifact of PIN_REL present, byte-equal by SHA-256,
//      and no other file);
//   2. no auth: POST → 401;
//   3. anon bearer (payload ref fqgpzhwvvfsxswlnbbgg, role anon), no trigger → 401 {"error":"not_authorized"};
//   4. secret names at Edge scope: exactly TF_CHECKPOINT_SIGNING_KEY and TF_CHECKPOINT_TRIGGER_SECRET among TF_CHECKPOINT_*
//      (names only; values and digests are never read or printed);
//   5. READY, printed only after the private work directory is removed.
// Usage (Kenji, under the P7 🔑):
//   SUPABASE_ANON_KEY=<production anon key> node scripts/check-sign-checkpoint-ready-prod.mjs --pin <PIN_REL> --manifest-sha256 <hex>
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { fnObserve } from './lib/fnObserve.mjs'
import { PROD, makeContext, releaseCheck } from './lib/prodTamper.mjs'

export const FUNCTION_URL = `https://${PROD.ref}.supabase.co/functions/v1/sign-checkpoint`
export const REQUIRED_SECRETS = Object.freeze(['TF_CHECKPOINT_SIGNING_KEY', 'TF_CHECKPOINT_TRIGGER_SECRET'])
const BUNDLE_PREFIX = 'supabase/functions/'
const sha256 = b => createHash('sha256').update(b).digest('hex')

export class NotReady extends Error {}

/** The anon key's payload names production and role anon (decoded, not verified; it only selects gateway admission). */
export function anonKeyForProd(key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key)) throw new NotReady('SUPABASE_ANON_KEY is not a JWT')
  let payload
  try { payload = JSON.parse(Buffer.from(key.split('.')[1], 'base64url').toString('utf8')) } catch { throw new NotReady('SUPABASE_ANON_KEY payload is unreadable') }
  if (payload?.ref !== PROD.ref || payload?.role !== 'anon') throw new NotReady(`SUPABASE_ANON_KEY is not the anon key of ${PROD.ref}`)
  return key
}

/** The bundle the manifest pins: every release artifact under supabase/functions/, with its digest. */
export function bundleFromManifest(release) {
  const b = Object.entries(release.release.artifact_sha256).filter(([p]) => p.startsWith(BUNDLE_PREFIX))
  if (!b.some(([p]) => p === `${BUNDLE_PREFIX}sign-checkpoint/index.ts`) || !b.some(([p]) => p === `${BUNDLE_PREFIX}sign-checkpoint/handler.ts`)) {
    throw new NotReady('the manifest does not pin the sign-checkpoint bundle')
  }
  return new Map(b)
}

function filesUnder(dir, deps) {
  const out = []
  const walk = d => {
    for (const name of deps.readdir(d)) {
      const p = path.join(d, name)
      if (deps.isDir(p)) walk(p)
      else out.push(path.relative(dir, p).split(path.sep).join('/'))
    }
  }
  walk(path.join(dir, 'supabase', 'functions'))
  return out.sort()
}

export async function run({ env, pin, manifestSha256, deps, log = console.log }) {
  try {
    let release
    try { release = deps.releaseCheck({ pin, manifestSha256 }) } catch (e) { throw new NotReady(`release check failed (${e?.label ?? 'error'})`) }
    const bundle = bundleFromManifest(release)

    // 1. Deployment first: the raw row, then the download against the pinned bundle.
    const list = deps.cli(['functions', 'list', '--project-ref', PROD.ref, '-o', 'json'])
    let obs
    try { obs = list.status === 0 ? fnObserve(list.stdout, 'sign-checkpoint') : null } catch { obs = null }
    if (!obs) throw new NotReady('the functions list was not readable')
    if (obs.state !== 'present') throw new NotReady('sign-checkpoint is not deployed')
    if (obs.row.status !== 'ACTIVE' || obs.row.verify_jwt !== true) throw new NotReady('sign-checkpoint is not ACTIVE with verify_jwt on')
    const dl = deps.cli(['functions', 'download', 'sign-checkpoint', '--project-ref', PROD.ref, '--use-api'])
    if (dl.status !== 0) throw new NotReady('the deployed function could not be downloaded')
    const files = filesUnder(deps.workdir, deps)
    const extra = files.filter(f => !bundle.has(f))
    const missing = [...bundle.keys()].filter(f => !files.includes(f))
    if (extra.length || missing.length) throw new NotReady(`the download is not the pinned bundle (extra ${extra.length}, missing ${missing.length})`)
    const differing = files.filter(f => sha256(deps.readFile(path.join(deps.workdir, f))) !== bundle.get(f))
    if (differing.length) throw new NotReady(`deployed files differ from PIN_REL: ${differing.join(', ')}`)
    log(`1/4 deployment: ACTIVE, verify_jwt on, ${files.length} files byte-equal to the PIN_REL bundle`)

    // 2. Gateway, no auth.
    const noAuth = await deps.fetch(FUNCTION_URL, { method: 'POST', redirect: 'error' })
    if (noAuth.status !== 401) throw new NotReady(`no-auth call returned ${noAuth.status}, expected 401`)
    log('2/4 gateway: no auth -> 401')

    // 3. Handler, anon bearer, no trigger.
    const anon = anonKeyForProd(env.SUPABASE_ANON_KEY)
    const probe = await deps.fetch(FUNCTION_URL, { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${anon}`, apikey: anon } })
    let body = null
    try { body = JSON.parse(await probe.text()) } catch { body = null }
    if (probe.status !== 401 || JSON.stringify(body) !== '{"error":"not_authorized"}') {
      const shown = body && typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? body.error : 'unreadable'
      throw new NotReady(`anon call without trigger returned ${probe.status} ${shown}, expected 401 not_authorized`)
    }
    log('3/4 handler: anon bearer, no trigger -> 401 not_authorized')

    // 4. Secret names only.
    const sl = deps.cli(['secrets', 'list', '--project-ref', PROD.ref, '-o', 'json'])
    let names = null
    try {
      const v = JSON.parse(sl.stdout)
      names = sl.status === 0 && Array.isArray(v) && v.every(s => s && typeof s.name === 'string') ? v.map(s => s.name) : null
    } catch { names = null }
    if (!names) throw new NotReady('the secrets list was not readable')
    const tf = names.filter(n => n.startsWith('TF_CHECKPOINT_')).sort()
    if (JSON.stringify(tf) !== JSON.stringify([...REQUIRED_SECRETS])) throw new NotReady('TF_CHECKPOINT_* secret names are not exactly the required two')
    log(`4/4 secrets: ${REQUIRED_SECRETS.join(', ')} present (names only)`)
    log(`READY: sign-checkpoint on ${PROD.ref}`)
    return 0
  } catch (e) {
    const why = e instanceof NotReady ? e.message : `unexpected error (${e?.name ?? 'unknown'}); nothing was changed`
    log(`NOT READY: ${why}`)
    return 2
  }
}

/** The whole verdict including the private work directory; READY is printed only after it is removed. */
export async function main({ env, pin, manifestSha256, log = console.log, makeTempDir, removeTempDir, buildDeps, runImpl = run }) {
  let workdir
  try { workdir = makeTempDir() } catch (e) { log(`NOT READY: the private work directory could not be created (${e?.name ?? 'unknown'})`); return 2 }
  const lines = []
  let code
  try { code = await runImpl({ env, pin, manifestSha256, deps: buildDeps(workdir), log: l => lines.push(l) }) } catch (e) {
    lines.push(`NOT READY: unexpected error (${e?.name ?? 'unknown'}); nothing was changed`)
    code = 2
  }
  let removed = true
  try { removeTempDir(workdir) } catch { removed = false }
  if (!removed) {
    for (const l of lines) if (!l.startsWith('READY:')) log(l)
    log(`NOT READY: the private work directory ${workdir} could not be removed; remove it by hand, then re-run`)
    return 2
  }
  for (const l of lines) log(l)
  return code
}

/** The only CLI calls this gate makes: three subcommands, each with the fixed --project-ref, nothing else. */
export function allowedCli(args) {
  const ok = [['functions', 'list', '--project-ref', PROD.ref, '-o', 'json'], ['functions', 'download', 'sign-checkpoint', '--project-ref', PROD.ref, '--use-api'],
    ['secrets', 'list', '--project-ref', PROD.ref, '-o', 'json']]
  return ok.some(a => JSON.stringify(a) === JSON.stringify(args))
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2)
  const opt = k => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined }
  process.exitCode = await main({
    env: process.env, pin: opt('pin'), manifestSha256: opt('manifest-sha256'),
    makeTempDir: () => mkdtempSync(path.join(tmpdir(), 'tf-ready-prod-')),
    removeTempDir: d => rmSync(d, { recursive: true, force: true }),
    buildDeps: workdir => ({
      workdir,
      releaseCheck: o => releaseCheck(makeContext({}), o),
      fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(30_000) }),
      cli: args => {
        if (!allowedCli(args)) return { status: null, stdout: '' }
        const r = spawnSync('supabase', [...args, '--workdir', workdir], { cwd: workdir, encoding: 'utf8',
          env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 })
        return { status: r.status, stdout: r.stdout }
      },
      readdir: d => readdirSync(d),
      isDir: p => {
        // lstat: a symlink in the downloaded tree is refused, never followed.
        const st = lstatSync(p)
        if (st.isSymbolicLink()) throw new NotReady('the download contains a symlink')
        return st.isDirectory()
      },
      readFile: p => readFileSync(p),
    }),
  })
}
