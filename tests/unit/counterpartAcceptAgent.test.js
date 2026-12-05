import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readAcceptConfig, runAcceptAgent, isOwnAcceptance, checkLogsLocally, checkAcceptBindingLocally } from '../../scripts/agents/counterpart-accept-agent.mjs'
import { digestV2 } from '../../scripts/agents/published-digest.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// The R11-6 counterpart accept agent, offline: the client is injected, so no
// request leaves the process. What is pinned is the order of the checks, what
// counts as a pass, and that nothing secret is printed.

const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const EID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const SECRET = 'ab'.repeat(32)
const PUB = 'sb_publishable_test_key_1'
const PREVIEW = { contract_id: CID, project_name: 'Deal', dod: ['Deliver'], amount_jpy: null, amount_minor: 1000,
  currency: 'CAD', deadline: '2026-12-20', earner_display_name: 'Owner', invited_hirer_email: 'cp@example.test', performed_by: 'creator' }
const event = (over = {}) => ({ id: EID, contract_id: CID, type: 'dod.consent_recorded', hash_version: 5,
  issuer_kind: 'counterpart_account', credential_id: GID, idempotency_key: `acceptance:${CID}`, ...over })

let dir, out
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-accept-agent-')))
  chmodSync(dir, 0o700)
  writeFileSync(path.join(dir, 'grant'), `${GID}.${SECRET}\n`); chmodSync(path.join(dir, 'grant'), 0o600)
  writeFileSync(path.join(dir, 'accept.json'), JSON.stringify({ run: 'r11-6-test', grant_id: GID, invite_token: INVITE, publishable_key: PUB }))
  out = []
  vi.spyOn(console, 'log').mockImplementation((l) => out.push(String(l)))
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

/** A fake server that behaves like the reviewed route, recording each call. */
function fakeServer(over = {}) {
  const calls = []
  let accepted = false
  const preview = async (pub, invite) => {
    calls.push({ kind: 'preview', pub, invite })
    return accepted ? { status: 410, error: 'already_used', json: { error: 'already_used' } } : { status: 200, error: 'none', json: PREVIEW }
  }
  const accept = async (req) => {
    calls.push({ kind: 'accept', ...req })
    if (over.accept) return over.accept(req, { accepted, set: () => { accepted = true } })
    const [id, secret] = String(req.grant ?? '').split('.')
    const hasBearer = (req.extra ?? []).some(([k]) => String(k).toLowerCase() === 'authorization')
    if (!req.grant || id !== GID || secret !== SECRET || hasBearer) {
      return { status: 403, error: 'delegation_refused', json: { error: 'delegation_refused' } }
    }
    if (req.digest !== digestV2(PREVIEW)) return { status: 409, error: 'terms_changed', json: {} }
    if (!accepted) {
      accepted = true
      return { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: event() } }
    }
    if (req.name !== 'agent r11-6-test') return { status: 409, error: 'intent_mismatch', json: { error: 'intent_mismatch' } }
    return { status: 200, error: 'none', json: { status: 'replayed', contract_id: CID, event: event() } }
  }
  return { calls, client: { preview, accept } }
}

describe('counterpart accept agent (R11-6 harness, offline)', () => {
  // What each call was: 'grant' / 'grant+bearer' carry the REAL secret; the rest carry none.
  const hasBearer = c => (c.extra ?? []).some(([k]) => String(k).toLowerCase() === 'authorization')
  const kindOf = c => c.kind !== 'accept' ? 'preview'
    : c.grant === null ? 'none'
      : c.grant.endsWith(SECRET) ? (hasBearer(c) ? 'grant+bearer' : 'grant')
        : (hasBearer(c) ? 'fake+bearer' : 'fake')
  const realGrantCalls = calls => calls.filter(c => c.kind === 'accept' && c.grant?.endsWith(SECRET))

  it('passes the full sequence: no capability before the one write, the real-grant mixed probe only after consumption', async () => {
    const { calls, client } = fakeServer()
    expect(await runAcceptAgent({ dir, env: {}, client })).toEqual([])
    expect(calls.map(kindOf)).toEqual(['preview', 'fake', 'none', 'fake+bearer', 'grant', 'grant', 'grant+bearer', 'grant', 'preview'])
    // The digest an outside agent computes from the published specification.
    expect(calls.filter(c => c.kind === 'accept').every(c => c.digest === digestV2(PREVIEW))).toBe(true)
    expect(out.join('\n')).not.toContain(SECRET)
    expect(out.join('\n')).not.toContain(INVITE)
    expect(out.join('\n')).not.toContain('cp@example.test')
  })

  // Blocker 1 (R11-6 NO-GO): fail fast, zero writes on any pre-write failure.
  it('never sends the real grant when any pre-write check fails', async () => {
    const answers = [
      { status: 201, error: 'none', json: { status: 'accepted' } },
      { status: 200, error: 'none', json: { status: 'replayed' } },
      { status: 500, error: 'internal_error', json: {} },
      { status: 503, error: 'delegated_accept_unavailable', json: {} },
      { status: 401, error: 'unexpected', json: {} },
      { status: 403, error: 'other_word', json: {} },
    ]
    for (const probe of [0, 1, 2]) {
      for (const wrongAnswer of answers) {
        let n = 0
        const { calls, client } = fakeServer({ accept: () => {
          const i = n++
          if (i === probe) return wrongAnswer
          return { status: 403, error: 'delegation_refused', json: { error: 'delegation_refused' } }
        } })
        const failures = await runAcceptAgent({ dir, env: {}, client })
        expect(failures.length, `probe ${probe} answered ${wrongAnswer.status}`).toBe(1)
        expect(realGrantCalls(calls), `probe ${probe} answered ${wrongAnswer.status}`).toEqual([])
        expect(calls.filter(c => c.kind === 'accept')).toHaveLength(probe + 1)
      }
    }
  })

  it('never sends any accept when the invitation cannot be read or digested', async () => {
    for (const shown of [
      { status: 410, error: 'already_used', json: { error: 'already_used' } },
      { status: 503, error: 'unexpected', json: null },
      { status: 200, error: 'none', json: [PREVIEW] },
    ]) {
      const calls = []
      const client = { preview: async () => { calls.push('preview'); return shown }, accept: async () => { calls.push('accept'); return { status: 201 } } }
      expect((await runAcceptAgent({ dir, env: {}, client })).length).toBe(1)
      expect(calls).toEqual(['preview'])
    }
  })

  it('a 503 is reported as the route or gate being off, never as a pass, and stops', async () => {
    const { client } = fakeServer({ accept: (req) => (req.grant && req.grant.endsWith(SECRET) && !(req.extra ?? []).some(([k]) => String(k).toLowerCase() === 'authorization')
      ? { status: 503, error: 'delegated_accept_unavailable', json: {} } : { status: 403, error: 'delegation_refused', json: {} }) })
    const failures = await runAcceptAgent({ dir, env: {}, client })
    expect(failures).toEqual(['accepted once under the grant'])
    expect(out.join('\n')).toMatch(/unavailable \(route or v5 gate off; not a pass\)/)
  })

  it('a replay that returns another event, or another grant\'s acceptance, fails', async () => {
    const other = '55555555-5555-4555-8555-555555555555'
    const { client } = fakeServer({ accept: (req, s) => {
      if (!req.grant || !req.grant.endsWith(SECRET) || (req.extra ?? []).some(([k]) => String(k).toLowerCase() === 'authorization')) return { status: 403, error: 'delegation_refused', json: {} }
      if (!s.accepted) { s.set(); return { status: 201, json: { status: 'accepted', contract_id: CID, event: event() } } }
      return { status: 200, json: { status: 'replayed', contract_id: CID, event: event({ id: other }) } }
    } })
    expect(await runAcceptAgent({ dir, env: {}, client })).toContain('the same request again replays the same acceptance')
    expect(isOwnAcceptance({ contract_id: CID, event: event({ credential_id: other }) }, GID)).toBe(false)
    expect(isOwnAcceptance({ contract_id: CID, event: event({ issuer_kind: 'owner_account' }) }, GID)).toBe(false)
    expect(isOwnAcceptance({ contract_id: CID, event: event({ hash_version: 4 }) }, GID)).toBe(false)
  })

  it('refuses a credential-bearing environment, a public channel dir and a mismatched config', async () => {
    await expect(runAcceptAgent({ dir, env: { SUPABASE_SERVICE_ROLE_KEY: 'x' }, client: fakeServer().client })).rejects.toBeInstanceOf(ClientError)
    chmodSync(dir, 0o755)
    await expect(runAcceptAgent({ dir, env: {}, client: fakeServer().client })).rejects.toThrow(/0700/)
    chmodSync(dir, 0o700)
    writeFileSync(path.join(dir, 'accept.json'), JSON.stringify({ run: 'r11-6-test', grant_id: CID, invite_token: INVITE, publishable_key: PUB }))
    await expect(runAcceptAgent({ dir, env: {}, client: fakeServer().client })).rejects.toThrow(/different grants/)
    writeFileSync(path.join(dir, 'accept.json'), JSON.stringify({ run: 'X', grant_id: GID, invite_token: 'nope', publishable_key: 'k' }))
    expect(() => readAcceptConfig(dir)).toThrow(/run, invite_token, publishable_key/)
  })

  it('retains the synthetic canary privately (0600) and non-secret correlation.json, even on lost accept response', async () => {
    const { calls, client } = fakeServer()
    expect(await runAcceptAgent({ dir, env: {}, client })).toEqual([])

    const canaryPath = path.join(dir, 'canary.secret')
    const corrPath = path.join(dir, 'correlation.json')
    expect(statSync(canaryPath).mode & 0o777).toBe(0o600)
    expect(statSync(corrPath).mode & 0o777).toBe(0o600)

    const canarySecret = readFileSync(canaryPath, 'utf8').trim()
    expect(canarySecret).toMatch(/^[0-9a-f]{64}$/)
    expect(canarySecret).not.toBe(SECRET)
    const firstAcceptCall = calls.find(c => c.kind === 'accept')
    expect(firstAcceptCall.grant).toBe(`${GID}.${canarySecret}`)
    expect(out.join('\n')).not.toContain(canarySecret)

    const corrRaw = readFileSync(corrPath, 'utf8')
    expect(corrRaw).not.toContain(SECRET)
    expect(corrRaw).not.toContain(canarySecret)
    expect(corrRaw).not.toContain(INVITE)
    expect(corrRaw).not.toContain(PUB)
    expect(corrRaw).not.toContain('cp@example.test')
    const corr = JSON.parse(corrRaw)
    expect(corr).toMatchObject({
      run: 'r11-6-test',
      grant_id: GID,
      contract_id: CID,
      event_id: EID,
      path: '/functions/v1/delegated-counterpart-accept',
      canary_status: 403,
    })
    expect(corr.canary_user_agent).toMatch(/^trustflow-r116-canary\/[0-9a-f]{32}$/)
    expect(corr.canary_user_agent).not.toContain(GID)
    expect(corr.canary_user_agent).not.toContain(CID)
    expect(corr.canary_user_agent).not.toContain(EID)
    expect(corr.canary_user_agent).not.toContain(SECRET)
    expect(corr.canary_user_agent).not.toContain(canarySecret)
    expect(corr.canary_user_agent).not.toContain(INVITE)
    // The canary marker rides ONLY on the single synthetic canary probe; the accept marker ONLY on the one real accept.
    const acceptCalls = calls.filter(c => c.kind === 'accept')
    expect(acceptCalls[0].extra).toEqual([['User-Agent', corr.canary_user_agent]])
    const uaOf = c => (c.extra ?? []).filter(([k]) => k.toLowerCase() === 'user-agent').map(([, v]) => v)
    const realFirst = acceptCalls.findIndex(c => c.grant === `${GID}.${SECRET}`)
    expect(realFirst).toBe(3)
    expect(acceptCalls[realFirst].extra).toEqual([['User-Agent', corr.accept_user_agent]])
    expect(acceptCalls.filter((c, i) => i !== 0 && i !== realFirst).every(c => uaOf(c).length === 0)).toBe(true)
    expect(corr.accept_user_agent).toMatch(/^trustflow-r116-accept\/[0-9a-f]{32}$/)
    expect(corr.accept_user_agent).not.toBe(corr.canary_user_agent)
    for (const v of [GID, CID, EID, SECRET, canarySecret, INVITE]) expect(corr.accept_user_agent).not.toContain(v)
    expect(typeof corr.accept_sent_at).toBe('string')
    expect(corr.accept_status).toBe(201)
    expect(typeof corr.started_at).toBe('string')
    expect(typeof corr.canary_sent_at).toBe('string')
    expect(typeof corr.finished_at).toBe('string')

    // Unknown outcome: single acceptance throws (lost response) -> canary & correlation still retained.
    const { client: lostClient } = fakeServer({
      accept: (req) => {
        if (req.grant?.endsWith(SECRET)) throw new Error('connection reset')
        return { status: 403, error: 'delegation_refused', json: { error: 'delegation_refused' } }
      },
    })
    await expect(runAcceptAgent({ dir, env: {}, client: lostClient })).rejects.toThrow('connection reset')
    const corrAfterLoss = JSON.parse(readFileSync(corrPath, 'utf8'))
    expect(corrAfterLoss.grant_id).toBe(GID)
    expect(corrAfterLoss.contract_id).toBe(CID)
    expect(corrAfterLoss.event_id).toBeNull()
    // Write-ahead: the run-bound accept marker and send time were on disk before the lost request.
    expect(corrAfterLoss.accept_user_agent).toMatch(/^trustflow-r116-accept\/[0-9a-f]{32}$/)
    expect(typeof corrAfterLoss.accept_sent_at).toBe('string')
    expect(corrAfterLoss.accept_status).toBeNull()
    expect(typeof corrAfterLoss.finished_at).toBe('string')
    expect(readFileSync(canaryPath, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/)
  })

  it('checkLogsLocally anchors exact function_edge 403 by canary User-Agent, joins function_logs by execution_id + identity, and fails closed on gaps', async () => {
    const { client } = fakeServer()
    expect(await runAcceptAgent({ dir, env: {}, client })).toEqual([])
    const canarySecret = readFileSync(path.join(dir, 'canary.secret'), 'utf8').trim()
    const corr = JSON.parse(readFileSync(path.join(dir, 'correlation.json'), 'utf8'))
    const sha = s => createHash('sha256').update(s, 'utf8').digest('hex')
    const GUEST_TOK = '66666666-6666-4666-8666-666666666666'
    const FN_ID = '88888888-8888-4888-8888-888888888888'
    const OTHER_FN_ID = '99999999-9999-4999-8999-999999999999'
    const EXEC_ID = 'exec-canary-abc123'
    const fetchedAt = new Date(Date.parse(corr.finished_at) + 2_000).toISOString()
    const okSrc = rows => ({ status: 'ok', fetched_at: fetchedAt, project_ref: 'yqjtawffpesplqyurlpj', rows })

    const makeCanaryEdgeRow = (over = {}) => ({
      timestamp: corr.canary_sent_at,
      execution_id: EXEC_ID,
      function_id: FN_ID,
      project_ref: 'yqjtawffpesplqyurlpj',
      request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: { user_agent: corr.canary_user_agent } },
      response: { status_code: 403 },
      header: 'x-trustflow-grant: [redacted]',
      ...over,
    })
    const makeCanaryFnRow = (over = {}) => ({
      timestamp: corr.canary_sent_at,
      execution_id: EXEC_ID,
      function_id: FN_ID,
      project_ref: 'yqjtawffpesplqyurlpj',
      credential_id: GID,
      reason: 'delegation_refused',
      ...over,
    })

    const makeCleanBundle = () => ({
      sources: {
        edge_logs: okSrc([
          { timestamp: corr.canary_sent_at, path: '/functions/v1/delegated-counterpart-accept', status: 403 },
        ]),
        function_edge_logs: okSrc([makeCanaryEdgeRow()]),
        function_logs: okSrc([makeCanaryFnRow()]),
        postgres_logs: okSrc([
          { timestamp: corr.finished_at, message: `accept_invitation_delegated contract_id=${CID}` },
        ]),
      },
    })

    // Missing or non-0600 privacy.json fails closed.
    expect(() => checkLogsLocally({ dir, logs: makeCleanBundle() })).toThrow(/privacy\.json/)
    const privPath = path.join(dir, 'privacy.json')
    writeFileSync(privPath, JSON.stringify({ counterpart_address: 'cp@example.test', guest_tokens: [GUEST_TOK] }))
    chmodSync(privPath, 0o644)
    expect(() => checkLogsLocally({ dir, logs: makeCleanBundle() })).toThrow(/0600/)
    chmodSync(privPath, 0o600)

    // Clean structured bundle with exact nested request.headers.user_agent anchor + execution_id + function_id join passes.
    expect(checkLogsLocally({ dir, logs: makeCleanBundle() })).toEqual({
      ok: true,
      sourcesChecked: ['edge_logs', 'function_edge_logs', 'function_logs', 'postgres_logs'],
      canaryAnchor: true,
      executionJoin: true,
      findings: [],
    })

    // Exact flattened log_attributes['request.headers.user_agent'] + string status_code "403" also passes.
    const flatHeader = makeCleanBundle()
    flatHeader.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({
      request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: {} },
      response: { status_code: '403' },
      log_attributes: { 'request.headers.user_agent': corr.canary_user_agent },
    })])
    expect(checkLogsLocally({ dir, logs: flatHeader }).ok).toBe(true)

    // Misplaced or wrong markers (top-level user_agent, event_message, old traceparent header, wrong/suffixed UA) are rejected.
    for (const badHeaderRow of [
      makeCanaryEdgeRow({ request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: {} }, user_agent: corr.canary_user_agent }),
      makeCanaryEdgeRow({ request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: {} }, event_message: corr.canary_user_agent }),
      makeCanaryEdgeRow({ request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01' } } }),
      makeCanaryEdgeRow({ request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: { user_agent: `${corr.canary_user_agent} extra` } } }),
      makeCanaryEdgeRow({ request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: { user_agent: 'trustflow-r116-canary/00000000000000000000000000000000' } } }),
    ]) {
      const b = makeCleanBundle()
      b.sources.function_edge_logs = okSrc([badHeaderRow])
      const res = checkLogsLocally({ dir, logs: b })
      expect(res.ok).toBe(false)
      expect(res.canaryAnchor).toBe(false)
      expect(res.findings).toEqual(expect.arrayContaining(['missing_canary_anchor', 'missing_canary_execution_join']))
    }

    // Old correlation.json format (canary_traceparent without canary_user_agent) fails closed.
    const corrPath = path.join(dir, 'correlation.json')
    const savedCorrRaw = readFileSync(corrPath, 'utf8')
    const oldCorr = { ...corr, canary_traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01' }
    delete oldCorr.canary_user_agent
    writeFileSync(corrPath, JSON.stringify(oldCorr))
    chmodSync(corrPath, 0o600)
    expect(() => checkLogsLocally({ dir, logs: makeCleanBundle() })).toThrow(/correlation\.json/)
    writeFileSync(corrPath, savedCorrRaw)
    chmodSync(corrPath, 0o600)

    // Explicit conflicting function name/slug or inconsistent identity on anchor OR join row is rejected even when execution_id matches.
    const conflictingAnchorSlug = makeCleanBundle()
    conflictingAnchorSlug.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({ function_name: 'log-event' })])
    expect(checkLogsLocally({ dir, logs: conflictingAnchorSlug }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_anchor', 'missing_canary_execution_join']))

    const conflictingJoinSlug = makeCleanBundle()
    conflictingJoinSlug.sources.function_logs = okSrc([makeCanaryFnRow(), makeCanaryFnRow({ slug: 'log-event' })])
    const conflictJoinRes = checkLogsLocally({ dir, logs: conflictingJoinSlug })
    expect(conflictJoinRes.ok).toBe(false)
    expect(conflictJoinRes.executionJoin).toBe(false)
    expect(conflictJoinRes.findings).toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_execution_join']))

    const conflictingJoinFnId = makeCleanBundle()
    conflictingJoinFnId.sources.function_logs = okSrc([makeCanaryFnRow(), makeCanaryFnRow({ function_id: OTHER_FN_ID })])
    expect(checkLogsLocally({ dir, logs: conflictingJoinFnId }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_execution_join']))

    // Same-row alias disagreement on header, execution_id, or identity is rejected (no first-match hiding).
    const sameRowHeaderConflict = makeCleanBundle()
    sameRowHeaderConflict.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({
      metadata: { request: { headers: { user_agent: 'curl/8.0' } } },
    })])
    expect(checkLogsLocally({ dir, logs: sameRowHeaderConflict }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_anchor', 'missing_canary_execution_join']))

    const sameRowAnchorSlugConflict = makeCleanBundle()
    sameRowAnchorSlugConflict.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({
      function_name: 'delegated-counterpart-accept',
      slug: 'log-event',
    })])
    expect(checkLogsLocally({ dir, logs: sameRowAnchorSlugConflict }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_anchor', 'missing_canary_execution_join']))

    const sameRowAnchorExecConflict = makeCleanBundle()
    sameRowAnchorExecConflict.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({
      metadata: { execution_id: 'exec-other-999' },
    })])
    expect(checkLogsLocally({ dir, logs: sameRowAnchorExecConflict }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_anchor', 'missing_canary_execution_join']))

    const sameRowJoinSlugConflict = makeCleanBundle()
    sameRowJoinSlugConflict.sources.function_logs = okSrc([makeCanaryFnRow({
      function_name: 'delegated-counterpart-accept',
      slug: 'log-event',
    })])
    expect(checkLogsLocally({ dir, logs: sameRowJoinSlugConflict }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_execution_join']))

    const sameRowJoinFnIdConflict = makeCleanBundle()
    sameRowJoinFnIdConflict.sources.function_logs = okSrc([makeCanaryFnRow({
      metadata: { function_id: OTHER_FN_ID },
    })])
    expect(checkLogsLocally({ dir, logs: sameRowJoinFnIdConflict }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_execution_join']))

    const sameRowJoinExecConflict = makeCleanBundle()
    sameRowJoinExecConflict.sources.function_logs = okSrc([makeCanaryFnRow({
      metadata: { execution_id: 'exec-other-999' },
    })])
    expect(checkLogsLocally({ dir, logs: sameRowJoinExecConflict }).findings)
      .toEqual(expect.arrayContaining(['inconsistent_canary_identity', 'missing_canary_execution_join']))

    // Missing source, bare empty array, non-ok status, wrong project_ref, or pre-run fetched_at all fail closed.
    for (const name of ['edge_logs', 'function_edge_logs', 'function_logs', 'postgres_logs']) {
      for (const badVal of [
        undefined,
        [],
        { status: 'error', fetched_at: fetchedAt, project_ref: 'yqjtawffpesplqyurlpj', rows: [] },
        { status: 'ok', fetched_at: fetchedAt, project_ref: 'fqgpzhwvvfsxswlnbbgg', rows: [] },
        { status: 'ok', fetched_at: new Date(Date.parse(corr.started_at) - 10_000).toISOString(), project_ref: 'yqjtawffpesplqyurlpj', rows: [] },
      ]) {
        const b = makeCleanBundle()
        if (badVal === undefined) delete b.sources[name]
        else b.sources[name] = badVal
        const res = checkLogsLocally({ dir, logs: b })
        expect(res.ok, `${name} bad fetch`).toBe(false)
        expect(res.findings, `${name} bad fetch`).toContain(`unverified_source:${name}`)
      }
    }

    // Never accept success (201) or replay (200) as canary anchor.
    for (const badStatus of [200, 201]) {
      const b = makeCleanBundle()
      b.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({ response: { status_code: badStatus } })])
      const res = checkLogsLocally({ dir, logs: b })
      expect(res.ok, `status ${badStatus}`).toBe(false)
      expect(res.canaryAnchor, `status ${badStatus}`).toBe(false)
      expect(res.findings, `status ${badStatus}`).toEqual(expect.arrayContaining(['missing_canary_anchor', 'missing_canary_execution_join']))
    }

    // Never accept same grant/window alone without exact traceparent anchor.
    const noMarker = makeCleanBundle()
    noMarker.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({
      request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: {} },
    })])
    expect(checkLogsLocally({ dir, logs: noMarker }).findings)
      .toEqual(expect.arrayContaining(['missing_canary_anchor', 'missing_canary_execution_join']))

    // Never accept interchangeable IDs: request_id cannot substitute for execution_id, and edge_logs cannot substitute for function_edge_logs.
    const reqIdOnly = makeCleanBundle()
    reqIdOnly.sources.function_edge_logs = okSrc([makeCanaryEdgeRow({ execution_id: undefined, request_id: EXEC_ID })])
    reqIdOnly.sources.function_logs = okSrc([makeCanaryFnRow({ execution_id: undefined, request_id: EXEC_ID })])
    expect(checkLogsLocally({ dir, logs: reqIdOnly }).findings)
      .toEqual(expect.arrayContaining(['missing_canary_anchor', 'missing_canary_execution_join']))

    const gatewayOnly = makeCleanBundle()
    gatewayOnly.sources.edge_logs = okSrc([makeCanaryEdgeRow()])
    gatewayOnly.sources.function_edge_logs = okSrc([])
    expect(checkLogsLocally({ dir, logs: gatewayOnly }).findings)
      .toEqual(expect.arrayContaining(['missing_canary_anchor', 'missing_canary_execution_join']))

    // Duplicate/ambiguous canary anchor (both two distinct execution_ids AND duplicate rows with the same execution_id) fails closed.
    const ambiguous = makeCleanBundle()
    ambiguous.sources.function_edge_logs = okSrc([makeCanaryEdgeRow(), makeCanaryEdgeRow({ execution_id: 'exec-other-999' })])
    expect(checkLogsLocally({ dir, logs: ambiguous }).findings)
      .toEqual(expect.arrayContaining(['ambiguous_canary_anchor', 'missing_canary_execution_join']))

    const duplicateSameExec = makeCleanBundle()
    duplicateSameExec.sources.function_edge_logs = okSrc([makeCanaryEdgeRow(), makeCanaryEdgeRow()])
    expect(checkLogsLocally({ dir, logs: duplicateSameExec }).findings)
      .toEqual(expect.arrayContaining(['ambiguous_canary_anchor', 'missing_canary_execution_join']))

    // Mismatched or missing function identity on function_logs fails closed even with matching execution_id.
    const wrongFnId = makeCleanBundle()
    wrongFnId.sources.function_logs = okSrc([makeCanaryFnRow({ function_id: OTHER_FN_ID })])
    const wrongFnRes = checkLogsLocally({ dir, logs: wrongFnId })
    expect(wrongFnRes.canaryAnchor).toBe(true)
    expect(wrongFnRes.executionJoin).toBe(false)
    expect(wrongFnRes.findings).toContain('missing_canary_execution_join')

    const missingFnIdentity = makeCleanBundle()
    missingFnIdentity.sources.function_logs = okSrc([makeCanaryFnRow({ function_id: undefined, function_name: undefined, slug: undefined })])
    expect(checkLogsLocally({ dir, logs: missingFnIdentity }).findings).toContain('missing_canary_execution_join')

    // Every documented privacy/capability leak across any source is caught without echoing the value.
    const leakCases = [
      ['canary_secret_window', 'edge_logs', `leak ${canarySecret.slice(13, 21)}`, canarySecret.slice(13, 21)],
      ['canary_token', 'function_edge_logs', `leak ${GID}.${canarySecret}`, canarySecret],
      ['canary_secret_sha256', 'function_logs', `leak ${sha(canarySecret)}`, sha(canarySecret)],
      ['grant_secret_window', 'function_logs', `leak ${SECRET.slice(4, 12)}`, SECRET.slice(4, 12)],
      ['grant_token', 'edge_logs', `leak ${GID}.${SECRET}`, SECRET],
      ['grant_secret_sha256', 'postgres_logs', `leak ${sha(SECRET)}`, sha(SECRET)],
      ['invite_token', 'postgres_logs', `leak ${INVITE.toUpperCase()}`, INVITE],
      ['grant_header_value', 'edge_logs', 'x-trustflow-grant: deadbeef12345678', 'deadbeef12345678'],
      ['counterpart_address', 'postgres_logs', 'hirer=CP@EXAMPLE.TEST', 'cp@example.test'],
      ['guest_token', 'function_logs', `tok=${GUEST_TOK}`, GUEST_TOK],
      ['guest_token', 'function_edge_logs', 'guest_access_token=abcdef0123456789', 'abcdef0123456789'],
    ]
    for (const [expectedFinding, source, message, leakedValue] of leakCases) {
      const b = makeCleanBundle()
      b.sources[source].rows.push({ timestamp: corr.finished_at, message })
      const res = checkLogsLocally({ dir, logs: b })
      expect(res.ok, `${expectedFinding} in ${source}`).toBe(false)
      expect(res.findings, `${expectedFinding} in ${source}`).toContain(expectedFinding)
      expect(JSON.stringify(res), expectedFinding).not.toContain(leakedValue)
    }

    // CLI --check-logs works offline on a 0600 JSON bundle and never prints sensitive values.
    // It now requires BOTH the canary check and the run-bound accept binding.
    const ACCEPT_EXEC = 'exec-accept-def456'
    const withAccept = makeCleanBundle()
    withAccept.sources.function_edge_logs.rows.push({ timestamp: corr.accept_sent_at, execution_id: ACCEPT_EXEC, function_id: FN_ID,
      project_ref: 'yqjtawffpesplqyurlpj', request: { pathname: '/functions/v1/delegated-counterpart-accept', headers: { user_agent: corr.accept_user_agent } },
      response: { status_code: 201 } })
    withAccept.sources.function_logs.rows.push({ timestamp: corr.accept_sent_at, execution_id: ACCEPT_EXEC, function_id: FN_ID, project_ref: 'yqjtawffpesplqyurlpj' })
    const logFile = path.join(dir, 'logs.fetched.json')
    writeFileSync(logFile, JSON.stringify(withAccept))
    chmodSync(logFile, 0o600)
    const cliOut = execFileSync(process.execPath, ['scripts/agents/counterpart-accept-agent.mjs', '--check-logs', logFile], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TF_CHANNEL_DIR: dir },
      encoding: 'utf8',
    })
    expect(cliOut).toContain('logs: PASS (sources=4/4, canary_anchor=true, exec_join=true, findings=none)')
    expect(cliOut).toContain('accept_binding: PASS (accept_anchor=true, accept_join=true, findings=none)')
    // A canary-only bundle (no run-bound 201) now fails the CLI.
    const canaryOnly = path.join(dir, 'logs.canary-only.json')
    writeFileSync(canaryOnly, JSON.stringify(makeCleanBundle()))
    chmodSync(canaryOnly, 0o600)
    let cliErr
    try {
      execFileSync(process.execPath, ['scripts/agents/counterpart-accept-agent.mjs', '--check-logs', canaryOnly], {
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TF_CHANNEL_DIR: dir }, encoding: 'utf8', stdio: 'pipe' })
    } catch (e) { cliErr = e }
    expect(cliErr?.status).toBe(1)
    expect(String(cliErr.stdout)).toContain('accept_binding: FAIL (accept_anchor=false, accept_join=false, findings=missing_accept_anchor,missing_accept_execution_join)')
    expect(cliOut).not.toContain(SECRET)
    expect(cliOut).not.toContain(canarySecret)
    expect(cliOut).not.toContain('cp@example.test')
    expect(cliOut).not.toContain(GUEST_TOK)
  })

  it('checkAcceptBindingLocally binds exactly one route 201 by the run-bound accept marker + execution_id join, and fails closed', async () => {
    const { client } = fakeServer()
    expect(await runAcceptAgent({ dir, env: {}, client })).toEqual([])
    const corr = JSON.parse(readFileSync(path.join(dir, 'correlation.json'), 'utf8'))
    const FN_ID = '88888888-8888-4888-8888-888888888888'
    const EXEC = 'exec-accept-0001'
    const fetchedAt = new Date(Date.parse(corr.finished_at) + 2_000).toISOString()
    const okSrc = rows => ({ status: 'ok', fetched_at: fetchedAt, project_ref: 'yqjtawffpesplqyurlpj', rows })
    const ROUTE = '/functions/v1/delegated-counterpart-accept'
    // Hosted shape measured on E2E: flat log_attributes keys, string status code.
    const acceptRow = (over = {}, attrs = {}) => ({ timestamp: corr.accept_sent_at,
      log_attributes: { 'request.pathname': ROUTE, 'response.status_code': '201', 'request.headers.user_agent': corr.accept_user_agent,
        execution_id: EXEC, function_id: FN_ID, project_ref: 'yqjtawffpesplqyurlpj', ...attrs }, ...over })
    const joinRow = (over = {}) => ({ timestamp: corr.accept_sent_at, log_attributes: { execution_id: EXEC, function_id: FN_ID, project_ref: 'yqjtawffpesplqyurlpj' }, ...over })
    const bundle = ({ edge = [acceptRow()], fn = [joinRow()] } = {}) => ({ sources: { function_edge_logs: okSrc(edge), function_logs: okSrc(fn) } })
    const check = b => checkAcceptBindingLocally({ dir, logs: b })

    expect(check(bundle())).toEqual({ ok: true, acceptAnchor: true, acceptJoin: true, findings: [] })
    // An anchor without function_id still joins on a consistent execution (slug match, one function_id).
    expect(check(bundle({ edge: [acceptRow({}, { function_id: undefined })],
      fn: [joinRow({ log_attributes: { execution_id: EXEC, function_id: FN_ID, function_name: 'delegated-counterpart-accept', project_ref: 'yqjtawffpesplqyurlpj' } })] })))
      .toEqual({ ok: true, acceptAnchor: true, acceptJoin: true, findings: [] })

    const cases = [
      ['marker not preserved by hosted logs (UNVERIFIED)', bundle({ edge: [acceptRow({}, { 'request.headers.user_agent': 'Deno/1.0' })] }), 'missing_accept_anchor'],
      ['marker on two rows', bundle({ edge: [acceptRow(), acceptRow({}, { execution_id: 'exec-accept-0002' })] }), 'ambiguous_accept_anchor'],
      ['marker on a replay 200, not a 201', bundle({ edge: [acceptRow({}, { 'response.status_code': '200' })] }), 'accept_anchor_not_route_201'],
      ['marker on another path', bundle({ edge: [acceptRow({}, { 'request.pathname': '/functions/v1/log-event' })] }), 'accept_anchor_not_route_201'],
      ['another project on the row', bundle({ edge: [acceptRow({}, { project_ref: 'fqgpzhwvvfsxswlnbbgg' })] }), 'inconsistent_accept_identity'],
      ['same-row status aliases disagree', bundle({ edge: [acceptRow({ response: { status_code: 403 } })] }), 'inconsistent_accept_identity'],
      ['no execution id', bundle({ edge: [acceptRow({}, { execution_id: undefined })] }), 'missing_accept_execution_id'],
      ['no join row', bundle({ fn: [] }), 'missing_accept_execution_join'],
      ['a conflicting join row', bundle({ fn: [joinRow(), joinRow({ log_attributes: { execution_id: EXEC, function_id: 'other-fn' } })] }), 'inconsistent_accept_identity'],
      ['the row outside the run window', bundle({ edge: [acceptRow({ timestamp: '2001-01-01T00:00:00.000Z' })] }), 'missing_accept_anchor'],
      ['a source that is not verified', { sources: { function_edge_logs: { rows: [acceptRow()] }, function_logs: okSrc([joinRow()]) } }, 'unverified_source:function_edge_logs'],
      ['the canary marker instead of the accept marker', bundle({ edge: [acceptRow({}, { 'request.headers.user_agent': corr.canary_user_agent })] }), 'missing_accept_anchor'],
      // T298: an anchor WITHOUT function_id, and join rows for its execution that disagree on function_id;
      // a matching slug on one row must not establish the join.
      ['an anchor without function_id and join rows disagreeing on it', bundle({
        edge: [acceptRow({}, { function_id: undefined })],
        fn: [joinRow({ log_attributes: { execution_id: EXEC, function_id: FN_ID, function_name: 'delegated-counterpart-accept', project_ref: 'yqjtawffpesplqyurlpj' } }),
          joinRow({ log_attributes: { execution_id: EXEC, function_id: 'other-fn', project_ref: 'yqjtawffpesplqyurlpj' } })],
      }), 'inconsistent_accept_identity'],
      ['an anchor without function_id and join rows disagreeing, conflicting row first', bundle({
        edge: [acceptRow({}, { function_id: undefined })],
        fn: [joinRow({ log_attributes: { execution_id: EXEC, function_id: 'other-fn', project_ref: 'yqjtawffpesplqyurlpj' } }),
          joinRow({ log_attributes: { execution_id: EXEC, function_id: FN_ID, function_name: 'delegated-counterpart-accept', project_ref: 'yqjtawffpesplqyurlpj' } })],
      }), 'inconsistent_accept_identity'],
    ]
    for (const [label, b, finding] of cases) {
      const r = check(b)
      expect(r.ok, label).toBe(false)
      expect(r.findings, label).toContain(finding)
      expect(JSON.stringify(r), label).not.toContain(corr.accept_user_agent)
    }

    // No accept was sent (stopped before the write) or an old correlation.json: never a pass.
    const corrPath = path.join(dir, 'correlation.json')
    const saved = readFileSync(corrPath, 'utf8')
    for (const [over, finding] of [[{ accept_sent_at: null }, 'accept_not_sent'], [{ accept_user_agent: undefined }, 'missing_accept_marker_record']]) {
      writeFileSync(corrPath, JSON.stringify({ ...corr, ...over }))
      chmodSync(corrPath, 0o600)
      expect(check(bundle())).toMatchObject({ ok: false, findings: [finding] })
    }
    writeFileSync(corrPath, saved)
    chmodSync(corrPath, 0o600)
  })
})
