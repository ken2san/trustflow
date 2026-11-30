import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'

// T304: with CAPTCHA on, no Turnstile widget showed on any OTP screen in dev.
// React StrictMode mounts, unmounts and remounts CaptchaChallenge into the
// same element while the script loads; rendering for the discarded mount made
// Turnstile reject the live one, and the discarded mount's cleanup then
// removed the only widget. These pin renderCaptcha's guard against that.

let renderCaptcha
let rendered
const turnstile = {
  render: vi.fn((el) => {
    if (rendered.has(el)) return undefined // Turnstile: "already rendered in this container"
    rendered.add(el)
    return `w${rendered.size}`
  }),
  remove: vi.fn(),
}

beforeAll(async () => {
  vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'test-site-key-not-cloudflare')
  vi.stubGlobal('document', {})
  vi.stubGlobal('window', { turnstile })
  ;({ renderCaptcha } = await import('../../src/lib/captcha.js'))
})
afterAll(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

const fresh = () => { rendered = new Set(); turnstile.render.mockClear(); turnstile.remove.mockClear() }

describe('renderCaptcha', () => {
  it('renders once and returns a disposer', async () => {
    fresh()
    const el = {}
    const dispose = await renderCaptcha(el, () => {})
    expect(turnstile.render).toHaveBeenCalledTimes(1)
    expect(turnstile.render.mock.calls[0][1]).toMatchObject({ sitekey: 'test-site-key-not-cloudflare' })
    dispose()
    expect(turnstile.remove).toHaveBeenCalledWith('w1')
  })

  it('does not render for a caller that unmounted while the script loaded', async () => {
    fresh()
    expect(await renderCaptcha({}, () => {}, { shouldRender: () => false })).toBeNull()
    expect(turnstile.render).not.toHaveBeenCalled()
  })

  it('StrictMode mount, unmount, mount into one element leaves exactly one live widget', async () => {
    fresh()
    const el = {}
    // Mirrors CaptchaChallenge's effect: each mount has its own `alive`.
    const mount = () => {
      let alive = true
      let dispose = null
      const done = renderCaptcha(el, () => {}, { shouldRender: () => alive }).then((d) => {
        if (!alive) { d?.(); return }
        dispose = d
      })
      return { done, unmount: () => { alive = false; dispose?.() }, live: () => dispose }
    }
    const first = mount()
    first.unmount()
    const second = mount()
    await Promise.all([first.done, second.done])
    expect(turnstile.render).toHaveBeenCalledTimes(1)
    expect(turnstile.remove).not.toHaveBeenCalled()
    expect(second.live()).toBeTypeOf('function')
  })

  it('a render Turnstile rejects is reported as unavailable, not as a widget', async () => {
    fresh()
    const el = {}
    rendered.add(el)
    expect(await renderCaptcha(el, () => {})).toBeNull()
  })
})
