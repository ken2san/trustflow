import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => {
  const s = { handler: null, gate: '', user: null, result: null, calls: [] }
  globalThis.Deno = { serve: fn => { s.handler = fn }, env: { get: key => key === 'ENTRY_CREDENTIAL_ISSUANCE' ? s.gate : 'http://fake.invalid' } }
  return s
})
vi.mock('https://esm.sh/@supabase/supabase-js@2.99.1', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: state.user }, error: null }) },
    rpc: async (name, args) => { state.calls.push({ name, args }); return state.result },
  }),
}))
const owner = '11111111-1111-4111-8111-111111111111'
const deal = '22222222-2222-4222-8222-222222222222'
const grant = '33333333-3333-4333-8333-333333333333'
const request = (body, token = 'session') => state.handler(new Request('http://fake.invalid', {
  method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}))
const inDays = n => new Date(Date.now() + n * 86_400_000).toISOString()
const issue = () => ({ action: 'issue', contract_id: deal, issuer_kind: 'owner_account', scopes: ['read'], expires_at: inDays(7) })
beforeAll(async () => { await import('../../supabase/functions/manage-entry-agent-credential/index.ts') })
beforeEach(() => { state.gate = ''; state.user = { id: owner, is_anonymous: false }; state.result = { data: { status: 'issued', id: grant }, error: null }; state.calls = [] })
describe('credential issuance and revocation boundary', () => {
  it('refuses issuance with the gate off before authentication or database access', async () => {
    for (const gate of [undefined, '', 'ON', 'true', '1', ' on', 'on ']) {
      state.gate = gate
      const res = await request(issue()); expect(res.status).toBe(503); expect(state.calls).toEqual([])
    }
  })
  it('issues one secret only after the server RPC accepts, never passing the secret to it', async () => {
    state.gate = 'on'
    const res = await request(issue()); const body = await res.json()
    expect(res.status).toBe(201); expect(body.secret).toMatch(/^[0-9a-f]{64}$/)
    expect(state.calls[0].args.p_issuer_id).toBe(owner)
    expect(state.calls[0].args.p_secret_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(state.calls)).not.toContain(body.secret)
  })
  it('never returns a secret when the database rejects issuance', async () => {
    state.gate = 'on'; state.result = { data: { status: 'not_authorized' }, error: null }
    const res = await request(issue()); expect(res.status).toBe(403); expect(await res.text()).not.toContain('secret')
  })
  it('rejects anonymous accounts and does not call a database function', async () => {
    state.gate = 'on'; state.user = { id: owner, is_anonymous: true }
    expect((await request(issue())).status).toBe(403); expect(state.calls).toEqual([])
  })
  it('allows issuer-authenticated revocation with issuance disabled', async () => {
    state.result = { data: { status: 'revoked' }, error: null }
    const res = await request({ action: 'revoke', contract_id: deal, id: grant })
    expect(res.status).toBe(200); expect(state.calls[0]).toEqual({ name: 'revoke_entry_agent_credential', args: { p_contract_id: deal, p_id: grant, p_issuer_id: owner } })
  })
  it('lists only through the issuer-bound bounded RPC even while issuance is disabled', async () => {
    state.result = { data: { grants: [{ id: grant, scopes: ['read'] }], live_count: 1, live_omitted: 0, inactive_omitted: 0 }, error: null }
    const res = await request({ action: 'list', contract_id: deal })
    expect(res.status).toBe(200)
    expect(state.calls[0]).toEqual({ name: 'list_entry_agent_credentials_bounded', args: { p_contract_id: deal, p_issuer_id: owner } })
    expect(await res.json()).toEqual({ grants: [{ id: grant, scopes: ['read'] }], live_count: 1, inactive_omitted: 0 })
  })
  it('rejects malformed and unknown scope inputs before issuance', async () => {
    state.gate = 'on'
    for (const scopes of [[], ['manage'], ['read', 'read'], ['accept']]) {
      expect((await request({ ...issue(), scopes })).status).toBe(400)
    }
    expect(state.calls).toEqual([])
  })
  it('refuses expiries that are past, beyond 30 days or not a strict instant, before the database', async () => {
    state.gate = 'on'
    for (const expires_at of [inDays(-1), inDays(30.01), '9999-12-31T00:00:00Z',
      inDays(7).slice(0, 10), inDays(7).replace('Z', ''), 'tomorrow', '', Date.now() + 86_400_000, null, undefined]) {
      expect((await request({ ...issue(), expires_at })).status).toBe(400)
    }
    expect(state.calls).toEqual([])
  })
  it('refuses a calendar-impossible date inside the window instead of letting it roll over', async () => {
    state.gate = 'on'
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-02-10T00:00:00Z'))
    try {
      for (const expires_at of ['2027-02-29T00:00:00Z', '2027-02-30T00:00:00Z', '2027-02-20T24:00:00Z', '2027-02-20T12:60:00Z']) {
        expect((await request({ ...issue(), expires_at })).status).toBe(400)
      }
      expect(state.calls).toEqual([])
      expect((await request({ ...issue(), expires_at: '2027-02-28T00:00:00Z' })).status).toBe(201)
    } finally { vi.useRealTimers() }
  })
  it('passes the expiry to the database as canonical UTC, offset forms included', async () => {
    state.gate = 'on'
    const at = new Date(Date.now() + 2 * 86_400_000); at.setUTCMilliseconds(0)
    const offset = new Date(at.getTime() + 9 * 3_600_000).toISOString().replace('.000Z', '+09:00')
    expect((await request({ ...issue(), expires_at: offset })).status).toBe(201)
    expect(state.calls[0].args.p_expires_at).toBe(at.toISOString())
  })
})

const listResult = over => ({ data: { grants: [{ id: grant }], live_count: 1, live_omitted: 0, inactive_omitted: 0, ...over }, error: null })
const list = () => request({ action: 'list', contract_id: deal })
const limit = (kind, retry_at) => ({ data: { status: 'limit', kind, retry_at }, error: null })
describe('bounded list and issue limits (B3)', () => {
  it('passes inactive omissions through as a normal list', async () => {
    state.result = listResult({ inactive_omitted: 3 })
    const res = await list()
    expect(res.status).toBe(200); expect(await res.json()).toEqual({ grants: [{ id: grant }], live_count: 1, inactive_omitted: 3 })
  })
  it('refuses a list that leaves out live grants instead of answering with part of it', async () => {
    state.result = listResult({ live_count: 51, live_omitted: 1 })
    const res = await list(); const text = await res.text()
    expect(res.status).toBe(500); expect(JSON.parse(text)).toEqual({ error: 'list_incomplete' }); expect(text).not.toContain(grant)
  })
  it('treats a malformed bounded result or an RPC error as list_failed', async () => {
    const bad = [
      { data: null, error: null }, { data: [{ id: grant }], error: null }, { data: 'x', error: null },
      listResult({ grants: null }), listResult({ grants: [null] }), listResult({ grants: [[grant]] }),
      listResult({ live_count: undefined }), listResult({ live_omitted: -1 }), listResult({ inactive_omitted: 1.5 }),
      listResult({ live_count: '1' }), { data: null, error: { message: 'boom' } },
    ]
    for (const result of bad) {
      state.result = result
      const res = await list(); expect(res.status).toBe(500); expect(await res.json()).toEqual({ error: 'list_failed' })
    }
  })
  describe('with a fixed clock', () => {
    beforeEach(() => { state.gate = 'on'; vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2027-03-01T12:00:00Z')) })
    afterEach(() => { vi.useRealTimers() })
    it('answers a window limit with 429, retry_at verbatim and a rounded-up Retry-After, never a secret', async () => {
      const retryAt = '2027-03-01T12:00:10.000001+00:00'
      state.result = limit('window', retryAt)
      const res = await request(issue()); const text = await res.text()
      expect(res.status).toBe(429)
      expect(JSON.parse(text)).toEqual({ error: 'issue_limit', kind: 'window', retry_at: retryAt })
      expect(res.headers.get('Retry-After')).toBe('11')
      expect(text).not.toContain('secret'); expect(text).not.toContain(state.calls[0].args.p_secret_hash)
      state.result = limit('window', '2027-03-01T12:00:10Z')
      expect((await request(issue())).headers.get('Retry-After')).toBe('10')
    })
    it('clamps Retry-After to 1 second once retry_at has passed, still passing the instant on', async () => {
      state.result = limit('window', '2027-03-01T11:59:00Z')
      const res = await request(issue())
      expect(res.status).toBe(429); expect(res.headers.get('Retry-After')).toBe('1')
      expect((await res.json()).retry_at).toBe('2027-03-01T11:59:00Z')
    })
    it('answers a live limit with 429 and no Retry-After', async () => {
      state.result = limit('live', null)
      const res = await request(issue())
      expect(res.status).toBe(429); expect(res.headers.get('Retry-After')).toBeNull()
      expect(await res.json()).toEqual({ error: 'issue_limit', kind: 'live', retry_at: null })
    })
    it('treats a limit outside the contract as an unknown outcome', async () => {
      for (const result of [
        limit('daily', null), limit('window', null), limit('window', '2027-02-30T00:00:00Z'), limit('window', 'soon'),
        limit('window', '2027-03-01 12:00:10+00'), limit('window', 1_800_000_000_000), limit('live', '2027-03-01T12:00:10Z'),
        limit('live', undefined), limit(undefined, null),
      ]) {
        state.result = result
        const res = await request(issue())
        expect(res.status).toBe(500); expect(await res.json()).toEqual({ error: 'issue_failed' }); expect(res.headers.get('Retry-After')).toBeNull()
      }
    })
  })
  it('reports any status outside the RPC contract as issue_failed, not a refusal', async () => {
    state.gate = 'on'
    for (const data of [{ status: 'weird' }, {}, { status: undefined }, null, 'issued']) {
      state.result = { data, error: null }
      const res = await request(issue()); const text = await res.text()
      expect(res.status).toBe(500); expect(JSON.parse(text)).toEqual({ error: 'issue_failed' }); expect(text).not.toContain('secret')
    }
  })
  it('keeps 503 for the gate alone: no mocked database outcome produces it', async () => {
    state.gate = 'on'
    const outcomes = [
      { data: { status: 'issued', id: grant }, error: null }, { data: { status: 'invalid_grant' }, error: null },
      { data: { status: 'not_authorized' }, error: null }, limit('live', null), limit('window', inDays(1)),
      { data: { status: 'weird' }, error: null }, { data: null, error: { message: 'boom' } },
    ]
    for (const result of outcomes) {
      state.result = result
      expect((await request(issue())).status).not.toBe(503)
    }
    for (const result of [listResult({}), listResult({ live_omitted: 2 }), { data: null, error: { message: 'boom' } }]) {
      state.result = result
      expect((await list()).status).not.toBe(503)
    }
  })
})
