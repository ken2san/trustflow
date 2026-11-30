// src/lib/earnerAuth.js
// Turns the anonymous Earner into a recoverable permanent user by linking an
// email identity to the SAME auth.users id, so contracts they created do not
// become unreachable when this browser's storage is cleared.
//
// A 6-digit OTP is used rather than a confirmation link: the link form would
// send the Earner out to their mail client and back in a new tab, mid-send,
// and the pending contract would have to survive that round trip. The OTP
// keeps them on the page.
//
// Measured against this project on 2026-09-23:
//   signInAnonymously()      -> is_anonymous = true, email = ''
//   updateUser({ email })    -> is_anonymous STAYS true (verified after a
//                               token refresh too); only email_change is set,
//                               email_change_confirm_status = 0, and only the
//                               new-address token exists — an anonymous user
//                               has no current email, so despite the project's
//                               Secure Email Change setting there is just one
//                               OTP to confirm
//   after verifyOtp()        -> is_anonymous = false
// The database's verified_earner_only_insert policy keys off exactly that
// is_anonymous claim, so it stays closed for the whole pending window.

import { supabase } from './supabase.js'
import { captchaOptions } from './captcha.js'

const NOT_CONFIGURED = new Error('Supabase is not configured')

// ── One boundary for every session write in this browser ────────────────────
//
// Verifying a code and signing out both replace the session that every tab of
// this origin shares. They run one at a time: queued within this tab, and,
// where the browser has the Web Locks API, under one lock across tabs, so a
// sign-in in another tab of this app waits instead of racing. The boundary is
// module state, so it survives view changes and App remounts.
//
// The lock is best effort: a tab that waits too long runs anyway, a browser
// without Web Locks has none, and a session can still change underneath (an
// expiry, another app on the origin). So a verify also watches the session
// while it runs; see verifySignInCode.

const AUTH_LOCK_NAME = 'trustflow-auth-session-write'
const AUTH_LOCK_WAIT_MS = 30_000
let authTail = Promise.resolve()
let authPending = 0
const authBusyListeners = new Set()

function setAuthPending(delta) {
  authPending += delta
  for (const fn of [...authBusyListeners]) fn(authPending > 0)
}

/** True while any session write is queued or running in this tab. */
export function isAuthOperationPending() {
  return authPending > 0
}

/** Calls fn(busy) now and on every change. Returns an unsubscribe. */
export function subscribeAuthOperations(fn) {
  authBusyListeners.add(fn)
  fn(authPending > 0)
  return () => { authBusyListeners.delete(fn) }
}

async function underBrowserLock(fn) {
  const locks = globalThis.navigator?.locks
  if (!locks?.request) return fn()
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), AUTH_LOCK_WAIT_MS)
  let started = false
  try {
    return await locks.request(AUTH_LOCK_NAME, { signal: abort.signal }, () => {
      started = true
      clearTimeout(timer)
      return fn()
    })
  } catch (err) {
    // Waited too long for another tab: run anyway; the session watch in
    // verifySignInCode still catches an overlap.
    if (!started && abort.signal.aborted) return fn()
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** Run one session write after every earlier one. Rejections propagate. */
export function runAuthOperation(fn) {
  setAuthPending(+1)
  const run = authTail.then(() => underBrowserLock(fn))
  authTail = run.catch(() => {})
  return run.finally(() => setAuthPending(-1))
}

// Users whose session a superseded verify installed and could not remove.
// Their live reads are refused (readLiveUser is not ok), so every guarded
// snapshot fails closed for them until they sign in again or sign out.
const quarantinedUserIds = new Set()

/** Whether this user's session came from a superseded verify. */
export function isQuarantinedUser(userId) {
  return typeof userId === 'string' && quarantinedUserIds.has(userId)
}

/**
 * Ask Supabase to send a 6-digit code to `email`. Does not change the session.
 * @returns {Promise<{ error: Error|null }>}
 */
export async function requestEarnerVerification(email) {
  if (!supabase) return { error: NOT_CONFIGURED }
  const { error } = await supabase.auth.updateUser({ email })
  return { error: error ?? null }
}

/**
 * Confirm the code. On success the anonymous user becomes permanent, keeping
 * the same id, and the refreshed session carries is_anonymous = false.
 * @returns {Promise<{ user: object|null, error: Error|null }>}
 */
export async function verifyEarnerOtp(email, token) {
  if (!supabase) return { user: null, error: NOT_CONFIGURED }
  const { data, error } = await supabase.auth.verifyOtp({
    email,
    token: String(token).trim(),
    type: 'email_change',
  })
  return { user: data?.user ?? null, error: error ?? null }
}

/**
 * Whether the current session belongs to a verified (permanent) Earner.
 * Anything else — anonymous, signed out, unconfigured — is false.
 *
 * Forces a token refresh rather than reading the cached session, and this is
 * load-bearing, not caution for its own sake. verified_earner_only_insert
 * checks auth.jwt() ->> 'is_anonymous' — a claim baked into the access token
 * when it was minted — not a live lookup on auth.users. A token minted while
 * still anonymous keeps that claim until something re-mints it; getUser()
 * alone reports the live, correct row and would say "verified" while the
 * stale token in hand still fails the insert. Reproduced 2026-09-27: a
 * contract created hours after the email was claimed, in a session whose
 * held token predated it, hit `new row violates row-level security policy
 * "verified_earner_only_insert"` immediately after this function said true.
 * refreshSession() re-mints from the current server-side state, so the token
 * this function just confirmed is also the one the next write will use.
 */
export async function isEarnerVerified() {
  if (!supabase) return false
  try {
    // refreshSession() throws outright — rather than resolving with an
    // { error } — when the stored session's refresh token no longer names
    // anyone, which is exactly what a session left over from a deleted
    // account looks like (reproduced 2026-09-27: deleting a test user from
    // the dashboard while its browser still held that session surfaced
    // "Auth session missing!" as a raw, uncaught error). Not verified and
    // nothing to verify are the same answer here: false, so the caller falls
    // through to requesting a fresh claim instead of crashing.
    const { data, error } = await supabase.auth.refreshSession()
    if (error || !data?.user) return false
    return data.user.is_anonymous === false
  } catch {
    return false
  }
}

// ── Returning from a fresh browser ──────────────────────────────────────────
//
// The flow above makes an anonymous user permanent once. It does nothing for
// the same person arriving on a new device, where there is no session to
// upgrade — they were anonymous, so there was never a password, and their
// contracts are reachable only through RLS on the original auth.users.id.
//
// signInWithOtp against that same email returns a session for that same id, so
// the contracts come back. Two properties of it matter:
//
//   shouldCreateUser: false  — this is sign-in, never signup. A typo cannot
//     silently mint a second account that owns nothing, which would look like
//     "my contracts disappeared".
//   Supabase answers an unknown address with the same otp_disabled error it
//     uses elsewhere, so the endpoint does not reveal which emails are
//     registered. We keep that ambiguity in the message we show.
//
// Measured against this project on 2026-09-24: email auth is enabled
// (/auth/v1/settings → external.email true, disable_signup false), and the
// endpoint accepts a known address. The built-in mailer rate-limits sends to a
// handful per hour and returns over_email_send_rate_limit, which is the real
// constraint on this flow until Custom SMTP is configured — it is reported to
// the user as a wait, not as a failure of their address.

/** Remembers who was last signed in, so an expired session can say whose. */
const LAST_EMAIL_KEY = 'tf_last_earner_email'

export function rememberEarnerEmail(email) {
  try { localStorage.setItem(LAST_EMAIL_KEY, email) } catch { /* private mode */ }
}

export function recallEarnerEmail() {
  try { return localStorage.getItem(LAST_EMAIL_KEY) } catch { return null }
}

function forgetEarnerEmail() {
  try { localStorage.removeItem(LAST_EMAIL_KEY) } catch { /* private mode */ }
}

/**
 * Send a sign-in code to an existing Earner's address.
 *
 * @returns {Promise<{ ok: boolean, reason: string|null }>}
 *          reason is 'not_configured' | 'unknown_email' | 'rate_limited'
 *                  | 'captcha_failed'
 *                  | 'invalid_email' | 'error'
 */
export async function requestSignInCode(email, captchaToken = null) {
  if (!supabase) return { ok: false, reason: 'not_configured' }

  const address = String(email ?? '').trim()
  if (!address) return { ok: false, reason: 'invalid_email' }

  // `/auth/v1/otp` is one of the endpoints CAPTCHA protection covers. Without
  // the token a protected project answers 400 captcha_failed and nobody can
  // sign in at all — measured on production 2026-11-06. See lib/captcha.js.
  const { error } = await supabase.auth.signInWithOtp({
    email: address,
    options: { shouldCreateUser: false, ...captchaOptions(captchaToken) },
  })

  if (!error) return { ok: true, reason: null }

  const code = error.code ?? ''
  // Kept distinct from every other failure here: "the challenge did not pass"
  // is a statement about this browser, while 'unknown_email' and
  // 'rate_limited' are statements about the address or the project. Collapsing
  // them is exactly how the 2026-11-06 outage presented itself to the user —
  // as "Could not send the code", which sent the operator looking at mail.
  if (code === 'captcha_failed') return { ok: false, reason: 'captcha_failed' }
  if (code === 'otp_disabled') {
    // The signed-out screen names the remembered address and offers to bring
    // its work back. The backend has just said there is nothing to sign in to
    // at that address, so keeping it would repeat that offer on every reload —
    // which is how an account deleted out from under a browser ends up being
    // told its records are safe. Only the remembered address is dropped: a
    // mistyped one in the box must not erase a good memory. Dropping it costs
    // a convenience and leaves the screen saying only that this browser is
    // signed out, which stays true either way — `otp_disabled` also covers
    // sending being switched off project-wide, so this cannot be read as
    // proof the account is gone.
    if (recallEarnerEmail() === address) forgetEarnerEmail()
    return { ok: false, reason: 'unknown_email' }
  }
  if (code === 'over_email_send_rate_limit') return { ok: false, reason: 'rate_limited' }
  if (code === 'email_address_invalid') return { ok: false, reason: 'invalid_email' }
  return { ok: false, reason: 'error' }
}

/**
 * Row 10 counterpart entry only: send a code that may CREATE an account
 * (`shouldCreateUser: true`, decision D1(b)), so someone invited to a deal
 * who has never used TrustFlow can prove their mailbox. `requestSignInCode`
 * above stays sign-in only; this is never wired to SignInView.
 *
 * Not measured against hosted GoTrue yet: whether a brand-new address gets an
 * OTP code (not only a link) and whether `verifyOtp({ type: 'email' })` then
 * sets `email_confirmed_at` must be checked on E2E before the flag is turned on.
 *
 * @returns {Promise<{ ok: boolean, reason: string|null }>}
 *          reason is 'not_configured' | 'rate_limited' | 'captcha_failed'
 *                  | 'invalid_email' | 'error'
 */
export async function requestCounterpartCode(email, captchaToken = null) {
  if (!supabase) return { ok: false, reason: 'not_configured' }

  const address = String(email ?? '').trim()
  if (!address) return { ok: false, reason: 'invalid_email' }

  const { error } = await supabase.auth.signInWithOtp({
    email: address,
    options: { shouldCreateUser: true, ...captchaOptions(captchaToken) },
  })
  if (!error) return { ok: true, reason: null }

  const code = error.code ?? ''
  if (code === 'captcha_failed') return { ok: false, reason: 'captcha_failed' }
  if (code === 'over_email_send_rate_limit') return { ok: false, reason: 'rate_limited' }
  if (code === 'email_address_invalid') return { ok: false, reason: 'invalid_email' }
  // No 'unknown_email' here: this request may create the account, and the
  // remembered-address cleanup in requestSignInCode does not apply.
  return { ok: false, reason: 'error' }
}

/**
 * The live authenticated user. Unlike getAuthState it never falls back to a
 * remembered address, so a caller deciding who the account is reads only what
 * the session holds now (including `email_confirmed_at`).
 *
 * `ok` separates "no session" (ok, user null) from a read that failed (not
 * ok): a failed read must never be taken as proof that a sign-out happened.
 *
 * @returns {Promise<{ ok: boolean, user: object|null }>}
 */
export async function readLiveUser() {
  if (!supabase) return { ok: true, user: null }
  try {
    const { data, error } = await supabase.auth.getUser()
    if (!error) {
      const user = data?.user ?? null
      // A session a superseded verify left behind is never confirmed.
      if (isQuarantinedUser(user?.id)) return { ok: false, user: null }
      return { ok: true, user }
    }
    if (error.name === 'AuthSessionMissingError') return { ok: true, user: null }
    return { ok: false, user: null }
  } catch {
    return { ok: false, user: null }
  }
}

/**
 * Exchange the emailed code for a session on the original account.
 *
 * type 'email' is the sign-in code, distinct from the 'email_change' type used
 * when an anonymous user first claims an address — same six digits, different
 * verification path, and using the wrong one fails with a confusing error.
 *
 * It runs through the session-write boundary. If another sign-in or sign-out
 * reached this browser's session while the code was being checked, the
 * session this older request installed is removed (or quarantined) and the
 * result is 'superseded' — it never stands in for the newer one.
 *
 * @returns {Promise<{ user: object|null, reason: string|null }>}
 *          reason is 'not_configured' | 'invalid_code' | 'expired_code' |
 *          'superseded' | 'error'
 */
export async function verifySignInCode(email, token) {
  if (!supabase) return { user: null, reason: 'not_configured' }
  return runAuthOperation(() => verifyUnderBoundary(email, token))
}

async function verifyUnderBoundary(email, token) {
  // Who held the session when this operation began, and every identity the
  // SDK reported while it ran. verifyOtp saves its session and emits
  // SIGNED_IN before it returns, so its own user shows up here; anyone else
  // (another tab's sign-in or sign-out) means this operation was overtaken.
  let startUserId
  try {
    const { data } = (await supabase.auth.getSession?.()) ?? {}
    startUserId = data?.session?.user?.id ?? null
  } catch {
    startUserId = undefined
  }
  const seen = []
  const { data: watch } = supabase.auth.onAuthStateChange?.((event, session) => {
    if (event === 'INITIAL_SESSION') return
    seen.push(event === 'SIGNED_OUT' ? null : (session?.user?.id ?? null))
  }) ?? {}

  let data
  let error
  try {
    ;({ data, error } = await supabase.auth.verifyOtp({
      email: String(email ?? '').trim(),
      token: String(token ?? '').trim(),
      type: 'email',
    }))
  } finally {
    watch?.subscription?.unsubscribe?.()
  }

  if (error) {
    const message = (error.message ?? '').toLowerCase()
    if (message.includes('expired')) return { user: null, reason: 'expired_code' }
    if (error.status === 403 || message.includes('invalid')) return { user: null, reason: 'invalid_code' }
    return { user: null, reason: 'error' }
  }

  const user = data?.user ?? null
  if (!user) return { user: null, reason: 'error' }

  const overtaken = seen.some(id => id !== user.id && id !== startUserId)
  if (overtaken) {
    // The SDK may already have saved this older operation's session over the
    // newer one. Remove it rather than let it drive anything; if that fails,
    // quarantine it so guarded reads refuse it.
    let removed
    try {
      const { data: now } = (await supabase.auth.getSession?.()) ?? {}
      if (now?.session?.user?.id !== user.id) removed = true
      else {
        const { error: outError } = (await supabase.auth.signOut({ scope: 'local' })) ?? {}
        removed = !outError
      }
    } catch {
      removed = false
    }
    if (!removed) quarantinedUserIds.add(user.id)
    return { user: null, reason: 'superseded' }
  }

  quarantinedUserIds.delete(user.id)
  if (user.email) rememberEarnerEmail(user.email)
  return { user, reason: null }
}

/**
 * Who, if anyone, this browser is currently acting as.
 *
 * `status` is:
 *   'signed_in'  a verified Earner — their contracts are readable
 *   'anonymous'  a throwaway identity, or none at all
 *   'expired'    anonymous now, but this browser was signed in before, so the
 *                session lapsed rather than never existing. The difference
 *                matters: one is a new user, the other is someone who will
 *                otherwise think their contracts vanished.
 *
 * @returns {Promise<{ status: 'signed_in'|'anonymous'|'expired', email: string|null, userId: string|null }>}
 */
export async function getAuthState() {
  const remembered = recallEarnerEmail()
  if (!supabase) return { status: 'anonymous', email: remembered, userId: null }

  const { data, error } = await supabase.auth.getUser()
  const user = error ? null : data?.user

  if (user && user.is_anonymous === false) {
    if (user.email) rememberEarnerEmail(user.email)
    return { status: 'signed_in', email: user.email ?? remembered, userId: user.id }
  }

  return {
    status: remembered ? 'expired' : 'anonymous',
    email: remembered,
    userId: user?.id ?? null,
  }
}

/**
 * End the session on this device and stop claiming to know who this was.
 *
 * Scoped to 'local' deliberately. supabase-js defaults to 'global', which
 * revokes every refresh token the account holds — signing out of a borrowed
 * laptop would also sign the Earner out of their own phone, mid-contract, with
 * no explanation. Signing out here means this browser.
 */
/**
 * @returns {Promise<{ ok: boolean }>} ok is false when the SDK returned an
 *   error. A thrown SDK failure still propagates, exactly as before, so the
 *   owner's sign-out stops at it; the counterpart path catches it itself.
 *   It runs through the session-write boundary (runAuthOperation).
 */
export async function signOutEarner() {
  forgetEarnerEmail()
  if (!supabase) return { ok: true }
  return runAuthOperation(async () => {
    const { error } = (await supabase.auth.signOut({ scope: 'local' })) ?? {}
    if (!error) quarantinedUserIds.clear()
    return { ok: !error }
  })
}

// ── Turning a raw Auth error into something that says what to do ───────────
//
// updateUser({ email }) (the first-time claim, in the BYOC form) does not go
// through requestSignInCode above, so it never got the reason mapping that
// gives — it showed error.message verbatim. That is fine for most errors, but
// wrong for the two rate limits GoTrue raises on sending mail, because both
// read as permanent to someone who does not already know otherwise:
//   - the short per-request cooldown embeds its own countdown in the message
//     ("For security purposes, you can only request this after 0 seconds"),
//     which is often already zero by the time it is read, and looks broken
//     rather than "already fine, try again".
//   - the hourly cap ("email rate limit exceeded") is the platform's default
//     for its built-in mailer — see the Auth docs' rate limits page — and
//     Supabase does not return a remaining count or a reset time for it, so
//     the honest message is "this clears on its own", not a number.
/**
 * Shared with SignInView's own REQUEST_ERRORS map, which hits the same GoTrue
 * code through a different call (signInWithOtp rather than updateUser). One
 * string, so a future wording change cannot land in one flow and not the
 * other the way this one did on its first pass.
 */
export const RATE_LIMIT_MESSAGE = 'Too many codes sent. Try again in about an hour.'

export function describeAuthError(error) {
  if (!error) return null
  const code = error.code ?? ''
  const message = String(error.message ?? '')

  // Checked first and by message shape, not by code: auth-js defines
  // over_request_rate_limit (this short per-caller cooldown, which embeds its
  // own countdown) and over_email_send_rate_limit (the hourly cap below) as
  // two distinct codes, but matching the specific "after N seconds" text
  // here — rather than trusting that distinction never blurs across GoTrue
  // versions — means this branch can never misfire as the hourly message.
  const cooldown = message.match(/after (\d+) seconds?/i)
  if (cooldown) {
    const seconds = Number(cooldown[1])
    return seconds > 0
      ? `Please wait ${seconds} second${seconds === 1 ? '' : 's'} and try again.`
      : 'That cooldown has already passed — try again now.'
  }

  if (code === 'over_email_send_rate_limit' || /email rate limit exceeded/i.test(message)) {
    return RATE_LIMIT_MESSAGE
  }

  // Same code requestSignInCode already maps to 'invalid_email' — this path
  // just never had its own copy of that message. Reproduced 2026-09-27: a
  // typo in "Your email" surfaced GoTrue's raw validation text instead.
  if (code === 'email_address_invalid') {
    return 'That does not look like an email address.'
  }

  return null // caller falls back to its own default message
}
