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
    expect(await renderCaptcha({}, () => {}, { isAlive: () => false })).toBeNull()
    expect(turnstile.render).not.toHaveBeenCalled()
  })

  it('StrictMode mount, unmount, mount into one element leaves exactly one live widget', async () => {
    fresh()
    const el = {}
    // Mirrors CaptchaChallenge's effect: each mount has its own `alive`.
    const mount = () => {
      let alive = true
      let dispose = null
      const done = renderCaptcha(el, () => {}, { isAlive: () => alive }).then((d) => {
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

  // Codex T229: a callback Turnstile queued before remove() can still run
  // after cleanup, and must not overwrite or clear the parent's token.
  describe('callbacks after cleanup do not reach the parent', () => {
    const fire = {
      success: (o) => o.callback('tok-late'),
      expired: (o) => o['expired-callback'](),
      error: (o) => o['error-callback'](),
    }

    it('each callback reports while the mount is live', async () => {
      for (const [name, run] of Object.entries(fire)) {
        fresh()
        const onToken = vi.fn()
        await renderCaptcha({}, onToken, { isAlive: () => true })
        run(turnstile.render.mock.calls[0][1])
        expect(onToken, name).toHaveBeenCalledWith(name === 'success' ? 'tok-late' : null)
      }
    })

    for (const [name, run] of Object.entries(fire)) {
      it(`${name} after unmount (alive=false, then disposed) is dropped`, async () => {
        fresh()
        const onToken = vi.fn()
        let alive = true
        const dispose = await renderCaptcha({}, onToken, { isAlive: () => alive })
        alive = false
        dispose()
        run(turnstile.render.mock.calls[0][1])
        expect(onToken).not.toHaveBeenCalled()
      })

      it(`${name} after unmount but before the disposer ran is dropped`, async () => {
        fresh()
        const onToken = vi.fn()
        let alive = true
        await renderCaptcha({}, onToken, { isAlive: () => alive })
        alive = false
        run(turnstile.render.mock.calls[0][1])
        expect(onToken).not.toHaveBeenCalled()
      })

      it(`${name} after the disposer ran is dropped even if the caller kept no alive flag`, async () => {
        fresh()
        const onToken = vi.fn()
        const dispose = await renderCaptcha({}, onToken)
        dispose()
        run(turnstile.render.mock.calls[0][1])
        expect(onToken).not.toHaveBeenCalled()
      })
    }
  })

  it('a render Turnstile rejects is reported as unavailable, not as a widget', async () => {
    fresh()
    const el = {}
    rendered.add(el)
    expect(await renderCaptcha(el, () => {})).toBeNull()
  })
})
