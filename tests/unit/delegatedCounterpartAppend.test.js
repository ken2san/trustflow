// Offline unit, dispatch, provenance, receipt-verification, and log-privacy
// tests for Row 12, slice R12-5 (log-event counterpart append + Migration 12c).
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  dispatchDelegatedAppend,
  executeCounterpartDelegatedAppend,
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

function makeHarness(overrides = {}) {
  const calls = {
    replayOwner: [],
    continueOwner: 0,
    authorizeCounterpart: [],
    readContract: 0,
    readTipHash: 0,
    appendCounterpart: [],
  }
  const db = {
    authorizeCounterpart: async (args) => {
      calls.authorizeCounterpart.push(args)
      return { data: { status: 'authorized' }, error: null }
    },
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
    ...overrides.db,
  }
  const replayOwner = overrides.replayOwner ?? (async (args) => {
    calls.replayOwner.push(args)
    return { data: { status: 'issuer_kind' }, error: null }
  })
  const continueOwner = overrides.continueOwner ?? (async () => {
    calls.continueOwner++
    return jsonResponder({ owner: true }, 201)
  })
  return { db, replayOwner, continueOwner, calls }
}

describe('R12-5 deployed dispatchDelegatedAppend (flags, pre-auth before reads, refusals)', () => {
  it('returns 503 with zero DB/RPC calls when both flags are off', async () => {
    const h = makeHarness()
    for (const [ownerFlagValue, counterpartFlagValue] of [[undefined, undefined], ['off', 'off'], ['', 'false']]) {
      const res = await dispatchDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        {
          ...h, json: jsonResponder, ownerFlagValue, counterpartFlagValue, publishableKeysEnv: PUB_KEYS_ENV,
        },
      )
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ error: 'delegated_append_unavailable' })
    }
    expect(h.calls.replayOwner).toHaveLength(0)
    expect(h.calls.authorizeCounterpart).toHaveLength(0)
    expect(h.calls.readContract).toBe(0)
    expect(h.calls.readTipHash).toBe(0)
    expect(h.calls.appendCounterpart).toHaveLength(0)
  })

  it('enforces independent asymmetric flags: 503 ONLY after authoritative disabled-issuer authorization; refused grants stay uniform 403 (zero deal reads/writes)', async () => {
    // Asymmetric 1a: owner=on, counterpart=off -> authorized counterpart grant gets 503, zero deal reads/writes
    const h1 = makeHarness()
    const r1 = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: 'k-cp-asym' },
      {
        ...h1, json: jsonResponder, ownerFlagValue: 'on', counterpartFlagValue: 'off', publishableKeysEnv: PUB_KEYS_ENV,
      },
    )
    expect(r1.status).toBe(503)
    expect(await r1.json()).toEqual({ error: 'delegated_append_unavailable' })
    expect(h1.calls.replayOwner).toHaveLength(1)
    expect(h1.calls.authorizeCounterpart).toHaveLength(1)
    expect(h1.calls.continueOwner).toBe(0)
    expect(h1.calls.readContract).toBe(0)
    expect(h1.calls.readTipHash).toBe(0)
    expect(h1.calls.appendCounterpart).toHaveLength(0)

    // Asymmetric 1b: owner=on, counterpart=off -> refused counterpart grants stay uniform 403 (never 503), zero deal reads/writes
    for (const status of [
      'revoked', 'expired', 'scope', 'allowlist', 'not_accepted',
      'account_bound', 'invite_generation', 'account', 'issuer_is_owner',
      'issuer_kind', 'wrong_party_for_event_type',
    ]) {
      const warns = []
      const h1Ref = makeHarness({
        db: {
          authorizeCounterpart: async (args) => {
            h1Ref.calls.authorizeCounterpart.push(args)
            return { data: { status }, error: null }
          },
        },
      })
      const res = await dispatchDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: 'k-cp-ref' },
        {
          ...h1Ref,
          json: jsonResponder,
          ownerFlagValue: 'on',
          counterpartFlagValue: 'off',
          publishableKeysEnv: PUB_KEYS_ENV,
          warn: (l) => warns.push(l),
        },
      )
      expect(res.status, `owner=on/cp=off status=${status}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(h1Ref.calls.replayOwner).toHaveLength(1)
      expect(h1Ref.calls.authorizeCounterpart).toHaveLength(1)
      expect(h1Ref.calls.continueOwner).toBe(0)
      expect(h1Ref.calls.readContract).toBe(0)
      expect(h1Ref.calls.readTipHash).toBe(0)
      expect(h1Ref.calls.appendCounterpart).toHaveLength(0)
      expect(warns.join('\n')).toContain(`"delegated_refusal":"${status}"`)
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }

    // Asymmetric 1c: owner=on, counterpart=off -> owner grant still continues on owner path
    const h1c = makeHarness({
      replayOwner: async (args) => { h1c.calls.replayOwner.push(args); return { data: { status: 'none' }, error: null } },
    })
    const r1c = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.asserted', contract_id: CONTRACT_ID, payload: {} },
      { type: 'performance.asserted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
      {
        ...h1c, json: jsonResponder, ownerFlagValue: 'on', counterpartFlagValue: 'off', publishableKeysEnv: PUB_KEYS_ENV,
      },
    )
    expect(r1c.status).toBe(201)
    expect(h1c.calls.continueOwner).toBe(1)

    // Asymmetric 2a: owner=off, counterpart=on -> authorized owner grant gets 503 after read-only replayOwner(key=null), zero deal reads/writes
    const h2 = makeHarness({
      db: {
        authorizeCounterpart: async (args) => {
          h2.calls.authorizeCounterpart.push(args)
          return { data: { status: 'issuer_kind' }, error: null }
        },
      },
      replayOwner: async (args) => {
        h2.calls.replayOwner.push(args)
        return { data: { status: 'none' }, error: null }
      },
    })
    const r2 = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: 'k-owner-asym' },
      {
        ...h2, json: jsonResponder, ownerFlagValue: 'off', counterpartFlagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV,
      },
    )
    expect(r2.status).toBe(503)
    expect(await r2.json()).toEqual({ error: 'delegated_append_unavailable' })
    expect(h2.calls.authorizeCounterpart).toHaveLength(1)
    expect(h2.calls.replayOwner).toHaveLength(1)
    expect(h2.calls.replayOwner[0].p_idempotency_key).toBeNull()
    expect(h2.calls.continueOwner).toBe(0)
    expect(h2.calls.readContract).toBe(0)
    expect(h2.calls.readTipHash).toBe(0)
    expect(h2.calls.appendCounterpart).toHaveLength(0)

    // Asymmetric 2b: owner=off, counterpart=on -> refused owner grants stay uniform 403 (never 503), zero deal reads/writes
    for (const status of [
      'revoked', 'expired', 'scope', 'allowlist', 'issuer_not_owner',
      'issuer_kind', 'wrong_party_for_event_type',
    ]) {
      const warns = []
      const h2Ref = makeHarness({
        db: {
          authorizeCounterpart: async (args) => {
            h2Ref.calls.authorizeCounterpart.push(args)
            return { data: { status: 'issuer_kind' }, error: null }
          },
        },
        replayOwner: async (args) => {
          h2Ref.calls.replayOwner.push(args)
          return { data: { status }, error: null }
        },
      })
      const res = await dispatchDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: 'k-owner-ref' },
        {
          ...h2Ref,
          json: jsonResponder,
          ownerFlagValue: 'off',
          counterpartFlagValue: 'on',
          publishableKeysEnv: PUB_KEYS_ENV,
          warn: (l) => warns.push(l),
        },
      )
      expect(res.status, `owner=off/cp=on status=${status}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(h2Ref.calls.authorizeCounterpart).toHaveLength(1)
      expect(h2Ref.calls.replayOwner).toHaveLength(1)
      expect(h2Ref.calls.replayOwner[0].p_idempotency_key).toBeNull()
      expect(h2Ref.calls.continueOwner).toBe(0)
      expect(h2Ref.calls.readContract).toBe(0)
      expect(h2Ref.calls.readTipHash).toBe(0)
      expect(h2Ref.calls.appendCounterpart).toHaveLength(0)
      expect(warns.join('\n')).toContain(`"delegated_refusal":"${status}"`)
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }
  })

  it('authorizes counterpart BEFORE any contract/tip read when both flags are on, and refuses with zero deal reads', async () => {
    const statuses = [
      'malformed', 'grant_unknown', 'secret_mismatch', 'issuer_kind', 'issuer_is_owner',
      'not_accepted', 'account_bound', 'invite_generation', 'account',
      'revoked', 'expired', 'scope', 'allowlist', 'wrong_party_for_event_type',
    ]
    for (const status of statuses) {
      const warns = []
      const h = makeHarness({
        db: {
          authorizeCounterpart: async (args) => {
            h.calls.authorizeCounterpart.push(args)
            return { data: { status }, error: null }
          },
        },
      })
      const res = await dispatchDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: { note: 'ok' } },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { note: 'ok' }, idempotencyKey: 'k-1' },
        {
          ...h,
          json: jsonResponder,
          ownerFlagValue: 'on',
          counterpartFlagValue: 'on',
          publishableKeysEnv: PUB_KEYS_ENV,
          warn: (l) => warns.push(l),
        },
      )
      expect(res.status, `status=${status}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(h.calls.authorizeCounterpart).toHaveLength(1)
      expect(h.calls.readContract, `no deal read on ${status}`).toBe(0)
      expect(h.calls.readTipHash, `no tip read on ${status}`).toBe(0)
      expect(h.calls.appendCounterpart, `no write on ${status}`).toHaveLength(0)
      expect(warns.join('\n')).toContain(`"delegated_refusal":"${status}"`)
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }
  })

  it('normalizes wrong_party_for_event_type to uniform 403 delegation_refused for both performed_by directions with zero writes', async () => {
    for (const [performedBy, wrongType] of [
      ['creator', 'performance.asserted'],
      ['counterparty', 'performance.accepted'],
    ]) {
      const warns = []
      const h = makeHarness({
        db: {
          readContract: async () => {
            h.calls.readContract++
            return { data: makeContract(performedBy), error: null }
          },
          appendCounterpart: async (args) => {
            h.calls.appendCounterpart.push(args)
            return { data: { status: 'wrong_party_for_event_type' }, error: null }
          },
        },
      })
      const res = await dispatchDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type: wrongType, contract_id: CONTRACT_ID, payload: {} },
        { type: wrongType, contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        {
          ...h,
          json: jsonResponder,
          ownerFlagValue: 'off',
          counterpartFlagValue: 'on',
          publishableKeysEnv: PUB_KEYS_ENV,
          warn: (l) => warns.push(l),
        },
      )
      expect(res.status, `${performedBy}/${wrongType}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(warns.join('\n')).toContain('"delegated_refusal":"wrong_party_for_event_type"')
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }
  })

  it('refuses mixed credentials, malformed headers/bodies, and non-delegated types with zero DB/RPC calls', async () => {
    const h = makeHarness()
    const badHeaders = [
      { 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY, Authorization: 'Bearer some.jwt.token' },
      { 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY, 'x-guest-access-token': '33333333-3333-4333-8333-333333333331' },
      { 'x-trustflow-grant': 'not-a-grant', apikey: PUB_KEY },
      { 'x-trustflow-grant': VALID_GRANT, apikey: 'sb_publishable_wrong' },
    ]
    for (const headers of badHeaders) {
      const warns = []
      const res = await dispatchDelegatedAppend(
        makeReq(headers),
        { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: {} },
        { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        {
          ...h,
          json: jsonResponder,
          ownerFlagValue: 'on',
          counterpartFlagValue: 'on',
          publishableKeysEnv: PUB_KEYS_ENV,
          warn: (l) => warns.push(l),
        },
      )
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
      expect(warns.join('\n')).not.toContain(SECRET_HEX)
    }

    const rBodyAuth = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, credential_id: CRED_CP_POST },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
      { ...h, json: jsonResponder, ownerFlagValue: 'off', counterpartFlagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(rBodyAuth.status).toBe(400)
    expect(await rBodyAuth.json()).toEqual({ error: 'authority_is_server_derived' })

    const rFloat = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: { x: 1.5 } },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { x: 1.5 }, idempotencyKey: null },
      { ...h, json: jsonResponder, ownerFlagValue: 'off', counterpartFlagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(rFloat.status).toBe(400)
    expect(await rFloat.json()).toEqual({ error: 'invalid_payload' })

    for (const type of ['dod.consent_recorded', 'access.reissued', 'read', 'accept', 'contract.initiated']) {
      const res = await dispatchDelegatedAppend(
        makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
        { type, contract_id: CONTRACT_ID, payload: {} },
        { type, contractId: CONTRACT_ID, payload: {}, idempotencyKey: null },
        {
          ...h, json: jsonResponder, ownerFlagValue: 'off', counterpartFlagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV, warn: () => {},
        },
      )
      expect(res.status, `type=${type}`).toBe(403)
      expect(await res.json()).toEqual({ error: 'delegation_refused' })
    }

    expect(h.calls.replayOwner).toHaveLength(0)
    expect(h.calls.authorizeCounterpart).toHaveLength(0)
    expect(h.calls.readContract).toBe(0)
    expect(h.calls.appendCounterpart).toHaveLength(0)
  })

  it('appends cleanly for both performed_by directions, strips caller _ keys, and handles replay/conflicts/retries', async () => {
    // 1. performed_by = 'creator' -> receiver
    const h1 = makeHarness()
    const r1 = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.accepted', contract_id: CONTRACT_ID, payload: { note: 'approved', _actor_role: 'earner', _claimed_identity_verified: true } },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { note: 'approved', _actor_role: 'earner', _claimed_identity_verified: true }, idempotencyKey: 'k-1' },
      { ...h1, json: jsonResponder, ownerFlagValue: 'on', counterpartFlagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r1.status).toBe(201)
    expect((await r1.json()).deduplicated).toBe(false)
    expect(h1.calls.authorizeCounterpart).toHaveLength(1)
    expect(h1.calls.appendCounterpart[0].p_event.payload._actor_role).toBe('counterpart_account')
    expect(h1.calls.appendCounterpart[0].p_event.payload._role_in_agreement).toBe('receiver')
    expect(h1.calls.appendCounterpart[0].p_event.payload._claimed_identity_verified).toBeUndefined()

    // 2. performed_by = 'counterparty' -> performer
    const h2 = makeHarness({
      db: {
        readContract: async () => {
          h2.calls.readContract++
          return { data: makeContract('counterparty'), error: null }
        },
      },
    })
    const r2 = await dispatchDelegatedAppend(
      makeReq({ 'x-trustflow-grant': VALID_GRANT, apikey: PUB_KEY }),
      { type: 'performance.asserted', contract_id: CONTRACT_ID, payload: { note: 'delivered' } },
      { type: 'performance.asserted', contractId: CONTRACT_ID, payload: { note: 'delivered' }, idempotencyKey: 'k-2' },
      { ...h2, json: jsonResponder, ownerFlagValue: 'off', counterpartFlagValue: 'on', publishableKeysEnv: PUB_KEYS_ENV },
    )
    expect(r2.status).toBe(201)
    expect(h2.calls.appendCounterpart[0].p_event.payload._role_in_agreement).toBe('performer')

    // 3. Retry on 23505 -> replay 200; conflict -> 409
    let attempt = 0
    const h3 = makeHarness({
      db: {
        appendCounterpart: async (args) => {
          attempt++
          if (attempt === 1) return { data: null, error: { code: '23505', message: 'dup' } }
          return { data: { status: 'replayed', event: args.p_event }, error: null }
        },
      },
    })
    const r3 = await executeCounterpartDelegatedAppend(
      { credentialId: CRED_CP_POST, secretHash: 'b'.repeat(64) },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: { note: 'retry' }, idempotencyKey: 'k-3' },
      { db: h3.db, json: jsonResponder },
    )
    expect(r3.status).toBe(200)
    expect((await r3.json()).deduplicated).toBe(true)
    expect(attempt).toBe(2)

    const h4 = makeHarness({
      db: {
        appendCounterpart: async () => ({ data: { status: 'idempotency_key_in_use' }, error: null }),
      },
    })
    const r4 = await executeCounterpartDelegatedAppend(
      { credentialId: CRED_CP_POST, secretHash: 'b'.repeat(64) },
      { type: 'performance.accepted', contractId: CONTRACT_ID, payload: {}, idempotencyKey: 'k-3' },
      { db: h4.db, json: jsonResponder },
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

    const evAccept = await buildCounterpartAcceptanceV5({
      contract,
      issuerId: CP_ID,
      issuerEmail: 'cp@example.test',
      credentialId: CRED_CP_ACC,
      counterpartyName: 'Counterpart LLC',
      prevEventHash: GENESIS_HASH,
      now: t0,
    })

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

  it('wires OD-4 A, OD-5b, and OD-6 A in the deployed Edge routes', () => {
    const gce = readFileSync('supabase/functions/guest-contract-events/index.ts', 'utf8')
    expect(gce).toContain('lookup_guest_contract_by_token')

    const reissue = readFileSync('supabase/functions/reissue-guest-access/index.ts', 'utf8')
    expect(reissue).toContain('counterpart_account_bound')

    const logEvent = readFileSync('supabase/functions/log-event/index.ts', 'utf8')
    expect(logEvent).toContain('dispatchDelegatedAppend')
    expect(logEvent).toContain('ENTRY_DELEGATED_COUNTERPART_APPEND')
    expect(logEvent).toContain('authorize_delegated_counterpart_append')
    expect(logEvent).toContain('append_delegated_counterpart_event')
  })
})
