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
  createCounterpartSession, createCounterpartOtpFlow,
} = await import('../../src/lib/counterpartEntry.js')
const { requestCounterpartCode, requestSignInCode, getCurrentUser } =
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

  it('getCurrentUser reads the live user and never a remembered address', async () => {
    getUser.mockResolvedValue({ data: { user: { id: USER } }, error: null })
    expect(await getCurrentUser()).toEqual({ id: USER })
    getUser.mockResolvedValue({ data: null, error: new Error('no session') })
    expect(await getCurrentUser()).toBeNull()
    getUser.mockRejectedValue(new Error('boom'))
    expect(await getCurrentUser()).toBeNull()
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

function harness({ user = null } = {}) {
  let listener = null
  let liveUser = user
  const writes = { account: [], auth: [], contracts: [], cleared: 0 }
  const pending = { getUser: [], list: [], auth: [] }
  const deps = {
    authClient: { onAuthStateChange: (cb) => { listener = cb; return { data: { subscription: { unsubscribe: () => { listener = null } } } } } },
    getUser: vi.fn(async () => liveUser),
    verifyCode: vi.fn(),
    signOut: vi.fn(async () => { liveUser = null; listener?.('SIGNED_OUT', null); return { ok: true } }),
    getAuthState: vi.fn(async () => (liveUser && !liveUser.is_anonymous
      ? { status: 'signed_in', email: liveUser.email, userId: liveUser.id }
      : { status: 'anonymous', email: null, userId: null })),
    listContracts: vi.fn(async () => ({ contracts: [{ id: `row-of-${liveUser?.id}`, invite_token: 'secret' }], error: null })),
    onAccount: a => writes.account.push(a),
    onAuth: a => writes.auth.push(a),
    onContracts: c => writes.contracts.push(c),
    onOwnerCleared: () => { writes.cleared += 1 },
  }
  return {
    deps, writes, pending,
    setLive: (u) => { liveUser = u },
    emit: (event, u) => { liveUser = u; listener?.(event, u ? { user: u } : null) },
    hasListener: () => listener !== null,
  }
}

describe('createCounterpartSession: stale completions write nothing (T220 must-fix 1)', () => {
  it('a contract list that resolves after a cross-tab account change is dropped', async () => {
    const h = harness()
    const list = deferred()
    h.deps.listContracts.mockImplementationOnce(() => list.promise)
    h.deps.verifyCode.mockImplementation(async () => { h.emit('SIGNED_IN', U); return { user: U, reason: null } })
    const s = createCounterpartSession(h.deps)
    await tick()

    const verifying = s.verify('u@example.com', '12345678')
    await tick()
    expect(h.deps.listContracts).toHaveBeenCalledTimes(1)
    // Another tab switches to V while U's rows are still loading.
    h.emit('SIGNED_IN', V)
    const clearedBefore = h.writes.cleared
    list.resolve({ contracts: [{ id: 'row-of-user-u', invite_token: 'u-secret' }], error: null })
    await verifying
    await tick()

    expect(h.writes.contracts).toEqual([])
    expect(clearedBefore).toBeGreaterThan(0)
    expect(h.writes.account.at(-1)).toMatchObject({ status: 'verified', userId: 'user-v' })
  })

  it('a verify whose session is no longer live commits no account, auth or contracts', async () => {
    const h = harness()
    const verify = deferred()
    h.deps.verifyCode.mockImplementation(() => verify.promise)
    const s = createCounterpartSession(h.deps)
    await tick()
    const verifying = s.verify('u@example.com', '12345678')
    // Meanwhile V signs in elsewhere; the old U completion arrives afterwards.
    h.emit('SIGNED_IN', V)
    verify.resolve({ user: U, reason: null })
    await verifying
    await tick()
    expect(h.writes.auth).toEqual([])
    expect(h.writes.contracts).toEqual([])
    expect(h.writes.account.some(a => a.userId === 'user-u')).toBe(false)
  })

  it('clears the verified account and owner rows at once on sign-out, before any re-read resolves', async () => {
    const h = harness({ user: U })
    const s = createCounterpartSession(h.deps)
    await tick()
    expect(h.writes.account.at(-1)).toMatchObject({ status: 'verified', userId: 'user-u' })
    h.deps.getUser.mockImplementation(() => new Promise(() => {})) // re-reads never resolve
    h.emit('SIGNED_OUT', null)
    expect(h.writes.account.at(-1)).toEqual({ status: 'none', userId: null, email: null })
    expect(h.writes.cleared).toBe(1)
    s.dispose()
  })

  it('an older account read cannot overwrite a newer one', async () => {
    const h = harness()
    const first = deferred()
    h.deps.getUser.mockImplementationOnce(() => first.promise)
    createCounterpartSession(h.deps)
    h.emit('TOKEN_REFRESHED', null) // second read, resolves with null at once
    await tick()
    first.resolve(U)
    await tick()
    expect(h.writes.account.every(a => a.status === 'none')).toBe(true)
  })

  it('switch account confirms sign-out with the live session; a failed sign-out is reported, not assumed', async () => {
    const ok = harness({ user: U })
    const s1 = createCounterpartSession(ok.deps)
    await tick()
    expect(await s1.switchAccount()).toEqual({ ok: true })
    expect(ok.writes.auth.at(-1)).toEqual({ status: 'anonymous', email: null, userId: null })
    expect(ok.writes.account.at(-1).status).toBe('none')

    const bad = harness({ user: U })
    bad.deps.signOut.mockResolvedValue({ ok: false }) // session stays
    const s2 = createCounterpartSession(bad.deps)
    await tick()
    expect(await s2.switchAccount()).toEqual({ ok: false })
    // Reconciled with the live session: still U, auth not falsely cleared.
    expect(bad.writes.auth.at(-1)).toMatchObject({ status: 'signed_in', userId: 'user-u' })
    expect(bad.writes.account.at(-1)).toMatchObject({ status: 'verified', userId: 'user-u' })
  })

  it('the first observation does not clear an owner who arrives signed in', async () => {
    const h = harness({ user: U })
    createCounterpartSession(h.deps)
    h.emit('INITIAL_SESSION', U)
    await tick()
    expect(h.writes.cleared).toBe(0)
  })

  it('dispose drops in-flight results and unsubscribes', async () => {
    const h = harness()
    const read = deferred()
    h.deps.getUser.mockImplementationOnce(() => read.promise)
    const s = createCounterpartSession(h.deps)
    s.dispose()
    read.resolve(U)
    await tick()
    expect(h.writes.account).toEqual([])
    expect(h.hasListener()).toBe(false)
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
