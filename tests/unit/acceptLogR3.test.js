import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fetchSources } from '../../scripts/agents/accept-log-fetch.mjs'
import { assembleBundle, r3Window, BUNDLE_FILE } from '../../scripts/agents/accept-log-intake.mjs'
import { checkLogsLocally, checkAcceptBindingLocally } from '../../scripts/agents/counterpart-accept-agent.mjs'
import { ROUTE_PATH, REQUIRED_LOG_SOURCES } from '../../scripts/agents/accept-log-audit.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// Local prep for formal R3 log checks (Row 11, R11-6 §10c R3 / §6): the
// fetch/intake chain takes its window from the reviewed harness's own
// correlation.json, and its bundle feeds the FROZEN harness's --check-logs
// (counterpart-accept-agent.mjs, pinned at 0175f43). Offline: fetch is
// mocked, every value is invented, rows follow the shape measured on hosted
// E2E (flat log_attributes keys, naive-UTC timestamps, the fetch's aliases).

const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const INVITE = '44444444-4444-4444-8444-444444444444'
const SECRET = 'd4'.repeat(32)
const CANARY = 'e5'.repeat(32)
const UA = `trustflow-r116-canary/${'ab'.repeat(16)}`
const ACCEPT_UA = `trustflow-r116-accept/${'cd'.repeat(16)}`
const TOKEN = 'sbp_invented0123456789abcdef0123456789abcdef'
const STARTED = '2026-12-05T13:00:00.000Z'
const FINISHED = '2026-12-05T13:00:20.000Z' // R3 window: 12:59:55Z .. 13:01:20Z
const NOW = Date.parse('2026-12-05T13:04:00.000Z') // after 13:01:20 + 120 s
const REF = 'yqjtawffpesplqyurlpj'
const naive = iso => iso.replace('Z', '').replace(/\.\d+$/, '') + '.250000'

const correlation = (over = {}) => ({ run: 'r11-6-r3-test', grant_id: GID, contract_id: CID, event_id: null, path: ROUTE_PATH,
  started_at: STARTED, canary_sent_at: '2026-12-05T13:00:03.000Z', canary_status: 403, canary_user_agent: UA,
  accept_user_agent: ACCEPT_UA, accept_sent_at: '2026-12-05T13:00:06.000Z', accept_status: 201, finished_at: FINISHED, ...over })

// The canary 403 on the route, as the fetch's SELECT would return it.
const canaryRow = (over = {}) => ({
  id: 'f-canary', timestamp: naive('2026-12-05T13:00:03Z'), source: 'function_edge_logs', severity_text: null, event_message: 'POST | 403',
  log_attributes: { 'request.pathname': ROUTE_PATH, 'request.method': 'POST', 'response.status_code': '403', 'request.headers.user_agent': UA,
    execution_id: 'exec-invented-canary', function_id: 'fn-invented-accept', project_ref: REF },
  pathname: ROUTE_PATH, status_code: 403, execution_id: 'exec-invented-canary', function_id: 'fn-invented-accept', ...over,
})
const rowsFor = (overrides = {}) => ({
  edge_logs: [{ id: 'e1', timestamp: naive('2026-12-05T13:00:01Z'), source: 'edge_logs', severity_text: null, event_message: 'POST | 200',
    log_attributes: { 'request.path': '/functions/v1/validate-invite-token' }, pathname: '/functions/v1/validate-invite-token', status_code: 200, execution_id: null, function_id: null }],
  function_edge_logs: [canaryRow()],
  function_logs: [{ id: 'g1', timestamp: naive('2026-12-05T13:00:03Z'), source: 'function_logs', severity_text: null, event_message: 'booted',
    log_attributes: { execution_id: 'exec-invented-canary', function_id: 'fn-invented-accept', project_ref: REF, event_type: 'Boot' },
    pathname: null, status_code: null, execution_id: 'exec-invented-canary', function_id: 'fn-invented-accept' }],
  postgres_logs: [],
  ...overrides,
})

function mockApi(rows) {
  const calls = []
  const fetchImpl = async href => {
    const url = new URL(href)
    const sql = url.searchParams.get('sql')
    const source = /where source = '([a-z_]+)'/.exec(sql)?.[1]
    const kind = sql.startsWith('select count(*)') ? 'count' : 'rows'
    calls.push({ url, source, kind })
    const body = kind === 'count' ? { result: [{ total_count: String(rows[source].length) }] } : { result: rows[source] }
    return new Response(JSON.stringify(body), { status: 200 })
  }
  return { calls, fetchImpl }
}

let dir
const writePrivate = (name, content) => { writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content)); chmodSync(path.join(dir, name), 0o600) }
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-log-r3-')))
  chmodSync(dir, 0o700)
  writePrivate('grant', `${GID}.${SECRET}\n`)
  writePrivate('accept.json', { run: 'r11-6-r3-test', grant_id: GID, invite_token: INVITE, publishable_key: 'sb_publishable_invented' })
  writePrivate('canary.secret', `${CANARY}\n`)
  writePrivate('correlation.json', correlation())
  writePrivate('privacy.json', { counterpart_address: 'invented-counterpart@example.test', guest_tokens: [] })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

const fetchR3 = rows => {
  const api = mockApi(rows)
  return fetchSources({ dir, token: TOKEN, fetchImpl: api.fetchImpl, now: () => NOW, window: r3Window(dir) }).then(results => ({ ...api, results }))
}
const intakeR3 = () => assembleBundle({ dir, nowMs: NOW, window: r3Window(dir) })
const harnessCheck = () => checkLogsLocally({ dir, logs: readFileSync(path.join(dir, BUNDLE_FILE), 'utf8') })

describe('formal R3 log-check prep (invented data, offline; harness unchanged)', () => {
  it('r3Window is [started_at - 5 s, finished_at + 60 s] from correlation.json', () => {
    const w = r3Window(dir)
    expect(new Date(w.fromMs).toISOString()).toBe('2026-12-05T12:59:55.000Z')
    expect(new Date(w.toMs).toISOString()).toBe('2026-12-05T13:01:20.000Z')
    expect(new Date(w.earliestFetchMs).toISOString()).toBe('2026-12-05T13:03:20.000Z')
  })

  it.each([
    ['no finished_at (an interrupted run is a §7a case)', { finished_at: null }],
    ['finished before started', { finished_at: '2026-12-05T12:59:00.000Z' }],
    ['another route', { path: '/functions/v1/other' }],
    ['no canary marker', { canary_user_agent: 'node' }],
    ['a bad grant id', { grant_id: 'not-a-uuid' }],
    ['an unzoned start', { started_at: '2026-12-05 13:00:00' }],
  ])('r3Window refuses %s', (_l, over) => {
    writePrivate('correlation.json', correlation(over))
    expect(() => r3Window(dir)).toThrow(ClientError)
  })

  it('r3Window refuses a channel dir that also holds a normal-only run, and an unsafe correlation.json', () => {
    writePrivate('normal-accept.json', { mode: 'normal-only' })
    expect(() => r3Window(dir)).toThrow(/normal-only run/)
    rmSync(path.join(dir, 'normal-accept.json'))
    chmodSync(path.join(dir, 'correlation.json'), 0o644)
    expect(() => r3Window(dir)).toThrow(ClientError)
  })

  it('fetches over the R3 window and the frozen harness --check-logs PASSes on the intake bundle', async () => {
    const { calls, results } = await fetchR3(rowsFor())
    expect(results.map(r => r.label)).toEqual(['ok', 'ok', 'ok', 'ok'])
    for (const c of calls) {
      expect(c.url.searchParams.get('iso_timestamp_start')).toBe('2026-12-05T12:59:55.000Z')
      expect(c.url.searchParams.get('iso_timestamp_end')).toBe('2026-12-05T13:01:20.000Z')
    }
    expect(intakeR3()).toMatchObject({ ok: true })
    expect(harnessCheck()).toEqual({ ok: true, sourcesChecked: [...REQUIRED_LOG_SOURCES], canaryAnchor: true, executionJoin: true, findings: [] })
  })

  it('the run-bound accept 201 binds through the same fetch → intake bundle (hosted shape)', async () => {
    const accept201 = { id: 'f-accept', timestamp: naive('2026-12-05T13:00:06Z'), source: 'function_edge_logs', severity_text: null, event_message: 'POST | 201',
      log_attributes: { 'request.pathname': ROUTE_PATH, 'request.method': 'POST', 'response.status_code': '201', 'request.headers.user_agent': ACCEPT_UA,
        execution_id: 'exec-invented-accept', function_id: 'fn-invented-accept', project_ref: REF },
      pathname: ROUTE_PATH, status_code: 201, execution_id: 'exec-invented-accept', function_id: 'fn-invented-accept' }
    const join = { id: 'g2', timestamp: naive('2026-12-05T13:00:06Z'), source: 'function_logs', severity_text: null, event_message: 'booted',
      log_attributes: { execution_id: 'exec-invented-accept', function_id: 'fn-invented-accept', project_ref: REF },
      pathname: null, status_code: null, execution_id: 'exec-invented-accept', function_id: 'fn-invented-accept' }
    await fetchR3(rowsFor({ function_edge_logs: [canaryRow(), accept201], function_logs: [...rowsFor().function_logs, join] }))
    expect(intakeR3()).toMatchObject({ ok: true })
    const logs = readFileSync(path.join(dir, BUNDLE_FILE), 'utf8')
    expect(checkLogsLocally({ dir, logs })).toMatchObject({ ok: true, canaryAnchor: true, executionJoin: true })
    expect(checkAcceptBindingLocally({ dir, logs })).toEqual({ ok: true, acceptAnchor: true, acceptJoin: true, findings: [] })
  })

  it('without the accept row (marker not preserved, or not fetched) the binding is unresolved', async () => {
    await fetchR3(rowsFor())
    intakeR3()
    const r = checkAcceptBindingLocally({ dir, logs: readFileSync(path.join(dir, BUNDLE_FILE), 'utf8') })
    expect(r).toMatchObject({ ok: false, acceptAnchor: false })
    expect(r.findings).toContain('missing_accept_anchor')
  })

  it.each([
    ['the canary User-Agent stripped by hosting', { 'request.headers.user_agent': 'Deno/1.0' }, 'missing_canary_anchor'],
    ['the canary answered 201 instead of 403', { 'response.status_code': '201' }, 'missing_canary_anchor'],
  ])('the harness fails closed when %s', async (_l, attrs, finding) => {
    const row = canaryRow({ log_attributes: { ...canaryRow().log_attributes, ...attrs },
      ...(attrs['response.status_code'] ? { status_code: Number(attrs['response.status_code']) } : {}) })
    await fetchR3(rowsFor({ function_edge_logs: [row] }))
    intakeR3()
    const r = harnessCheck()
    expect(r.ok).toBe(false)
    expect(r.findings).toContain(finding)
  })

  it('the harness fails closed when the function_logs join row is absent', async () => {
    await fetchR3(rowsFor({ function_logs: [] }))
    intakeR3()
    expect(harnessCheck().findings).toContain('missing_canary_execution_join')
  })

  it('the harness finds a canary-secret leak and an invite in the R3 window', async () => {
    const leak = { id: 'e-leak', timestamp: naive('2026-12-05T13:00:10Z'), source: 'edge_logs', severity_text: null, event_message: 'GET',
      log_attributes: { 'request.search': `?h=${CANARY.slice(0, 16)}&invite_token=eq.${INVITE}` }, pathname: null, status_code: null, execution_id: null, function_id: null }
    await fetchR3(rowsFor({ edge_logs: [...rowsFor().edge_logs, leak] }))
    intakeR3()
    const r = harnessCheck()
    expect(r.ok).toBe(false)
    expect(r.findings).toEqual(expect.arrayContaining(['canary_secret_window', 'invite_token']))
  })

  it('intake --r3 keeps the v3 completeness rule (no proof, no bundle)', async () => {
    await fetchR3(rowsFor())
    const f = path.join(dir, 'capture', 'edge_logs.json')
    const c = JSON.parse(readFileSync(f, 'utf8'))
    delete c.completeness
    writePrivate(path.join('capture', 'edge_logs.json'), c)
    const r = intakeR3()
    expect(r.ok).toBe(false)
    expect(r.labels).toContain('completeness_unproven:edge_logs')
    expect(() => statSync(path.join(dir, BUNDLE_FILE))).toThrow()
  })

  it('the fetch CLI validates the --r3 window before reading any credential', () => {
    writePrivate('correlation.json', correlation({ finished_at: null }))
    const script = path.resolve('scripts/agents/accept-log-fetch.mjs')
    const bin = path.join(dir, 'bin')
    mkdirSync(bin, { mode: 0o700 })
    const marker = path.join(dir, 'reader-ran')
    writeFileSync(path.join(bin, 'op'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
    chmodSync(path.join(bin, 'op'), 0o700)
    let e
    try { execFileSync(process.execPath, [script, '--op-ref', 'op://invented/item/field', '--r3'], { env: { PATH: `${bin}:/usr/bin:/bin`, TF_CHANNEL_DIR: dir }, stdio: 'pipe' }) } catch (err) { e = err }
    expect(e?.status).toBe(1)
    expect(String(e.stderr)).toContain('malformed:correlation.json')
    expect(() => statSync(marker)).toThrow()
    expect(() => statSync(path.join(dir, 'capture'))).toThrow()
  })
})
