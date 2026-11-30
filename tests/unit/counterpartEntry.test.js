import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Row 10 Slice 2: the authenticated counterpart entry on the invite screen.
// - default-off: with the flag off the invite screen is byte-identical
// - only on an unaccepted, loaded preview
// - account from the live user only (never a guest claim or remembered address)
// - C3 is an advisory; the server stays authoritative
// - the invite survives OTP, sign-out and account switch (no navigation)
// - no issuance panel yet (Slice 3)

const signInWithOtp = vi.fn()
const getUser = vi.fn()
// A fake SDK (fakeSdk below) installs its own auth client here, so the real
// earnerAuth session-write boundary runs against it.
let activeAuth = null

vi.mock('../../src/lib/supabase.js', () => {
  const baseAuth = {
    signInWithOtp: (...a) => signInWithOtp(...a),
    getUser: (...a) => getUser(...a),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
  }
  return {
  supabase: {
    auth: new Proxy({}, { get: (_, key) => (activeAuth && key in activeAuth ? activeAuth[key] : baseAuth[key]) }),
    functions: { invoke: vi.fn() },
  },
  invokeErrorReason: vi.fn(),
  }
})

const {
  canShowCounterpartEntry, counterpartAccountFromUser, c3Advisory,
  createCounterpartSession, createCounterpartOtpFlow, loadSessionSnapshot,
  commitGuardedSession, createIdentityEpochTracker,
} = await import('../../src/lib/counterpartEntry.js')
const {
  requestCounterpartCode, requestSignInCode, readLiveUser, verifySignInCode, signOutEarner,
  isAuthOperationPending, subscribeAuthOperations, isQuarantinedUser,
} = await import('../../src/lib/earnerAuth.js')
const { default: InviteView } = await import('../../src/views/InviteView.jsx')
const { default: CounterpartEntrySection } = await import('../../src/components/CounterpartEntrySection.jsx')

const DEAL = '11111111-1111-4111-8111-111111111111'
const USER = '44444444-4444-4444-8444-444444444444'
const PREVIEW = {
  contract_id: DEAL,
  project_name: 'Logo design',
  amount_minor: 20000,
  currency: 'JPY',
  deadline: null,
  earner_display_name: 'Ken',
  invited_hirer_email: 'Guest@Example.com',
  performed_by: 'creator',
  dod: ['Three drafts'],
}
const verified = { status: 'verified', userId: USER, email: 'guest@example.com' }
const noop = async () => ({ ok: true, reason: null })

beforeEach(() => {
  signInWithOtp.mockReset()
  getUser.mockReset()
  activeAuth = null
})

describe('canShowCounterpartEntry', () => {
  it('needs the flag and a loaded, unaccepted preview', () => {
    expect(canShowCounterpartEntry({ uiEnabled: true, inviteData: PREVIEW, tokenError: null })).toBe(true)
    expect(canShowCounterpartEntry({ uiEnabled: false, inviteData: PREVIEW, tokenError: null })).toBe(false)
    expect(canShowCounterpartEntry({ uiEnabled: 'on', inviteData: PREVIEW })).toBe(false)
    for (const tokenError of ['already_used', 'expired', 'not_found', 'terms_changed']) {
      expect(canShowCounterpartEntry({ uiEnabled: true, inviteData: PREVIEW, tokenError }), tokenError).toBe(false)
    }
    expect(canShowCounterpartEntry({ uiEnabled: true, inviteData: null })).toBe(false)
    expect(canShowCounterpartEntry({ uiEnabled: true, inviteData: { ...PREVIEW, contract_id: '' } })).toBe(false)
  })

  it('defaults to the separate counterpart flag, which is off in tests', () => {
    expect(canShowCounterpartEntry({ inviteData: PREVIEW })).toBe(false)
  })
})

describe('counterpartAccountFromUser and c3Advisory', () => {
  it('derives the account from the live user only', () => {
    expect(counterpartAccountFromUser(null)).toEqual({ status: 'none', userId: null, email: null })
    expect(counterpartAccountFromUser({ id: USER, is_anonymous: true, email: 'x@y.z', email_confirmed_at: 't' }))
      .toEqual({ status: 'anonymous', userId: USER, email: null })
    expect(counterpartAccountFromUser({ id: USER, is_anonymous: false, email: 'a@b.c', email_confirmed_at: null }))
      .toEqual({ status: 'unconfirmed', userId: USER, email: 'a@b.c' })
    expect(counterpartAccountFromUser({ id: USER, is_anonymous: false, email: 'a@b.c', email_confirmed_at: '2026-11-29T00:00:00Z' }))
      .toEqual({ status: 'verified', userId: USER, email: 'a@b.c' })
    // is_anonymous missing is not "not anonymous".
    expect(counterpartAccountFromUser({ id: USER, email: 'a@b.c', email_confirmed_at: 't' }).status).toBe('anonymous')
  })

  it('advises on C3 only for a verified account and never decides', () => {
    expect(c3Advisory(verified, PREVIEW.invited_hirer_email)).toBe('match')
    expect(c3Advisory({ ...verified, email: 'other@example.com' }, PREVIEW.invited_hirer_email)).toBe('mismatch')
    expect(c3Advisory({ ...verified, status: 'unconfirmed' }, PREVIEW.invited_hirer_email)).toBe('unknown')
    expect(c3Advisory(verified, null)).toBe('unknown')
  })
})

describe('counterpart auth requests', () => {
  it('requestCounterpartCode may create an account; requestSignInCode still may not', async () => {
    signInWithOtp.mockResolvedValue({ error: null })
    expect(await requestCounterpartCode(' new@example.com ', null)).toEqual({ ok: true, reason: null })
    expect(signInWithOtp.mock.calls[0][0]).toEqual({ email: 'new@example.com', options: { shouldCreateUser: true } })

    await requestSignInCode('old@example.com', null)
    expect(signInWithOtp.mock.calls[1][0].options.shouldCreateUser).toBe(false)
  })

  it('maps captcha, rate-limit and address errors, and refuses an empty address locally', async () => {
    expect(await requestCounterpartCode('  ')).toEqual({ ok: false, reason: 'invalid_email' })
    expect(signInWithOtp).not.toHaveBeenCalled()
    for (const [code, reason] of [['captcha_failed', 'captcha_failed'], ['over_email_send_rate_limit', 'rate_limited'],
      ['email_address_invalid', 'invalid_email'], ['otp_disabled', 'error']]) {
      signInWithOtp.mockResolvedValueOnce({ error: { code } })
      expect(await requestCounterpartCode('a@b.c'), code).toEqual({ ok: false, reason })
    }
  })

  it('readLiveUser reads the live user, and tells "no session" from a failed read', async () => {
    getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null })
    expect(await readLiveUser()).toEqual({ ok: true, user: { id: USER } })
    const missing = Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' })
    getUser.mockResolvedValue({ data: { user: null }, error: missing })
    expect(await readLiveUser()).toEqual({ ok: true, user: null })
    getUser.mockResolvedValue({ data: null, error: new Error('network') })
    expect(await readLiveUser()).toEqual({ ok: false, user: null })
    getUser.mockRejectedValue(new Error('boom'))
    expect(await readLiveUser()).toEqual({ ok: false, user: null })
  })
})

describe('InviteView with the counterpart slot', () => {
  const base = { inviteData: PREVIEW, tokenError: null, onAccept: noop, onDecline: () => {} }

  it('renders byte-identically when the slot is absent or null (flag off)', () => {
    const without = renderToStaticMarkup(React.createElement(InviteView, base))
    const withNull = renderToStaticMarkup(React.createElement(InviteView, { ...base, counterpartSlot: null }))
    expect(withNull).toBe(without)
    expect(without).not.toContain('counterpart-entry')
  })

  it('shows the section beside, not inside, the guest acceptance path', () => {
    const html = renderToStaticMarkup(React.createElement(InviteView, {
      ...base,
      counterpartSlot: React.createElement(CounterpartEntrySection, { account: counterpartAccountFromUser(null), invitedEmail: PREVIEW.invited_hirer_email, onRequestCode: noop, onVerifyCode: noop, onSwitchAccount: noop }),
    }))
    expect(html).toContain('data-testid="counterpart-entry"')
    expect(html).toContain('Review Agreement')
    expect(html).toContain('Not interested')
    expect(html).toMatch(/This does not accept the\s+deal/)
  })

  it('never shows the slot on an error screen', () => {
    const html = renderToStaticMarkup(React.createElement(InviteView, {
      ...base, inviteData: null, tokenError: 'already_used', counterpartSlot: React.createElement('div', { 'data-testid': 'counterpart-entry' }),
    }))
    expect(html).not.toContain('counterpart-entry')
  })
})

describe('CounterpartEntrySection', () => {
  const render = props => renderToStaticMarkup(React.createElement(CounterpartEntrySection, {
    invitedEmail: PREVIEW.invited_hirer_email, onRequestCode: noop, onVerifyCode: noop, onSwitchAccount: noop, ...props,
  }))

  it('asks for a code when not signed in, and pre-fills the invited address as a hint', () => {
    const html = render({ account: counterpartAccountFromUser(null) })
    expect(html).toContain('Send me a code')
    expect(html).toContain('value="Guest@Example.com"')
    expect(html).not.toContain('Signed in as')
  })

  it('treats an anonymous or unconfirmed account as not verified', () => {
    expect(render({ account: { status: 'anonymous', userId: USER, email: null } })).toContain('Send me a code')
    const html = render({ account: { status: 'unconfirmed', userId: USER, email: 'guest@example.com' } })
    expect(html).toContain('no confirmed email')
    expect(html).not.toContain('Signed in as')
  })

  it('shows the live account email, a mismatch advisory, and switch-account; no issuance', () => {
    const match = render({ account: verified })
    expect(match).toContain('Signed in as <span class="font-bold text-white">guest@example.com</span>')
    expect(match).not.toContain('different address')
    expect(match).toContain('Use a different account')

    const mismatch = render({ account: { ...verified, email: 'other@example.com' } })
    expect(mismatch).toContain('other@example.com')
    expect(mismatch).toContain('This invitation was sent to a different address')
    // Advisory only: the client does not claim the server's decision.
    expect(mismatch).not.toContain('The server will refuse')
    // No credential panel or issue action in Slice 2.
    for (const html of [match, mismatch]) {
      expect(html).not.toMatch(/Issue (an )?(agent )?credential<\/button>|Create credential|x-trustflow-grant/)
      expect(html).toContain('not available here yet')
    }
  })
})

describe('CounterpartEntrySection while an auth operation is in flight', () => {
  it('disables every control, including a freshly mounted form', () => {
    const props = { invitedEmail: 'a@b.c', onRequestCode: noop, onVerifyCode: noop, onSwitchAccount: noop, authBusy: true }
    const form = renderToStaticMarkup(React.createElement(CounterpartEntrySection, { ...props, account: counterpartAccountFromUser(null) }))
    expect(form).toContain('Finishing a sign-in step')
    expect(form.match(/<(input|button)\b[^>]*>/g).every(tag => /\sdisabled=""/.test(tag))).toBe(true)
    const signedIn = renderToStaticMarkup(React.createElement(CounterpartEntrySection, { ...props, account: verified }))
    expect(signedIn.match(/<button\b[^>]*>/g).every(tag => /\sdisabled=""/.test(tag))).toBe(true)
  })
})

describe('App wiring (source checks)', () => {
  const app = readFileSync('src/App.jsx', 'utf8')
  const block = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)))

  it('mounts the section only behind canShowCounterpartEntry on the invite view', () => {
    expect(app).toMatch(/const showCounterpartEntry = view === 'invite'\s+&& canShowCounterpartEntry\(\{ inviteData, tokenError: inviteTokenError \}\)/)
    expect(app).toMatch(/counterpartSlot=\{showCounterpartEntry \? \(/)
    expect(app).not.toMatch(/VITE_OWNER_CREDENTIALS_UI[\s\S]{0,80}counterpart/i)
  })

  it('keeps the invite: counterpart handlers never navigate or rewrite the URL', () => {
    const handlers = block('// Row 10 counterpart entry', 'const authRef = useRef(auth);')
    expect(handlers.length).toBeGreaterThan(200)
    expect(handlers).not.toMatch(/setView\(|replaceState|pushState|location\.(href|assign|replace)/)
    // Auth, account and contracts are written only through the session boundary.
    expect(handlers).toMatch(/createCounterpartSession\(\{[\s\S]*onAuth: setAuth,/)
    expect(handlers).not.toMatch(/refreshContracts|setAuth\(await/)
    expect(handlers).toMatch(/session\.dispose\(\)/)
  })

  it('uses the account-creating request only for the counterpart section', () => {
    expect(app).toMatch(/onRequestCode=\{\(email\) => requestCounterpartCode\(email, captchaToken\)\}/)
    expect(app).toMatch(/onRequestCode=\{\(email\) => requestSignInCode\(email, captchaToken\)\}/)
    expect(app.match(/requestCounterpartCode\(/g)).toHaveLength(1)
  })

  it('guards the bootstrap and Home Retry with one epoch-checked commit', () => {
    const boot = block('// Session restoration.', 'useEffect(() => {\n    const raw')
    expect(boot).toMatch(/createIdentityEpochTracker\(\(\) => \{ ownerEpochRef\.current \+= 1; \}\)/)
    expect(boot).toMatch(/onAuthStateChange\?\.\(\(event, session\) => tracker\.observe\(event, session\)\)/)
    expect(boot).toMatch(/commitGuardedSession\(\{\s+getEpoch: \(\) => ownerEpochRef\.current,/)
    expect(boot).toMatch(/commitGuarded\(\(\) => alive\)/)
    expect(boot).not.toMatch(/setAuth\(state\)|await listContracts\(\)/)
    // The tracker subscribes before the bootstrap's first read.
    expect(boot.indexOf('tracker.observe')).toBeLessThan(boot.indexOf('commitGuarded(() => alive)'))
    expect(app).toMatch(/onRetry=\{retryHomeContracts\}/)
    expect(app).not.toMatch(/onRetry=\{refreshContracts\}/)
    expect(block('const retryHomeContracts', '}, [commitGuarded]);')).toMatch(/return commitGuarded\(\(\) => true\);/)
    expect(app).toMatch(/clearOwnerState: \(\) => \{\s+ownerEpochRef\.current \+= 1;/)
    expect(app).toMatch(/onOwnerCleared: \(\) => \{\s+ownerEpochRef\.current \+= 1;/)
  })

  it('keys the session and form to the invite, and takes busy from the browser-wide boundary', () => {
    expect(app).toMatch(/const counterpartInviteKey = showCounterpartEntry \? inviteData\.contract_id : null;/)
    expect(app).toMatch(/\}, \[counterpartInviteKey\]\);/)
    expect(app).toMatch(/useEffect\(\(\) => subscribeAuthOperations\(setCounterpartAuthBusy\), \[\]\);/)
    expect(app).toMatch(/authOps: \{ isPending: isAuthOperationPending, subscribe: subscribeAuthOperations \}/)
    expect(app).toMatch(/key=\{counterpartInviteKey\}[\s\S]{0,120}authBusy=\{counterpartAuthBusy\}/)
    // SignInView still verifies through verifySignInCode, now inside the boundary.
    expect(app).toMatch(/const result = await verifySignInCode\(email, code\);\s+if \(result\.user\) await handleSignedIn\(\);/)
  })

  it('leaves the owner sign-out handler as it was', () => {
    expect(block('const handleSignOut = useCallback', '}, [addToast]);'))
      .toMatch(/^const handleSignOut = useCallback\(async \(\) => \{\s+await signOutEarner\(\);\s+setAuth\(\{ status: 'anonymous'/)
  })

  it('does not mount the issuance panel or bind the invite into an issue call', () => {
    const section = readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')
    expect(section).not.toMatch(/AgentCredentialsPanel|issueCounterpartCredential|mountCredentialPanelSession/)
    expect(app).not.toMatch(/issueCounterpartCredential/)
  })
})

// ── T220 must-fix orderings ──────────────────────────────────────────────────

// A promise the test resolves by hand, to force an ordering.
function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}
const tick = () => new Promise(r => setTimeout(r, 0))
const U = { id: 'user-u', is_anonymous: false, email: 'u@example.com', email_confirmed_at: 't' }
const V = { id: 'user-v', is_anonymous: false, email: 'v@example.com', email_confirmed_at: 't' }

// A fake auth client that behaves like supabase-js where it matters, driven
// through the real earnerAuth boundary (verifySignInCode, signOutEarner,
// readLiveUser):
// - verifyOtp waits for the network, then saves its session over whatever is
//   there and emits SIGNED_IN *before* it resolves;
// - signOut removes the session and emits SIGNED_OUT;
// - subscribing emits INITIAL_SESSION asynchronously;
// - `sdk.install(V)` is another tab's sign-in, delivered to this tab's
//   listeners (BroadcastChannel) and written to the shared session;
// - any call can be held open with `sdk.hold(name)` to force an ordering.
function fakeSdk({ user = null } = {}) {
  let session = user
  const listeners = new Set()
  const held = {}
  const gate = async (name) => { const d = held[name]?.shift(); if (d) await d.promise }
  const notify = (event, u) => { for (const cb of [...listeners]) cb(event, u ? { user: u } : null) }
  const missing = () => Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' })
  const sdk = {
    get session() { return session },
    install(u, event = u ? 'SIGNED_IN' : 'SIGNED_OUT') { session = u; notify(event, u) },
    hold(name) {
      const d = deferred()
      ;(held[name] ??= []).push(d)
      return d.resolve
    },
    readFails: false,
    signOutThrows: false,
    signOutError: false,
    listenerCount: () => listeners.size,
    auth: {
      onAuthStateChange(cb) {
        listeners.add(cb)
        queueMicrotask(() => { if (listeners.has(cb)) cb('INITIAL_SESSION', session ? { user: session } : null) })
        return { data: { subscription: { unsubscribe: () => listeners.delete(cb) } } }
      },
      async getSession() { return { data: { session: session ? { user: session } : null }, error: null } },
      async getUser() {
        const u = session
        await gate('read')
        if (sdk.readFails) return { data: { user: null }, error: new Error('network') }
        return u ? { data: { user: u }, error: null } : { data: { user: null }, error: missing() }
      },
      async verifyOtp({ email }) {
        const u = { id: `user-${email.split('@')[0]}`, is_anonymous: false, email, email_confirmed_at: 't' }
        await gate('verify')
        session = u
        notify('SIGNED_IN', u)
        return { data: { user: u, session: { user: u } }, error: null }
      },
      async signOut() {
        await gate('signOut')
        if (sdk.signOutThrows) throw new Error('signOut failed')
        if (sdk.signOutError) return { error: { message: 'could not sign out' } }
        session = null
        notify('SIGNED_OUT', null)
        return { error: null }
      },
    },
  }
  sdk.getAuthState = vi.fn(async () => {
    const u = session
    await gate('auth')
    return u ? { status: 'signed_in', email: u.email, userId: u.id } : { status: 'anonymous', email: null, userId: null }
  })
  // RLS answers for whoever held the session when the request was made.
  sdk.listContracts = vi.fn(async () => {
    const u = session
    await gate('list')
    return { contracts: u ? [{ id: `row-of-${u.id}`, earner_user_id: u.id, invite_token: `token-of-${u.id}` }] : [], error: null }
  })
  activeAuth = sdk.auth
  return sdk
}

// App's side: the shared state the counterpart session writes, the identity
// epoch App's tracker and owner clears advance, and App's guarded commit
// (initial load and Home Retry).
function fakeApp(sdk) {
  const app = { account: null, auth: null, contracts: null, epoch: 0, accounts: [], published: [], error: null }
  const tracker = createIdentityEpochTracker(() => { app.epoch += 1 })
  app.unsubscribe = sdk.auth.onAuthStateChange((event, session) => tracker.observe(event, session)).data.subscription.unsubscribe
  const publishRows = (contracts) => { app.contracts = contracts; app.published.push(...contracts.map(c => c.id)) }
  app.deps = {
    authClient: sdk.auth,
    readLiveUser,
    verifyCode: verifySignInCode,
    signOut: signOutEarner,
    getAuthState: sdk.getAuthState,
    listContracts: sdk.listContracts,
    authOps: { isPending: isAuthOperationPending, subscribe: subscribeAuthOperations },
    onAccount: (a) => { app.account = a; app.accounts.push(a) },
    onAuth: (a) => { app.auth = a },
    onContracts: ({ contracts }) => publishRows(contracts),
    onOwnerCleared: () => { app.epoch += 1; app.contracts = [] },
  }
  app.commit = (opts = {}) => commitGuardedSession({
    getEpoch: () => app.epoch,
    getAuthState: sdk.getAuthState,
    listContracts: sdk.listContracts,
    readLiveUser,
    publish: (snap) => { app.auth = snap.state; publishRows(snap.contracts) },
    failClosed: () => { app.contracts = []; app.error = 'unconfirmed' },
    ...opts,
  })
  return app
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await tick() }

describe('T222 fake-SDK orderings', () => {
  afterEach(async () => {
    await settle()
    // No test may leave a session write pending: the boundary is module state.
    expect(isAuthOperationPending()).toBe(false)
  })

  describe('finding 1: rows and their publication are bound to the confirmed user', () => {
    it('rejects rows owned by someone else even when both auth reads name the same user', async () => {
      const sdk = fakeSdk({ user: U })
      const always = () => true
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always }))
        .toMatchObject({ state: { userId: 'user-u' }, contracts: [{ earner_user_id: 'user-u' }], liveOk: true })
      // The session went to V and came back to U around the list request,
      // with no event observed.
      sdk.listContracts.mockResolvedValueOnce({ contracts: [{ id: 'row-of-user-v', earner_user_id: V.id }], error: null })
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always })).toBeNull()
    })

    it('needs a signed-in state to match a successful live read, and fails closed otherwise', async () => {
      const sdk = fakeSdk({ user: U })
      const always = () => true
      sdk.getAuthState.mockResolvedValueOnce({ status: 'signed_in', email: U.email, userId: U.id })
      sdk.install(V)
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always })).toBeNull()
      sdk.readFails = true
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always })).toBeNull()
      sdk.install(null)
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always }))
        .toMatchObject({ state: { status: 'anonymous' }, contracts: [], liveOk: false })
    })

    it('the identity epoch records a sign-in while App is still anonymous, but not a re-emit', () => {
      const bumps = vi.fn()
      const t = createIdentityEpochTracker(bumps)
      t.observe('INITIAL_SESSION', null)
      expect(bumps).not.toHaveBeenCalled()
      t.observe('SIGNED_IN', { user: U })
      expect(bumps).toHaveBeenCalledTimes(1)
      t.observe('SIGNED_IN', { user: U }) // tab focus re-emit
      t.observe('TOKEN_REFRESHED', { user: U })
      expect(bumps).toHaveBeenCalledTimes(1)
      t.observe('SIGNED_OUT', null)
      expect(bumps).toHaveBeenCalledTimes(2)
    })

    it('bootstrap: a sign-in elsewhere while App shows anonymous drops the stale snapshot', async () => {
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      await settle()
      const releaseList = sdk.hold('list')
      const boot = app.commit()
      await tick()
      sdk.install(U) // App auth is anonymous; only the tracker records this
      releaseList()
      expect(await boot).toBe('published')
      expect(app.auth).toMatchObject({ userId: 'user-u' }) // retried, not the anonymous snapshot
      expect(app.contracts).toEqual([{ id: 'row-of-user-u', earner_user_id: 'user-u', invite_token: 'token-of-user-u' }])
      app.unsubscribe()
    })

    it('re-checks the epoch at the write itself, after the snapshot resolved', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      let calls = 0
      // Epoch read #1 is captured; #2–#4 are the snapshot's own checks; #5 is
      // the commit's check at publication, which sees a transition.
      const result = await app.commit({ getEpoch: () => (++calls >= 5 ? 1 : 0), attempts: 1 })
      expect(result).toBe('failed')
      expect(app.published).toEqual([])
      app.unsubscribe()
    })
  })

  describe('finding 2: Home Retry uses the same guarded commit', () => {
    it('a Retry read begun as U never puts U\'s rows back after a sign-out', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      await settle()
      const releaseList = sdk.hold('list')
      const retry = app.commit() // Home Retry
      await tick()
      await signOutEarner() // owner signs out (or another tab does)
      releaseList()
      expect(await retry).toBe('published')
      expect(app.published).not.toContain('row-of-user-u')
      expect(app.auth).toEqual({ status: 'anonymous', email: null, userId: null })
      app.unsubscribe()
    })

    it('when identity cannot be confirmed, Retry fails closed instead of loading unguarded', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      sdk.readFails = true
      expect(await app.commit()).toBe('failed')
      expect(app.contracts).toEqual([])
      expect(app.published).toEqual([])
      expect(app.error).toBe('unconfirmed')
      app.unsubscribe()
    })
  })

  describe('finding 3: one session-write boundary for this browser', () => {
    it('another tab signs in before the verify response: the older session is removed, never shown', async () => {
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      const s = createCounterpartSession(app.deps)
      await settle()
      const releaseVerify = sdk.hold('verify')
      const verifying = s.verify('u@example.com', '12345678')
      await tick()
      sdk.install(V) // other tab, delivered before this tab's response
      releaseVerify() // the SDK now saves U over V and emits SIGNED_IN U
      expect(await verifying).toEqual({ user: null, reason: 'superseded' })
      expect(sdk.session).toBeNull() // the stale U session was removed
      await settle()
      expect(app.accounts.some(a => a.userId === 'user-u')).toBe(false)
      expect(app.published).not.toContain('row-of-user-u')
      expect(isQuarantinedUser(U.id)).toBe(false)
      s.dispose()
      app.unsubscribe()
    })

    it('if the stale session cannot be removed it is quarantined, and guarded reads refuse it', async () => {
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      const releaseVerify = sdk.hold('verify')
      const verifying = verifySignInCode('u@example.com', '12345678') // e.g. SignInView
      await tick()
      sdk.install(V)
      sdk.signOutError = true
      releaseVerify()
      expect(await verifying).toEqual({ user: null, reason: 'superseded' })
      expect(sdk.session).toMatchObject({ id: 'user-u' })
      expect(isQuarantinedUser(U.id)).toBe(true)
      expect(await readLiveUser()).toEqual({ ok: false, user: null })
      expect(await app.commit()).toBe('failed')
      expect(app.published).toEqual([])
      // A later successful sign-out lifts it.
      sdk.signOutError = false
      await signOutEarner()
      expect(isQuarantinedUser(U.id)).toBe(false)
      app.unsubscribe()
    })

    it('a re-emit for the user who was already signed in (tab focus) does not overtake a verify', async () => {
      const anon = { id: 'anon-x', is_anonymous: true, email: null }
      const sdk = fakeSdk({ user: anon })
      const releaseVerify = sdk.hold('verify')
      const verifying = verifySignInCode('u@example.com', '12345678')
      await settle()
      sdk.install(anon, 'SIGNED_IN') // the SDK re-announces the unchanged session
      releaseVerify()
      expect((await verifying).user.id).toBe('user-u')
      expect(sdk.session).toMatchObject({ id: 'user-u' })
      await signOutEarner()
    })

    it('admits its own SIGNED_IN and publishes that account', async () => {
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      const s = createCounterpartSession(app.deps)
      await settle()
      const result = await s.verify('u@example.com', '12345678')
      expect(result.user.id).toBe('user-u')
      expect(app.auth).toMatchObject({ status: 'signed_in', userId: 'user-u' })
      expect(app.account).toMatchObject({ status: 'verified', userId: 'user-u' })
      expect(app.contracts).toEqual([{ id: 'row-of-user-u', earner_user_id: 'user-u', invite_token: 'token-of-user-u' }])
      s.dispose()
      app.unsubscribe()
    })

    it('an owner SignInView verify and owner sign-out queue behind a pending counterpart verify', async () => {
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      const s = createCounterpartSession(app.deps)
      await settle()
      const verifyOtp = vi.spyOn(sdk.auth, 'verifyOtp')
      const releaseVerify = sdk.hold('verify')
      const counterpart = s.verify('u@example.com', '11111111')
      expect(isAuthOperationPending()).toBe(true)
      // A second counterpart operation is refused (the form is disabled too).
      expect(await s.verify('w@example.com', '22222222')).toEqual({ user: null, reason: 'busy' })
      expect(await s.switchAccount()).toEqual({ ok: false, reason: 'busy' })
      // The owner's own sign-in and sign-out are not refused; they wait.
      const owner = verifySignInCode('w@example.com', '33333333')
      const ownerOut = signOutEarner()
      await settle()
      expect(verifyOtp).toHaveBeenCalledTimes(1)
      releaseVerify()
      await counterpart // reports U, or superseded if the owner's sign-in overtook its reconcile
      expect((await owner).user.id).toBe('user-w') // ran after, as its own operation
      expect(await ownerOut).toEqual({ ok: true })
      expect(verifyOtp.mock.calls.map(([a]) => a.email)).toEqual(['u@example.com', 'w@example.com'])
      s.dispose()
      app.unsubscribe()
    })

    it('a thrown SDK sign-out still rejects for the owner, and the queue keeps going', async () => {
      const sdk = fakeSdk({ user: U })
      sdk.signOutThrows = true
      await expect(signOutEarner()).rejects.toThrow('signOut failed')
      sdk.signOutThrows = false
      expect(await signOutEarner()).toEqual({ ok: true })
    })

    it('leaving the invite mid-verify: the next section shows the session only after the write settles', async () => {
      const sdk = fakeSdk()
      const oldApp = fakeApp(sdk)
      const old = createCounterpartSession(oldApp.deps)
      await settle()
      const releaseVerify = sdk.hold('verify')
      const late = old.verify('u@example.com', '11111111')
      old.dispose()

      const app = fakeApp(sdk)
      const next = createCounterpartSession(app.deps)
      await settle()
      expect(await next.verify('w@example.com', '22222222')).toEqual({ user: null, reason: 'busy' })
      expect(app.account?.status ?? 'none').toBe('none')

      releaseVerify()
      await late
      await settle()
      expect(oldApp.auth).toBeNull() // the disposed session published nothing
      expect(oldApp.published).toEqual([])
      expect(app.account).toMatchObject({ status: 'verified', userId: 'user-u' }) // read after the write ended
      next.dispose()
      oldApp.unsubscribe()
      app.unsubscribe()
    })

    it('across tabs: with Web Locks, a write waits for another tab that holds the lock', async () => {
      const sdk = fakeSdk()
      const queue = []
      let holder = null
      const grant = () => { if (!holder && queue.length) { holder = queue.shift(); holder() } }
      vi.stubGlobal('navigator', { locks: {
        request: (name, opts, cb) => new Promise((resolve, reject) => {
          queue.push(() => Promise.resolve().then(cb).then(resolve, reject).finally(() => { holder = null; grant() }))
          grant()
        }),
      } })
      try {
        let releaseOtherTab
        queue.push(() => { releaseOtherTab = () => { holder = null; grant() } })
        grant() // another tab holds the lock
        const verifyOtp = vi.spyOn(sdk.auth, 'verifyOtp')
        const pending = verifySignInCode('u@example.com', '12345678')
        await settle()
        expect(verifyOtp).not.toHaveBeenCalled()
        expect(isAuthOperationPending()).toBe(true)
        releaseOtherTab()
        expect((await pending).user.id).toBe('user-u')
        await signOutEarner()
      } finally {
        vi.unstubAllGlobals()
      }
    })
  })

  describe('counterpart session basics, on the real boundary', () => {
    it('a read that began before an identity change cannot promote the old user', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      const releaseRead = sdk.hold('read')
      const s = createCounterpartSession(app.deps)
      sdk.install(V)
      await settle()
      releaseRead()
      await settle()
      expect(app.account).toMatchObject({ userId: 'user-v' })
      expect(app.accounts.some(a => a.userId === 'user-u')).toBe(false)
      s.dispose()
      app.unsubscribe()
    })

    it('clears the account and owner rows at once on sign-out', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      const s = createCounterpartSession(app.deps)
      await settle()
      expect(app.account).toMatchObject({ userId: 'user-u' })
      sdk.install(null)
      expect(app.account).toEqual({ status: 'none', userId: null, email: null })
      expect(app.contracts).toEqual([])
      s.dispose()
      app.unsubscribe()
    })

    it('an owner arriving signed in is not cleared by the first observation', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      const cleared = vi.fn()
      const s = createCounterpartSession({ ...app.deps, onOwnerCleared: cleared })
      await settle()
      expect(cleared).not.toHaveBeenCalled()
      s.dispose()
      app.unsubscribe()
    })

    it('switch account: success, a thrown sign-out, a failed read, and a competing sign-in', async () => {
      const ok = fakeSdk({ user: U })
      let app = fakeApp(ok)
      let s = createCounterpartSession(app.deps)
      await settle()
      expect(await s.switchAccount()).toEqual({ ok: true })
      expect(app.auth).toEqual({ status: 'anonymous', email: null, userId: null })
      s.dispose(); app.unsubscribe()

      const thrown = fakeSdk({ user: U })
      thrown.signOutThrows = true
      app = fakeApp(thrown)
      s = createCounterpartSession(app.deps)
      await settle()
      expect(await s.switchAccount()).toEqual({ ok: false })
      expect(app.account).toMatchObject({ status: 'verified', userId: 'user-u' })
      s.dispose(); app.unsubscribe()

      const failedRead = fakeSdk({ user: U })
      app = fakeApp(failedRead)
      s = createCounterpartSession(app.deps)
      await settle()
      failedRead.readFails = true
      expect(await s.switchAccount()).toEqual({ ok: false })
      s.dispose(); app.unsubscribe()

      const competing = fakeSdk({ user: U })
      app = fakeApp(competing)
      s = createCounterpartSession(app.deps)
      await settle()
      const releaseAuth = competing.hold('auth')
      const switching = s.switchAccount()
      await settle()
      competing.install(V) // another tab, mid-reconcile
      releaseAuth()
      expect(await switching).toEqual({ ok: false })
      expect(app.account).toMatchObject({ userId: 'user-v' })
      expect(app.published).not.toContain('row-of-user-u')
      s.dispose(); app.unsubscribe()
    })

    it('dispose drops in-flight results and unsubscribes', async () => {
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      const before = sdk.listenerCount()
      const releaseRead = sdk.hold('read')
      const s = createCounterpartSession(app.deps)
      s.dispose()
      sdk.install(U)
      releaseRead()
      await settle()
      expect(app.accounts).toEqual([])
      expect(sdk.listenerCount()).toBe(before)
      app.unsubscribe()
    })
  })
})

describe('createCounterpartOtpFlow: the code stays on the address it was sent to (T220 must-fix 2)', () => {
  it('verifies against the requested address even if the form changes during the send', async () => {
    const flow = createCounterpartOtpFlow()
    const send = deferred()
    const requestCode = vi.fn(() => send.promise)
    const sending = flow.send(' first@example.com ', requestCode)
    // A second send for another address is refused while the first is in flight.
    expect(await flow.send('second@example.com', requestCode)).toBeNull()
    expect(flow.changeAddress()).toBe(false)
    send.resolve({ ok: true, reason: null })
    await sending
    expect(flow.state).toMatchObject({ stage: 'code', sentTo: 'first@example.com' })

    const verifyCode = vi.fn(async () => ({ user: U, reason: null }))
    await flow.verify(' 12345678 ', verifyCode)
    expect(verifyCode).toHaveBeenCalledWith('first@example.com', '12345678')
    expect(requestCode).toHaveBeenCalledTimes(1)
  })

  it('cannot leave the code step mid-verify, and a superseded completion changes nothing', async () => {
    const flow = createCounterpartOtpFlow()
    await flow.send('a@example.com', async () => ({ ok: true }))
    const verify = deferred()
    const pendingVerify = flow.verify('11112222', () => verify.promise)
    expect(flow.state.stage).toBe('verifying')
    expect(flow.changeAddress()).toBe(false)
    expect(await flow.send('b@example.com', async () => ({ ok: true }))).toBeNull()

    flow.reset() // account switch or unmount
    verify.resolve({ user: null, reason: 'invalid_code' })
    await pendingVerify
    expect(flow.state).toEqual({ stage: 'email', sentTo: null, error: null })
  })

  it('keeps the pinned address on a wrong code, and maps request and verify errors', async () => {
    const flow = createCounterpartOtpFlow()
    await flow.send('x@example.com', async () => ({ ok: false, reason: 'rate_limited' }))
    expect(flow.state).toMatchObject({ stage: 'email', error: { kind: 'request', reason: 'rate_limited' } })
    await flow.send('x@example.com', async () => ({ ok: true }))
    await flow.verify('1', async () => ({ user: null, reason: 'invalid_code' }))
    expect(flow.state).toMatchObject({ stage: 'code', sentTo: 'x@example.com', error: { kind: 'verify', reason: 'invalid_code' } })
    expect(flow.changeAddress()).toBe(true)
    expect(flow.state.sentTo).toBeNull()
  })
})
