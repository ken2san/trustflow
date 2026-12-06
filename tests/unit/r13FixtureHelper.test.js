import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  GRANT_SPECS, SHORT_TTL_MS, HOUR_MS, TEST_DEAL_PREFIX, ownerAssertedEvent, parseCliArgs, readFixtureInput, resolveRunDirs,
  FAKE_GRANT, runCreateDeal, runExportOwnerReceipt, runMintPostAccept, runMintPreAccept, runMintShort, runOwnerDelegate, runProbeRevoked,
  runRevokeAll, runTeardownProbes, spawnOwnerAgent, verifyGrantReadback,
} from '../../scripts/agents/r13-fixture-helper.mjs'
import { readAcceptConfig } from '../../scripts/agents/counterpart-accept-agent.mjs'
import { readAgentConfig } from '../../scripts/agents/owner-delegate-agent.mjs'
import { ClientError, readGrantFile } from '../../scripts/lib/delegatedClient.mjs'

const E2E_REF = 'yqjtawffpesplqyurlpj'
const PROD_REF = 'fqgpzhwvvfsxswlnbbgg'
const RUN = 'r13-01'
const EARNER_ID = '11111111-1111-4111-8111-111111111111'
const COUNTERPART_ID = '22222222-2222-4222-8222-222222222222'
const CONTRACT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_CONTRACT = '99999999-9999-4999-8999-999999999999'
const INVITE_TOKEN = '44444444-4444-4444-8444-444444444444'
const EMAIL = 'Counterpart-R13@Example.Invalid'
const EMAIL_NORM = 'counterpart-r13@example.invalid'
const PUB_KEY = 'sb_publishable_offline_r13_key'
const SR = { kind: 'legacy_jwt', key: 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.offline' }
const OWNER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.owner_offline'
const NOW = Date.parse('2026-12-06T15:00:00.000Z')
const sha = s => createHash('sha256').update(s, 'utf8').digest('hex')
const GRANT_IDS = [
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
]
const SECRETS = ['a1', 'b2', 'c3', 'd4'].map(s => s.repeat(32))

let base
let repoRoot
let runDir
let admin

const writePrivate = (p, v) => { writeFileSync(p, typeof v === 'string' ? v : JSON.stringify(v), { mode: 0o600 }); chmodSync(p, 0o600) }
const readJson = p => JSON.parse(readFileSync(p, 'utf8'))
const mode = p => statSync(p).mode & 0o7777

function writeInput(overrides = {}) {
  writePrivate(path.join(admin, 'fixture-input.json'), {
    project_ref: E2E_REF, run: RUN, approved_earner_user_id: EARNER_ID, invited_hirer_email: EMAIL,
    counterpart_lookup: { project_ref: E2E_REF, run: RUN, user_id: COUNTERPART_ID, normalized_email: EMAIL_NORM, verified_by: 'operator-r13' },
    counterparty_name: 'R13 Test Counterpart',
    ...overrides,
  })
}

function seedDeal(state = {}) {
  writePrivate(path.join(admin, 'fixture-state.json'), {
    run: RUN, project_ref: E2E_REF, approved_earner_user_id: EARNER_ID, counterpart_issuer_id: COUNTERPART_ID,
    deal_status: 'created', contract_id: CONTRACT_ID, pre_accept_status: 'not_started', post_accept_status: 'not_started',
    short_status: 'not_started', owner_run_status: 'not_started', export_status: 'not_started', grants: {}, ...state,
  })
  writePrivate(path.join(admin, 'deal.private.json'), {
    run: RUN, project_ref: E2E_REF, contract_id: CONTRACT_ID, earner_user_id: EARNER_ID, counterpart_issuer_id: COUNTERPART_ID,
    normalized_invited_email: EMAIL_NORM, invite_token: INVITE_TOKEN,
  })
}

/** An in-memory entry_agent_credentials table behaving like the reviewed RPCs. */
function fakeService({ bound = true, tamper = null, refuseKind = null, failRevoke = null, extraRows = [] } = {}) {
  const rows = [...extraRows]
  const calls = { issue: [], revoke: [], list: 0 }
  const svc = {
    rows, calls, clock: NOW,
    issueGrant: async ({ serviceAuth, payload }) => {
      expect(serviceAuth).toBe(SR)
      calls.issue.push(payload)
      if (refuseKind && payload.p_issuer_kind === refuseKind) return { status: 200, body: { status: 'not_authorized' } }
      const row = {
        id: payload.p_id, contract_id: payload.p_contract_id, issuer_id: payload.p_issuer_id, issuer_kind: payload.p_issuer_kind,
        secret_hash: payload.p_secret_hash, invite_hash: payload.p_invite === null ? null : sha(payload.p_invite),
        scopes: payload.p_scopes, created_at: new Date(svc.clock).toISOString(), expires_at: payload.p_expires_at, revoked_at: null,
      }
      rows.push(tamper ? tamper(row) : row)
      return { status: 200, body: { status: 'issued', id: payload.p_id, contract_id: payload.p_contract_id, issuer_id: payload.p_issuer_id,
        issuer_kind: payload.p_issuer_kind, scopes: payload.p_scopes, expires_at: payload.p_expires_at } }
    },
    readGrant: async ({ grantId }) => ({ status: 200, body: rows.filter(r => r.id === grantId) }),
    listContractGrants: async ({ contractId }) => { calls.list += 1; return { status: 200, body: rows.filter(r => r.contract_id === contractId || r.__leak) } },
    revokeGrant: async ({ contractId, grantId, issuerId }) => {
      calls.revoke.push(grantId)
      if (failRevoke === grantId) return { status: 200, body: { status: 'not_authorized' } }
      const r = rows.find(x => x.id === grantId && x.contract_id === contractId && x.issuer_id === issuerId)
      if (!r) return { status: 200, body: { status: 'not_authorized' } }
      r.revoked_at = r.revoked_at ?? new Date(NOW + 1).toISOString()
      return { status: 200, body: { status: 'revoked' } }
    },
    readContract: async () => ({ status: 200, body: [{ id: CONTRACT_ID, earner_user_id: EARNER_ID,
      counterpart_account_id: bound ? COUNTERPART_ID : null, invite_token_used_at: bound ? new Date(NOW).toISOString() : null }] }),
  }
  return svc
}

function ids() {
  let i = 0
  let j = 0
  return { newGrantId: () => GRANT_IDS[i++], newSecretHex: () => SECRETS[j++] }
}

const common = () => ({ dir: runDir, env: {}, repoRoot, now: () => NOW, getPublishableKey: async () => PUB_KEY, getServiceRoleKey: async () => SR })

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-r13-fixture-')))
  repoRoot = path.join(base, 'repo')
  mkdirSync(path.join(repoRoot, 'supabase', '.temp'), { recursive: true })
  writeFileSync(path.join(repoRoot, 'supabase', '.temp', 'project-ref'), `${E2E_REF}\n`)
  runDir = path.join(base, 'run')
  mkdirSync(runDir, { mode: 0o700 })
  chmodSync(runDir, 0o700)
  for (const d of ['admin', 'cp-accept', 'owner', 'cp-post']) { mkdirSync(path.join(runDir, d), { mode: 0o700 }); chmodSync(path.join(runDir, d), 0o700) }
  admin = path.join(runDir, 'admin')
  writeInput()
})

afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('r13-fixture-helper guards', () => {
  it('accepts exactly one known stage and nothing else in argv', () => {
    expect(parseCliArgs(['revoke-all'])).toBe('revoke-all')
    for (const bad of [[], ['mint-grant'], ['create-deal', '--email=x@y.z'], ['revoke-all', 'extra']]) {
      expect(() => parseCliArgs(bad)).toThrow(ClientError)
    }
  })

  it('hard-refuses production by URL, by env override and by linked ref, and refuses the issuance flag', async () => {
    seedDeal()
    await expect(runRevokeAll({ ...common(), supabaseUrl: `https://${PROD_REF}.supabase.co`, service: fakeService() })).rejects.toThrow(/not the E2E project/)
    await expect(runRevokeAll({ ...common(), env: { SUPABASE_URL: `https://${PROD_REF}.supabase.co` }, service: fakeService() })).rejects.toThrow(/SUPABASE_URL/)
    await expect(runRevokeAll({ ...common(), env: { ENTRY_CREDENTIAL_ISSUANCE: 'on' }, service: fakeService() })).rejects.toThrow(/issuance_flag/)
    writeFileSync(path.join(repoRoot, 'supabase', '.temp', 'project-ref'), `${PROD_REF}\n`)
    await expect(runRevokeAll({ ...common(), service: fakeService() })).rejects.toThrow(/linked project-ref/)
  })

  it('requires the run dir outside the repo and four 0700 actor subdirs', () => {
    expect(Object.keys(resolveRunDirs(runDir, repoRoot)).sort()).toEqual(['admin', 'cp-accept', 'cp-post', 'owner', 'root'])
    chmodSync(path.join(runDir, 'cp-post'), 0o755)
    expect(() => resolveRunDirs(runDir, repoRoot)).toThrow(/cp-post.*0700/)
    chmodSync(path.join(runDir, 'cp-post'), 0o700)
    rmSync(path.join(runDir, 'owner'), { recursive: true })
    expect(() => resolveRunDirs(runDir, repoRoot)).toThrow(/owner/)
    const inside = path.join(repoRoot, 'run')
    mkdirSync(inside, { mode: 0o700 })
    chmodSync(inside, 0o700)
    expect(() => resolveRunDirs(inside, repoRoot)).toThrow(/outside_repo/)
  })

  it('refuses a fixture input for another row or with unbound actors', () => {
    writeInput({ run: 'r11-6-01', counterpart_lookup: { project_ref: E2E_REF, run: 'r11-6-01', user_id: COUNTERPART_ID, normalized_email: EMAIL_NORM, verified_by: 'op' } })
    expect(() => readFixtureInput(admin)).toThrow(/run/)
    writeInput({ counterpart_lookup: { project_ref: E2E_REF, run: RUN, user_id: EARNER_ID, normalized_email: EMAIL_NORM, verified_by: 'op' } })
    expect(() => readFixtureInput(admin)).toThrow(/user_id_matches_earner/)
  })
})

describe('create-deal', () => {
  const ownerAuth = () => writePrivate(path.join(admin, 'owner-auth.private.json'), { email: 'earner@example.invalid', password: 'synthetic' })
  const createDeal = calls => async req => {
    calls.push(req)
    return { status: 200, body: { status: 'created', contract: { id: CONTRACT_ID, earner_user_id: EARNER_ID, invite_token: INVITE_TOKEN,
      project_name: req.payload.p_project_name, invited_hirer_email: req.payload.p_invited_hirer_email } } }
  }

  it('creates one R13 deal, writes 0600 deal.private.json, disposes owner auth, and refuses a repeat with zero calls', async () => {
    ownerAuth()
    const calls = []
    const r = await runCreateDeal({ ...common(), getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }), owner: { createDeal: createDeal(calls) } })
    expect(r).toEqual({ status: 'ok', stage: 'create_deal', project_ref: E2E_REF, run: RUN, contract_id: CONTRACT_ID, owner_auth_disposed: 'deleted' })
    expect(calls[0].payload.p_project_name).toBe(`${TEST_DEAL_PREFIX}${RUN}`)
    expect(existsSync(path.join(admin, 'owner-auth.private.json'))).toBe(false)
    expect(mode(path.join(admin, 'deal.private.json'))).toBe(0o600)
    expect(readJson(path.join(admin, 'fixture-state.json'))).toMatchObject({ deal_status: 'created', contract_id: CONTRACT_ID, pre_accept_status: 'not_started' })
    for (const s of [INVITE_TOKEN, EMAIL, EMAIL_NORM, OWNER_TOKEN, PUB_KEY]) expect(JSON.stringify(r)).not.toContain(s)

    ownerAuth()
    let sessions = 0
    await expect(runCreateDeal({ ...common(), getOwnerSession: async () => { sessions += 1 }, owner: { createDeal: createDeal(calls) } }))
      .rejects.toThrow(/already_exists_refusing_repeat/)
    expect(sessions).toBe(0)
    expect(calls).toHaveLength(1)
    expect(existsSync(path.join(admin, 'owner-auth.private.json'))).toBe(false)
  })

  it('refuses a session for another earner before any write', async () => {
    ownerAuth()
    const calls = []
    const r = await runCreateDeal({ ...common(), getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: COUNTERPART_ID, apiKey: PUB_KEY }), owner: { createDeal: createDeal(calls) } })
    expect(r).toMatchObject({ status: 'failed', reason: 'earner_identity_mismatch', owner_auth_disposed: 'deleted' })
    expect(calls).toHaveLength(0)
    expect(existsSync(path.join(admin, 'deal.private.json'))).toBe(false)
  })
})

describe('mint-pre-accept', () => {
  it('mints G_cp_accept (invite bound) and G_owner (no invite) with readback, into isolated 0600 actor files', async () => {
    seedDeal()
    const svc = fakeService()
    const r = await runMintPreAccept({ ...common(), ...ids(), service: svc })
    expect(r).toMatchObject({ status: 'ok', grants: { cp_accept: GRANT_IDS[0], owner: GRANT_IDS[1] }, readback_verified: true })
    const [acc, own] = svc.calls.issue
    expect(acc).toMatchObject({ p_issuer_id: COUNTERPART_ID, p_issuer_kind: 'counterpart_account', p_scopes: ['read', 'accept'], p_invite: INVITE_TOKEN,
      p_secret_hash: sha(SECRETS[0]), p_expires_at: new Date(NOW + HOUR_MS).toISOString() })
    expect(own).toMatchObject({ p_issuer_id: EARNER_ID, p_issuer_kind: 'owner_account', p_scopes: ['read', 'performance.asserted', 'payment.acknowledged'], p_invite: null })
    // Only sha256(secret) ever leaves the machine.
    for (const s of SECRETS) expect(JSON.stringify(svc.calls.issue)).not.toContain(s)

    const cpa = path.join(runDir, 'cp-accept')
    const ownDir = path.join(runDir, 'owner')
    for (const f of [path.join(cpa, 'grant'), path.join(cpa, 'accept.json'), path.join(ownDir, 'grant'), path.join(ownDir, 'agent.json')]) expect(mode(f)).toBe(0o600)
    expect(readGrantFile(path.join(cpa, 'grant')).grant).toBe(`${GRANT_IDS[0]}.${SECRETS[0]}`)
    expect(readAcceptConfig(cpa)).toMatchObject({ run: RUN, grant_id: GRANT_IDS[0], invite_token: INVITE_TOKEN, publishable_key: PUB_KEY })
    expect(readAgentConfig(ownDir)).toMatchObject({ run: RUN, contract_id: CONTRACT_ID, grant_id: GRANT_IDS[1], scopes: [...GRANT_SPECS.owner.scopes] })
    // Neither actor dir holds the other's grant.
    expect(readFileSync(path.join(ownDir, 'grant'), 'utf8')).not.toContain(SECRETS[0])
    expect(readJson(path.join(admin, 'fixture-state.json'))).toMatchObject({ pre_accept_status: 'issued', grants: { cp_accept: { status: 'issued' }, owner: { status: 'issued' } } })
    for (const s of [...SECRETS, INVITE_TOKEN, PUB_KEY, SR.key]) expect(JSON.stringify(r)).not.toContain(s)

    await expect(runMintPreAccept({ ...common(), ...ids(), service: svc })).rejects.toThrow(/already_exists_refusing_repeat/)
  })

  it('fails closed when the owner grant reads back with an invite_hash, and never repeats', async () => {
    seedDeal()
    const svc = fakeService({ tamper: row => (row.issuer_kind === 'owner_account' ? { ...row, invite_hash: 'ab'.repeat(32) } : row) })
    const r = await runMintPreAccept({ ...common(), ...ids(), service: svc })
    expect(r).toMatchObject({ status: 'failed', grant: 'owner', reason: 'readback_invite_hash_not_null' })
    expect(existsSync(path.join(runDir, 'owner', 'agent.json'))).toBe(false)
    expect(readJson(path.join(admin, 'fixture-state.json')).pre_accept_status).toBe('failed')
  })

  it('stops at the first refused mint without minting the owner grant', async () => {
    seedDeal()
    const svc = fakeService({ refuseKind: 'counterpart_account' })
    const r = await runMintPreAccept({ ...common(), ...ids(), service: svc })
    expect(r).toMatchObject({ status: 'failed', grant: 'cp_accept', reason: 'not_authorized' })
    expect(svc.calls.issue).toHaveLength(1)
    expect(existsSync(path.join(runDir, 'cp-accept', 'accept.json'))).toBe(false)
  })

  it('reports a thrown RPC as an ambiguous write, keeping the local grant for reconciliation', async () => {
    seedDeal()
    const svc = { ...fakeService(), issueGrant: async () => { throw new Error('timeout') } }
    const r = await runMintPreAccept({ ...common(), ...ids(), service: svc })
    expect(r).toMatchObject({ status: 'ambiguous_write', grant: 'cp_accept', grant_id: GRANT_IDS[0] })
    expect(existsSync(path.join(runDir, 'cp-accept', 'grant'))).toBe(true)
  })
})

async function preAccepted(svc) {
  seedDeal()
  const r = await runMintPreAccept({ ...common(), ...ids(), service: svc })
  expect(r.status).toBe('ok')
}

const nth = i => ({ newGrantId: () => GRANT_IDS[i], newSecretHex: () => SECRETS[i] })

describe('mint-post-accept and mint-short', () => {
  it('mints G_cp_post (null invite_hash), copies G_cp_accept and writes phase2.json without a short grant', async () => {
    const svc = fakeService()
    await preAccepted(svc)
    const r = await runMintPostAccept({ ...common(), ...nth(2), service: svc })
    expect(r).toMatchObject({ status: 'ok', grants: { cp_post: GRANT_IDS[2] }, readback_verified: true })
    expect(svc.calls.issue[2]).toMatchObject({ p_issuer_id: COUNTERPART_ID, p_scopes: ['read', 'performance.accepted'], p_invite: null,
      p_expires_at: new Date(NOW + HOUR_MS).toISOString() })
    const cpp = path.join(runDir, 'cp-post')
    for (const f of ['grant-post', 'grant-accept-ref', 'phase2.json']) expect(mode(path.join(cpp, f))).toBe(0o600)
    expect(existsSync(path.join(cpp, 'grant-short'))).toBe(false)
    expect(readGrantFile(path.join(cpp, 'grant-post')).grantId).toBe(GRANT_IDS[2])
    expect(readFileSync(path.join(cpp, 'grant-accept-ref'), 'utf8')).toBe(readFileSync(path.join(runDir, 'cp-accept', 'grant'), 'utf8'))
    expect(readJson(path.join(cpp, 'phase2.json'))).toEqual({ run: RUN, contract_id: CONTRACT_ID, publishable_key: PUB_KEY,
      grant_post_id: GRANT_IDS[2], grant_post_expires_at: new Date(NOW + HOUR_MS).toISOString(), grant_accept_ref_id: GRANT_IDS[0] })
    expect(readJson(path.join(admin, 'fixture-state.json'))).toMatchObject({ post_accept_status: 'issued', short_status: 'not_started' })
  })

  it('mint-short mints the 65 s G_cp_short only after G_cp_post, adds it to phase2.json, and never repeats', async () => {
    const svc = fakeService()
    await preAccepted(svc)
    await expect(runMintShort({ ...common(), ...nth(3), service: svc })).rejects.toThrow(/post_accept_not_issued/)
    expect((await runMintPostAccept({ ...common(), ...nth(2), service: svc })).status).toBe('ok')
    const later = NOW + 10 * 60_000
    svc.clock = later
    const r = await runMintShort({ ...common(), now: () => later, ...nth(3), service: svc })
    expect(r).toMatchObject({ status: 'ok', grants: { cp_short: GRANT_IDS[3] }, cp_short_expires_at: new Date(later + SHORT_TTL_MS).toISOString() })
    expect(svc.calls.issue[3]).toMatchObject({ p_scopes: ['read', 'payment.reported'], p_invite: null, p_expires_at: new Date(later + 65_000).toISOString() })
    const cpp = path.join(runDir, 'cp-post')
    expect(mode(path.join(cpp, 'grant-short'))).toBe(0o600)
    expect(mode(path.join(cpp, 'phase2.json'))).toBe(0o600)
    expect(readJson(path.join(cpp, 'phase2.json'))).toMatchObject({ grant_post_id: GRANT_IDS[2], grant_short_id: GRANT_IDS[3],
      grant_short_expires_at: new Date(later + SHORT_TTL_MS).toISOString() })
    await expect(runMintShort({ ...common(), ...nth(3), service: svc })).rejects.toThrow(/already_exists_refusing_repeat/)
  })

  it('refuses post-accept before pre-accept is issued and when the deal is not bound to the counterpart', async () => {
    seedDeal()
    await expect(runMintPostAccept({ ...common(), ...ids(), service: fakeService() })).rejects.toThrow(/pre_accept_not_issued/)
    const svc = fakeService({ bound: false })
    const r = await runMintPreAccept({ ...common(), ...ids(), service: svc })
    expect(r.status).toBe('ok')
    await expect(runMintPostAccept({ ...common(), ...ids(), service: svc })).rejects.toThrow(/contract_not_bound_to_counterpart/)
    expect(svc.calls.issue).toHaveLength(2)
  })

  it('verifyGrantReadback enforces the per-grant TTL bound', () => {
    const spec = GRANT_SPECS.cp_short
    const row = { id: GRANT_IDS[3], contract_id: CONTRACT_ID, issuer_id: COUNTERPART_ID, issuer_kind: spec.issuerKind, secret_hash: sha(SECRETS[3]),
      invite_hash: null, scopes: [...spec.scopes], created_at: new Date(NOW - HOUR_MS).toISOString(), expires_at: new Date(NOW + SHORT_TTL_MS).toISOString(), revoked_at: null }
    const args = { grantId: GRANT_IDS[3], contractId: CONTRACT_ID, issuerId: COUNTERPART_ID, spec, secretHash: sha(SECRETS[3]), expectedInviteHash: null, expectedExpiresMs: NOW + SHORT_TTL_MS }
    expect(verifyGrantReadback({ ...args, readbackRes: { status: 200, body: [row] } })).toMatchObject({ ok: false, reason: 'readback_ttl_mismatch' })
    expect(verifyGrantReadback({ ...args, readbackRes: { status: 200, body: [{ ...row, created_at: new Date(NOW).toISOString() }] } }).ok).toBe(true)
  })
})

describe('run-owner-delegate', () => {
  const asserted = (extra = {}) => ({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', type: 'performance.asserted', hash_version: 5,
    issuer_kind: 'owner_account', credential_id: GRANT_IDS[1], contract_id: CONTRACT_ID, ...extra })

  it('runs the owner agent with only PATH, HOME, its channel and its marker, then binds exactly one asserted event of G_owner', async () => {
    await preAccepted(fakeService())
    const spawned = []
    const reads = []
    const r = await runOwnerDelegate({ ...common(), env: { PATH: '/usr/bin', HOME: '/home/x', SUPABASE_SERVICE_ROLE_KEY: 'must-not-pass' },
      runAgent: a => { spawned.push(a); return { status: 0 } },
      readOwner: async req => { reads.push(req); return { status: 200, json: { events: [asserted({ type: 'dod.consent_recorded', issuer_kind: 'counterpart_account', credential_id: GRANT_IDS[0], id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee0' }), asserted()] } } } })
    expect(r).toMatchObject({ status: 'ok', grant_id: GRANT_IDS[1], event_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1' })
    expect(spawned).toEqual([{ ownerDir: path.join(runDir, 'owner'), userAgent: expect.stringMatching(/^trustflow-r13-owner-agent\/[0-9a-f]{32}$/),
      env: { PATH: '/usr/bin', HOME: '/home/x', SUPABASE_SERVICE_ROLE_KEY: 'must-not-pass' } }])
    expect(spawned[0].userAgent.split('/')[1]).not.toBe(reads[0]?.userAgent?.split('/')[1])
    expect(reads[0]).toMatchObject({ pub: PUB_KEY, grant: `${GRANT_IDS[1]}.${SECRETS[1]}`, contractId: CONTRACT_ID })
    expect(reads[0].userAgent).toMatch(/^trustflow-r13-owner\/[0-9a-f]{32}$/)
    const corr = path.join(runDir, 'owner', 'owner-correlation.json')
    expect(mode(corr)).toBe(0o600)
    expect(readJson(corr)).toEqual({ run: RUN, contract_id: CONTRACT_ID, grant_id: GRANT_IDS[1], started_at: new Date(NOW).toISOString(),
      finished_at: new Date(NOW).toISOString(), event_id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', user_agent: reads[0].userAgent,
      agent_user_agent: spawned[0].userAgent, routes: ['delegated-owner-read', 'log-event'] })
    for (const s of SECRETS) expect(readFileSync(corr, 'utf8')).not.toContain(s)
    await expect(runOwnerDelegate({ ...common(), runAgent: () => ({ status: 0 }) })).rejects.toThrow(/already_exists_refusing_repeat/)
  })

  it('fails closed on a failed agent, and on zero or two matching events, without a correlation file', async () => {
    await preAccepted(fakeService())
    const r = await runOwnerDelegate({ ...common(), runAgent: () => ({ status: 1 }), readOwner: async () => { throw new Error('not reached') } })
    expect(r).toMatchObject({ status: 'failed', reason: 'owner_agent_failed' })
    expect(existsSync(path.join(runDir, 'owner', 'owner-correlation.json'))).toBe(false)
    await expect(runOwnerDelegate({ ...common(), runAgent: () => ({ status: 0 }) })).rejects.toThrow(/owner_run_already_failed/)
    expect(existsSync(path.join(admin, '.claim-run-owner-delegate'))).toBe(true)
    expect(ownerAssertedEvent({ status: 200, json: { events: [asserted(), asserted({ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2' })] } },
      { contractId: CONTRACT_ID, grantId: GRANT_IDS[1] })).toMatchObject({ ok: false, reason: 'asserted_event_ambiguous' })
    expect(ownerAssertedEvent({ status: 200, json: { events: [asserted({ hash_version: 4 }), asserted({ credential_id: GRANT_IDS[0] })] } },
      { contractId: CONTRACT_ID, grantId: GRANT_IDS[1] })).toMatchObject({ ok: false, reason: 'asserted_event_missing' })
    expect(ownerAssertedEvent({ status: 503, json: null }, { contractId: CONTRACT_ID, grantId: GRANT_IDS[1] })).toMatchObject({ ok: false, reason: 'owner_read_http_503' })
  })

  it('spawnOwnerAgent refuses to start the child without PATH and HOME, or without a well-formed owner-agent marker', () => {
    const ua = `trustflow-r13-owner-agent/${'a'.repeat(32)}`
    expect(() => spawnOwnerAgent({ ownerDir: '/x', userAgent: ua, env: { HOME: '/h' } })).toThrow(/PATH and HOME/)
    for (const bad of [undefined, `trustflow-r13-owner/${'a'.repeat(32)}`, `${ua}x`, `trustflow-r13-owner-agent/${'a'.repeat(31)}`]) {
      expect(() => spawnOwnerAgent({ ownerDir: '/x', userAgent: bad, env: { PATH: '/p', HOME: '/h' } }), String(bad)).toThrow(/marker is required/)
    }
  })
})

describe('export-owner-receipt', () => {
  const ownerAuth = () => writePrivate(path.join(admin, 'owner-auth.private.json'), { email: 'earner@example.invalid', password: 'synthetic' })
  const events = [{ id: 'e1' }, { id: 'e2' }, { id: 'e3' }, { id: 'e4' }]
  function owner(reissue) {
    const queries = []
    return { queries, rest: async ({ query }) => {
      queries.push(query)
      if (query.startsWith('contracts?')) return { status: 200, body: [{ id: CONTRACT_ID }] }
      return { status: 200, body: query.includes('offset=0') ? events : [] }
    }, reissue }
  }

  it('writes the owner receipt 0600 and passes only on 409 counterpart_account_bound', async () => {
    seedDeal()
    ownerAuth()
    const uas = []
    const o = owner(async ({ userAgent }) => { uas.push(userAgent); return { status: 409, error: 'counterpart_account_bound' } })
    const r = await runExportOwnerReceipt({ ...common(), getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }), owner: o,
      buildReceipt: async ({ rows, source }) => ({ acts: rows, source }) })
    expect(r).toMatchObject({ status: 'ok', acts: 4, reissue_status: 409, reissue_error: 'counterpart_account_bound', owner_auth_disposed: 'deleted' })
    const receipt = path.join(admin, 'owner-receipt-final.json')
    expect(mode(receipt)).toBe(0o600)
    expect(readJson(receipt).source).toEqual({ project_ref: E2E_REF, api: `https://${E2E_REF}.supabase.co`, issued_for_role: 'owner' })
    expect(existsSync(path.join(admin, 'owner-auth.private.json'))).toBe(false)
    expect(readJson(path.join(admin, 'fixture-state.json')).export_status).toBe('done')
    const corr = path.join(admin, 'export-correlation.json')
    expect(mode(corr)).toBe(0o600)
    expect(readJson(corr)).toEqual({ run: RUN, contract_id: CONTRACT_ID, started_at: new Date(NOW).toISOString(), finished_at: new Date(NOW).toISOString(),
      reissue_status: 409, user_agent: uas[0], routes: ['reissue-guest-access'] })
    expect(uas[0]).toMatch(/^trustflow-r13-export\/[0-9a-f]{32}$/)
    for (const s of [OWNER_TOKEN, PUB_KEY, INVITE_TOKEN]) expect(readFileSync(corr, 'utf8')).not.toContain(s)
  })

  it('fails when reissue is not refused as bound, and disposes owner auth even on a refused precondition', async () => {
    seedDeal()
    ownerAuth()
    const r = await runExportOwnerReceipt({ ...common(), getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      owner: owner(async () => ({ status: 200, error: 'none' })), buildReceipt: async ({ rows }) => ({ acts: rows }) })
    expect(r).toMatchObject({ status: 'failed', reason: 'reissue_not_refused_as_bound', reissue_status: 200 })
    ownerAuth()
    await expect(runExportOwnerReceipt({ ...common(), getOwnerSession: async () => ({}), owner: owner(async () => ({})) })).rejects.toThrow(/owner_receipt_already_exists/)
    expect(existsSync(path.join(admin, 'owner-auth.private.json'))).toBe(false)
  })
})

describe('stage claims', () => {
  it('lets exactly one of two concurrent launches through, and an interrupted claim blocks later runs with zero calls', async () => {
    seedDeal()
    const svc = fakeService()
    const results = await Promise.allSettled([0, 1].map(() => runMintPreAccept({ ...common(), ...ids(), service: svc })))
    expect(results.filter(r => r.status === 'fulfilled' && r.value.status === 'ok')).toHaveLength(1)
    expect(results.filter(r => r.status === 'rejected').map(r => r.reason.message)).toEqual(['stage_already_claimed_mint-pre-accept'])
    expect(svc.calls.issue).toHaveLength(2)
    expect(mode(path.join(admin, '.claim-mint-pre-accept'))).toBe(0o600)
  })

  it('refuses a stage whose claim survived an interrupted run, before any key is read', async () => {
    seedDeal()
    writePrivate(path.join(admin, '.claim-mint-pre-accept'), { stage: 'mint-pre-accept' })
    let keyReads = 0
    await expect(runMintPreAccept({ ...common(), getServiceRoleKey: async () => { keyReads += 1; return SR }, ...ids(), service: fakeService() }))
      .rejects.toThrow(/stage_already_claimed/)
    expect(keyReads).toBe(0)
  })
})

describe('revoke-all (revocation only)', () => {
  const grantRow = (id, extra = {}) => ({ id, contract_id: CONTRACT_ID, issuer_id: COUNTERPART_ID, issuer_kind: 'counterpart_account', expires_at: new Date(NOW + HOUR_MS).toISOString(), revoked_at: null, ...extra })

  it('revokes every live grant on the contract found authoritatively, including ones unknown locally, and records the evidence', async () => {
    seedDeal({ grants: { cp_accept: { grant_id: GRANT_IDS[0], status: 'issued' } } })
    const svc = fakeService({ extraRows: [grantRow(GRANT_IDS[0]), grantRow(GRANT_IDS[1], { revoked_at: new Date(NOW).toISOString() }), grantRow(GRANT_IDS[2], { issuer_id: EARNER_ID }),
      { ...grantRow(GRANT_IDS[3]), contract_id: OTHER_CONTRACT }] })
    let probes = 0
    const r = await runRevokeAll({ ...common(), service: svc, probe: () => { probes += 1 } })
    expect(r).toMatchObject({ status: 'ok', run_grants_total: 3, run_grants_live: 0, revoke_errors: [], unresolved_local_grants: [] })
    expect(svc.calls.revoke).toEqual([GRANT_IDS[0], GRANT_IDS[2]])
    expect(svc.rows.find(g => g.contract_id === OTHER_CONTRACT).revoked_at).toBeNull()
    expect(probes).toBe(0)
    expect(Object.keys(readJson(path.join(admin, 'fixture-state.json')).revocation.grants).sort()).toEqual(GRANT_IDS.slice(0, 3))
    expect((await runRevokeAll({ ...common(), service: svc })).status).toBe('ok')
  })

  it('is UNRESOLVED when a pending or ambiguous local mint is not listed, but accepts an unlisted refused mint', async () => {
    seedDeal({ grants: { cp_accept: { grant_id: GRANT_IDS[0], status: 'issued' }, owner: { grant_id: GRANT_IDS[1], status: 'ambiguous' } } })
    const r = await runRevokeAll({ ...common(), service: fakeService({ extraRows: [grantRow(GRANT_IDS[0])] }) })
    expect(r).toMatchObject({ status: 'unresolved', reason: 'local_grant_unresolved', unresolved_local_grants: ['owner'] })
    expect(readJson(path.join(admin, 'fixture-state.json')).revocation).toBeUndefined()

    seedDeal({ grants: { cp_accept: { grant_id: GRANT_IDS[0], status: 'issued' }, owner: { grant_id: GRANT_IDS[1], status: 'refused' } } })
    expect((await runRevokeAll({ ...common(), service: fakeService({ extraRows: [grantRow(GRANT_IDS[0])] }) })).status).toBe('ok')
  })

  it('fails when a grant stays live, when a previously listed grant disappears, or when a listing names another contract', async () => {
    seedDeal()
    const svc = fakeService({ extraRows: [grantRow(GRANT_IDS[0]), grantRow(GRANT_IDS[1])], failRevoke: GRANT_IDS[1] })
    const r = await runRevokeAll({ ...common(), service: svc })
    expect(r).toMatchObject({ status: 'failed', reason: 'grants_still_live,revoke_rpc_failed', live_grant_ids: [GRANT_IDS[1]] })

    const gone = fakeService({ extraRows: [grantRow(GRANT_IDS[2])] })
    let lists = 0
    const vanish = { ...gone, listContractGrants: async a => (++lists === 1 ? gone.listContractGrants(a) : { status: 200, body: [] }) }
    expect(await runRevokeAll({ ...common(), service: vanish })).toMatchObject({ status: 'failed', reason: 'revocation_evidence_missing', revocation_evidence_missing: [GRANT_IDS[2]] })

    const leak = fakeService({ extraRows: [grantRow(GRANT_IDS[2]), { ...grantRow(GRANT_IDS[3]), contract_id: OTHER_CONTRACT, __leak: true }] })
    expect(await runRevokeAll({ ...common(), service: leak })).toMatchObject({ status: 'failed', reason: 'list_row_invalid' })
    expect(leak.calls.revoke).toEqual([])
  })
})

describe('probe-revoked (Row 9) and teardown-probes (Row 10)', () => {
  async function fullRun() {
    const svc = fakeService()
    await preAccepted(svc)
    expect((await runMintPostAccept({ ...common(), ...nth(2), service: svc })).status).toBe('ok')
    expect((await runMintShort({ ...common(), ...nth(3), service: svc })).status).toBe('ok')
    return svc
  }
  const refuse = async () => ({ status: 403, error: 'delegation_refused' })

  it('refuses to probe before revoke-all has verified all four run grants', async () => {
    const svc = await fullRun()
    await expect(runProbeRevoked({ ...common(), probe: refuse })).rejects.toThrow(/revocation_not_verified/)
    expect(existsSync(path.join(admin, '.claim-probe-revoked'))).toBe(false)
    expect((await runRevokeAll({ ...common(), service: svc })).status).toBe('ok')
    expect((await runProbeRevoked({ ...common(), probe: refuse })).status).toBe('ok')
  })

  it('probes G_cp_post and G_owner with one UA marker and no service key, and writes the correlation once', async () => {
    const svc = await fullRun()
    expect((await runRevokeAll({ ...common(), service: svc })).status).toBe('ok')
    const sent = []
    const r = await runProbeRevoked({ ...common(), probe: async req => { sent.push(req); return refuse() } })
    expect(r).toMatchObject({ status: 'ok', stage: 'probe_revoked' })
    expect(sent.map(p => [p.fn, p.body.idempotency_key ?? null])).toEqual([
      ['delegated-counterpart-read', null], ['log-event', `r13-${RUN}-revoked-acc`], ['log-event', `r13-${RUN}-acc`],
      ['delegated-owner-read', null], ['log-event', `r13-${RUN}-revoked-owner`]])
    expect(sent.slice(0, 3).every(p => p.grantHeader === `${GRANT_IDS[2]}.${SECRETS[2]}`)).toBe(true)
    expect(sent.slice(3).every(p => p.grantHeader === `${GRANT_IDS[1]}.${SECRETS[1]}`)).toBe(true)
    const ua = sent[0].extra[0][1]
    expect(ua).toMatch(/^trustflow-r13-revoke\/[0-9a-f]{32}$/)
    expect(sent.every(p => p.pub === PUB_KEY && p.extra[0][1] === ua && !JSON.stringify(p).includes(SR.key))).toBe(true)
    const corr = path.join(admin, 'revoke-correlation.json')
    expect(mode(corr)).toBe(0o600)
    expect(readJson(corr)).toMatchObject({ run: RUN, contract_id: CONTRACT_ID, grant_ids: GRANT_IDS, probe_statuses: 403, user_agent: ua })
    for (const sec of SECRETS) expect(JSON.stringify(r) + readFileSync(corr, 'utf8')).not.toContain(sec)
    await expect(runProbeRevoked({ ...common(), probe: refuse })).rejects.toThrow(/revoke_correlation_already_exists/)
  })

  it('fails without a correlation file when any probe is not 403, and the claim blocks a retry', async () => {
    const svc = await fullRun()
    expect((await runRevokeAll({ ...common(), service: svc })).status).toBe('ok')
    const r = await runProbeRevoked({ ...common(), probe: async ({ fn }) => (fn === 'delegated-owner-read' ? { status: 200, error: 'none' } : refuse()) })
    expect(r).toMatchObject({ status: 'failed', reason: 'post_revoke_probe_not_refused', probes: { owner_read: '200 none' } })
    expect(existsSync(path.join(admin, 'revoke-correlation.json'))).toBe(false)
    await expect(runProbeRevoked({ ...common(), probe: refuse })).rejects.toThrow(/stage_already_claimed/)
  })

  it('teardown-probes sends the four Group B probes with the synthetic grant and records a run-bound 503 correlation', async () => {
    await fullRun()
    const sent = []
    const words = { 'delegated-counterpart-read': 'delegated_counterpart_read_unavailable', 'log-event': 'delegated_append_unavailable',
      'delegated-owner-read': 'delegated_read_unavailable', 'delegated-counterpart-accept': 'delegated_accept_unavailable' }
    const r = await runTeardownProbes({ ...common(), probe: async req => { sent.push(req); return { status: 503, error: words[req.fn] } } })
    expect(r).toMatchObject({ status: 'ok', stage: 'teardown_probes' })
    expect(sent.map(p => p.fn)).toEqual(Object.keys(words))
    expect(sent.every(p => p.grantHeader === FAKE_GRANT && p.pub === PUB_KEY && /^trustflow-r13-teardown\/[0-9a-f]{32}$/.test(p.extra[0][1]))).toBe(true)
    expect(readJson(path.join(admin, 'teardown-correlation.json'))).toMatchObject({ run: RUN, contract_id: CONTRACT_ID, probe_statuses: 503,
      user_agent: sent[0].extra[0][1], routes: Object.keys(words) })
  })

  it('teardown-probes fails on any probe that is not the expected 503, without a correlation file', async () => {
    await fullRun()
    const r = await runTeardownProbes({ ...common(), probe: async ({ fn }) => ({ status: fn === 'log-event' ? 403 : 503, error: 'delegation_refused' }) })
    expect(r).toMatchObject({ status: 'failed', reason: 'flag_off_probe_not_503' })
    expect(existsSync(path.join(admin, 'teardown-correlation.json'))).toBe(false)
  })
})
