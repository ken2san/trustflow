// src/lib/counterpartEntry.js
//
// Row 10 Slice 2: pure decisions for the authenticated counterpart entry on
// the invite screen. Nothing here authorizes anything. The server's
// `issue_entry_agent_credential` decides C3, the invite, the distinct owner
// and a confirmed email, and refuses all of them with one `403 not_authorized`.
//
// It also holds App's Home row guard (loadSessionSnapshot, commitGuardedSession,
// createIdentityEpochTracker; design v2 K1), which reads the shared session.
// The counterpart's own session never reaches it: it lives on a private client
// (counterpartAuth.js).

import { isCounterpartCredentialsUiEnabled, emailsMatchC3 } from './entryCredentials.js'

/**
 * Whether the opt-in counterpart section may appear on the invite screen: the
 * separate default-off flag is on, and an unaccepted invite preview is loaded.
 * An accepted, expired or unreadable invite arrives as `tokenError` with no
 * preview, so it never shows the section.
 */
export function canShowCounterpartEntry({
  uiEnabled = isCounterpartCredentialsUiEnabled(),
  inviteData,
  tokenError,
} = {}) {
  return uiEnabled === true
    && !tokenError
    && inviteData !== null && typeof inviteData === 'object'
    && typeof inviteData.contract_id === 'string' && inviteData.contract_id.length > 0
}

/**
 * Whether the guest agreement page (after acceptance) may mount the
 * counterpart's list-and-revoke section (T385). Default-off with the same flag
 * as the invite entry; never on the owner's view of a deal.
 */
export function canShowCounterpartManage({
  uiEnabled = isCounterpartCredentialsUiEnabled(),
  agreementSource,
  contract,
} = {}) {
  return uiEnabled === true
    && agreementSource === 'guest'
    && contract !== null && typeof contract === 'object'
    && typeof contract.id === 'string' && contract.id.length > 0
}

/**
 * Describe the account this browser currently holds, from the live
 * authenticated user only: never a guest-typed address, never a remembered one.
 *
 * @returns {{ status: 'none'|'anonymous'|'unconfirmed'|'verified', userId: string|null, email: string|null }}
 *   'verified' means non-anonymous with a confirmed email — the client-side
 *   hint of what the server will require. The server still decides.
 */
export function counterpartAccountFromUser(user) {
  if (!user || typeof user !== 'object' || typeof user.id !== 'string' || !user.id) {
    return { status: 'none', userId: null, email: null }
  }
  if (user.is_anonymous !== false) {
    return { status: 'anonymous', userId: user.id, email: null }
  }
  const email = typeof user.email === 'string' && user.email.trim() ? user.email : null
  const confirmed = typeof user.email_confirmed_at === 'string' && user.email_confirmed_at.length > 0
  return { status: email && confirmed ? 'verified' : 'unconfirmed', userId: user.id, email }
}

/**
 * Non-authoritative C3 advisory for a verified account. 'match' and
 * 'mismatch' are hints only; 'unknown' when either address is missing.
 */
export function c3Advisory(account, invitedEmail) {
  if (account?.status !== 'verified' || !account.email) return 'unknown'
  if (typeof invitedEmail !== 'string' || !invitedEmail.trim()) return 'unknown'
  return emailsMatchC3(account.email, invitedEmail) ? 'match' : 'mismatch'
}

/**
 * One identity-checked snapshot of who this browser is and which rows that
 * account may read. Returns null when `isCurrent()` turned false during any
 * await, or when the auth state or rows cannot be tied to the live user.
 *
 * `isCurrent` must be captured by the caller before calling, so a snapshot
 * that began before a sign-out or account change can never be published.
 * Every snapshot needs a successful live read: a failed one is never taken
 * as "nobody", so it publishes nothing, not even an anonymous state (a real
 * no-session reads as ok with no user). A signed-in state, or any rows, must
 * match that live read's user id. Matching ids
 * at both ends do not prove who the rows in between belong to, so every row
 * must also be owned (`earner_user_id`) by that confirmed user. RLS lets a
 * user read only rows where they are the earner (`hirer_user_id` is never
 * written), so any other owner means the session changed mid-request.
 *
 * The caller must check `isCurrent()` again at the moment it publishes.
 *
 * @returns {Promise<null|{ state, contracts, error, user }>}
 */
export async function loadSessionSnapshot({ getAuthState, listContracts, readLiveUser, isCurrent }) {
  const state = await getAuthState()
  if (!isCurrent()) return null
  const { contracts = [], error = null } = (await listContracts()) ?? {}
  if (!isCurrent()) return null
  const live = await readLiveUser()
  if (!isCurrent()) return null
  if (live?.ok !== true) return null
  const liveId = live.user?.id ?? null
  if (liveId !== (state?.userId ?? null)) return null
  if (contracts.some(row => row?.earner_user_id !== liveId)) return null
  return { state, contracts, error, user: live.user ?? null }
}

/**
 * App's guarded commit of session state into shared Home state (Row 10 design
 * v2, K1). Every writer of the Home rows uses it: the initial load, Retry, the
 * refresh after sign-in or a draft delete, and the agreement follow-up. A
 * snapshot is published only if the identity epoch (`getEpoch`, advanced on
 * every sign-in, sign-out and owner clear) did not move from before its first
 * await to the write itself. After `attempts` stale or unconfirmable snapshots
 * it fails closed. It needs no lock or storage, so it works in every browser.
 *
 * @returns {Promise<'published'|'failed'|'abandoned'>}
 */
export async function commitGuardedSession({
  getEpoch, isAlive = () => true,
  getAuthState, listContracts, readLiveUser, publish, failClosed, attempts = 3,
}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (!isAlive()) return 'abandoned'
    const epoch = getEpoch()
    const isCurrent = () => isAlive() && epoch === getEpoch()
    const snap = await loadSessionSnapshot({ getAuthState, listContracts, readLiveUser, isCurrent })
    if (!isAlive()) return 'abandoned'
    if (!snap || !isCurrent()) continue
    publish(snap)
    return 'published'
  }
  if (!isAlive()) return 'abandoned'
  failClosed()
  return 'failed'
}

/**
 * Records every identity transition App's own guarded loads must not outlive,
 * including a sign-in while App still shows anonymous (which the owner auth
 * boundary deliberately ignores), here or in another tab. `bump` is called
 * when the user id changes; INITIAL_SESSION only records who is there, and a
 * re-emitted event for the same user (a token refresh, a tab regaining focus)
 * is not a change.
 */
export function createIdentityEpochTracker(bump) {
  // undefined = not yet known; null = known to have no session.
  let known
  return {
    observe(event, session) {
      const userId = event === 'SIGNED_OUT' ? null : (session?.user?.id ?? null)
      if (event === 'INITIAL_SESSION' && known === undefined) { known = userId; return }
      if (userId === known) return
      known = userId
      bump()
    },
  }
}

/**
 * The counterpart OTP transaction (T220 must-fix 2).
 *
 * The address a code was requested for is pinned as `sentTo` and is the only
 * address verify uses. While a send or verify is in flight, nothing can change
 * the address or the stage: `send`, `verify` and `changeAddress` refuse. A
 * completion from a superseded operation (after `reset`) changes nothing.
 *
 * `send` and `verify` take the transport as an argument, so the caller's
 * current handler is used without the flow holding stale references.
 *
 * State: { stage: 'email'|'busy'|'code'|'verifying', sentTo, error } where
 * error is null or { kind: 'request'|'verify', reason }.
 */
export function createCounterpartOtpFlow({ onChange = () => {} } = {}) {
  let state = { stage: 'email', sentTo: null, error: null }
  let op = 0
  const set = (patch) => { state = { ...state, ...patch }; onChange(state) }
  const inFlight = () => state.stage === 'busy' || state.stage === 'verifying'

  return {
    get state() { return state },
    inFlight,

    async send(email, requestCode) {
      const address = String(email ?? '').trim()
      if (inFlight() || !address) return null
      const mine = ++op
      set({ stage: 'busy', sentTo: null, error: null })
      const result = await requestCode(address)
      if (mine !== op) return result
      if (!result?.ok) set({ stage: 'email', error: { kind: 'request', reason: result?.reason ?? 'error' } })
      else set({ stage: 'code', sentTo: address })
      return result
    },

    async verify(code, verifyCode) {
      const token = String(code ?? '').trim()
      if (state.stage !== 'code' || !state.sentTo || !token) return null
      const address = state.sentTo
      const mine = ++op
      set({ stage: 'verifying', error: null })
      const result = await verifyCode(address, token)
      if (mine !== op) return result
      if (result?.user) set({ stage: 'email', sentTo: null })
      // The code may be used up: back to the address step (the form keeps
      // the address) to request a new one (Codex T227).
      else if (result?.reason === 'needs_new_code') set({ stage: 'email', sentTo: null, error: { kind: 'verify', reason: 'needs_new_code' } })
      else set({ stage: 'code', error: { kind: 'verify', reason: result?.reason ?? 'error' } })
      return result
    },

    /** Leave the code step for a new address. Refused while in flight. */
    changeAddress() {
      if (inFlight()) return false
      op += 1
      set({ stage: 'email', sentTo: null, error: null })
      return true
    },

    /** Abandon whatever is in flight (account switch, unmount). */
    reset() {
      op += 1
      set({ stage: 'email', sentTo: null, error: null })
    },
  }
}
