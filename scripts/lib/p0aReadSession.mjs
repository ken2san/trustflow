// DRAFT (P0a-read-session, 2026-12-10): read-only session adapter around the
// reviewed guard (scripts/lib/p0aReadGuard.mjs). It is NOT wired to any real
// transport: the caller injects a `driver`, and this repo has no Postgres client
// dependency. No live path exists in this file. See the transport decision in
// .ada/claude-report-p0a-read-session.md.
//
// Driver interface (all async; the adapter calls nothing else):
//   driver.connect(params) -> conn          // params built here from the pinned policy only
//   conn.beginReadOnly()                    // one read-only repeatable-read transaction
//   conn.identity() -> { user, address, ssl, tlsVersion, readOnly }   // on that same connection
//   conn.projection('state-read') -> parsed state-read JSON            // fixed, established projection only
//   conn.rollback(), conn.close()       // close() must also abort any operation still in flight
//
// Deadline contract: once the total deadline expires no further driver operation is
// dispatched, any result that settles afterwards is discarded, and teardown
// (rollback, then close even if rollback hangs) is itself time-bounded. The result
// carries `cleanup`: 'confirmed' (both acknowledged), 'unconfirmed' (a step failed,
// timed out, or a connect was still pending at expiry) or 'none' (no connection).
//
// Rules: the target policy is operator-supplied and checked against the
// repository's pinned E2E ref before any connection; trust is never derived from
// the connection. One connection, no reconnect or fallback. Identity gates the
// projection (via the guard). Rollback and close run on every path after a
// connection exists. Results are { status, reason } with fixed reason codes only.
import { E2E_PROJECT_REF } from './e2eGuard.mjs'
import { checkIdentity, compareStateRead, runGuardedRead } from './p0aReadGuard.mjs'

const POLICY_KEYS = ['addresses', 'caSha256', 'database', 'forbiddenAddresses', 'host', 'port', 'projectRef',
  'timeouts', 'tlsVersions', 'user'].sort()
const TIMEOUT_BOUNDS = Object.freeze({ connectMs: 30_000, lockMs: 60_000, statementMs: 300_000, totalMs: 600_000 })
const HEX64 = /^[0-9a-f]{64}$/
const PROJECTION = 'state-read'
/** Upper bound for each teardown step (rollback, close). */
export const TEARDOWN_STEP_MS = 5_000

/** Every reason code this adapter (and the guard it wraps) can return; codes may carry a `:table` suffix. */
export const REASON_CODES = Object.freeze(new Set([
  'driver_invalid', 'options_invalid', 'policy_shape_invalid', 'policy_target_not_e2e', 'policy_host_mismatch',
  'policy_port_invalid', 'policy_database_invalid', 'policy_ca_pin_invalid', 'policy_tls_invalid',
  'policy_timeouts_invalid', 'approved_invalid', 'connect_failed', 'begin_failed', 'deadline_exceeded',
  'cleanup_unconfirmed',
  // from the guard
  'session_invalid', 'baseline_invalid', 'expected_invalid', 'identity_unavailable', 'identity_shape_invalid',
  'identity_address_invalid', 'identity_address_forbidden', 'identity_address_not_expected',
  'identity_user_mismatch', 'identity_tls_off', 'identity_tls_version_not_allowed', 'identity_not_read_only',
  'identity_changed', 'baseline_failed', 'state_shape_invalid', 'history_mismatch', 'table_absent',
  'count_mismatch',
]))

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const sameKeys = (o, keys) => isPlain(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify(keys)
const stop = reason => ({ status: 'STOP', reason })

const expectedOf = p => ({
  user: p.user, addresses: p.addresses, forbiddenAddresses: p.forbiddenAddresses,
  tlsVersions: p.tlsVersions, readOnly: true,
})

/** Validate the operator-supplied target policy. Never fills in defaults. */
export function validatePolicy(p) {
  if (!sameKeys(p, POLICY_KEYS) || typeof p.user !== 'string' || p.user.length === 0) {
    return { ok: false, reason: 'policy_shape_invalid' }
  }
  if (p.projectRef !== E2E_PROJECT_REF) return { ok: false, reason: 'policy_target_not_e2e' }
  if (p.host !== `db.${E2E_PROJECT_REF}.supabase.co`) return { ok: false, reason: 'policy_host_mismatch' }
  if (p.port !== 5432) return { ok: false, reason: 'policy_port_invalid' }
  if (p.database !== 'postgres') return { ok: false, reason: 'policy_database_invalid' }
  if (typeof p.caSha256 !== 'string' || !HEX64.test(p.caSha256)) return { ok: false, reason: 'policy_ca_pin_invalid' }
  if (!Array.isArray(p.tlsVersions) || p.tlsVersions.length !== 1 || p.tlsVersions[0] !== 'TLSv1.3') {
    return { ok: false, reason: 'policy_tls_invalid' }
  }
  const t = p.timeouts
  if (!sameKeys(t, Object.keys(TIMEOUT_BOUNDS).sort())
      || !Object.entries(TIMEOUT_BOUNDS).every(([k, max]) => Number.isSafeInteger(t[k]) && t[k] > 0 && t[k] <= max)) {
    return { ok: false, reason: 'policy_timeouts_invalid' }
  }
  // The guard's own expectation check (non-empty, disjoint, canonical address sets).
  if (checkIdentity(null, expectedOf(p)).reason === 'expected_invalid') return { ok: false, reason: 'policy_shape_invalid' }
  return { ok: true }
}

class Expired extends Error {}

/** Resolve true if `fn()` settles successfully within `ms`, false on rejection, throw or timeout. */
function bounded(fn, ms) {
  return new Promise(resolve => {
    const t = setTimeout(() => resolve(false), ms)
    Promise.resolve().then(fn).then(
      () => { clearTimeout(t); resolve(true) },
      () => { clearTimeout(t); resolve(false) },
    )
  })
}

/** Bounded teardown: rollback, then close regardless of how rollback ended. */
async function dispose(c) {
  const rolledBack = await bounded(() => c.rollback(), TEARDOWN_STEP_MS)
  const closed = await bounded(() => c.close(), TEARDOWN_STEP_MS)
  return rolledBack && closed
}

/**
 * Run the fixed state-read projection once over one read-only connection and
 * compare it with the approved reference.
 * Returns { status: 'MATCH'|'STOP', reason, cleanup: 'confirmed'|'unconfirmed'|'none' }.
 */
export async function runP0aStateRead(driver, options) {
  const early = reason => ({ status: 'STOP', reason, cleanup: 'none' })
  if (!driver || typeof driver.connect !== 'function') return early('driver_invalid')
  if (!isPlain(options)) return early('options_invalid')
  let policy, approved
  try {
    policy = Object.freeze(JSON.parse(JSON.stringify(options.policy)))
    approved = JSON.parse(JSON.stringify(options.approved))
  } catch {
    return early('options_invalid')
  }
  const pv = validatePolicy(policy)
  if (!pv.ok) return early(pv.reason)
  if (compareStateRead(null, approved).reason === 'approved_invalid') return early('approved_invalid')

  const params = Object.freeze({
    host: policy.host, port: policy.port, database: policy.database, user: policy.user,
    tls: { mode: 'verify-full', caSha256: policy.caSha256, minVersion: 'TLSv1.3' },
    readOnly: true,
    connectTimeoutMs: policy.timeouts.connectMs,
    statementTimeoutMs: policy.timeouts.statementMs,
    lockTimeoutMs: policy.timeouts.lockMs,
  })

  let expired = false
  let conn = null
  let connectPending = false

  /** Dispatch only before expiry; discard anything that settles after it. */
  const live = async fn => {
    if (expired) throw new Expired()
    const v = await fn()
    if (expired) throw new Expired()
    return v
  }

  const work = (async () => {
    let c
    connectPending = true
    try {
      c = await driver.connect(params)
    } catch {
      return stop('connect_failed')
    } finally {
      connectPending = false
    }
    if (expired) {
      // Late connection: never used, disposed in the background with bounded steps.
      void dispose(c)
      return stop('deadline_exceeded')
    }
    conn = c
    try {
      await live(() => c.beginReadOnly())
    } catch (e) {
      return stop(e instanceof Expired ? 'deadline_exceeded' : 'begin_failed')
    }
    const session = { identity: () => live(() => c.identity()) }
    return runGuardedRead(session, { expected: expectedOf(policy), approved }, () => live(() => c.projection(PROJECTION)))
  })()

  let timer
  const deadline = new Promise(resolve => {
    timer = setTimeout(() => { expired = true; resolve(stop('deadline_exceeded')) }, policy.timeouts.totalMs)
  })
  const raced = await Promise.race([work, deadline])
  clearTimeout(timer)
  const result = expired ? stop('deadline_exceeded') : raced
  expired = true // nothing may be dispatched from here on, whatever happened

  let cleanup = 'none'
  if (conn) cleanup = (await dispose(conn)) ? 'confirmed' : 'unconfirmed'
  else if (connectPending) cleanup = 'unconfirmed'

  if (result.status === 'MATCH') {
    return cleanup === 'confirmed' ? { status: 'MATCH', reason: null, cleanup } : { status: 'STOP', reason: 'cleanup_unconfirmed', cleanup }
  }
  return { status: 'STOP', reason: result.reason, cleanup }
}
