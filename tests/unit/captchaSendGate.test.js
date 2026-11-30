import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// T306: a Turnstile token is single use. Each OTP / anonymous send takes it
// once, clears it and remounts the widget for a fresh one, and Send stays
// disabled while no fresh token exists (fail closed).

vi.mock('../../src/lib/supabase.js', () => ({ supabase: { auth: {}, functions: { invoke: vi.fn() } }, invokeErrorReason: vi.fn() }))

const { default: SignInView } = await import('../../src/views/SignInView.jsx')
const { CounterpartEntryForm } = await import('../../src/components/CounterpartEntrySection.jsx')
const { counterpartAccountFromUser } = await import('../../src/lib/counterpartEntry.js')

const noop = () => Promise.resolve({ ok: true })
const sendButton = (html) => html.match(/<button[^>]*>(?:(?!<\/button>).)*Send me a code(?:(?!<\/button>).)*<\/button>/s)?.[0]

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

describe('App takes the token once per send and remounts the widget (source checks)', () => {
  const app = readFileSync('src/App.jsx', 'utf8')
  const take = app.slice(app.indexOf('const takeCaptchaToken = useCallback'), app.indexOf('}, []);', app.indexOf('const takeCaptchaToken = useCallback')))

  it('take reads and clears the ref, clears state and bumps the widget key', () => {
    expect(take).toMatch(/const token = captchaTokenRef\.current;\s+captchaTokenRef\.current = null;\s+setCaptchaTokenState\(null\);\s+setCaptchaKey\(k => k \+ 1\);\s+return token;/)
    expect(app).toMatch(/const captchaPending = captchaConfigured\(\) && !captchaToken;/)
  })

  it('every send takes the token; none reads the raw state', () => {
    expect(app).toMatch(/requestSignInCode\(email, takeCaptchaToken\(\)\)/)
    expect(app).toMatch(/const sentToken = takeCaptchaToken\(\);\s+const identity = await ensureActorIdentity\(sentToken\);/)
    expect(app).toMatch(/<CounterpartEntrySection[\s\S]{0,200}takeCaptchaToken=\{takeCaptchaToken\}/)
    expect(app).not.toMatch(/requestSignInCode\(email, captchaToken\)|ensureActorIdentity\(captchaToken\)|captchaToken=\{captchaToken\}/)
    expect(readFileSync('src/components/CounterpartEntrySection.jsx', 'utf8')).toMatch(/requestCode\(email, takeCaptchaToken\(\)\)/)
  })

  it('every widget is keyed, and every send button is gated', () => {
    const widgets = app.match(/<CaptchaChallenge [^>]*\/>/g)
    expect(widgets).toHaveLength(3)
    for (const w of widgets) expect(w).toMatch(/key=\{captchaKey\} onToken=\{setCaptchaToken\}/)
    expect(app.match(/sendBlocked=\{captchaPending\}/g)).toHaveLength(2)
    expect(app).toMatch(/\|\| Boolean\(dodProblem\)\s+\/\/[^\n]*\n\s+\|\| captchaPending\s+\}/)
  })
})
