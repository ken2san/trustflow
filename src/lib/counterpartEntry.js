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
 * One identity-checked snapshot of who this browser is and which rows that
 * account may read. Returns null when `isCurrent()` turned false during any
 * await, or when the auth state or rows cannot be tied to the live user.
 *
 * `isCurrent` must be captured by the caller before calling, so a snapshot
 * that began before a sign-out or account change can never be published.
 * A signed-in state, or any rows, must match a successful live read of the
 * same user id; a read that failed is never taken as "nobody". Matching ids
 * at both ends do not prove who the rows in between belong to, so every row
 * must also be owned (`earner_user_id`) by that confirmed user. RLS lets a
 * user read only rows where they are the earner (`hirer_user_id` is never
 * written), so any other owner means the session changed mid-request.
 *
 * The caller must check `isCurrent()` again at the moment it publishes.
 *
 * @returns {Promise<null|{ state, contracts, error, user, liveOk }>}
 */
export async function loadSessionSnapshot({ getAuthState, listContracts, readLiveUser, isCurrent }) {
  const state = await getAuthState()
  if (!isCurrent()) return null
  const { contracts = [], error = null } = (await listContracts()) ?? {}
  if (!isCurrent()) return null
  const live = await readLiveUser()
  if (!isCurrent()) return null
  const liveId = live?.ok ? (live.user?.id ?? null) : undefined
  const needsIdentity = state?.status === 'signed_in' || contracts.length > 0
  if (needsIdentity && (liveId === undefined || liveId !== (state?.userId ?? null))) return null
  if (live?.ok && liveId !== (state?.userId ?? null)) return null
  if (contracts.some(row => row?.earner_user_id !== liveId)) return null
  return { state, contracts, error, user: live?.ok ? (live.user ?? null) : null, liveOk: live?.ok === true }
}

/**
 * App's guarded commit of session state into shared Home state. Every writer
 * of the Home rows uses it: the initial load, Retry, the refresh after sign-in
 * or a draft delete, and the agreement follow-up. A snapshot is published only
 * if the identity epoch (`getEpoch`, advanced on every sign-in, sign-out and
 * owner clear) did not move from before its first await to the write itself.
 * Each attempt first waits for any pending session write to be decided
 * (`waitSettled`), so it never reads a tentative session; readLiveUser refuses
 * one anyway. After `attempts` stale or unconfirmable snapshots it fails closed.
 *
 * @returns {Promise<'published'|'failed'|'abandoned'>}
 */
export async function commitGuardedSession({
  getEpoch, isAlive = () => true, waitSettled = async () => true,
  getAuthState, listContracts, readLiveUser, publish, failClosed, attempts = 3,
}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await waitSettled()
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
 * What App's auth subscriber may publish for an auth event. Clearing (a
 * sign-out, or a change away from the shown owner) is always published at
 * once. A new signed-in identity is not: its session may be one a pending
 * write has not decided yet (supabase-js emits SIGNED_IN before the write can
 * classify it). App shows no account and re-reads through the guarded commit
 * instead, which waits for the decision.
 *
 * @returns {{ auth: object, recommit: boolean }}
 */
export function gateAppAuthPublish(nextAuth) {
  if (nextAuth?.status !== 'signed_in') return { auth: nextAuth, recommit: false }
  return { auth: { status: 'anonymous', email: null, userId: null }, recommit: true }
}

/**
 * Records every identity transition App's own guarded loads must not outlive,
 * including a sign-in while App still shows anonymous (which the owner auth
 * boundary deliberately ignores). `bump` is called when the user id changes;
 * INITIAL_SESSION only records who is there, and a re-emitted event for the
 * same user (a token refresh, a tab regaining focus) is not a change.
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
 * The counterpart section's session boundary (T220–T222).
 *
 * - Identity: `idSeq` advances whenever the live user changes (an auth event,
 *   or a live read naming someone else). Each change clears the shown account
 *   and the owner's rows at once (onAccount none, onOwnerCleared).
 * - Session writes (verify, sign-out) go through earnerAuth's browser-wide
 *   boundary (`authOps`), which serializes them with the owner's sign-in and
 *   sign-out, the email claim and other tabs, and blocks (and removes, if
 *   still current) a session that an overtaken write installed. That boundary
 *   is module state plus localStorage, so nothing depends on this session
 *   outliving its form or invite.
 * - Reads: a plain account read publishes only if no identity change happened
 *   since it began, it is the latest read, and no session write is pending in
 *   any tab. When the last pending write finishes, the account is read again.
 * - Verify and switch end with `reconcile`, the only path that publishes auth
 *   and rows: a snapshot whose auth, rows and live user agree, published only
 *   if no identity change overtook it, checked again at the write.
 */
export function createCounterpartSession({
  authClient,
  readLiveUser,
  verifyCode,
  signOut,
  getAuthState,
  listContracts,
  onAccount,
  onAuth,
  onContracts,
  onOwnerCleared,
  authOps = { isPending: () => false, subscribe: () => () => {} },
}) {
  let idSeq = 0
  let readSeq = 0
  let disposed = false
  // undefined = not yet known; null = known to have no session.
  let knownUserId

  const identityChanged = (userId) => {
    idSeq += 1
    knownUserId = userId
    readSeq += 1
    onAccount(NO_ACCOUNT)
    onOwnerCleared()
  }

  const observe = (userId) => {
    if (knownUserId === undefined) knownUserId = userId
    else if (userId !== knownUserId) identityChanged(userId)
  }

  const read = async () => {
    const seq = idSeq
    const mine = ++readSeq
    const live = await readLiveUser()
    if (disposed || seq !== idSeq || mine !== readSeq || authOps.isPending() || !live?.ok) return
    observe(live.user?.id ?? null)
    if (seq !== idSeq) return
    readSeq += 1
    onAccount(counterpartAccountFromUser(live.user))
  }

  /** Publish one confirmed snapshot. @returns {{ settled: boolean, user: object|null, liveOk: boolean }} */
  const reconcile = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (disposed) break
      const seq = idSeq
      const isCurrent = () => !disposed && seq === idSeq
      const snap = await loadSessionSnapshot({ getAuthState, listContracts, readLiveUser, isCurrent })
      if (!snap || !isCurrent()) continue
      if (!snap.liveOk) return { settled: false, user: null, liveOk: false }
      observe(snap.user?.id ?? null)
      // A missed identity change was just detected: take a fresh snapshot.
      if (!isCurrent()) continue
      readSeq += 1
      onAccount(counterpartAccountFromUser(snap.user))
      onAuth(snap.state)
      onContracts({ contracts: snap.contracts, error: snap.error })
      return { settled: true, user: snap.user, liveOk: true }
    }
    return { settled: false, user: null, liveOk: false }
  }

  let wasPending = authOps.isPending()
  const offBusy = authOps.subscribe((pending) => {
    if (disposed) return
    if (wasPending && !pending) read()
    wasPending = pending
  })

  const { data } = authClient?.onAuthStateChange?.((event, session) => {
    if (disposed) return
    if (event === 'SIGNED_OUT') {
      if (knownUserId !== null) identityChanged(null)
    } else {
      observe(session?.user?.id ?? null)
    }
    read()
  }) ?? {}

  read()

  return {
    /** @returns {Promise<{ user: object|null, reason: string|null }>} */
    async verify(email, code) {
      // The form is disabled while a session write is pending; refuse here too.
      if (disposed || authOps.isPending()) return { user: null, reason: 'busy' }
      let result
      try {
        result = await verifyCode(email, code)
      } catch {
        result = { user: null, reason: 'error' }
      }
      if (!result?.user) return result ?? { user: null, reason: 'error' }
      if (disposed) return result
      const settled = await reconcile()
      // Success only if the live session is the account this code proved.
      if (settled.settled && settled.user?.id === result.user.id) return result
      return { user: null, reason: 'superseded' }
    },

    /** @returns {Promise<{ ok: boolean, reason?: string }>} */
    async switchAccount() {
      if (disposed || authOps.isPending()) return { ok: false, reason: 'busy' }
      // The expected sign-out: clear at once, so the SDK's SIGNED_OUT is
      // no further change.
      if (knownUserId !== null) identityChanged(null)
      try {
        await signOut()
      } catch {
        // Reconciled below with the live session either way.
      }
      if (disposed) return { ok: false }
      const settled = await reconcile()
      return { ok: settled.settled && settled.liveOk && settled.user === null }
    },

    dispose() {
      disposed = true
      idSeq += 1
      offBusy()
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
