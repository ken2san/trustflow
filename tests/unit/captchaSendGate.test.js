import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// T306 / Codex T231: a Turnstile token is single use and belongs to the widget
// mount that issued it. A protected send takes it from that mount immediately
// before its request; with no fresh token it does not send. A verified BYOC
// owner never needs one. Runs with a site key configured.

vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'test-site-key-not-cloudflare')

const auth = { getSession: vi.fn(), signInAnonymously: vi.fn(), signInWithOtp: vi.fn() }
vi.mock('../../src/lib/supabase.js', () => ({ supabase: { auth, functions: { invoke: vi.fn() } }, invokeErrorReason: vi.fn() }))
globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} }

const { default: SignInView } = await import('../../src/views/SignInView.jsx')
const { CounterpartEntryForm } = await import('../../src/components/CounterpartEntrySection.jsx')
const { counterpartAccountFromUser } = await import('../../src/lib/counterpartEntry.js')
const { ensureActorIdentity } = await import('../../src/lib/identity.js')
const { captchaConfigured } = await import('../../src/lib/captcha.js')

const noop = () => Promise.resolve({ ok: true })
const sendButton = (html) => html.match(/<button[^>]*>(?:(?!<\/button>).)*Send me a code(?:(?!<\/button>).)*<\/button>/s)?.[0]

beforeEach(() => {
  for (const fn of Object.values(auth)) fn.mockReset()
  auth.signInAnonymously.mockResolvedValue({ data: { user: { id: 'anon-1' } }, error: null })
})

it('runs with a challenge configured', () => { expect(captchaConfigured()).toBe(true) })

describe('Send is disabled while the challenge has no fresh token', () => {
  it('SignInView', () => {
    const render = (sendBlocked) => sendButton(renderToStaticMarkup(React.createElement(SignInView, {
      initialEmail: 'a@example.com', onRequestCode: noop, onVerifyCode: noop, onBack: () => {}, sendBlocked,
    })))
    expect(render(true)).toMatch(/disabled=""/)
    expect(render(false)).not.toMatch(/disabled=""/)
  })

  it('CounterpartEntryForm', () => {
    const render = (sendBlocked) => sendButton(renderToStaticMarkup(React.createElement(CounterpartEntryForm, {
      account: counterpartAccountFromUser(null), invitedEmail: 'a@example.com',
      onRequestCode: noop, onVerifyCode: noop, onSwitchAccount: () => {}, sendBlocked,
    })))
    expect(render(true)).toMatch(/disabled=""/)
    expect(render(false)).not.toMatch(/disabled=""/)
  })

  it('Enter does not send while blocked', () => {
    for (const file of ['src/views/SignInView.jsx', 'src/components/CounterpartEntrySection.jsx']) {
      expect(readFileSync(file, 'utf8'), file).toMatch(/e\.key === 'Enter' && email\.trim\(\) && !busy && !sendBlocked\) sendCode\(\)/)
    }
  })
})

describe('BYOC anonymous sign-up takes the token only when it is needed (Codex T231)', () => {
  it('a caller with a session never takes the token', async () => {
    auth.getSession.mockResolvedValue({ data: { session: { user: { id: 'owner-1' } } } })
    const take = vi.fn(() => 'tok')
    expect(await ensureActorIdentity(take)).toEqual({ actorId: 'owner-1', source: 'supabase-auth' })
    expect(take).not.toHaveBeenCalled()
    expect(auth.signInAnonymously).not.toHaveBeenCalled()
  })

  it('takes the token once, after the session read, and sends it', async () => {
    const order = []
    auth.getSession.mockImplementation(async () => { order.push('getSession'); return { data: { session: null } } })
    const take = vi.fn(() => { order.push('take'); return 'tok-fresh' })
    const res = await ensureActorIdentity(take)
    expect(order).toEqual(['getSession', 'take'])
    expect(take).toHaveBeenCalledTimes(1)
    expect(auth.signInAnonymously).toHaveBeenCalledWith({ options: { captchaToken: 'tok-fresh' } })
    expect(res.source).toBe('supabase-auth')
  })

  it('with no fresh token, sends nothing and says a challenge is required', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } })
    expect((await ensureActorIdentity(() => null)).source).toBe('captcha_required')
    expect(auth.signInAnonymously).not.toHaveBeenCalled()
  })

  it('a caller that went away during the session read starts nothing and spends nothing', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } })
    const take = vi.fn(() => 'tok')
    expect((await ensureActorIdentity(take, { isCurrent: () => false })).source).toBe('cancelled')
    expect(take).not.toHaveBeenCalled()
    expect(auth.signInAnonymously).not.toHaveBeenCalled()
  })
})

describe('Sign in and counterpart refuse to send without a fresh token', () => {
  it('counterpart section: no token means no request and a retry message', () => {
    // Logic: takeTokenForSend (captchaRender). Wiring: taken right before
    // requestCode, whose signInWithOtp starts with no await in between.
    const section = readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')
    expect(section).toMatch(/const \{ ok, token \} = takeTokenForSend\(takeCaptchaToken\);\s+if \(!ok\) return Promise\.resolve\(\{ ok: false, reason: 'captcha_failed' \}\);\s+return authRef\.current\?\.requestCode\(email, token\)/)
  })

  it('App sign-in: the same rule, then the token straight into requestSignInCode', () => {
    const app = readFileSync('src/App.jsx', 'utf8')
    const fn = app.slice(app.indexOf('const requestSignInCodeWithChallenge'), app.indexOf('}, [takeCaptchaToken]);'))
    expect(fn).toMatch(/const \{ ok, token \} = takeTokenForSend\(takeCaptchaToken\);\s+if \(!ok\) return Promise\.resolve\(\{ ok: false, reason: 'captcha_failed' \}\);\s+return requestSignInCode\(email, token\);/)
    expect(app).toMatch(/onRequestCode=\{requestSignInCodeWithChallenge\}/)
  })
})

describe('App wiring (source checks)', () => {
  const app = readFileSync('src/App.jsx', 'utf8')

  it('uses the mount-bound holder; every widget is keyed; no raw token reaches a send', () => {
    expect(app).toMatch(/createCaptchaTokenHolder\(\{\s+onChange: setCaptchaTokenState,\s+onSpent: \(\) => setCaptchaKey\(k => k \+ 1\),\s+\}\)/)
    const widgets = app.match(/<CaptchaChallenge [^>]*\/>/g)
    expect(widgets).toHaveLength(3)
    for (const w of widgets) expect(w).toMatch(/key=\{captchaKey\} onToken=\{setCaptchaToken\}/)
    expect(app).not.toMatch(/requestSignInCode\(email, captchaToken\)|ensureActorIdentity\(captchaToken\)|captchaToken=\{captchaToken\}|takeCaptchaToken\(\)/)
  })

  it('sign-in and counterpart buttons are gated; Send Invite is not (verified owners need no challenge)', () => {
    expect(app.match(/sendBlocked=\{captchaPending\}/g)).toHaveLength(2)
    const button = app.slice(app.indexOf('onClick={handleSendInvite}'), app.indexOf("{otpStage === 'busy' ? 'Working…'"))
    expect(button).not.toMatch(/captchaPending|captchaToken/)
  })

  it('the widget releases its own token on unmount', () => {
    const w = readFileSync('src/components/ui/CaptchaChallenge.jsx', 'utf8')
    expect(w).toMatch(/const owner = \{\};/)
    expect(w).toMatch(/\(token\) => latest\.current\?\.\(token, owner\)/)
    expect(w).toMatch(/return \(\) => \{ alive = false; dispose\?\.\(\); latest\.current\?\.\(null, owner\); \};/)
  })
})
