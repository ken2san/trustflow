import { describe, it, expect, vi, beforeEach } from 'vitest'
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

vi.mock('../../src/lib/supabase.js', () => ({
  supabase: {
    auth: {
      signInWithOtp: (...a) => signInWithOtp(...a),
      getUser: (...a) => getUser(...a),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    },
    functions: { invoke: vi.fn() },
  },
  invokeErrorReason: vi.fn(),
}))

const {
  canShowCounterpartEntry, counterpartAccountFromUser, c3Advisory,
  createCounterpartSession, createCounterpartOtpFlow, createAuthOperationLock, loadSessionSnapshot,
} = await import('../../src/lib/counterpartEntry.js')
const { requestCounterpartCode, requestSignInCode, readLiveUser } =
  await import('../../src/lib/earnerAuth.js')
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

  it('guards the bootstrap with the owner epoch, which every owner clear advances', () => {
    const boot = block('// Session restoration.', 'useEffect(() => {\n    const raw')
    expect(boot).toMatch(/const epoch = ownerEpochRef\.current;\s+const snap = await loadSessionSnapshot\(/)
    expect(boot).toMatch(/isCurrent: \(\) => alive && epoch === ownerEpochRef\.current/)
    expect(boot).not.toMatch(/setAuth\(state\)|await listContracts\(\)/)
    expect(app).toMatch(/clearOwnerState: \(\) => \{\s+ownerEpochRef\.current \+= 1;/)
    expect(app).toMatch(/onOwnerCleared: \(\) => \{\s+ownerEpochRef\.current \+= 1;/)
  })

  it('keys the session and form to the invite, and shares one App-lifetime lock', () => {
    expect(app).toMatch(/const counterpartInviteKey = showCounterpartEntry \? inviteData\.contract_id : null;/)
    expect(app).toMatch(/\}, \[counterpartInviteKey, counterpartLock\]\);/)
    expect(app).toMatch(/const \[counterpartLock\] = useState\(\(\) => createAuthOperationLock\(setCounterpartAuthBusy\)\);/)
    expect(app).toMatch(/key=\{counterpartInviteKey\}[\s\S]{0,120}authBusy=\{counterpartAuthBusy\}/)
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

// A fake SDK that installs sessions the way supabase-js does: verifyOtp saves
// the session and notifies SIGNED_IN *before* it resolves; signOut removes it
// and notifies SIGNED_OUT. Another tab is `sdk.install(V)`. Any call can be
// held open with `sdk.hold(name)` to force an ordering.
function fakeSdk({ user = null } = {}) {
  let session = user
  const listeners = new Set()
  const held = {}
  const gate = async (name) => { if (held[name]) await held[name].shift()?.promise }
  const sdk = {
    get session() { return session },
    install(u, event = u ? 'SIGNED_IN' : 'SIGNED_OUT') {
      session = u
      for (const cb of [...listeners]) cb(event, u ? { user: u } : null)
    },
    hold(name) {
      const d = deferred()
      ;(held[name] ??= []).push(d)
      return d.resolve
    },
    readFails: false,
    signOutThrows: false,
    authClient: {
      onAuthStateChange: (cb) => {
        listeners.add(cb)
        return { data: { subscription: { unsubscribe: () => listeners.delete(cb) } } }
      },
    },
    listenerCount: () => listeners.size,
  }
  sdk.readLiveUser = vi.fn(async () => {
    const snapshot = session
    await gate('read')
    return sdk.readFails ? { ok: false, user: null } : { ok: true, user: snapshot }
  })
  sdk.getAuthState = vi.fn(async () => {
    const u = session
    await gate('auth')
    return u ? { status: 'signed_in', email: u.email, userId: u.id } : { status: 'anonymous', email: null, userId: null }
  })
  sdk.listContracts = vi.fn(async () => {
    const u = session // RLS answers for whoever held the session at request time
    await gate('list')
    return { contracts: u ? [{ id: `row-of-${u.id}`, invite_token: `token-of-${u.id}` }] : [], error: null }
  })
  sdk.verifyCode = vi.fn(async (email) => {
    const u = { id: `user-${email.split('@')[0]}`, is_anonymous: false, email, email_confirmed_at: 't' }
    await gate('verify')
    sdk.install(u) // session saved and SIGNED_IN emitted before verifyOtp returns
    return { user: u, reason: null }
  })
  sdk.signOut = vi.fn(async () => {
    await gate('signOut')
    if (sdk.signOutThrows) throw new Error('signOut failed')
    sdk.install(null)
    return { ok: true }
  })
  return sdk
}

// App's side of the boundary: the shared state the session writes, and the
// owner epoch App bumps on every owner clear.
function fakeApp(sdk, lock = createAuthOperationLock()) {
  const app = { account: null, auth: null, contracts: null, epoch: 0, accounts: [], published: [], lock }
  app.deps = {
    authClient: sdk.authClient,
    readLiveUser: sdk.readLiveUser,
    verifyCode: sdk.verifyCode,
    signOut: sdk.signOut,
    getAuthState: sdk.getAuthState,
    listContracts: sdk.listContracts,
    lock,
    onAccount: (a) => { app.account = a; app.accounts.push(a) },
    onAuth: (a) => { app.auth = a },
    onContracts: ({ contracts }) => { app.contracts = contracts; app.published.push(...contracts.map(c => c.id)) },
    onOwnerCleared: () => { app.epoch += 1; app.contracts = [] },
  }
  // App's initial bootstrap read, guarded by the owner epoch.
  app.bootstrap = () => {
    const epoch = app.epoch
    return loadSessionSnapshot({
      getAuthState: sdk.getAuthState, listContracts: sdk.listContracts, readLiveUser: sdk.readLiveUser,
      isCurrent: () => epoch === app.epoch,
    })
  }
  return app
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await tick() }

describe('loadSessionSnapshot: App bootstrap cannot restore a previous account (T221 finding 1)', () => {
  it('a bootstrap list started under U is dropped after a counterpart switch clears owner state', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()

    const releaseList = sdk.hold('list')
    const boot = app.bootstrap() // getAuthState and listContracts start as U
    await tick()
    await s.switchAccount() // runs while U's rows are still in flight
    releaseList()
    expect(await boot).toBeNull()
    expect(app.contracts).toEqual([])
    expect(app.published).not.toContain('row-of-user-u')
  })

  it('needs a signed-in state to match a successful live read of the same user', async () => {
    const sdk = fakeSdk({ user: U })
    const always = () => true
    const snap = await loadSessionSnapshot({ ...sdk, isCurrent: always })
    expect(snap).toMatchObject({ state: { userId: 'user-u' }, contracts: [{ id: 'row-of-user-u' }], liveOk: true })

    // The auth state was read for U, but the live session is now V.
    sdk.getAuthState.mockResolvedValueOnce({ status: 'signed_in', email: U.email, userId: U.id })
    sdk.install(V)
    expect(await loadSessionSnapshot({ ...sdk, isCurrent: always })).toBeNull()

    // A failed live read is never "nobody": signed-in rows are withheld.
    sdk.readFails = true
    expect(await loadSessionSnapshot({ ...sdk, isCurrent: always })).toBeNull()
    // With no session and no rows it fails closed and still publishes.
    sdk.install(null)
    expect(await loadSessionSnapshot({ ...sdk, isCurrent: always }))
      .toMatchObject({ state: { status: 'anonymous' }, contracts: [], liveOk: false })
  })
})

describe('createCounterpartSession: operations commit only confirmed snapshots (T221 finding 1)', () => {
  it('admits the expected SIGNED_IN of its own verify and publishes that account', async () => {
    const sdk = fakeSdk()
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    const result = await s.verify('u@example.com', '12345678')
    expect(result.user.id).toBe('user-u')
    expect(app.auth).toMatchObject({ status: 'signed_in', userId: 'user-u' })
    expect(app.account).toMatchObject({ status: 'verified', userId: 'user-u' })
    expect(app.contracts).toEqual([{ id: 'row-of-user-u', invite_token: 'token-of-user-u' }])
  })

  it('a verify overtaken by another tab reports superseded and never publishes the proved account', async () => {
    const sdk = fakeSdk()
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    const releaseList = sdk.hold('list')
    const verifying = s.verify('u@example.com', '12345678')
    await settle() // U installed; reconcile is waiting on U's rows
    sdk.install(V) // another tab
    releaseList()
    expect(await verifying).toEqual({ user: null, reason: 'superseded' })
    expect(app.published).not.toContain('row-of-user-u')
    expect(app.auth).toMatchObject({ userId: 'user-v' }) // only the live truth
  })

  it('does not publish an auth state that belongs to another user', async () => {
    const sdk = fakeSdk()
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    sdk.getAuthState.mockResolvedValueOnce({ status: 'signed_in', email: V.email, userId: V.id })
    await s.verify('u@example.com', '12345678')
    expect(app.auth).toMatchObject({ userId: 'user-u' })
    expect(sdk.getAuthState.mock.calls.length).toBeGreaterThan(1)
  })

  it('a read that began before an identity change cannot promote the old user', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    const releaseRead = sdk.hold('read')
    createCounterpartSession(app.deps) // first read holds U's snapshot
    sdk.install(V)
    await settle()
    releaseRead()
    await settle()
    expect(app.account).toMatchObject({ userId: 'user-v' })
    expect(app.accounts.some(a => a.userId === 'user-u')).toBe(false)
  })

  it('clears the account and owner rows at once on sign-out, before any re-read resolves', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    createCounterpartSession(app.deps)
    await settle()
    expect(app.account).toMatchObject({ userId: 'user-u' })
    sdk.hold('read')
    sdk.install(null)
    expect(app.account).toEqual({ status: 'none', userId: null, email: null })
    expect(app.epoch).toBe(1)
  })

  it('an owner arriving signed in is not cleared by the first observation', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    createCounterpartSession(app.deps)
    sdk.install(U, 'INITIAL_SESSION')
    await settle()
    expect(app.epoch).toBe(0)
  })
})

describe('auth operations are serialized across form remount and invite change (T221 finding 2)', () => {
  it('a second verify or a switch is refused while a verify is in flight, then admitted after reconcile', async () => {
    const sdk = fakeSdk()
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    const releaseVerify = sdk.hold('verify')
    const first = s.verify('u@example.com', '11111111') // from the first form
    // Guest identify → back to review mounts a fresh form; it calls the same session.
    expect(app.lock.held).toBe(true)
    expect(await s.verify('w@example.com', '22222222')).toEqual({ user: null, reason: 'busy' })
    expect(await s.switchAccount()).toEqual({ ok: false, reason: 'busy' })
    expect(sdk.verifyCode).toHaveBeenCalledTimes(1)

    releaseVerify()
    expect((await first).user.id).toBe('user-u')
    expect(app.lock.held).toBe(false)
    expect(app.auth).toMatchObject({ userId: 'user-u' }) // reconciled before release
    expect(await s.switchAccount()).toEqual({ ok: true })
  })

  it('a session disposed mid-verify hands the installed SDK session to the next one to reconcile', async () => {
    const sdk = fakeSdk()
    const lock = createAuthOperationLock()
    const oldApp = fakeApp(sdk, lock)
    const old = createCounterpartSession(oldApp.deps)
    await settle()
    const releaseVerify = sdk.hold('verify')
    const late = old.verify('u@example.com', '11111111')
    old.dispose()

    const app = fakeApp(sdk, lock)
    const next = createCounterpartSession(app.deps)
    await settle()
    expect(await next.verify('w@example.com', '22222222')).toEqual({ user: null, reason: 'busy' })

    releaseVerify() // the SDK installs U under the newer session
    await late
    await settle()
    expect(oldApp.auth).toBeNull() // the disposed session published nothing
    expect(app.auth).toMatchObject({ userId: 'user-u' })
    expect(app.account).toMatchObject({ status: 'verified', userId: 'user-u' })
    expect(lock.held).toBe(false)
  })

  it('switch account holds the lock, so the OTP form it exposes cannot start a verify', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    const releaseSignOut = sdk.hold('signOut')
    const switching = s.switchAccount()
    expect(app.account.status).toBe('none') // form now shows the email step...
    expect(await s.verify('w@example.com', '22222222')).toEqual({ user: null, reason: 'busy' }) // ...but cannot verify
    releaseSignOut()
    expect(await switching).toEqual({ ok: true })
    expect(app.auth).toEqual({ status: 'anonymous', email: null, userId: null })
  })
})

describe('switch account reconciles with the live session (T221 finding 3)', () => {
  it('a thrown sign-out is caught here, reported, and the live account restored', async () => {
    const sdk = fakeSdk({ user: U })
    sdk.signOutThrows = true
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    expect(await s.switchAccount()).toEqual({ ok: false })
    expect(app.account).toMatchObject({ status: 'verified', userId: 'user-u' })
    expect(app.auth).toMatchObject({ userId: 'user-u' })
  })

  it('a failed live read is not taken as signed out', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    sdk.readFails = true
    expect(await s.switchAccount()).toEqual({ ok: false })
  })

  it('a competing sign-in during the switch is reported, and only the live account is shown', async () => {
    const sdk = fakeSdk({ user: U })
    const app = fakeApp(sdk)
    const s = createCounterpartSession(app.deps)
    await settle()
    const releaseAuth = sdk.hold('auth') // the switch's reconcile waits here
    const switching = s.switchAccount()
    await settle()
    expect(sdk.signOut).toHaveBeenCalledTimes(1)
    sdk.install(V) // another tab signs in after the sign-out, mid-reconcile
    releaseAuth()
    expect(await switching).toEqual({ ok: false })
    expect(app.account).toMatchObject({ userId: 'user-v' })
    expect(app.published).not.toContain('row-of-user-u')
  })

  it('dispose drops in-flight results and unsubscribes', async () => {
    const sdk = fakeSdk()
    const app = fakeApp(sdk)
    const releaseRead = sdk.hold('read')
    const s = createCounterpartSession(app.deps)
    s.dispose()
    sdk.install(U)
    releaseRead()
    await settle()
    expect(app.accounts.every(a => a.status === 'none')).toBe(true)
    expect(sdk.listenerCount()).toBe(0)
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
