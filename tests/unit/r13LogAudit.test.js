import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { JOIN_REQUIRED, MARKED_STEPS, ROW4_UNMARKED, SYNTHETIC_TEARDOWN_GRANT, auditR13Logs, readCorrelations, readNeedles, runDirs, runR13Audit, summary } from '../../scripts/agents/r13-log-audit.mjs'
import { INGEST_LAG_MS, REQUIRED_LOG_SOURCES } from '../../scripts/agents/accept-log-audit.mjs'
import { FAKE_GRANT } from '../../scripts/agents/r13-fixture-helper.mjs'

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
const UA = { canary: `trustflow-r116-canary/${'0'.repeat(32)}`, accept: `trustflow-r116-accept/${'1'.repeat(32)}`, owner: `trustflow-r13-owner/${'3'.repeat(32)}`, ownerAgent: `trustflow-r13-owner-agent/${'8'.repeat(32)}`,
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
    'owner/owner-correlation.json': { run: RUN, contract_id: CONTRACT, grant_id: G.owner, started_at: T(5), finished_at: T(6), event_id: EV[1], user_agent: UA.owner, agent_user_agent: UA.ownerAgent, routes: ['delegated-owner-read', 'log-event'] },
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
const MARK = { cp_accept_canary: UA.canary, cp_accept_accept: UA.accept, owner_agent: UA.ownerAgent, owner: UA.owner, phase2a: UA.p7a, phase2b: UA.p7b, export: UA.export, revoke: UA.revoke, teardown: UA.teardown }
let seq = 0
/**
 * A function_edge_logs row shaped like the hosted capture: execution_id names
 * the ISOLATE (one per route here, shared by every request it serves), and
 * request_id is per request.
 */
const edge = (route, status, ua, minute, extra = {}) => ({ id: `r${++seq}`, timestamp: T(minute), source: 'function_edge_logs', event_message: `POST | ${status} | /functions/v1/${route}`,
  log_attributes: { 'request.pathname': `/functions/v1/${route}`, 'response.status_code': String(status), 'request.headers.user_agent': ua, execution_id: `iso-${route}`,
    request_id: `req-${seq}`, function_id: `fn-${route}`, 'request.method': 'POST' }, ...extra })
const labelOf = m => m.step === 'cp_accept' ? `cp_accept_${m.field === 'canary_user_agent' ? 'canary' : 'accept'}`
  : m.field === 'agent_user_agent' ? 'owner_agent' : m.step
const routeKey = e => `${e.log_attributes['request.pathname'].split('/').pop()} ${e.log_attributes['response.status_code']}`
const routeOf = e => e.log_attributes['request.pathname'].split('/').pop()
/** A function_logs line: the isolate's id and function, and (as hosted) the isolate's BOOT request_id, not the request's own. */
const fnLog = (e, text, bootReq) => ({ id: `f${++seq}`, timestamp: e.timestamp, event_message: text,
  log_attributes: { execution_id: e.log_attributes.execution_id, function_id: e.log_attributes.function_id, request_id: bootReq, level: 'warning', event_type: 'Log' } })
const ROW4_NODE = [['validate-invite-token', 200], ['delegated-counterpart-accept', 403], ['delegated-counterpart-accept', 403],
  ['delegated-counterpart-accept', 200], ['delegated-counterpart-accept', 403], ['delegated-counterpart-accept', 409], ['validate-invite-token', 410]]
/**
 * The rows a clean run produces: each marked step's exact rows, the reused Row 4
 * agent's 7 unmarked (default Node User-Agent) rows in the Row 4 window, and per
 * isolate a boot line, one handler refusal record per 403, and a shutdown line.
 */
function cleanRows() {
  seq = 0
  const fe = []
  for (const m of MARKED_STEPS) {
    for (const [k, n] of Object.entries(m.expect)) {
      const [route, status] = k.split(' ')
      for (let i = 0; i < n; i += 1) fe.push(edge(route, Number(status), MARK[labelOf(m)], MID[m.step]))
    }
  }
  // The two "mixed" checks present a bearer (the publishable key): the capture shows it as request.sb.apikey.authorization.*.
  let mixed = 0
  for (const [route, status] of ROW4_NODE) {
    const e = edge(route, status, 'node', MID.cp_accept)
    if (route === 'delegated-counterpart-accept' && status === 403 && mixed++ > 0) e.log_attributes['request.sb.apikey.authorization.prefix'] = 'sb_publishable_'
    fe.push(e)
  }
  const fl = []
  const boot = new Map()
  for (const e of fe) {
    const iso = e.log_attributes.execution_id
    if (!boot.has(iso)) {
      boot.set(iso, e.log_attributes.request_id)
      fl.push({ ...fnLog(e, 'booted (time: 25ms)', e.log_attributes.request_id), log_attributes: { ...fnLog(e, '', e.log_attributes.request_id).log_attributes, level: 'log', event_type: 'Boot' } })
    }
    const field = JOIN_REQUIRED[routeKey(e)]
    const accept = routeOf(e) === 'delegated-counterpart-accept'
    if (field) fl.push(fnLog(e, JSON.stringify({ fn: routeOf(e), [field]: 'refused', contract_id: accept ? null : CONTRACT, credential_id: accept ? null : G.cp_post }), boot.get(iso)))
  }
  for (const [iso, req] of boot) {
    const e = fe.find(x => x.log_attributes.execution_id === iso)
    fl.push({ ...fnLog(e, 'shutdown', req), log_attributes: { ...fnLog(e, '', req).log_attributes, level: 'log', event_type: 'Shutdown' } })
  }
  return {
    edge_logs: [{ id: 'e1', timestamp: T(3), event_message: 'POST /functions/v1/log-event' }],
    function_edge_logs: fe,
    function_logs: fl,
    postgres_logs: [{ id: 'p1', timestamp: T(4), event_message: 'statement: select 1' }],
  }
}
const markedRows = (rows, ua) => rows.function_edge_logs.filter(e => e.log_attributes['request.headers.user_agent'] === ua)
/** The first refusal record in the isolate serving `route` (records cannot be tied to one request). */
const refusalLine = (rows, route) => rows.function_logs.find(l => l.log_attributes.execution_id === `iso-${route}` && /_refusal"/.test(l.event_message))
const EXPECTED_JOINS = (() => {
  const all = cleanRows().function_edge_logs
  const required = all.filter(e => JOIN_REQUIRED[routeKey(e)]).length
  return { rows: all.length, required, joined: required, unverifiable: all.length - required }
})()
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
    expect(corr.markers.map(m => m.marker)).toEqual([UA.canary, UA.accept, UA.ownerAgent, UA.owner, UA.p7a, UA.p7b, UA.export, UA.revoke, UA.teardown])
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
      [{ 'owner/owner-correlation.json': { ...correlations()['owner/owner-correlation.json'], agent_user_agent: undefined } }, /owner.agent_user_agent/],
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

  it('passes a clean, capture-shaped bundle: isolates shared, refusals balanced per isolate, 2xx unverifiable (partial)', () => {
    const { corr, needles } = setup()
    const rows = cleanRows()
    // The shape of the hosted capture: many requests per execution_id; function_logs carry the boot request_id.
    const isoCount = new Set(rows.function_edge_logs.map(e => e.log_attributes.execution_id)).size
    expect(isoCount).toBeLessThan(rows.function_edge_logs.length)
    const r = auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    expect(r).toMatchObject({ ok: true, runCorrelated: 'partial', joins: EXPECTED_JOINS, findings: [] })
    expect(r.sourcesChecked).toEqual(REQUIRED_LOG_SOURCES)
    expect(r.anchors.phase2b).toEqual({ rows: 6, joined: 3, required: 3, unverifiable: 3, bound: true })
    expect(r.anchors.owner_agent).toEqual({ rows: 3, joined: 0, required: 0, unverifiable: 3, bound: true })
    expect(r.anchors.cp_accept_unmarked).toEqual({ rows: 7, joined: 3, required: 3, unverifiable: 4, bound: true })
    expect(ROW4_UNMARKED).toEqual({ 'validate-invite-token 200': 1, 'delegated-counterpart-accept 403': 3, 'delegated-counterpart-accept 200': 1,
      'delegated-counterpart-accept 409': 1, 'validate-invite-token 410': 1 })
  })

  it('a missing, extra, unstructured or invalid refusal record unbalances its isolate: FAIL', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    const missing = cleanRows()
    missing.function_logs = missing.function_logs.filter(l => l !== refusalLine(missing, 'delegated-owner-read'))
    const r1 = run(missing)
    expect(r1).toMatchObject({ ok: false, runCorrelated: 'none' })
    expect(r1.findings).toEqual(expect.arrayContaining(['join_count_mismatch:delegated_read_refusal', 'join_missing:revoke']))
    expect(r1.anchors.revoke).toMatchObject({ rows: 5, required: 5, joined: 4 })

    const extra = cleanRows()
    extra.function_logs.push({ ...refusalLine(extra, 'log-event'), id: 'dup' })
    expect(run(extra).findings).toEqual(expect.arrayContaining(['join_count_mismatch:delegated_refusal', 'join_missing:phase2a', 'join_missing:revoke']))

    // A record in an isolate that served no 403 of its kind (e.g. another run's refusal) is extra too.
    const stray = cleanRows()
    const iso = stray.function_edge_logs.find(e => routeOf(e) === 'reissue-guest-access')
    stray.function_logs.push(fnLog(iso, JSON.stringify({ fn: 'reissue-guest-access', delegated_refusal: 'x', contract_id: CONTRACT, credential_id: null }), 'b'))
    expect(run(stray).ok).toBe(false)

    const cases = [
      ['unstructured text', l => { l.event_message = `refusal: ${l.event_message}` }],
      ['nested inside a string', l => { l.event_message = JSON.stringify({ msg: l.event_message }) }],
      ['another handler', l => { const r = JSON.parse(l.event_message); r.fn = 'delegated-owner-read'; l.event_message = JSON.stringify(r) }],
      ['an empty reason', l => { const r = JSON.parse(l.event_message); for (const k of Object.keys(r)) if (k.endsWith('_refusal')) r[k] = ''; l.event_message = JSON.stringify(r) }],
      ['a foreign grant', l => { const r = JSON.parse(l.event_message); r.credential_id = '99999999-9999-4999-8999-999999999999'; l.event_message = JSON.stringify(r) }],
      ['a foreign contract', l => { const r = JSON.parse(l.event_message); r.contract_id = '99999999-9999-4999-8999-999999999999'; l.event_message = JSON.stringify(r) }],
      ['two kinds in one record', l => { const r = JSON.parse(l.event_message); r.delegated_refusal = 'x'; l.event_message = JSON.stringify(r) }],
      ['another function id', l => { l.log_attributes.function_id = 'fn-other' }],
    ]
    for (const [name, mutate] of cases) {
      const rows = cleanRows()
      mutate(refusalLine(rows, 'delegated-counterpart-read'))
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.runCorrelated, name).toBe('none')
      expect(r.findings, name).toEqual(expect.arrayContaining(['join_count_mismatch:delegated_counterpart_read_refusal', 'join_missing:phase2b']))
    }

    const noFn = cleanRows()
    delete markedRows(noFn, UA.revoke).find(e => routeKey(e) === 'delegated-owner-read 403').log_attributes.function_id
    expect(run(noFn).findings).toContain('join_missing:revoke')
  })

  it('isolate reuse is normal: many marked requests in one isolate balance as a group', () => {
    const { corr, needles } = setup()
    const rows = cleanRows()
    const logEvent403 = rows.function_edge_logs.filter(e => routeKey(e) === 'log-event 403')
    expect(new Set(logEvent403.map(e => e.log_attributes.execution_id)).size).toBe(1)
    expect(logEvent403.length).toBeGreaterThan(3)
    const r = auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    expect(r.findings.filter(f => /reuse/.test(f))).toEqual([])
    expect(r.ok).toBe(true)
  })

  it('the synthetic teardown grant never satisfies a refusal and is foreign on any line', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    expect(FAKE_GRANT.split('.')[0]).toBe(SYNTHETIC_TEARDOWN_GRANT)
    for (const [route, leg] of [['delegated-owner-read', 'revoke'], ['log-event', 'phase2a'], ['delegated-counterpart-read', 'phase2b'], ['delegated-counterpart-accept', 'cp_accept_canary']]) {
      const rows = cleanRows()
      const l = refusalLine(rows, route)
      const r0 = JSON.parse(l.event_message)
      r0.credential_id = SYNTHETIC_TEARDOWN_GRANT
      l.event_message = JSON.stringify(r0)
      const r = run(rows)
      expect(r.ok, leg).toBe(false)
      expect(r.runCorrelated, leg).toBe('none')
      expect(r.findings, leg).toEqual(expect.arrayContaining([`join_missing:${leg}`, `join_conflict:${leg}`]))
    }
    // No exception anywhere: flag-off 503s log nothing, so even a teardown isolate's line naming it is foreign ...
    const td = cleanRows()
    const probe = markedRows(td, UA.teardown).find(e => routeOf(e) === 'delegated-owner-read')
    td.function_logs.push(fnLog(probe, JSON.stringify({ fn: routeOf(probe), delegated_closed: 'off', credential_id: SYNTHETIC_TEARDOWN_GRANT }), 'b'))
    expect(run(td).findings).toContain('join_conflict:teardown')
    // ... and so is one in an isolate with no teardown probe.
    const other = cleanRows()
    const e = other.function_edge_logs.find(x => routeOf(x) === 'reissue-guest-access')
    other.function_logs.push(fnLog(e, JSON.stringify({ fn: 'reissue-guest-access', note: 'x', credential_id: SYNTHETIC_TEARDOWN_GRANT }), 'b'))
    expect(run(other).findings).toContain('join_conflict:export')
  })

  it('unmarked rows: only the Row 4 agent\'s exact known requests, inside its window, are explained', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    const cases = [
      ['a fourth unmarked 403', rows => { rows.function_edge_logs.push(edge('delegated-counterpart-accept', 403, 'node', MID.cp_accept)); refusalLine(rows, 'delegated-counterpart-accept') && rows.function_logs.push({ ...refusalLine(rows, 'delegated-counterpart-accept'), id: 'x4' }) }, 'unmarked_unexplained'],
      ['an unmarked 403 on another route', rows => { rows.function_edge_logs.push(edge('log-event', 403, 'curl', MID.phase2a)); rows.function_logs.push({ ...refusalLine(rows, 'log-event'), id: 'x5' }) }, 'unmarked_outside_row4_window'],
      ['one of the 7 missing', rows => { const i = rows.function_edge_logs.findIndex(e => e.log_attributes['request.headers.user_agent'] === 'node' && routeKey(e) === 'delegated-counterpart-accept 409'); rows.function_edge_logs.splice(i, 1) }, 'unmarked_unexplained'],
      ['the Row 4 set at the wrong time', rows => { for (const e of rows.function_edge_logs) if (e.log_attributes['request.headers.user_agent'] === 'node') e.timestamp = T(12.5) }, 'unmarked_outside_row4_window'],
      ['unrelated unmarked traffic in the owner window', rows => { rows.function_edge_logs.push(edge('delegated-owner-read', 200, null, 5.2)) }, 'unmarked_outside_row4_window'],
    ]
    for (const [name, mutate, label] of cases) {
      const rows = cleanRows()
      mutate(rows)
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.runCorrelated, name).toBe('none')
      expect(r.findings, name).toContain(label)
    }
  })

  it('identity fields are checked on every line, attached or not, under any identity key', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    const FOREIGN = '99999999-9999-4999-8999-999999999999'
    const cases = [
      ['a line with no execution id naming another contract', rows => { rows.function_logs.push({ id: 'u1', timestamp: T(7.5), event_message: JSON.stringify({ contract_id: FOREIGN }), log_attributes: { function_id: 'fn-log-event' } }) }, 'join_conflict:unattached_line'],
      ['a line with a conflicting execution id naming a foreign grant', rows => { rows.function_logs.push({ id: 'u2', timestamp: T(7.5), execution_id: 'iso-a', event_message: JSON.stringify({ credential_id: FOREIGN }), log_attributes: { execution_id: 'iso-b' } }) }, 'join_conflict:unattached_line'],
      ['an unattached refusal record', rows => { const l = { ...refusalLine(rows, 'log-event'), id: 'u3' }; l.log_attributes = { function_id: 'fn-log-event' }; rows.function_logs.push(l) }, 'join_conflict:unattached_refusal'],
      ['a camelCase contract key', rows => { rows.function_logs.push(fnLog(rows.function_edge_logs.find(e => routeOf(e) === 'log-event'), JSON.stringify({ contractId: FOREIGN }), 'b')) }, 'join_conflict:phase2a'],
      ['an issuer id', rows => { rows.function_logs.push(fnLog(rows.function_edge_logs.find(e => routeOf(e) === 'log-event'), JSON.stringify({ issuer_id: G.owner }), 'b')) }, 'join_conflict:phase2a'],
      ['a grant_id key', rows => { rows.function_logs.push(fnLog(rows.function_edge_logs.find(e => routeOf(e) === 'log-event'), `note {"grant_id":"${FOREIGN}"}`, 'b')) }, 'join_conflict:phase2a'],
      ['an isolate with no edge rows', rows => { rows.function_logs.push({ id: 'u4', timestamp: T(7.5), event_message: JSON.stringify({ contract_id: FOREIGN }), log_attributes: { execution_id: 'iso-elsewhere', function_id: 'fn-x' } }) }, 'join_conflict:unbound_isolate'],
    ]
    for (const [name, mutate, label] of cases) {
      const rows = cleanRows()
      mutate(rows)
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.findings, name).toContain(label)
    }
  })

  it('identity is found in every field shape: dotted keys, digit keys, nested objects, decoded strings, URL-encoded text', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    const FOREIGN = '99999999-9999-4999-8999-999999999999'
    const anchor = rows => rows.function_edge_logs.find(e => routeOf(e) === 'log-event')
    const withLine = (rows, mutate) => { const l = fnLog(anchor(rows), 'note', 'b'); mutate(l); rows.function_logs.push(l) }
    const foreign = [
      ['a dotted structured key', l => { l.log_attributes['request.sb.contract_id'] = FOREIGN }],
      ['a dotted key holding a grant', l => { l.log_attributes['request.sb.jwt.credential.id'] = FOREIGN }],
      ['a key with digits', l => { l.log_attributes.contract2_id = FOREIGN }],
      ['a numeric segment', l => { l.log_attributes['v5.issuer.0'] = FOREIGN }],
      ['a nested object', l => { l.metadata = [{ user: { id: FOREIGN } }] }],
      ['an array of identities', l => { l.log_attributes.accounts = ['x', FOREIGN] }],
      ['JSON decoded from a string value', l => { l.event_message = JSON.stringify({ meta: JSON.stringify({ owner: { id: FOREIGN } }) }) }],
      ['a dotted key inside decoded JSON', l => { l.event_message = JSON.stringify({ 'actor.uid': FOREIGN }) }],
      ['URL-encoded text', l => { l.event_message = `q=%7B%22counterpart_account_id%22%3A%22${FOREIGN}%22%7D` }],
      ['URL-encoded JSON whose identity is the parent of a generic id', l => { l.event_message = encodeURIComponent(JSON.stringify({ owner: { id: FOREIGN } })) }],
      ['URL-encoded JSON embedded in a query, parent identity', l => { l.event_message = `GET /x?state=${encodeURIComponent(JSON.stringify({ user: { id: FOREIGN } }))}` }],
      ['doubly URL-encoded JSON, parent identity', l => { l.event_message = encodeURIComponent(encodeURIComponent(JSON.stringify({ issuer: { value: FOREIGN } }))) }],
      ['form-encoded (+) JSON under an identity field', l => { l.log_attributes.contract = encodeURIComponent(JSON.stringify({ id: FOREIGN, note: 'a b' })).replace(/%20/g, '+') }],
      ['the run contract under a non-contract identity name', l => { l.log_attributes['issuer.id'] = CONTRACT }],
      ['a run grant under a contract name', l => { l.log_attributes['request.contract'] = G.owner }],
    ]
    for (const [name, mutate] of foreign) {
      const rows = cleanRows()
      withLine(rows, mutate)
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.findings, name).toContain('join_conflict:phase2a')
    }
    // Run values under matching names in the same shapes stay clean.
    const clean = [
      ['the run contract under a dotted contract key', l => { l.log_attributes['request.sb.contract_id'] = CONTRACT }],
      ['a run grant nested in decoded JSON', l => { l.event_message = JSON.stringify({ meta: JSON.stringify({ credential: { id: G.cp_post } }) }) }],
      ['the run contract in URL-encoded JSON under a contract parent', l => { l.event_message = encodeURIComponent(JSON.stringify({ contract: { id: CONTRACT } })) }],
      ['non-identity UUIDs (function, deployment, execution)', l => { l.log_attributes.deployment_id = FOREIGN; l.log_attributes['boot.function_id'] = FOREIGN }],
    ]
    for (const [name, mutate] of clean) {
      const rows = cleanRows()
      withLine(rows, mutate)
      expect(run(rows), name).toMatchObject({ ok: true, findings: [] })
    }
  })

  it('unmarked rows must match the exact Row 4 profile: method, Authorization presence, User-Agent node, distinct request ids', () => {
    const { corr, needles } = setup()
    const run = rows => auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    const node = rows => rows.function_edge_logs.filter(e => e.log_attributes['request.headers.user_agent'] === 'node')
    const cases = [
      ['a bearer on the "no grant" 403', rows => { for (const e of node(rows)) if (routeKey(e) === 'delegated-counterpart-accept 403') e.log_attributes['request.sb.apikey.authorization.prefix'] = 'x' }, 'unmarked_unexplained'],
      ['no bearer on a "mixed" 403', rows => { for (const e of node(rows)) delete e.log_attributes['request.sb.apikey.authorization.prefix'] }, 'unmarked_unexplained'],
      ['a GET', rows => { node(rows)[0].log_attributes['request.method'] = 'GET' }, 'unmarked_unexplained'],
      ['another User-Agent', rows => { node(rows)[0].log_attributes['request.headers.user_agent'] = 'curl/8' }, 'unmarked_unexplained'],
      ['a missing request id', rows => { delete node(rows)[0].log_attributes.request_id }, 'unmarked_unexplained'],
      ['a repeated request id', rows => { const [a, b] = node(rows); b.log_attributes.request_id = a.log_attributes.request_id }, 'anchor_duplicate_request'],
    ]
    for (const [name, mutate, label] of cases) {
      const rows = cleanRows()
      mutate(rows)
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.findings, name).toContain(label)
    }
  })

  it('unrelated unmarked traffic in the owner window does not satisfy the owner agent leg', () => {
    const { corr, needles } = setup()
    const rows = cleanRows()
    rows.function_edge_logs = rows.function_edge_logs.filter(e => e.log_attributes['request.headers.user_agent'] !== UA.ownerAgent)
    rows.function_edge_logs.push(edge('delegated-owner-read', 200, 'node', 5.2), edge('log-event', 201, 'node', 5.3), edge('log-event', 200, 'node', 5.4),
      edge('delegated-owner-read', 200, null, 5.2), edge('log-event', 201, null, 5.3), edge('log-event', 200, null, 5.4))
    const r = auditR13Logs({ logs: bundle(rows), corr, needles, nowMs: NOW })
    expect(r).toMatchObject({ ok: false, runCorrelated: 'none' })
    expect(r.findings).toEqual(expect.arrayContaining(['anchor_mismatch:owner_agent', 'unmarked_outside_row4_window']))
    expect(r.anchors.owner_agent).toMatchObject({ rows: 0, bound: false })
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
    // Route paths alone, with no marker, bind nothing (the old weakness).
    const unmarked = cleanRows()
    unmarked.function_edge_logs = unmarked.function_edge_logs.map(e => ({ ...e, log_attributes: { ...e.log_attributes, 'request.headers.user_agent': 'curl/8' } }))
    const r0 = run(unmarked)
    expect(r0.runCorrelated).toBe('none')
    for (const step of ['cp_accept_canary', 'owner_agent', 'owner', 'phase2a', 'export', 'teardown']) expect(r0.findings).toContain(`anchor_mismatch:${step}`)

    const cases = [
      ['a missing request', rows => { rows.function_edge_logs = rows.function_edge_logs.filter(e => !(e.log_attributes['request.headers.user_agent'] === UA.export)) }, 'anchor_mismatch:export'],
      ['an extra request', rows => { rows.function_edge_logs.push(edge('log-event', 201, UA.revoke, 14.5)) }, 'anchor_mismatch:revoke'],
      ['a wrong outcome', rows => { const e = rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.teardown); e.log_attributes['response.status_code'] = '403' }, 'anchor_mismatch:teardown'],
      ['a marker outside its step', rows => { rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.owner).timestamp = T(9) }, 'anchor_outside_step:owner'],
      ['no execution id', rows => { delete rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.p7a).log_attributes.execution_id }, 'anchor_without_execution:phase2a'],
      ['conflicting UA aliases', rows => { const e = rows.function_edge_logs.find(x => x.log_attributes['request.headers.user_agent'] === UA.accept); e.request = { headers: { user_agent: 'other' } } }, 'anchor_mismatch:cp_accept_accept'],
      ['a line naming another contract', rows => { const l = refusalLine(rows, 'delegated-counterpart-read'); l.event_message = l.event_message.replace(CONTRACT, '99999999-9999-4999-8999-999999999999') }, 'join_conflict:phase2b'],
      ['a line naming a foreign grant', rows => { const l = refusalLine(rows, 'delegated-counterpart-read'); l.event_message = l.event_message.replace(G.cp_post, '99999999-9999-4999-8999-999999999999') }, 'join_conflict:phase2b'],
      ['a boot line naming another contract', rows => { const l = rows.function_logs.find(x => x.log_attributes.execution_id === 'iso-log-event' && x.log_attributes.event_type === 'Boot'); l.event_message = `booted {"contract_id":"99999999-9999-4999-8999-999999999999"}` }, 'join_conflict:phase2a'],
      ['a line from another function in an isolate', rows => { const l = rows.function_logs.find(x => x.log_attributes.execution_id === 'iso-log-event' && x.log_attributes.event_type === 'Shutdown'); l.log_attributes.function_id = 'fn-other' }, 'join_conflict:revoke'],
      ['owner agent marked rows absent', rows => { rows.function_edge_logs = rows.function_edge_logs.filter(e => e.log_attributes['request.headers.user_agent'] !== UA.ownerAgent) }, 'anchor_mismatch:owner_agent'],
      ['an owner agent append outside the owner step', rows => { markedRows(rows, UA.ownerAgent)[1].timestamp = T(9) }, 'anchor_outside_step:owner_agent'],
    ]
    for (const [name, mutate, label] of cases) {
      const rows = cleanRows()
      mutate(rows)
      const r = run(rows)
      expect(r.ok, name).toBe(false)
      expect(r.runCorrelated, name).toBe('none')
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
    expect(summary(r)).toBe(`logs: PASS (sources=4/4 [${REQUIRED_LOG_SOURCES.join(',')}], truncated=false, window=[${new Date(FROM).toISOString()}..${new Date(TO).toISOString()}], run_correlated=partial, `
      + `joins=${EXPECTED_JOINS.joined}/${EXPECTED_JOINS.rows} (required=${EXPECTED_JOINS.required}, unverifiable=${EXPECTED_JOINS.unverifiable}), findings=none)`)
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
