// src/lib/counterpartAuth.js
//
// Row 10 Slice 2: the counterpart proves a mailbox on a private, in-memory
// supabase client, never on the shared one that Home, the owner flows and
// every tab read (docs/row10-auth-design-v2.md §2.1).
//
// With `persistSession: false`, supabase-js keeps the session in memory only:
// no localStorage, no BroadcastChannel, no Web Lock. A unique storageKey keeps
// it apart from the shared client. Its `functions.invoke` sends its own
// bearer. So a counterpart session is never seen by App, another tab, or a
// reload, and a late verify can only land on its own client.
//
// Every request this client makes (auth and functions alike) is aborted after
// COUNTERPART_REQUEST_TIMEOUT_MS, so a stalled request cannot hold a retired
// client in memory indefinitely (Codex T226 must-fix 3), and any response body
// over COUNTERPART_RESPONSE_MAX_BYTES is refused (Codex T228).
//
// Nothing here authorizes anything. The server decides C3, the invite, the
// distinct owner and a confirmed email.

import { createClient } from '@supabase/supabase-js'
import { captchaOptions } from './captcha.js'
import { counterpartAccountFromUser } from './counterpartEntry.js'

export const COUNTERPART_AUTH_OPTIONS = Object.freeze({
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
})

export const COUNTERPART_REQUEST_TIMEOUT_MS = 20_000

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

// Largest response body the private client accepts. Auth answers are a few
// KB; Slice 3's credential list is about 250 B a row. Provisional, like the
// deadline (docs/row10-auth-design-v2.md §2.1).
export const COUNTERPART_RESPONSE_MAX_BYTES = 256 * 1024

/** A response refused for size. Like a timeout, it says nothing about what the server did. */
export class CounterpartResponseTooLarge extends Error {
  constructor(limit) {
    super(`counterpart response exceeded ${limit} bytes`)
    this.name = 'CounterpartResponseTooLarge'
    this.limit = limit
  }
}

/**
 * A fetch that aborts after `ms`, and also when the caller's own signal does,
 * and refuses a body larger than `maxBytes`. The deadline covers the whole
 * exchange: the body is read in full under it and handed back as a buffered
 * Response, so a body that stalls after the headers (the SDK reads it with
 * `json()`) also ends (Codex T227). Buffering means no streamed responses;
 * nothing here streams.
 *
 * The size is counted on the decoded chunks as they arrive, so a missing or
 * wrong Content-Length, or a compressed body that expands, cannot get past
 * it; a declared length over the limit is only an early refusal. On refusal
 * the request is aborted, the stream cancelled and the chunks dropped: no
 * partial body is ever returned (Codex T228).
 *
 * The global fetch is read per request, not captured. An abort reaches
 * supabase-js as a failed request; it says nothing about what the server did.
 */
export function boundedFetch(ms, maxBytes, fetchImpl = (...args) => globalThis.fetch(...args)) {
  return async (input, init = {}) => {
    const controller = new AbortController()
    const { signal } = controller
    const timer = setTimeout(() => controller.abort(new Error('counterpart request timed out')), ms)
    const outer = init.signal
    const follow = () => controller.abort(outer.reason)
    if (outer?.aborted) follow()
    else outer?.addEventListener?.('abort', follow, { once: true })
    // Settles only by rejecting, when the deadline, the caller or the size cap aborts.
    const aborted = new Promise((_, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const tooLarge = () => {
      const error = new CounterpartResponseTooLarge(maxBytes)
      controller.abort(error)
      return error
    }
    let response = null
    let reader = null
    try {
      response = await Promise.race([fetchImpl(input, { ...init, signal }), aborted])
      // A body-less status is answered before any size check: a 304's
      // Content-Length may describe the 200 representation (RFC 9110 §8.6).
      if (NULL_BODY_STATUSES.has(response.status)) {
        try { response.body?.cancel?.()?.catch?.(() => {}) } catch { /* best effort */ }
        return new Response(null, {
          status: response.status, statusText: response.statusText, headers: response.headers,
        })
      }
      const declared = Number(response.headers?.get?.('content-length') ?? '')
      if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge()
      let body
      if (typeof response.body?.getReader === 'function') {
        reader = response.body.getReader()
        const chunks = []
        let total = 0
        for (;;) {
          const { done, value } = await Promise.race([reader.read(), aborted])
          if (done) break
          total += value.byteLength
          if (total > maxBytes) throw tooLarge()
          chunks.push(value)
        }
        body = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength }
      } else {
        // No stream (test doubles, some polyfills): the size is checked only
        // after the whole body is read, so time is bounded, memory is not.
        body = await Promise.race([response.arrayBuffer(), aborted])
        if (body.byteLength > maxBytes) throw tooLarge()
      }
      return new Response(body, {
        status: response.status, statusText: response.statusText, headers: response.headers,
      })
    } catch (error) {
      try {
        const cancelled = reader ? reader.cancel(error) : response?.body?.cancel?.(error)
        cancelled?.catch?.(() => {})
      } catch { /* best effort */ }
      throw error
    } finally {
      clearTimeout(timer)
      outer?.removeEventListener?.('abort', follow)
    }
  }
}

function uniqueSuffix() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

/**
 * A new private client, or null when this build has no Supabase connection.
 * Each call returns a distinct client with its own memory storage.
 */
export function createCounterpartAuthClient({
  url = import.meta.env.VITE_SUPABASE_URL,
  anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY,
  timeoutMs = COUNTERPART_REQUEST_TIMEOUT_MS,
  maxBytes = COUNTERPART_RESPONSE_MAX_BYTES,
} = {}) {
  if (!url || !anonKey) return null
  return createClient(url, anonKey, {
    auth: { ...COUNTERPART_AUTH_OPTIONS, storageKey: `tf-counterpart-${uniqueSuffix()}` },
    global: { fetch: boundedFetch(timeoutMs, maxBytes) },
  })
}

const NO_ACCOUNT = Object.freeze({ status: 'none', userId: null, email: null })

// A call on the slot needs this much session left. auth-js 2.99.1 refreshes a
// session on demand inside getSession() once it is within 90 s of expiry
// (EXPIRY_MARGIN_MS), and functions.invoke reads the session for its bearer.
// 180 s = that 90 s + the 30 s outer deadline of a credential call + 60 s of
// slack, so a call never runs on a session the SDK would refresh (design §2.2:
// an expired session asks for a new code instead, K2).
export const DISPATCH_EXPIRY_MARGIN_MS = 180_000

const sameAddress = (a, b) => (
  typeof a === 'string' && typeof b === 'string'
  && a.trim().length > 0 && a.trim().toLowerCase() === b.trim().toLowerCase()
)

/**
 * One counterpart form's auth: created when the form mounts, disposed when it
 * unmounts. It holds at most one slot { client, ops, retired, account }:
 *
 * - A slot (and its client) is created lazily by the first send or verify.
 * - Every operation captures its slot before its first await and checks it
 *   after every await. A result from a slot that was retired or replaced is
 *   discarded ('superseded'), even if the server already acted on it.
 * - `switchAccount` and `dispose` retire the slot synchronously. Retirement
 *   first cleans up locally without waiting on the network: it removes the
 *   SDK's visibility listener and auto-refresh (`stopAutoRefresh`, after the
 *   client's own local initialization). Then it waits for the slot's
 *   in-flight operations, each bounded by the request timeout, asks the
 *   server to revoke its session (`signOut({ scope: 'local' })` on that client
 *   only, also bounded) and drops the client.
 * - A logout is a request, not proof. A failed, timed-out or unsent one leaves
 *   the server session usable for as long as the project's session settings
 *   allow, which can outlast the issued access token (about 1 h); and a verify
 *   that timed out may have created a session this client never received.
 *   Nothing in this browser can use either again.
 * - A verified account is exposed (`onAccount`) only after a live read on the
 *   same client confirms the OTP's user: same id, not anonymous, email
 *   confirmed, and the address the code was sent to. No auth event is
 *   subscribed, so nothing else can publish an account.
 */
export function createCounterpartAuth({
  onAccount = () => {},
  makeClient = createCounterpartAuthClient,
} = {}) {
  let slot = null
  let disposed = false
  // Each slot (client) gets its own number, so a caller can tie its calls to
  // the slot it was set up for (Codex T251).
  let generations = 0
  // Moved by every switch and dispose, even on an empty slot: a verify
  // reserves its value before any notify, and stops if it has moved (T257).
  let intent = 0
  // Told synchronously whenever the current slot stops being the same
  // verified slot (retired, or its session about to be swapped by a verify).
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* a listener must not break retirement */ }
    }
  }

  const openSlot = () => {
    if (!slot) {
      const client = makeClient()
      if (!client) return null
      slot = { client, ops: new Set(), retired: false, account: NO_ACCOUNT, expiresAtMs: Number.NaN, generation: ++generations }
    }
    return slot
  }

  const isCurrent = (s) => !disposed && slot === s && !s.retired

  // Run one SDK call on the slot's client, tracked so retirement can wait.
  // A throw becomes { error }, like an SDK error return. The op is registered
  // before the SDK call starts and re-checks the slot (and the caller's own
  // condition) at its start: a slot retired in between never starts the call
  // (Codex T255).
  const NOT_STARTED = Object.freeze({ error: Object.freeze({ message: 'superseded' }), notStarted: true })
  const call = (s, fn, stillWanted = () => true) => {
    const op = Promise.resolve().then(async () => {
      if (!isCurrent(s) || !stillWanted()) return NOT_STARTED
      try {
        return (await fn(s.client.auth)) ?? {}
      } catch (error) {
        return { error: error ?? new Error('failed') }
      }
    })
    s.ops.add(op)
    op.finally(() => s.ops.delete(op))
    return op
  }

  // Local only: initialization reads this client's memory storage, so the
  // listener it registers is removed without any request.
  const cleanUpLocally = async (client) => {
    try { await client.auth.initialize?.() } catch { /* still stop below */ }
    try { await client.auth.stopAutoRefresh?.() } catch { /* listener cleanup only */ }
  }

  const retire = async (s) => {
    s.retired = true
    s.account = NO_ACCOUNT
    s.expiresAtMs = Number.NaN
    const client = s.client
    const local = cleanUpLocally(client)
    await Promise.allSettled([...s.ops])
    let signOutOk = false
    try {
      const { error } = (await client.auth.signOut({ scope: 'local' })) ?? {}
      signOutOk = !error
    } catch { /* not accepted */ }
    await local
    s.client = null
    return { signOutOk }
  }

  // Detach the slot before any await, so nothing can start on it again.
  const retireCurrent = () => {
    const s = slot
    slot = null
    if (s) notify()
    return s ? retire(s) : Promise.resolve({ signOutOk: true })
  }

  // The verify itself, on one slot, for one attempt: `mine` says the slot is
  // still current and this attempt still owns it, checked at each SDK call's
  // start and after every await.
  const verifyOn = async (s, address, code, mine) => {
    const { data, error } = await call(s, auth => auth.verifyOtp({ email: address, token: code, type: 'email' }), mine)
    if (!mine()) return { user: null, reason: 'superseded' }
    // A session may have been saved on this client: anything short of a
    // confirmed account retires the slot, which asks to revoke it.
    const reject = (reason) => {
      if (slot === s) retireCurrent()
      return { user: null, reason }
    }
    if (error) {
      // Only the server's own refusal of the code (a 4xx answer) proves no
      // session was saved. A timeout, a network failure or a throw may come
      // after the save, so it retires the slot (Codex T226).
      const status = typeof error.status === 'number' ? error.status : 0
      if (status < 400 || status >= 500) return reject('needs_new_code')
      const message = String(error.message ?? '').toLowerCase()
      if (message.includes('expired')) return { user: null, reason: 'expired_code' }
      if (status === 403 || message.includes('invalid')) return { user: null, reason: 'invalid_code' }
      return { user: null, reason: 'error' }
    }
    const otpUser = data?.user ?? null
    // From here the server accepted the code, so it is used up.
    if (!otpUser?.id) return reject('needs_new_code')

    const live = await call(s, auth => auth.getUser(), mine)
    if (!mine()) return { user: null, reason: 'superseded' }
    const user = live.error ? null : (live.data?.user ?? null)
    if (!user || user.id !== otpUser.id) return reject('needs_new_code')
    const account = counterpartAccountFromUser(user)
    if (account.status !== 'verified' || !sameAddress(account.email, address)) return reject('unconfirmed')

    s.account = account
    // The session this account was verified with: dispatch refuses once it
    // is near expiry. Missing or malformed stays NaN, so dispatch refuses.
    const expiresAtMs = Number(data?.session?.expires_at) * 1000
    s.expiresAtMs = Number.isFinite(expiresAtMs) ? expiresAtMs : Number.NaN
    onAccount(account)
    // A switch or dispose inside that notify has already retired this slot:
    // never hand back a success for an account that is gone (T257).
    if (!mine()) return { user: null, reason: 'superseded' }
    return { user, reason: null }
  }

  return {
    /** The account this form has verified, or status 'none'. */
    get account() { return slot?.account ?? NO_ACCOUNT },

    /**
     * Send a code that may create an account (`shouldCreateUser: true`,
     * decision D1(b)). Never wired to SignInView, which stays sign-in only.
     * @returns {Promise<{ ok: boolean, reason: string|null }>}
     *   reason: 'not_configured' | 'invalid_email' | 'captcha_failed'
     *         | 'rate_limited' | 'superseded' | 'error'
     */
    async requestCode(email, captchaToken = null) {
      const address = String(email ?? '').trim()
      if (disposed) return { ok: false, reason: 'superseded' }
      if (!address) return { ok: false, reason: 'invalid_email' }
      const s = openSlot()
      if (!s) return { ok: false, reason: 'not_configured' }
      const { error } = await call(s, auth => auth.signInWithOtp({
        email: address,
        options: { shouldCreateUser: true, ...captchaOptions(captchaToken) },
      }))
      if (!isCurrent(s)) return { ok: false, reason: 'superseded' }
      if (!error) return { ok: true, reason: null }
      const code = error.code ?? ''
      if (code === 'captcha_failed') return { ok: false, reason: 'captcha_failed' }
      if (code === 'over_email_send_rate_limit') return { ok: false, reason: 'rate_limited' }
      if (code === 'email_address_invalid') return { ok: false, reason: 'invalid_email' }
      return { ok: false, reason: 'error' }
    },

    /**
     * Exchange the code for a session on this form's client, then confirm it
     * with a live read on the same client.
     * @returns {Promise<{ user: object|null, reason: string|null }>}
     *   reason: 'not_configured' | 'invalid_code' | 'expired_code'
     *         | 'unconfirmed' | 'needs_new_code' | 'superseded' | 'error'
     *   'needs_new_code': the code may already be used up (the server may
     *   have accepted it), so retyping it is pointless (Codex T227).
     */
    async verify(email, token) {
      const address = String(email ?? '').trim()
      const code = String(token ?? '').trim()
      if (disposed) return { user: null, reason: 'superseded' }
      // One verify at a time per slot: overlapping verifies would share one
      // client and its session. Checked before reserving anything, so a
      // refused second verify cannot cancel the first.
      if (slot?.verifying) return { user: null, reason: 'busy' }
      // Reserved before any notify: a switch or dispose from a listener moves
      // `intent`, even when it finds the slot already empty (T257).
      const ticket = ++intent
      // A verify on an already verified slot would swap the session on a
      // client that running calls still read their bearer from. Retire that
      // slot now, exactly as a switch does (its logout waits for those calls),
      // and verify on a new slot with a new client (Codex T255).
      if (slot && slot.account.status === 'verified') {
        retireCurrent()
        onAccount(NO_ACCOUNT)
      }
      // A listener may have switched or disposed synchronously: nothing is
      // opened and nothing is sent.
      if (disposed || intent !== ticket) return { user: null, reason: 'superseded' }
      const s = openSlot()
      if (!s) return { user: null, reason: 'not_configured' }
      const attempt = {}
      s.verifying = attempt
      // This attempt is still the slot's and still wanted: checked at each SDK
      // call's start and after every await.
      const mine = () => isCurrent(s) && s.verifying === attempt && intent === ticket
      try {
        const result = await verifyOn(s, address, code, mine)
        // This await resumes a microtask after verifyOn settles: a switch or
        // dispose the success notify scheduled may have run in between. Only a
        // success is turned into 'superseded'; other reasons stay (Codex T258).
        if (result.user && !mine()) return { user: null, reason: 'superseded' }
        return result
      } finally {
        if (s.verifying === attempt) s.verifying = null
      }
    },

    /**
     * Run one call on this form's client for its verified account (Slice 3
     * issue, list and revoke; design §2.2). The client reaches only `fn`.
     *
     * Refused without running `fn`: a disposed form ('superseded'); no slot, a
     * retired one, or no verified account ('not_verified'); a slot other than
     * the one `expect` names ('wrong_slot'); a session within
     * DISPATCH_EXPIRY_MARGIN_MS of expiry ('needs_new_code'). The call is
     * tracked, so retirement waits for it before asking to revoke the session.
     * `fn` must bound its own duration (the credential helpers do: 30 s).
     * If the slot was switched or disposed while the call ran, its value is
     * dropped ('superseded'), even if the server already acted on it.
     *
     * @template T
     * @param {(client: object) => Promise<T>} fn
     * @returns {Promise<{ ok: true, value: T } | { ok: false, reason: 'superseded'|'not_verified'|'needs_new_code'|'error' }>}
     */
    async dispatch(fn, { nowMs = Date.now(), expect = null } = {}) {
      if (disposed) return { ok: false, reason: 'superseded' }
      // Tests inject a clock; later checks keep the same offset from real time.
      const skew = nowMs - Date.now()
      // Every condition a call needs, checked on entry AND again right before
      // fn runs: the slot may change in between (Codex T253).
      const refusal = (s) => {
        if (!s || s.retired || s.account.status !== 'verified') return 'not_verified'
        // A caller bound to one verified slot never runs on another, even a
        // newer slot or session for a different (or the same) account.
        if (expect && (expect.generation !== s.generation || expect.userId !== s.account.userId)) return 'wrong_slot'
        if (!(Number.isFinite(s.expiresAtMs) && s.expiresAtMs - (Date.now() + skew) > DISPATCH_EXPIRY_MARGIN_MS)) {
          return 'needs_new_code'
        }
        return null
      }
      const s = slot
      const before = refusal(s)
      if (before) return { ok: false, reason: before }
      const generation = s.generation
      const client = s.client
      // Registered before fn runs, so a switch or dispose that fn itself
      // triggers synchronously still waits for this call (Codex T251).
      let began = false
      let atStart = null
      const op = Promise.resolve().then(() => {
        atStart = !isCurrent(s) ? 'superseded' : refusal(s)
        if (atStart) return undefined
        began = true
        return fn(client)
      })
      s.ops.add(op)
      op.then(() => s.ops.delete(op), () => s.ops.delete(op))
      const sameSlot = () => isCurrent(s) && s.generation === generation
      let value
      try {
        value = await op
      } catch {
        return sameSlot() ? { ok: false, reason: 'error' } : { ok: false, reason: 'superseded' }
      }
      // Refused at its start: nothing was sent.
      if (!began) return { ok: false, reason: atStart ?? 'superseded' }
      if (!sameSlot()) return { ok: false, reason: 'superseded' }
      return { ok: true, value }
    },

    /**
     * Be told, synchronously, when the current slot stops being the same
     * verified slot: retired (switch, dispose, a rejected verify) or about to
     * swap its session (a verify on a verified slot).
     * @returns {() => void} unsubscribe
     */
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    /**
     * The current slot's verified account and generation, or null. A caller
     * captures it once and passes it as `expect` to every dispatch.
     * @returns {{ userId: string, generation: number } | null}
     */
    binding() {
      const s = slot
      if (disposed || !s || s.retired || s.account.status !== 'verified') return null
      return { userId: s.account.userId, generation: s.generation }
    },

    /**
     * Forget this form's account: the slot is retired now, and the next send
     * or verify starts a new client.
     * @returns {Promise<{ signOutOk: boolean }>} settles after the logout
     *   attempt. `signOutOk` means only that the SDK returned no error (or
     *   there was nothing to sign out): never proof the server revoked a
     *   session. For tests and logs only.
     */
    switchAccount() {
      if (disposed) return Promise.resolve({ signOutOk: true })
      intent += 1
      const done = retireCurrent()
      onAccount(NO_ACCOUNT)
      return done
    },

    /** The form is gone: refuse everything from now on. */
    dispose() {
      disposed = true
      intent += 1
      return retireCurrent()
    },
  }
}
