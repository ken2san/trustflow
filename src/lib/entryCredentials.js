// src/lib/entryCredentials.js
//
// Client boundary for Row 6 (minimal owner credential UI) and Row 10
// (counterpart credential helpers) against the
// `manage-entry-agent-credential` Edge Function.
//
// SECURITY INVARIANTS
// - Default-off UI exposure: `isOwnerCredentialsUiEnabled()` is false unless
//   `VITE_OWNER_CREDENTIALS_UI === 'on'`, keeping the panel unmounted and
//   preventing calls until backend rollout is separately approved.
// - Owner helpers send only `issuer_kind: 'owner_account'` and never send
//   `accept` (forbidden for owner_account by table CHECK and RPC) or `invite`.
// - Counterpart helpers (Row 10, behind the separate default-off
//   `VITE_COUNTERPART_CREDENTIALS_UI`) send only
//   `issuer_kind: 'counterpart_account'`, always with the deal's invite token,
//   so they cover pre-acceptance issuance only. C3, invite, distinct-owner and
//   confirmed-email checks are the server's; it refuses all of them with one
//   `403 not_authorized`, and this module never claims which one failed.
// - Never sends `issuer_id` or `secret_hash`.
// - Technical expiry cap: strictly inside (now, now + 30 days], matching
//   `supabase/functions/manage-entry-agent-credential/index.ts` and
//   `20261118214020_entry_agent_credentials.sql`.
// - Lowercase token grammar: `<lowercase-uuid>.<64 lowercase hex>` (101 chars),
//   matching `supabase/functions/_shared/delegatedAuth.ts` (`GRANT_FORMAT`) and
//   `scripts/lib/delegatedClient.mjs` (`GRANT_TOKEN`).
// - Fail-closed on `issuance_disabled` (503), malformed responses, or
//   cross-contract/cross-kind mismatches. Never fabricates a secret or persists
//   one to storage or logs.
// - Unknown outcomes (B4): an issue is sent only after a non-secret mark is
//   recorded in sessionStorage (`issueOutcomeMark.js`); only exact (status,
//   error word) pairs count as "not issued"; a timeout, relay error, other 5xx
//   or a malformed 201 leaves a warning that blocks plain Issue for the tab.
// - Unseen issued grants: if an in-flight `issue` completes after sign-out,
//   user-id change, or deal switch, the secret is discarded without display and
//   NO automatic destructive revoke/cleanup is issued. The owner can inspect
//   and revoke any unseen grant from the agreement's credential list.

import { supabase } from './supabase.js'
import { readMark, writeMark, clearMark, defaultMarkStorage } from './issueOutcomeMark.js'

const FUNCTION_NAME = 'manage-entry-agent-credential'

// Strict lowercase UUID and 64-hex secret, matching `_shared/delegatedAuth.ts`.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const SECRET_HEX_RE = /^[0-9a-f]{64}$/
export const GRANT_TOKEN_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[0-9a-f]{64}$/
export const MAX_GRANT_DAYS = 30
export const MAX_GRANT_MS = MAX_GRANT_DAYS * 24 * 60 * 60 * 1000
// Subtract a small buffer when computing the 30-day preset so minor client/server
// clock skew does not trip the server's `<= now + 30 days` cap.
export const MAX_PRESET_SKEW_MS = 60 * 1000
// The server's caps per (deal, issuer), for wording only: the database enforces
// them (20261201120000_entry_credential_caps.sql).
export const MAX_LIVE_CREDENTIALS = 5
export const MAX_WINDOW_CREDENTIALS = 10
// One deadline over a whole credential request, response body included.
export const CREDENTIAL_DEADLINE_MS = 30_000

/**
 * Default-off gate for Row 6 UI exposure until backend rollout is separately
 * approved. Only exact `'on'` enables the owner credential panel.
 */
export function isOwnerCredentialsUiEnabled(env = import.meta.env) {
  return env?.VITE_OWNER_CREDENTIALS_UI === 'on'
}

/**
 * Default-off gate for Row 10 counterpart credential UI, independent of the
 * owner flag. Only exact `'on'` enables it.
 */
export function isCounterpartCredentialsUiEnabled(env = import.meta.env) {
  return env?.VITE_COUNTERPART_CREDENTIALS_UI === 'on'
}

/**
 * Single fail-closed predicate deciding whether the owner credential UI may
 * mount for the current view and session.
 */
export function canShowOwnerCredentials({
  uiEnabled = isOwnerCredentialsUiEnabled(),
  agreementSource,
  authStatus,
  authUserId,
  contract,
} = {}) {
  return uiEnabled === true
    && agreementSource === 'owner'
    && authStatus === 'signed_in'
    && typeof authUserId === 'string' && authUserId.length > 0
    && typeof contract?.id === 'string' && UUID_RE.test(contract.id)
    && contract.earner_user_id === authUserId
}

/**
 * The 7 scopes an `owner_account` grant may carry (docs/entry-contract.md §2-3).
 * `accept` is counterpart-only and is deliberately absent.
 */
export const OWNER_SCOPES = Object.freeze([
  { id: 'read', label: 'Read deal & receipt', roleHint: 'either' },
  { id: 'performance.asserted', label: 'Mark delivered', roleHint: 'performer' },
  { id: 'performance.accepted', label: 'Accept delivery', roleHint: 'receiver' },
  { id: 'performance.rejected', label: 'Request correction', roleHint: 'receiver' },
  { id: 'payment.reported', label: 'Report payment sent', roleHint: 'receiver' },
  { id: 'payment.acknowledged', label: 'Confirm payment received', roleHint: 'performer' },
  { id: 'payment.disputed', label: 'Report payment not received', roleHint: 'performer' },
])

export const OWNER_SCOPE_SET = new Set(OWNER_SCOPES.map(s => s.id))

/**
 * The 8 scopes a `counterpart_account` grant may carry: the owner scopes plus
 * `accept`. Delegated acceptance itself ships in Row 11, so `accept` carries a
 * note for the UI.
 */
export const COUNTERPART_SCOPES = Object.freeze([
  OWNER_SCOPES[0],
  {
    id: 'accept',
    label: 'Accept the deal',
    roleHint: 'either',
    note: 'An agent cannot accept a deal yet; this permission takes effect once delegated acceptance is available.',
  },
  ...OWNER_SCOPES.slice(1),
])

export const COUNTERPART_SCOPE_SET = new Set(COUNTERPART_SCOPES.map(s => s.id))

/**
 * Non-authoritative hint that a verified account email matches the invited
 * email, mirroring the RPC's `lower(btrim(...))` (Postgres `btrim` strips
 * spaces only). The server's C3 check decides; never treat a typed guest email
 * as an account email.
 */
export function emailsMatchC3(a, b) {
  const norm = v => (typeof v === 'string' ? v.replace(/^ +| +$/g, '').toLowerCase() : '')
  const left = norm(a)
  return left.length > 0 && left === norm(b)
}

export const EXPIRY_PRESETS = Object.freeze([
  { id: '1h', label: '1 hour', ms: 60 * 60 * 1000 },
  { id: '24h', label: '24 hours', ms: 24 * 60 * 60 * 1000 },
  { id: '7d', label: '7 days', ms: 7 * 24 * 60 * 60 * 1000 },
  { id: '30d', label: '30 days (max)', ms: MAX_GRANT_MS - MAX_PRESET_SKEW_MS },
])

/**
 * Validate and deduplicate owner scopes. Rejects empty lists, unknown scopes,
 * non-strings, and `accept`.
 *
 * @returns {{ ok: true, scopes: string[] } | { ok: false, reason: string }}
 */
export function validateOwnerScopes(scopes) {
  return validateScopes(scopes, OWNER_SCOPE_SET)
}

/** Validate and deduplicate counterpart scopes (the owner rules, plus `accept`). */
export function validateCounterpartScopes(scopes) {
  return validateScopes(scopes, COUNTERPART_SCOPE_SET)
}

function validateScopes(scopes, allowed) {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    return { ok: false, reason: 'scopes_required' }
  }
  const seen = new Set()
  const cleaned = []
  for (const s of scopes) {
    if (typeof s !== 'string' || !allowed.has(s)) {
      return { ok: false, reason: 'invalid_scope' }
    }
    if (seen.has(s)) {
      return { ok: false, reason: 'duplicate_scope' }
    }
    seen.add(s)
    cleaned.push(s)
  }
  return { ok: true, scopes: cleaned }
}

/**
 * Compute a canonical UTC ISO expiry string from a duration in milliseconds,
 * enforcing the strict (0, 30 days] cap.
 *
 * @returns {{ ok: true, expiresAt: string } | { ok: false, reason: string }}
 */
export function computeExpiryIso(durationMs, nowMs = Date.now()) {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0) {
    return { ok: false, reason: 'expiry_too_short' }
  }
  if (durationMs > MAX_GRANT_MS) {
    return { ok: false, reason: 'expiry_exceeds_cap' }
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    return { ok: false, reason: 'invalid_expiry' }
  }
  return { ok: true, expiresAt: new Date(nowMs + durationMs).toISOString() }
}

/**
 * Validate a caller-provided ISO expiry string against (now, now + 30 days].
 *
 * @returns {{ ok: true, expiresAt: string } | { ok: false, reason: string }}
 */
export function validateExpiryIso(value, nowMs = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) {
    return { ok: false, reason: 'invalid_expiry' }
  }
  const at = Date.parse(value)
  if (!Number.isFinite(at)) return { ok: false, reason: 'invalid_expiry' }
  if (at <= nowMs) return { ok: false, reason: 'expiry_in_past' }
  if (at > nowMs + MAX_GRANT_MS) return { ok: false, reason: 'expiry_exceeds_cap' }
  return { ok: true, expiresAt: new Date(at).toISOString() }
}

/**
 * Format the one-time presented grant token `<lowercase-uuid>.<64 hex>` expected
 * by `x-trustflow-grant` (`supabase/functions/_shared/delegatedAuth.ts`).
 * Returns null if either half is malformed or uppercase.
 */
export function formatGrantToken(grantId, secret) {
  if (typeof grantId !== 'string' || !UUID_RE.test(grantId)) return null
  if (typeof secret !== 'string' || !SECRET_HEX_RE.test(secret)) return null
  const token = `${grantId}.${secret}`
  return GRANT_TOKEN_RE.test(token) ? token : null
}

/**
 * Derive a display status for a grant row. Never claims a grant is live once
 * revoked or past `expires_at`.
 *
 * @returns {'revoked' | 'expired' | 'active'}
 */
export function grantStatus(grant, nowMs = Date.now()) {
  if (grant?.revoked_at) return 'revoked'
  const exp = Date.parse(grant?.expires_at ?? '')
  if (!Number.isFinite(exp) || exp <= nowMs) return 'expired'
  return 'active'
}

/**
 * Verify a returned grant metadata object belongs to the requested deal, is of
 * the expected issuer kind (`owner_account` unless the caller says otherwise),
 * and carries the expected non-secret shape.
 */
export function isGrantForContract(grant, contractId, expectedIssuerKind = 'owner_account') {
  if (!grant || typeof grant !== 'object') return false
  if (typeof grant.id !== 'string' || !UUID_RE.test(grant.id)) return false
  if (grant.contract_id !== contractId) return false
  if (grant.issuer_kind !== expectedIssuerKind) return false
  if (!Array.isArray(grant.scopes) || !grant.scopes.every(s => typeof s === 'string')) return false
  if (typeof grant.expires_at !== 'string') return false
  if (grant.revoked_at !== null && grant.revoked_at !== undefined && typeof grant.revoked_at !== 'string') {
    return false
  }
  return true
}

/**
 * Human-readable, fixed-text error wording (never echoes raw secrets or server
 * internals). Pass `{ issuerKind: 'counterpart_account' }` for counterpart
 * wording; the default is the owner wording.
 */
export function credentialErrorMessage(reason, { issuerKind = 'owner_account' } = {}) {
  if (issuerKind === 'counterpart_account') {
    switch (reason) {
      case 'not_authorized':
        // One server refusal covers C3, the invite, the distinct owner and an
        // unconfirmed email; do not claim which.
        return 'The server did not allow this. Sign in with the verified email this invite was sent to, '
          + 'use a current invite link, and note that a deal\'s owner cannot act as its counterpart.'
      case 'invalid_scope':
      case 'duplicate_scope':
        return 'One or more selected scopes are not allowed for this grant.'
      case 'invite_required':
      case 'invalid_invite':
        return 'This needs the invite link you were sent. Open it again and retry.'
      case 'needs_new_code':
        return 'Your verification is about to expire. Send a new code to this address, then try again.'
      case 'not_verified':
        return 'Verify your email address first.'
      default:
        break
    }
  }
  switch (reason) {
    case 'issuance_disabled':
      return 'Agent credential issuance is currently disabled on this server.'
    case 'not_authorized':
      return 'You are not authorized to manage credentials for this agreement.'
    case 'invalid_grant':
      return 'The selected scopes or expiry were rejected by the server.'
    case 'scopes_required':
      return 'Select at least one permission scope.'
    case 'invalid_scope':
    case 'duplicate_scope':
      return 'One or more selected scopes are not allowed for an owner grant.'
    case 'expiry_exceeds_cap':
      return `Expiry cannot exceed ${MAX_GRANT_DAYS} days.`
    case 'expiry_too_short':
    case 'expiry_in_past':
    case 'invalid_expiry':
      return `Choose an expiry between now and ${MAX_GRANT_DAYS} days from now.`
    case 'invalid_contract':
    case 'invalid_grant_id':
    case 'invalid_body':
      return 'Invalid agreement or credential identifier.'
    case 'invalid_response':
      return 'The server returned an unexpected response. Nothing was shown.'
    case 'list_incomplete':
      return 'Some active credentials could not be listed, so the list is hidden. Refresh; if it keeps happening, do not rely on this page to revoke.'
    case 'issue_limit':
      return 'This agreement has reached its credential limit for your account.'
    case 'issue_unknown':
      return 'The server did not give a clear answer, so this request may have created a credential. '
        + 'Refresh the list and revoke any credential you do not recognise.'
    case 'unconfirmed_issue':
      return 'An earlier request may have created a credential. Refresh the list before issuing again.'
    case 'refresh_required':
      return 'Refresh the list first: it must load successfully before you can issue again.'
    case 'mark_unavailable':
      return 'This browser is blocking the storage needed to issue safely here, so issuing is turned off in this tab. '
        + 'You can still list and revoke credentials.'
    case 'unavailable':
      return 'Credential management requires a connected backend.'
    default:
      return 'That credential request could not be completed. Try again in a moment.'
  }
}

/**
 * Fixed wording for a 429 `issue_limit`, from the response body (never the
 * `Retry-After` header: the body is the database's instant). The time is
 * rounded up to the minute so it is never earlier than the real one.
 */
export function credentialLimitMessage(limit, nowMs = Date.now()) {
  if (limit?.kind === 'live') {
    return `You already have ${MAX_LIVE_CREDENTIALS} active credentials on this agreement. Revoke one to issue another.`
  }
  const head = `You have issued ${MAX_WINDOW_CREDENTIALS} credentials on this agreement in the last 24 hours.`
  const at = Date.parse(limit?.retryAt ?? '')
  if (!Number.isFinite(at)) return credentialErrorMessage('issue_limit')
  if (at <= nowMs) return `${head} You can try again now.`
  const shown = new Date(Math.ceil(at / 60_000) * 60_000).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  return `${head} You can issue again after ${shown}.`
}

/**
 * One call to the credential Edge Function under ONE deadline (Codex T243,
 * T245). The race covers the whole `invoke` (the SDK's access-token wait, the
 * request and a 2xx body read all happen inside it) plus the read of a non-2xx
 * body, which the pinned SDK leaves unread after clearing its own timer. On
 * the deadline the request is aborted and this returns at once without
 * awaiting the call; its late result is dropped. An access token that resolves
 * after the abort reaches `fetch` with the aborted signal, so nothing is sent.
 *
 * @returns {Promise<
 *   | { answered: true, ok: boolean, status: number|null, data: unknown, relay: boolean }
 *   | { answered: false, timedOut: boolean }
 * >}
 */
export async function invokeCredentialFunction(body, { client = supabase, deadlineMs = CREDENTIAL_DEADLINE_MS } = {}) {
  const abort = new AbortController()
  let timer = null
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      abort.abort()
      resolve({ answered: false, timedOut: true })
    }, deadlineMs)
  })
  const exchange = (async () => {
    const result = await client.functions.invoke(FUNCTION_NAME, { body, signal: abort.signal })
    const { data, error, response } = result ?? {}
    if (!error) return { answered: true, ok: true, status: response?.status ?? null, data, relay: false }
    // The platform, not this function, answered: its status says nothing
    // about whether the function ran.
    if (error.name === 'FunctionsRelayError') {
      return { answered: true, ok: false, status: response?.status ?? null, data: null, relay: true }
    }
    // A fetch failure (including the abort) carries no response.
    if (!response || typeof response.status !== 'number') return { answered: false, timedOut: false }
    let parsed
    try {
      parsed = await response.clone().json()
    } catch {
      return { answered: false, timedOut: false }
    }
    return { answered: true, ok: false, status: response.status, data: parsed, relay: false }
  })()
  exchange.catch(() => {})
  try {
    return await Promise.race([exchange, deadline])
  } catch {
    return { answered: false, timedOut: false }
  } finally {
    clearTimeout(timer)
  }
}

const errorWord = res => (typeof res?.data?.error === 'string' ? res.data.error : null)
const isCount = v => Number.isSafeInteger(v) && v >= 0
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const hasInvokeClient = client => typeof client?.functions?.invoke === 'function'

// The optional counts B3 adds next to `grants`. An older Edge sends none:
// `null` then means "not reported", never zero (Codex T242).
function readListCounts(data) {
  if (!hasOwn(data, 'live_count') && !hasOwn(data, 'inactive_omitted')) return null
  if (!isCount(data.live_count) || !isCount(data.inactive_omitted)) return false
  return { liveCount: data.live_count, inactiveOmitted: data.inactive_omitted }
}

/**
 * List the signed-in issuer's `owner_account` credentials for one deal.
 * Fail-closed: rejects invalid contract IDs, non-array payloads, malformed
 * counts, or rows belonging to another contract or non-owner issuer kind.
 *
 * @returns {Promise<{ grants: Array|null, reason: string|null, counts: { liveCount: number, inactiveOmitted: number }|null }>}
 */
export async function listOwnerCredentials(contractId) {
  return listCredentials(contractId, 'owner_account', supabase)
}

/**
 * List the signed-in issuer's `counterpart_account` credentials for one deal.
 * Requires the counterpart slot's client; never falls back to the shared
 * singleton. Fail-closed on any row of another deal or another issuer kind.
 */
export async function listCounterpartCredentials({ contractId, client } = {}) {
  if (!hasInvokeClient(client)) return { grants: null, reason: 'no_client', counts: null }
  return listCredentials(contractId, 'counterpart_account', client)
}

async function listCredentials(contractId, issuerKind, client) {
  const fail = reason => ({ grants: null, reason, counts: null })
  if (typeof contractId !== 'string' || !UUID_RE.test(contractId)) return fail('invalid_contract')
  if (!hasInvokeClient(client)) return fail(issuerKind === 'owner_account' ? 'unavailable' : 'no_client')

  const res = await invokeCredentialFunction({ action: 'list', contract_id: contractId }, { client })
  if (!res.answered || res.relay) return fail('error')
  if (!res.ok) return fail(errorWord(res) ?? 'error')

  const data = res.data
  const raw = data?.grants
  if (!Array.isArray(raw)) return fail('invalid_response')
  if (raw.some(g => !isGrantForContract(g, contractId, issuerKind))) return fail('invalid_response')
  const counts = readListCounts(data)
  if (counts === false) return fail('invalid_response')
  return { grants: raw, reason: null, counts }
}

/**
 * Issue a scoped, finite-expiry `owner_account` credential for one deal.
 * Returns the one-time presented token `<lowercase-uuid>.<64 hex>` in memory
 * only. Never persists or logs the secret. `issuerUserId` is the confirmed
 * account the secret may be shown to; a 201 for anyone else is not shown.
 *
 * @returns {Promise<IssueResult>} see `classifyIssue`
 */
export async function issueOwnerCredential({ contractId, scopes, expiresAt, issuerUserId, nowMs = Date.now() }) {
  if (typeof contractId !== 'string' || !UUID_RE.test(contractId)) return notIssued('invalid_contract')
  if (typeof issuerUserId !== 'string' || !UUID_RE.test(issuerUserId)) return notIssued('invalid_issuer')
  const checkedScopes = validateOwnerScopes(scopes)
  if (!checkedScopes.ok) return notIssued(checkedScopes.reason)
  return issueCredential({
    contractId, issuerKind: 'owner_account', scopes: checkedScopes.scopes, expiresAt, nowMs, issuerUserId, client: supabase,
  })
}

/**
 * Issue a `counterpart_account` credential before acceptance. Requires the
 * counterpart slot's client (never falls back to the shared singleton) and the
 * invite token from the deal's link (a lowercase UUID, as the server compares
 * it with `invite_token::text`); the server binds the grant to its SHA-256.
 * Same one-time, memory-only token and the same outcome classes as the owner
 * path.
 */
export async function issueCounterpartCredential({ contractId, invite, scopes, expiresAt, issuerUserId, client, nowMs = Date.now() } = {}) {
  if (!hasInvokeClient(client)) return notIssued('no_client')
  if (typeof contractId !== 'string' || !UUID_RE.test(contractId)) return notIssued('invalid_contract')
  // The confirmed account the secret may be shown to; without it nothing is sent.
  if (typeof issuerUserId !== 'string' || !UUID_RE.test(issuerUserId)) return notIssued('invalid_issuer')
  if (invite === undefined || invite === null || invite === '') return notIssued('invite_required')
  if (typeof invite !== 'string' || !UUID_RE.test(invite)) return notIssued('invalid_invite')
  const checkedScopes = validateCounterpartScopes(scopes)
  if (!checkedScopes.ok) return notIssued(checkedScopes.reason)
  return issueCredential({
    contractId, issuerKind: 'counterpart_account', scopes: checkedScopes.scopes, expiresAt, nowMs, invite, issuerUserId, client,
  })
}

const notIssued = (reason, limit = null) => ({ outcome: 'not_issued', grant: null, token: null, reason, limit })
const unknownOutcome = reason => ({ outcome: 'unknown', grant: null, token: null, reason, limit: null })

// The only (status, error word) pairs that prove nothing was issued (T327 §2,
// Codex T242 point 6). A word alone, or a status alone, proves nothing.
const NOT_ISSUED_PAIRS = Object.freeze({
  400: ['invalid_body', 'invalid_grant'],
  403: ['not_authorized'],
  503: ['issuance_disabled'],
})
const INSTANT_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/

// A strict instant naming a real calendar date and time. Date.parse alone
// rolls an impossible date over (2027-02-30 becomes 2027-03-02), so the fields
// are checked first, as the Edge function does.
function isCalendarInstant(value) {
  const m = typeof value === 'string' ? INSTANT_RE.exec(value) : null
  if (!m) return false
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return false
  if (h > 23 || mi > 59 || sec > 59) return false
  return Number.isFinite(Date.parse(value))
}

function parseLimit(data) {
  if (data?.kind === 'live' && data.retry_at === null) return { kind: 'live', retryAt: null }
  if (data?.kind === 'window' && isCalendarInstant(data.retry_at)) return { kind: 'window', retryAt: data.retry_at }
  return null
}

/**
 * Classify one issue exchange.
 *
 * @typedef {{ outcome: 'issued'|'not_issued'|'unknown', grant: object|null, token: string|null,
 *   reason: string|null, limit: { kind: 'live'|'window', retryAt: string|null }|null }} IssueResult
 * @returns {IssueResult}
 */
export function classifyIssue(res, { contractId, issuerKind, issuerUserId }) {
  if (!res?.answered) return unknownOutcome(res?.timedOut ? 'timeout' : 'error')
  if (res.relay) return unknownOutcome('error')
  if (!res.ok) {
    const word = errorWord(res)
    if (word && NOT_ISSUED_PAIRS[res.status]?.includes(word)) return notIssued(word)
    if (res.status === 429 && word === 'issue_limit') {
      const limit = parseLimit(res.data)
      if (limit) return notIssued('issue_limit', limit)
    }
    return unknownOutcome(word ?? 'error')
  }
  // Only the function's own 201 proves issuance; any other 2xx, or none
  // reported, leaves the outcome unknown (Codex T247).
  if (res.status !== 201) return unknownOutcome('invalid_response')
  const grant = res.data?.grant
  if (!grant || grant.status !== 'issued' || !isGrantForContract(grant, contractId, issuerKind)
    || typeof issuerUserId !== 'string' || grant.issuer_id !== issuerUserId) {
    return unknownOutcome('invalid_response')
  }
  const token = formatGrantToken(grant.id, res.data?.secret)
  if (!token) return unknownOutcome('invalid_response')
  return { outcome: 'issued', grant, token, reason: null, limit: null }
}

async function issueCredential({ contractId, issuerKind, scopes, expiresAt, nowMs, invite, issuerUserId, client }) {
  const checkedExpiry = validateExpiryIso(expiresAt, nowMs)
  if (!checkedExpiry.ok) return notIssued(checkedExpiry.reason)
  if (!hasInvokeClient(client)) return notIssued(issuerKind === 'owner_account' ? 'unavailable' : 'no_client')

  const body = {
    action: 'issue',
    contract_id: contractId,
    issuer_kind: issuerKind,
    scopes,
    expires_at: checkedExpiry.expiresAt,
  }
  if (invite !== undefined) body.invite = invite
  const res = await invokeCredentialFunction(body, { client })
  return classifyIssue(res, { contractId, issuerKind, issuerUserId })
}

/**
 * Revoke one of the signed-in issuer's credentials on one deal.
 *
 * @returns {Promise<{ revoked: boolean, reason: string|null }>}
 */
export async function revokeOwnerCredential({ contractId, grantId }) {
  if (typeof contractId !== 'string' || !UUID_RE.test(contractId)) {
    return { revoked: false, reason: 'invalid_contract' }
  }
  if (typeof grantId !== 'string' || !UUID_RE.test(grantId)) {
    return { revoked: false, reason: 'invalid_grant_id' }
  }
  if (!supabase) return { revoked: false, reason: 'unavailable' }

  const res = await invokeCredentialFunction({ action: 'revoke', contract_id: contractId, id: grantId })
  if (!res.answered || res.relay) return { revoked: false, reason: 'error' }
  if (!res.ok) return { revoked: false, reason: errorWord(res) ?? 'error' }
  if (res.data?.status !== 'revoked') return { revoked: false, reason: 'invalid_response' }
  return { revoked: true, reason: null }
}

/**
 * Revoke one of the signed-in counterpart's credentials on one deal. Requires
 * the counterpart slot's client; never delegates to the owner helper or falls
 * back to the shared singleton.
 *
 * @returns {Promise<{ revoked: boolean, reason: string|null }>}
 */
export async function revokeCounterpartCredential({ contractId, grantId, client } = {}) {
  if (!hasInvokeClient(client)) {
    return { revoked: false, reason: 'no_client' }
  }
  if (typeof contractId !== 'string' || !UUID_RE.test(contractId)) {
    return { revoked: false, reason: 'invalid_contract' }
  }
  if (typeof grantId !== 'string' || !UUID_RE.test(grantId)) {
    return { revoked: false, reason: 'invalid_grant_id' }
  }

  const res = await invokeCredentialFunction(
    { action: 'revoke', contract_id: contractId, id: grantId },
    { client },
  )
  if (!res.answered || res.relay) return { revoked: false, reason: 'error' }
  if (!res.ok) return { revoked: false, reason: errorWord(res) ?? 'error' }
  if (res.data?.status !== 'revoked') return { revoked: false, reason: 'invalid_response' }
  return { revoked: true, reason: null }
}

// One live controller per (contract, issuer) in this tab (Codex T246): a new
// mount invalidates the old controller BEFORE it takes over a leftover attempt.
const liveControllers = new Map()
const claimLiveController = (controller) => {
  liveControllers.get(controller.key)?.invalidate()
  liveControllers.set(controller.key, controller)
}
const releaseLiveController = (controller) => {
  if (liveControllers.get(controller.key) === controller) liveControllers.delete(controller.key)
  controller.invalidate()
}

/**
 * Pure, session-scoped controller for `AgentCredentialsPanel`.
 *
 * Guarantees:
 * - Any `SIGNED_OUT` event, user-id change (including cross-tab), deal switch,
 *   or unmount calls `invalidate()`, immediately clearing the revealed token
 *   and all credential state and invalidating every in-flight response.
 * - Late `issue` responses arriving after invalidation are discarded without
 *   revealing the token and WITHOUT automatic destructive cleanup/revoke; the
 *   owner can inspect and revoke any unseen issued grant from the list later.
 * - Successful `revoke` immediately clears `revealed` if it matches the
 *   revoked grant id.
 * - Unknown outcomes (B4): every send is recorded in the issue mark first
 *   (`issueOutcomeMark.js`); no record, no send. A response only touches the
 *   mark or reveals a secret if this controller is still current AND the
 *   stored attempt is its own. An unknown outcome leaves a warning for the
 *   rest of the tab: plain Issue stays off, and `issueAnyway` sends only after
 *   a list that started after the last mark write has succeeded, once per
 *   such list. An explicit attempt's answer never clears the earlier warning.
 */
export function createCredentialSessionController({
  contractId,
  ownerUserId,
  listFn = listOwnerCredentials,
  issueFn = issueOwnerCredential,
  revokeFn = revokeOwnerCredential,
  markStorage = defaultMarkStorage(),
  issuerKind = 'owner_account',
  // Optional: false once the identity this controller acts for has changed.
  // Checked right before any result is applied or the issue mark is touched;
  // on false the controller invalidates itself and leaves the mark (Codex T253).
  stillBound = () => true,
  onState = () => {},
} = {}) {
  const message = reason => credentialErrorMessage(reason, { issuerKind })
  let active = Boolean(contractId && ownerUserId)
  let generation = 0
  let listSeq = 0
  // Bumped on every mark write; a list only confirms the state it started in.
  let writeSeq = 0
  let confirmedWriteSeq = null
  let state = {
    grants: [],
    counts: null,
    loading: active,
    listError: null,
    issuing: false,
    issueError: null,
    issuanceDisabled: false,
    unconfirmedIssue: null,
    markUnavailable: false,
    canIssueAnyway: false,
    revealed: null,
    revokingId: null,
    revokeError: null,
  }

  const emit = (patch) => {
    const next = { ...state, ...patch }
    next.canIssueAnyway = active
      && Boolean(next.unconfirmedIssue)
      && !next.markUnavailable
      && !next.issuing
      && !next.loading
      && !next.issuanceDisabled
      && confirmedWriteSeq !== null && confirmedWriteSeq === writeSeq
    state = next
    onState(state)
    return state
  }

  const isCurrent = (gen) => active && gen === generation
  const read = () => readMark(contractId, ownerUserId, markStorage, issuerKind)
  const write = (record) => {
    writeSeq += 1
    return writeMark(contractId, ownerUserId, record, markStorage, issuerKind)
  }
  const clear = () => {
    writeSeq += 1
    return clearMark(contractId, ownerUserId, markStorage, issuerKind)
  }
  const warningOf = record => (record?.warned ? { at: record.warnAt } : null)

  const invalidate = () => {
    active = false
    generation += 1
    listSeq += 1
    confirmedWriteSeq = null
    return emit({
      grants: [],
      counts: null,
      loading: false,
      listError: null,
      issuing: false,
      issueError: null,
      issuanceDisabled: false,
      unconfirmedIssue: null,
      markUnavailable: false,
      revealed: null,
      revokingId: null,
      revokeError: null,
    })
  }

  const handleAuthEvent = (event, session) => {
    if (!active) return false
    const nextUser = session?.user ?? null
    if (
      event === 'SIGNED_OUT'
      || !nextUser
      || nextUser.is_anonymous !== false
      || nextUser.id !== ownerUserId
    ) {
      invalidate()
      return true
    }
    return false
  }

  const load = async () => {
    if (!active) return state
    const gen = generation
    const seq = ++listSeq
    const startedAt = writeSeq
    emit({ loading: true, listError: null })
    const { grants: rows, reason, counts } = await listFn(contractId)
    if (!isCurrent(gen) || listSeq !== seq) return state
    if (!stillBound()) {
      invalidate()
      return state
    }
    if (reason) {
      confirmedWriteSeq = null
      return emit({ loading: false, grants: [], counts: null, listError: message(reason) })
    }
    confirmedWriteSeq = startedAt === writeSeq ? startedAt : null
    return emit({ loading: false, grants: rows, counts: counts ?? null, listError: null })
  }

  // Take over a leftover in-flight attempt (a reload, or a controller already
  // invalidated): it becomes a warning, written and read back BEFORE the first
  // list starts, so that list can confirm the new state (Codex T245).
  const start = async () => {
    if (!active) return state
    const found = read()
    if (!found.ok) {
      emit({ markUnavailable: true })
      return load()
    }
    let record = found.record
    if (record?.attempt) {
      record = { warned: true, warnAt: record.warnAt ?? record.attemptAt, attempt: null, attemptAt: null }
      if (!write(record)) {
        emit({ markUnavailable: true, unconfirmedIssue: { at: record.warnAt } })
        return load()
      }
    }
    emit({ unconfirmedIssue: warningOf(record) })
    return load()
  }

  const blocked = (reason) => {
    emit({ issueError: message(reason) })
    return { ok: false, reason }
  }

  const send = async ({ scopes, expiresAt, prior }) => {
    const gen = generation
    const attempt = crypto.randomUUID()
    const attemptAt = new Date().toISOString()
    const recorded = write({
      warned: Boolean(prior),
      warnAt: prior ? prior.warnAt : null,
      attempt,
      attemptAt,
    })
    if (!recorded) {
      emit({ markUnavailable: true })
      return blocked('mark_unavailable')
    }
    emit({ issuing: true, issueError: null })
    const result = await issueFn({ contractId, scopes, expiresAt, issuerUserId: ownerUserId })
    // Discard a late response after sign-out, user change, deal switch or a
    // takeover: no reveal, no mark change. No automatic destructive revoke;
    // unseen grants can be revoked later from the agreement's credential list.
    if (!isCurrent(gen)) return { ok: false, discarded: true }
    // The identity changed while the request was out: the attempt may have
    // been sent, so its mark stays as it is, and nothing is revealed.
    if (!stillBound()) {
      invalidate()
      return { ok: false, discarded: true }
    }
    const now = read()
    if (!now.ok || now.record?.attempt !== attempt) {
      emit({ issuing: false, unconfirmedIssue: warningOf(now.ok ? now.record : null) ?? { at: attemptAt } })
      return { ok: false, discarded: true }
    }
    const outcome = result?.outcome === 'issued' || result?.outcome === 'not_issued' ? result.outcome : 'unknown'

    if (outcome === 'unknown') {
      const warning = { warned: true, warnAt: prior ? prior.warnAt : attemptAt, attempt: null, attemptAt: null }
      const kept = write(warning)
      emit({
        issuing: false,
        issueError: message('issue_unknown'),
        unconfirmedIssue: { at: warning.warnAt },
        markUnavailable: state.markUnavailable || !kept,
      })
      await load()
      return { ok: false, reason: result?.reason ?? 'error', outcome }
    }

    // A confirmed answer settles only this attempt: a plain attempt removes the
    // record; an explicit one keeps the earlier warning (Codex T243).
    const settled = prior
      ? write({ warned: true, warnAt: prior.warnAt, attempt: null, attemptAt: null })
      : clear()
    const markPatch = {
      markUnavailable: state.markUnavailable || !settled,
      unconfirmedIssue: prior ? { at: prior.warnAt } : (settled ? null : { at: attemptAt }),
    }

    if (outcome === 'not_issued') {
      const reason = result.reason ?? 'error'
      emit({
        ...markPatch,
        issuing: false,
        issuanceDisabled: reason === 'issuance_disabled' ? true : state.issuanceDisabled,
        issueError: reason === 'issue_limit' && result.limit
          ? credentialLimitMessage(result.limit)
          : message(reason),
      })
      return { ok: false, reason, outcome }
    }

    const { grant, token } = result
    emit({
      ...markPatch,
      issuing: false,
      issueError: null,
      revealed: {
        contractId,
        grantId: grant.id,
        token,
        scopes: grant.scopes,
        expiresAt: grant.expires_at,
        earlierMayExist: Boolean(prior),
      },
    })
    await load()
    return { ok: true, grantId: grant.id }
  }

  const issue = async ({ scopes, expiresAt }) => {
    if (!active || state.issuing || state.issuanceDisabled) return { ok: false }
    if (state.markUnavailable) return blocked('mark_unavailable')
    const found = read()
    if (!found.ok) {
      emit({ markUnavailable: true })
      return blocked('mark_unavailable')
    }
    if (found.record) {
      emit({ unconfirmedIssue: warningOf(found.record) ?? { at: found.record.attemptAt } })
      return blocked('unconfirmed_issue')
    }
    return send({ scopes, expiresAt, prior: null })
  }

  // "Issue a new credential anyway. The earlier request may have created one."
  const issueAnyway = async ({ scopes, expiresAt }) => {
    if (!active || state.issuing || state.issuanceDisabled) return { ok: false }
    if (state.markUnavailable) return blocked('mark_unavailable')
    const found = read()
    if (!found.ok) {
      emit({ markUnavailable: true })
      return blocked('mark_unavailable')
    }
    const record = found.record
    if (!record?.warned || record.attempt !== null) return blocked('refresh_required')
    if (state.loading || confirmedWriteSeq === null || confirmedWriteSeq !== writeSeq) {
      return blocked('refresh_required')
    }
    return send({ scopes, expiresAt, prior: record })
  }

  const revoke = async (grantId) => {
    if (!active || state.revokingId) return { ok: false }
    const gen = generation
    emit({ revokingId: grantId, revokeError: null })
    const { revoked, reason } = await revokeFn({ contractId, grantId })
    if (!isCurrent(gen)) return { ok: false, discarded: true }
    if (!stillBound()) {
      invalidate()
      return { ok: false, discarded: true }
    }
    if (!revoked) {
      emit({ revokingId: null, revokeError: message(reason) })
      return { ok: false, reason }
    }
    emit({
      revokingId: null,
      revokeError: null,
      revealed: state.revealed?.grantId === grantId ? null : state.revealed,
    })
    await load()
    return { ok: true }
  }

  const dismissReveal = () => emit({ revealed: null })
  const clearIssueError = () => emit({ issueError: null })
  const getState = () => state

  return {
    key: `${issuerKind}:${contractId}:${ownerUserId}`,
    getState,
    start,
    load,
    issue,
    issueAnyway,
    revoke,
    dismissReveal,
    clearIssueError,
    handleAuthEvent,
    invalidate,
  }
}

/**
 * Pure App-level auth boundary transition for `supabase.auth.onAuthStateChange`.
 *
 * Guarantees:
 * - Preserves existing `expired` vs `anonymous` UX when a session lapses or
 *   signs out (`rememberedEmail` present -> `'expired'`, absent -> `'anonymous'`).
 * - Immediately signals `clearOwnerState: true` on `SIGNED_OUT`, cross-tab
 *   user-id change, or downgrade from a verified owner session so owner
 *   agreements and credential secrets never outlive the owner session.
 * - Treats `INITIAL_SESSION` (mount/resubscribe) and same-user `TOKEN_REFRESHED`
 *   / `SIGNED_IN` / `USER_UPDATED` as strict no-ops.
 */
export function resolveAppAuthChange(
  currentAuth,
  event,
  session,
  { rememberedEmail = null } = {},
) {
  if (event === 'INITIAL_SESSION') {
    return { changed: false, clearOwnerState: false, nextAuth: currentAuth }
  }

  const email = typeof rememberedEmail === 'string' && rememberedEmail.length > 0
    ? rememberedEmail
    : null
  const fallbackAuth = email
    ? { status: 'expired', email, userId: null }
    : { status: 'anonymous', email: null, userId: null }

  if (event === 'SIGNED_OUT') {
    return { changed: true, clearOwnerState: true, nextAuth: fallbackAuth }
  }

  const wasSignedInOwner = currentAuth?.status === 'signed_in'
    && typeof currentAuth.userId === 'string'
    && currentAuth.userId.length > 0
  if (!wasSignedInOwner) {
    return { changed: false, clearOwnerState: false, nextAuth: currentAuth }
  }

  const nextUser = session?.user ?? null
  const nextUserId = nextUser
    && nextUser.is_anonymous === false
    && typeof nextUser.id === 'string'
    && nextUser.id.length > 0
    ? nextUser.id
    : null

  if (nextUserId === currentAuth.userId) {
    return { changed: false, clearOwnerState: false, nextAuth: currentAuth }
  }

  const nextAuth = nextUserId
    ? { status: 'signed_in', email: nextUser.email ?? null, userId: nextUserId }
    : fallbackAuth

  return { changed: true, clearOwnerState: true, nextAuth }
}

/**
 * Subscribe the App-level auth boundary to `authClient.onAuthStateChange`.
 * Returns an unsubscribe cleanup function.
 */
export function subscribeAppAuthBoundary({
  authClient,
  getAuth,
  getRememberedEmail,
  setAuth,
  clearOwnerState,
} = {}) {
  const { data } = authClient?.onAuthStateChange?.((event, session) => {
    const transition = resolveAppAuthChange(getAuth?.(), event, session, {
      rememberedEmail: getRememberedEmail?.() ?? null,
    })
    if (!transition.changed) return
    setAuth?.(transition.nextAuth)
    if (transition.clearOwnerState) clearOwnerState?.()
  }) ?? {}

  return () => data?.subscription?.unsubscribe?.()
}

/**
 * Mount a session-scoped credential controller and wire it to
 * `authClient.onAuthStateChange`, triggering the initial list load and
 * returning `{ controller, cleanup }`.
 */
export function mountCredentialPanelSession({
  authClient,
  contractId,
  ownerUserId,
  onState,
  onAuthInvalidated,
  listFn,
  issueFn,
  revokeFn,
  markStorage,
} = {}) {
  const controller = createCredentialSessionController({
    contractId,
    ownerUserId,
    onState,
    ...(listFn ? { listFn } : {}),
    ...(issueFn ? { issueFn } : {}),
    ...(revokeFn ? { revokeFn } : {}),
    ...(markStorage ? { markStorage } : {}),
  })
  claimLiveController(controller)
  controller.start()

  const { data } = authClient?.onAuthStateChange?.((event, session) => {
    if (controller.handleAuthEvent(event, session)) {
      onAuthInvalidated?.()
    }
  }) ?? {}

  const cleanup = () => {
    data?.subscription?.unsubscribe?.()
    releaseLiveController(controller)
  }

  return { controller, cleanup }
}

/**
 * Mount the credential session of a counterpart's verified account (Row 10
 * Slice 3; docs/row10-auth-design-v2.md §2.2). Every call runs through
 * `auth.dispatch` on that form's private client, so the owner's shared client
 * and bearer are never used. The invite is captured here, at mount, never read
 * later from App state. No auth events: the section calls `cleanup` on any
 * account change, switch or dispose (an invite change is a remount by key),
 * which clears a reveal and drops late results.
 *
 * Outcome of a refused dispatch on issue: `needs_new_code`, `not_verified` and
 * `wrong_slot` are refused before the call runs, so nothing was sent (not issued);
 * `superseded` and `error` may come after the call ran, so the outcome is
 * unknown and the issue mark is kept.
 *
 * `manageOnly` (after acceptance, T385): list and revoke only. It takes no
 * invite (`invite` must be null), and its issue path refuses with zero
 * requests, so the panel's hidden issue form is not the only guard.
 *
 * @returns {{ controller: object|null, cleanup: () => void }} a null
 *   controller (nothing sent) when an argument is missing or malformed.
 */
// Dispatch refusals that happen before the call runs: nothing was sent.
const NOT_SENT = new Set(['needs_new_code', 'not_verified', 'wrong_slot'])

export function mountCounterpartCredentialSession({
  auth,
  contractId,
  invite,
  issuerUserId,
  onState,
  markStorage,
  manageOnly = false,
} = {}) {
  const ok = typeof auth?.dispatch === 'function' && typeof auth?.binding === 'function'
    && typeof auth?.subscribe === 'function'
    && [contractId, issuerUserId].every(v => typeof v === 'string' && UUID_RE.test(v))
    && (manageOnly === true ? invite === null : typeof invite === 'string' && UUID_RE.test(invite))
  // Every call is tied to the verified slot this session was mounted for: its
  // account must be the issuer, and a later slot (another account, or the
  // same one verified again) is refused before anything is sent (Codex T251).
  const binding = ok ? auth.binding() : null
  if (!binding || binding.userId !== issuerUserId) return { controller: null, cleanup: () => {} }
  const run = fn => auth.dispatch(fn, { expect: binding })

  const capturedInvite = invite
  const listFn = async (id) => {
    const r = await run(client => listCounterpartCredentials({ contractId: id, client }))
    return r.ok ? r.value : { grants: null, reason: r.reason, counts: null }
  }
  const issueFn = async ({ scopes, expiresAt }) => {
    if (manageOnly === true) return { outcome: 'not_issued', grant: null, token: null, reason: 'issue_not_offered', limit: null }
    const r = await run(client => issueCounterpartCredential({
      contractId, invite: capturedInvite, scopes, expiresAt, issuerUserId, client,
    }))
    if (r.ok) return r.value
    if (NOT_SENT.has(r.reason)) {
      return { outcome: 'not_issued', grant: null, token: null, reason: r.reason, limit: null }
    }
    return { outcome: 'unknown', grant: null, token: null, reason: r.reason, limit: null }
  }
  const revokeFn = async ({ grantId }) => {
    const r = await run(client => revokeCounterpartCredential({ contractId, grantId, client }))
    return r.ok ? r.value : { revoked: false, reason: r.reason }
  }

  const stillBound = () => {
    const now = auth.binding()
    return Boolean(now) && now.userId === binding.userId && now.generation === binding.generation
  }
  const controller = createCredentialSessionController({
    contractId,
    // The controller's issuer id (named for the owner path): here the
    // counterpart's verified account, which also keys the issue mark.
    ownerUserId: issuerUserId,
    issuerKind: 'counterpart_account',
    stillBound,
    onState,
    listFn,
    issueFn,
    revokeFn,
    ...(markStorage ? { markStorage } : {}),
  })
  claimLiveController(controller)
  // A switch, dispose or re-verify ends this session synchronously, not on
  // React's later cleanup: the reveal is cleared and late results are dropped.
  const unsubscribe = auth.subscribe(() => {
    if (!stillBound()) releaseLiveController(controller)
  })
  controller.start()
  return {
    controller,
    cleanup: () => {
      unsubscribe()
      releaseLiveController(controller)
    },
  }
}
