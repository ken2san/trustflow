import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readAcceptConfig, runAcceptAgent, isOwnAcceptance, checkLogsLocally } from '../../scripts/agents/counterpart-accept-agent.mjs'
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
    if (!req.grant || id !== GID || secret !== SECRET || (req.extra ?? []).length) {
      return { status: 403, error: 'delegation_refused', json: { error: 'delegation_refused' }, requestId: 'req-canary-1' }
    }
    if (req.digest !== digestV2(PREVIEW)) return { status: 409, error: 'terms_changed', json: {} }
    if (!accepted) {
      accepted = true
      return { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: event() }, requestId: 'req-accept-1' }
    }
    if (req.name !== 'agent r11-6-test') return { status: 409, error: 'intent_mismatch', json: { error: 'intent_mismatch' } }
    return { status: 200, error: 'none', json: { status: 'replayed', contract_id: CID, event: event() } }
  }
  return { calls, client: { preview, accept } }
}

describe('counterpart accept agent (R11-6 harness, offline)', () => {
  // What each call was: 'grant' / 'grant+bearer' carry the REAL secret; the rest carry none.
  const kindOf = c => c.kind !== 'accept' ? 'preview'
    : c.grant === null ? 'none'
      : c.grant.endsWith(SECRET) ? (c.extra?.length ? 'grant+bearer' : 'grant')
        : (c.extra?.length ? 'fake+bearer' : 'fake')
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
    const { client } = fakeServer({ accept: (req) => (req.grant && req.grant.endsWith(SECRET) && !(req.extra ?? []).length
      ? { status: 503, error: 'delegated_accept_unavailable', json: {} } : { status: 403, error: 'delegation_refused', json: {} }) })
    const failures = await runAcceptAgent({ dir, env: {}, client })
    expect(failures).toEqual(['accepted once under the grant'])
    expect(out.join('\n')).toMatch(/unavailable \(route or v5 gate off; not a pass\)/)
  })

  it('a replay that returns another event, or another grant\'s acceptance, fails', async () => {
    const other = '55555555-5555-4555-8555-555555555555'
    const { client } = fakeServer({ accept: (req, s) => {
      if (!req.grant || !req.grant.endsWith(SECRET) || (req.extra ?? []).length) return { status: 403, error: 'delegation_refused', json: {} }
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
      canary_request_id: 'req-canary-1',
      accept_request_id: 'req-accept-1',
    })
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
    expect(typeof corrAfterLoss.finished_at).toBe('string')
    expect(readFileSync(canaryPath, 'utf8').trim()).toMatch(/^[0-9a-f]{64}$/)
  })

  it('checkLogsLocally requires verified fetch metadata for all 4 sources, shared request_id provenance, and private privacy.json checks without echoing secrets', async () => {
    const { client } = fakeServer()
    expect(await runAcceptAgent({ dir, env: {}, client })).toEqual([])
    const canarySecret = readFileSync(path.join(dir, 'canary.secret'), 'utf8').trim()
    const corr = JSON.parse(readFileSync(path.join(dir, 'correlation.json'), 'utf8'))
    const sha = s => createHash('sha256').update(s, 'utf8').digest('hex')
    const GUEST_TOK = '66666666-6666-4666-8666-666666666666'
    const OTHER_GID = '77777777-7777-4777-8777-777777777777'
    const fetchedAt = new Date(Date.parse(corr.finished_at) + 2_000).toISOString()
    const okSrc = rows => ({ status: 'ok', fetched_at: fetchedAt, project_ref: 'yqjtawffpesplqyurlpj', rows })

    const makeCleanBundle = () => ({
      sources: {
        edge_logs: okSrc([
          { timestamp: corr.canary_sent_at, request_id: 'req-canary-1', path: '/functions/v1/delegated-counterpart-accept', status: 403, header: 'x-trustflow-grant: [redacted]' },
        ]),
        function_edge_logs: okSrc([
          { timestamp: corr.finished_at, request_id: 'req-accept-1', path: '/functions/v1/delegated-counterpart-accept', status: 201 },
        ]),
        function_logs: okSrc([
          { timestamp: corr.canary_sent_at, request_id: 'req-canary-1', credential_id: GID, reason: 'delegation_refused' },
          { timestamp: corr.finished_at, request_id: 'req-accept-1', credential_id: GID, contract_id: CID, event_id: EID },
        ]),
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

    // Clean structured bundle with verified fetch metadata, all 4 sources, and shared request_id passes.
    expect(checkLogsLocally({ dir, logs: makeCleanBundle() })).toEqual({
      ok: true,
      sourcesChecked: ['edge_logs', 'function_edge_logs', 'function_logs', 'postgres_logs'],
      canaryEvidence: true,
      runCorrelation: true,
      sharedRequestLink: true,
      findings: [],
    })

    // Invalid/unstructured input fails closed.
    expect(checkLogsLocally({ dir, logs: 'plain text /functions/v1/delegated-counterpart-accept' }).findings)
      .toContain('invalid_log_bundle')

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

    // Rejects HTTP + function evidence that do NOT share a request_id (unlinked provenance).
    const unlinkedBundle = makeCleanBundle()
    unlinkedBundle.sources.function_edge_logs = okSrc([])
    unlinkedBundle.sources.function_logs = okSrc([
      { timestamp: corr.canary_sent_at, request_id: 'req-different-999', credential_id: GID, reason: 'delegation_refused' },
    ])
    const unlinkedRes = checkLogsLocally({ dir, logs: unlinkedBundle })
    expect(unlinkedRes.ok).toBe(false)
    expect(unlinkedRes.canaryEvidence).toBe(true)
    expect(unlinkedRes.runCorrelation).toBe(true)
    expect(unlinkedRes.sharedRequestLink).toBe(false)
    expect(unlinkedRes.findings).toContain('missing_shared_request_id')

    // Rejects unrelated route evidence (stale timestamp, wrong request_id, or different grant_id).
    const staleTs = new Date(Date.parse(corr.started_at) - 600_000).toISOString()
    const staleBundle = makeCleanBundle()
    staleBundle.sources.edge_logs = okSrc([{ timestamp: staleTs, request_id: 'req-canary-1', path: '/functions/v1/delegated-counterpart-accept', status: 403 }])
    staleBundle.sources.function_edge_logs = okSrc([])
    staleBundle.sources.function_logs = okSrc([{ timestamp: staleTs, request_id: 'req-canary-1', credential_id: GID }])
    const staleRes = checkLogsLocally({ dir, logs: staleBundle })
    expect(staleRes.ok).toBe(false)
    expect(staleRes.canaryEvidence).toBe(false)
    expect(staleRes.runCorrelation).toBe(false)
    expect(staleRes.sharedRequestLink).toBe(false)
    expect(staleRes.findings).toEqual(expect.arrayContaining(['missing_canary_evidence', 'missing_run_correlation', 'missing_shared_request_id']))

    const wrongGrantBundle = makeCleanBundle()
    wrongGrantBundle.sources.edge_logs = okSrc([{ timestamp: corr.canary_sent_at, request_id: 'req-other-1', path: '/functions/v1/delegated-counterpart-accept', status: 403, credential_id: OTHER_GID }])
    wrongGrantBundle.sources.function_edge_logs = okSrc([])
    wrongGrantBundle.sources.function_logs = okSrc([{ timestamp: corr.canary_sent_at, request_id: 'req-other-1', credential_id: OTHER_GID, contract_id: CID }])
    const wrongGrantRes = checkLogsLocally({ dir, logs: wrongGrantBundle })
    expect(wrongGrantRes.ok).toBe(false)
    expect(wrongGrantRes.canaryEvidence).toBe(false)
    expect(wrongGrantRes.runCorrelation).toBe(false)
    expect(wrongGrantRes.sharedRequestLink).toBe(false)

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
    const logFile = path.join(dir, 'logs.fetched.json')
    writeFileSync(logFile, JSON.stringify(makeCleanBundle()))
    chmodSync(logFile, 0o600)
    const cliOut = execFileSync(process.execPath, ['scripts/agents/counterpart-accept-agent.mjs', '--check-logs', logFile], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TF_CHANNEL_DIR: dir },
      encoding: 'utf8',
    })
    expect(cliOut).toContain('logs: PASS (sources=4/4, canary=true, run_corr=true, shared_req=true, findings=none)')
    expect(cliOut).not.toContain(SECRET)
    expect(cliOut).not.toContain(canarySecret)
    expect(cliOut).not.toContain('cp@example.test')
    expect(cliOut).not.toContain(GUEST_TOK)
  })
})
