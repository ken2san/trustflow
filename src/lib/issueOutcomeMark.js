// src/lib/issueOutcomeMark.js
//
// The unknown-outcome mark for credential issuance (B4; Codex T239, T243, T245).
//
// One sessionStorage record per (contract, issuer account) says either "an
// issue request is in flight" (`attempt`) or "an earlier request got no clear
// answer and may have created a credential" (`warned`), or both. It survives a
// reload in the same tab, so a credential the user never saw cannot be issued
// twice by accident. It holds nothing secret: no token, hash, scopes or session.
//
// Every write is read back; a caller that cannot record or read the mark must
// not send. A value this module did not write (corrupt, older version) reads
// as a warning with an unknown time, never as "no mark".

const PREFIX = 'tf.credentialIssue.v2:'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// The owner key is unchanged from B4, so marks already in a tab stay readable.
// A counterpart's mark lives under its own key: the same account may hold the
// owner side of one deal and the counterpart side of another, and the client
// cannot know the server will refuse both sides on one deal (Codex T251).
export const markKey = (contractId, issuerId, kind = 'owner_account') => (
  kind === 'counterpart_account'
    ? `${PREFIX}counterpart:${contractId}:${issuerId}`
    : `${PREFIX}${contractId}:${issuerId}`
)

export function defaultMarkStorage() {
  try {
    return globalThis.sessionStorage ?? null
  } catch {
    return null
  }
}

const isIsoOrNull = v => v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)))

const UNREADABLE = Object.freeze({ warned: true, warnAt: null, attempt: null, attemptAt: null })

function parseRecord(raw) {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    return UNREADABLE
  }
  if (!value || typeof value !== 'object' || value.v !== 2) return UNREADABLE
  const keys = Object.keys(value).sort().join(',')
  if (keys !== 'attempt,attemptAt,v,warnAt,warned') return UNREADABLE
  const { warned, warnAt, attempt, attemptAt } = value
  if (typeof warned !== 'boolean' || !isIsoOrNull(warnAt) || !isIsoOrNull(attemptAt)) return UNREADABLE
  if (attempt !== null && (typeof attempt !== 'string' || !UUID_RE.test(attempt))) return UNREADABLE
  if ((attempt === null) !== (attemptAt === null)) return UNREADABLE
  if (!warned && (warnAt !== null || attempt === null)) return UNREADABLE
  return { warned, warnAt, attempt, attemptAt }
}

/**
 * @returns {{ ok: true, record: null | { warned: boolean, warnAt: string|null, attempt: string|null, attemptAt: string|null } } | { ok: false }}
 *   `ok: false` means the mark could not be read, so the caller must not send.
 */
export function readMark(contractId, issuerId, storage = defaultMarkStorage(), kind = 'owner_account') {
  if (!storage) return { ok: false }
  let raw
  try {
    raw = storage.getItem(markKey(contractId, issuerId, kind))
  } catch {
    return { ok: false }
  }
  if (raw === null || raw === undefined) return { ok: true, record: null }
  return { ok: true, record: parseRecord(raw) }
}

/** Write the record and read it back. Returns false if either step fails. */
export function writeMark(contractId, issuerId, record, storage = defaultMarkStorage(), kind = 'owner_account') {
  if (!storage) return false
  const value = JSON.stringify({
    v: 2,
    warned: record.warned,
    warnAt: record.warnAt,
    attempt: record.attempt,
    attemptAt: record.attemptAt,
  })
  const key = markKey(contractId, issuerId, kind)
  try {
    storage.setItem(key, value)
    return storage.getItem(key) === value
  } catch {
    return false
  }
}

/** Remove the record and confirm it is gone. */
export function clearMark(contractId, issuerId, storage = defaultMarkStorage(), kind = 'owner_account') {
  if (!storage) return false
  const key = markKey(contractId, issuerId, kind)
  try {
    storage.removeItem(key)
    return storage.getItem(key) === null
  } catch {
    return false
  }
}
