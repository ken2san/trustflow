// tests/unit/row12CounterpartReaders.test.js
//
// Row 12, slice R12-1: offline unit tests & KAT vectors for:
//   - post-accept counterpart delegated v5 append proposals (_shared/delegatedEvent.ts)
//   - counterpart read envelope & receipt shaping (_shared/counterpartReadResponse.ts)
//   - v1 & v2 guest provenance labels on post-accept counterpart_account v5 rows
//     (_shared/guestEventView.ts, _shared/guestResponse.ts)
//   - offline receipt verification (scripts/verify-receipt.mjs) over mixed
//     owner + counterpart acceptance + counterpart post-accept v5 trails.

import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  buildCounterpartAcceptanceV5,
  buildDelegatedCounterpartEventV5,
  buildDelegatedEventV5,
  expectedCounterpartReservedFields,
  finalCounterpartRecordedTree,
  finalRecordedTree,
} from '../../supabase/functions/_shared/delegatedEvent.ts'
import {
  COUNTERPART_READ_SOURCE,
  MAX_RESPONSE_BYTES,
  encodeCounterpartRead,
  shapeCounterpartRead,
} from '../../supabase/functions/_shared/counterpartReadResponse.ts'
import { classifyStoredEvent, verifyEvidenceSlice } from '../../supabase/functions/_shared/eventVerifyV5.ts'
import {
  describeActor,
  isCounterpartAccountRow,
  isVerifiedCounterpartAcceptance,
  shapeGuestEventsV1,
} from '../../supabase/functions/_shared/guestEventView.ts'
import { guestResponse, recordedIdClass } from '../../supabase/functions/_shared/guestResponse.ts'

const CONTRACT_ID = '11111111-1111-4111-8111-111111111111'
const OWNER_ID = '22222222-2222-4222-8222-222222222222'
const COUNTERPART_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_GRANT_ID = '44444444-4444-4444-8444-444444444444'
const ACCEPT_GRANT_ID = '55555555-5555-4555-8555-555555555555'
const POST_ACCEPT_GRANT_ID = '66666666-6666-4666-8666-666666666666'

function acceptedContract(overrides = {}) {
  return {
    id: CONTRACT_ID,
    project_name: 'Row 12 Fixture Deal',
    dod: ['Deliver work', 'Confirm acceptance'],
    amount_minor: 5000,
    currency: 'JPY',
    deadline: '2026-12-31',
    performed_by: 'creator',
    state: 'TERMS_ACCEPTED',
    invite_token_used_at: '2026-12-05T10:00:00.000Z',
    earner_user_id: OWNER_ID,
    earner_display_name: 'Owner Earner',
    counterpart_account_id: COUNTERPART_ID,
    hirer_email: 'counterpart@example.com',
    ...overrides,
  }
}

async function buildMixedV5Trail(contract = acceptedContract()) {
  const acceptRow = await buildCounterpartAcceptanceV5({
    contract,
    issuerId: COUNTERPART_ID,
    issuerEmail: 'counterpart@example.com',
    credentialId: ACCEPT_GRANT_ID,
    counterpartyName: 'Counterpart Bot',
    prevEventHash: null,
    id: 'aaaa1111-1111-4111-8111-111111111111',
    now: () => new Date('2026-12-05T10:00:00.000Z'),
  })

  const ownerTree = finalRecordedTree({ step: 1, note: 'Delivered milestone 1' }, contract.performed_by)
  const ownerProp = await buildDelegatedEventV5({
    type: 'performance.asserted',
    contract,
    ownerId: OWNER_ID,
    credentialId: OWNER_GRANT_ID,
    issuerKind: 'owner_account',
    tree: ownerTree,
    prevEventHash: acceptRow.event_hash,
    idempotencyKey: 'owner-assert-1',
    acceptedVersion: 1,
    now: () => new Date('2026-12-05T10:05:00.000Z'),
  })
  const ownerRow = {
    ...ownerProp.event,
    hash_version: 5,
    credential_id: OWNER_GRANT_ID,
    issuer_kind: 'owner_account',
  }

  const cpProp = await buildDelegatedCounterpartEventV5({
    type: 'performance.accepted',
    contract,
    issuerId: COUNTERPART_ID,
    credentialId: POST_ACCEPT_GRANT_ID,
    clientPayload: { step: 1, note: 'Verified milestone 1' },
    prevEventHash: ownerRow.event_hash,
    idempotencyKey: 'cp-accept-1',
    acceptedVersion: 1,
    id: 'cccc3333-3333-4333-8333-333333333333',
    now: () => new Date('2026-12-05T10:10:00.000Z'),
  })
  const cpRow = {
    ...cpProp.event,
    hash_version: 5,
    credential_id: POST_ACCEPT_GRANT_ID,
    issuer_kind: 'counterpart_account',
  }

  return [acceptRow, ownerRow, cpRow]
}

describe('Row 12 R12-1 — counterpart delegated append proposals', () => {
  it('derives _actor_role=counterpart_account, _role_in_agreement from performed_by, and strips caller _ keys', () => {
    const creatorFields = expectedCounterpartReservedFields('creator')
    expect(creatorFields._actor_role).toBe('counterpart_account')
    expect(creatorFields._role_in_agreement).toBe('receiver')
    expect(creatorFields._claimed_identity_verified).toBeUndefined()

    const cpFields = expectedCounterpartReservedFields('counterparty')
    expect(cpFields._actor_role).toBe('counterpart_account')
    expect(cpFields._role_in_agreement).toBe('performer')

    const tree = finalCounterpartRecordedTree(
      {
        note: 'Approved',
        _actor_role: 'earner',
        _claimed_identity_verified: true,
        _authentication: { credential: 'forged' },
      },
      'creator',
    )
    expect(tree.note).toBe('Approved')
    expect(tree._actor_role).toBe('counterpart_account')
    expect(tree._role_in_agreement).toBe('receiver')
    expect(tree._claimed_identity_verified).toBeUndefined()
    expect(tree._authentication.credential).toBe('entry_agent_grant')

    expect(finalCounterpartRecordedTree({ bad: 1.5 }, 'creator')).toBeNull()
    expect(finalCounterpartRecordedTree({ bad: 'has\u0000nul' }, 'creator')).toBeNull()
  })

  it('refuses missing/pre-accept states, unconsumed invites, non-allowlisted types, unbound issuers, owner-as-counterpart, unsupported acceptedVersion, and out-of-domain payloads', async () => {
    const contract = acceptedContract()
    const base = {
      type: 'payment.reported',
      contract,
      issuerId: COUNTERPART_ID,
      credentialId: POST_ACCEPT_GRANT_ID,
      clientPayload: { note: 'ok' },
      prevEventHash: null,
      idempotencyKey: 'k1',
      acceptedVersion: 1,
    }

    await expect(buildDelegatedCounterpartEventV5({ ...base, type: 'dod.consent_recorded' })).rejects.toThrow()
    await expect(buildDelegatedCounterpartEventV5({ ...base, type: 'access.reissued' })).rejects.toThrow()
    await expect(
      buildDelegatedCounterpartEventV5({ ...base, contract: acceptedContract({ state: 'AWAITING_ACCEPTANCE' }) }),
    ).rejects.toThrow()
    await expect(
      buildDelegatedCounterpartEventV5({ ...base, contract: acceptedContract({ state: '' }) }),
    ).rejects.toThrow()
    await expect(
      buildDelegatedCounterpartEventV5({ ...base, contract: acceptedContract({ state: undefined }) }),
    ).rejects.toThrow()
    await expect(
      buildDelegatedCounterpartEventV5({ ...base, contract: acceptedContract({ invite_token_used_at: null }) }),
    ).rejects.toThrow()
    await expect(
      buildDelegatedCounterpartEventV5({ ...base, contract: acceptedContract({ invite_token_used_at: 'not-a-date' }) }),
    ).rejects.toThrow()
    await expect(
      buildDelegatedCounterpartEventV5({ ...base, contract: acceptedContract({ counterpart_account_id: null }) }),
    ).rejects.toThrow()
    await expect(buildDelegatedCounterpartEventV5({ ...base, issuerId: OWNER_ID })).rejects.toThrow()
    await expect(buildDelegatedCounterpartEventV5({ ...base, acceptedVersion: null })).rejects.toThrow()
    await expect(buildDelegatedCounterpartEventV5({ ...base, acceptedVersion: 99 })).rejects.toThrow()
    await expect(buildDelegatedCounterpartEventV5({ ...base, clientPayload: { bad: 1.5 } })).rejects.toThrow()
    await expect(buildDelegatedCounterpartEventV5({ ...base, clientPayload: { bad: 'a\u0000b' } })).rejects.toThrow()

    // Direct entry-point check: forged caller _ keys are stripped and server-derived fields enforced inside the builder.
    const sanitized = await buildDelegatedCounterpartEventV5({
      ...base,
      clientPayload: {
        note: 'Paid',
        _actor_role: 'earner',
        _claimed_identity_verified: true,
        _authentication: { credential: 'forged' },
        _role_in_agreement: 'performer',
      },
    })
    expect(sanitized.event.payload.note).toBe('Paid')
    expect(sanitized.event.payload._actor_role).toBe('counterpart_account')
    expect(sanitized.event.payload._role_in_agreement).toBe('receiver')
    expect(sanitized.event.payload._claimed_identity_verified).toBeUndefined()
    expect(sanitized.event.payload._authentication.credential).toBe('entry_agent_grant')
  })

  it('produces a valid v5 counterpart event chain verified by verifyEvidenceSlice', async () => {
    const contract = acceptedContract()
    const trail = await buildMixedV5Trail(contract)

    expect(classifyStoredEvent(trail[2]).kind).toBe('v5')
    expect(trail[2].agreement_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(trail[2].issuer_kind).toBe('counterpart_account')
    expect(trail[2].credential_id).toBe(POST_ACCEPT_GRANT_ID)

    const slice = await verifyEvidenceSlice(trail, {
      startsAtChainStart: true,
      tailComplete: true,
      acceptance: 'unknown',
      projected: true,
      acceptedAgreementHash: trail[0].agreement_hash,
      legacyAgreementHash: trail[0].agreement_hash,
    })
    expect(slice.overall).toBe('verified')
    expect(slice.rows.every(r => r.kind === 'v5' && r.hash === 'match' && r.link === 'linked' && r.agreement === 'match')).toBe(true)
  })
})

describe('Row 12 R12-1 — counterpart read envelope & offline receipt verification', () => {
  it('shapes a mixed owner+counterpart v5 trail and passes scripts/verify-receipt.mjs with 0 failures', async () => {
    const contract = acceptedContract()
    const trail = await buildMixedV5Trail(contract)
    const rpcResult = {
      status: 'ok',
      authorized_at: '2026-12-05T10:15:00.000Z',
      contract,
      events: trail,
      read_boundary: {
        truncated: false,
        cap_events: 500,
        acceptance_count: 1,
        acceptance_anchor: { in_prefix: true },
      },
    }

    const shaped = await shapeCounterpartRead(rpcResult)
    expect(shaped.events.map(e => e.stored_format)).toEqual(['v5', 'v5', 'v5'])
    expect(shaped.receipt.source).toEqual(COUNTERPART_READ_SOURCE)
    expect(shaped.receipt.acts[2].idempotency_key).toBeUndefined()

    const encoded = encodeCounterpartRead(shaped)
    expect(encoded.over).toBe(false)
    expect(encoded.bytes).toBeLessThan(MAX_RESPONSE_BYTES)

    // Verify the emitted receipt offline through the standalone verifier CLI.
    const dir = mkdtempSync(path.join(tmpdir(), 'tf-r12-receipt-'))
    try {
      const receiptPath = path.join(dir, 'receipt.json')
      writeFileSync(receiptPath, JSON.stringify(shaped.receipt, null, 2), 'utf8')
      const out = execFileSync('node', ['scripts/verify-receipt.mjs', receiptPath], { encoding: 'utf8' })
      expect(out).toContain('0 failed checks')
      expect(out).toContain('RECEIPT VERIFIED')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('applies acceptanceOverride when acceptance_count > 1 or acceptance lies outside prefix', async () => {
    const contract = acceptedContract()
    const trail = await buildMixedV5Trail(contract)
    const multi = await shapeCounterpartRead({
      authorized_at: '2026-12-05T10:15:00.000Z',
      contract,
      events: trail,
      read_boundary: { truncated: false, cap_events: 500, acceptance_count: 2 },
    })
    expect(multi.receipt.agreement.accepted_status).toBe('multiple_acceptances')

    const outside = await shapeCounterpartRead({
      authorized_at: '2026-12-05T10:15:00.000Z',
      contract,
      events: trail,
      read_boundary: { truncated: true, cap_events: 1, acceptance_count: 1, acceptance_anchor: { in_prefix: false } },
    })
    expect(outside.receipt.agreement.accepted_status).toBe('outside_read_prefix')
  })
})

describe('Row 12 R12-1 — v1 & v2 guest provenance labels on post-accept counterpart_account v5 rows', () => {
  it('classifies post-accept counterpart v5 rows honestly in v1 (role=counterpart_account, no verified_account) and v2 (no trust_model)', async () => {
    const contract = acceptedContract()
    const trail = await buildMixedV5Trail(contract)
    const [acceptRow, _ownerRow, cpRow] = trail

    // Helper classifications
    expect(isCounterpartAccountRow(cpRow.actor_id, contract, 'counterpart_account', cpRow)).toBe(true)
    expect(isVerifiedCounterpartAcceptance(acceptRow, contract)).toBe(true)
    expect(isVerifiedCounterpartAcceptance(cpRow, contract)).toBe(false)
    expect(recordedIdClass(cpRow.actor_id, contract)).toBe('matches_contract_counterpart_account_id')

    // v1 wire: acceptance carries verified_account: true; post-accept counterpart row carries role=counterpart_account without verified_account.
    const v1Events = await shapeGuestEventsV1(trail, contract)
    expect(v1Events[0].actor.role).toBe('counterpart_account')
    expect(v1Events[0].actor.verified_account).toBe(true)
    expect(v1Events[1].actor.role).toBe('earner')
    expect(v1Events[2].actor.role).toBe('counterpart_account')
    expect(v1Events[2].actor.verified_account).toBeUndefined()

    // v2 wire: drops trust_model, surfaces actor.recorded_id_class, recorded_credential, 12-input v5 canonical, strict server overall verified.
    const { body: v2 } = await guestResponse(trail, contract, { version: 2, maxEvents: 500, count: trail.length })
    expect(v2.events[2].integrity.trust_model).toBeUndefined()
    expect(v2.events[2].actor.recorded_id_class).toBe('matches_contract_counterpart_account_id')
    expect(v2.events[2].actor.attribution).toBe('as_recorded_not_verified')
    expect(v2.events[2].provenance).toEqual({ writer: 'unknown', basis: 'none_recorded' })
    expect(v2.events[2].recorded_credential).toBe('entry_agent_grant')
    expect(v2.events[2].canonical.issuer_kind).toBe('counterpart_account')
    expect(v2.events[2].canonical.credential_id).toBe(POST_ACCEPT_GRANT_ID)
    expect(v2.strict_verification.server.overall).toBe('verified')
    expect(v2.chain.verified).toBe(true)

    // Spoofed _actor_role='counterpart_account' on a legacy v4 row fails closed to role='unknown'.
    const spoofed = describeActor('someone-else', contract, 'counterpart_account', {
      ...cpRow,
      actor_id: 'someone-else',
      hash_version: 4,
      issuer_kind: null,
    })
    expect(spoofed.role).toBe('unknown')
    expect(spoofed.verified_account).toBeUndefined()
  })
})
