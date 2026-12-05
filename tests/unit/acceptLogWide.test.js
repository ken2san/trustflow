import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fetchSources } from '../../scripts/agents/accept-log-fetch.mjs'
import { assembleBundle, wideWindow, WIDE_CAPTURE_DIR, WIDE_BUNDLE_FILE, BUNDLE_FILE } from '../../scripts/agents/accept-log-intake.mjs'
import { auditWindowPrivacy, ROUTE_PATH, REQUIRED_LOG_SOURCES, WINDOW_SCOPE } from '../../scripts/agents/accept-log-audit.mjs'
import { runWideAudit, parseFloors, NOT_GATE_EVIDENCE } from '../../scripts/agents/accept-log-wide-audit.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// The explicit-window privacy-only scan, offline: fetch is mocked with real
// Response objects, every value is invented, no real channel dir is used.

const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const EID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const SECRET = 'c7'.repeat(32)
const TOKEN = 'sbp_invented0123456789abcdef0123456789abcdef'
const ADDRESS = 'invented-counterpart@example.test'
const STARTED = '2026-12-05T12:59:57.000Z'
const SENT = '2026-12-05T13:00:00.000Z'
const DONE = '2026-12-05T13:00:02.000Z' // runner window: 12:59:52Z .. 13:01:02Z
const WIDE_FROM = '2026-12-05T12:55:00Z' // the fixture window, wider on both sides
const WIDE_TO = '2026-12-05T13:03:00Z'
const NOW = Date.parse('2026-12-05T13:06:00.000Z') // after WIDE_TO + 120 s
const naive = iso => iso.replace('Z', '').replace(/\.\d+$/, '') + '.100000'

// Invented rows across the wide window, including fixture-time rows outside
// the runner window.
const clean = {
  edge_logs: [
    { id: 'e0', timestamp: naive('2026-12-05T12:56:10Z'), source: 'edge_logs', event_message: 'POST | 200 | /rest/v1/rpc/create_entry_contract', log_attributes: { 'request.path': '/rest/v1/rpc/create_entry_contract' } },
    { id: 'e1', timestamp: naive('2026-12-05T12:59:58Z'), source: 'edge_logs', event_message: 'POST | 200', log_attributes: { 'request.path': '/functions/v1/validate-invite-token' } },
  ],
  function_edge_logs: [{ id: 'f1', timestamp: naive('2026-12-05T13:00:01Z'), source: 'function_edge_logs', event_message: 'POST | 201', pathname: ROUTE_PATH, status_code: 201, execution_id: 'exec-invented-0001', function_id: 'fn-invented-0001', log_attributes: { 'request.pathname': ROUTE_PATH, 'response.status_code': '201' } }],
  function_logs: [{ id: 'g1', timestamp: naive('2026-12-05T13:00:01Z'), source: 'function_logs', event_message: 'booted', execution_id: 'exec-invented-0001', function_id: 'fn-invented-0001', log_attributes: {} }],
  postgres_logs: [{ id: 'p1', timestamp: naive('2026-12-05T13:02:30Z'), source: 'postgres_logs', event_message: `revoke ok contract ${CID}`, log_attributes: {} }],
}

const reply = (status, body) => () => new Response(JSON.stringify(body), { status })
function mockApi(rowsBySource = clean, over = {}) {
  const calls = []
  const fetchImpl = async href => {
    const url = new URL(href)
    const sql = url.searchParams.get('sql')
    const source = /where source = '([a-z_]+)'/.exec(sql)?.[1]
    const kind = sql.startsWith('select count(*)') ? 'count' : 'rows'
    calls.push({ url, source, kind })
    if (over[`${source}:${kind}`]) return over[`${source}:${kind}`]()
    const rows = rowsBySource[source]
    return reply(200, kind === 'count' ? { result: [{ total_count: rows.length }] } : { result: rows })()
  }
  return { calls, fetchImpl }
}

let dir
const writePrivate = (file, content) => { writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); chmodSync(file, 0o600) }
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-log-wide-')))
  chmodSync(dir, 0o700)
  writePrivate(path.join(dir, 'grant'), `${GID}.${SECRET}\n`)
  writePrivate(path.join(dir, 'accept.json'), { run: 'r11-6-test', grant_id: GID, invite_token: INVITE, publishable_key: 'sb_publishable_invented' })
  writePrivate(path.join(dir, 'normal-accept.json'), { mode: 'normal-only', run: 'r11-6-test', grant_id: GID, contract_id: CID, event_id: EID,
    outcome: 'accepted', started_at: STARTED, accept_sent_at: SENT, finished_at: DONE })
  writePrivate(path.join(dir, 'privacy.json'), { counterpart_address: ADDRESS, guest_tokens: [] })
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

const win = () => wideWindow(dir, WIDE_FROM, WIDE_TO)
const fetchWide = (rows = clean, over = {}) => {
  const api = mockApi(rows, over)
  return fetchSources({ dir, token: TOKEN, fetchImpl: api.fetchImpl, now: () => NOW, window: win(), captureName: WIDE_CAPTURE_DIR }).then(r => ({ ...api, results: r }))
}
const intakeWide = () => assembleBundle({ dir, nowMs: NOW, window: win(), captureName: WIDE_CAPTURE_DIR, bundleName: WIDE_BUNDLE_FILE })
// Floors recorded for exactly [WIDE_FROM, WIDE_TO) in this invented run (edge 2, function_edge 1, function 1, postgres 1).
const FLOORS = 'edge_logs=2,function_edge_logs=1,function_logs=1,postgres_logs=1'
const auditWide = (floorsText = FLOORS) => runWideAudit({ dir, fromIso: WIDE_FROM, toIso: WIDE_TO, floorsText, nowMs: NOW })
const withRow = (source, row) => ({ ...clean, [source]: [...clean[source], row] })

describe('explicit-window privacy-only scan (invented data, offline)', () => {
  describe('wideWindow', () => {
    it('keeps a window that already contains the runner window', () => {
      const w = win()
      expect(new Date(w.fromMs).toISOString()).toBe('2026-12-05T12:55:00.000Z')
      expect(new Date(w.toMs).toISOString()).toBe('2026-12-05T13:03:00.000Z')
      expect(new Date(w.earliestFetchMs).toISOString()).toBe('2026-12-05T13:05:00.000Z')
    })
    it('widens (never narrows) a window to include the runner window', () => {
      const w = wideWindow(dir, '2026-12-05T13:00:00Z', '2026-12-05T13:00:30Z')
      expect(new Date(w.fromMs).toISOString()).toBe('2026-12-05T12:59:52.000Z')
      expect(new Date(w.toMs).toISOString()).toBe('2026-12-05T13:01:02.000Z')
    })
    it.each([
      ['unzoned timestamps', '2026-12-05 12:55:00', '2026-12-05T13:03:00Z'],
      ['from after to', WIDE_TO, WIDE_FROM],
      ['equal bounds', WIDE_FROM, WIDE_FROM],
      ['a window over 24 h', '2026-12-04T12:00:00Z', WIDE_TO],
      ['garbage', 'yesterday', 'today'],
    ])('refuses %s', (_l, from, to) => {
      expect(() => wideWindow(dir, from, to)).toThrow(ClientError)
    })
  })

  it('fetches the explicit window into capture-wide/, never touching the runner-window captures or bundle', async () => {
    mkdirSync(path.join(dir, 'capture'), { mode: 0o700 })
    writePrivate(path.join(dir, 'capture', 'edge_logs.json'), '{"invented":"runner capture"}')
    writePrivate(path.join(dir, BUNDLE_FILE), '{"invented":"runner bundle"}')
    const { calls, results } = await fetchWide()
    expect(results.map(r => r.label)).toEqual(['ok', 'ok', 'ok', 'ok'])
    for (const c of calls) {
      expect(c.url.searchParams.get('iso_timestamp_start')).toBe('2026-12-05T12:55:00.000Z')
      expect(c.url.searchParams.get('iso_timestamp_end')).toBe('2026-12-05T13:03:00.000Z')
    }
    for (const s of REQUIRED_LOG_SOURCES) expect(statSync(path.join(dir, WIDE_CAPTURE_DIR, `${s}.json`)).mode & 0o7777).toBe(0o600)
    expect(readFileSync(path.join(dir, 'capture', 'edge_logs.json'), 'utf8')).toBe('{"invented":"runner capture"}')
    expect(intakeWide()).toMatchObject({ ok: true })
    expect(statSync(path.join(dir, WIDE_BUNDLE_FILE)).mode & 0o7777).toBe(0o600)
    expect(readFileSync(path.join(dir, BUNDLE_FILE), 'utf8')).toBe('{"invented":"runner bundle"}')
  })

  it('passes a clean wide window, with the privacy-only scope and no anchor/join fields', async () => {
    await fetchWide()
    intakeWide()
    const r = auditWide()
    expect(r).toEqual({ ok: true, verdict: 'PASS', scope: WINDOW_SCOPE, sourcesChecked: [...REQUIRED_LOG_SOURCES], findings: [], coverage: [] })
  })

  // Leaks at fixture time, OUTSIDE the runner window: exactly what this scan adds.
  const sha = t => createHash('sha256').update(t, 'utf8').digest('hex')
  it.each([
    ['invite_token', 'an invite in a fixture-time GET query', { timestamp: naive('2026-12-05T12:56:20Z'), log_attributes: { 'request.search': `?invite_token=eq.${INVITE}` } }],
    ['invite_sha256', 'sha256(invite) in a GET filter', { timestamp: naive('2026-12-05T12:56:30Z'), log_attributes: { 'request.search': `?invite_hash=eq.${sha(INVITE)}` } }],
    ['grant_secret_sha256', 'secret_hash in a fixture-time GET', { timestamp: naive('2026-12-05T12:57:00Z'), log_attributes: { 'request.search': `?secret_hash=eq.${sha(SECRET)}` } }],
    ['grant_secret_window', 'a slice of the secret, percent-encoded', { timestamp: naive('2026-12-05T12:57:10Z'), log_attributes: { 'request.search': `?x=${[...SECRET.slice(0, 12)].map(c => `%${c.charCodeAt(0).toString(16)}`).join('')}` } }],
    ['counterpart_address', 'the address, encoded, after the run', { timestamp: naive('2026-12-05T13:02:40Z'), event_message: `to=${encodeURIComponent(ADDRESS)}` }],
    ['grant_header_value', 'a grant header value', { timestamp: naive('2026-12-05T12:58:00Z'), event_message: 'x-trustflow-grant: deadbeef00000000' }],
  ])('finds %s outside the runner window: %s', async (label, _d, row) => {
    await fetchWide(withRow('edge_logs', { id: 'leak', source: 'edge_logs', ...row }))
    intakeWide()
    const r = auditWide()
    expect(r.ok).toBe(false)
    expect(r.findings).toContain(label)
    const shown = JSON.stringify(r)
    for (const v of [SECRET, INVITE, ADDRESS, sha(SECRET), sha(INVITE)]) expect(shown).not.toContain(v)
  })

  // ── T398: historical coverage (retention loss cannot hide behind a matching present-day count) ──
  const emptyAll = Object.fromEntries(REQUIRED_LOG_SOURCES.map(s => [s, []]))
  it('an aged-out window (every source empty, counts matching) is UNVERIFIABLE, never PASS', async () => {
    const { results } = await fetchWide(emptyAll)
    expect(results.map(r => r.label)).toEqual(['ok', 'ok', 'ok', 'ok']) // count(*) agrees with what remains
    expect(intakeWide()).toMatchObject({ ok: true })
    const r = auditWide()
    expect(r).toMatchObject({ ok: false, verdict: 'UNVERIFIABLE', findings: [] })
    expect(r.coverage).toEqual(REQUIRED_LOG_SOURCES.map(s => `coverage_deficit:${s}`))
  })

  it('a short source (one fixture-time row aged out, count matching) is UNVERIFIABLE for that source only', async () => {
    await fetchWide({ ...clean, edge_logs: clean.edge_logs.slice(1) })
    intakeWide()
    expect(auditWide()).toMatchObject({ ok: false, verdict: 'UNVERIFIABLE', coverage: ['coverage_deficit:edge_logs'] })
  })

  it('a complete supplied bundle meets the floors and PASSes', async () => {
    await fetchWide()
    intakeWide()
    expect(auditWide()).toMatchObject({ ok: true, verdict: 'PASS', coverage: [] })
  })

  it('counts only rows inside the exact baseline window, not the widened margin', async () => {
    // Baseline window [12:57:00, WIDE_TO): the captures cover it, but the edge row at 12:56:10 lies outside it.
    const narrow = { fromIso: '2026-12-05T12:57:00Z', toIso: WIDE_TO }
    await fetchWide()
    intakeWide()
    const r = runWideAudit({ dir, fromIso: narrow.fromIso, toIso: narrow.toIso, floorsText: FLOORS, nowMs: NOW })
    // Only 1 of the 2 required edge rows lies inside the baseline window.
    expect(r).toMatchObject({ ok: false, verdict: 'UNVERIFIABLE', coverage: ['coverage_deficit:edge_logs'] })
  })

  it('checks the actual bundle even when captures already existed (reused short capture)', async () => {
    await fetchWide({ ...clean, function_logs: [] })
    // A rerun skips existing captures; the floor check reads the bundle, so the gap stays visible.
    const { results } = await fetchWide()
    expect(results.map(r => r.label)).toEqual(['exists', 'exists', 'exists', 'exists'])
    intakeWide()
    expect(auditWide()).toMatchObject({ ok: false, verdict: 'UNVERIFIABLE', coverage: ['coverage_deficit:function_logs'] })
  })

  it.each([
    ['no floors', null],
    ['a malformed floor list', 'edge_logs=two'],
    ['a missing source', 'edge_logs=2,function_edge_logs=1,function_logs=1'],
    ['an unknown source', 'edge_logs=2,function_edge_logs=1,function_logs=1,auth_logs=1'],
    ['a duplicated source', 'edge_logs=2,edge_logs=2,function_logs=1,postgres_logs=1'],
  ])('an inapplicable baseline (%s) is UNVERIFIABLE, never PASS', async (_l, floorsText) => {
    await fetchWide()
    intakeWide()
    expect(auditWide(floorsText)).toMatchObject({ ok: false, verdict: 'UNVERIFIABLE', coverage: ['baseline_inapplicable'] })
  })

  it('a privacy finding is FAIL even when coverage is also short', async () => {
    await fetchWide({ ...clean, function_logs: [], postgres_logs: [{ id: 'leak', source: 'postgres_logs', timestamp: naive('2026-12-05T12:58:00Z'), event_message: `invite ${INVITE}` }] })
    intakeWide()
    expect(auditWide()).toMatchObject({ ok: false, verdict: 'FAIL', findings: ['invite_token'], coverage: ['coverage_deficit:function_logs'] })
  })

  it('parseFloors accepts exactly the four sources with integer counts', () => {
    expect(parseFloors('edge_logs=8,function_edge_logs=2,function_logs=4,postgres_logs=4')).toEqual({ edge_logs: 8, function_edge_logs: 2, function_logs: 4, postgres_logs: 4 })
    for (const bad of ['', 'edge_logs=8', 'edge_logs=-1,function_edge_logs=2,function_logs=4,postgres_logs=4', 'edge_logs=8 ,function_edge_logs=2,function_logs=4,postgres_logs=4']) {
      expect(parseFloors(bad)).toBeNull()
    }
  })

  it('the wide-audit CLI prints UNVERIFIABLE with coverage labels and exits 1 on an aged-out window', async () => {
    await fetchWide(emptyAll)
    intakeWide()
    const script = path.resolve('scripts/agents/accept-log-wide-audit.mjs')
    let e
    try { execFileSync(process.execPath, [script, '--wide', WIDE_FROM, WIDE_TO, '--floor', FLOORS], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, stdio: 'pipe' }) } catch (err) { e = err }
    expect(e?.status).toBe(1)
    expect(String(e.stdout)).toContain('logs (wide): UNVERIFIABLE (scope=explicit_window_privacy_only, sources=4/4, findings=none, coverage=coverage_deficit:edge_logs,coverage_deficit:function_edge_logs,coverage_deficit:function_logs,coverage_deficit:postgres_logs)')
  })

  // Intake v3 completeness and fail-closed rules still hold in the wide path.
  it('withholds a wide capture whose count does not match, and intake then reports it missing', async () => {
    const { results } = await fetchWide(clean, { 'edge_logs:count': reply(200, { result: [{ total_count: 9 }] }) })
    expect(results[0].label).toBe('incomplete_count_mismatch')
    const r = intakeWide()
    expect(r.ok).toBe(false)
    expect(r.labels).toContain('missing:edge_logs')
  })

  it.each([
    ['no completeness proof', c => { delete c.completeness }, 'completeness_unproven:edge_logs'],
    ['a capture window that misses the wide start', c => { c.window_from = '2026-12-05T12:58:00.000Z' }, 'window_not_covered:edge_logs'],
    ['a fetch before the wide window settled', c => { c.fetched_at = '2026-12-05T13:04:00.000Z' }, 'stale_or_early_fetch:edge_logs'],
    ['a truncation claim', c => { c.truncated = true }, 'truncated:edge_logs'],
  ])('intake --wide rejects %s', async (_l, mutate, label) => {
    await fetchWide()
    const f = path.join(dir, WIDE_CAPTURE_DIR, 'edge_logs.json')
    const c = JSON.parse(readFileSync(f, 'utf8'))
    mutate(c)
    writePrivate(f, c)
    const r = intakeWide()
    expect(r.ok).toBe(false)
    expect(r.labels).toContain(label)
    expect(() => statSync(path.join(dir, WIDE_BUNDLE_FILE))).toThrow()
  })

  it('the wide audit rejects a bundle whose windows do not cover the explicit window, and a missing bundle', async () => {
    expect(() => auditWide()).toThrow(/missing:logs.wide.json/)
    await fetchWide()
    intakeWide()
    const logs = JSON.parse(readFileSync(path.join(dir, WIDE_BUNDLE_FILE), 'utf8'))
    const wider = { fromMs: Date.parse('2026-12-05T12:50:00Z'), toMs: Date.parse('2026-12-05T13:03:00Z') }
    const r = auditWindowPrivacy({ dir, logs, window: wider, nowMs: NOW })
    expect(r.ok).toBe(false)
    expect(r.findings).toEqual(expect.arrayContaining(REQUIRED_LOG_SOURCES.map(s => `window_not_covered:${s}`)))
    expect(() => auditWindowPrivacy({ dir, logs, window: { fromMs: 2, toMs: 1 }, nowMs: NOW })).toThrow(ClientError)
  })

  it('the wide-audit CLI prints labels and counts only, and refuses bad arguments', async () => {
    await fetchWide(withRow('postgres_logs', { id: 'leak', source: 'postgres_logs', timestamp: naive('2026-12-05T12:56:00Z'), event_message: `invite ${INVITE}` }))
    intakeWide()
    const script = path.resolve('scripts/agents/accept-log-wide-audit.mjs')
    const env = { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }
    let e
    try { execFileSync(process.execPath, [script, '--wide', WIDE_FROM, WIDE_TO, '--floor', FLOORS], { env, stdio: 'pipe' }) } catch (err) { e = err }
    // The CLI uses the real clock, which is after the invented fetch time, so provenance holds.
    expect(e?.status).toBe(1)
    const out = String(e.stdout) + String(e.stderr)
    expect(out).toContain(NOT_GATE_EVIDENCE)
    expect(out).toContain('logs (wide): FAIL (scope=explicit_window_privacy_only, sources=4/4, findings=invite_token, coverage=floors_met)')
    for (const v of [SECRET, INVITE, ADDRESS]) expect(out).not.toContain(v)
    for (const args of [[], ['--wide', WIDE_FROM, WIDE_TO]]) {
      let bad
      try { execFileSync(process.execPath, [script, ...args], { env, stdio: 'pipe' }) } catch (err) { bad = err }
      expect(bad?.status).toBe(1)
      expect(String(bad.stderr)).toContain('usage')
    }
  })

  it('the fetch CLI validates --wide before reading any credential (no capture dir, no reader run)', () => {
    const script = path.resolve('scripts/agents/accept-log-fetch.mjs')
    const bin = path.join(dir, 'bin')
    mkdirSync(bin, { mode: 0o700 })
    const marker = path.join(dir, 'reader-ran')
    writeFileSync(path.join(bin, 'op'), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`)
    chmodSync(path.join(bin, 'op'), 0o700)
    const env = { PATH: `${bin}:/usr/bin:/bin`, TF_CHANNEL_DIR: dir }
    for (const args of [['--wide', 'yesterday', 'today'], ['--wide', '2026-12-04T00:00:00Z', WIDE_TO], ['--wide', WIDE_FROM]]) {
      let e
      try { execFileSync(process.execPath, [script, '--op-ref', 'op://invented/item/field', ...args], { env, stdio: 'pipe' }) } catch (err) { e = err }
      expect(e?.status).toBe(1)
    }
    expect(() => statSync(marker)).toThrow()
    expect(() => statSync(path.join(dir, WIDE_CAPTURE_DIR))).toThrow()
  })
})
