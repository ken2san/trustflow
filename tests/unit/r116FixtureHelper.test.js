import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  GRANT_ISSUER_KIND,
  GRANT_SCOPES,
  GRANT_TTL_MS,
  TEST_AMOUNT_MINOR,
  TEST_CURRENCY,
  TEST_DEAL_PREFIX,
  TEST_PERFORMED_BY,
  assertChannelDirOutsideRepo,
  assertOwnerAuthAbsent,
  disposeOwnerAuthFile,
  parseCliArgs,
  readOwnerAuthInput,
  runCreateDeal,
  runMintGrant,
  selectServiceRoleKey,
  verifyAuthoritativeGrantReadback,
  verifyLinkedProjectRef,
} from '../../scripts/agents/r11-6-fixture-helper.mjs'
import { readAcceptConfig } from '../../scripts/agents/counterpart-accept-agent.mjs'
import { ClientError, readGrantFile } from '../../scripts/lib/delegatedClient.mjs'

const E2E_REF = 'yqjtawffpesplqyurlpj'
const PROD_REF = 'fqgpzhwvvfsxswlnbbgg'
const RUN = 'r11-6-offline-01'
const EARNER_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_EARNER_ID = '99999999-9999-4999-8999-999999999999'
const COUNTERPART_ID = '22222222-2222-4222-8222-222222222222'
const CONTRACT_ID = '33333333-3333-4333-8333-333333333333'
const INVITE_TOKEN = '44444444-4444-4444-8444-444444444444'
const INVITE_HASH = createHash('sha256').update(INVITE_TOKEN, 'utf8').digest('hex')
const GRANT_ID = '55555555-5555-4555-8555-555555555555'
const SECRET_HEX = 'cd'.repeat(32)
const SECRET_HASH = createHash('sha256').update(SECRET_HEX, 'utf8').digest('hex')
const EMAIL = 'Counterpart-Test-Box@Example.Invalid'
const EMAIL_NORM = 'counterpart-test-box@example.invalid'
const PUB_KEY = 'sb_publishable_offline_test_key_01'
const LEGACY_SR_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig_offline_only'
const OWNER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.owner_offline_only'
const FIXED_NOW = Date.parse('2026-12-04T20:00:00.000Z')
const EXPIRES_AT = new Date(FIXED_NOW + GRANT_TTL_MS).toISOString()

let baseDir
let repoRoot
let channelDir

function writePrivate(filePath, content) {
  writeFileSync(filePath, content, { mode: 0o600 })
  chmodSync(filePath, 0o600)
}

function writeInput(overrides = {}) {
  const base = {
    project_ref: E2E_REF,
    run: RUN,
    approved_earner_user_id: EARNER_ID,
    invited_hirer_email: EMAIL,
    counterpart_lookup: {
      project_ref: E2E_REF,
      run: RUN,
      user_id: COUNTERPART_ID,
      normalized_email: EMAIL_NORM,
      verified_by: 'operator-r116',
    },
    counterparty_name: 'R11-6 Test Counterpart',
  }
  const merged = {
    ...base,
    ...overrides,
    counterpart_lookup: overrides.counterpart_lookup === undefined
      ? base.counterpart_lookup
      : (overrides.counterpart_lookup && typeof overrides.counterpart_lookup === 'object'
        ? { ...base.counterpart_lookup, ...overrides.counterpart_lookup }
        : overrides.counterpart_lookup),
  }
  writePrivate(path.join(channelDir, 'fixture-input.json'), JSON.stringify(merged))
}

function seedDealCreatedState() {
  writePrivate(path.join(channelDir, 'fixture-state.json'), JSON.stringify({
    run: RUN,
    project_ref: E2E_REF,
    approved_earner_user_id: EARNER_ID,
    counterpart_issuer_id: COUNTERPART_ID,
    phase: 'deal_created',
    deal_status: 'created',
    grant_status: 'not_started',
    contract_id: CONTRACT_ID,
    grant_id: null,
  }))
  writePrivate(path.join(channelDir, 'deal.private.json'), JSON.stringify({
    run: RUN,
    project_ref: E2E_REF,
    contract_id: CONTRACT_ID,
    earner_user_id: EARNER_ID,
    counterpart_issuer_id: COUNTERPART_ID,
    normalized_invited_email: EMAIL_NORM,
    invite_token: INVITE_TOKEN,
  }))
}

function validReadbackRow(overrides = {}) {
  return {
    id: GRANT_ID,
    contract_id: CONTRACT_ID,
    issuer_id: COUNTERPART_ID,
    issuer_kind: GRANT_ISSUER_KIND,
    secret_hash: SECRET_HASH,
    invite_hash: INVITE_HASH,
    scopes: [...GRANT_SCOPES],
    created_at: new Date(FIXED_NOW).toISOString(),
    expires_at: EXPIRES_AT,
    revoked_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-r116-fixture-')))
  repoRoot = path.join(baseDir, 'repo')
  mkdirSync(path.join(repoRoot, 'supabase', '.temp'), { recursive: true })
  writeFileSync(path.join(repoRoot, 'supabase', '.temp', 'project-ref'), `${E2E_REF}\n`)

  channelDir = path.join(baseDir, 'channel')
  mkdirSync(channelDir, { mode: 0o700 })
  chmodSync(channelDir, 0o700)
  writeInput()
})

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true })
})

describe('R11-6 Step 3 option (b) fixture helper (offline)', () => {
  it('completes create-deal then mint-grant with bound actors, authoritative readback, 0600 files, and zero leakage', async () => {
    writePrivate(path.join(channelDir, 'owner-auth.private.json'), JSON.stringify({
      email: 'earner@example.invalid',
      password: 'synthetic-only-password',
    }))
    const dealCalls = []
    const dealResult = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: async (req) => {
        dealCalls.push(req)
        return {
          status: 200,
          body: {
            status: 'created',
            contract: {
              id: CONTRACT_ID,
              earner_user_id: EARNER_ID,
              invite_token: INVITE_TOKEN,
              project_name: req.payload.p_project_name,
              invited_hirer_email: req.payload.p_invited_hirer_email,
            },
          },
        }
      },
    })

    expect(dealCalls).toHaveLength(1)
    expect(dealCalls[0].payload.p_project_name).toBe(`${TEST_DEAL_PREFIX}${RUN}`)
    expect(dealCalls[0].payload.p_amount_minor).toBe(TEST_AMOUNT_MINOR)
    expect(dealCalls[0].payload.p_currency).toBe(TEST_CURRENCY)
    expect(dealCalls[0].payload.p_performed_by).toBe(TEST_PERFORMED_BY)
    expect(dealCalls[0].payload.p_invited_hirer_email).toBe(EMAIL)
    expect(dealResult).toEqual({
      status: 'ok',
      stage: 'create_deal',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      owner_auth_disposed: 'deleted',
    })
    // Only owner-auth.private.json is disposed; recovery/input files remain intact.
    expect(existsSync(path.join(channelDir, 'owner-auth.private.json'))).toBe(false)
    expect(existsSync(path.join(channelDir, 'fixture-input.json'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'fixture-state.json'))).toBe(true)

    const dealOut = JSON.stringify(dealResult)
    for (const sensitive of [INVITE_TOKEN, EMAIL, EMAIL_NORM, OWNER_TOKEN, PUB_KEY]) {
      expect(dealOut).not.toContain(sensitive)
    }
    expect(statSync(path.join(channelDir, 'deal.private.json')).mode & 0o7777).toBe(0o600)
    expect(statSync(path.join(channelDir, 'fixture-state.json')).mode & 0o7777).toBe(0o600)

    const grantCalls = []
    const readbackCalls = []
    const grantResult = await runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      newGrantId: () => GRANT_ID,
      newSecretHex: () => SECRET_HEX,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async (req) => {
        grantCalls.push(req)
        return {
          status: 200,
          body: {
            status: 'issued',
            id: req.payload.p_id,
            contract_id: req.payload.p_contract_id,
            issuer_id: req.payload.p_issuer_id,
            issuer_kind: req.payload.p_issuer_kind,
            scopes: req.payload.p_scopes,
            expires_at: req.payload.p_expires_at,
          },
        }
      },
      readbackGrant: async (req) => {
        readbackCalls.push(req)
        return { status: 200, body: [validReadbackRow()] }
      },
    })

    expect(grantCalls).toHaveLength(1)
    expect(readbackCalls).toHaveLength(1)
    expect(readbackCalls[0].grantId).toBe(GRANT_ID)
    const sent = grantCalls[0].payload
    expect(sent.p_id).toBe(GRANT_ID)
    expect(sent.p_contract_id).toBe(CONTRACT_ID)
    expect(sent.p_issuer_id).toBe(COUNTERPART_ID)
    expect(sent.p_issuer_kind).toBe(GRANT_ISSUER_KIND)
    expect(sent.p_scopes).toEqual([...GRANT_SCOPES])
    expect(sent.p_secret_hash).toBe(SECRET_HASH)
    expect(JSON.stringify(sent)).not.toContain(SECRET_HEX)
    expect(Date.parse(sent.p_expires_at) - FIXED_NOW).toBe(GRANT_TTL_MS)
    expect(sent.p_invite).toBe(INVITE_TOKEN)

    expect(grantResult).toEqual({
      status: 'ok',
      stage: 'mint_grant',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      grant_id: GRANT_ID,
      issuer_kind: 'counterpart_account',
      scopes: ['read', 'accept'],
      expires_at: EXPIRES_AT,
      readback_verified: true,
    })

    const grantOut = JSON.stringify(grantResult)
    for (const sensitive of [SECRET_HEX, SECRET_HASH, INVITE_TOKEN, INVITE_HASH, EMAIL, EMAIL_NORM, PUB_KEY, LEGACY_SR_JWT]) {
      expect(grantOut).not.toContain(sensitive)
    }

    // Exact compatibility with counterpart-accept-agent.mjs readers and 0600 modes.
    expect(statSync(path.join(channelDir, 'grant')).mode & 0o7777).toBe(0o600)
    expect(statSync(path.join(channelDir, 'accept.json')).mode & 0o7777).toBe(0o600)
    expect(readGrantFile(path.join(channelDir, 'grant'))).toEqual({
      grant: `${GRANT_ID}.${SECRET_HEX}`,
      grantId: GRANT_ID,
    })
    expect(readAcceptConfig(channelDir)).toEqual({
      run: RUN,
      grant_id: GRANT_ID,
      invite_token: INVITE_TOKEN,
      publishable_key: PUB_KEY,
      name: 'R11-6 Test Counterpart',
    })
  })

  it('must-fix 1: rejects mismatched QA earner identity and unbound/mismatched counterpart lookup before any write', async () => {
    let rpcCalls = 0
    const rpc = async () => { rpcCalls += 1; return { status: 200, body: {} } }

    // Loaded QA earner auth identity !== approved_earner_user_id -> fails closed, zero writes,
    // disposes only owner-auth.private.json, and records failed_before_write in fixture-state.json.
    writePrivate(path.join(channelDir, 'owner-auth.private.json'), JSON.stringify({
      email: 'wrong-earner@example.invalid',
      password: 'synthetic-only-password',
    }))
    const mismatchRes = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: OTHER_EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })
    expect(mismatchRes).toEqual({
      status: 'failed',
      stage: 'create_deal',
      project_ref: E2E_REF,
      run: RUN,
      reason: 'earner_identity_mismatch',
      owner_auth_disposed: 'deleted',
    })
    expect(rpcCalls).toBe(0)
    expect(existsSync(path.join(channelDir, 'owner-auth.private.json'))).toBe(false)
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(false)
    expect(JSON.parse(readFileSync(path.join(channelDir, 'fixture-state.json'), 'utf8')).deal_status).toBe('failed_before_write')
    rmSync(path.join(channelDir, 'fixture-state.json'))

    // Counterpart lookup email mismatch -> rejected before any write.
    writeInput({ counterpart_lookup: { normalized_email: 'other-mailbox@example.invalid' } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/counterpart_lookup\.normalized_email/)

    // Counterpart lookup non-normalized (uppercase) email -> rejected.
    writeInput({ counterpart_lookup: { normalized_email: EMAIL } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/counterpart_lookup\.normalized_email/)

    // Counterpart lookup bound to a different run -> rejected.
    writeInput({ counterpart_lookup: { run: 'r11-6-other-run' } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/counterpart_lookup\.run/)

    // Counterpart lookup bound to production project -> rejected.
    writeInput({ counterpart_lookup: { project_ref: PROD_REF } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/counterpart_lookup\.project_ref/)

    // Counterpart lookup user_id === approved_earner_user_id -> rejected.
    writeInput({ counterpart_lookup: { user_id: EARNER_ID } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/user_id_matches_earner/)

    // Missing verified_by -> rejected.
    writeInput({ counterpart_lookup: { verified_by: '' } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/counterpart_lookup\.verified_by/)

    expect(rpcCalls).toBe(0)
  })

  it('must-fix 2: rejects already-accepted/unbound grant (invite_hash null) or readback failure, retains recovery files, withholds accept.json, and blocks repeat', async () => {
    seedDealCreatedState()
    let issueCalls = 0
    const res = await runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      newGrantId: () => GRANT_ID,
      newSecretHex: () => SECRET_HEX,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async (req) => {
        issueCalls += 1
        return {
          status: 200,
          body: {
            status: 'issued',
            id: req.payload.p_id,
            contract_id: req.payload.p_contract_id,
            issuer_id: req.payload.p_issuer_id,
            issuer_kind: req.payload.p_issuer_kind,
            scopes: req.payload.p_scopes,
            expires_at: req.payload.p_expires_at,
          },
        }
      },
      // Simulate the already-accepted / unbound variant where invite_hash is NULL.
      readbackGrant: async () => ({ status: 200, body: [validReadbackRow({ invite_hash: null })] }),
    })

    expect(issueCalls).toBe(1)
    expect(res).toEqual({
      status: 'readback_failed',
      stage: 'mint_grant',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      grant_id: GRANT_ID,
      reason: 'readback_invite_hash_mismatch',
    })
    // Recovery files retained; accept.json withheld.
    expect(existsSync(path.join(channelDir, 'grant'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'accept.json'))).toBe(false)
    const state = JSON.parse(readFileSync(path.join(channelDir, 'fixture-state.json'), 'utf8'))
    expect(state.grant_status).toBe('readback_failed')
    expect(state.grant_id).toBe(GRANT_ID)

    // Repeat issuance is strictly refused with zero additional RPCs.
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => { issueCalls += 1; return { status: 200, body: {} } },
      readbackGrant: async () => ({ status: 200, body: [validReadbackRow()] }),
    })).rejects.toThrow(/refusing_repeat/)
    expect(issueCalls).toBe(1)
  })

  it('must-fix 2: verifyAuthoritativeGrantReadback rejects every disagreement (deal, actor, scope, TTL, revoked, invite_hash, row count, HTTP error)', () => {
    const baseArgs = {
      grantId: GRANT_ID,
      contractId: CONTRACT_ID,
      issuerId: COUNTERPART_ID,
      secretHash: SECRET_HASH,
      expectedInviteHash: INVITE_HASH,
      expectedExpiresMs: FIXED_NOW + GRANT_TTL_MS,
    }
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow()] } }).ok).toBe(true)
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 500, body: null } })).toEqual({ ok: false, reason: 'readback_http_500' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [] } })).toEqual({ ok: false, reason: 'readback_row_count_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ invite_hash: null })] } })).toEqual({ ok: false, reason: 'readback_invite_hash_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ invite_hash: '00'.repeat(32) })] } })).toEqual({ ok: false, reason: 'readback_invite_hash_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ contract_id: OTHER_EARNER_ID })] } })).toEqual({ ok: false, reason: 'readback_contract_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ issuer_id: OTHER_EARNER_ID })] } })).toEqual({ ok: false, reason: 'readback_issuer_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ issuer_kind: 'owner_account' })] } })).toEqual({ ok: false, reason: 'readback_issuer_kind_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ scopes: ['read'] })] } })).toEqual({ ok: false, reason: 'readback_scopes_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ revoked_at: new Date(FIXED_NOW).toISOString() })] } })).toEqual({ ok: false, reason: 'readback_grant_revoked' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ expires_at: new Date(FIXED_NOW + 2 * GRANT_TTL_MS).toISOString() })] } })).toEqual({ ok: false, reason: 'readback_expires_at_mismatch' })
    expect(verifyAuthoritativeGrantReadback({ ...baseArgs, readbackRes: { status: 200, body: [validReadbackRow({ created_at: new Date(FIXED_NOW - 2 * GRANT_TTL_MS).toISOString() })] } })).toEqual({ ok: false, reason: 'readback_ttl_mismatch' })
  })

  it('must-fix 3: refuses TF_CHANNEL_DIR inside repo root and validates private 0600 owner-auth.private.json', async () => {
    const insideRepo = path.join(repoRoot, 'private-channel')
    mkdirSync(insideRepo, { mode: 0o700 })
    chmodSync(insideRepo, 0o700)
    expect(() => assertChannelDirOutsideRepo(insideRepo, repoRoot)).toThrow(/channel_dir_must_be_outside_repo/)

    const rpc = async () => { throw new Error('must not be called') }
    await expect(runCreateDeal({
      dir: insideRepo,
      env: {},
      repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/channel_dir_must_be_outside_repo/)

    // owner-auth.private.json requires 0600 non-symlink and valid credentials.
    const authPath = path.join(channelDir, 'owner-auth.private.json')
    writePrivate(authPath, JSON.stringify({ email: 'earner@example.invalid', password: 'synthetic-only-password' }))
    expect(readOwnerAuthInput(channelDir)).toEqual({ email: 'earner@example.invalid', password: 'synthetic-only-password' })
    chmodSync(authPath, 0o644)
    expect(() => readOwnerAuthInput(channelDir)).toThrow(/0600/)
  })

  it('fails closed on wrong project, production URL, mismatched/symlinked linked ref, or issuance flag set', async () => {
    const rpc = async () => { throw new Error('must not be called') }

    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      supabaseUrl: `https://${PROD_REF}.supabase.co`,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(ClientError)

    await expect(runCreateDeal({
      dir: channelDir, env: { VITE_SUPABASE_URL: `https://${PROD_REF}.supabase.co` }, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(ClientError)

    await expect(runCreateDeal({
      dir: channelDir, env: { ENTRY_CREDENTIAL_ISSUANCE: 'on' }, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/option_b_forbids_issuance_flag/)

    writeFileSync(path.join(repoRoot, 'supabase', '.temp', 'project-ref'), `${PROD_REF}\n`)
    expect(() => verifyLinkedProjectRef(repoRoot)).toThrow(ClientError)

    const refFile = path.join(repoRoot, 'supabase', '.temp', 'project-ref')
    const decoy = path.join(baseDir, 'decoy-ref')
    writeFileSync(decoy, `${E2E_REF}\n`)
    rmSync(refFile)
    symlinkSync(decoy, refFile)
    expect(() => verifyLinkedProjectRef(repoRoot)).toThrow(ClientError)
  })

  it('rejects extra CLI arguments so secrets/emails/tokens can never be passed via argv', () => {
    expect(parseCliArgs(['create-deal'])).toBe('create-deal')
    expect(parseCliArgs(['mint-grant'])).toBe('mint-grant')
    expect(() => parseCliArgs([])).toThrow(ClientError)
    expect(() => parseCliArgs(['create-deal', EMAIL])).toThrow(ClientError)
    expect(() => parseCliArgs(['mint-grant', '--secret', SECRET_HEX])).toThrow(ClientError)

    let failed = false
    try {
      execFileSync(process.execPath, [
        path.resolve('scripts/agents/r11-6-fixture-helper.mjs'),
        'create-deal',
        INVITE_TOKEN,
      ], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: process.env.HOME, TF_CHANNEL_DIR: channelDir } })
    } catch (err) {
      failed = true
      expect(err.status).toBe(1)
      expect(err.stdout).not.toContain(INVITE_TOKEN)
      const parsed = JSON.parse(err.stdout.trim())
      expect(parsed.status).toBe('failed')
    }
    expect(failed).toBe(true)
  })

  it('refuses loose permissions, symlinks, and non-test run prefixes', async () => {
    const rpc = async () => { throw new Error('must not be called') }

    chmodSync(path.join(channelDir, 'fixture-input.json'), 0o644)
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/0600/)
    chmodSync(path.join(channelDir, 'fixture-input.json'), 0o600)

    const outside = path.join(baseDir, 'outside.json')
    writePrivate(outside, readFileSync(path.join(channelDir, 'fixture-input.json'), 'utf8'))
    rmSync(path.join(channelDir, 'fixture-input.json'))
    symlinkSync(outside, path.join(channelDir, 'fixture-input.json'))
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/symlink/)
    rmSync(path.join(channelDir, 'fixture-input.json'))

    writeInput({ run: 'prod-looking-run-01', counterpart_lookup: { run: 'prod-looking-run-01' } })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/run/)

    writeInput()
    chmodSync(channelDir, 0o755)
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/0700/)
  })

  it('rev3: claims write-ahead lock before auth — pending or ambiguous state refuses with ZERO auth calls and ZERO RPC calls, and disposes only owner-auth.private.json safely', async () => {
    for (const dealStatus of ['pending', 'ambiguous']) {
      writePrivate(path.join(channelDir, 'fixture-state.json'), JSON.stringify({
        run: RUN,
        project_ref: E2E_REF,
        approved_earner_user_id: EARNER_ID,
        counterpart_issuer_id: COUNTERPART_ID,
        phase: dealStatus === 'pending' ? 'deal_pending' : 'deal_ambiguous',
        deal_status: dealStatus,
        grant_status: 'not_started',
        contract_id: null,
        grant_id: null,
      }))
      let authCalls = 0
      let rpcCalls = 0
      await expect(runCreateDeal({
        dir: channelDir,
        env: {},
        repoRoot,
        getOwnerSession: async () => { authCalls += 1; return { token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY } },
        createDealRpc: async () => { rpcCalls += 1; return { status: 200, body: {} } },
      })).rejects.toThrow(/fixture_state_already_exists_refusing_repeat/)
      expect(authCalls).toBe(0)
      expect(rpcCalls).toBe(0)
      rmSync(path.join(channelDir, 'fixture-state.json'))
    }

    // Ambiguous create-deal disposes ONLY owner-auth.private.json while preserving fixture-state.json and fixture-input.json.
    writePrivate(path.join(channelDir, 'owner-auth.private.json'), JSON.stringify({
      email: 'earner@example.invalid',
      password: 'synthetic-only-password',
    }))
    const ambRes = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: async () => { throw new Error('ECONNRESET') },
    })
    expect(ambRes.status).toBe('ambiguous_write')
    expect(ambRes.owner_auth_disposed).toBe('deleted')
    expect(existsSync(path.join(channelDir, 'owner-auth.private.json'))).toBe(false)
    expect(existsSync(path.join(channelDir, 'fixture-state.json'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'fixture-input.json'))).toBe(true)

    // disposeOwnerAuthFile returns not_present when absent and refuses symlinks without deleting target.
    expect(disposeOwnerAuthFile(channelDir)).toBe('not_present')
    const decoy = path.join(baseDir, 'keep-me.json')
    writePrivate(decoy, '{}')
    symlinkSync(decoy, path.join(channelDir, 'owner-auth.private.json'))
    expect(disposeOwnerAuthFile(channelDir)).toBe('refused_unsafe_file')
    expect(existsSync(decoy)).toBe(true)
  })

  it('rev4: unresolved owner-auth disposal is a hard stop after create (preserving recovery) and mint-grant requires verified absence (regular file, symlink, broken symlink, IO error)', async () => {
    // 1. Unsafe symlink at owner-auth.private.json during create-deal:
    //    preserves deal.private.json + fixture-state.json, does NOT return status 'ok'.
    const decoy = path.join(baseDir, 'decoy-auth.json')
    writePrivate(decoy, '{}')
    symlinkSync(decoy, path.join(channelDir, 'owner-auth.private.json'))

    const refusedRes = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: async (req) => ({
        status: 200,
        body: {
          status: 'created',
          contract: {
            id: CONTRACT_ID,
            earner_user_id: EARNER_ID,
            invite_token: INVITE_TOKEN,
            project_name: req.payload.p_project_name,
            invited_hirer_email: req.payload.p_invited_hirer_email,
          },
        },
      }),
    })
    expect(refusedRes).toEqual({
      status: 'failed',
      stage: 'create_deal',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      reason: 'owner_auth_disposal_failed',
      owner_auth_disposed: 'refused_unsafe_file',
    })
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'fixture-state.json'))).toBe(true)
    expect(existsSync(decoy)).toBe(true)

    // 2. mint-grant refuses while symlink is still present (zero key/RPC calls).
    let mintCalls = 0
    const mustNotRun = async () => { mintCalls += 1; throw new Error('must not be called') }
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      getPublishableKey: mustNotRun,
      getServiceRoleKey: mustNotRun,
      issueGrantRpc: mustNotRun,
      readbackGrant: mustNotRun,
    })).rejects.toThrow(/owner_auth_file_still_present_refusing_mint/)
    expect(mintCalls).toBe(0)

    // 3. Broken symlink at owner-auth.private.json also blocks mint-grant.
    rmSync(path.join(channelDir, 'owner-auth.private.json'))
    symlinkSync(path.join(baseDir, 'nonexistent-target'), path.join(channelDir, 'owner-auth.private.json'))
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      getPublishableKey: mustNotRun,
      getServiceRoleKey: mustNotRun,
      issueGrantRpc: mustNotRun,
      readbackGrant: mustNotRun,
    })).rejects.toThrow(/owner_auth_file_still_present_refusing_mint/)

    // 4. Regular file at owner-auth.private.json blocks mint-grant.
    rmSync(path.join(channelDir, 'owner-auth.private.json'))
    writePrivate(path.join(channelDir, 'owner-auth.private.json'), '{"email":"a@b.invalid","password":"x"}')
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      getPublishableKey: mustNotRun,
      getServiceRoleKey: mustNotRun,
      issueGrantRpc: mustNotRun,
      readbackGrant: mustNotRun,
    })).rejects.toThrow(/owner_auth_file_still_present_refusing_mint/)
    rmSync(path.join(channelDir, 'owner-auth.private.json'))

    // 5. Non-ENOENT IO error on absence check blocks mint-grant.
    const eacces = Object.assign(new Error('EACCES'), { code: 'EACCES' })
    expect(() => assertOwnerAuthAbsent(channelDir, () => { throw eacces })).toThrow(/owner_auth_absence_check_failed/)
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      lstatFn: () => { throw eacces },
      getPublishableKey: mustNotRun,
      getServiceRoleKey: mustNotRun,
      issueGrantRpc: mustNotRun,
      readbackGrant: mustNotRun,
    })).rejects.toThrow(/owner_auth_absence_check_failed/)
    expect(mintCalls).toBe(0)

    // 6. IO failure during create-deal disposal ('failed') also stops with status 'failed' and preserves recovery.
    rmSync(path.join(channelDir, 'deal.private.json'))
    rmSync(path.join(channelDir, 'fixture-state.json'))
    const ioFailRes = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      disposeOwnerAuth: () => 'failed',
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: async (req) => ({
        status: 200,
        body: {
          status: 'created',
          contract: {
            id: CONTRACT_ID,
            earner_user_id: EARNER_ID,
            invite_token: INVITE_TOKEN,
            project_name: req.payload.p_project_name,
            invited_hirer_email: req.payload.p_invited_hirer_email,
          },
        },
      }),
    })
    expect(ioFailRes).toEqual({
      status: 'failed',
      stage: 'create_deal',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      reason: 'owner_auth_disposal_failed',
      owner_auth_disposed: 'failed',
    })
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(true)
    expect(JSON.parse(readFileSync(path.join(channelDir, 'fixture-state.json'), 'utf8')).error).toBe('owner_auth_disposal_failed')
  })

  it('refuses automatic repeat after ambiguous create-deal or mint-grant writes', async () => {
    let dealCalls = 0
    const dealRes = await runCreateDeal({
      dir: channelDir, env: {}, repoRoot, now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: async () => { dealCalls += 1; throw new Error('ECONNRESET') },
    })
    expect(dealCalls).toBe(1)
    expect(dealRes.status).toBe('ambiguous_write')
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(false)
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, apiKey: PUB_KEY }),
      createDealRpc: async () => { dealCalls += 1; return { status: 200, body: {} } },
    })).rejects.toThrow(/refusing_repeat/)
    expect(dealCalls).toBe(1)

    // Reset state for mint-grant ambiguous write test.
    rmSync(path.join(channelDir, 'fixture-state.json'))
    seedDealCreatedState()
    let grantCalls = 0
    const grantRes = await runMintGrant({
      dir: channelDir, env: {}, repoRoot, now: () => FIXED_NOW,
      newGrantId: () => GRANT_ID,
      newSecretHex: () => SECRET_HEX,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => { grantCalls += 1; return { status: 504, body: null } },
      readbackGrant: async () => { throw new Error('must not readback after ambiguous issue') },
    })
    expect(grantCalls).toBe(1)
    expect(grantRes.status).toBe('ambiguous_write')
    expect(existsSync(path.join(channelDir, 'grant'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'accept.json'))).toBe(false)
    await expect(runMintGrant({
      dir: channelDir, env: {}, repoRoot,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => { grantCalls += 1; return { status: 200, body: {} } },
      readbackGrant: async () => ({ status: 200, body: [] }),
    })).rejects.toThrow(/refusing_repeat/)
    expect(grantCalls).toBe(1)
  })

  it('selects service_role key cleanly and fails closed on missing or ambiguous keys', () => {
    expect(selectServiceRoleKey(JSON.stringify([
      { name: 'service_role', type: 'legacy', api_key: LEGACY_SR_JWT },
    ]))).toEqual({ kind: 'legacy_jwt', key: LEGACY_SR_JWT })

    expect(selectServiceRoleKey(JSON.stringify([
      { name: 'default', type: 'secret', api_key: 'sb_secret_offline_only_123' },
    ]))).toEqual({ kind: 'secret_key', key: 'sb_secret_offline_only_123' })

    expect(() => selectServiceRoleKey(JSON.stringify([
      { name: 'default', type: 'publishable', api_key: PUB_KEY },
    ]))).toThrow(ClientError)
  })
})
