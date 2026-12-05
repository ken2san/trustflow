// supabase/functions/_shared/delegatedEvent.ts
//
// Builds a delegated v5 proposal for append_delegated_event (row 4b,
// docs/plans/row4-owner-append.md §4b). Pure apart from hashing.
//
// ONE FINAL RECORDED TREE
// The payload is parsed once (JSON.parse: an ordinary duplicate key is last-key
// -wins), checked against the delegated domain, stripped of every top-level
// `_` key the caller sent, given the four server fields, checked again, and
// then that one object is hashed, sent and stored. The database never rewrites
// it; it verifies the reserved fields under its lock instead.
//
// RESERVED FIELDS: EDGE PREDICTS, THE DATABASE PROVES
// Edge cannot see the resolver's answer before it hashes, so it builds what a
// successful delegated append must record: the owner acting as 'earner', the
// role the pre-read `performed_by` gives, and grant possession. The RPC checks
// the exact key set and every value against the locked grant and contract.

import { assuranceForRecord, grantAssurance, legacyAuthMethod } from './authAssurance.ts'
import {
  GENESIS_HASH, SNAPSHOT_VERSION, buildAgreementSnapshot, deriveAgreementHash, deriveDodHash,
  isSupportedSnapshotVersion, payloadHash, sha256Hex,
} from './eventCanonical.ts'
import { buildEventCanonicalV5, V5_HASH_VERSION } from './eventCanonicalV5.ts'
import { ACCEPTANCE_TYPE, PRE_ACCEPTANCE_STATES, acceptanceFacts, roleInAgreement } from './eventRecord.ts'
import { shownTermsDigest } from './shownTerms.ts'

/** The types a delegated owner grant may write in row 4; the resolver enforces the same list. */
export const DELEGATED_TYPES: ReadonlySet<string> = new Set([
  'performance.asserted', 'performance.accepted', 'performance.rejected',
  'payment.reported', 'payment.acknowledged', 'payment.disputed',
])

/**
 * The delegated payload domain: strings, safe integers, booleans, null, and
 * plain arrays and objects of these. Floats and unsafe integers are refused,
 * and so are `\u0000` and lone surrogates, which jsonb rejects or would store
 * differently from what was hashed.
 */
export function inDelegatedDomain(value: unknown): boolean {
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isSafeInteger(value)
  if (typeof value === 'string') {
    if (value.includes('\u0000')) return false
    // A lone surrogate is a high not followed by a low, or a low not preceded by a high.
    return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)
  }
  if (Array.isArray(value)) return value.every(inDelegatedDomain)
  if (typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.entries(value as Record<string, unknown>)
      .every(([k, v]) => inDelegatedDomain(k) && inDelegatedDomain(v))
  }
  return false
}

export type PerformedBy = 'creator' | 'counterparty'

/** The four server fields a delegated row must carry, for a given performed_by. */
export function expectedReservedFields(performedBy: PerformedBy): Record<string, unknown> {
  return {
    _actor_role: 'earner',
    _role_in_agreement: roleInAgreement('earner', performedBy),
    _auth_method: legacyAuthMethod(grantAssurance()),
    _authentication: assuranceForRecord(grantAssurance()),
  }
}

/**
 * The final recorded tree, or null when the client payload or the result is
 * outside the domain. `clientPayload` is the already-parsed request value.
 */
export function finalRecordedTree(clientPayload: unknown, performedBy: PerformedBy): Record<string, unknown> | null {
  const client = clientPayload ?? {}
  if (typeof client !== 'object' || Array.isArray(client) || !inDelegatedDomain(client)) return null
  const partyAsserted = Object.fromEntries(
    Object.entries(client as Record<string, unknown>).filter(([key]) => !key.startsWith('_')))
  const tree = { ...partyAsserted, ...expectedReservedFields(performedBy) }
  return inDelegatedDomain(tree) ? tree : null
}

export interface DelegatedProposal {
  /** p_event: exactly the keys append_delegated_event accepts. */
  event: {
    id: string, type: string, contract_id: string, actor_id: string, dod_hash: string, created_at: string,
    prev_event_hash: string, payload: Record<string, unknown>, payload_hash: string,
    agreement_hash: string | null, event_hash: string, idempotency_key: string | null,
  }
  /** p_hashed_inputs: what the inner digests were taken over, for SQL to compare. */
  hashedInputs: { dod: unknown, agreement: unknown }
  performedBy: PerformedBy
}

/**
 * Build one delegated v5 proposal from a pre-read contract. `acceptedVersion`
 * is null for a pre-acceptance deal (explicit null agreement evidence) and the
 * accepted snapshot version otherwise.
 */
export async function buildDelegatedEventV5(input: {
  type: string
  contract: Record<string, unknown>
  ownerId: string
  credentialId: string
  issuerKind: 'owner_account'
  tree: Record<string, unknown>
  prevEventHash: string | null
  idempotencyKey: string | null
  acceptedVersion: number | null
  now?: () => Date
}): Promise<DelegatedProposal> {
  const contract = input.contract
  const performedBy = contract.performed_by === 'counterparty' ? 'counterparty' : 'creator'
  const preAcceptance = PRE_ACCEPTANCE_STATES.has(String(contract.state ?? ''))
  const dod = contract.dod ?? []
  const agreement = preAcceptance ? null : buildAgreementSnapshot(contract, input.acceptedVersion ?? NaN)
  const [dodHash, agreementHash, substanceHash] = await Promise.all([
    deriveDodHash(dod),
    preAcceptance ? Promise.resolve(null) : deriveAgreementHash(contract, input.acceptedVersion ?? NaN),
    payloadHash(input.tree),
  ])
  const prev = input.prevEventHash ?? GENESIS_HASH
  const createdAt = (input.now ?? (() => new Date()))().toISOString()
  const id = crypto.randomUUID()
  const built = buildEventCanonicalV5({
    hash_version: V5_HASH_VERSION, id, type: input.type, contract_id: String(contract.id),
    actor_id: input.ownerId, dod_hash: dodHash, created_at: createdAt, prev_event_hash: prev,
    payload_hash: substanceHash, agreement_hash: agreementHash,
    credential_id: input.credentialId, issuer_kind: input.issuerKind,
  })
  if (!built.ok) throw new Error(`delegated v5 proposal invalid at ${built.field}: ${built.reason}`)
  return {
    event: {
      id, type: input.type, contract_id: String(contract.id), actor_id: input.ownerId, dod_hash: dodHash,
      created_at: createdAt, prev_event_hash: prev, payload: input.tree, payload_hash: substanceHash,
      agreement_hash: agreementHash, event_hash: await sha256Hex(built.canonical),
      idempotency_key: input.idempotencyKey,
    },
    hashedInputs: { dod, agreement },
    performedBy,
  }
}

// ── Row 11 (R11-1): the counterpart acceptance, as the writer will build it ──
//
// Shape only. Nothing here writes, and no route calls it yet: it defines the
// v5 acceptance a counterpart agent credential produces, so every reader can be
// taught and tested against it BEFORE any writer exists (Decisions.md
// 2026-12-04, D5). The SQL writer of R11-3 must rebuild exactly this tree from
// locked rows (.ada/row11-accept-delegated-outline.sql §4e); the TS↔SQL vectors
// pin that.
//
// Everything identifying is server-derived: the actor is the issuer's account
// UUID, the recorded identity is that account's confirmed email, the shown
// terms check is the server's own v2 comparison. The only caller-asserted field
// is the optional display name.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** The recorded payload of a counterpart-account acceptance. */
export function counterpartAcceptancePayload(input: {
  contract: Record<string, unknown>
  issuerEmail: string
  counterpartyName: string | null
  shownTermsDigest: string
}): Record<string, unknown> {
  const performedBy = input.contract.performed_by === 'counterparty' ? 'counterparty' : 'creator'
  const email = normalizedAccountEmail(input.issuerEmail)
  if (email === null) throw new Error('counterpart acceptance needs a non-blank verified account email')
  if (!validCounterpartyName(input.counterpartyName)) {
    throw new Error('counterparty name must be null or 1..200 code points with no NUL or lone surrogate')
  }
  if (typeof input.shownTermsDigest !== 'string' || !/^[0-9a-f]{64}$/.test(input.shownTermsDigest)) {
    throw new Error('counterpart acceptance needs the server-computed v2 shown-terms digest')
  }
  return {
    counterparty_name: input.counterpartyName,
    counterparty_email: email,
    dod_items: input.contract.dod ?? [],
    _actor_role: 'counterpart_account',
    _role_in_agreement: roleInAgreement('counterpart_account', performedBy),
    _auth_method: legacyAuthMethod(grantAssurance()),
    _authentication: assuranceForRecord(grantAssurance()),
    ...acceptanceFacts(
      { ...input.contract, hirer_email: email },
      // Built by the server from its own v2 comparison, never copied from input.
      { presented: true, verified: true, version: 2, digest: input.shownTermsDigest },
      { identityVerified: true },
    ),
  }
}

/**
 * THE frozen email normalization, one rule for TS and SQL (Codex T283
 * finding 3): strip ASCII whitespace (space, \t \n \v \f \r) at both ends
 * and lowercase ASCII A–Z only. Non-ASCII characters, including Unicode
 * whitespace such as U+00A0, are kept as they are: JS `.trim()` /
 * `.toLowerCase()` and PostgreSQL `btrim` / `lower` disagree on them, so
 * neither is used. SQL: lower(btrim(x, E' \t\n\x0b\f\r') collate "C"): U+000B
 * must be written \x0b there, because PostgreSQL has no \v escape and would
 * read a literal 'v' (Codex T284 finding 1). JS `\v` below is U+000B.
 * Null when the result is empty.
 */
export function normalizedAccountEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null
  const out = email.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '').replace(/[A-Z]/g, c => c.toLowerCase())
  return out === '' ? null : out
}

/**
 * THE frozen display-name rule: null, or a string of 1..200 Unicode code
 * points (JS `[...s].length`, SQL `char_length`), with no NUL and no lone
 * surrogate. Never trimmed, case-changed or sliced: an over-long name is
 * refused, because UTF-16 slicing and a character-count limit cut differently.
 */
export function validCounterpartyName(name: unknown): boolean {
  if (name === null) return true
  if (typeof name !== 'string' || name.includes('\u0000')) return false
  if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(name)) return false
  const points = [...name].length
  return points >= 1 && points <= 200
}

/** One v5 counterpart acceptance row (proposal shape), with every hash. */
export async function buildCounterpartAcceptanceV5(input: {
  contract: Record<string, unknown>
  issuerId: string
  issuerEmail: string
  credentialId: string
  /** Already normalized by the caller; refused here, never repaired. */
  counterpartyName: string | null
  prevEventHash: string | null
  now?: () => Date
  id?: string
}): Promise<DelegatedProposal['event'] & { hash_version: number, credential_id: string, issuer_kind: string }> {
  if (!UUID_RE.test(input.issuerId) || !UUID_RE.test(input.credentialId)) {
    throw new Error('counterpart acceptance needs a lowercase UUID issuer and credential')
  }
  if (input.issuerId === input.contract.earner_user_id) {
    throw new Error('the owner cannot accept as the counterpart')
  }
  const contract = input.contract
  const shownDigest = await shownTermsDigest(contract, 2)
  if (shownDigest === null) throw new Error('shown terms v2 is unavailable in this build')
  const payload = counterpartAcceptancePayload({
    contract, issuerEmail: input.issuerEmail, counterpartyName: input.counterpartyName, shownTermsDigest: shownDigest,
  })
  const [dodHash, agreementHash, substanceHash] = await Promise.all([
    deriveDodHash(contract.dod ?? []),
    deriveAgreementHash(contract, SNAPSHOT_VERSION),
    payloadHash(payload),
  ])
  const prev = input.prevEventHash ?? GENESIS_HASH
  const createdAt = (input.now ?? (() => new Date()))().toISOString()
  const id = input.id ?? crypto.randomUUID()
  const built = buildEventCanonicalV5({
    hash_version: V5_HASH_VERSION, id, type: ACCEPTANCE_TYPE, contract_id: String(contract.id),
    actor_id: input.issuerId, dod_hash: dodHash, created_at: createdAt, prev_event_hash: prev,
    payload_hash: substanceHash, agreement_hash: agreementHash,
    credential_id: input.credentialId, issuer_kind: 'counterpart_account',
  })
  if (!built.ok) throw new Error(`counterpart acceptance invalid at ${built.field}: ${built.reason}`)
  return {
    id, type: ACCEPTANCE_TYPE, contract_id: String(contract.id), actor_id: input.issuerId, dod_hash: dodHash,
    created_at: createdAt, prev_event_hash: prev, payload, payload_hash: substanceHash,
    agreement_hash: agreementHash, event_hash: await sha256Hex(built.canonical),
    idempotency_key: `acceptance:${String(contract.id)}`,
    hash_version: V5_HASH_VERSION, credential_id: input.credentialId, issuer_kind: 'counterpart_account',
  }
}

// ── Row 12 (R12-1): post-accept counterpart delegated append proposal ───────
//
// Pure canonical builder for post-acceptance counterpart-account assertions
// (performance.* and payment.*). Mirrors the owner delegated append builder
// above, with two stricter invariants frozen in Decisions.md (2026-12-05
// OD-1..OD-3):
//   - strictly post-acceptance (never PRE_ACCEPTANCE_STATES, always non-null
//     acceptedVersion and agreement_hash);
//   - actor_id must equal contract.counterpart_account_id and never the owner;
//   - _actor_role is 'counterpart_account' and _claimed_identity_verified is
//     never set on non-acceptance rows (acceptance-only per Codex T283/T284).

/** The four server fields a post-accept counterpart delegated row must carry. */
export function expectedCounterpartReservedFields(performedBy: PerformedBy): Record<string, unknown> {
  return {
    _actor_role: 'counterpart_account',
    _role_in_agreement: roleInAgreement('counterpart_account', performedBy),
    _auth_method: legacyAuthMethod(grantAssurance()),
    _authentication: assuranceForRecord(grantAssurance()),
  }
}

/**
 * The final recorded tree for a counterpart delegated append, or null when the
 * client payload or result is outside the delegated domain. Strips all caller
 * `_`-prefixed keys before applying the four server-derived fields.
 */
export function finalCounterpartRecordedTree(
  clientPayload: unknown,
  performedBy: PerformedBy,
): Record<string, unknown> | null {
  const client = clientPayload ?? {}
  if (typeof client !== 'object' || Array.isArray(client) || !inDelegatedDomain(client)) return null
  const partyAsserted = Object.fromEntries(
    Object.entries(client as Record<string, unknown>).filter(([key]) => !key.startsWith('_')))
  const tree = { ...partyAsserted, ...expectedCounterpartReservedFields(performedBy) }
  return inDelegatedDomain(tree) ? tree : null
}

/**
 * Build one post-accept counterpart delegated v5 proposal from a pre-read
 * contract. Enforces positive post-acceptance evidence (non-empty non-pre-accept
 * state, consumed invite timestamp, bound counterpart_account_id !== owner,
 * supported accepted snapshot version) and derives the sanitized recorded tree
 * internally from `clientPayload` + server-derived `performedBy` so caller
 * `_`-prefixed fields can never bypass reserved-field stripping.
 */
export async function buildDelegatedCounterpartEventV5(input: {
  type: string
  contract: Record<string, unknown>
  issuerId: string
  credentialId: string
  clientPayload: unknown
  prevEventHash: string | null
  idempotencyKey: string | null
  acceptedVersion: number
  now?: () => Date
  id?: string
}): Promise<DelegatedProposal> {
  if (!DELEGATED_TYPES.has(input.type)) {
    throw new Error(`counterpart delegated append refuses event type: ${input.type}`)
  }
  if (!UUID_RE.test(input.issuerId) || !UUID_RE.test(input.credentialId)) {
    throw new Error('counterpart delegated append needs a lowercase UUID issuer and credential')
  }
  const contract = input.contract
  if (typeof contract.state !== 'string' || contract.state.trim().length === 0
      || PRE_ACCEPTANCE_STATES.has(contract.state)) {
    throw new Error('counterpart delegated append requires a post-acceptance contract state')
  }
  if (typeof contract.invite_token_used_at !== 'string' || contract.invite_token_used_at.trim().length === 0
      || !Number.isFinite(Date.parse(contract.invite_token_used_at))) {
    throw new Error('counterpart delegated append requires a consumed invitation timestamp')
  }
  if (typeof contract.counterpart_account_id !== 'string' || input.issuerId !== contract.counterpart_account_id) {
    throw new Error('counterpart delegated append requires issuer matching contract.counterpart_account_id')
  }
  if (input.issuerId === contract.earner_user_id) {
    throw new Error('the owner cannot append as the counterpart')
  }
  if (typeof input.acceptedVersion !== 'number' || !Number.isSafeInteger(input.acceptedVersion)
      || !isSupportedSnapshotVersion(input.acceptedVersion)) {
    throw new Error('counterpart delegated append requires a supported accepted snapshot version')
  }

  const performedBy: PerformedBy = contract.performed_by === 'counterparty' ? 'counterparty' : 'creator'
  const tree = finalCounterpartRecordedTree(input.clientPayload, performedBy)
  if (tree === null) {
    throw new Error('counterpart delegated append payload is outside the delegated domain')
  }
  const dod = contract.dod ?? []
  const agreement = buildAgreementSnapshot(contract, input.acceptedVersion)
  const [dodHash, agreementHash, substanceHash] = await Promise.all([
    deriveDodHash(dod),
    deriveAgreementHash(contract, input.acceptedVersion),
    payloadHash(tree),
  ])
  const prev = input.prevEventHash ?? GENESIS_HASH
  const createdAt = (input.now ?? (() => new Date()))().toISOString()
  const id = input.id ?? crypto.randomUUID()
  const built = buildEventCanonicalV5({
    hash_version: V5_HASH_VERSION, id, type: input.type, contract_id: String(contract.id),
    actor_id: input.issuerId, dod_hash: dodHash, created_at: createdAt, prev_event_hash: prev,
    payload_hash: substanceHash, agreement_hash: agreementHash,
    credential_id: input.credentialId, issuer_kind: 'counterpart_account',
  })
  if (!built.ok) throw new Error(`counterpart delegated v5 proposal invalid at ${built.field}: ${built.reason}`)
  return {
    event: {
      id, type: input.type, contract_id: String(contract.id), actor_id: input.issuerId, dod_hash: dodHash,
      created_at: createdAt, prev_event_hash: prev, payload: tree, payload_hash: substanceHash,
      agreement_hash: agreementHash, event_hash: await sha256Hex(built.canonical),
      idempotency_key: input.idempotencyKey,
    },
    hashedInputs: { dod, agreement },
    performedBy,
  }
}
