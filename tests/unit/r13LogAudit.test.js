import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MARKED_STEPS, auditR13Logs, readCorrelations, readNeedles, runDirs, runR13Audit, summary } from '../../scripts/agents/r13-log-audit.mjs'
import { INGEST_LAG_MS, REQUIRED_LOG_SOURCES } from '../../scripts/agents/accept-log-audit.mjs'

const RUN = 'r13-01'
const CONTRACT = '33333333-3333-4333-8333-333333333333'
const G = {
  cp_accept: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', owner: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  cp_post: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', cp_short: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
}
const S = { cp_accept: 'a1'.repeat(32), owner: 'b2'.repeat(32), cp_post: 'c3'.repeat(32), cp_short: 'd4'.repeat(32) }
const CANARY = 'e5'.repeat(32)
const INVITE = '44444444-4444-4444-8444-444444444444'
const ADDRESS = 'Counterpart-R13@Example.Invalid'
const UA = { canary: `trustflow-r116-canary/${'0'.repeat(32)}`, accept: `trustflow-r116-accept/${'1'.repeat(32)}`, owner: `trustflow-r13-owner/${'3'.repeat(32)}`,
  p7a: `trustflow-r13-7a/${'2'.repeat(32)}`, p7b: `trustflow-r13-7b/${'4'.repeat(32)}`, export: `trustflow-r13-export/${'5'.repeat(32)}`,
  revoke: `trustflow-r13-revoke/${'6'.repeat(32)}`, teardown: `trustflow-r13-teardown/${'7'.repeat(32)}` }
const T = n => new Date(Date.parse('2026-12-06T16:00:00.000Z') + n * 60_000).toISOString()
const EV = ['eeeeeeee-0000-4000-8000-000000000001', 'eeeeeeee-0000-4000-8000-000000000002', 'eeeeeeee-0000-4000-8000-000000000003', 'eeeeeeee-0000-4000-8000-000000000004']
const TOKEN = `sbp_${'f'.repeat(40)}`
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex')

let root
const writePrivate = (p, v) => { writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 }); chmodSync(p, 0o600) }
const at = (...p) => path.join(root, ...p)

function correlations(over = {}) {
  return {
    'cp-accept/correlation.json': { run: RUN, grant_id: G.cp_accept, contract_id: CONTRACT, event_id: EV[0], path: '/functions/v1/delegated-counterpart-accept',
      started_at: T(0), canary_user_agent: UA.canary, accept_user_agent: UA.accept, accept_status: 201, finished_at: T(1) },
    'owner/owner-correlation.json': { run: RUN, contract_id: CONTRACT, grant_id: G.owner, started_at: T(5), finished_at: T(6), event_id: EV[1], user_agent: UA.owner, routes: ['delegated-owner-read', 'log-event'] },
    'cp-post/r13-7a-correlation.json': { run: RUN, contract_id: CONTRACT, grant_ids: [G.cp_accept, G.cp_post], started_at: T(7), finished_at: T(8),
      canary_user_agent: UA.p7a, event_id: EV[2], routes: ['delegated-counterpart-read', 'log-event'] },
    'cp-post/r13-7b-correlation.json': { run: RUN, contract_id: CONTRACT, grant_ids: [G.cp_post, G.cp_short], started_at: T(9), finished_at: T(11), event_id: EV[3], user_agent: UA.p7b,
      routes: ['delegated-counterpart-read', 'log-event'] },
    'admin/export-correlation.json': { run: RUN, contract_id: CONTRACT, started_at: T(12), finished_at: T(13), reissue_status: 409, user_agent: UA.export, routes: ['reissue-guest-access'] },
    'admin/revoke-correlation.json': { run: RUN, contract_id: CONTRACT, grant_ids: Object.values(G), started_at: T(14), finished_at: T(15), probe_statuses: 403, user_agent: UA.revoke,
      routes: ['delegated-counterpart-read', 'log-event', 'delegated-owner-read'] },
    'admin/teardown-correlation.json': { run: RUN, contract_id: CONTRACT, started_at: T(16), finished_at: T(18), probe_statuses: 503, user_agent: UA.teardown },
    ...over,
  }
}

function writeRun(over = {}) {
  for (const [f, v] of Object.entries(correlations(over))) if (v !== null) writePrivate(at(f), v)
  writePrivate(at('cp-accept', 'grant'), `${G.cp_accept}.${S.cp_accept}\n`)
  writePrivate(at('owner', 'grant'), `${G.owner}.${S.owner}\n`)
  writePrivate(at('cp-post', 'grant-post'), `${G.cp_post}.${S.cp_post}\n`)
  writePrivate(at('cp-post', 'grant-short'), `${G.cp_short}.${S.cp_short}\n`)
  writePrivate(at('cp-accept', 'canary.secret'), `${CANARY}\n`)
  writePrivate(at('cp-accept', 'accept.json'), { run: RUN, grant_id: G.cp_accept, invite_token: INVITE, publishable_key: 'sb_publishable_x' })
  writePrivate(at('admin', 'fixture-input.json'), { run: RUN, invited_hirer_email: ADDRESS })
}

const FROM = Date.parse(T(0))
const TO = Date.parse(T(18))
const MID = { cp_accept: 0.5, owner: 5.5, phase2a: 7.5, phase2b: 10, export: 12.5, revoke: 14.5, teardown: 17 }
const MARK = { cp_accept_canary: UA.canary, cp_accept_accept: UA.accept, owner: UA.owner, phase2a: UA.p7a, phase2b: UA.p7b, export: UA.export, revoke: UA.revoke, teardown: UA.teardown }
let seq = 0
const edge = (route, status, ua, minute, extra = {}) => ({ id: `r${++seq}`, timestamp: T(minute), source: 'function_edge_logs', event_message: `POST | ${status} | /functions/v1/${route}`,
  log_attributes: { 'request.pathname': `/functions/v1/${route}`, 'response.status_code': String(status), 'request.headers.user_agent': ua, execution_id: `exec-${seq}` }, ...extra })
/** The exact rows each marked step produces, plus the owner agent's unmarked read/append/replay. */
function cleanRows() {
  seq = 0
  const fe = []
  for (const m of MARKED_STEPS) {
    const key = m.step === 'cp_accept' ? `cp_accept_${m.field === 'canary_user_agent' ? 'canary' : 'accept'}` : m.step
    for (const [k, n] of Object.entries(m.expect)) {
      const [route, status] = k.split(' ')
      for (let i = 0; i < n; i += 1) fe.push(edge(route, Number(status), MARK[key], MID[m.step]))
    }
  }
  fe.push(edge('delegated-owner-read', 200, 'node', 5.2), edge('log-event', 201, 'node', 5.3), edge('log-event', 200, 'node', 5.4))
  const joinRow = fe.find(e => e.log_attributes['request.headers.user_agent'] === UA.p7b && e.log_attributes['response.status_code'] === '403')
  return {
    edge_logs: [{ id: 'e1', timestamp: T(3), event_message: 'POST /functions/v1/log-event' }],
    function_edge_logs: fe,
    function_logs: [{ id: 'f1', timestamp: T(10), event_message: `{"delegated_counterpart_read_refusal":"expired","contract_id":"${CONTRACT}","credential_id":"${G.cp_short}"}`,
      log_attributes: { execution_id: joinRow.log_attributes.execution_id } }],
    postgres_logs: [{ id: 'p1', timestamp: T(4), event_message: 'statement: select 1' }],
  }
}
function bundle(rows = cleanRows(), over = {}) {
  const sources = {}
  for (const s of REQUIRED_LOG_SOURCES) {
    sources[s] = { status: 'ok', project_ref: 'yqjtawffpesplqyurlpj', fetched_at: new Date(TO + INGEST_LAG_MS + 1000).toISOString(),
      window_from: new Date(FROM).toISOString(), window_to: new Date(TO).toISOString(), truncated: false, rows: rows[s], ...(over[s] ?? {}) }
  }
  return { sources }
}
const NOW = TO + INGEST_LAG_MS + 60_000

beforeEach(() => {
  root = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-r13-logs-'))), 'run')
  mkdirSync(root, { mode: 0o700 })
  chmodSync(root, 0o700)
  for (const d of ['admin', 'cp-accept', 'owner', 'cp-post']) { mkdirSync(at(d), { mode: 0o700 }); chmodSync(at(d), 0o700) }
})
afterEach(() => rmSync(path.dirname(root), { recursive: true, force: true }))

describe('r13 log audit — correlation', () => {
  it('takes the window from all 7 correlation files: first start to last finish', () => {
    writeRun()
    const corr = readCorrelations(runDirs(root))
    expect(corr).toMatchObject({ run: RUN, contractId: CONTRACT, grants: G, eventIds: EV })
    expect(corr.markers.map(m => m.marker)).toEqual([UA.canary, UA.accept, UA.owner, UA.p7a, UA.p7b, UA.export, UA.revoke, UA.teardown])
    expect(corr.window).toEqual({ fromMs: FROM, toMs: TO, earliestFetchMs: TO + INGEST_LAG_MS })
  })

  it('fails closed on a missing file, another contract, a broken grant chain, a duplicate event, an unfinished row or out-of-order rows', () => {
    const cases = [
      [{ 'admin/teardown-correlation.json': null }, /missing:admin\/teardown-correlation.json/],
      [{ 'admin/export-correlation.json': { ...correlations()['admin/export-correlation.json'], contract_id: '99999999-9999-4999-8999-999999999999' } }, /export.contract_id/],
      [{ 'cp-post/r13-7b-correlation.json': { ...correlations()['cp-post/r13-7b-correlation.json'], grant_ids: [G.cp_accept, G.cp_short] } }, /phase2b.grant_ids/],
      [{ 'admin/revoke-correlation.json': { ...correlations()['admin/revoke-correlation.json'], grant_ids: [G.cp_accept, G.owner, G.cp_post] } }, /revoke.grant_ids/],
      [{ 'owner/owner-correlation.json': { ...correlations()['owner/owner-correlation.json'], event_id: EV[0] } }, /event_ids/],
      [{ 'cp-post/r13-7a-correlation.json': { ...correlations()['cp-post/r13-7a-correlation.json'], finished_at: null } }, /phase2a.times/],
      [{ 'admin/export-correlation.json': { ...correlations()['admin/export-correlation.json'], reissue_status: 200 } }, /export.reissue_status/],
      [{ 'admin/teardown-correlation.json': { started_at: T(16), finished_at: T(18), probe_statuses: 503, user_agent: UA.teardown } }, /teardown.run.*teardown.contract_id/],
      [{ 'admin/export-correlation.json': { ...correlations()['admin/export-correlation.json'], user_agent: UA.revoke } }, /export.user_agent/],
      [{ 'owner/owner-correlation.json': { ...correlations()['owner/owner-correlation.json'], user_agent: undefined } }, /owner.user_agent/],
      [{ 'owner/owner-correlation.json': { ...correlations()['owner/owner-correlation.json'], started_at: T(13), finished_at: T(13) } }, /out_of_order/],
    ]
    for (const [over, re] of cases) {
      rmSync(root, { recursive: true })
      mkdirSync(root, { mode: 0o700 })
      for (const d of ['admin', 'cp-accept', 'owner', 'cp-post']) mkdirSync(at(d), { mode: 0o700 })
      writeRun(over)
      expect(() => readCorrelations(runDirs(root)), String(re)).toThrow(re)
    }
  })

  it('refuses grant files that do not match the correlation ids', () => {
    writeRun()
    writePrivate(at('owner', 'grant'), `${G.cp_post}.${S.cp_post}\n`)
    const dirs = runDirs(root)
    expect(() => readNeedles(dirs, readCorrelations(dirs))).toThrow(/grant_mismatch:owner/)
  })
})

describe('r13 log audit — scan', () => {
  function setup() {
    writeRun()
    const dirs = runDirs(root)
    const corr = readCorrelations(dirs)
    return { corr, needles: readNeedles(dirs, corr) }
  }

  it('passes a clean, complete, run-correlated bundle', () => {
    const { corr, needles } = setup()
    const r = auditR13Logs({ logs: bundle(), corr, needles, nowMs: NOW })
    expect(r).toMatchObject({ ok: true, runCorrelated: true, findings: [] })
    expect(r.sourcesChecked).toEqual(REQUIRED_LOG_SOURCES)
  })

  it('finds every kind of leak, raw or URL-encoded, in any source', () => {
    const { corr, needles } = setup()
    const leaks = [
      ['grant_token', `${G.cp_short}.${S.cp_short}`],
      ['grant_secret_sha256', sha(S.owner)],
      ['secret_window', `x${S.cp_post.slice(10, 20)}x`],
      ['canary_secret_sha256', sha(CANARY)],
      ['invite_token', INVITE],
      ['invite_sha256', sha(INVITE)],
      ['counterpart_address', ADDRESS.toLowerCase()],
      ['email_address', 'someone.else@example.org'],
      ['guest_token', 'guest_access_token=0123456789abcdef'],
      ['grant_header_value', '"x-trustflow-grant": "aaaa0000bbbb"'],
      ['grant_token', encodeURIComponent(`${G.cp_accept}.${S.cp_accept}`).replace(/\./g, '%2E')],
    ]
    for (const [label, text] of leaks) {
      for (const source of REQUIRED_LOG_SOURCES) {
        const rows = cleanRows()
        rows[source] = [...rows[source], { id: 'leak', timestamp: T(3), event_message: text }]
        const r = auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
        expect(r.ok, `${label} in ${source}`).toBe(false)
        expect(r.findings, `${label} in ${source}`).toContain(label)
      }
    }
  })

  it('binds each step to exactly its marked (route, status) rows and rejects unrelated observations', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    const clean = run(cleanRows())
    expect(clean.anchors.phase2b).toEqual({ rows: 6, joined: 1, bound: true })
    expect(clean.anchors.owner_agent).toEqual({ binding: 'window_only', bound: true })

    // Route paths alone, with no marker, bind nothing (the old weakness).
    const unmarked = cleanRows()
    unmarked.function_edge_logs = unmarked.function_edge_logs.map(e => ({ ...e, log_attributes: { ...e.log_attributes, 'request.headers.user_agent': 'curl/8' } }))
    const r0 = run(unmarked)
    expect(r0.runCorrelated).toBe(false)
    for (const step of ['cp_accept_canary', 'owner', 'phase2a', 'export', 'teardown']) expect(r0.findings).toContain(`anchor_mismatch:${step}`)

    const cases = [
      ['a missing request', rows => { rows.function_edge_logs = rows.function_edge_logs.filter(e => !(e.log_attributes['request.headers.user_agent'] === UA.export)) }, 'anchor_mismatch:export'],
      ['an extra request', rows => { rows.function_edge_logs.push(edge('log-event', 201, UA.revoke, 14.5)) }, 'anchor_mismatch:revoke'],
      ['a wrong outcome', rows => { const e = rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.teardown); e.log_attributes['response.status_code'] = '403' }, 'anchor_mismatch:teardown'],
      ['a marker outside its step', rows => { rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.owner).timestamp = T(9) }, 'anchor_outside_step:owner'],
      ['no execution id', rows => { delete rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.p7a).log_attributes.execution_id }, 'anchor_without_execution:phase2a'],
      ['conflicting UA aliases', rows => { const e = rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.accept); e.request = { headers: { user_agent: 'other' } } }, 'anchor_mismatch:cp_accept_accept'],
      ['a join naming another contract', rows => { rows.function_logs[0].event_message = rows.function_logs[0].event_message.replace(CONTRACT, '99999999-9999-4999-8999-999999999999') }, 'join_conflict:phase2b'],
      ['a join naming a foreign grant', rows => { rows.function_logs[0].event_message = rows.function_logs[0].event_message.replace(G.cp_short, '99999999-9999-4999-8999-999999999999') }, 'join_conflict:phase2b'],
      ['owner agent requests absent', rows => { rows.function_edge_logs = rows.function_edge_logs.filter(e => e.log_attributes['request.headers.user_agent'] !== 'node') }, 'owner_agent_requests_missing'],
    ]
    for (const [name, mutate, label] of cases) {
      const rows = cleanRows()
      mutate(rows)
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.runCorrelated, name).toBe(false)
      expect(r.findings, name).toContain(label)
    }
  })

  it('fails on truncated, missing, uncovered or early sources', () => {
    const { corr, needles } = setup()
    expect(auditR13Logs({ logs: bundle(undefined, { postgres_logs: { truncated: true } }), corr, needles, nowMs: NOW }).findings).toContain('truncated_or_unstated:postgres_logs')
    const missing = bundle()
    delete missing.sources.function_logs
    expect(auditR13Logs({ logs: missing, corr, needles, nowMs: NOW }).findings).toContain('missing_source:function_logs')
    expect(auditR13Logs({ logs: bundle(undefined, { edge_logs: { window_to: T(17) } }), corr, needles, nowMs: NOW }).findings).toContain('window_not_covered:edge_logs')
    expect(auditR13Logs({ logs: bundle(undefined, { edge_logs: { fetched_at: T(19) } }), corr, needles, nowMs: NOW }).findings).toContain('stale_or_early_fetch:edge_logs')
  })
})

describe('r13 log audit — fetch, intake and audit end to end (fake Management API)', () => {
  function fakeApi(rows = cleanRows()) {
    const urls = []
    const fetchImpl = async (url, init) => {
      urls.push({ url, auth: init.headers.Authorization })
      const u = new URL(url)
      const sql = u.searchParams.get('sql')
      const source = /where source = '([a-z_]+)'/.exec(sql)[1]
      const result = sql.includes('count(*)') ? [{ total_count: rows[source].length }] : rows[source]
      return new Response(JSON.stringify({ result, error: null }), { status: 200 })
    }
    return { urls, fetchImpl }
  }

  it('fetches the 4 sources over the correlation window into 0600 captures, assembles once, and passes', async () => {
    writeRun()
    const api = fakeApi()
    const r = await runR13Audit({ dir: root, token: TOKEN, fetchImpl: api.fetchImpl, now: () => NOW })
    expect(summary(r)).toBe(`logs: PASS (sources=4/4 [${REQUIRED_LOG_SOURCES.join(',')}], truncated=false, window=[${new Date(FROM).toISOString()}..${new Date(TO).toISOString()}], run_correlated=true, findings=none)`)
    expect(api.urls).toHaveLength(8)
    for (const { url, auth } of api.urls) {
      const u = new URL(url)
      expect(u.origin + u.pathname).toBe('https://api.supabase.com/v1/projects/yqjtawffpesplqyurlpj/analytics/endpoints/logs')
      expect(u.searchParams.get('iso_timestamp_start')).toBe(new Date(FROM).toISOString())
      expect(u.searchParams.get('iso_timestamp_end')).toBe(new Date(TO).toISOString())
      expect(auth).toBe(`Bearer ${TOKEN}`)
      for (const s of [...Object.values(S), INVITE, ADDRESS, ...Object.values(G)]) expect(url).not.toContain(s)
    }
    for (const f of readdirSync(at('admin', 'capture'))) expect(statSync(at('admin', 'capture', f)).mode & 0o7777).toBe(0o600)
    expect(statSync(at('admin', 'logs.fetched.json')).mode & 0o7777).toBe(0o600)
    expect(readFileSync(at('admin', 'logs.fetched.json'), 'utf8')).not.toContain(TOKEN)

    const again = await runR13Audit({ dir: root, token: TOKEN, fetchImpl: api.fetchImpl, now: () => NOW })
    expect(again.ok).toBe(true)
    expect(api.urls).toHaveLength(8)
  })

  it('refuses to fetch before fetch_not_before and reports a leak found after fetch as FAIL', async () => {
    writeRun()
    await expect(runR13Audit({ dir: root, token: TOKEN, fetchImpl: fakeApi().fetchImpl, now: () => TO + 1000 })).rejects.toThrow(/fetch_not_before/)
    const rows = cleanRows()
    rows.function_logs.push({ id: 'leak', timestamp: T(10), event_message: `grant ${G.cp_post}.${S.cp_post}` })
    const r = await runR13Audit({ dir: root, token: TOKEN, fetchImpl: fakeApi(rows).fetchImpl, now: () => NOW })
    expect(r.ok).toBe(false)
    expect(summary(r)).toMatch(/^logs: FAIL .*findings=.*grant_token/)
    expect(summary(r)).not.toContain(S.cp_post)
  })
})
