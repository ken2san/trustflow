import { describe, it, expect, vi, beforeEach } from 'vitest'

// A stand-in for the auth surface the sign-in helpers use.
const auth = {
  signInWithOtp: vi.fn(),
  verifyOtp: vi.fn(),
  getUser: vi.fn(),
  refreshSession: vi.fn(),
  signOut: vi.fn(),
  updateUser: vi.fn(),
}
vi.mock('../../src/lib/supabase.js', () => ({ supabase: { auth } }))

// vitest runs in the node environment, so localStorage has to be provided.
const store = new Map()
globalThis.localStorage = {
  getItem: k => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: k => store.delete(k),
}

const {
  requestSignInCode, verifySignInCode, getAuthState, signOutEarner,
  rememberEarnerEmail, recallEarnerEmail, isEarnerVerified,
  requestEarnerVerification, verifyEarnerOtp, readLiveUser,
} = await import('../../src/lib/earnerAuth.js')

beforeEach(() => {
  store.clear()
  for (const fn of Object.values(auth)) fn.mockReset()
})

// ── Requesting a code ───────────────────────────────────────────────────────

describe('requestSignInCode', () => {
  it('never creates an account — this is sign-in, not signup', async () => {
    auth.signInWithOtp.mockResolvedValue({ error: null })
    await requestSignInCode('me@example.com')
    expect(auth.signInWithOtp).toHaveBeenCalledWith({
      email: 'me@example.com',
      options: { shouldCreateUser: false },
    })
  })

  it('trims the address before sending', async () => {
    auth.signInWithOtp.mockResolvedValue({ error: null })
    await requestSignInCode('  me@example.com  ')
    expect(auth.signInWithOtp.mock.calls[0][0].email).toBe('me@example.com')
  })

  it('reports an unknown address without claiming the account exists', async () => {
    // Supabase answers an unregistered address with otp_disabled, which is
    // deliberately the same response it gives elsewhere — it does not confirm
    // whether the address is registered, and neither do we.
    auth.signInWithOtp.mockResolvedValue({ error: { code: 'otp_disabled' } })
    expect(await requestSignInCode('nobody@example.com'))
      .toEqual({ ok: false, reason: 'unknown_email' })
  })

  // The signed-out screen names the remembered address and offers to bring its
  // work back. Once the backend has refused to sign in to that address, the
  // offer must stop — otherwise a browser whose account was deleted keeps being
  // told, on every reload, that its records are safe.
  it('forgets the remembered address once the backend refuses it', async () => {
    rememberEarnerEmail('me@example.com')
    auth.signInWithOtp.mockResolvedValue({ error: { code: 'otp_disabled' } })

    await requestSignInCode('me@example.com')

    expect(recallEarnerEmail()).toBeNull()
  })

  it('keeps the remembered address when it was a different one that failed', async () => {
    // A typo in the sign-in box must not erase a good memory.
    rememberEarnerEmail('me@example.com')
    auth.signInWithOtp.mockResolvedValue({ error: { code: 'otp_disabled' } })

    await requestSignInCode('me@exmaple.com')

    expect(recallEarnerEmail()).toBe('me@example.com')
  })

  it('keeps the remembered address when sending was merely rate limited', async () => {
    rememberEarnerEmail('me@example.com')
    auth.signInWithOtp.mockResolvedValue({ error: { code: 'over_email_send_rate_limit' } })

    await requestSignInCode('me@example.com')

    expect(recallEarnerEmail()).toBe('me@example.com')
  })

  it('distinguishes a send rate limit from a rejected address', async () => {
    auth.signInWithOtp.mockResolvedValue({ error: { code: 'over_email_send_rate_limit' } })
    expect((await requestSignInCode('me@example.com')).reason).toBe('rate_limited')

    auth.signInWithOtp.mockResolvedValue({ error: { code: 'email_address_invalid' } })
    expect((await requestSignInCode('me@example.com')).reason).toBe('invalid_email')
  })

  it('refuses an empty address without calling out', async () => {
    expect(await requestSignInCode('   ')).toEqual({ ok: false, reason: 'invalid_email' })
    expect(auth.signInWithOtp).not.toHaveBeenCalled()
  })
})

// ── Verifying a code ────────────────────────────────────────────────────────

describe('verifySignInCode', () => {
  it('uses the sign-in OTP type, not the address-change one', async () => {
    // 'email_change' is the type used when an anonymous user first claims an
    // address. Same six digits, different verification path — using the wrong
    // one fails with an error that reads like a bad code.
    auth.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'me@example.com' } }, error: null })
    await verifySignInCode('me@example.com', '123456')
    expect(auth.verifyOtp).toHaveBeenCalledWith({
      email: 'me@example.com', token: '123456', type: 'email',
    })
  })

  it('remembers who signed in, so a later lapse can name them', async () => {
    auth.verifyOtp.mockResolvedValue({ data: { user: { id: 'u1', email: 'me@example.com' } }, error: null })
    await verifySignInCode('me@example.com', '123456')
    expect(recallEarnerEmail()).toBe('me@example.com')
  })

  it('separates a wrong code from an expired one', async () => {
    auth.verifyOtp.mockResolvedValue({ data: null, error: { status: 403, message: 'Token has expired' } })
    expect((await verifySignInCode('me@example.com', '000000')).reason).toBe('expired_code')

    auth.verifyOtp.mockResolvedValue({ data: null, error: { status: 403, message: 'Invalid token' } })
    expect((await verifySignInCode('me@example.com', '000000')).reason).toBe('invalid_code')
  })

  it('does not remember an address that failed to sign in', async () => {
    auth.verifyOtp.mockResolvedValue({ data: null, error: { status: 403, message: 'Invalid token' } })
    await verifySignInCode('typo@example.com', '000000')
    expect(recallEarnerEmail()).toBeNull()
  })
})

// ── Verified means the held token is current, not just the row ─────────────

describe('isEarnerVerified', () => {
  it('forces a token refresh rather than trusting the cached session', async () => {
    // getUser() would report the live, correct row even with a stale token
    // in hand — the point of this function is that the token used for the
    // very next write has to be current too, which only refreshSession()
    // guarantees. Asserting it was called, not getUser, is the point of
    // this test: reproduced 2026-09-27, a contract insert failed
    // verified_earner_only_insert (which reads the JWT claim) moments after
    // this function had said "verified" from a stale but live-correct read.
    auth.refreshSession.mockResolvedValue({ data: { user: { is_anonymous: false } }, error: null })
    expect(await isEarnerVerified()).toBe(true)
    expect(auth.refreshSession).toHaveBeenCalled()
    expect(auth.getUser).not.toHaveBeenCalled()
  })

  it('is false when the refreshed session is still anonymous', async () => {
    auth.refreshSession.mockResolvedValue({ data: { user: { is_anonymous: true } }, error: null })
    expect(await isEarnerVerified()).toBe(false)
  })

  it('is false when there is no session to refresh', async () => {
    auth.refreshSession.mockResolvedValue({ data: { user: null }, error: { message: 'no session' } })
    expect(await isEarnerVerified()).toBe(false)
  })

  it('is false, not a crash, when refreshSession throws', async () => {
    // Reproduced 2026-09-27: a session left over from a deleted account makes
    // refreshSession() throw "Auth session missing!" outright rather than
    // resolving with an error field.
    auth.refreshSession.mockRejectedValue(new Error('Auth session missing!'))
    expect(await isEarnerVerified()).toBe(false)
  })
})

// ── Which of the three states this browser is in ────────────────────────────

describe('getAuthState', () => {
  it('reports a verified user as signed in', async () => {
    auth.getUser.mockResolvedValue({
      data: { user: { id: 'u1', email: 'me@example.com', is_anonymous: false } }, error: null,
    })
    expect(await getAuthState()).toEqual({ status: 'signed_in', email: 'me@example.com', userId: 'u1' })
  })

  it('reports a first-time visitor as anonymous, not expired', async () => {
    auth.getUser.mockResolvedValue({ data: { user: { id: 'anon', is_anonymous: true } }, error: null })
    const state = await getAuthState()
    expect(state.status).toBe('anonymous')
    expect(state.email).toBeNull()
  })

  // The distinction that matters: an empty contract list means "make one" for
  // a new user and "your session ended" for a returning one. Getting this
  // wrong tells someone their work is gone.
  it('reports a lapsed session as expired, and remembers whose', async () => {
    rememberEarnerEmail('me@example.com')
    auth.getUser.mockResolvedValue({ data: { user: { id: 'anon', is_anonymous: true } }, error: null })
    const state = await getAuthState()
    expect(state.status).toBe('expired')
    expect(state.email).toBe('me@example.com')
  })

  it('treats no session at all the same way', async () => {
    rememberEarnerEmail('me@example.com')
    auth.getUser.mockResolvedValue({ data: { user: null }, error: { message: 'no session' } })
    expect((await getAuthState()).status).toBe('expired')
  })
})

describe('signOutEarner', () => {
  it('stops claiming to know who this was', async () => {
    rememberEarnerEmail('me@example.com')
    auth.signOut.mockResolvedValue({})
    await signOutEarner()
    expect(auth.signOut).toHaveBeenCalled()
    expect(recallEarnerEmail()).toBeNull()
  })
})

// Row 10 design v2 (T297): owner sign-in, sign-out and the email claim are
// back to their pre-Row-10 code, so they need no Web Locks or coordination
// storage. vitest's node environment has no navigator.locks, as some
// browsers do not.
describe('owner flows without Web Locks', () => {
  it('runs in an environment with no navigator.locks', () => {
    expect(globalThis.navigator?.locks).toBeUndefined()
  })

  it('signs in, claims an email and signs out, each straight to the SDK', async () => {
    auth.verifyOtp.mockResolvedValueOnce({ data: { user: { id: 'u', email: 'me@example.com' } }, error: null })
    expect(await verifySignInCode('me@example.com', '123456')).toEqual({ user: { id: 'u', email: 'me@example.com' }, reason: null })

    auth.updateUser.mockResolvedValueOnce({ error: null })
    expect(await requestEarnerVerification('me@example.com')).toEqual({ error: null })
    expect(auth.updateUser).toHaveBeenCalledWith({ email: 'me@example.com' })

    auth.verifyOtp.mockResolvedValueOnce({ data: { user: { id: 'u' } }, error: null })
    expect(await verifyEarnerOtp('me@example.com', ' 654321 ')).toEqual({ user: { id: 'u' }, error: null })
    expect(auth.verifyOtp).toHaveBeenLastCalledWith({ email: 'me@example.com', token: '654321', type: 'email_change' })

    auth.signOut.mockResolvedValueOnce({ error: null })
    await signOutEarner()
    expect(auth.signOut).toHaveBeenCalledWith({ scope: 'local' })
    // Nothing but the remembered address is kept in storage.
    expect([...store.keys()].filter(k => k.startsWith('tf_auth_'))).toEqual([])
  })

  it('returns a resolved SDK sign-out error, which keeps the session (Codex T226)', async () => {
    const error = Object.assign(new Error('server error'), { status: 500 })
    auth.signOut.mockResolvedValueOnce({ error })
    expect(await signOutEarner()).toEqual({ error })
    auth.signOut.mockResolvedValueOnce({ error: null })
    expect(await signOutEarner()).toEqual({ error: null })
  })

  it('a thrown SDK sign-out still propagates, so the owner sign-out stops at it', async () => {
    auth.signOut.mockRejectedValueOnce(new Error('boom'))
    await expect(signOutEarner()).rejects.toThrow('boom')
  })
})

describe('readLiveUser', () => {
  it('reads the live user, and tells "no session" from a failed read', async () => {
    auth.getUser.mockResolvedValueOnce({ data: { user: { id: 'u' } }, error: null })
    expect(await readLiveUser()).toEqual({ ok: true, user: { id: 'u' } })
    const missing = Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' })
    auth.getUser.mockResolvedValueOnce({ data: { user: null }, error: missing })
    expect(await readLiveUser()).toEqual({ ok: true, user: null })
    auth.getUser.mockResolvedValueOnce({ data: null, error: new Error('network') })
    expect(await readLiveUser()).toEqual({ ok: false, user: null })
    auth.getUser.mockRejectedValueOnce(new Error('boom'))
    expect(await readLiveUser()).toEqual({ ok: false, user: null })
  })
})
