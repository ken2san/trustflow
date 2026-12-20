// DRAFT (P0a-runner-core, 2026-12-10): pure guard core for a read-only E2E
// session. Not wired into any runner and has no real database, network or CLI
// adapter. The caller injects a session object exposing `identity()`; this
// module never opens a connection, runs SQL or reads a credential.
//
// Contract (from .ada/codex-report-p0a-runner-reuse.md):
// - the session's observed identity (user, canonical address, TLS on, TLS
//   version, read-only) must equal the explicit expectation BEFORE the baseline
//   callback runs, on the same session object, and again after it;
// - the state-read result must match the approved reference exactly: ordered
//   history, and the approved count tables, where a missing table ("absent") is
//   never treated as zero;
// - every outcome is `{ status, reason }` with a fixed reason code; no observed
//   value, raw row, address or error text is returned or logged.
import { isIP } from 'node:net'

/** D1's approved count tables (marks = checkpoint_unanchorable). */
export const APPROVED_D1_COUNT_TABLES = Object.freeze([
  'checkpoints', 'checkpoint_anchors', 'signing_keys', 'checkpoint_recovery_pins', 'checkpoint_unanchorable',
])

/** Every table state-read.sql reports (ops/prod/state-read.sql:67–75). */
const STATE_TABLES = Object.freeze([
  'signing_keys', 'checkpoints', 'checkpoint_anchors', 'checkpoint_unanchorable',
  'checkpoint_recovery_pins', 'checkpoint_recovery_pin_revocations',
])

const IDENTITY_KEYS = ['address', 'readOnly', 'ssl', 'tlsVersion', 'user']
const EXPECTED_KEYS = ['addresses', 'forbiddenAddresses', 'readOnly', 'tlsVersions', 'user']
const STATE_KEYS = ['deal_count', 'event_count', 'history', 'tables']
const VERSION = /^\d{14}$/
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const sameKeys = (o, keys) => isPlain(o) && JSON.stringify(Object.keys(o).sort()) === JSON.stringify(keys)
const isCount = v => Number.isSafeInteger(v) && v >= 0
const nonEmptyString = v => typeof v === 'string' && v.length > 0
/**
 * A dense array of 14-digit version strings: every index 0..length-1 is an own
 * property holding a version, and there are no other own enumerable keys.
 * An explicit index loop, because every/some skip holes.
 */
function isVersionList(h) {
  if (!Array.isArray(h) || Object.keys(h).length !== h.length) return false
  for (let i = 0; i < h.length; i++) {
    if (!Object.hasOwn(h, i) || typeof h[i] !== 'string' || !VERSION.test(h[i])) return false
  }
  return true
}

/** Index-by-index equality of two lists already checked by isVersionList. */
function sameVersionList(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

/** Canonical text of an IPv4/IPv6 literal, or null. No hostnames, zones or padding. */
export function canonicalAddress(a) {
  if (typeof a !== 'string' || a !== a.trim() || a.includes('%')) return null
  const fam = isIP(a)
  if (fam === 4) return IPV4.test(a) ? a : null
  if (fam === 6) {
    try {
      return new URL(`http://[${a}]/`).hostname.slice(1, -1)
    } catch {
      return null
    }
  }
  return null
}

function canonicalSet(list) {
  if (!Array.isArray(list)) return null
  const out = list.map(canonicalAddress)
  return out.includes(null) ? null : new Set(out)
}

function validExpected(expected) {
  if (!sameKeys(expected, EXPECTED_KEYS)) return null
  const allowed = canonicalSet(expected.addresses)
  const forbidden = canonicalSet(expected.forbiddenAddresses)
  if (!allowed || allowed.size === 0 || !forbidden || forbidden.size === 0) return null
  if ([...allowed].some(a => forbidden.has(a))) return null
  if (!nonEmptyString(expected.user) || expected.readOnly !== true) return null
  if (!Array.isArray(expected.tlsVersions) || expected.tlsVersions.length === 0
      || !expected.tlsVersions.every(nonEmptyString)) return null
  return { allowed, forbidden, user: expected.user, tlsVersions: expected.tlsVersions }
}

/** Exact identity check. Returns `{ ok: true }` or `{ ok: false, reason }`. */
export function checkIdentity(observed, expected) {
  const exp = validExpected(expected)
  if (!exp) return { ok: false, reason: 'expected_invalid' }
  if (!sameKeys(observed, IDENTITY_KEYS)
      || typeof observed.user !== 'string' || typeof observed.address !== 'string'
      || typeof observed.ssl !== 'boolean' || typeof observed.readOnly !== 'boolean'
      || typeof observed.tlsVersion !== 'string') {
    return { ok: false, reason: 'identity_shape_invalid' }
  }
  const addr = canonicalAddress(observed.address)
  if (addr === null) return { ok: false, reason: 'identity_address_invalid' }
  if (exp.forbidden.has(addr)) return { ok: false, reason: 'identity_address_forbidden' }
  if (!exp.allowed.has(addr)) return { ok: false, reason: 'identity_address_not_expected' }
  if (observed.user !== exp.user) return { ok: false, reason: 'identity_user_mismatch' }
  if (observed.ssl !== true) return { ok: false, reason: 'identity_tls_off' }
  if (!exp.tlsVersions.includes(observed.tlsVersion)) return { ok: false, reason: 'identity_tls_version_not_allowed' }
  if (observed.readOnly !== true) return { ok: false, reason: 'identity_not_read_only' }
  return { ok: true }
}

function validApproved(approved) {
  if (!sameKeys(approved, ['counts', 'history'])) return false
  if (!isVersionList(approved.history) || approved.history.length === 0) return false
  if (!sameKeys(approved.counts, [...APPROVED_D1_COUNT_TABLES].sort())) return false
  return APPROVED_D1_COUNT_TABLES.every(t => isCount(approved.counts[t]))
}

function validState(s) {
  if (!sameKeys(s, STATE_KEYS)) return false
  if (!isVersionList(s.history)) return false
  if (!sameKeys(s.tables, [...STATE_TABLES].sort())) return false
  if (!STATE_TABLES.every(t => isCount(s.tables[t]) || s.tables[t] === 'absent')) return false
  return isCount(s.event_count) && isCount(s.deal_count)
}

/** Compare a parsed state-read result with the approved reference. */
export function compareStateRead(state, approved) {
  if (!validApproved(approved)) return { ok: false, reason: 'approved_invalid' }
  if (!validState(state)) return { ok: false, reason: 'state_shape_invalid' }
  if (!sameVersionList(state.history, approved.history)) {
    return { ok: false, reason: 'history_mismatch' }
  }
  for (const t of APPROVED_D1_COUNT_TABLES) {
    if (state.tables[t] === 'absent') return { ok: false, reason: `table_absent:${t}` }
    if (state.tables[t] !== approved.counts[t]) return { ok: false, reason: `count_mismatch:${t}` }
  }
  return { ok: true }
}

const stop = reason => ({ status: 'STOP', reason })

/** A detached, frozen deep copy of plain JSON data, so later mutation by a caller or adapter has no effect. */
const snapshot = v => Object.freeze(JSON.parse(JSON.stringify(v)))

/**
 * Validate and snapshot the policy (expectation and approved reference), then
 * identity, then the baseline callback on the same session object, then identity
 * again compared with the snapshot of the first, then the comparison against the
 * snapshotted reference. The callback is never called unless all of that passed.
 * Physical connection continuity behind `session` is the adapter's responsibility.
 */
export async function runGuardedRead(session, options, baseline) {
  if (!session || typeof session.identity !== 'function') return stop('session_invalid')
  if (typeof baseline !== 'function') return stop('baseline_invalid')
  if (!isPlain(options)) return stop('options_invalid')

  let expected, approved
  try {
    expected = snapshot(options.expected)
    approved = snapshot(options.approved)
  } catch {
    return stop('options_invalid')
  }
  if (!validExpected(expected)) return stop('expected_invalid')
  if (!validApproved(approved)) return stop('approved_invalid')

  let before
  try {
    before = await session.identity()
  } catch {
    return stop('identity_unavailable')
  }
  const first = checkIdentity(before, expected)
  if (!first.ok) return stop(first.reason)
  const pinned = Object.freeze({
    address: canonicalAddress(before.address), user: before.user, tlsVersion: before.tlsVersion,
  })

  let state
  try {
    state = await baseline(session)
  } catch {
    return stop('baseline_failed')
  }

  let after
  try {
    after = await session.identity()
  } catch {
    return stop('identity_unavailable')
  }
  const second = checkIdentity(after, expected)
  if (!second.ok) return stop(second.reason)
  if (canonicalAddress(after.address) !== pinned.address
      || after.user !== pinned.user || after.tlsVersion !== pinned.tlsVersion) {
    return stop('identity_changed')
  }

  const cmp = compareStateRead(state, approved)
  return cmp.ok ? { status: 'MATCH', reason: null } : stop(cmp.reason)
}
