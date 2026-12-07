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
// earnerAuth helpers (readLiveUser, signOutEarner) run against it.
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

// vitest runs in the node environment, so localStorage has to be provided
// (earnerAuth remembers the owner's address there).
const storage = new Map()
globalThis.localStorage = {
  getItem: k => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, String(v)),
  removeItem: k => storage.delete(k),
}

const {
  canShowCounterpartEntry, canShowCounterpartManage, counterpartAccountFromUser, c3Advisory,
  createCounterpartOtpFlow, loadSessionSnapshot,
  commitGuardedSession, createIdentityEpochTracker,
} = await import('../../src/lib/counterpartEntry.js')
const { readLiveUser, signOutEarner } = await import('../../src/lib/earnerAuth.js')
const { default: InviteView } = await import('../../src/views/InviteView.jsx')
const { default: CounterpartEntrySection, CounterpartEntryForm } = await import('../../src/components/CounterpartEntrySection.jsx')
const { CredentialsPanel } = await import('../../src/components/CredentialsPanel.jsx')
const { COUNTERPART_SCOPES } = await import('../../src/lib/entryCredentials.js')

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
  storage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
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

describe('canShowCounterpartManage (T385)', () => {
  const contract = { id: DEAL, performed_by: 'creator' }
  it('needs the flag, the guest agreement page and a contract id', () => {
    expect(canShowCounterpartManage({ uiEnabled: true, agreementSource: 'guest', contract })).toBe(true)
    expect(canShowCounterpartManage({ uiEnabled: false, agreementSource: 'guest', contract })).toBe(false)
    expect(canShowCounterpartManage({ uiEnabled: 'on', agreementSource: 'guest', contract })).toBe(false)
    expect(canShowCounterpartManage({ uiEnabled: true, agreementSource: 'owner', contract })).toBe(false)
    expect(canShowCounterpartManage({ uiEnabled: true, agreementSource: undefined, contract })).toBe(false)
    expect(canShowCounterpartManage({ uiEnabled: true, agreementSource: 'guest', contract: null })).toBe(false)
    expect(canShowCounterpartManage({ uiEnabled: true, agreementSource: 'guest', contract: { id: '' } })).toBe(false)
  })

  it('defaults to the counterpart flag, which is off in tests', () => {
    expect(canShowCounterpartManage({ agreementSource: 'guest', contract })).toBe(false)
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
      counterpartSlot: React.createElement(CounterpartEntrySection, { invitedEmail: PREVIEW.invited_hirer_email }),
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

describe('CounterpartEntryForm', () => {
  const render = props => renderToStaticMarkup(React.createElement(CounterpartEntryForm, {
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
    expect(html).toContain('Send me a code')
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
    // Without a credential slot nothing issues; the server's rule is stated.
    for (const html of [match, mismatch]) {
      expect(html).not.toMatch(/Issue (an )?(agent )?credential<\/button>|Create credential|x-trustflow-grant/)
      expect(html).toContain('the deal&#x27;s owner cannot act as its')
    }
  })

  it('renders the credential slot only while the account is verified (S3-4)', () => {
    const slot = React.createElement('div', { 'data-testid': 'cp-slot' }, 'CREDENTIALS')
    expect(render({ account: verified, credentialSlot: slot })).toContain('CREDENTIALS')
    for (const account of [
      counterpartAccountFromUser(null),
      { status: 'anonymous', userId: USER, email: null },
      { status: 'unconfirmed', userId: USER, email: 'guest@example.com' },
    ]) {
      expect(render({ account, credentialSlot: slot })).not.toContain('CREDENTIALS')
    }
  })
})

describe('CredentialsPanel with counterpart values (S3-4)', () => {
  const panel = (over = {}) => renderToStaticMarkup(React.createElement(CredentialsPanel, {
    contractId: DEAL, issuerUserId: USER, role: 'receiver', scopes: COUNTERPART_SCOPES,
    mountSession: () => ({ controller: null, cleanup: () => {} }),
    copy: { subtitle: 'Credentials you issue here act for your verified account guest@example.com on this deal only (max 30 days).', formHeading: 'Issue a new credential for your agent' },
    ...over,
  }))

  it('shows the counterpart scopes with the accept note, and counterpart copy', () => {
    const html = panel()
    expect(html).toContain('Accept the deal')
    expect(html).toContain('An agent cannot accept a deal yet')
    expect(html).toContain('act for your verified account guest@example.com on this deal only')
    expect(html).toContain('Issue a new credential for your agent')
    expect(html).not.toContain('Issue a new owner credential')
  })

  it('canIssue=false leaves out the issue form, keeping the list (T385)', () => {
    const html = panel({ canIssue: false, mountSession: () => ({ controller: {}, cleanup: () => {} }), copy: { subtitle: 'MANAGE SUBTITLE' } })
    expect(html).toContain('MANAGE SUBTITLE')
    expect(html).toContain('Refresh')
    expect(html).not.toMatch(/<form|Issue credential|Issue a new credential|Read deal &amp; receipt/)
    expect(panel({ mountSession: () => ({ controller: {}, cleanup: () => {} }) })).toContain('<form')
  })

  it('renders nothing without a contract or an issuer', () => {
    expect(panel({ issuerUserId: null })).toBe('')
    expect(panel({ contractId: null })).toBe('')
  })
})

describe('CounterpartEntrySection owns a private auth client per mount', () => {
  const section = readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')

  it('starts with no account, whatever the shared session holds', () => {
    const html = renderToStaticMarkup(React.createElement(CounterpartEntrySection, { invitedEmail: 'a@b.c' }))
    expect(html).toContain('Send me a code')
    expect(html).not.toContain('Signed in as')
  })

  it('creates the controller in a mount effect and disposes it on unmount; no shared auth', () => {
    expect(section).toMatch(/React\.useEffect\(\(\) => \{\s+const auth = createCounterpartAuth\(\{ onAccount: setAccount \}\);[\s\S]*?auth\.dispose\(\);\s+\};\s+\}, \[\]\);/)
    expect(section).toMatch(/const \{ ok, token \} = takeTokenForSend\(takeCaptchaToken\);\s+if \(!ok\) return Promise\.resolve\(\{ ok: false, reason: 'captcha_failed' \}\);\s+return authRef\.current\?\.requestCode\(email, token\)/)
    expect(section).toMatch(/authRef\.current\?\.verify\(email, code\)/)
    expect(section).toMatch(/authRef\.current\?\.switchAccount\(\)/)
    expect(section).not.toMatch(/lib\/supabase\.js|verifySignInCode|signOutEarner|readLiveUser|onAuthStateChange/)
  })
})

describe('CounterpartEntrySection mode="manage" (T385)', () => {
  it('uses the manage copy and test id; the invite mode is unchanged', () => {
    const manage = renderToStaticMarkup(React.createElement(CounterpartEntrySection, { mode: 'manage', contractId: DEAL }))
    expect(manage).toContain('data-testid="counterpart-manage"')
    expect(manage).toContain('Agent credentials you issued')
    expect(manage).toContain('This does not change the agreement.')
    expect(manage).not.toContain('Delegate to your AI agent')
    const invite = renderToStaticMarkup(React.createElement(CounterpartEntrySection, { invitedEmail: 'a@b.c' }))
    expect(invite).toContain('data-testid="counterpart-entry"')
    expect(invite).toContain('Delegate to your AI agent (verified account required)')
  })

  it('passes no invite and manageOnly to the session, and canIssue=false to the panel', () => {
    const section = readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')
    expect(section).toMatch(/invite: manage \? null : invite/)
    expect(section).toMatch(/\.\.\.\(manage \? \{ manageOnly: true \} : \{\}\)/)
    expect(section).toMatch(/canIssue=\{!manage\}/)
  })
})

describe('App wiring (source checks)', () => {
  const app = readFileSync('src/App.jsx', 'utf8')
  const block = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)))

  it('mounts the manage section only behind canShowCounterpartManage on the guest agreement view (T385)', () => {
    expect(app).toMatch(/const showCounterpartManage = view === 'agreement'\s+&& canShowCounterpartManage\(\{ agreementSource: agreement\?\.source, contract: agreement\?\.contract \}\)/)
    const slot = block('{showCounterpartManage && (', '</div>')
    expect(slot).toContain('mode="manage"')
    expect(slot).not.toMatch(/inviteToken|setAuth|setMyContracts|setAgreement|setView/)
  })

  it('mounts the section only behind canShowCounterpartEntry on the invite view', () => {
    expect(app).toMatch(/const showCounterpartEntry = view === 'invite'\s+&& canShowCounterpartEntry\(\{ inviteData, tokenError: inviteTokenError \}\)/)
    expect(app).toMatch(/counterpartSlot=\{showCounterpartEntry \? \(/)
    expect(app).not.toMatch(/VITE_OWNER_CREDENTIALS_UI[\s\S]{0,80}counterpart/i)
  })

  it('keeps the invite: counterpart handlers never navigate or rewrite the URL', () => {
    const handlers = block('// Row 10 counterpart entry', 'const authRef = useRef(auth);')
    expect(handlers.length).toBeGreaterThan(200)
    expect(handlers).not.toMatch(/setView\(|replaceState|pushState|location\.(href|assign|replace)/)
    // The counterpart never writes App's account, Home rows or agreement.
    expect(handlers).not.toMatch(/setAuth|setMyContracts|setAgreement|refreshContracts|ownerEpochRef/)
    const slot = block('counterpartSlot={showCounterpartEntry ? (', ') : null}')
    expect(slot).not.toMatch(/setAuth|setMyContracts|setAgreement|setView|onVerifyCode|onSwitchAccount|onRequestCode/)
  })

  it('leaves the account-creating request to the section; SignInView stays sign-in only', () => {
    expect(app).not.toMatch(/requestCounterpartCode|createCounterpartAuth\(|from '\.\/lib\/counterpartAuth\.js'/)
    expect(app).toMatch(/onRequestCode=\{requestSignInCodeWithChallenge\}/)
    expect(app).toMatch(/if \(!ok\) return Promise\.resolve\(\{ ok: false, reason: 'captcha_failed' \}\);\s+return requestSignInCode\(email, token\);/)
  })

  it('guards the bootstrap and Home Retry with one epoch-checked commit', () => {
    const boot = block('// Session restoration.', 'useEffect(() => {\n    const raw')
    expect(boot).toMatch(/createIdentityEpochTracker\(\(\) => \{ ownerEpochRef\.current \+= 1; \}\)/)
    expect(boot).toMatch(/onAuthStateChange\?\.\(\(event, session\) => \{\s+tracker\.observe\(event, session\);/)
    expect(boot).toMatch(/commitGuardedSession\(\{\s+getEpoch: \(\) => ownerEpochRef\.current,/)
    expect(boot).toMatch(/commitGuarded\(\(\) => alive\)/)
    expect(boot).not.toMatch(/setAuth\(state\)|await listContracts\(\)/)
    // The tracker subscribes before the bootstrap's first read.
    expect(boot.indexOf('tracker.observe')).toBeLessThan(boot.indexOf('commitGuarded(() => alive)'))
    expect(app).toMatch(/onRetry=\{refreshContracts\}/)
    expect(block('const refreshContracts', '}, [commitGuarded]);')).toMatch(/return commitGuarded\(\(\) => true\);/)
    expect(app).toMatch(/clearOwnerState: \(\) => \{\s+ownerEpochRef\.current \+= 1;/)
  })

  it('T223: every Home-row writer goes through the guarded commit', () => {
    // No list read anywhere in App outside the commit.
    expect(app).not.toMatch(/await listContracts\(\)/)
    // setMyContracts only: the commit's publish and fail-closed, and the clears.
    const writes = app.match(/setMyContracts\([^)]*\)/g)
    expect(writes.filter(w => !/setMyContracts\((snap\.contracts|\[\])\)/.test(w))).toEqual([])
    // The agreement follow-up reads its row from the guarded snapshot and
    // re-checks the epoch before writing the agreement.
    const follow = block('const recordAgreementEvent', '}, [agreement, actorId, commitGuarded, openAgreementAsGuest]);')
    expect(follow).toMatch(/await commitGuarded\(\(\) => true, \(published\) => \{ snap = published; \}\);/)
    expect(follow).toMatch(/const fresh = snap\?\.contracts\.find/)
    expect(follow).toMatch(/if \(ownerEpochRef\.current !== epoch\) return;[\s\S]*setAgreement\(prev =>/)
    // Sign-in shows the account and its toast only from a guarded publish
    // still current at the toast (Codex T226).
    const signedIn = block('const handleSignedIn = useCallback', '}, [commitGuarded, addToast]);')
    expect(signedIn).toMatch(/await commitGuarded\(\(\) => true, \(snap\) => \{ confirmed = \{ snap, epoch: ownerEpochRef\.current \}; \}\);/)
    expect(signedIn).toMatch(/if \(!confirmed \|\| confirmed\.epoch !== ownerEpochRef\.current\)/)
    expect(signedIn).not.toMatch(/setAuth|getAuthState/)
    // ...and only for the user the OTP confirmed (Codex T227).
    expect(signedIn).toMatch(/const handleSignedIn = useCallback\(async \(expectedUserId\) =>/)
    expect(signedIn).toMatch(/confirmed\.snap\.state\?\.status !== 'signed_in' \|\| !expectedUserId \|\| confirmed\.snap\.state\.userId !== expectedUserId/)
    expect(app).toMatch(/if \(result\.user\) await handleSignedIn\(result\.user\.id\);/)
    expect(signedIn.indexOf("'Your contracts are back.'")).toBeGreaterThan(signedIn.indexOf('confirmed.snap.error'))
  })

  it('owner sign-out shows a failure and clears nothing; success advances the epoch (Codex T226)', () => {
    const signOut = block('const handleSignOut = useCallback', '}, [addToast]);')
    expect(signOut).toMatch(/const \{ error \} = await signOutEarner\(\);\s+if \(error\) \{\s+addToast\('Could not sign out'[^;]*;\s+return;\s+\}\s+ownerEpochRef\.current \+= 1;\s+setAuth\(\{ status: 'anonymous'/)
  })

  it('owner auth is back to its pre-Row-10 code: no lock, marker or gate', () => {
    const boundary = block('useEffect(() => subscribeAppAuthBoundary({', '}), []);')
    expect(boundary).toMatch(/getRememberedEmail: recallEarnerEmail,\s+setAuth,\s+clearOwnerState: \(\) => \{/)
    expect(app).toMatch(/const identity = await ensureActorIdentity\(captcha\.byoc\.take, \{ isCurrent: current \}\);\s+if \(stale\(\)\) return;\s+if \(identity\.source !== 'supabase-auth'\)/)
    expect(app).toMatch(/await requestEarnerVerification\(/)
    expect(app).toMatch(/await verifyEarnerOtp\(/)
    expect(app).not.toMatch(/ensureClaimSession|gateAppAuthPublish|whenAuthSettled|isAuthOperationPending/)
    for (const file of ['src/App.jsx', 'src/lib/earnerAuth.js', 'src/lib/counterpartEntry.js', 'src/lib/counterpartAuth.js', 'src/components/CounterpartEntrySection.jsx']) {
      const src = readFileSync(file, 'utf8')
      expect(src, file).not.toMatch(/navigator\.locks|tf_auth_write_pending|tf_auth_blocked_sessions|runAuthOperation/)
    }
  })

  it('keys the section, and so its private client, to the invite', () => {
    expect(app).toMatch(/const counterpartInviteKey = showCounterpartEntry \? inviteData\.contract_id : null;/)
    expect(app).toMatch(/<CounterpartEntrySection\s+key=\{counterpartInviteKey\}\s+invitedEmail=\{inviteData\?\.invited_hirer_email \?\? null\}\s+takeCaptchaToken=\{captcha\.counterpart\.take\}/)
    expect(app).not.toMatch(/counterpartAccount|counterpartAuthBusy|counterpartSessionRef|subscribeAuthOperations/)
    // SignInView still verifies through verifySignInCode on the shared client.
    expect(app).toMatch(/const result = await verifySignInCode\(email, code\);\s+if \(result\.user\) await handleSignedIn\(result\.user\.id\);/)
  })

  it('mounts the counterpart panel only while verified, on the private client, with the invite captured at mount (S3-4)', () => {
    const section = readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')
    // The generic panel, never the owner panel or its shared-session mount.
    expect(section).toContain("import { CredentialsPanel } from './CredentialsPanel.jsx';")
    expect(section).not.toMatch(/AgentCredentialsPanel|mountCredentialPanelSession|issueCounterpartCredential|lib\/supabase\.js/)
    expect(section).toContain('const [invite] = React.useState(() => inviteToken);')
    // Invite mode passes the captured invite; manage mode (T385) passes none.
    expect(section).toMatch(/mountCounterpartCredentialSession\(\{\s+auth: authRef\.current, contractId, invite: manage \? null : invite, issuerUserId, onState,\s+\.\.\.\(manage \? \{ manageOnly: true \} : \{\}\),\s+\}\), \[contractId, invite, issuerUserId, manage\]\)/)
    expect(section).toMatch(/credentialSlot=\{verified \? \(\s+<CredentialsPanel\s+key=\{`\$\{contractId\}:\$\{issuerUserId\}`\}/)
    expect(section).toContain('scopes={COUNTERPART_SCOPES}')
    expect(section).toContain("const issuerUserId = verified ? account.userId : null;")
    // App hands over the invite it was opened with; it never issues itself.
    expect(app).toMatch(/sendBlocked=\{captchaPending\('counterpart'\)\}\s+contractId=\{inviteData\.contract_id\}\s+inviteToken=\{initialParams\.get\('token'\)\}/)
    expect(app).not.toMatch(/issueCounterpartCredential|mountCounterpartCredentialSession/)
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

// A fake shared auth client that behaves like supabase-js where the Home
// guard needs it, driven through the real earnerAuth helpers (signOutEarner,
// readLiveUser):
// - signOut removes the session and emits SIGNED_OUT;
// - subscribing emits INITIAL_SESSION asynchronously;
// - `sdk.install(V)` is a sign-in here or in another tab, delivered to this
//   tab's listeners and written to the shared session;
// - getUser, getAuthState and listContracts answer for whoever holds the
//   session when they are called, and any of them can be held open with
//   `sdk.hold(name)` to force an ordering.
const newSession = (u) => (u ? { user: u } : null)

function fakeSdk({ user = null } = {}) {
  let current = newSession(user)
  const listeners = new Set()
  const held = {}
  const gate = async (name) => { const d = held[name]?.shift(); if (d) await d.promise }
  const notify = (event, s) => { for (const cb of [...listeners]) cb(event, s) }
  const missing = () => Object.assign(new Error('Auth session missing!'), { name: 'AuthSessionMissingError' })
  const sdk = {
    install(u, event = u ? 'SIGNED_IN' : 'SIGNED_OUT') { current = newSession(u); notify(event, current) },
    hold(name) {
      const d = deferred()
      ;(held[name] ??= []).push(d)
      return d.resolve
    },
    readFails: false,
    auth: {
      onAuthStateChange(cb) {
        listeners.add(cb)
        queueMicrotask(() => { if (listeners.has(cb)) cb('INITIAL_SESSION', current) })
        return { data: { subscription: { unsubscribe: () => listeners.delete(cb) } } }
      },
      async getUser() {
        const u = current?.user ?? null
        await gate('read')
        if (sdk.readFails) return { data: { user: null }, error: new Error('network') }
        return u ? { data: { user: u }, error: null } : { data: { user: null }, error: missing() }
      },
      async signOut() {
        await gate('signOut')
        current = null
        notify('SIGNED_OUT', null)
        return { error: null }
      },
    },
  }
  sdk.getAuthState = vi.fn(async () => {
    const u = current?.user ?? null
    await gate('auth')
    return u && !u.is_anonymous ? { status: 'signed_in', email: u.email, userId: u.id } : { status: 'anonymous', email: null, userId: u?.id ?? null }
  })
  // RLS answers for whoever held the session when the request was made.
  sdk.listContracts = vi.fn(async () => {
    const u = current?.user ?? null
    await gate('list')
    return { contracts: u && !u.is_anonymous ? [{ id: `row-of-${u.id}`, earner_user_id: u.id, invite_token: `token-of-${u.id}` }] : [], error: null }
  })
  activeAuth = sdk.auth
  return sdk
}

// App's side: Home state, the identity epoch App's tracker and owner clears
// advance, and App's guarded commit (every Home writer).
function fakeApp(sdk) {
  const app = { auth: null, contracts: null, epoch: 0, published: [], error: null }
  const tracker = createIdentityEpochTracker(() => { app.epoch += 1 })
  app.unsubscribe = sdk.auth.onAuthStateChange((event, session) => tracker.observe(event, session)).data.subscription.unsubscribe
  const publishRows = (contracts) => { app.contracts = contracts; app.published.push(...contracts.map(c => c.id)) }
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

// Home row guard (design v2 K1; first built for Codex T222/T223). Owner-only
// triggers: a sign-out, or a sign-in here or in another tab, during a Home read.
describe('Home row guard (K1)', () => {

  describe('rows and their publication are bound to the confirmed user', () => {
    it('rejects rows owned by someone else even when both auth reads name the same user', async () => {
      const sdk = fakeSdk({ user: U })
      const always = () => true
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always }))
        .toMatchObject({ state: { userId: 'user-u' }, contracts: [{ earner_user_id: 'user-u' }], user: { id: 'user-u' } })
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
      // A failed live read is not "nobody", even with an anonymous state and
      // no rows (Codex T226 must-fix 1).
      sdk.install(null)
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always })).toBeNull()
      sdk.readFails = false
      expect(await loadSessionSnapshot({ ...sdk, readLiveUser, isCurrent: always }))
        .toMatchObject({ state: { status: 'anonymous' }, contracts: [], user: null })
    })

    it('a failed live check never changes the auth display: rows empty, confirmation error (Codex T226)', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      app.auth = { status: 'signed_in', email: U.email, userId: U.id }
      app.contracts = [{ id: 'row-of-user-u', earner_user_id: U.id }]
      // getAuthState's own getUser failed too, so it reports 'expired' with
      // the remembered address, and RLS returned nothing.
      sdk.getAuthState.mockResolvedValue({ status: 'expired', email: U.email, userId: null })
      sdk.listContracts.mockResolvedValue({ contracts: [], error: null })
      sdk.readFails = true
      expect(await app.commit()).toBe('failed')
      expect(app.auth).toEqual({ status: 'signed_in', email: U.email, userId: U.id })
      expect(app.contracts).toEqual([])
      expect(app.error).toBe('unconfirmed')
      app.unsubscribe()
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

  describe('Home Retry uses the same guarded commit', () => {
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

  describe('every Home writer is guarded', () => {
    it('an owner refresh or agreement follow-up begun before a switch never restores the old rows', async () => {
      const sdk = fakeSdk({ user: U })
      const app = fakeApp(sdk)
      await settle()
      let followUp = null
      const releaseList = sdk.hold('list')
      const releaseList2 = sdk.hold('list')
      // refreshContracts (after a draft delete), and the agreement follow-up,
      // which reads its fresh row from the snapshot the commit published.
      const refresh = app.commit()
      const agreement = app.commit({ publish: (snap) => { followUp = snap } })
      await tick()
      await signOutEarner() // owner signs out, here or in another tab
      releaseList()
      releaseList2()
      await refresh
      await agreement
      expect(app.published).not.toContain('row-of-user-u')
      expect(followUp?.contracts ?? []).toEqual([])
      expect(app.contracts).toEqual([])
      app.unsubscribe()
    })

    it('works with no Web Locks or coordination storage, and tells no session from a failed read', async () => {
      expect(globalThis.navigator?.locks).toBeUndefined()
      const sdk = fakeSdk()
      const app = fakeApp(sdk)
      // No session: an ok live read, so the empty anonymous state publishes.
      expect(await app.commit()).toBe('published')
      expect(app.auth).toEqual({ status: 'anonymous', email: null, userId: null })
      expect(app.error).toBeNull()
      // A signed-in owner whose live read fails is not taken as "nobody".
      sdk.install(U)
      sdk.readFails = true
      expect(await app.commit()).toBe('failed')
      expect(app.published).toEqual([])
      expect([...storage.keys()]).toEqual([])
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

  it('a code that may be used up returns to the address step for a new code (Codex T227)', async () => {
    const flow = createCounterpartOtpFlow()
    await flow.send('a@example.com', async () => ({ ok: true }))
    await flow.verify('11112222', async () => ({ user: null, reason: 'invalid_code' }))
    expect(flow.state).toMatchObject({ stage: 'code', sentTo: 'a@example.com', error: { reason: 'invalid_code' } })
    await flow.verify('11112222', async () => ({ user: null, reason: 'needs_new_code' }))
    expect(flow.state).toEqual({ stage: 'email', sentTo: null, error: { kind: 'verify', reason: 'needs_new_code' } })
    // The form keeps its address input; the next send is allowed at once.
    const requestCode = vi.fn(async () => ({ ok: true }))
    await flow.send('a@example.com', requestCode)
    expect(requestCode).toHaveBeenCalledWith('a@example.com')
    const section = readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')
    expect(section).toMatch(/needs_new_code: 'That code could not be confirmed, and it may already have been used\. Send a new code to this address\.'/)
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
