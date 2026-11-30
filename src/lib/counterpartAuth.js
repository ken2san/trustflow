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
} = {}) {
  if (!url || !anonKey) return null
  return createClient(url, anonKey, {
    auth: { ...COUNTERPART_AUTH_OPTIONS, storageKey: `tf-counterpart-${uniqueSuffix()}` },
  })
}

const NO_ACCOUNT = Object.freeze({ status: 'none', userId: null, email: null })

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
 *   waits for the slot's in-flight operations, then asks the server to revoke
 *   its session (`signOut({ scope: 'local' })` on that client only) and
 *   removes the SDK's visibility listener. A failed or unsent logout leaves
 *   the server session alive until it expires; nothing here can use it again.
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

  const openSlot = () => {
    if (!slot) {
      const client = makeClient()
      if (!client) return null
      slot = { client, ops: new Set(), retired: false, account: NO_ACCOUNT }
    }
    return slot
  }

  const isCurrent = (s) => !disposed && slot === s && !s.retired

  // Run one SDK call on the slot's client, tracked so retirement can wait.
  // A throw becomes { error }, like an SDK error return.
  const call = (s, fn) => {
    const op = (async () => {
      try {
        return (await fn(s.client.auth)) ?? {}
      } catch (error) {
        return { error: error ?? new Error('failed') }
      }
    })()
    s.ops.add(op)
    op.finally(() => s.ops.delete(op))
    return op
  }

  const retire = async (s) => {
    s.retired = true
    s.account = NO_ACCOUNT
    await Promise.allSettled([...s.ops])
    let revoked = false
    try {
      const { error } = (await s.client.auth.signOut({ scope: 'local' })) ?? {}
      revoked = !error
    } catch {
      revoked = false
    }
    try { await s.client.auth.stopAutoRefresh?.() } catch { /* listener cleanup only */ }
    return { revoked }
  }

  // Detach the slot before any await, so nothing can start on it again.
  const retireCurrent = () => {
    const s = slot
    slot = null
    return s ? retire(s) : Promise.resolve({ revoked: true })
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
     *         | 'unconfirmed' | 'superseded' | 'error'
     */
    async verify(email, token) {
      const address = String(email ?? '').trim()
      const code = String(token ?? '').trim()
      if (disposed) return { user: null, reason: 'superseded' }
      const s = openSlot()
      if (!s) return { user: null, reason: 'not_configured' }

      const { data, error } = await call(s, auth => auth.verifyOtp({ email: address, token: code, type: 'email' }))
      if (!isCurrent(s)) return { user: null, reason: 'superseded' }
      if (error) {
        const message = String(error.message ?? '').toLowerCase()
        if (message.includes('expired')) return { user: null, reason: 'expired_code' }
        if (error.status === 403 || message.includes('invalid')) return { user: null, reason: 'invalid_code' }
        return { user: null, reason: 'error' }
      }
      const otpUser = data?.user ?? null
      // A session may have been saved on this client: anything short of a
      // confirmed account retires the slot, which asks to revoke it.
      const reject = (reason) => {
        if (slot === s) retireCurrent()
        return { user: null, reason }
      }
      if (!otpUser?.id) return reject('error')

      const live = await call(s, auth => auth.getUser())
      if (!isCurrent(s)) return { user: null, reason: 'superseded' }
      const user = live.error ? null : (live.data?.user ?? null)
      if (!user || user.id !== otpUser.id) return reject('error')
      const account = counterpartAccountFromUser(user)
      if (account.status !== 'verified' || !sameAddress(account.email, address)) return reject('unconfirmed')

      s.account = account
      onAccount(account)
      return { user, reason: null }
    },

    /**
     * Forget this form's account: the slot is retired now, and the next send
     * or verify starts a new client.
     * @returns {Promise<{ revoked: boolean }>} settles after the logout attempt.
     */
    switchAccount() {
      if (disposed) return Promise.resolve({ revoked: true })
      const done = retireCurrent()
      onAccount(NO_ACCOUNT)
      return done
    },

    /** The form is gone: refuse everything from now on. */
    dispose() {
      disposed = true
      return retireCurrent()
    },
  }
}
