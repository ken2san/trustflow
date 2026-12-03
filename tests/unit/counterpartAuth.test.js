import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'

// Row 10 Slice 2: the counterpart's private, in-memory auth client
// (docs/row10-auth-design-v2.md §2.1). These run the real supabase-js
// against a fake GoTrue behind a mocked fetch, so storage isolation, bearers
// and logout are observed on the wire, not assumed from source.

import {
  COUNTERPART_AUTH_OPTIONS, COUNTERPART_RESPONSE_MAX_BYTES, CounterpartResponseTooLarge,
  createCounterpartAuthClient, createCounterpartAuth, boundedFetch, DISPATCH_EXPIRY_MARGIN_MS,
} from '../../src/lib/counterpartAuth.js'

const BASE = 'https://counterpart.test'
const KEY = 'anon-key'
const makeClient = () => createCounterpartAuthClient({ url: BASE, anonKey: KEY })

const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json' },
})

const userFor = (email, over = {}) => ({
  id: `user-${email}`, aud: 'authenticated', role: 'authenticated', email,
  email_confirmed_at: '2026-11-30T00:00:00Z', is_anonymous: false, ...over,
})

// A fake GoTrue. Each verify issues a new access token; `/user` answers for
// the bearer it is given. `hold.verify` / `hold.logout` park the next such
// request until the test releases it.
function fakeGoTrue() {
  const calls = []
  const sessions = new Map() // access token -> user
  const hold = {}
  const override = {}
  let n = 0

  const handle = async ({ path, method, auth, body }) => {
    if (path === '/auth/v1/otp') return override.otp?.() ?? json(200, {})
    if (path === '/auth/v1/verify') {
      if (override.verify) return override.verify(body)
      const user = userFor(body.email)
      const token = `at-${++n}`
      sessions.set(token, override.liveUser?.(user) ?? user)
      const expiresIn = override.expiresIn ?? 3600
      return json(200, {
        access_token: token, token_type: 'bearer', expires_in: expiresIn,
        expires_at: Math.floor(Date.now() / 1000) + expiresIn, refresh_token: `rt-${n}`, user,
      })
    }
    if (path === '/auth/v1/user' && method === 'GET') {
      if (override.user) return override.user()
      const user = sessions.get(auth?.replace(/^Bearer /, ''))
      return user ? json(200, user) : json(401, { error_code: 'bad_jwt', msg: 'invalid JWT' })
    }
    if (path === '/auth/v1/logout') {
      if (override.logout) return override.logout()
      sessions.delete(auth?.replace(/^Bearer /, ''))
      return new Response(null, { status: 204 })
    }
    if (path.startsWith('/functions/v1/')) return override.functions?.({ path, method, auth, body }) ?? json(200, { grants: [] })
    return json(404, { msg: `unexpected ${method} ${path}` })
  }

  const fetch = vi.fn(async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url)
    const headers = new Headers(init.headers)
    const call = {
      path: url.pathname, method: init.method ?? 'GET', search: url.search,
      auth: headers.get('Authorization'), body: init.body ? JSON.parse(init.body) : null,
    }
    calls.push(call)
    const gate = hold[call.path.split('/').pop()]
    if (gate) {
      delete hold[call.path.split('/').pop()]
      // A parked request honors its abort signal, like a real fetch.
      await new Promise((resolve, reject) => {
        gate.promise.then(resolve)
        const { signal } = init
        if (signal?.aborted) reject(signal.reason)
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }
    return handle(call)
  })

  const park = (name) => {
    let release
    const promise = new Promise((r) => { release = r })
    hold[name] = { promise }
    return release
  }

  return { fetch, calls, sessions, override, park, of: path => calls.filter(c => c.path === path) }
}

const flush = () => new Promise(r => setTimeout(r, 0))

let server
let storageWrites
beforeEach(() => {
  server = fakeGoTrue()
  vi.stubGlobal('fetch', server.fetch)
  storageWrites = []
  vi.stubGlobal('localStorage', {
    getItem: () => null,
    setItem: (k) => storageWrites.push(k),
    removeItem: (k) => storageWrites.push(k),
  })
})
afterEach(() => { vi.unstubAllGlobals() })

describe('createCounterpartAuthClient', () => {
  it('builds an in-memory client with its own storage key, or null without a connection', () => {
    expect(COUNTERPART_AUTH_OPTIONS).toEqual({ persistSession: false, autoRefreshToken: false, detectSessionInUrl: false })
    const a = makeClient()
    const b = makeClient()
    for (const c of [a, b]) {
      expect(c.auth.persistSession).toBe(false)
      expect(c.auth.autoRefreshToken).toBe(false)
      expect(c.auth.detectSessionInUrl).toBe(false)
      expect(c.auth.storageKey).toMatch(/^tf-counterpart-/)
      expect(c.auth.broadcastChannel ?? null).toBeNull()
    }
    expect(a.auth.storageKey).not.toBe(b.auth.storageKey)
    expect(createCounterpartAuthClient({ url: '', anonKey: KEY })).toBeNull()
    expect(createCounterpartAuthClient({ url: BASE, anonKey: '' })).toBeNull()
  })

  it('never touches the shared client module', () => {
    const src = readFileSync(new URL('../../src/lib/counterpartAuth.js', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
    expect(src).not.toMatch(/from '\.\/supabase\.js'/)
    expect(src).not.toMatch(/onAuthStateChange|localStorage|navigator\.locks/)
  })
})

describe('createCounterpartAuth', () => {
  it('sends, verifies and confirms on its own client, and writes nothing to storage', async () => {
    const onAccount = vi.fn()
    const auth = createCounterpartAuth({ onAccount, makeClient })
    expect(server.fetch).not.toHaveBeenCalled() // lazy: no client until used

    expect(await auth.requestCode(' a@example.com ', 'cap-1')).toEqual({ ok: true, reason: null })
    const [otp] = server.of('/auth/v1/otp')
    expect(otp.body).toMatchObject({ email: 'a@example.com', create_user: true, gotrue_meta_security: { captcha_token: 'cap-1' } })

    const result = await auth.verify('a@example.com', ' 12345678 ')
    expect(result).toMatchObject({ reason: null, user: { id: 'user-a@example.com' } })
    expect(server.of('/auth/v1/verify')[0].body).toMatchObject({ email: 'a@example.com', token: '12345678', type: 'email' })
    // The live read carries this client's own session bearer.
    expect(server.of('/auth/v1/user')[0].auth).toBe('Bearer at-1')
    expect(onAccount).toHaveBeenCalledTimes(1)
    expect(onAccount).toHaveBeenCalledWith({ status: 'verified', userId: 'user-a@example.com', email: 'a@example.com' })
    expect(auth.account.status).toBe('verified')
    expect(storageWrites).toEqual([])
  })

  it('maps request errors, and refuses an empty address or a missing connection without a request', async () => {
    const auth = createCounterpartAuth({ makeClient })
    expect(await auth.requestCode('  ')).toEqual({ ok: false, reason: 'invalid_email' })
    expect(server.fetch).not.toHaveBeenCalled()
    for (const [code, reason] of [
      ['captcha_failed', 'captcha_failed'],
      ['over_email_send_rate_limit', 'rate_limited'],
      ['email_address_invalid', 'invalid_email'],
      ['something_else', 'error'],
    ]) {
      server.override.otp = () => json(code === 'over_email_send_rate_limit' ? 429 : 400, { error_code: code, msg: code })
      expect(await auth.requestCode('a@b.c'), code).toEqual({ ok: false, reason })
    }
    const none = createCounterpartAuth({ makeClient: () => null })
    expect(await none.requestCode('a@b.c')).toEqual({ ok: false, reason: 'not_configured' })
    expect(await none.verify('a@b.c', '1')).toEqual({ user: null, reason: 'not_configured' })
  })

  it('maps verify errors without exposing an account', async () => {
    const onAccount = vi.fn()
    const auth = createCounterpartAuth({ onAccount, makeClient })
    server.override.verify = () => json(403, { error_code: 'otp_expired', msg: 'Token has expired or is invalid' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'expired_code' })
    server.override.verify = () => json(403, { error_code: 'bad', msg: 'Invalid token' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'invalid_code' })
    server.override.verify = () => json(400, { error_code: 'x', msg: 'nope' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'error' })
    expect(onAccount).not.toHaveBeenCalled()
  })

  it('exposes nothing unless the live user is the OTP user, confirmed, non-anonymous, at the sent address; and revokes', async () => {
    for (const [name, setup, reason] of [
      ['unconfirmed', () => { server.override.liveUser = u => ({ ...u, email_confirmed_at: null }) }, 'unconfirmed'],
      ['anonymous', () => { server.override.liveUser = u => ({ ...u, is_anonymous: true }) }, 'unconfirmed'],
      ['other address', () => { server.override.liveUser = u => ({ ...u, email: 'other@b.c' }) }, 'unconfirmed'],
      ['other id', () => { server.override.liveUser = u => ({ ...u, id: 'someone-else' }) }, 'needs_new_code'],
      ['failed live read', () => { server.override.user = () => json(401, { error_code: 'bad_jwt', msg: 'no' }) }, 'needs_new_code'],
      ['thrown live read', () => { server.override.user = () => { throw new TypeError('network down') } }, 'needs_new_code'],
    ]) {
      server = fakeGoTrue()
      vi.stubGlobal('fetch', server.fetch)
      setup()
      const onAccount = vi.fn()
      const auth = createCounterpartAuth({ onAccount, makeClient })
      expect(await auth.verify('a@b.c', '1'), name).toEqual({ user: null, reason })
      expect(onAccount, name).not.toHaveBeenCalled()
      expect(auth.account.status, name).toBe('none')
      await flush()
      // The session the verify saved is asked to be revoked, with its own bearer.
      expect(server.of('/auth/v1/logout').map(c => [c.auth, c.search]), name).toEqual([['Bearer at-1', '?scope=local']])
    }
  })

  it('discards a verify that lands after switchAccount, then revokes that session; the next verify is a new client', async () => {
    const onAccount = vi.fn()
    const auth = createCounterpartAuth({ onAccount, makeClient })
    const release = server.park('verify')
    const late = auth.verify('a@b.c', '1')
    await flush()

    const switched = auth.switchAccount()
    expect(onAccount).toHaveBeenLastCalledWith({ status: 'none', userId: null, email: null })
    await flush()
    // Logout waits for the in-flight verify: nothing to revoke yet.
    expect(server.of('/auth/v1/logout')).toEqual([])

    release()
    expect(await late).toEqual({ user: null, reason: 'superseded' })
    expect(await switched).toEqual({ signOutOk: true })
    expect(server.of('/auth/v1/logout').map(c => c.auth)).toEqual(['Bearer at-1'])
    expect(server.sessions.has('at-1')).toBe(false)
    expect(onAccount.mock.calls.some(([a]) => a.status === 'verified')).toBe(false)

    expect((await auth.verify('b@b.c', '2')).user).toMatchObject({ id: 'user-b@b.c' })
    expect(server.of('/auth/v1/user').map(c => c.auth)).toEqual(['Bearer at-2'])
    expect(auth.account).toMatchObject({ status: 'verified', email: 'b@b.c' })
  })

  it('discards a verify whose live read lands after switchAccount, and a send that lands after it', async () => {
    const onAccount = vi.fn()
    const auth = createCounterpartAuth({ onAccount, makeClient })
    const releaseUser = server.park('user')
    const late = auth.verify('a@b.c', '1')
    while (!server.of('/auth/v1/user').length) await flush()
    const switched = auth.switchAccount()
    releaseUser()
    expect(await late).toEqual({ user: null, reason: 'superseded' })
    await switched
    expect(server.of('/auth/v1/logout').map(c => c.auth)).toEqual(['Bearer at-1'])
    expect(onAccount.mock.calls.map(([a]) => a.status)).toEqual(['none'])

    const releaseOtp = server.park('otp')
    const send = auth.requestCode('b@b.c')
    await flush()
    auth.switchAccount()
    releaseOtp()
    expect(await send).toEqual({ ok: false, reason: 'superseded' })
  })

  it('discards a verify that lands after dispose, revokes it, and refuses everything after', async () => {
    const onAccount = vi.fn()
    const auth = createCounterpartAuth({ onAccount, makeClient })
    const release = server.park('verify')
    const late = auth.verify('a@b.c', '1')
    await flush()
    const disposed = auth.dispose()
    release()
    expect(await late).toEqual({ user: null, reason: 'superseded' })
    expect(await disposed).toEqual({ signOutOk: true })
    expect(server.of('/auth/v1/logout').map(c => c.auth)).toEqual(['Bearer at-1'])
    expect(onAccount).not.toHaveBeenCalled()

    const before = server.fetch.mock.calls.length
    expect(await auth.requestCode('a@b.c')).toEqual({ ok: false, reason: 'superseded' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'superseded' })
    expect(server.fetch.mock.calls.length).toBe(before)
  })

  it('a failed or thrown logout still retires the slot', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await auth.verify('a@b.c', '1')
    server.override.logout = () => json(500, { msg: 'down' })
    expect(await auth.switchAccount()).toEqual({ signOutOk: false })
    expect(auth.account.status).toBe('none')
    // A new client: the old session is not reused.
    await auth.verify('a@b.c', '2')
    expect(server.of('/auth/v1/user').map(c => c.auth)).toEqual(['Bearer at-1', 'Bearer at-2'])

    const throwing = {
      auth: {
        verifyOtp: async () => ({ data: { user: userFor('t@b.c') }, error: null }),
        getUser: async () => ({ data: { user: userFor('t@b.c') }, error: null }),
        signOut: async () => { throw new Error('boom') },
        stopAutoRefresh: async () => { throw new Error('boom') },
      },
    }
    const other = createCounterpartAuth({ makeClient: () => throwing })
    expect((await other.verify('t@b.c', '1')).user).toBeTruthy()
    expect(await other.dispose()).toEqual({ signOutOk: false })
  })

  it('retires the slot when a verify fails in a way that may follow a save, not on a refused code (Codex T226)', async () => {
    const quick = () => createCounterpartAuthClient({ url: BASE, anonKey: KEY, timeoutMs: 30 })
    const made = []
    const auth = createCounterpartAuth({ makeClient: () => { const c = quick(); made.push(c); return c } })
    server.override.verify = () => json(403, { error_code: 'otp_expired', msg: 'Token has expired or is invalid' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'expired_code' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'expired_code' })
    expect(made).toHaveLength(1) // a refused code keeps the slot
    for (const fail of [
      () => json(500, { msg: 'down' }),
      () => { throw new TypeError('network down') },
    ]) {
      server.override.verify = fail
      expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'needs_new_code' })
    }
    delete server.override.verify
    server.park('verify') // times out
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'needs_new_code' })
    // Each of the three retired its slot, so each next verify made a new
    // client: the first, two after failures, and one after the timeout.
    await auth.verify('a@b.c', '1')
    expect(made).toHaveLength(4)
  })

  it('an SDK call that throws is an error, not a crash', async () => {
    const client = { auth: {
      signInWithOtp: async () => { throw new Error('x') },
      verifyOtp: async () => { throw new Error('x') },
      signOut: async () => ({ error: null }),
    } }
    const auth = createCounterpartAuth({ makeClient: () => client })
    expect(await auth.requestCode('a@b.c')).toEqual({ ok: false, reason: 'error' })
    expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'needs_new_code' })
  })

  it('two forms at once hold independent sessions', async () => {
    const one = createCounterpartAuth({ makeClient })
    const two = createCounterpartAuth({ makeClient })
    await one.verify('a@b.c', '1')
    await two.verify('b@b.c', '2')
    expect(one.account.email).toBe('a@b.c')
    expect(two.account.email).toBe('b@b.c')
    await one.switchAccount()
    expect(server.of('/auth/v1/logout').map(c => c.auth)).toEqual(['Bearer at-1'])
    expect(server.sessions.has('at-2')).toBe(true)
    expect(two.account.email).toBe('b@b.c')
    expect(storageWrites).toEqual([])
  })

  it('a stalled request is aborted, so retirement and its logout always finish (Codex T226)', async () => {
    const quick = () => createCounterpartAuthClient({ url: BASE, anonKey: KEY, timeoutMs: 30 })
    const auth = createCounterpartAuth({ makeClient: quick })
    // A verify that never answers ends as a failed request.
    server.park('verify')
    expect(await auth.verify('a@b.c', '1')).toMatchObject({ user: null })
    // A logout that never answers: the switch still settles, without proof.
    const other = createCounterpartAuth({ makeClient: quick })
    await other.verify('b@b.c', '2')
    server.park('logout')
    expect(await other.switchAccount()).toEqual({ signOutOk: false })
    expect(server.sessions.size).toBeGreaterThan(0) // the server never acted
  })

  it('a body that stalls after the headers is aborted too, so retirement finishes (Codex T227)', async () => {
    // Headers arrive at once; the body sends part of the JSON and then hangs.
    const stalled = (status) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"id"')) },
    }), { status, headers: { 'content-type': 'application/json' } })
    const quick = () => createCounterpartAuthClient({ url: BASE, anonKey: KEY, timeoutMs: 30 })

    // The live read after a successful verify stalls mid-body.
    const auth = createCounterpartAuth({ makeClient: quick })
    server.override.user = () => stalled(200)
    expect(await auth.verify('a@b.c', '1')).toMatchObject({ user: null })
    delete server.override.user
    for (let i = 0; i < 20 && !server.of('/auth/v1/logout').length; i += 1) await new Promise(r => setTimeout(r, 10))
    // The retired slot still reached its logout, with that session's bearer.
    expect(server.of('/auth/v1/logout').map(c => c.auth)).toEqual(['Bearer at-1'])

    // A failed logout whose error body stalls: the switch still settles.
    const other = createCounterpartAuth({ makeClient: quick })
    await other.verify('b@b.c', '2')
    server.override.logout = () => stalled(500)
    expect(await other.switchAccount()).toEqual({ signOutOk: false })
  })

  it('passes a complete body through, and keeps a null-body status bodiless', async () => {
    const ok = boundedFetch(1000, COUNTERPART_RESPONSE_MAX_BYTES, async () => json(200, { a: 1 }))
    const res = await ok('https://x.test')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/json')
    expect(await res.json()).toEqual({ a: 1 })
    const empty = await boundedFetch(1000, COUNTERPART_RESPONSE_MAX_BYTES, async () => new Response(null, { status: 204 }))('https://x.test')
    expect(empty.status).toBe(204)
    expect(empty.body).toBeNull()
  })

  it('the timed fetch also follows the caller\'s own abort', async () => {
    const seen = []
    const inner = vi.fn((input, init) => new Promise((resolve, reject) => {
      seen.push(init.signal)
      init.signal.addEventListener('abort', () => reject(init.signal.reason))
    }))
    const outer = new AbortController()
    const pending = boundedFetch(60_000, COUNTERPART_RESPONSE_MAX_BYTES, inner)('https://x.test', { signal: outer.signal })
    outer.abort(new Error('caller'))
    await expect(pending).rejects.toThrow('caller')
    expect(seen[0].aborted).toBe(true)
    await expect(boundedFetch(5, COUNTERPART_RESPONSE_MAX_BYTES, inner)('https://x.test')).rejects.toThrow('timed out')
  })

  it('removes the visibility listener at once, even while a request is stalled (Codex T226)', async () => {
    const listeners = new Map()
    vi.stubGlobal('window', {
      addEventListener: (type, fn) => listeners.set(fn, type),
      removeEventListener: (type, fn) => listeners.delete(fn),
      location: { href: 'https://app.test/?token=t' },
    })
    vi.stubGlobal('document', { visibilityState: 'visible' })
    const auth = createCounterpartAuth({ makeClient })
    await auth.requestCode('a@b.c')
    expect([...listeners.values()]).toContain('visibilitychange')
    const release = server.park('verify')
    const late = auth.verify('a@b.c', '1')
    await flush()
    const switched = auth.switchAccount()
    await flush()
    // The verify is still in flight; the local cleanup did not wait for it.
    expect([...listeners.values()]).not.toContain('visibilitychange')
    release()
    expect(await late).toEqual({ user: null, reason: 'superseded' })
    await switched
  })

  it('retiring removes the SDK visibility listener it registers in a browser', async () => {
    const listeners = new Map()
    vi.stubGlobal('window', {
      addEventListener: (type, fn) => listeners.set(fn, type),
      removeEventListener: (type, fn) => listeners.delete(fn),
      location: { href: 'https://app.test/?token=t' },
    })
    vi.stubGlobal('document', { visibilityState: 'visible' })
    const auth = createCounterpartAuth({ makeClient })
    await auth.verify('a@b.c', '1')
    expect([...listeners.values()]).toContain('visibilitychange')
    await auth.dispose()
    expect([...listeners.values()]).not.toContain('visibilitychange')
  })
})

// Codex T228 / T309 plan: a response body over the cap is refused while it
// streams, the stream is cancelled, and nothing partial is returned.
describe('boundedFetch size cap', () => {
  const LIMIT = 1024
  // A body served in `size`-byte chunks, `count` of them (64 by default:
  // 16 KiB, well over LIMIT, finite so a missing check fails cleanly).
  // `cancel` records the reason the reader was cancelled with.
  const streamed = ({ size = 256, count = 64, headers = {}, stallAfter = Infinity } = {}) => {
    const cancel = vi.fn()
    const pulled = { n: 0 }
    const body = new ReadableStream({
      pull(c) {
        if (pulled.n >= stallAfter) return new Promise(() => {})
        if (pulled.n >= count) { c.close(); return undefined }
        pulled.n += 1
        c.enqueue(new Uint8Array(size).fill(65))
        return undefined
      },
      cancel,
    }, { highWaterMark: 0 })
    return { response: new Response(body, { status: 200, headers }), cancel, pulled }
  }

  it('refuses a streamed body over the cap with no Content-Length, and cancels the reader', async () => {
    const { response, cancel, pulled } = streamed()
    const err = await boundedFetch(60_000, LIMIT, async () => response)('https://x.test').catch(e => e)
    expect(err).toBeInstanceOf(CounterpartResponseTooLarge)
    expect(err.limit).toBe(LIMIT)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(cancel.mock.calls[0][0]).toBe(err)
    expect(pulled.n).toBe(LIMIT / 256 + 1) // stopped at the first chunk over the cap
  })

  it('a body-less 304 or 205 with a large Content-Length is not refused (Codex T234)', async () => {
    for (const status of [304, 205, 204]) {
      const inner = async () => new Response(null, { status, headers: { 'content-length': String(LIMIT * 100) } })
      const res = await boundedFetch(60_000, LIMIT, inner)('https://x.test')
      expect(res.status, String(status)).toBe(status)
      expect(res.body, String(status)).toBeNull()
      expect(res.headers.get('content-length')).toBe(String(LIMIT * 100))
    }
  })

  it('aborts the request signal when the cap is hit', async () => {
    let seen = null
    const { response } = streamed()
    const err = await boundedFetch(60_000, LIMIT, async (_, init) => { seen = init.signal; return response })('https://x.test').catch(e => e)
    expect(seen.aborted).toBe(true)
    expect(seen.reason).toBe(err)
  })

  it('refuses a declared Content-Length over the cap before reading', async () => {
    const { response, cancel, pulled } = streamed({ headers: { 'content-length': String(LIMIT + 1) } })
    await expect(boundedFetch(60_000, LIMIT, async () => response)('https://x.test'))
      .rejects.toBeInstanceOf(CounterpartResponseTooLarge)
    expect(pulled.n).toBe(0)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('still refuses when Content-Length understates the body', async () => {
    const { response, cancel } = streamed({ headers: { 'content-length': '10' } })
    await expect(boundedFetch(60_000, LIMIT, async () => response)('https://x.test'))
      .rejects.toBeInstanceOf(CounterpartResponseTooLarge)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('passes a body of exactly the cap, byte for byte', async () => {
    const { response, cancel } = streamed({ count: LIMIT / 256 })
    const res = await boundedFetch(60_000, LIMIT, async () => response)('https://x.test')
    const bytes = new Uint8Array(await res.arrayBuffer())
    expect(bytes.byteLength).toBe(LIMIT)
    expect(bytes.every(b => b === 65)).toBe(true)
    expect(cancel).not.toHaveBeenCalled()
  })

  it('the deadline still ends a body that stalls under the cap', async () => {
    const { response, cancel } = streamed({ stallAfter: 1 })
    await expect(boundedFetch(20, LIMIT, async () => response)('https://x.test')).rejects.toThrow('timed out')
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('without a stream, an over-cap body is still refused after reading', async () => {
    const big = { status: 200, statusText: 'OK', headers: new Headers(), body: null, arrayBuffer: async () => new ArrayBuffer(LIMIT + 1) }
    await expect(boundedFetch(60_000, LIMIT, async () => big)('https://x.test'))
      .rejects.toBeInstanceOf(CounterpartResponseTooLarge)
    const small = { ...big, arrayBuffer: async () => new ArrayBuffer(LIMIT) }
    expect((await boundedFetch(60_000, LIMIT, async () => small)('https://x.test')).status).toBe(200)
  })

  it('the private client uses the 256 KiB cap by default', () => {
    expect(COUNTERPART_RESPONSE_MAX_BYTES).toBe(256 * 1024)
    const src = readFileSync(new URL('../../src/lib/counterpartAuth.js', import.meta.url), 'utf8')
    expect(src).toMatch(/maxBytes = COUNTERPART_RESPONSE_MAX_BYTES/)
    expect(src).toMatch(/global: \{ fetch: boundedFetch\(timeoutMs, maxBytes\) \}/)
  })

  describe('through the real supabase-js', () => {
    const capped = () => createCounterpartAuthClient({ url: BASE, anonKey: KEY, maxBytes: LIMIT })
    const oversized = (status = 200) => new Response(JSON.stringify({ pad: 'x'.repeat(LIMIT) }), {
      status, headers: { 'content-type': 'application/json' },
    })

    it('an oversized verify answer asks for a new code, reveals nothing and retires the slot', async () => {
      const onAccount = vi.fn()
      const made = vi.fn(capped)
      const auth = createCounterpartAuth({ makeClient: made, onAccount })
      server.override.verify = () => oversized()
      expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'needs_new_code' })
      expect(auth.account.status).toBe('none')
      expect(onAccount).not.toHaveBeenCalled()
      // The refused body never reached the SDK, so this client holds no
      // session to log out; a session the server may have made is unreachable.
      await flush()
      expect(server.of('/auth/v1/logout')).toHaveLength(0)
      // The slot was retired: the next send starts a new client.
      delete server.override.verify
      await auth.requestCode('a@b.c')
      expect(made).toHaveBeenCalledTimes(2)
    })

    it('an oversized live read after a good verify also asks for a new code', async () => {
      const auth = createCounterpartAuth({ makeClient: capped })
      server.override.user = () => oversized()
      expect(await auth.verify('a@b.c', '1')).toEqual({ user: null, reason: 'needs_new_code' })
      for (let i = 0; i < 20 && !server.of('/auth/v1/logout').length; i += 1) await new Promise(r => setTimeout(r, 10))
      expect(server.of('/auth/v1/logout').map(c => c.auth)).toEqual(['Bearer at-1'])
    })

    it('an oversized logout answer still lets the switch settle, without proof', async () => {
      const auth = createCounterpartAuth({ makeClient: capped })
      await auth.verify('a@b.c', '1')
      server.override.logout = () => oversized(500)
      expect(await auth.switchAccount()).toEqual({ signOutOk: false })
      expect(server.of('/auth/v1/logout')).toHaveLength(1)
    })

    it('an oversized code-send answer is a plain error', async () => {
      const auth = createCounterpartAuth({ makeClient: capped })
      server.override.otp = () => oversized()
      expect(await auth.requestCode('a@b.c')).toEqual({ ok: false, reason: 'error' })
    })
  })
})

// ── Slice 3 S3-2: dispatch, a call on the slot's client ─────────────────────
describe('createCounterpartAuth dispatch', () => {
  const FN = '/functions/v1/manage-entry-agent-credential'
  const listCall = client => client.functions.invoke('manage-entry-agent-credential', {
    body: { action: 'list', contract_id: '11111111-1111-4111-8111-111111111111' },
  })
  const verified = async (over = {}) => {
    const auth = createCounterpartAuth({ makeClient, ...over })
    expect((await auth.verify('a@example.com', '12345678')).reason).toBeNull()
    return auth
  }
  const refreshCalls = () => server.calls.filter(c => c.path === '/auth/v1/token')

  it('runs the call on the slot client with that slot bearer, and returns only the value', async () => {
    const auth = await verified()
    const res = await auth.dispatch(listCall)
    expect(res.ok).toBe(true)
    expect(Object.keys(res).sort()).toEqual(['ok', 'value'])
    expect(res.value.data).toEqual({ grants: [] })
    const [call] = server.of(FN)
    expect(call.auth).toBe('Bearer at-1')
    expect(call.body).toEqual({ action: 'list', contract_id: '11111111-1111-4111-8111-111111111111' })
    expect(refreshCalls()).toEqual([])
    expect(storageWrites).toEqual([])
  })

  it('never exposes the client or the expiry outside fn', async () => {
    const auth = await verified()
    expect(Object.keys(auth).sort()).toEqual(['account', 'binding', 'dispatch', 'dispose', 'requestCode', 'subscribe', 'switchAccount', 'verify'])
    // binding names the slot, never the client or the session.
    expect(Object.keys(auth.binding()).sort()).toEqual(['generation', 'userId'])
    expect(JSON.stringify(auth.account)).not.toMatch(/expires|client|token/)
  })

  it('refuses without running fn when nothing is verified: no slot, an unverified slot, after a switch', async () => {
    const fn = vi.fn()
    const fresh = createCounterpartAuth({ makeClient })
    expect(await fresh.dispatch(fn)).toEqual({ ok: false, reason: 'not_verified' })
    // A slot exists (a code was sent) but no account is verified yet.
    await fresh.requestCode('a@example.com')
    expect(await fresh.dispatch(fn)).toEqual({ ok: false, reason: 'not_verified' })
    // An unconfirmed account retires the slot.
    server.override.liveUser = u => ({ ...u, email_confirmed_at: null })
    expect((await fresh.verify('a@example.com', '12345678')).reason).toBe('unconfirmed')
    expect(await fresh.dispatch(fn)).toEqual({ ok: false, reason: 'not_verified' })
    delete server.override.liveUser
    // Verified, then retired by a switch.
    const auth = await verified()
    await auth.switchAccount()
    expect(await auth.dispatch(fn)).toEqual({ ok: false, reason: 'not_verified' })
    expect(fn).not.toHaveBeenCalled()
    expect(server.of(FN)).toEqual([])
  })

  it('refuses a disposed form', async () => {
    const fn = vi.fn()
    const auth = await verified()
    await auth.dispose()
    expect(await auth.dispatch(fn)).toEqual({ ok: false, reason: 'superseded' })
    expect(fn).not.toHaveBeenCalled()
  })

  it('refuses a session near expiry, inside or outside the SDK refresh window, and sends no refresh', async () => {
    const fn = vi.fn(listCall)
    const auth = await verified()
    const expMs = (Math.floor(Date.now() / 1000) + 3600) * 1000
    // 60 s and 89 s left: inside auth-js's 90 s on-demand refresh window.
    // 100, 150 and 180 s left: outside it, but inside the call's own margin.
    for (const left of [60, 89, 100, 150, 180]) {
      expect(await auth.dispatch(fn, { nowMs: expMs - left * 1000 }), String(left)).toEqual({ ok: false, reason: 'needs_new_code' })
    }
    expect(fn).not.toHaveBeenCalled()
    expect(server.of(FN)).toEqual([])
    expect(refreshCalls()).toEqual([])
  })

  it('applies the margin exactly: refused at 180 s left, allowed just above', async () => {
    const auth = await verified()
    const exp = Math.floor(Date.now() / 1000) + 3600
    expect(await auth.dispatch(listCall, { nowMs: exp * 1000 - DISPATCH_EXPIRY_MARGIN_MS })).toEqual({ ok: false, reason: 'needs_new_code' })
    expect((await auth.dispatch(listCall, { nowMs: exp * 1000 - DISPATCH_EXPIRY_MARGIN_MS - 2_000 })).ok).toBe(true)
    expect(DISPATCH_EXPIRY_MARGIN_MS).toBeGreaterThan(90_000 + 30_000)
  })

  it('refuses when the verified session carried no expiry', async () => {
    const invoke = vi.fn()
    const user = userFor('a@example.com')
    const stub = {
      auth: {
        verifyOtp: async () => ({ data: { user, session: { access_token: 'x' } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
        signOut: async () => ({ error: null }),
      },
      functions: { invoke },
    }
    const auth = createCounterpartAuth({ makeClient: () => stub })
    expect((await auth.verify('a@example.com', '1')).reason).toBeNull()
    expect(await auth.dispatch(c => c.functions.invoke('x'))).toEqual({ ok: false, reason: 'needs_new_code' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('drops a result that lands after switchAccount, and retirement waits for the call before logout', async () => {
    const auth = await verified()
    const release = server.park('manage-entry-agent-credential')
    const pending = auth.dispatch(listCall)
    await flush()
    expect(server.of(FN)).toHaveLength(1)
    const switched = auth.switchAccount()
    await flush()
    // The call is still in flight: no logout yet.
    expect(server.of('/auth/v1/logout')).toEqual([])
    release()
    expect(await pending).toEqual({ ok: false, reason: 'superseded' })
    expect(await switched).toEqual({ signOutOk: true })
    expect(server.of('/auth/v1/logout')).toHaveLength(1)
    expect(server.of('/auth/v1/logout')[0].auth).toBe('Bearer at-1')
  })

  it('drops a result that lands after dispose', async () => {
    const auth = await verified()
    const release = server.park('manage-entry-agent-credential')
    const pending = auth.dispatch(listCall)
    await flush()
    const disposed = auth.dispose()
    release()
    expect(await pending).toEqual({ ok: false, reason: 'superseded' })
    await disposed
    expect(server.of('/auth/v1/logout')).toHaveLength(1)
  })

  it('turns a throwing fn into an error, and retirement does not wait on it afterwards', async () => {
    const auth = await verified()
    expect(await auth.dispatch(async () => { throw new Error('boom') })).toEqual({ ok: false, reason: 'error' })
    expect(await auth.switchAccount()).toEqual({ signOutOk: true })
  })

  it('a second form never sees the first form session on its calls', async () => {
    const one = await verified()
    const two = createCounterpartAuth({ makeClient })
    expect((await two.verify('b@example.com', '12345678')).reason).toBeNull()
    await one.dispatch(listCall)
    await two.dispatch(listCall)
    expect(server.of(FN).map(c => c.auth)).toEqual(['Bearer at-1', 'Bearer at-2'])
  })
})

// ── Codex T251 must-fixes 2 and 3 ───────────────────────────────────────────
describe('createCounterpartAuth dispatch: slot binding and registration order (T251)', () => {
  const FN = '/functions/v1/manage-entry-agent-credential'
  const listCall = client => client.functions.invoke('manage-entry-agent-credential', { body: { action: 'list' } })
  const verifiedAs = async (auth, email) => {
    expect((await auth.verify(email, '12345678')).reason).toBeNull()
  }

  it('binding names the verified slot, and is null without one', async () => {
    const auth = createCounterpartAuth({ makeClient })
    expect(auth.binding()).toBeNull()
    await verifiedAs(auth, 'a@example.com')
    const first = auth.binding()
    expect(first).toEqual({ userId: 'user-a@example.com', generation: expect.any(Number) })
    await auth.switchAccount()
    expect(auth.binding()).toBeNull()
    await verifiedAs(auth, 'a@example.com')
    // The same account verified again is a new slot with a new generation.
    expect(auth.binding().generation).not.toBe(first.generation)
    await auth.dispose()
    expect(auth.binding()).toBeNull()
  })

  it('refuses a call bound to another slot before sending, for another account or the same one verified again', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com')
    const bound = auth.binding()
    await auth.switchAccount()
    await verifiedAs(auth, 'b@example.com')
    const fn = vi.fn(listCall)
    expect(await auth.dispatch(fn, { expect: bound })).toEqual({ ok: false, reason: 'wrong_slot' })
    await auth.switchAccount()
    await verifiedAs(auth, 'a@example.com')
    expect(await auth.dispatch(fn, { expect: bound })).toEqual({ ok: false, reason: 'wrong_slot' })
    expect(fn).not.toHaveBeenCalled()
    expect(server.of(FN)).toEqual([])
    // Bound to the current slot, it runs on that slot's bearer.
    expect((await auth.dispatch(listCall, { expect: auth.binding() })).ok).toBe(true)
    expect(server.of(FN)[0].auth).toBe('Bearer at-3')
  })

  it('registers the call before fn runs: a switch fn makes synchronously still waits for its request', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com')
    const release = server.park('manage-entry-agent-credential')
    let switched = null
    const pending = auth.dispatch((client) => {
      const request = client.functions.invoke('manage-entry-agent-credential', { body: { action: 'list' } })
      switched = auth.switchAccount() // synchronous re-entry, after the request left
      return request
    })
    await flush()
    expect(server.of(FN)).toHaveLength(1)
    // Retirement waits for the registered call: no logout while it is in flight.
    expect(server.of('/auth/v1/logout')).toEqual([])
    release()
    expect(await pending).toEqual({ ok: false, reason: 'superseded' })
    await switched
    const order = server.calls.map(c => c.path).filter(p => p === FN || p === '/auth/v1/logout')
    expect(order).toEqual([FN, '/auth/v1/logout'])
  })

  it('does not run fn when the slot changed between the call and its start', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com')
    const fn = vi.fn(listCall)
    const pending = auth.dispatch(fn)
    const switched = auth.switchAccount() // before the registered op gets to run
    expect(await pending).toEqual({ ok: false, reason: 'superseded' })
    await switched
    expect(fn).not.toHaveBeenCalled()
    expect(server.of(FN)).toEqual([])
  })
})

// ── Codex T253 must-fixes 1 and 2 ───────────────────────────────────────────
describe('createCounterpartAuth: finite expiry, re-verify generation, start-time checks, slot events (T253)', () => {
  const FN = '/functions/v1/manage-entry-agent-credential'
  const listCall = client => client.functions.invoke('manage-entry-agent-credential', { body: { action: 'list' } })
  const verifiedAs = async (auth, email) => {
    expect((await auth.verify(email, '12345678')).reason).toBeNull()
  }
  const stubAuth = (expiresAt) => {
    const invoke = vi.fn()
    const user = userFor('a@example.com')
    const stub = {
      auth: {
        verifyOtp: async () => ({ data: { user, session: { expires_at: expiresAt } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
        signOut: async () => ({ error: null }),
      },
      functions: { invoke },
    }
    return { auth: createCounterpartAuth({ makeClient: () => stub }), invoke }
  }

  it('stores only a finite expiry: Infinity or a huge value is refused like a missing one', async () => {
    for (const expiresAt of [Infinity, 1e308, '9e999']) {
      const { auth, invoke } = stubAuth(expiresAt)
      expect((await auth.verify('a@example.com', '1')).reason).toBeNull()
      expect(await auth.dispatch(c => c.functions.invoke('x')), String(expiresAt)).toEqual({ ok: false, reason: 'needs_new_code' })
      expect(invoke).not.toHaveBeenCalled()
    }
  })

  it('a verify on a verified slot gives a new generation at once, and the old binding is refused', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com')
    const old = auth.binding()
    const pending = auth.verify('a@example.com', '12345678')
    // Synchronously at its start: no binding while the session is swapped.
    expect(auth.binding()).toBeNull()
    await pending
    expect(auth.binding().generation).not.toBe(old.generation)
    expect(await auth.dispatch(listCall, { expect: old })).toEqual({ ok: false, reason: 'wrong_slot' })
    expect(server.of(FN)).toEqual([])
  })

  it('re-checks at the callback start: a re-verify or the clock passing the margin in between means fn never runs', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com')
    const fn = vi.fn(listCall)
    // A re-verify starts after the entry checks, before the callback runs.
    const first = auth.dispatch(fn, { expect: auth.binding() })
    const reverify = auth.verify('a@example.com', '12345678')
    // The re-verify retired the slot (T255): the call's slot is gone.
    expect(await first).toEqual({ ok: false, reason: 'superseded' })
    await reverify
    // The clock moves past the margin between entry and start.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const second = auth.dispatch(fn, { expect: auth.binding() })
      vi.setSystemTime(Date.now() + 3600_000)
      expect(await second).toEqual({ ok: false, reason: 'needs_new_code' })
    } finally { vi.useRealTimers() }
    expect(fn).not.toHaveBeenCalled()
    expect(server.of(FN)).toEqual([])
  })

  it('tells subscribers synchronously on switch, dispose and a re-verify start, and stops after unsubscribe', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com')
    const events = []
    const unsubscribe = auth.subscribe(() => events.push(auth.binding()))
    auth.verify('a@example.com', '12345678') // not awaited: the event is synchronous
    expect(events).toEqual([null])
    await flush(); await flush()
    const switched = auth.switchAccount()
    expect(events).toEqual([null, null])
    await switched
    unsubscribe()
    await verifiedAs(auth, 'a@example.com')
    await auth.dispose()
    expect(events).toHaveLength(2)
  })
})

// ── Codex T255 must-fixes 1 and 2 ───────────────────────────────────────────
describe('createCounterpartAuth: a new session is a new client; one verify at a time (T255)', () => {
  const FN = '/functions/v1/manage-entry-agent-credential'
  const verifiedAs = async (auth, email) => {
    expect((await auth.verify(email, '12345678')).reason).toBeNull()
  }

  it('a call running while a re-verify completes never sends the new session bearer', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'a@example.com') // at-1
    let reverify = null
    const pending = auth.dispatch(async (client) => {
      // A re-verify on the same form starts and completes while this call
      // has not yet read its bearer.
      reverify = auth.verify('a@example.com', '12345678')
      expect((await reverify).reason).toBeNull() // at-2, on a new client
      return client.functions.invoke('manage-entry-agent-credential', { body: { action: 'list' } })
    })
    expect(await pending).toEqual({ ok: false, reason: 'superseded' })
    await flush(); await flush()
    const calls = server.of(FN)
    expect(calls).toHaveLength(1)
    expect(calls[0].auth).toBe('Bearer at-1')
    expect(calls.map(c => c.auth)).not.toContain('Bearer at-2')
    // The old session is logged out only after that call settled.
    const order = server.calls.map(c => `${c.path}:${c.auth}`).filter(x => x.startsWith(FN) || x.startsWith('/auth/v1/logout'))
    expect(order).toEqual([`${FN}:Bearer at-1`, '/auth/v1/logout:Bearer at-1'])
    // The new account works on its own bearer.
    expect((await auth.dispatch(c => c.functions.invoke('manage-entry-agent-credential', { body: { action: 'list' } }))).ok).toBe(true)
    expect(server.of(FN)[1].auth).toBe('Bearer at-2')
  })

  it('refuses a second verify while one is in flight on the slot, with no second request', async () => {
    const auth = createCounterpartAuth({ makeClient })
    const release = server.park('verify')
    const first = auth.verify('a@example.com', '12345678')
    await flush()
    expect(await auth.verify('b@example.com', '87654321')).toEqual({ user: null, reason: 'busy' })
    expect(server.of('/auth/v1/verify')).toHaveLength(1)
    release()
    expect((await first).reason).toBeNull()
    expect(auth.binding().userId).toBe('user-a@example.com')
  })

  it('starts no OTP when a listener disposes or switches synchronously during a re-verify', async () => {
    let auth = null
    let armed = false
    const clients = vi.fn(makeClient)
    auth = createCounterpartAuth({ makeClient: clients, onAccount: (a) => { if (armed && a.status === 'none') auth.dispose() } })
    await verifiedAs(auth, 'a@example.com')
    const verifies = server.of('/auth/v1/verify').length
    armed = true
    expect(await auth.verify('a@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    expect(server.of('/auth/v1/verify')).toHaveLength(verifies)
    // No new client is even built for a form disposed during the notify.
    expect(clients).toHaveBeenCalledTimes(1)

    const other = createCounterpartAuth({ makeClient })
    await verifiedAs(other, 'b@example.com')
    const before = server.of('/auth/v1/verify').length
    const unsubscribe = other.subscribe(() => { other.dispose() })
    expect(await other.verify('b@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    unsubscribe()
    expect(server.of('/auth/v1/verify')).toHaveLength(before)
  })

  it('an SDK call whose slot is retired before it starts never starts', async () => {
    const auth = createCounterpartAuth({ makeClient })
    const pending = auth.requestCode('a@example.com')
    // The send is registered but has not started: a switch retires the slot.
    auth.switchAccount()
    expect(await pending).toEqual({ ok: false, reason: 'superseded' })
    expect(server.of('/auth/v1/otp')).toEqual([])
  })
})

// ── Codex T257: a switch inside a notify cancels the verify ─────────────────
describe('createCounterpartAuth: switchAccount inside a verify notify (T257)', () => {
  const verifiedAs = async (auth, email) => {
    expect((await auth.verify(email, '12345678')).reason).toBeNull()
  }

  it('a real switchAccount from onAccount(none) during a re-verify: superseded, no request, no new client', async () => {
    let auth = null
    let armed = false
    const clients = vi.fn(makeClient)
    auth = createCounterpartAuth({
      makeClient: clients,
      onAccount: (a) => { if (armed && a.status === 'none') { armed = false; auth.switchAccount() } },
    })
    await verifiedAs(auth, 'a@example.com')
    const verifies = server.of('/auth/v1/verify').length
    armed = true
    expect(await auth.verify('a@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    await flush()
    expect(server.of('/auth/v1/verify')).toHaveLength(verifies)
    expect(clients).toHaveBeenCalledTimes(1)
    expect(auth.binding()).toBeNull()
    // The form still works afterwards: a fresh verify succeeds on a new client.
    await verifiedAs(auth, 'a@example.com')
  })

  it('a real switchAccount from a subscriber during a re-verify: superseded, no request', async () => {
    const auth = createCounterpartAuth({ makeClient })
    await verifiedAs(auth, 'b@example.com')
    const verifies = server.of('/auth/v1/verify').length
    const unsubscribe = auth.subscribe(() => { unsubscribe(); auth.switchAccount() })
    expect(await auth.verify('b@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    await flush()
    expect(server.of('/auth/v1/verify')).toHaveLength(verifies)
  })

  it('a switchAccount from the success notify: no stale success is returned', async () => {
    let auth = null
    let armed = true
    auth = createCounterpartAuth({
      makeClient,
      onAccount: (a) => { if (armed && a.status === 'verified') { armed = false; auth.switchAccount() } },
    })
    expect(await auth.verify('a@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    expect(auth.binding()).toBeNull()
    expect(auth.account.status).toBe('none')
  })

  it('a dispose from the success notify: no stale success either', async () => {
    let auth = null
    auth = createCounterpartAuth({
      makeClient,
      onAccount: (a) => { if (a.status === 'verified') auth.dispose() },
    })
    expect(await auth.verify('a@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
  })

  // Codex T258: the switch runs after verifyOn's own check, before verify resolves.
  it('a switchAccount the success notify schedules in a microtask: no stale success', async () => {
    let auth = null
    let armed = true
    auth = createCounterpartAuth({
      makeClient,
      onAccount: (a) => {
        if (armed && a.status === 'verified') { armed = false; queueMicrotask(() => auth.switchAccount()) }
      },
    })
    expect(await auth.verify('a@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    expect(auth.binding()).toBeNull()
    expect(auth.account.status).toBe('none')
  })

  it('a dispose the success notify schedules in a microtask: no stale success', async () => {
    let auth = null
    auth = createCounterpartAuth({
      makeClient,
      onAccount: (a) => { if (a.status === 'verified') queueMicrotask(() => auth.dispose()) },
    })
    expect(await auth.verify('a@example.com', '12345678')).toEqual({ user: null, reason: 'superseded' })
    expect(auth.binding()).toBeNull()
  })
})
