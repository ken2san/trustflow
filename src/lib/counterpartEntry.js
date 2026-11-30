// src/lib/counterpartEntry.js
//
// Row 10 Slice 2: pure decisions for the authenticated counterpart entry on
// the invite screen. Nothing here authorizes anything. The server's
// `issue_entry_agent_credential` decides C3, the invite, the distinct owner
// and a confirmed email, and refuses all of them with one `403 not_authorized`.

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

const NO_ACCOUNT = Object.freeze({ status: 'none', userId: null, email: null })

/**
 * The counterpart section's session boundary (T220 must-fix 1).
 *
 * Every async result (account read, OTP completion, sign-out reconcile,
 * contract list) is bound to a generation. The generation advances on
 * dispose, on sign-out, and whenever the live identity changes (an auth event
 * or a read naming a different user than the one last known). A completion
 * from an older generation writes nothing. On an identity change the shown
 * account and the owner's contract list are cleared at once, before any
 * re-read resolves, so the previous account's rows (which include invite
 * tokens and private terms, and which Home renders) never linger or return.
 *
 * Only account reads are additionally sequenced: the latest read wins even
 * within one generation.
 */
export function createCounterpartSession({
  authClient,
  getUser,
  verifyCode,
  signOut,
  getAuthState,
  listContracts,
  onAccount,
  onAuth,
  onContracts,
  onOwnerCleared,
}) {
  let gen = 0
  let readSeq = 0
  let disposed = false
  // undefined = not yet known; null = known to have no session.
  let knownUserId

  const live = g => !disposed && g === gen

  const identityChanged = (userId) => {
    gen += 1
    knownUserId = userId
    readSeq += 1
    onAccount(NO_ACCOUNT)
    onOwnerCleared()
  }

  // Record who the live session is. Returns false if that is a change.
  const observe = (userId) => {
    if (knownUserId === undefined) { knownUserId = userId; return true }
    if (userId !== knownUserId) { identityChanged(userId); return false }
    return true
  }

  const read = async () => {
    const g = gen
    const seq = ++readSeq
    const user = await getUser()
    if (!live(g) || seq !== readSeq) return
    observe(user?.id ?? null)
    readSeq += 1
    onAccount(counterpartAccountFromUser(user))
  }

  const { data } = authClient?.onAuthStateChange?.((event, session) => {
    if (disposed) return
    const userId = session?.user?.id ?? null
    if (event === 'SIGNED_OUT' && knownUserId !== null) identityChanged(null)
    else observe(userId)
    read()
  }) ?? {}

  read()

  /** Commit a confirmed live user's account, auth state and contracts. */
  const commitLive = async (user) => {
    observe(user?.id ?? null)
    const g = gen
    readSeq += 1
    onAccount(counterpartAccountFromUser(user))
    const auth = await getAuthState()
    if (!live(g)) return
    onAuth(auth)
    if (auth?.status !== 'signed_in') return
    const { contracts, error } = await listContracts()
    if (!live(g)) return
    onContracts({ contracts, error })
  }

  return {
    async verify(email, code) {
      const result = await verifyCode(email, code)
      if (disposed || !result?.user) return result
      // The SDK established a session for result.user. Commit only if that is
      // still the live session: a cross-tab change or sign-out meanwhile wins.
      const user = await getUser()
      if (disposed || !user || user.id !== result.user.id) return result
      await commitLive(user)
      return result
    },

    async switchAccount() {
      identityChanged(null)
      await signOut()
      if (disposed) return { ok: false }
      // Do not trust the sign-out result: reconcile with the live session.
      const user = await getUser()
      if (disposed) return { ok: false }
      await commitLive(user)
      return { ok: !user }
    },

    dispose() {
      disposed = true
      gen += 1
      data?.subscription?.unsubscribe?.()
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
      if (!result?.user) set({ stage: 'code', error: { kind: 'verify', reason: result?.reason ?? 'error' } })
      else set({ stage: 'email', sentTo: null })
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
