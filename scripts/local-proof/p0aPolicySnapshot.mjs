// LOCAL-ONLY DRAFT (P0a-policy-snapshot, 2026-12-10): immutable validated policy snapshot
// and digest handoff for contract C. It wraps the existing preflight UNCHANGED (for
// compatibility) and reuses the existing validators; there is no connection, launcher or
// process here.
//
// Flow:
//   1. checkManifestWithSnapshot(manifestText, expectedManifestSha256, deps)
//      - the expected manifest digest is supplied separately by the operator (approval);
//      - the SAME manifestText string goes through verifyLaunchPreflight (artifact bytes,
//        cwd, CA pin, policy via validatePolicy) and its returned manifestSha256 must equal
//        the expected digest;
//      - the policy is taken from that same checked text (never re-read from disk, never
//        from the environment), canonicalised, deep-frozen, and digested.
//   2. connectionParamsFromSnapshot(handoff)
//      - accepts ONLY a handoff object issued by step 1 in this process (module-private
//        registry); a separately built policy with its own matching digest is refused;
//      - requires the whole snapshot to be deep-frozen;
//      - recomputes the snapshot digest and refuses a mismatch;
//      - builds parameters ONLY from the snapshot (no process.env, no defaults).
//
// Remaining limits (not solved here):
// - Manifest provenance: correctness depends on the expected digest coming from an
//   independent, approved source; this module only enforces equality with it.
// - Byte-to-use: the preflight hashes artifacts by path at check time; nothing here binds
//   those bytes to a later exec/open (check-to-use remains; see packet §6).
// - The snapshot lives in process memory; same-UID/admin tampering of the process is out
//   of scope (OS trust boundary).
import { createHash } from 'node:crypto'
import { verifyLaunchPreflight } from '../lib/p0aLaunchPreflight.mjs'
import { validatePolicy } from '../lib/p0aReadSession.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const sha = s => createHash('sha256').update(s).digest('hex')

/** Canonical JSON: object keys sorted recursively; arrays keep their order. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`
  }
  return JSON.stringify(v)
}

/** Handoffs issued by checkManifestWithSnapshot; nothing else is accepted downstream. */
const ISSUED = new WeakSet()

const isDeepFrozen = o => o === null || typeof o !== 'object' || (Object.isFrozen(o) && Object.values(o).every(isDeepFrozen))

const deepFreeze = o => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o)
    for (const v of Object.values(o)) deepFreeze(v)
  }
  return o
}

export function checkManifestWithSnapshot(manifestText, expectedManifestSha256, deps = {}) {
  if (typeof expectedManifestSha256 !== 'string' || !HEX64.test(expectedManifestSha256)) {
    return { ok: false, reason: 'expected_manifest_sha_invalid' }
  }
  const pf = verifyLaunchPreflight(manifestText, deps)
  if (!pf.ok) return pf
  if (pf.bound.manifestSha256 !== expectedManifestSha256) return { ok: false, reason: 'manifest_sha_mismatch' }
  // The preflight accepted this exact string, so it parses; take the policy from it.
  const policy = JSON.parse(manifestText).policy
  const again = validatePolicy(policy) // defence in depth with the same reviewed validator
  if (!again.ok) return { ok: false, reason: again.reason }
  const canonical = canonicalJson(policy)
  const snapshot = deepFreeze(JSON.parse(canonical))
  const handoff = Object.freeze({
    bound: pf.bound,
    policySnapshot: snapshot,
    policySha256: sha(canonical),
    manifestSha256: pf.bound.manifestSha256,
  })
  ISSUED.add(handoff)
  return { ok: true, handoff }
}

export function connectionParamsFromSnapshot(handoff) {
  if (!handoff || typeof handoff !== 'object' || !HEX64.test(handoff.policySha256 ?? '')) {
    return { ok: false, reason: 'handoff_invalid' }
  }
  if (!ISSUED.has(handoff)) return { ok: false, reason: 'handoff_not_issued' }
  const s = handoff.policySnapshot
  if (!s || !isDeepFrozen(s)) return { ok: false, reason: 'snapshot_not_frozen' }
  if (sha(canonicalJson(s)) !== handoff.policySha256) return { ok: false, reason: 'snapshot_digest_mismatch' }
  const v = validatePolicy(s)
  if (!v.ok) return { ok: false, reason: v.reason }
  return {
    ok: true,
    policySha256: handoff.policySha256,
    params: Object.freeze({
      host: s.host, port: s.port, database: s.database, user: s.user,
      sslmode: 'verify-full', caSha256: s.caSha256, minTlsVersion: 'TLSv1.3',
      connectTimeoutMs: s.timeouts.connectMs,
      sessionOptions: Object.freeze(['default_transaction_read_only=on', `statement_timeout=${s.timeouts.statementMs}`,
        `lock_timeout=${s.timeouts.lockMs}`, 'client_connection_check_interval=1000']),
    }),
  }
}
