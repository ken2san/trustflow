// Offline unit, provenance, receipt-verification, and log-privacy tests for
// Row 12, slice R12-5 (log-event counterpart append + Migration 12c Edge routes).
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  executeCounterpartDelegatedAppend,
  handleCounterpartDelegatedAppend,
} from '../../supabase/functions/_shared/delegatedCounterpartAppendHandler.ts'
import {
  buildCounterpartAcceptanceV5,
  buildDelegatedCounterpartEventV5,
  buildDelegatedEventV5,
  finalRecordedTree,
} from '../../supabase/functions/_shared/delegatedEvent.ts'
import { shapeCounterpartRead } from '../../supabase/functions/_shared/counterpartReadResponse.ts'
import { guestResponse } from '../../supabase/functions/_shared/guestResponse.ts'
import { describeActor } from '../../supabase/functions/_shared/guestEventView.ts'
import { GENESIS_HASH } from '../../supabase/functions/_shared/eventCanonical.ts'

const CONTRACT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const CP_ID = '22222222-2222-4222-8222-222222222222'
const CRED_OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01'
const CRED_CP_ACC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb02'
const CRED_CP_POST = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb03'
const SECRET_HEX = 'a'.repeat(64)
const VALID_GRANT = `${CRED_CP_POST}.${SECRET_HEX}`
const PUB_KEY = 'sb_publishable_test_key_123'
const PUB_KEYS_ENV = JSON.stringify({ default: PUB_KEY })

const jsonResponder = (body, status) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function makeContract(performedBy = 'creator') {
  return {
    id: CONTRACT_ID,
    state: performedBy === 'creator' ? 'AWAITING_CONFIRMATION' : 'TERMS_ACCEPTED',
    project_name: 'Row 12 R12-5 Deal',
    dod: ['Deliver work', 'Pass review'],
    amount_jpy: 150000,
    amount_minor: 150000,
    currency: 'JPY',
    deadline: '2026-12-31',
    performed_by: performedBy,
    earner_display_name: 'Owner Inc.',
    earner_user_id: OWNER_ID,
    counterpart_account_id: CP_ID,
    invite_token_used_at: '2026-12-05T10:00:00.000Z',
    hirer_email: 'cp@example.test',
  }
}

function makeReq(headers = {}) {
  return new Request('https://example.test/functions/v1/log-event', {
    method: 'POST',
    headers,
  })
}

function makeDb(overrides = {}) {
  const calls = { readContract: 0, readTipHash: 0, appendCounterpart: [] }
  const db = {
    readContract: async () => {
      calls.readContract++
      return { data: makeContract('creator'), error: null }
    },
    readTipHash: async () => {
      calls.readTipHash++
      return { data: { event_hash: '1'.repeat(64) }, error: null }
    },
    appendCounterpart: async (args) => {
      calls.appendCounterpart.push(args)
      return { data: { status: 'appended', event: { ...args.p_event, hash_version: 5 } }, error: null }
    },
    ...overrides,
  }
  return { db, calls }
}

describe('R12-5 delegated counterpart append handler', () => {
  it('returns 503 when ENTRY_DELEGATED_COUNTERPART_APPEND is off with zero DB calls', async () => {
    const { db, calls } = makeDb()
    for (const flagValue of [undefined, '', 'off', 'false']) {
      const res = await handleCounterpartDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        { db, json: jsonResponder, flagValue, publishableKeysEnv: PUB_KEYS_ENV },
      )
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ error: 'delegated_append_unavailable' })
    }
    expect(calls.readContract).toBe(0)
    expect(calls.appendCounterpart).toHaveLength(0)
  })

  it('refuses mixed credentials (bearer or guest token) and malformed headers with 403 and zero DB calls', async () => {
    const { db, calls } = makeDb()
    const cases = [
      { 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY, Authorization: 'Bearer some.jwt.token' },
      { 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY, 'x-guest-access-token': '33333333-3333-4333-8333-333333333331' },
      { 'x-trustflow-grant': 'not-a-grant', apikey: PUB_KEY },
      { 'x-trustflow-grant': VALID_GRANT, apikey: 'sb_publishable_wrong' },
    ]
    for (const headers of cases) {
      const warns = []
      const res = await handleCounterpartDelegatedAppend(
        makeReq(headers),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        { db, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV, warn: (l) => warns.push(l) },
      )
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }
    expect(calls.readContract).toBe(0)
    expect(calls.appendCounterpart).toHaveLength(0)
  })

  it('rejects body-supplied authority fields, invalid payloads, and empty idempotency_key with 400', async () => {
    const { db, calls } = makeDb()
    const r1 = await handleCounterpartDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, credential_id: CRED_CP_POST },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
      { db, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r1.status).toBe(400)
    expect(await r1.json()).toEqual({ error: 'authority_is_server_derived' })

    const r2 = await handleCounterpartDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: { floatVal: 1.5 } },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { floatVal: 1.5 }, idempotencyKey: null },
      { db, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r2.status).toBe(400)
    expect(await r2.json()).toEqual({ error: 'invalid_payload' })

    const r3 = await handleCounterpartDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, idempotency_key: '' },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: '' },
      { db, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r3.status).toBe(400)
    expect(await r3.json()).toEqual({ error: 'invalid_idempotency_key' })
    expect(calls.appendCounterpart).toHaveLength(0)
  })

  it('maps every SQL authorization refusal uniformly to 403 delegation_refused without leaking secret', async () => {
    const statuses = [
      'malformed', 'grant_unknown', 'secret_mismatch', 'issuer_kind', 'issuer_is_owner',
      'not_accepted', 'account_bound', 'invite_generation', 'account',
      'revoked', 'expired', 'scope', 'allowlist',
    ]
    for (const status of statuses) {
      const warns = []
      const { db } = makeDb({
        appendCounterpart: async () => ({ data: { status }, error: null }),
      })
      const res = await handleCounterpartDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: { note: 'ok' } },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { note: 'ok' }, idempotencyKey: 'k-1' },
        { db, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV, warn: (l) => warns.push(l) },
      )
      expect(res.status, `status=${status}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }
  })

  it('refuses non-delegated event types (dod.consent_recorded, access.reissued, read, accept) before RPC', async () => {
    const { db, calls } = makeDb()
    for (const type of ['dod.consent_recorded', 'access.reissued', 'read', 'accept', 'contract.initiated']) {
      const res = await handleCounterpartDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type, contract_id: CONTRACT_ID, payload: {} },
        { type, contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        { db, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV, warn: () => {} },
      )
      expect(res.status, `type=${type}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
    }
    expect(calls.appendCounterpart).toHaveLength(0)
  })

  it('appends cleanly for both performed_by directions, strips caller _ keys, and handles replay/conflicts/retries', async () => {
    // 1. performed_by = 'creator' -> receiver
    const { db: dbCreator, calls: c1 } = makeDb()
    const r1 = await handleCounterpartDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: { note: 'approved', _actor_role: 'earner', _claimed_identity_verified: true } },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { note: 'approved', _actor_role: 'earner', _claimed_identity_verified: true }, idempotencyKey: 'k-1' },
      { db: dbCreator, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r1.status).toBe(201)
    const b1 = await r1.json()
    expect(b1.deduplicated).toBe(false)
    expect(c1.appendCounterpart[0].p_event.payload._actor_role).toBe('counterpart_account')
    expect(c1.appendCounterpart[0].p_event.payload._role_in_agreement).toBe('receiver')
    expect(c1.appendCounterpart[0].p_event.payload._claimed_identity_verified).toBeUndefined()

    // 2. performed_by = 'counterparty' -> performer
    const { db: dbCp, calls: c2 } = makeDb({
      readContract: async () => ({ data: makeContract('counterparty'), error: null }),
    })
    const r2 = await handleCounterpartDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.asserted', contract_id: CONTRACT_ID, payload: { note: 'delivered' } },
      { type: 'performance.asserted', contractId: CONTRACT_ID, payload: { note: 'delivered' }, idempotencyKey: 'k-2' },
      { db: dbCp, json: jsonResponder, flagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r2.status).toBe(201)
    expect(c2.appendCounterpart[0].p_event.payload._role_in_agreement).toBe('performer')

    // 3. Replay -> 200 deduplicated: true; conflict -> 409; retry on 23505 -> 201
    let attempt = 0
    const { db: dbRetry } = makeDb({
      appendCounterpart: async (args) => {
        attempt++
        if (attempt === 1) return { data: null, error: { code: '23505', message: 'dup' } }
        return { data: { status: 'replayed', event: args.p_event }, error: null }
      },
    })
    const r3 = await executeCounterpartDelegatedAppend(
      { credentialId: CRED_CP_POST, secretHash: 'b'.repeat(64) },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { note: 'retry' }, idempotencyKey: 'k-3' },
      { db: dbRetry, json: jsonResponder },
    )
    expect(r3.status).toBe(200)
    expect((await r3.json()).deduplicated).toBe(true)
    expect(attempt).toBe(2)

    const { db: dbConf } = makeDb({
      appendCounterpart: async () => ({ data: { status: 'idempotency_key_in_use' }, error: null }),
    })
    const r4 = await executeCounterpartDelegatedAppend(
      { credentialId: CRED_CP_POST, secretHash: 'b'.repeat(64) },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: 'k-3' },
      { db: dbConf, json: jsonResponder },
    )
    expect(r4.status).toBe(409)
    expect(await r4.json()).toEqual({ error: 'idempotency_key_in_use' })
  })
})

describe('R12-5 mixed-trail provenance, offline verify-receipt.mjs, and spoofed _actor_role fail-closed', () => {
  it('verifies a mixed owner v5 + counterpart acceptance v5 + counterpart post-accept v5 trail with scripts/verify-receipt.mjs', async () => {
    const contract = makeContract('creator')
    const t0 = () => new Date('2026-12-05T10:00:00.000Z')
    const t1 = () => new Date('2026-12-05T10:01:00.000Z')
    const t2 = () => new Date('2026-12-05T10:02:00.000Z')
    const t3 = () => new Date('2026-12-05T10:03:00.000Z')

    // 1. Counterpart acceptance v5
    const evAccept = await buildCounterpartAcceptanceV5({
      contract,
      issuerId: CP_ID,
      issuerEmail: 'cp@example.test',
      credentialId: CRED_CP_ACC,
      counterpartyName: 'Counterpart LLC',
      prevEventHash: GENESIS_HASH,
      now: t0,
    })

    // 2. Owner delegated performance.asserted v5
    const ownerTree = finalRecordedTree({ note: 'Work delivered' }, 'creator')
    const ownerProp = await buildDelegatedEventV5({
      type: 'performance.asserted',
      contract,
      ownerId: OWNER_ID,
      credentialId: CRED_OWNER,
      issuerKind: 'owner_account',
      tree: ownerTree,
      prevEventHash: evAccept.event_hash,
      idempotencyKey: 'owner-1',
      acceptedVersion: 1,
      now: t1,
    })
    const evAssert = { ...ownerProp.event, hash_version: 5, credential_id: CRED_OWNER, issuer_kind: 'owner_account' }

    // 3. Counterpart delegated performance.accepted v5
    const cpAccProp = await buildDelegatedCounterpartEventV5({
      type: 'performance.accepted',
      contract,
      issuerId: CP_ID,
      credentialId: CRED_CP_POST,
      clientPayload: { note: 'Confirmed' },
      prevEventHash: evAssert.event_hash,
      idempotencyKey: 'cp-1',
      acceptedVersion: 1,
      now: t2,
    })
    const evCpAcc = { ...cpAccProp.event, hash_version: 5, credential_id: CRED_CP_POST, issuer_kind: 'counterpart_account' }

    // 4. Counterpart delegated payment.reported v5
    const cpPayProp = await buildDelegatedCounterpartEventV5({
      type: 'payment.reported',
      contract,
      issuerId: CP_ID,
      credentialId: CRED_CP_POST,
      clientPayload: { note: 'Wire sent' },
      prevEventHash: evCpAcc.event_hash,
      idempotencyKey: 'cp-2',
      acceptedVersion: 1,
      now: t3,
    })
    const evCpPay = { ...cpPayProp.event, hash_version: 5, credential_id: CRED_CP_POST, issuer_kind: 'counterpart_account' }

    const trail = [evAccept, evAssert, evCpAcc, evCpPay]

    // Counterpart read response -> offline receipt_v2 -> verify-receipt.mjs
    const rpcPayload = {
      contract: {
        id: contract.id,
        state: 'PERFORMANCE_CONFIRMED',
        project_name: contract.project_name,
        dod: contract.dod,
        amount_jpy: contract.amount_jpy,
        amount_minor: contract.amount_minor,
        currency: contract.currency,
        deadline: contract.deadline,
        performed_by: contract.performed_by,
        earner_display_name: contract.earner_display_name,
        earner_user_id: contract.earner_user_id,
        counterpart_account_id: contract.counterpart_account_id,
      },
      events: trail.map((e) => ({
        id: e.id,
        type: e.type,
        contract_id: e.contract_id,
        actor_id: e.actor_id,
        payload: e.payload,
        dod_hash: e.dod_hash,
        created_at: e.created_at,
        event_hash: e.event_hash,
        prev_event_hash: e.prev_event_hash,
        hash_version: e.hash_version,
        payload_hash: e.payload_hash,
        agreement_hash: e.agreement_hash,
        credential_id: e.credential_id,
        issuer_kind: e.issuer_kind,
      })),
      authorized_at: '2026-12-05T10:04:00.000Z',
      read_boundary: {
        order: 'created_at,id',
        total_count: trail.length,
        returned_count: trail.length,
        returned_bytes: 2048,
        truncated: false,
        cap_events: 500,
        cap_bytes: 1048576,
        tail: { id: evCpPay.id, event_hash: evCpPay.event_hash },
        acceptance_count: 1,
        acceptance_anchor: { event_id: evAccept.id, sequence: 0, in_prefix: true },
      },
    }

    const cpRead = await shapeCounterpartRead(rpcPayload)
    expect(cpRead.receipt.receipt_version).toBe(2)
    expect(cpRead.events).toHaveLength(4)

    const dir = mkdtempSync(join(tmpdir(), 'tf-r125-receipt-'))
    try {
      const receiptPath = join(dir, 'receipt.json')
      writeFileSync(receiptPath, JSON.stringify(cpRead.receipt, null, 2))
      const out = execFileSync(process.execPath, ['scripts/verify-receipt.mjs', receiptPath], {
        encoding: 'utf8',
      })
      expect(out).toMatch(/verified/i)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // Guest v1 & v2 provenance labels on the same mixed trail
    const v1 = await guestResponse(trail, contract, { version: 1, maxEvents: 500, count: trail.length })
    expect(v1.body.events[0].actor.role).toBe('counterpart_account')
    expect(v1.body.events[0].actor.verified_account).toBe(true)
    expect(v1.body.events[2].actor.role).toBe('counterpart_account')
    expect(v1.body.events[2].actor.verified_account).toBeUndefined()

    const v2 = await guestResponse(trail, contract, { version: 2, maxEvents: 500, count: trail.length })
    expect(v2.body.strict_verification.server.overall).toBe('verified')
    expect(v2.body.events[2].actor.recorded_id_class).toBe('matches_contract_counterpart_account_id')
    expect(v2.body.events[2].recorded_credential).toBe('entry_agent_grant')
    expect(v2.body.events[2].canonical.issuer_kind).toBe('counterpart_account')

    // Spoofed _actor_role: 'counterpart_account' on a legacy / unmatched row fails closed
    const spoofed = describeActor(CP_ID, contract, 'counterpart_account', {
      type: 'performance.accepted',
      actor_id: CP_ID,
      hash_version: 4,
      credential_id: null,
      issuer_kind: null,
      payload: { _actor_role: 'counterpart_account' },
    })
    expect(spoofed.role).toBe('unknown')
  })
})

describe('R12-5 static GET log-privacy and OD-4 A / OD-5b / OD-6 A wiring', () => {
  const routes = [
    'supabase/functions/log-event/index.ts',
    'supabase/functions/delegated-counterpart-read/index.ts',
    'supabase/functions/guest-contract-events/index.ts',
    'supabase/functions/reissue-guest-access/index.ts',
  ]

  it('has zero secret_hash, invite_token, or guest_access_token PostgREST GET filters', () => {
    for (const file of routes) {
      const src = readFileSync(file, 'utf8')
      expect(src, file).not.toMatch(/\.eq\(\s*['"]secret_hash['"]/)
      expect(src, file).not.toMatch(/\.eq\(\s*['"]invite_token['"]/)
      expect(src, file).not.toMatch(/\.eq\(\s*['"]guest_access_token['"]/)
    }
  })

  it('wires OD-4 A, OD-5b, and OD-6 A in the Edge routes', () => {
    const gce = readFileSync('supabase/functions/guest-contract-events/index.ts', 'utf8')
    expect(gce).toContain("lookup_guest_contract_by_token")

    const reissue = readFileSync('supabase/functions/reissue-guest-access/index.ts', 'utf8')
    expect(reissue).toContain("counterpart_account_bound")

    const logEvent = readFileSync('supabase/functions/log-event/index.ts', 'utf8')
    expect(logEvent).toContain("ENTRY_DELEGATED_COUNTERPART_APPEND")
    expect(logEvent).toContain("append_delegated_counterpart_event")
  })
})
