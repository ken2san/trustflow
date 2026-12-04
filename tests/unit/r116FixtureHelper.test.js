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
  parseCliArgs,
  runCreateDeal,
  runMintGrant,
  selectServiceRoleKey,
  verifyLinkedProjectRef,
} from '../../scripts/agents/r11-6-fixture-helper.mjs'
import { readAcceptConfig } from '../../scripts/agents/counterpart-accept-agent.mjs'
import { ClientError, readGrantFile } from '../../scripts/lib/delegatedClient.mjs'

const E2E_REF = 'yqjtawffpesplqyurlpj'
const PROD_REF = 'fqgpzhwvvfsxswlnbbgg'
const RUN = 'r11-6-offline-01'
const EARNER_ID = '11111111-1111-4111-8111-111111111111'
const COUNTERPART_ID = '22222222-2222-4222-8222-222222222222'
const CONTRACT_ID = '33333333-3333-4333-8333-333333333333'
const INVITE_TOKEN = '44444444-4444-4444-8444-444444444444'
const GRANT_ID = '55555555-5555-4555-8555-555555555555'
const SECRET_HEX = 'cd'.repeat(32)
const SECRET_HASH = createHash('sha256').update(SECRET_HEX, 'utf8').digest('hex')
const EMAIL = 'counterpart-test-box@example.invalid'
const PUB_KEY = 'sb_publishable_offline_test_key_01'
const LEGACY_SR_JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig_offline_only'
const OWNER_TOKEN = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.owner_offline_only'
const ANON_KEY = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.anon_offline_only'
const FIXED_NOW = Date.parse('2026-12-04T20:00:00.000Z')

let baseDir
let repoRoot
let channelDir

function writePrivate(filePath, content) {
  writeFileSync(filePath, content, { mode: 0o600 })
  chmodSync(filePath, 0o600)
}

function writeInput(overrides = {}) {
  writePrivate(
    path.join(channelDir, 'fixture-input.json'),
    JSON.stringify({
      run: RUN,
      invited_hirer_email: EMAIL,
      counterpart_issuer_id: COUNTERPART_ID,
      counterparty_name: 'R11-6 Test Counterpart',
      ...overrides,
    }),
  )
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
  it('completes create-deal then mint-grant safely with 0600 files, hash-only wire, 1h read+accept scope, and zero leakage', async () => {
    const dealCalls = []
    const dealResult = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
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
    })

    const dealOut = JSON.stringify(dealResult)
    expect(dealOut).not.toContain(INVITE_TOKEN)
    expect(dealOut).not.toContain(EMAIL)
    expect(dealOut).not.toContain(OWNER_TOKEN)
    expect(dealOut).not.toContain(ANON_KEY)
    expect(statSync(path.join(channelDir, 'deal.private.json')).mode & 0o7777).toBe(0o600)
    expect(statSync(path.join(channelDir, 'fixture-state.json')).mode & 0o7777).toBe(0o600)

    const grantCalls = []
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
    })

    expect(grantCalls).toHaveLength(1)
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
      expires_at: new Date(FIXED_NOW + GRANT_TTL_MS).toISOString(),
    })

    const grantOut = JSON.stringify(grantResult)
    for (const sensitive of [SECRET_HEX, SECRET_HASH, INVITE_TOKEN, EMAIL, PUB_KEY, LEGACY_SR_JWT]) {
      expect(grantOut).not.toContain(sensitive)
    }

    // Verify exact compatibility with counterpart-accept-agent.mjs readers and 0600 modes.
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

  it('fails closed on wrong project, production URL, mismatched linked ref, or issuance flag set', async () => {
    const rpc = async () => { throw new Error('must not be called') }

    await expect(runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      supabaseUrl: `https://${PROD_REF}.supabase.co`,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(ClientError)

    await expect(runCreateDeal({
      dir: channelDir,
      env: { VITE_SUPABASE_URL: `https://${PROD_REF}.supabase.co` },
      repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(ClientError)

    await expect(runCreateDeal({
      dir: channelDir,
      env: { ENTRY_CREDENTIAL_ISSUANCE: 'on' },
      repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/option_b_forbids_issuance_flag/)

    writeFileSync(path.join(repoRoot, 'supabase', '.temp', 'project-ref'), `${PROD_REF}\n`)
    expect(() => verifyLinkedProjectRef(repoRoot)).toThrow(ClientError)
    await expect(runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(ClientError)

    // Symlinked project-ref file is also refused.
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
    expect(() => parseCliArgs(['other'])).toThrow(ClientError)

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

  it('refuses loose permissions, symlinks, non-test run prefixes, and owner-as-counterpart issuer', async () => {
    const rpc = async () => { throw new Error('must not be called') }

    // Loose fixture-input.json mode (0644)
    chmodSync(path.join(channelDir, 'fixture-input.json'), 0o644)
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/0600/)
    chmodSync(path.join(channelDir, 'fixture-input.json'), 0o600)

    // Symlinked fixture-input.json
    const outside = path.join(baseDir, 'outside.json')
    writePrivate(outside, JSON.stringify({ run: RUN, invited_hirer_email: EMAIL, counterpart_issuer_id: COUNTERPART_ID }))
    rmSync(path.join(channelDir, 'fixture-input.json'))
    symlinkSync(outside, path.join(channelDir, 'fixture-input.json'))
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/symlink/)
    rmSync(path.join(channelDir, 'fixture-input.json'))

    // Non-test run id (missing r11-6- prefix)
    writeInput({ run: 'prod-looking-run-01' })
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/run/)

    // Loose channel dir (0755)
    writeInput()
    chmodSync(channelDir, 0o755)
    await expect(runCreateDeal({
      dir: channelDir, env: {}, repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: rpc,
    })).rejects.toThrow(/0700/)
    chmodSync(channelDir, 0o700)

    // Counterpart issuer == earner user id refused before any RPC
    writeInput({ counterpart_issuer_id: EARNER_ID })
    writePrivate(path.join(channelDir, 'fixture-state.json'), JSON.stringify({
      run: RUN, project_ref: E2E_REF, phase: 'deal_created', deal_status: 'created',
      grant_status: 'not_started', contract_id: CONTRACT_ID, grant_id: null,
    }))
    writePrivate(path.join(channelDir, 'deal.private.json'), JSON.stringify({
      run: RUN, project_ref: E2E_REF, contract_id: CONTRACT_ID,
      earner_user_id: EARNER_ID, invite_token: INVITE_TOKEN,
    }))
    await expect(runMintGrant({
      dir: channelDir, env: {}, repoRoot,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: rpc,
    })).rejects.toThrow(/counterpart_issuer_matches_earner/)
  })

  it('refuses automatic repeat after an ambiguous create-deal write', async () => {
    let calls = 0
    const res = await runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: async () => {
        calls += 1
        throw new Error('ECONNRESET with secret-looking detail')
      },
    })

    expect(calls).toBe(1)
    expect(res).toEqual({
      status: 'ambiguous_write',
      stage: 'create_deal',
      project_ref: E2E_REF,
      run: RUN,
      reason: 'network_or_timeout',
    })
    expect(existsSync(path.join(channelDir, 'deal.private.json'))).toBe(false)
    const state = JSON.parse(readFileSync(path.join(channelDir, 'fixture-state.json'), 'utf8'))
    expect(state.deal_status).toBe('ambiguous')

    // Re-running create-deal is refused without making any second RPC call.
    await expect(runCreateDeal({
      dir: channelDir,
      env: {},
      repoRoot,
      getOwnerSession: async () => ({ token: OWNER_TOKEN, userId: EARNER_ID, anonKey: ANON_KEY }),
      createDealRpc: async () => { calls += 1; return { status: 200, body: {} } },
    })).rejects.toThrow(/refusing_repeat/)
    expect(calls).toBe(1)
  })

  it('refuses automatic repeat after an ambiguous mint-grant write and keeps recovery material intact without writing accept.json', async () => {
    writePrivate(path.join(channelDir, 'fixture-state.json'), JSON.stringify({
      run: RUN, project_ref: E2E_REF, phase: 'deal_created', deal_status: 'created',
      grant_status: 'not_started', contract_id: CONTRACT_ID, grant_id: null,
    }))
    writePrivate(path.join(channelDir, 'deal.private.json'), JSON.stringify({
      run: RUN, project_ref: E2E_REF, contract_id: CONTRACT_ID,
      earner_user_id: EARNER_ID, invite_token: INVITE_TOKEN,
    }))

    let calls = 0
    const res = await runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      newGrantId: () => GRANT_ID,
      newSecretHex: () => SECRET_HEX,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => {
        calls += 1
        return { status: 504, body: null }
      },
    })

    expect(calls).toBe(1)
    expect(res).toEqual({
      status: 'ambiguous_write',
      stage: 'mint_grant',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      grant_id: GRANT_ID,
      reason: 'http_504',
    })
    // Recovery material kept intact; accept.json NOT written so agent cannot run.
    expect(existsSync(path.join(channelDir, 'grant'))).toBe(true)
    expect(existsSync(path.join(channelDir, 'accept.json'))).toBe(false)
    const state = JSON.parse(readFileSync(path.join(channelDir, 'fixture-state.json'), 'utf8'))
    expect(state.grant_status).toBe('ambiguous')
    expect(state.grant_id).toBe(GRANT_ID)

    // Repeat attempt is refused with zero additional RPCs.
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => { calls += 1; return { status: 200, body: {} } },
    })).rejects.toThrow(/refusing_repeat/)
    expect(calls).toBe(1)
  })

  it('handles clean mint-grant refusal without writing accept.json and blocks repeat', async () => {
    writePrivate(path.join(channelDir, 'fixture-state.json'), JSON.stringify({
      run: RUN, project_ref: E2E_REF, phase: 'deal_created', deal_status: 'created',
      grant_status: 'not_started', contract_id: CONTRACT_ID, grant_id: null,
    }))
    writePrivate(path.join(channelDir, 'deal.private.json'), JSON.stringify({
      run: RUN, project_ref: E2E_REF, contract_id: CONTRACT_ID,
      earner_user_id: EARNER_ID, invite_token: INVITE_TOKEN,
    }))

    let calls = 0
    const res = await runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      now: () => FIXED_NOW,
      newGrantId: () => GRANT_ID,
      newSecretHex: () => SECRET_HEX,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => {
        calls += 1
        return { status: 200, body: { status: 'not_authorized' } }
      },
    })

    expect(calls).toBe(1)
    expect(res).toEqual({
      status: 'refused',
      stage: 'mint_grant',
      project_ref: E2E_REF,
      run: RUN,
      contract_id: CONTRACT_ID,
      grant_id: GRANT_ID,
      reason: 'not_authorized',
    })
    expect(existsSync(path.join(channelDir, 'accept.json'))).toBe(false)
    await expect(runMintGrant({
      dir: channelDir,
      env: {},
      repoRoot,
      getPublishableKey: async () => PUB_KEY,
      getServiceRoleKey: async () => ({ kind: 'legacy_jwt', key: LEGACY_SR_JWT }),
      issueGrantRpc: async () => { calls += 1; return { status: 200, body: {} } },
    })).rejects.toThrow(/refusing_repeat/)
    expect(calls).toBe(1)
  })

  it('selects service_role key cleanly and fails closed on missing or ambiguous keys', () => {
    expect(selectServiceRoleKey(JSON.stringify([
      { name: 'anon', type: 'legacy', api_key: ANON_KEY },
      { name: 'service_role', type: 'legacy', api_key: LEGACY_SR_JWT },
    ]))).toEqual({ kind: 'legacy_jwt', key: LEGACY_SR_JWT })

    expect(selectServiceRoleKey(JSON.stringify([
      { name: 'default', type: 'secret', api_key: 'sb_secret_offline_only_123' },
    ]))).toEqual({ kind: 'secret_key', key: 'sb_secret_offline_only_123' })

    expect(() => selectServiceRoleKey(JSON.stringify([
      { name: 'default', type: 'publishable', api_key: PUB_KEY },
    ]))).toThrow(ClientError)

    expect(() => selectServiceRoleKey('not json')).toThrow(ClientError)
  })
})
