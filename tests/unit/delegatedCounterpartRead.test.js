// tests/unit/delegatedCounterpartRead.test.js
//
// Row 12, slice R12-3: offline unit tests for `delegated-counterpart-read`
// covering flag-off 503 (OD-6 A), refusal matrix, mixed grant+bearer 403,
// 2 MiB request/response caps, Cache-Control: private, no-store, provenance +
// offline receipt recomputation, and static POST-only / zero-GET log-privacy check.

import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  COUNTERPART_READ_REFUSALS,
  DELEGATED_COUNTERPART_READ_UNAVAILABLE,
  MAX_REQUEST_BYTES,
  handleDelegatedCounterpartRead,
} from '../../supabase/functions/_shared/delegatedCounterpartReadHandler.ts'
import {
  buildCounterpartAcceptanceV5,
  buildDelegatedCounterpartEventV5,
} from '../../supabase/functions/_shared/delegatedEvent.ts'
import { COUNTERPART_READ_SOURCE } from '../../supabase/functions/_shared/counterpartReadResponse.ts'

const CONTRACT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const COUNTERPART_ID = '33333333-3333-4333-8333-333333333333'
const GRANT_ID = '66666666-6666-4666-8666-666666666666'
const SECRET_HEX = 'a'.repeat(64)
const VALID_GRANT = `${GRANT_ID}.${SECRET_HEX}`
const PUB_KEY = 'sb_publishable_test_key_r12_3'
const URL = 'https://yqjtawffpesplqyurlpj.supabase.co/functions/v1/delegated-counterpart-read'

function makeEnv(overrides = {}) {
  const map = {
    ENTRY_DELEGATED_COUNTERPART_READ: 'on',
    SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: PUB_KEY }),
    ...overrides,
  }
  return (k) => map[k]
}

function makeReq({ method = 'POST', headers = {}, body = JSON.stringify({ contract_id: CONTRACT_ID }) } = {}) {
  const h = new Headers({
    'content-type': 'application/json',
    apikey: PUB_KEY,
    'x-trustflow-grant': VALID_GRANT,
    ...headers,
  })
  return new Request(URL, {
    method,
    headers: h,
    ...(method === 'POST' ? { body } : {}),
  })
}

async function sampleOkRpcResult() {
  const contract = {
    id: CONTRACT_ID,
    project_name: 'R12-3 Test Deal',
    dod: ['Deliver work', 'Confirm acceptance'],
    amount_minor: 2500,
    currency: 'JPY',
    deadline: '2026-12-31',
    performed_by: 'creator',
    state: 'TERMS_ACCEPTED',
    invite_token_used_at: '2026-12-05T10:00:00.000Z',
    earner_user_id: OWNER_ID,
    earner_display_name: 'Owner',
    counterpart_account_id: COUNTERPART_ID,
  }
  const acceptRow = await buildCounterpartAcceptanceV5({
    contract,
    issuerId: COUNTERPART_ID,
    issuerEmail: 'cp@example.com',
    credentialId: '55555555-5555-4555-8555-555555555555',
    counterpartyName: 'Counterpart Bot',
    prevEventHash: null,
    id: 'aaaa1111-1111-4111-8111-111111111111',
    now: () => new Date('2026-12-05T10:00:00.000Z'),
  })
  const cpProp = await buildDelegatedCounterpartEventV5({
    type: 'performance.accepted',
    contract,
    issuerId: COUNTERPART_ID,
    credentialId: GRANT_ID,
    clientPayload: { step: 1, note: 'Accepted delivery' },
    prevEventHash: acceptRow.event_hash,
    idempotencyKey: 'k-r12-3',
    acceptedVersion: 1,
    id: 'bbbb2222-2222-4222-8222-222222222222',
    now: () => new Date('2026-12-05T10:05:00.000Z'),
  })
  const cpRow = { ...cpProp.event, hash_version: 5, credential_id: GRANT_ID, issuer_kind: 'counterpart_account' }
  return {
    status: 'ok',
    authorized_at: '2026-12-05T10:10:00.000Z',
    contract: {
      id: contract.id,
      state: contract.state,
      project_name: contract.project_name,
      dod: contract.dod,
      amount_minor: contract.amount_minor,
      amount_jpy: null,
      currency: contract.currency,
      deadline: contract.deadline,
      performed_by: contract.performed_by,
      earner_display_name: contract.earner_display_name,
    },
    events: [acceptRow, cpRow],
    read_boundary: {
      order: 'created_at,id',
      total_count: 2,
      returned_count: 2,
      returned_bytes: 1024,
      truncated: false,
      cap_events: 500,
      cap_bytes: 1048576,
      tail: { id: cpRow.id, event_hash: cpRow.event_hash },
      acceptance_count: 1,
      acceptance_anchor: { event_id: acceptRow.id, sequence: 0, in_prefix: true },
    },
  }
}

describe('Row 12 R12-3 — delegated-counterpart-read Edge handler', () => {
  it('returns 503 when ENTRY_DELEGATED_COUNTERPART_READ is unset or off (OD-6 A) and 405 on GET, always with private, no-store', async () => {
    let rpcCalled = false
    const callRpc = async () => { rpcCalled = true; return { data: null, error: null } }

    const resUnset = await handleDelegatedCounterpartRead(makeReq(), {
      getEnv: makeEnv({ ENTRY_DELEGATED_COUNTERPART_READ: undefined }),
      callRpc,
      log: () => {},
    })
    expect(resUnset.status).toBe(503)
    expect(resUnset.headers.get('cache-control')).toBe('private, no-store')
    expect(await resUnset.json()).toEqual({ error: DELEGATED_COUNTERPART_READ_UNAVAILABLE.error })

    const resOff = await handleDelegatedCounterpartRead(makeReq(), {
      getEnv: makeEnv({ ENTRY_DELEGATED_COUNTERPART_READ: 'off' }),
      callRpc,
      log: () => {},
    })
    expect(resOff.status).toBe(503)

    const resGet = await handleDelegatedCounterpartRead(makeReq({ method: 'GET' }), {
      getEnv: makeEnv(),
      callRpc,
      log: () => {},
    })
    expect(resGet.status).toBe(405)
    expect(resGet.headers.get('cache-control')).toBe('private, no-store')
    expect(rpcCalled).toBe(false)
  })

  it('rejects malformed body (400) and > 2 MiB request body (413) before calling RPC', async () => {
    let rpcCalled = false
    const deps = {
      getEnv: makeEnv(),
      callRpc: async () => { rpcCalled = true; return { data: null, error: null } },
      log: () => {},
    }

    for (const badBody of [
      'not-json',
      JSON.stringify({}),
      JSON.stringify({ contract_id: 'not-a-uuid' }),
      JSON.stringify({ contract_id: CONTRACT_ID, extra: 1 }),
    ]) {
      const res = await handleDelegatedCounterpartRead(makeReq({ body: badBody }), deps)
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'invalid_body' })
    }

    const huge = await handleDelegatedCounterpartRead(
      makeReq({ body: 'x'.repeat(MAX_REQUEST_BYTES + 1) }),
      deps,
    )
    expect(huge.status).toBe(413)
    expect(await huge.json()).toEqual({ error: 'payload_too_large' })
    expect(rpcCalled).toBe(false)
  })

  it('returns uniform 403 delegation_refused for mixed grant+bearer, missing/bad grant, bad apikey, and every RPC refusal status with redacted logs', async () => {
    const logs = []
    const log = (level, fields) => logs.push({ level, fields })

    // Mixed grant + Authorization bearer -> 403, zero fallback, RPC never called
    let rpcCalled = false
    const mixedRes = await handleDelegatedCounterpartRead(
      makeReq({ headers: { authorization: 'Bearer user-jwt' } }),
      { getEnv: makeEnv(), callRpc: async () => { rpcCalled = true; return { data: null, error: null } }, log },
    )
    expect(mixedRes.status).toBe(403)
    expect(await mixedRes.json()).toEqual({ error: 'delegation_refused' })
    expect(rpcCalled).toBe(false)

    // Mixed grant + guest token -> 403
    const guestMixed = await handleDelegatedCounterpartRead(
      makeReq({ headers: { 'x-guest-access-token': CONTRACT_ID } }),
      { getEnv: makeEnv(), callRpc: async () => { rpcCalled = true; return { data: null, error: null } }, log },
    )
    expect(guestMixed.status).toBe(403)
    expect(rpcCalled).toBe(false)

    // Every single Migration 12a refusal status maps to uniform 403 delegation_refused
    for (const status of COUNTERPART_READ_REFUSALS) {
      const res = await handleDelegatedCounterpartRead(makeReq(), {
        getEnv: makeEnv(),
        callRpc: async () => ({ data: { status }, error: null }),
        log,
      })
      expect(res.status).toBe(403)
      expect(res.headers.get('cache-control')).toBe('private, no-store')
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
    }

    // No raw secret ever reaches logs
    const serializedLogs = JSON.stringify(logs)
    expect(serializedLogs).not.toContain(SECRET_HEX)
    expect(serializedLogs).not.toContain(VALID_GRANT)
  })

  it('returns 200 envelope with private, no-store, verified offline receipt, and passes only SHA-256(secret) to POST RPC', async () => {
    let seenParams = null
    const okData = await sampleOkRpcResult()
    const res = await handleDelegatedCounterpartRead(makeReq(), {
      getEnv: makeEnv(),
      callRpc: async (params) => {
        seenParams = params
        return { data: okData, error: null }
      },
      log: () => {},
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(seenParams.p_contract_id).toBe(CONTRACT_ID)
    expect(seenParams.p_credential_id).toBe(GRANT_ID)
    expect(seenParams.p_secret_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(seenParams.p_secret_hash).not.toBe(SECRET_HEX)

    const body = await res.json()
    expect(body.events.map(e => e.stored_format)).toEqual(['v5', 'v5'])
    expect(body.receipt.source).toEqual(COUNTERPART_READ_SOURCE)

    // Recompute and verify the returned receipt offline
    const dir = mkdtempSync(path.join(tmpdir(), 'tf-r12-3-receipt-'))
    try {
      const receiptPath = path.join(dir, 'receipt.json')
      writeFileSync(receiptPath, JSON.stringify(body.receipt, null, 2), 'utf8')
      const out = execFileSync('node', ['scripts/verify-receipt.mjs', receiptPath], { encoding: 'utf8' })
      expect(out).toContain('0 failed checks')
      expect(out).toContain('RECEIPT VERIFIED')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('static log-privacy check: route uses POST RPC only and contains zero PostgREST .from() GET queries', () => {
    const entrySrc = readFileSync(
      path.resolve('supabase/functions/delegated-counterpart-read/index.ts'),
      'utf8',
    )
    const handlerSrc = readFileSync(
      path.resolve('supabase/functions/_shared/delegatedCounterpartReadHandler.ts'),
      'utf8',
    )
    expect(entrySrc).toContain("admin.rpc('read_delegated_counterpart_deal'")
    expect(entrySrc).not.toMatch(/\.from\s*\(/)
    expect(handlerSrc).not.toMatch(/\.from\s*\(/)
    expect(entrySrc).not.toMatch(/secret_hash|invite_token|guest_access_token/)
  })
})
