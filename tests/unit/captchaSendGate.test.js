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
const { captchaConfigured, CAPTCHA_INCOMPLETE_MESSAGE } = await import('../../src/lib/captcha.js')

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
    const fn = app.slice(app.indexOf('const requestSignInCodeWithChallenge'), app.indexOf('}, [captcha]);'))
    expect(fn).toMatch(/const \{ ok, token \} = takeTokenForSend\(captcha\.signin\.take\);\s+if \(!ok\) return Promise\.resolve\(\{ ok: false, reason: 'captcha_failed' \}\);\s+return requestSignInCode\(email, token\);/)
    expect(app).toMatch(/onRequestCode=\{requestSignInCodeWithChallenge\}/)
  })
})

describe('App wiring (source checks)', () => {
  const app = readFileSync('src/App.jsx', 'utf8')

  it('each screen has its own slot: widget, key, send and blocked state (Codex T232)', () => {
    // counterpartManage: the accepted guest page's list-and-revoke section (T385).
    expect(app).toMatch(/createCaptchaSlots\(\['signin', 'byoc', 'counterpart', 'counterpartManage'\]/)
    const widgets = app.match(/<CaptchaChallenge [^>]*\/>/g)
    expect(widgets).toHaveLength(4)
    for (const slot of ['signin', 'byoc', 'counterpart', 'counterpartManage']) {
      expect(widgets.filter(w => w.includes(`key={captchaView.${slot}.key} onToken={captcha.${slot}.set}`)), slot).toHaveLength(1)
    }
    // Each send takes from its own slot only.
    expect(app).toMatch(/takeTokenForSend\(captcha\.signin\.take\)/)
    expect(app).toMatch(/ensureActorIdentity\(captcha\.byoc\.take,/)
    expect(app).toMatch(/takeCaptchaToken=\{captcha\.counterpart\.take\}/)
    expect(app).toMatch(/takeCaptchaToken=\{captcha\.counterpartManage\.take\}/)
    expect(app.match(/captcha\.(signin|byoc|counterpart|counterpartManage)\.take/g)).toHaveLength(4)
    expect(app).not.toMatch(/captchaKey|takeCaptchaToken\(\)|setCaptchaToken\b/)
  })

  it('sign-in and counterpart buttons are gated on their own slot; Send Invite is not', () => {
    expect(app).toMatch(/<SignInView[\s\S]{0,600}sendBlocked=\{captchaPending\('signin'\)\}/)
    expect(app).toMatch(/<CounterpartEntrySection[\s\S]{0,400}sendBlocked=\{captchaPending\('counterpart'\)\}/)
    expect(app).toMatch(/const captchaPending = \(slot\) => captchaConfigured\(\) && !captchaView\[slot\]\.token;/)
    const button = app.slice(app.indexOf('onClick={handleSendInvite}'), app.indexOf("{otpStage === 'busy' ? 'Working…'"))
    expect(button).not.toMatch(/captchaPending|captchaView/)
  })

  it('the widget releases its own token on unmount', () => {
    const w = readFileSync('src/components/ui/CaptchaChallenge.jsx', 'utf8')
    expect(w).toMatch(/const owner = \{\};/)
    expect(w).toMatch(/\(token\) => latest\.current\?\.\(token, owner\)/)
    expect(w).toMatch(/return \(\) => \{ alive = false; dispose\?\.\(\); latest\.current\?\.\(null, owner\); \};/)
  })
})

describe('several widgets mounted at once (Codex T232)', () => {
  it('a send spends only its own screen\'s token; others are untouched, and only its widget remounts', async () => {
    const { createCaptchaSlots, takeTokenForSend } = await import('../../src/lib/captcha.js')
    const tokens = { signin: null, byoc: null, counterpart: null }
    const spent = []
    const slots = createCaptchaSlots(['signin', 'byoc', 'counterpart'], {
      onChange: (slot, t) => { tokens[slot] = t },
      onSpent: (slot) => spent.push(slot),
    })
    const signInWidget = {}
    const byocWidget = {}
    // Sign in has solved its challenge; New contract (opened over it) has not.
    slots.signin.set('tok-signin', signInWidget)
    expect(tokens).toEqual({ signin: 'tok-signin', byoc: null, counterpart: null })

    // BYOC's anonymous sign-up cannot spend Sign in's token.
    expect(takeTokenForSend(slots.byoc.take)).toEqual({ ok: false, token: null })
    expect(spent).toEqual([])

    // A later token from the BYOC widget lands in BYOC's slot, not over Sign in's.
    slots.byoc.set('tok-byoc', byocWidget)
    expect(tokens).toEqual({ signin: 'tok-signin', byoc: 'tok-byoc', counterpart: null })

    // Each send gets its own token, once, and remounts only its own widget.
    expect(takeTokenForSend(slots.byoc.take)).toEqual({ ok: true, token: 'tok-byoc' })
    expect(spent).toEqual(['byoc'])
    expect(tokens.signin).toBe('tok-signin')
    expect(takeTokenForSend(slots.signin.take)).toEqual({ ok: true, token: 'tok-signin' })
    expect(spent).toEqual(['byoc', 'signin'])

    // Closing New contract releases only its own widget's token.
    slots.byoc.set('tok-byoc-2', byocWidget)
    slots.signin.set('tok-signin-2', signInWidget)
    slots.byoc.set(null, byocWidget)
    expect(tokens).toEqual({ signin: 'tok-signin-2', byoc: null, counterpart: null })
    // A widget clearing in a slot it never issued into owns nothing there.
    slots.signin.set(null, byocWidget)
    expect(tokens.signin).toBe('tok-signin-2')
  })
})

// T313/T315: the widget is above Send on Sign in and the counterpart section
// but below the message in New contract, so the shared message names no
// direction, and every screen uses it.
it('the challenge message names no direction and is the one string all three screens use', () => {
  expect(CAPTCHA_INCOMPLETE_MESSAGE).toBe('The security check was not completed, or has expired. Complete it and try again.')
  expect(CAPTCHA_INCOMPLETE_MESSAGE).not.toMatch(/\b(below|above)\b/i)
  for (const file of ['src/views/SignInView.jsx', 'src/components/CounterpartEntrySection.jsx', 'src/App.jsx']) {
    const src = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
    expect(src, file).toMatch(/CAPTCHA_INCOMPLETE_MESSAGE/)
    expect(src, file).not.toMatch(/challenge (below|above)/i)
  }
})
