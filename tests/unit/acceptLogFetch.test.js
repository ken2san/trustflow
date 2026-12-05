import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, readdirSync, statSync, openSync, closeSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  fetchSources, queriesFor, takeTokenFromStdin, carriesCredential, countFrom, ROW_LIMIT, TOKEN_ENV, MAX_RESPONSE_BYTES,
} from '../../scripts/agents/accept-log-fetch.mjs'
import { assembleBundle } from '../../scripts/agents/accept-log-intake.mjs'
import { auditAcceptLogs, ROUTE_PATH, REQUIRED_LOG_SOURCES } from '../../scripts/agents/accept-log-audit.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// The hosted log fetch, offline: fetch is mocked with real Response objects
// (streamed bodies), every value is invented. Nothing leaves the process, and
// no CLI test is ever given a usable token.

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

const reply = (status, body) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })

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
    return reply(200, kind === 'count' ? { result: [{ total_count: String(rows.length) }] } : { result: rows })()
  }
  return { calls, fetchImpl }
}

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
const capPath = source => path.join(dir, 'capture', `${source}.json`)
const capture = source => JSON.parse(readFileSync(capPath(source), 'utf8'))
const hasCapture = source => { try { statSync(capPath(source)); return true } catch { return false } }
const everything = () => readdirSync(path.join(dir, 'capture')).map(n => readFileSync(path.join(dir, 'capture', n), 'utf8')).join('\n') + out.join('\n')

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
      expect(c.sql.split(' where ')[1].split(/ order by | limit |$/)[0]).toBe(`source = '${c.source}'`)
    }
    expect(calls.filter(c => c.kind === 'rows').every(c => c.sql.endsWith(`limit ${ROW_LIMIT}`))).toBe(true)
  })

  it('publishes only proven-complete 0600 captures (truncated:false, count_query) in a 0700 dir, without the token', async () => {
    await run(mockApi().fetchImpl)
    expect(statSync(path.join(dir, 'capture')).mode & 0o7777).toBe(0o700)
    for (const s of REQUIRED_LOG_SOURCES) {
      expect(statSync(capPath(s)).mode & 0o7777).toBe(0o600)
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

  // ── Finding 3: unproven completeness is a non-success and publishes nothing ──
  const fullPage = Array.from({ length: ROW_LIMIT }, (_, i) => ({ ...hostedRows.edge_logs[0], id: `e${i}` }))
  it.each([
    ['a count query that fails', { 'edge_logs:count': reply(500, { error: 'x' }) }, 'incomplete_count_http_500'],
    ['a count query with an error body', { 'edge_logs:count': reply(200, { error: { message: 'invented' } }) }, 'incomplete_count_api_error'],
    ['a count that is not one integer', { 'edge_logs:count': reply(200, { result: [{ total_count: 'many' }] }) }, 'incomplete_count_unreadable'],
    ['a count with two rows', { 'edge_logs:count': reply(200, { result: [{ total_count: 1 }, { total_count: 1 }] }) }, 'incomplete_count_unreadable'],
    ['a count above the rows returned', { 'edge_logs:count': reply(200, { result: [{ total_count: 5 }] }) }, 'incomplete_count_mismatch'],
    ['a count below the rows returned', { 'edge_logs:count': reply(200, { result: [{ total_count: 0 }] }) }, 'incomplete_count_mismatch'],
    ['a full page', { 'edge_logs:rows': reply(200, { result: fullPage }), 'edge_logs:count': reply(200, { result: [{ total_count: ROW_LIMIT }] }) }, 'incomplete_full_page'],
  ])('publishes nothing and reports %s as a non-success, and a rerun refetches it', async (_l, over, label) => {
    const first = await run(mockApi(over).fetchImpl)
    expect(first[0].label).toBe(label)
    expect(hasCapture('edge_logs')).toBe(false)
    expect(first.slice(1).map(r => r.label)).toEqual(['ok', 'ok', 'ok'])
    const { calls, fetchImpl } = mockApi()
    const second = await run(fetchImpl)
    expect(second.map(r => r.label)).toEqual(['ok', 'exists', 'exists', 'exists'])
    expect(calls.map(c => c.source)).toEqual(['edge_logs', 'edge_logs'])
  })

  it.each([
    ['HTTP 401', reply(401, { message: 'invented' }), 'http_401'],
    ['HTTP 500', reply(500, 'invented server text'), 'http_500'],
    ['an error body on 200', reply(200, { error: 'invented sql error' }), 'api_error'],
    ['a body without result', reply(200, { rows: [] }), 'unexpected_shape'],
    ['a result that is not an array', reply(200, { result: { rows: [] } }), 'unexpected_shape'],
    ['a top-level array', reply(200, [{ result: [] }]), 'unexpected_shape'],
    ['non-JSON', reply(200, '<html>invented</html>'), 'not_json'],
    ['invalid UTF-8', () => new Response(new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]), { status: 200 }), 'not_utf8'],
    ['a response without a body stream', () => ({ status: 200, text: async () => '{"result":[]}' }), 'unexpected_shape'],
    ['a network failure', () => { throw new Error(`invented failure carrying ${TOKEN}`) }, 'network_error'],
  ])('writes no capture and prints only a label on %s', async (_l, fail, label) => {
    const results = await run(mockApi({ 'postgres_logs:rows': fail }).fetchImpl)
    expect(results.find(r => r.source === 'postgres_logs')).toEqual({ source: 'postgres_logs', label })
    expect(hasCapture('postgres_logs')).toBe(false)
    expect(JSON.stringify(results)).not.toContain('invented')
    expect(everything()).not.toContain(TOKEN)
  })

  // ── Finding 1: the size cap is on raw bytes, enforced while streaming ──
  it('cancels a response stream as soon as it passes the raw-byte cap', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20)
    let pulled = 0
    let cancelled = false
    const big = () => new Response(new ReadableStream({
      pull(c) { pulled += 1; if (pulled > 64) c.close(); else c.enqueue(chunk) },
      cancel() { cancelled = true },
    }), { status: 200 })
    const results = await run(mockApi({ 'edge_logs:rows': big }).fetchImpl)
    expect(results[0]).toEqual({ source: 'edge_logs', label: 'oversized_response' })
    expect(cancelled).toBe(true)
    expect(pulled).toBeLessThanOrEqual(Math.ceil(MAX_RESPONSE_BYTES / chunk.length) + 2)
    expect(hasCapture('edge_logs')).toBe(false)
  })

  it('counts bytes, not characters: a multi-byte body over the cap in bytes is refused', async () => {
    const chars = Math.floor(MAX_RESPONSE_BYTES / 3) + 10 // ~3 bytes each in UTF-8, under the cap in characters
    const body = `{"result":[{"event_message":"${'あ'.repeat(chars)}"}]}`
    expect(body.length).toBeLessThan(MAX_RESPONSE_BYTES)
    const results = await run(mockApi({ 'edge_logs:rows': () => new Response(body, { status: 200 }) }).fetchImpl)
    expect(results[0].label).toBe('oversized_response')
  })

  it('withholds a capture whose serialized size (with the wrapper) exceeds the intake cap', async () => {
    const results = await run(mockApi().fetchImpl, { captureCap: 400 })
    expect(results.every(r => r.label === 'capture_too_large')).toBe(true)
    expect(REQUIRED_LOG_SOURCES.some(hasCapture)).toBe(false)
  })

  // ── Finding 2: a reflected credential never reaches disk or output ──
  it.each([
    ['exact', t => t],
    ['upper-cased', t => t.toUpperCase()],
    ['percent-encoded', t => encodeURIComponent(t).replace(/_/g, '%5F')],
  ])('withholds a capture when the rows response reflects the credential (%s)', async (_l, form) => {
    const over = { 'edge_logs:rows': reply(200, { result: [{ ...hostedRows.edge_logs[0], event_message: `Authorization: Bearer ${form(TOKEN)}` }] }) }
    const results = await run(mockApi(over).fetchImpl)
    expect(results[0]).toEqual({ source: 'edge_logs', label: 'credential_reflected' })
    expect(hasCapture('edge_logs')).toBe(false)
    expect(everything().toLowerCase()).not.toContain(TOKEN.toLowerCase())
  })

  it('withholds when the count response reflects the credential', async () => {
    const over = { 'edge_logs:count': reply(200, { result: [{ total_count: 1, echo: TOKEN }] }) }
    const results = await run(mockApi(over).fetchImpl)
    expect(results[0].label).toBe('incomplete_count_credential_reflected')
    expect(hasCapture('edge_logs')).toBe(false)
  })

  it('carriesCredential matches exact, case-insensitive and percent-encoded forms only', () => {
    expect(carriesCredential(`x ${TOKEN} y`, TOKEN)).toBe(true)
    expect(carriesCredential(TOKEN.toUpperCase(), TOKEN)).toBe(true)
    expect(carriesCredential(encodeURIComponent('sbp_a+b/c=0123456789abcdef'), 'sbp_a+b/c=0123456789abcdef')).toBe(true)
    expect(carriesCredential('sbp_invented0123', TOKEN)).toBe(false)
  })

  it('never overwrites an existing capture, and a rerun fetches only what is missing', async () => {
    await run(mockApi({ 'postgres_logs:rows': reply(500, 'x') }).fetchImpl)
    const before = readFileSync(capPath('edge_logs'), 'utf8')
    const { calls, fetchImpl } = mockApi()
    const results = await run(fetchImpl)
    expect(results.map(r => r.label)).toEqual(['exists', 'exists', 'exists', 'ok'])
    expect(calls.map(c => c.source)).toEqual(['postgres_logs', 'postgres_logs'])
    expect(readFileSync(capPath('edge_logs'), 'utf8')).toBe(before)
  })

  it('refuses any project ref other than E2E, and a missing token, before any request', async () => {
    const { calls, fetchImpl } = mockApi()
    await expect(run(fetchImpl, { projectRef: 'fqgpzhwvvfsxswlnbbgg' })).rejects.toThrow(/not the E2E project/)
    await expect(run(fetchImpl, { token: '' })).rejects.toThrow(/no token/)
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

  describe('token on stdin', () => {
    const fdWith = text => { const f = path.join(dir, 'stdin.txt'); writePrivate(f, text); return openSync(f, 'r') }
    const take = (text, opts = {}) => {
      const fd = fdWith(text)
      try { return takeTokenFromStdin({ fd, env: {}, isTty: () => false, ...opts }) } finally { closeSync(fd) }
    }
    it('reads one line from a pipe and strips the newline', () => {
      expect(take(`${TOKEN}\n`)).toBe(TOKEN)
      expect(take(TOKEN)).toBe(TOKEN)
    })
    it.each([
      ['an empty pipe (the credential reader failed)', '', {}],
      ['a too-short value', 'short\n', {}],
      ['a value with spaces', `${TOKEN} extra\n`, {}],
      ['more than 1 KiB', 'x'.repeat(2000), {}],
      ['a terminal stdin', `${TOKEN}\n`, { isTty: () => true }],
      ['the token in the environment', `${TOKEN}\n`, { env: { [TOKEN_ENV]: 'x' } }],
    ])('refuses %s', (_l, text, opts) => {
      expect(() => take(text, opts)).toThrow(ClientError)
    })
  })

  it.each([
    [[{ total_count: 7 }], 7], [[{ total_count: '7' }], 7], [[{ total_count: 0 }], 0],
    [[{ total_count: -1 }], null], [[{ total_count: '7.5' }], null], [[{ total_count: 7 }, { total_count: 7 }], null], [[], null], [[{}], null],
  ])('reads the count from %j as %j', (rows, expected) => {
    expect(countFrom(rows)).toBe(expected)
  })

  it('the CLI refuses without a network call: no flag, a non-E2E ref, the token in env, an empty pipe', () => {
    const script = path.resolve('scripts/agents/accept-log-fetch.mjs')
    const env = { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }
    const cli = (args, input, extraEnv = {}) => {
      try { execFileSync(process.execPath, [script, ...args], { env: { ...env, ...extraEnv }, input, stdio: 'pipe' }); return null } catch (e) { return e }
    }
    const cases = [
      [[], '', {}, 'usage'],
      [['--token-stdin', '--project-ref', 'fqgpzhwvvfsxswlnbbgg'], `${TOKEN}\n`, {}, 'not the E2E project'],
      [['--token-stdin'], '', { [TOKEN_ENV]: TOKEN }, 'set in the environment'],
      [['--token-stdin'], '', {}, 'no token on stdin'],
    ]
    for (const [args, input, extraEnv, msg] of cases) {
      const e = cli(args, input, extraEnv)
      expect(e?.status).toBe(1)
      expect(String(e.stderr)).toContain(msg)
      expect(String(e.stdout) + String(e.stderr)).not.toContain(TOKEN)
    }
    expect(() => statSync(path.join(dir, 'capture'))).toThrow()
  })
})
