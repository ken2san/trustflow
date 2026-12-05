import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, writeSync, chmodSync, rmSync, realpathSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assembleBundle, normalizeTimestamp, runWindow, BUNDLE_FILE, MAX_ROWS } from '../../scripts/agents/accept-log-intake.mjs'
import { auditAcceptLogs, ROUTE_PATH } from '../../scripts/agents/accept-log-audit.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// Log intake, offline, on invented captures only: every id, secret, address
// and row is fabricated, shaped like the documented ClickHouse `logs` rows
// (naive UTC timestamps, a flat log_attributes map). Nothing is fetched.

const REF = 'yqjtawffpesplqyurlpj'
const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const EID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const SECRET = 'f3'.repeat(32)
const ADDRESS = 'invented-counterpart@example.test'
const STARTED = '2026-12-05T12:59:57.000Z'
const SENT = '2026-12-05T13:00:00.000Z'
const DONE = '2026-12-05T13:00:02.000Z'
const WIN_FROM = '2026-12-05T12:59:52.000Z' // STARTED - 5s
const WIN_TO = '2026-12-05T13:01:02.000Z' // DONE + 60s
const FETCHED = '2026-12-05T13:05:00.000Z' // after WIN_TO + 120s
const NOW = Date.parse(FETCHED) + 1_000
// ClickHouse-style naive UTC with microseconds, e.g. '2026-12-05 13:00:01.123456'
const naive = sOffset => `${new Date(Date.parse(SENT) + sOffset * 1000).toISOString().slice(0, 19).replace('T', ' ')}.123456`

const writePrivate = (file, content) => {
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  chmodSync(file, 0o600)
}
const capture = (source, rows, over = {}) => ({ source, status: 'ok', project_ref: REF, window_from: WIN_FROM, window_to: WIN_TO,
  fetched_at: FETCHED, row_limit: 1000, truncated: false, completeness: { method: 'count_query', total_count: rows.length }, rows, ...over })
const anchorRow = () => ({ timestamp: naive(1), pathname: ROUTE_PATH, status_code: 201, execution_id: 'exec-invented-0001',
  function_id: 'fn-invented-0001', event_message: 'POST | 201', log_attributes: { 'request.path': ROUTE_PATH, 'response.status_code': '201' } })
const captures = () => ({
  edge_logs: capture('edge_logs', [{ timestamp: naive(-2), event_message: 'POST | 200 | /functions/v1/validate-invite-token', log_attributes: { 'request.path': '/functions/v1/validate-invite-token' } }]),
  function_edge_logs: capture('function_edge_logs', [anchorRow()]),
  function_logs: capture('function_logs', [{ timestamp: 1796475601000000, execution_id: 'exec-invented-0001', function_id: 'fn-invented-0001', event_message: 'booted' }]),
  postgres_logs: capture('postgres_logs', [{ timestamp: '2026-12-05T13:00:01.500Z', event_message: 'statement ok' }]),
})

let dir, cap
const writeCaptures = (c = captures()) => { for (const [name, body] of Object.entries(c)) writePrivate(path.join(cap, `${name}.json`), body) }
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-log-intake-')))
  chmodSync(dir, 0o700)
  cap = path.join(dir, 'capture')
  mkdirSync(cap, { mode: 0o700 })
  chmodSync(cap, 0o700)
  writePrivate(path.join(dir, 'grant'), `${GID}.${SECRET}\n`)
  writePrivate(path.join(dir, 'accept.json'), { run: 'r11-6-test', grant_id: GID, invite_token: INVITE, publishable_key: 'sb_publishable_invented' })
  writePrivate(path.join(dir, 'normal-accept.json'), { mode: 'normal-only', run: 'r11-6-test', grant_id: GID, contract_id: CID, event_id: EID,
    outcome: 'accepted', started_at: STARTED, accept_sent_at: SENT, finished_at: DONE })
  writePrivate(path.join(dir, 'privacy.json'), { counterpart_address: ADDRESS })
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const intake = (opts = {}) => assembleBundle({ dir, nowMs: NOW, ...opts })
const leftovers = () => readdirSync(dir).filter(n => n.endsWith('.tmp'))
const bundle = () => JSON.parse(readFileSync(path.join(dir, BUNDLE_FILE), 'utf8'))
const bundleExists = () => { try { statSync(path.join(dir, BUNDLE_FILE)); return true } catch { return false } }

describe('positive log intake (invented captures, offline)', () => {
  it('computes the fetch window from started_at (before the preview) to finished_at + 60s', () => {
    const w = runWindow(dir)
    expect(new Date(w.fromMs).toISOString()).toBe(WIN_FROM)
    expect(new Date(w.toMs).toISOString()).toBe(WIN_TO)
    expect(new Date(w.earliestFetchMs).toISOString()).toBe('2026-12-05T13:03:02.000Z')
  })

  it('assembles four captures into a 0600 bundle the reviewed verifier accepts', () => {
    writeCaptures()
    expect(intake()).toEqual({ ok: true, labels: [], counts: { edge_logs: 1, function_edge_logs: 1, function_logs: 1, postgres_logs: 1 } })
    expect(statSync(path.join(dir, BUNDLE_FILE)).mode & 0o7777).toBe(0o600)
    const fe = bundle().sources.function_edge_logs.rows[0]
    expect(fe.timestamp).toBe('2026-12-05T13:00:01.123Z')
    expect(fe.timestamp_raw).toBe(naive(1))
    expect(auditAcceptLogs({ dir, logs: bundle(), nowMs: NOW })).toMatchObject({
      ok: true, scope: 'supplied_window_only', anchor: 'unverified_window_match', join: 'verified', findings: [] })
  })

  it('keeps every other row field unchanged, so the verifier still sees a leak', () => {
    const c = captures()
    c.postgres_logs.rows.push({ timestamp: naive(1), log_attributes: { 'request.search': `?email=${encodeURIComponent(ADDRESS)}` } })
    c.postgres_logs.completeness.total_count = c.postgres_logs.rows.length
    writeCaptures(c)
    expect(intake().ok).toBe(true)
    const r = auditAcceptLogs({ dir, logs: bundle(), nowMs: NOW })
    expect(r.ok).toBe(false)
    expect(r.findings).toContain('counterpart_address')
  })

  it.each([
    ['a missing capture', c => { delete c.postgres_logs }, 'missing:postgres_logs'],
    ['a capture for another source', c => { c.edge_logs.source = 'auth_logs' }, 'malformed:edge_logs'],
    ['a capture without rows', c => { delete c.edge_logs.rows }, 'malformed:edge_logs'],
    ['a failed fetch', c => { c.edge_logs.status = 'error' }, 'status_not_ok:edge_logs'],
    ['another project', c => { c.edge_logs.project_ref = 'fqgpzhwvvfsxswlnbbgg' }, 'wrong_project:edge_logs'],
    ['a window starting at accept_sent_at (misses the preview)', c => { c.edge_logs.window_from = '2026-12-05T12:59:55.000Z' }, 'window_not_covered:edge_logs'],
    ['a window ending early', c => { c.edge_logs.window_to = DONE }, 'window_not_covered:edge_logs'],
    ['a window without a zone', c => { c.edge_logs.window_from = '2026-12-05 12:00:00' }, 'window_not_covered:edge_logs'],
    ['a window over 24 hours', c => { c.edge_logs.window_from = '2026-12-04T12:00:00.000Z' }, 'window_too_long:edge_logs'],
    ['a fetch before ingestion settled', c => { c.edge_logs.fetched_at = '2026-12-05T13:02:00.000Z' }, 'stale_or_early_fetch:edge_logs'],
    ['a fetch time in the future', c => { c.edge_logs.fetched_at = '2026-12-06T13:00:00.000Z' }, 'stale_or_early_fetch:edge_logs'],
    ['no row limit stated', c => { delete c.edge_logs.row_limit }, 'malformed:edge_logs'],
    ['truncation claimed', c => { c.edge_logs.truncated = true }, 'truncated:edge_logs'],
    ['truncation not stated', c => { delete c.edge_logs.truncated }, 'truncated:edge_logs'],
    ['a full page (rows == row_limit)', c => { c.edge_logs.row_limit = 1 }, 'truncated:edge_logs'],
    ['too many rows', c => { c.edge_logs.row_limit = MAX_ROWS + 10; c.edge_logs.rows = Array.from({ length: MAX_ROWS + 1 }, () => ({ timestamp: naive(1) })); c.edge_logs.completeness.total_count = MAX_ROWS + 1 }, 'oversized:edge_logs'],
    ['no completeness evidence (success and a short page are not proof)', c => { delete c.edge_logs.completeness }, 'completeness_unproven:edge_logs'],
    ['completeness recorded as unknown', c => { c.edge_logs.completeness = { method: 'unknown' } }, 'completeness_unproven:edge_logs'],
    ['completeness by another method', c => { c.edge_logs.completeness = { method: 'row_count', total_count: 1 } }, 'completeness_unproven:edge_logs'],
    ['a count above the rows captured (service-side cap)', c => { c.edge_logs.completeness.total_count = 2 }, 'completeness_unproven:edge_logs'],
    ['a non-integer count', c => { c.edge_logs.completeness.total_count = '1' }, 'completeness_unproven:edge_logs'],
    ['a row whose timestamp_raw normalization would overwrite', c => { c.function_edge_logs.rows[0].timestamp_raw = 'invented-original-value' }, 'field_collision:function_edge_logs'],
    ['a millisecond timestamp (ambiguous)', c => { c.postgres_logs.rows[0].timestamp = 1764939601000 }, 'timestamp_unrecognized:postgres_logs'],
    ['a local-looking timestamp string', c => { c.postgres_logs.rows[0].timestamp = 'Sat Dec 05 2026 08:00:01' }, 'timestamp_unrecognized:postgres_logs'],
    ['a row without a timestamp', c => { delete c.postgres_logs.rows[0].timestamp }, 'timestamp_unrecognized:postgres_logs'],
    ['a row that is not an object', c => { c.postgres_logs.rows.push('raw text line'); c.postgres_logs.completeness.total_count = 2 }, 'timestamp_unrecognized:postgres_logs'],
  ])('fails closed and writes nothing on %s', (_l, mutate, label) => {
    const c = captures()
    mutate(c)
    writeCaptures(c)
    const r = intake()
    expect(r.ok).toBe(false)
    expect(r.labels).toContain(label)
    expect(bundleExists()).toBe(false)
  })

  it('fails closed on malformed JSON, a non-0600 file, a symlink, and an oversized file', () => {
    writeCaptures()
    writePrivate(path.join(cap, 'edge_logs.json'), '{not json')
    expect(intake().labels).toContain('malformed:edge_logs')
    writeCaptures()
    chmodSync(path.join(cap, 'edge_logs.json'), 0o644)
    expect(intake().labels).toContain('unsafe_file:edge_logs')
    writeCaptures()
    rmSync(path.join(cap, 'edge_logs.json'))
    symlinkSync(path.join(cap, 'postgres_logs.json'), path.join(cap, 'edge_logs.json'))
    expect(intake().labels).toContain('missing:edge_logs')
    rmSync(path.join(cap, 'edge_logs.json'))
    writePrivate(path.join(cap, 'edge_logs.json'), 'x'.repeat(16 * 1024 * 1024 + 1))
    expect(intake().labels).toContain('oversized:edge_logs')
    expect(bundleExists()).toBe(false)
  })

  it('keeps an existing timestamp_raw when no normalization is needed (ISO timestamp)', () => {
    const c = captures()
    c.postgres_logs.rows[0].timestamp_raw = 'invented-original-value'
    writeCaptures(c)
    expect(intake().ok).toBe(true)
    expect(bundle().sources.postgres_logs.rows[0]).toEqual({ timestamp: '2026-12-05T13:00:01.500Z', event_message: 'statement ok', timestamp_raw: 'invented-original-value' })
  })

  it('caps actual reads at the remaining aggregate budget, counting real bytes', () => {
    writeCaptures()
    const sizes = Object.keys(captures()).map(n => statSync(path.join(cap, `${n}.json`)).size)
    const sum = sizes.reduce((a, b) => a + b, 0)
    expect(intake({ limits: { file: 1_000_000, total: sum } }).ok).toBe(true)
    rmSync(path.join(dir, BUNDLE_FILE))
    const r = intake({ limits: { file: 1_000_000, total: sum - 1 } })
    expect(r.ok).toBe(false)
    expect(r.labels).toContain('oversized:total')
    const small = intake({ limits: { file: Math.min(...sizes) - 1, total: 10_000_000 } })
    expect(small.labels.some(l => l.startsWith('oversized:'))).toBe(true)
    expect(bundleExists()).toBe(false)
  })

  it.each([
    ['per-file cap below the remaining budget', big => ({ file: big - 1, total: 10_000_000 })],
    ['per-file cap equal to the remaining budget', big => ({ file: big - 1, total: big - 1 })],
    ['remaining budget below the per-file cap', big => ({ file: 10_000_000, total: big - 1 })],
  ])('stops the whole assembly on an oversized first source followed by valid ones (%s)', (_l, limitsFor) => {
    const c = captures()
    c.edge_logs.rows.push({ timestamp: naive(1), event_message: 'x'.repeat(5_000) })
    c.edge_logs.completeness.total_count = c.edge_logs.rows.length
    writeCaptures(c)
    const names = Object.keys(c)
    expect(names[0]).toBe('edge_logs')
    const sizes = names.map(n => statSync(path.join(cap, `${n}.json`)).size)
    const big = sizes[0]
    expect(Math.max(...sizes.slice(1))).toBeLessThan(big - 1) // the others fit any of these limits on their own
    const r = intake({ limits: limitsFor(big) })
    expect(r.ok).toBe(false)
    expect(r.labels[0]).toBe('oversized:edge_logs')
    expect(r.labels.filter(l => !l.startsWith('oversized:'))).toEqual([]) // no later source was read
    expect(r.counts).toEqual({})
    expect(bundleExists()).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('rejects a FIFO capture without blocking', () => {
    writeCaptures()
    rmSync(path.join(cap, 'edge_logs.json'))
    execFileSync('mkfifo', ['-m', '600', path.join(cap, 'edge_logs.json')])
    const r = intake()
    expect(r.labels).toContain('unsafe_file:edge_logs')
    expect(bundleExists()).toBe(false)
  })

  it('publishes nothing and leaves no temp file when the staged write fails', () => {
    writeCaptures()
    const r = intake({ write: () => { throw new Error('invented disk failure') } })
    expect(r).toMatchObject({ ok: false, labels: ['publish_failed'] })
    expect(bundleExists()).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('publishes nothing on a short write that makes no progress', () => {
    writeCaptures()
    let calls = 0
    const r = intake({ write: () => { calls += 1; return 0 } })
    expect(calls).toBe(1)
    expect(r).toMatchObject({ ok: false, labels: ['publish_failed'] })
    expect(bundleExists()).toBe(false)
    expect(leftovers()).toEqual([])
  })

  it('never clobbers a bundle created between the check and the publish', () => {
    writeCaptures()
    const dest = path.join(dir, BUNDLE_FILE)
    const r = intake({ write: (fd, buf, off, len) => {
      try { statSync(dest) } catch { writeFileSync(dest, 'invented existing bundle', { mode: 0o600 }) }
      return writeSync(fd, buf, off, len)
    } })
    expect(r).toMatchObject({ ok: false, labels: ['bundle_exists'] })
    expect(readFileSync(dest, 'utf8')).toBe('invented existing bundle')
    expect(leftovers()).toEqual([])
  })

  it('refuses a capture dir or channel dir that is not 0700', () => {
    writeCaptures()
    chmodSync(cap, 0o755)
    expect(() => intake()).toThrow(ClientError)
    chmodSync(cap, 0o700)
    chmodSync(dir, 0o750)
    expect(() => intake()).toThrow(ClientError)
    chmodSync(dir, 0o700)
  })

  it('never overwrites an existing bundle', () => {
    writeCaptures()
    expect(intake().ok).toBe(true)
    expect(intake()).toMatchObject({ ok: false, labels: ['bundle_exists'] })
  })

  it.each([
    [{ outcome: 'unknown' }], [{ started_at: undefined }], [{ started_at: '2026-12-05T13:00:01.000Z' }], [{ finished_at: '2026-12-05 13:00:02' }],
  ])('refuses a run state that is not an ordered accepted normal-only run: %j', (over) => {
    writePrivate(path.join(dir, 'normal-accept.json'), { mode: 'normal-only', grant_id: GID, contract_id: CID, event_id: EID,
      outcome: 'accepted', started_at: STARTED, accept_sent_at: SENT, finished_at: DONE, ...over })
    writeCaptures()
    expect(() => intake()).toThrow(/normal-accept\.json/)
  })

  it.each([
    ['2026-12-05T13:00:01Z', '2026-12-05T13:00:01Z'],
    ['2026-12-05T08:00:01-05:00', '2026-12-05T08:00:01-05:00'],
    ['2026-12-05 13:00:01', '2026-12-05T13:00:01.000Z'],
    ['2026-12-05 13:00:01.987654', '2026-12-05T13:00:01.987Z'],
    [1796475601987654, '2026-12-05T13:00:01.987Z'],
    [1796475601987, null], [1796475601, null], ['2026-12-05', null], [null, null], [1796475601987654.5, null],
  ])('normalizes timestamp %j to %j', (input, expected) => {
    expect(normalizeTimestamp(input)).toBe(expected)
  })

  it('the CLI prints labels and counts only, and --window prints only non-secret fetch parameters', () => {
    const script = path.resolve('scripts/agents/accept-log-intake.mjs')
    const env = { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }
    const w = execFileSync(process.execPath, [script, '--window'], { env, encoding: 'utf8' })
    expect(w).toContain(`window_from=${WIN_FROM}`)
    expect(w).toContain(`window_to=${WIN_TO}`)
    const c = captures()
    c.edge_logs.rows.push({ timestamp: naive(1), event_message: `invite ${INVITE} ${ADDRESS}` })
    writeCaptures(c)
    let out
    try { out = execFileSync(process.execPath, [script], { env, encoding: 'utf8', stdio: 'pipe' }) } catch (e) { out = String(e.stdout) + String(e.stderr) }
    for (const text of [w, out]) for (const v of [SECRET, INVITE, ADDRESS, GID, CID, EID]) expect(text).not.toContain(v)
    let argErr
    try { execFileSync(process.execPath, [script, 'extra'], { env, stdio: 'pipe' }) } catch (e) { argErr = e }
    expect(argErr?.status).toBe(1)
    let envErr
    try { execFileSync(process.execPath, [script, '--window'], { env: { ...env, SUPABASE_ACCESS_TOKEN: 'x' }, stdio: 'pipe' }) } catch (e) { envErr = e }
    expect(envErr?.status).toBe(1)
  })
})
