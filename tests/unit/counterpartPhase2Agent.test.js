import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CORRELATION_7A, CORRELATION_7B, EXPIRY_MARGIN_MS, NO_STORE, RECEIPT_FILE, isOwnEvent, keys, parseMode, runPhase2a, runPhase2b,
} from '../../scripts/agents/counterpart-phase2-agent.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

const RUN = 'r13-01'
const CONTRACT = '33333333-3333-4333-8333-333333333333'
const PUB = 'sb_publishable_offline_r13_key'
const ACCEPT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const POST_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3'
const SHORT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4'
const SECRET = { [ACCEPT_ID]: 'a1'.repeat(32), [POST_ID]: 'c3'.repeat(32), [SHORT_ID]: 'd4'.repeat(32) }
const token = id => `${id}.${SECRET[id]}`
const T0 = Date.parse('2026-12-06T16:00:00.000Z')
const SHORT_EXPIRES = T0 + 65_000

let dir
const writePrivate = (p, v) => { writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 }); chmodSync(p, 0o600) }
const readJson = f => JSON.parse(readFileSync(path.join(dir, f), 'utf8'))

function writeChannel({ short = false } = {}) {
  writePrivate(path.join(dir, 'grant-post'), `${token(POST_ID)}\n`)
  writePrivate(path.join(dir, 'grant-accept-ref'), `${token(ACCEPT_ID)}\n`)
  const cfg = { run: RUN, contract_id: CONTRACT, publishable_key: PUB, grant_post_id: POST_ID,
    grant_post_expires_at: new Date(T0 + 3_600_000).toISOString(), grant_accept_ref_id: ACCEPT_ID }
  if (short) {
    writePrivate(path.join(dir, 'grant-short'), `${token(SHORT_ID)}\n`)
    Object.assign(cfg, { grant_short_id: SHORT_ID, grant_short_expires_at: new Date(SHORT_EXPIRES).toISOString() })
  }
  writePrivate(path.join(dir, 'phase2.json'), cfg)
}

/** A fake E2E: the reviewed routes' answers for the three grants, with a clock. */
function fakeServer({ override = null } = {}) {
  const clock = { now: T0 }
  const calls = []
  const byKey = new Map()
  const events = [
    { id: 'eeeeeeee-0000-4000-8000-000000000001', contract_id: CONTRACT, type: 'dod.consent_recorded', hash_version: 5 },
    { id: 'eeeeeeee-0000-4000-8000-000000000002', contract_id: CONTRACT, type: 'performance.asserted', hash_version: 5 },
  ]
  let n = 3
  const refuse = { status: 403, error: 'delegation_refused', json: { error: 'delegation_refused' }, cacheControl: NO_STORE }
  const request = async req => {
    calls.push(req)
    const o = override?.(req, calls.length)
    if (o) return o
    const id = req.grantHeader.split('.')[0]
    const mixed = req.extra?.some(([k]) => k === 'Authorization')
    if (mixed || id === ACCEPT_ID) return refuse
    if (id === SHORT_ID && clock.now >= SHORT_EXPIRES) return refuse
    if (req.fn === 'delegated-counterpart-read') {
      return { status: 200, error: 'none', cacheControl: NO_STORE, json: { events: [...events], receipt: { acts: events.map(e => ({ id: e.id })) } } }
    }
    const { type, payload, idempotency_key: key } = req.body
    const allowed = (id === POST_ID && type === 'performance.accepted') || (id === SHORT_ID && type === 'payment.reported')
    if (!allowed) return refuse
    const prior = byKey.get(key)
    if (prior) {
      if (JSON.stringify(prior.payload) !== JSON.stringify(payload)) return { status: 409, error: 'idempotency_key_in_use', json: { error: 'idempotency_key_in_use' } }
      return { status: 200, error: 'none', json: { event: prior.event, deduplicated: true } }
    }
    const event = { id: `eeeeeeee-0000-4000-8000-00000000000${n++}`, contract_id: CONTRACT, type, hash_version: 5,
      issuer_kind: 'counterpart_account', credential_id: id, idempotency_key: key }
    events.push(event)
    byKey.set(key, { payload, event })
    return { status: 201, error: 'none', json: { event, deduplicated: false } }
  }
  return { clock, calls, events, client: { request }, now: () => clock.now }
}

beforeEach(() => {
  dir = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-r13-p2-'))), 'cp-post')
  mkdirSync(dir, { mode: 0o700 })
  chmodSync(dir, 0o700)
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(path.dirname(dir), { recursive: true, force: true })
})

describe('counterpart phase 2 agent — Row 7a', () => {
  it('runs OD-2 B, read, mixed, wrong-party and keyed append/replay/conflict in order, with a write-ahead UA marker', async () => {
    writeChannel()
    const s = fakeServer()
    expect(await runPhase2a({ dir, env: {}, client: s.client, now: s.now })).toEqual([])
    const k = keys(RUN)
    expect(s.calls.map(c => [c.fn, c.grantHeader.split('.')[0], c.body.type ?? null, c.body.idempotency_key ?? null, c.extra.some(([h]) => h === 'Authorization')])).toEqual([
      ['delegated-counterpart-read', ACCEPT_ID, null, null, false],
      ['log-event', ACCEPT_ID, 'performance.accepted', k.od2b, false],
      ['delegated-counterpart-read', POST_ID, null, null, false],
      ['delegated-counterpart-read', POST_ID, null, null, true],
      ['log-event', POST_ID, 'performance.accepted', k.mixed, true],
      ['log-event', POST_ID, 'performance.asserted', k.wrongParty, false],
      ['log-event', POST_ID, 'performance.accepted', k.accepted, false],
      ['log-event', POST_ID, 'performance.accepted', k.accepted, false],
      ['log-event', POST_ID, 'performance.accepted', k.accepted, false],
    ])
    const corr = readJson(CORRELATION_7A)
    expect(statSync(path.join(dir, CORRELATION_7A)).mode & 0o7777).toBe(0o600)
    expect(corr).toMatchObject({ run: RUN, contract_id: CONTRACT, grant_ids: [ACCEPT_ID, POST_ID], started_at: new Date(T0).toISOString(),
      finished_at: new Date(T0).toISOString(), event_id: 'eeeeeeee-0000-4000-8000-000000000003', routes: ['delegated-counterpart-read', 'log-event'] })
    expect(corr.canary_user_agent).toMatch(/^trustflow-r13-7a\/[0-9a-f]{32}$/)
    expect(s.calls.every(c => c.extra.some(([h, v]) => h === 'User-Agent' && v === corr.canary_user_agent))).toBe(true)
    expect(s.calls.every(c => c.pub === PUB)).toBe(true)
    for (const sec of Object.values(SECRET)) expect(readFileSync(path.join(dir, CORRELATION_7A), 'utf8')).not.toContain(sec)
  })

  it('stops at the first failed check: an OD-2 B read that is not refused sends nothing else', async () => {
    writeChannel()
    const s = fakeServer({ override: (_req, n) => (n === 1 ? { status: 200, error: 'none', json: {}, cacheControl: NO_STORE } : null) })
    expect(await runPhase2a({ dir, env: {}, client: s.client, now: s.now })).toHaveLength(1)
    expect(s.calls).toHaveLength(1)
    expect(readJson(CORRELATION_7A).finished_at).toBeNull()
  })

  it('fails on a cacheable read, a replay with another event id, or a 503', async () => {
    writeChannel()
    const s = fakeServer({ override: (req, n) => (n === 3 ? { status: 200, error: 'none', json: {}, cacheControl: 'public, max-age=60' } : null) })
    expect(await runPhase2a({ dir, env: {}, client: s.client, now: s.now })).toEqual(['the post-accept grant reads the deal, private and uncached'])

    rmSync(path.join(dir, CORRELATION_7A))
    const t = fakeServer({ override: (req, n) => (n === 8 ? { status: 200, error: 'none', json: { deduplicated: true, event: { id: 'eeeeeeee-0000-4000-8000-0000000000ff' } } } : null) })
    expect(await runPhase2a({ dir, env: {}, client: t.client, now: t.now })).toEqual(['the same request again is a replay of the same event'])
    expect(t.calls).toHaveLength(8)

    rmSync(path.join(dir, CORRELATION_7A))
    const u = fakeServer({ override: () => ({ status: 503, error: 'delegated_counterpart_read_unavailable', json: {} }) })
    expect(await runPhase2a({ dir, env: {}, client: u.client, now: u.now })).toHaveLength(1)
  })

  it('refuses a credential-carrying environment, a repeat, and mismatched grant files', async () => {
    writeChannel()
    const s = fakeServer()
    await expect(runPhase2a({ dir, env: { SUPABASE_SERVICE_ROLE_KEY: 'x' }, client: s.client })).rejects.toThrow(/SUPABASE_SERVICE_ROLE_KEY/)
    await runPhase2a({ dir, env: {}, client: s.client, now: s.now })
    await expect(runPhase2a({ dir, env: {}, client: s.client, now: s.now })).rejects.toThrow(/runs once/)
    writePrivate(path.join(dir, 'grant-post'), `${token(ACCEPT_ID)}\n`)
    await expect(runPhase2a({ dir, env: {}, client: s.client })).rejects.toThrow(/different grants/)
  })

  it('accepts only an event of this grant, type and key', () => {
    const ev = { id: 'eeeeeeee-0000-4000-8000-000000000003', contract_id: CONTRACT, type: 'performance.accepted', hash_version: 5,
      issuer_kind: 'counterpart_account', credential_id: POST_ID, idempotency_key: 'k' }
    const want = { contractId: CONTRACT, grantId: POST_ID, type: 'performance.accepted', key: 'k' }
    expect(isOwnEvent({ event: ev }, want)).toBe(true)
    for (const bad of [{ credential_id: ACCEPT_ID }, { hash_version: 4 }, { issuer_kind: 'owner_account' }, { idempotency_key: 'other' }]) {
      expect(isOwnEvent({ event: { ...ev, ...bad } }, want)).toBe(false)
    }
  })
})

describe('counterpart phase 2 agent — Row 7b (--short-expiry)', () => {
  async function after7a(s) {
    writeChannel({ short: true })
    expect(await runPhase2a({ dir, env: {}, client: s.client, now: s.now })).toEqual([])
    s.calls.length = 0
  }

  it('appends and replays before expiry, saves the 4-event receipt, waits, then sees uniform 403s', async () => {
    const s = fakeServer()
    await after7a(s)
    const before7a = readFileSync(path.join(dir, CORRELATION_7A), 'utf8')
    s.clock.now = T0 + 10_000
    const waits = []
    const failures = await runPhase2b({ dir, env: {}, client: s.client, now: s.now, wait: async ms => { waits.push(ms); s.clock.now += ms } })
    expect(failures).toEqual([])
    expect(waits).toEqual([SHORT_EXPIRES + EXPIRY_MARGIN_MS - (T0 + 10_000)])
    const k = keys(RUN)
    expect(s.calls.map(c => [c.fn, c.grantHeader.split('.')[0], c.body.idempotency_key ?? null])).toEqual([
      ['log-event', SHORT_ID, k.shortPay], ['log-event', SHORT_ID, k.shortPay], ['delegated-counterpart-read', POST_ID, null],
      ['delegated-counterpart-read', SHORT_ID, null], ['log-event', SHORT_ID, k.shortPay], ['log-event', SHORT_ID, k.shortFresh],
    ])
    expect(s.calls[1].body).toEqual(s.calls[4].body)
    const receipt = path.join(dir, RECEIPT_FILE)
    expect(statSync(receipt).mode & 0o7777).toBe(0o600)
    expect(JSON.parse(readFileSync(receipt, 'utf8')).acts).toHaveLength(4)
    const c7b = readJson(CORRELATION_7B)
    expect(c7b).toEqual({ run: RUN, contract_id: CONTRACT, grant_ids: [POST_ID, SHORT_ID], started_at: new Date(T0 + 10_000).toISOString(),
      finished_at: new Date(SHORT_EXPIRES + EXPIRY_MARGIN_MS).toISOString(), user_agent: c7b.user_agent, event_id: 'eeeeeeee-0000-4000-8000-000000000004',
      routes: ['delegated-counterpart-read', 'log-event'] })
    expect(c7b.user_agent).toMatch(/^trustflow-r13-7b\/[0-9a-f]{32}$/)
    expect(c7b.user_agent).not.toBe(readJson(CORRELATION_7A).canary_user_agent)
    expect(s.calls.every(c => c.extra.some(([h, v]) => h === 'User-Agent' && v === c7b.user_agent))).toBe(true)
    expect(readFileSync(path.join(dir, CORRELATION_7A), 'utf8')).toBe(before7a)
  })

  it('refuses to start without a finished 7a, or too close to expiry', async () => {
    writeChannel({ short: true })
    const s = fakeServer()
    await expect(runPhase2b({ dir, env: {}, client: s.client, now: s.now })).rejects.toThrow(/7a-correlation|Row 7a/)
    await after7a(s)
    s.clock.now = SHORT_EXPIRES - 10_000
    await expect(runPhase2b({ dir, env: {}, client: s.client, now: s.now })).rejects.toThrow(/too close to expiry/)
    expect(s.calls).toHaveLength(0)
  })

  it('fails when the expired grant can still replay its keyed append', async () => {
    const s = fakeServer({ override: (req, n) => (n === 5 && req.grantHeader.startsWith(SHORT_ID) ? { status: 200, error: 'none', json: { deduplicated: true } } : null) })
    await after7a(s)
    s.clock.now = T0 + 10_000
    const failures = await runPhase2b({ dir, env: {}, client: s.client, now: s.now, wait: async ms => { s.clock.now += ms } })
    expect(failures).toEqual(['the expired short grant cannot replay its own keyed append'])
    expect(readJson(CORRELATION_7B).finished_at).toBeNull()
  })

  it('fails when the final read does not hold all four v5 events', async () => {
    const s = fakeServer({ override: req => (req.fn === 'delegated-counterpart-read' && req.grantHeader.startsWith(POST_ID) && req.extra.some(([, v]) => String(v).startsWith('trustflow-r13-7b/'))
      ? { status: 200, error: 'none', json: { events: [], receipt: { acts: [] } } } : null) })
    await after7a(s)
    s.clock.now = T0 + 10_000
    const failures = await runPhase2b({ dir, env: {}, client: s.client, now: s.now, wait: async () => {} })
    expect(failures).toEqual(['the post-accept grant reads all four v5 events and a receipt'])
    expect(existsSync(path.join(dir, RECEIPT_FILE))).toBe(false)
  })
})

describe('parseMode', () => {
  it('takes no arguments or exactly --short-expiry', () => {
    expect(parseMode([])).toBe('7a')
    expect(parseMode(['--short-expiry'])).toBe('7b')
    for (const bad of [['--short'], ['--short-expiry', 'x'], ['7b']]) expect(() => parseMode(bad)).toThrow(ClientError)
  })
})
