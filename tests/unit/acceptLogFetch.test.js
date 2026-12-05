import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fetchSources, queriesFor, takeToken, countFrom, ROW_LIMIT, TOKEN_ENV } from '../../scripts/agents/accept-log-fetch.mjs'
import { assembleBundle } from '../../scripts/agents/accept-log-intake.mjs'
import { auditAcceptLogs, ROUTE_PATH, REQUIRED_LOG_SOURCES } from '../../scripts/agents/accept-log-audit.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// The hosted log fetch, offline: fetch is mocked, every value is invented.
// Nothing leaves the process.

const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const EID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const TOKEN = 'sbp_invented0123456789abcdef0123456789abcdef'
const STARTED = '2026-12-05T12:59:57.000Z'
const SENT = '2026-12-05T13:00:00.000Z'
const DONE = '2026-12-05T13:00:02.000Z'
const WIN_FROM = '2026-12-05T12:59:52.000Z'
const WIN_TO = '2026-12-05T13:01:02.000Z'
const NOW = Date.parse('2026-12-05T13:05:00.000Z')

// Invented ClickHouse-shaped rows, as the aliased `select *` would return them.
const hostedRows = {
  edge_logs: [{ id: 'e1', timestamp: '2026-12-05 12:59:58.100000', source: 'edge_logs', event_message: 'POST | 200', pathname: '/functions/v1/validate-invite-token', status_code: 200, execution_id: null, function_id: null, log_attributes: { 'request.path': '/functions/v1/validate-invite-token' } }],
  function_edge_logs: [{ id: 'f1', timestamp: '2026-12-05 13:00:01.200000', source: 'function_edge_logs', event_message: 'POST | 201', pathname: ROUTE_PATH, status_code: 201, execution_id: 'exec-invented-0001', function_id: 'fn-invented-0001', log_attributes: { 'request.path': ROUTE_PATH, 'response.status_code': '201' } }],
  function_logs: [{ id: 'g1', timestamp: '2026-12-05 13:00:01.300000', source: 'function_logs', event_message: 'booted', pathname: null, status_code: null, execution_id: 'exec-invented-0001', function_id: 'fn-invented-0001', log_attributes: {} }],
  postgres_logs: [{ id: 'p1', timestamp: '2026-12-05 13:00:01.400000', source: 'postgres_logs', event_message: 'statement ok', pathname: null, status_code: null, execution_id: null, function_id: null, log_attributes: {} }],
}

/** A mock of the logs endpoint: answers by the `source = '...'` in the SQL. */
function mockApi(over = {}) {
  const calls = []
  const fetchImpl = async (href, init) => {
    const url = new URL(href)
    const sql = url.searchParams.get('sql')
    const source = /where source = '([a-z_]+)'/.exec(sql)?.[1]
    const kind = sql.startsWith('select count(*)') ? 'count' : 'rows'
    calls.push({ url, init, sql, source, kind })
    if (over[`${source}:${kind}`]) return over[`${source}:${kind}`]()
    const rows = hostedRows[source]
    const body = kind === 'count' ? { result: [{ total_count: String(rows.length) }] } : { result: rows }
    return { status: 200, text: async () => JSON.stringify(body) }
  }
  return { calls, fetchImpl }
}
const reply = (status, body) => () => ({ status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) })

let dir, out
const writePrivate = (file, content) => { writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); chmodSync(file, 0o600) }
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-log-fetch-')))
  chmodSync(dir, 0o700)
  writePrivate(path.join(dir, 'grant'), `${GID}.${'a9'.repeat(32)}\n`)
  writePrivate(path.join(dir, 'accept.json'), { run: 'r11-6-test', grant_id: GID, invite_token: INVITE, publishable_key: 'sb_publishable_invented' })
  writePrivate(path.join(dir, 'normal-accept.json'), { mode: 'normal-only', run: 'r11-6-test', grant_id: GID, contract_id: CID, event_id: EID,
    outcome: 'accepted', started_at: STARTED, accept_sent_at: SENT, finished_at: DONE })
  writePrivate(path.join(dir, 'privacy.json'), { counterpart_address: 'invented@example.test' })
  out = []
  vi.spyOn(console, 'log').mockImplementation(l => out.push(String(l)))
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

const run = (fetchImpl, opts = {}) => fetchSources({ dir, token: TOKEN, fetchImpl, now: () => NOW, ...opts })
const capture = source => JSON.parse(readFileSync(path.join(dir, 'capture', `${source}.json`), 'utf8'))
const everything = () => {
  const files = readdirSync(path.join(dir, 'capture')).map(n => readFileSync(path.join(dir, 'capture', n), 'utf8'))
  return files.join('\n') + out.join('\n')
}

describe('hosted log fetch (mocked HTTP, offline)', () => {
  it('makes exactly one rows query and one count query per source, filtered only by source, over the run window', async () => {
    const { calls, fetchImpl } = mockApi()
    const results = await run(fetchImpl)
    expect(results.map(r => r.label)).toEqual(['ok', 'ok', 'ok', 'ok'])
    expect(calls).toHaveLength(8)
    for (const [i, source] of REQUIRED_LOG_SOURCES.entries()) {
      const [rows, count] = calls.slice(i * 2, i * 2 + 2)
      expect([rows.kind, count.kind, rows.source, count.source]).toEqual(['rows', 'count', source, source])
      expect(rows.sql).toBe(queriesFor(source).rows)
      expect(count.sql).toBe(queriesFor(source).count)
    }
    for (const c of calls) {
      expect(c.url.origin).toBe('https://api.supabase.com')
      expect(c.url.pathname).toBe('/v1/projects/yqjtawffpesplqyurlpj/analytics/endpoints/logs')
      expect([...c.url.searchParams.keys()].sort()).toEqual(['iso_timestamp_end', 'iso_timestamp_start', 'sql'])
      expect(c.url.searchParams.get('iso_timestamp_start')).toBe(WIN_FROM)
      expect(c.url.searchParams.get('iso_timestamp_end')).toBe(WIN_TO)
      expect(c.url.href).not.toContain(TOKEN)
      expect(c.init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      expect(c.init.redirect).toBe('error')
      // The only WHERE condition is the source.
      expect(c.sql.split(' where ')[1].split(/ order by | limit |$/)[0]).toBe(`source = '${c.source}'`)
    }
    expect(calls.filter(c => c.kind === 'rows').every(c => c.sql.endsWith(`limit ${ROW_LIMIT}`))).toBe(true)
  })

  it('writes 0600 capture containers with count-query completeness, in a 0700 dir, without the token', async () => {
    await run(mockApi().fetchImpl)
    expect(statSync(path.join(dir, 'capture')).mode & 0o7777).toBe(0o700)
    for (const s of REQUIRED_LOG_SOURCES) {
      expect(statSync(path.join(dir, 'capture', `${s}.json`)).mode & 0o7777).toBe(0o600)
      expect(capture(s)).toMatchObject({ source: s, status: 'ok', project_ref: 'yqjtawffpesplqyurlpj', window_from: WIN_FROM, window_to: WIN_TO,
        fetched_at: new Date(NOW).toISOString(), row_limit: ROW_LIMIT, truncated: false, completeness: { method: 'count_query', total_count: 1 } })
    }
    expect(everything()).not.toContain(TOKEN)
    expect(readdirSync(path.join(dir, 'capture')).filter(n => n.endsWith('.tmp'))).toEqual([])
  })

  it('feeds the v3 intake and the unchanged verifier end to end', async () => {
    await run(mockApi().fetchImpl)
    expect(assembleBundle({ dir, nowMs: NOW })).toMatchObject({ ok: true })
    const logs = JSON.parse(readFileSync(path.join(dir, 'logs.fetched.json'), 'utf8'))
    expect(auditAcceptLogs({ dir, logs, nowMs: NOW })).toMatchObject({ ok: true, anchor: 'unverified_window_match', join: 'verified', findings: [] })
  })

  it.each([
    ['a count query that fails', { 'edge_logs:count': reply(500, { error: 'x' }) }],
    ['a count query with an error body', { 'edge_logs:count': reply(200, { error: { message: 'invented' } }) }],
    ['a count that is not one integer', { 'edge_logs:count': reply(200, { result: [{ total_count: 'many' }] }) }],
    ['a count with two rows', { 'edge_logs:count': reply(200, { result: [{ total_count: 1 }, { total_count: 1 }] }) }],
  ])('records unknown completeness (never truncated:false) on %s, and intake rejects it', async (_l, over) => {
    const results = await run(mockApi(over).fetchImpl)
    expect(results[0].label).toMatch(/^ok_count_/)
    expect(capture('edge_logs')).toMatchObject({ truncated: null, completeness: { method: 'unknown' } })
    const r = assembleBundle({ dir, nowMs: NOW })
    expect(r.ok).toBe(false)
    expect(r.labels).toContain('completeness_unproven:edge_logs')
  })

  it('does not claim truncated:false when the count exceeds the rows returned, or rows reach the limit', async () => {
    await run(mockApi({ 'edge_logs:count': reply(200, { result: [{ total_count: 5 }] }) }).fetchImpl)
    expect(capture('edge_logs')).toMatchObject({ truncated: null, completeness: { method: 'count_query', total_count: 5 } })
    expect(assembleBundle({ dir, nowMs: NOW }).labels).toEqual(expect.arrayContaining(['truncated:edge_logs', 'completeness_unproven:edge_logs']))
  })

  it.each([
    ['HTTP 401', reply(401, { message: 'invented' }), 'http_401'],
    ['HTTP 500', reply(500, 'invented server text'), 'http_500'],
    ['an error body on 200', reply(200, { error: 'invented sql error' }), 'api_error'],
    ['a body without result', reply(200, { rows: [] }), 'unexpected_shape'],
    ['non-JSON', reply(200, '<html>invented</html>'), 'not_json'],
    ['a network failure', () => { throw new Error(`invented failure carrying ${TOKEN}`) }, 'network_error'],
  ])('writes no capture and prints only a label on %s', async (_l, fail, label) => {
    const results = await run(mockApi({ 'postgres_logs:rows': fail }).fetchImpl)
    expect(results.find(r => r.source === 'postgres_logs')).toEqual({ source: 'postgres_logs', label })
    expect(() => statSync(path.join(dir, 'capture', 'postgres_logs.json'))).toThrow()
    expect(JSON.stringify(results)).not.toContain('invented')
    expect(everything()).not.toContain(TOKEN)
  })

  it('never overwrites an existing capture, and a rerun fetches only what is missing', async () => {
    await run(mockApi({ 'postgres_logs:rows': reply(500, 'x') }).fetchImpl)
    const before = readFileSync(path.join(dir, 'capture', 'edge_logs.json'), 'utf8')
    const { calls, fetchImpl } = mockApi()
    const results = await run(fetchImpl)
    expect(results.map(r => r.label)).toEqual(['exists', 'exists', 'exists', 'ok'])
    expect(calls.map(c => c.source)).toEqual(['postgres_logs', 'postgres_logs'])
    expect(readFileSync(path.join(dir, 'capture', 'edge_logs.json'), 'utf8')).toBe(before)
  })

  it('refuses any project ref other than E2E, before any request', async () => {
    const { calls, fetchImpl } = mockApi()
    await expect(run(fetchImpl, { projectRef: 'fqgpzhwvvfsxswlnbbgg' })).rejects.toThrow(/not the E2E project/)
    expect(calls).toEqual([])
  })

  it('refuses before the fetch-not-before time, before any request', async () => {
    const { calls, fetchImpl } = mockApi()
    await expect(run(fetchImpl, { now: () => Date.parse('2026-12-05T13:02:00.000Z') })).rejects.toThrow(/fetch_not_before/)
    expect(calls).toEqual([])
  })

  it('refuses a channel dir or capture dir that is not 0700, before any request', async () => {
    const { calls, fetchImpl } = mockApi()
    chmodSync(dir, 0o755)
    await expect(run(fetchImpl)).rejects.toThrow(ClientError)
    chmodSync(dir, 0o700)
    mkdirSync(path.join(dir, 'capture'), { mode: 0o755 })
    chmodSync(path.join(dir, 'capture'), 0o755)
    await expect(run(fetchImpl)).rejects.toThrow(ClientError)
    expect(calls).toEqual([])
  })

  it('takes the token once, removes it from the environment, and rejects a missing one', () => {
    const env = { [TOKEN_ENV]: TOKEN, OTHER: 'x' }
    expect(takeToken(env)).toBe(TOKEN)
    expect(env).toEqual({ OTHER: 'x' })
    expect(() => takeToken({})).toThrow(ClientError)
    expect(() => takeToken({ [TOKEN_ENV]: 'short' })).toThrow(ClientError)
  })

  it.each([
    [[{ total_count: 7 }], 7], [[{ total_count: '7' }], 7], [[{ total_count: 0 }], 0],
    [[{ total_count: -1 }], null], [[{ total_count: '7.5' }], null], [[{ total_count: 7 }, { total_count: 7 }], null], [[], null], [[{}], null],
  ])('reads the count from %j as %j', (rows, expected) => {
    expect(countFrom(rows)).toBe(expected)
  })

  it('the CLI refuses a non-E2E ref and a missing token without a network call, printing no token', () => {
    const script = path.resolve('scripts/agents/accept-log-fetch.mjs')
    const env = { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }
    let e1
    try { execFileSync(process.execPath, [script, '--project-ref', 'fqgpzhwvvfsxswlnbbgg'], { env: { ...env, [TOKEN_ENV]: TOKEN }, stdio: 'pipe' }) } catch (e) { e1 = e }
    expect(e1?.status).toBe(1)
    expect(String(e1.stderr)).toContain('not the E2E project')
    let e2
    try { execFileSync(process.execPath, [script], { env, stdio: 'pipe' }) } catch (e) { e2 = e }
    expect(e2?.status).toBe(1)
    expect(String(e2.stderr)).toContain(`${TOKEN_ENV} is not set`)
    for (const e of [e1, e2]) expect(String(e.stdout) + String(e.stderr)).not.toContain(TOKEN)
    expect(() => statSync(path.join(dir, 'capture'))).toThrow()
  })
})
