// DRAFT (P0a-launch-preflight, 2026-12-10): offline preflight for Option A. It binds
// the exact artifact bytes (psql executable, CA file, projection script), the
// expected identity/target policy and a fixed absolute working directory BEFORE any
// launcher could use them. It reads files and hashes them; it never executes,
// connects to or opens anything else. There is no launcher in this repository.
//
// Manifest (JSON text, exact keys):
//   { version: 1,
//     cwd: '<absolute, canonical directory>',
//     artifacts: [ { role: 'psql'|'ca'|'projection', path, sha256 }, ... exactly one each ],
//     policy: <the operator policy, validated by the reviewed validatePolicy> }
// `path` may be absolute or relative to `cwd`. The projection must be exactly
// `<cwd>/<PROJECTION_PATH>`, the include path the reviewed prototype always uses.
// Every bound path must be the real file (no symlink). The CA bytes must equal the
// policy's caSha256 pin.
//
// WHAT THIS CANNOT GUARANTEE (check-to-use): the result describes the files at the
// moment they were read. Nothing here prevents a file, directory or symlink from
// changing between this check and a later exec/open by a launcher (TOCTOU). Closing
// that window needs the launcher itself, e.g. opening each artifact once and using
// that same handle (hash-then-use from one descriptor), executing from a private
// read-only copy owned by the operator, and re-verifying after use. None of that is
// claimed or implemented here.
import { createHash } from 'node:crypto'
import { readFileSync as fsReadFileSync, realpathSync as fsRealpathSync, lstatSync as fsLstatSync } from 'node:fs'
import path from 'node:path'
import { validatePolicy } from './p0aReadSession.mjs'
import { PROJECTION_PATH } from './p0aPsqlSessionProto.mjs'

export const PREFLIGHT_ROLES = Object.freeze(['psql', 'ca', 'projection'])
const MANIFEST_KEYS = ['artifacts', 'cwd', 'policy', 'version']
const ENTRY_KEYS = ['path', 'role', 'sha256']
const HEX64 = /^[0-9a-f]{64}$/

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const sameKeys = (o, keys) => isPlain(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify(keys)
const sha = b => createHash('sha256').update(b).digest('hex')
const fail = reason => ({ ok: false, reason })

/**
 * Verify a launch manifest against the files on disk and the current working directory.
 * deps (injectable for tests): cwd(), readFileSync, realpathSync, lstatSync.
 * Returns { ok: true, bound } or { ok: false, reason } with a fixed reason code.
 */
export function verifyLaunchPreflight(manifestText, deps = {}) {
  const cwd = deps.cwd ?? (() => process.cwd())
  const readFileSync = deps.readFileSync ?? fsReadFileSync
  const realpathSync = deps.realpathSync ?? fsRealpathSync
  const lstatSync = deps.lstatSync ?? fsLstatSync

  if (typeof manifestText !== 'string' || manifestText.length === 0) return fail('manifest_missing')
  let m
  try {
    m = JSON.parse(manifestText)
  } catch {
    return fail('manifest_malformed')
  }
  if (!sameKeys(m, MANIFEST_KEYS) || m.version !== 1 || !Array.isArray(m.artifacts)) return fail('manifest_shape_invalid')

  // Fixed absolute, canonical working directory, equal to the real cwd.
  if (typeof m.cwd !== 'string' || !path.isAbsolute(m.cwd) || path.normalize(m.cwd) !== m.cwd || m.cwd.endsWith(path.sep)) {
    return fail('cwd_invalid')
  }
  let realManifestCwd, realCwd
  try {
    realManifestCwd = realpathSync(m.cwd)
    realCwd = realpathSync(cwd())
  } catch {
    return fail('cwd_mismatch')
  }
  if (realManifestCwd !== m.cwd || realCwd !== m.cwd) return fail('cwd_mismatch')

  // Identity / target policy through the reviewed validator.
  const pv = validatePolicy(m.policy)
  if (!pv.ok) return fail(pv.reason)

  // Exactly one entry per role, well-formed.
  if (!m.artifacts.every(e => sameKeys(e, ENTRY_KEYS) && typeof e.role === 'string'
      && typeof e.path === 'string' && e.path.length > 0 && typeof e.sha256 === 'string' && HEX64.test(e.sha256))) {
    return fail('artifact_entry_invalid')
  }
  const roles = m.artifacts.map(e => e.role)
  if (roles.length !== PREFLIGHT_ROLES.length || !PREFLIGHT_ROLES.every(r => roles.filter(x => x === r).length === 1)) {
    return fail('artifact_roles_invalid')
  }

  const bound = []
  for (const role of PREFLIGHT_ROLES) {
    const e = m.artifacts.find(x => x.role === role)
    const abs = path.resolve(m.cwd, e.path)
    if (role === 'projection' && !abs.startsWith(m.cwd + path.sep)) return fail(`path_escape:${role}`)
    if (role === 'projection' && abs !== path.join(m.cwd, PROJECTION_PATH)) return fail('projection_path_not_bound')
    let st
    try {
      st = lstatSync(abs)
    } catch {
      return fail(`artifact_missing:${role}`)
    }
    if (st.isSymbolicLink()) return fail(`symlink_refused:${role}`)
    if (!st.isFile()) return fail(`artifact_not_file:${role}`)
    let real
    try {
      real = realpathSync(abs)
    } catch {
      return fail(`artifact_missing:${role}`)
    }
    if (real !== abs) return fail(`symlink_refused:${role}`)
    let bytes
    try {
      bytes = readFileSync(abs)
    } catch {
      return fail(`artifact_missing:${role}`)
    }
    const digest = sha(bytes)
    if (digest !== e.sha256) return fail(`byte_mismatch:${role}`)
    bound.push({ role, path: abs, sha256: digest, size: bytes.length })
  }
  if (bound.find(b => b.role === 'ca').sha256 !== m.policy.caSha256) return fail('ca_pin_mismatch')

  return {
    ok: true,
    bound: Object.freeze({ cwd: m.cwd, artifacts: Object.freeze(bound.map(b => Object.freeze(b))), manifestSha256: sha(manifestText) }),
  }
}
