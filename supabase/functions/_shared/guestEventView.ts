// supabase/functions/_shared/guestEventView.ts
//
// What a guest Hirer is shown of their own evidence trail, and what they are
// given in order to check it themselves.
//
// WHY THIS IS A MODULE AND NOT A CLOSURE
// The shaping used to live inside guest-contract-events' request handler, where
// nothing could test it offline. Two of this project's three recurring bug
// classes were exactly that: a rule nobody could exercise outside a live
// request, and a projection that was checked only by the thing producing it.
// The allowlist decides what leaves the server, so it is the last code that
// should be unreachable from a test.
//
// THE ASYMMETRY THIS CLOSES, AND THE ONE IT DOES NOT
// The owner can export a receipt and recompute every event_hash from it
// offline. The guest could not: the response carried event_hash and
// prev_event_hash — the digests — but not three of the nine inputs those
// digests are taken over, so recomputation was impossible and the guest had
// nothing to do but believe the server's own `hash_valid`. CANONICAL_INPUTS
// below is derived from the canonical itself, so the set cannot drift from what
// is actually hashed.
//
// What it does NOT close: payload_hash is one digest over the WHOLE payload,
// and what the guest is shown is an allowlisted projection of that payload. So
// the guest can now verify authorship, ordering, timing and that the terms were
// bound — and still cannot verify that the text they are shown is the text that
// was committed to. That needs a per-claim commitment, which is a canonical
// change, not a read-path change. Saying so is this module's job; pretending
// otherwise would be the same overclaim as `integrity_status: VERIFIED`.

import {
  type CanonicalEvent, GENESIS_HASH, bindsWholeAgreement, buildAgreementSnapshot, canonicalVersionOf,
  eventCanonical, isSupportedHashVersion, isSupportedSnapshotVersion, payloadHash, sha256Hex, stableStringify,
} from './eventCanonical.ts'
import {
  type SliceResult, type StoredEventKind, classifyStoredEvent, fromV5Transport, verifyEvidenceSlice,
} from './eventVerifyV5.ts'

/**
 * Every input the v4 canonical is computed over, named as the stored row names
 * it. `prev_hash` in the canonical string is `prev_event_hash` on the row.
 *
 * This list is asserted against `eventCanonical` by the tests rather than
 * merely written down, so adding a field to the canonical without exposing it
 * fails rather than silently taking verifiability away again.
 */
export const CANONICAL_INPUTS = [
  'id', 'type', 'contract_id', 'actor_id', 'dod_hash', 'created_at',
  'prev_event_hash', 'payload_hash', 'agreement_hash', 'hash_version',
] as const

/** Payload keys a guest may see, per event type. Everything else is dropped.
 *
 * An allowlist rather than a denylist: payloads are free-form jsonb written
 * over two trust models, so the set of keys that could appear is open-ended and
 * a denylist would silently leak whatever gets added next. Notable exclusions:
 *   _actor_role      — internal; surfaced as actor.role instead
 *   _authentication  — the server's report of how the OTHER party got in
 *   user_agent       — the accepting browser's UA, recorded by legacy consent rows
 *
 * Nothing underscore-prefixed is ever allowlisted. That is checked by a test
 * rather than left to whoever edits this table next.
 */
export const PAYLOAD_ALLOWLIST: Record<string, string[]> = {
  'contract.initiated':    ['step', 'title', 'budgetPoints'],
  'contract.accepted':     ['step'],
  'performance.asserted':  ['step', 'note'],
  // 'note' is here for the same reason it is on performance.asserted: the
  // receiver writes it, and a party who cannot read back their own statement
  // has no way to tell whether the record says what they said.
  'performance.accepted':  ['step', 'note'],
  'performance.rejected':  ['step', 'reason'],
  // Retired names, kept so historical rows still render their detail.
  'work.submitted':        ['step'],
  'work.approved':         ['step'],
  'work.rejected':         ['step', 'reason'],
  'contract.cancelled':    ['reason'],
  'contract.completed':    [],
  'dod.consent_recorded':  ['counterparty_name', 'counterparty_email', 'dod_items'],
  'dispute.opened':        ['reason'],
  'rating.submitted':      ['rating'],
  // The owner replaced this guest's access credential. Nothing is allowlisted
  // because nothing was asserted — the type is the entire statement — but it
  // must appear in the trail rather than be filtered out of it: it is how a
  // reader knows the events after it may not be the same person as the ones
  // before, and the guest is the party most entitled to see that.
  'access.reissued':       [],
  // A party's claim about payment sent/received/disputed outside TrustFlow.
  'payment.reported':      ['note'],
  'payment.acknowledged':  ['note'],
  'payment.disputed':      ['note'],
}

export function filterPayload(type: string, payload: unknown): Record<string, unknown> {
  const allowed = PAYLOAD_ALLOWLIST[type]
  // An unknown type gets an empty payload rather than a pass-through: a type
  // this function has not been taught about is one whose payload shape nobody
  // has reviewed.
  if (!allowed || typeof payload !== 'object' || payload === null) return {}
  const source = payload as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of allowed) {
    // Defence in depth: the loop reads only allowlisted keys, and an
    // underscore-prefixed one could still be added to the table by hand.
    if (key.startsWith('_')) continue
    if (key in source) out[key] = source[key]
  }
  return out
}

/**
 * The inputs to one event's hash, as a self-contained block.
 *
 * Deliberately redundant with the fields beside it in the response. A
 * verification block that depends on reading values out of three other places
 * in a nested document is one nobody will implement correctly, and this is the
 * same ten-field shape `scripts/verify-receipt.mjs` already requires — so a
 * guest's own export can be checked by the same verifier the owner uses,
 * rather than by a second implementation that can drift from it.
 *
 * `contract_id` is passed in rather than read from the row because the token,
 * not the row, is what resolved the contract. Nothing here comes from a request.
 */
export function canonicalInputsOf(
  row: Record<string, unknown>,
  contractId: string,
): Record<string, unknown> {
  return {
    id:              row.id ?? null,
    type:            row.type ?? null,
    contract_id:     contractId,
    actor_id:        row.actor_id ?? null,
    dod_hash:        row.dod_hash ?? null,
    created_at:      row.created_at ?? null,
    prev_event_hash: row.prev_event_hash ?? null,
    payload_hash:    row.payload_hash ?? null,
    agreement_hash:  row.agreement_hash ?? null,
    hash_version:    row.hash_version ?? canonicalVersionOf(row as never),
  }
}

/** Which canonical inputs a shaped block is missing. Empty means recomputable. */
export function missingCanonicalInputs(block: Record<string, unknown> | null): string[] {
  if (!block) return [...CANONICAL_INPUTS]
  return CANONICAL_INPUTS.filter(k => !(k in block))
}

/**
 * Recompute one event's hash from a canonical block alone.
 *
 * Exported so the guest path and the tests use the same code the writers use,
 * and so a test can prove the block is sufficient by never consulting anything
 * outside it.
 */
export function recomputeFromCanonicalBlock(
  block: Record<string, unknown>,
): Promise<string> | null {
  const version = (block.hash_version as number | null)
    ?? canonicalVersionOf(block as never)
  // `null` means "this build cannot verify this row", which is a different
  // answer from "it does not match" and must not be collapsed into it. The
  // guest trail reads it as unknown rather than failing the whole response:
  // one row written by a future build must not make a counterparty's record
  // unreadable, and it must not be reported as verified either.
  if (!isSupportedHashVersion(version)) return null
  return sha256Hex(eventCanonical(block as unknown as CanonicalEvent, version))
}

/**
 * What a guest can and cannot establish from what they were given. Carried in
 * the response for the same reason the receipt carries it: an agent acting for
 * a counterparty has no document to consult.
 */
export function guestVerificationNotes(): Record<string, unknown> {
  return {
    canonical_definition: 'supabase/functions/_shared/eventCanonical.ts',
    recompute: 'sha256 over the canonical string built from each act\'s '
      + '`canonical` block, under that block\'s own hash_version',
    chain: `each act\'s prev_event_hash must equal the previous act\'s event_hash; the first is ${GENESIS_HASH}`,
    independently_verifiable: [
      'that each act\'s authorship, timing, ordering and terms-pin are unaltered',
      'that the chain has no gap, reorder or removal between the acts shown',
      'that every act was bound to the same agreement_hash',
    ],
    not_verifiable_here: [
      'That the statement text shown matches what was committed to. One '
        + 'payload_hash covers the whole payload and this response carries an '
        + 'allowlisted projection of it, so the digest cannot be reproduced from '
        + 'what is shown. The hashes prove the record was not altered; they do '
        + 'not prove this projection is the whole of it.',
      'The identity of either party. This credential is a transferable bearer '
        + 'capability and the accepting address is self-claimed.',
      'That the work was performed or that any payment moved.',
      'That TrustFlow showed both parties the same history. Comparing this '
        + 'response against the other party\'s export is the only check.',
    ],
  }
}

/**
 * The same notes without the claims the version above makes and cannot back:
 * that authorship and timing are "unaltered", that every act shares one
 * agreement_hash (not true below v4), and that "the hashes prove the record was
 * not altered" (a privileged operator can rewrite rows and recompute the chain).
 * A hash that recomputes shows the recorded fields agree with it, nothing more.
 *
 * Used by the counterparty document now; the function switches to it with
 * response version 2.
 */
export function guestVerificationNotesV2(): Record<string, unknown> {
  return {
    canonical_definition: 'supabase/functions/_shared/eventCanonical.ts',
    recompute: 'sha256 over the canonical string built from each act\'s '
      + '`canonical` block, under that block\'s own hash_version',
    chain: `each act\'s prev_event_hash must equal the previous act\'s event_hash; the first is ${GENESIS_HASH}`,
    independently_verifiable: [
      'Whether each act\'s event_hash recomputes from the canonical fields given '
        + 'for its supported format. Those fields include actor_id and created_at '
        + 'as recorded in the row. An act whose format is not supported, or whose '
        + 'canonical block is incomplete, cannot be checked.',
      'Whether each prev_event_hash equals the event_hash of the act before it, '
        + 'among the acts returned.',
      'For each act in supported format 4: which recorded agreement_hash its '
        + 'event_hash covers. That value may be null. Formats 1 to 3 cover the '
        + 'recorded dod_hash instead. Whether a digest matches the terms or '
        + 'criteria shown is a separate comparison.',
    ],
    not_verifiable_here: [
      'Who wrote any act. actor_id is the value recorded in the row; no field '
        + 'in this response establishes who actually acted.',
      'When any act was actually written. created_at is the time recorded in '
        + 'the row, not an independently verified time.',
      'That the record was never rewritten. A hash that recomputes shows the '
        + 'recorded fields agree with it; an operator with database access could '
        + 'rewrite rows and recompute the chain.',
      'That the statement text shown matches what was committed to. One '
        + 'payload_hash covers the whole payload and this response carries an '
        + 'allowlisted projection of it, so the digest cannot be reproduced from '
        + 'what is shown.',
      'The identity of either party. This credential is a transferable bearer '
        + 'capability and the accepting address is self-claimed.',
      'That the work was performed or that any payment moved.',
      'That TrustFlow showed both parties the same history. Comparing this '
        + 'response against the other party\'s export is the only check.',
    ],
  }
}

/** One shaped event, as far as `chainSummary` needs to understand it. */
export interface ShapedEvent {
  id?: string | null
  integrity: {
    trust_model?: string
    hash_valid?: boolean | null
    chain_linked?: boolean | null
    substance_valid?: boolean | null
    canonical_version?: number | null
    canonical_version_supported?: boolean | null
  }
}

/**
 * What the guest is told about the trail as a whole.
 *
 * EXTRACTED HERE BECAUSE IT WAS WRONG TWICE, in code no test could reach. It
 * lived inline in `guest-contract-events`, where exercising it meant bundling a
 * whole Edge Function, so both mistakes were found by review rather than by a
 * failing test:
 *
 *   1. `hash_valid !== false` counted a row whose version this build cannot
 *      verify — null is not false — towards `verified: true`.
 *   2. The fix for that was put inside `attested.every(...)`, and `attested`
 *      means `trust_model === 'server_attested'`, which means
 *      `hash_version >= 2`. So an unsupported version BELOW 2 —
 *      `hash_version: 0` — was never examined by it. With one good v4 row
 *      present the aggregate said `verified: true` while the same response
 *      listed that row as unsupported.
 *
 * Moving it into a module a unit test can call is the actual remedy; the
 * second fix on its own would have left the next one equally unreachable.
 *
 * `verified` means: at least one row carried server-attested material, EVERY
 * row's canonical version is one this build can compute, and no attested row
 * failed its hash or its chain link. A guest reads that word as "this record
 * holds up" — it must not come to mean "nothing I happened to look at
 * contradicted it".
 */
export function chainSummary(
  events: ShapedEvent[],
  { truncated }: { truncated: boolean },
): Record<string, unknown> {
  const attested = events.filter(e => e.integrity.trust_model === 'server_attested')
  const unsupported = events.filter(e => e.integrity.canonical_version_supported === false)

  return {
    event_count:     events.length,
    server_attested: attested.length,
    client_asserted: events.length - attested.length,
    verified: attested.length > 0
      && unsupported.length === 0
      && attested.every(e => e.integrity.hash_valid !== false && e.integrity.chain_linked !== false),
    // Separate from `verified: false`, which would read as a detected problem.
    // This says the question could not be answered here.
    unsupported_canonical_versions: unsupported.map(
      e => ({ id: e.id ?? null, version: e.integrity.canonical_version ?? null }),
    ),
    truncated,
    // Whether the detail fields are tamper-evident, stated rather than left for
    // a reader to discover. True only when every returned event was written
    // under a canonical that binds its payload; events from before that are
    // covered for authorship and timing but not for substance.
    payload_covered_by_hash: events.length > 0
      && events.every(e => e.integrity.substance_valid !== null),
  }
}

// ── v5 guest reader (row 3 step 3B-core, Task 190) ──────────────────────────
//
// Additive. Nothing above changes, so the legacy wire stays byte-identical.
// The endpoint, UI and export adopt these once the authority columns are
// verified on the target and the response version is decided (3B-wire).

/** The v4 inputs plus the authority pair a v5 event hash is taken over. */
export const CANONICAL_INPUTS_V5 = [...CANONICAL_INPUTS, 'credential_id', 'issuer_kind'] as const

function ownData(row: object, key: string): { present: boolean, value: unknown } {
  let desc: PropertyDescriptor | undefined
  try { desc = Object.getOwnPropertyDescriptor(row, key) } catch { return { present: false, value: undefined } }
  if (desc === undefined || !('value' in desc) || desc.value === undefined) return { present: false, value: undefined }
  return { present: true, value: desc.value }
}

export interface GuestBlock {
  kind: StoredEventKind['kind']
  block: Record<string, unknown>
  /** Inputs a recomputation would need and the block does not carry. */
  missing: string[]
}

/**
 * The canonical block a guest is given for one stored row, chosen by the RAW
 * row's classification — before any shaping can lose a field.
 *
 *   legacy                      the existing `canonicalInputsOf`, unchanged
 *   v5 / invalid / unsupported  an exact own-property projection of the v5
 *                               inputs: nothing synthesized as null, no
 *                               version inferred. An authority-bearing row is
 *                               therefore never handed out as a recomputable
 *                               legacy block.
 *
 * `contract_id` comes from the token-resolved contract only when the row does
 * not carry one, as today.
 */
export function guestCanonicalBlock(
  row: Record<string, unknown>,
  contractId: string,
  { projected = false }: { projected?: boolean } = {},
): GuestBlock {
  const cls = classifyStoredEvent(row, { projected })
  if (cls.kind === 'legacy') {
    const block = canonicalInputsOf(row, contractId)
    return { kind: cls.kind, block, missing: missingCanonicalInputs(block) }
  }
  const block: Record<string, unknown> = {}
  for (const key of CANONICAL_INPUTS_V5) {
    const f = ownData(row, key)
    if (f.present) block[key] = f.value
  }
  if (!('contract_id' in block)) block.contract_id = contractId
  return { kind: cls.kind, block, missing: CANONICAL_INPUTS_V5.filter(k => !(k in block)) }
}

export type AcceptedAgreementStatus =
  | 'ok' | 'no_acceptance' | 'multiple_acceptances' | 'no_snapshot' | 'malformed_snapshot'
  | 'unsupported_snapshot_version' | 'invalid_snapshot_values' | 'no_recorded_digest' | 'digest_mismatch'

export interface AcceptedAgreement {
  /** The accepted snapshot digest, or null whenever any check below fails. */
  hash: string | null
  status: AcceptedAgreementStatus
  /** Index of the single acceptance row, when there is exactly one. */
  acceptance_index: number | null
}

const isStringOrNull = (v: unknown) => v === null || typeof v === 'string'

/**
 * Value rules per snapshot version, checked BEFORE a digest is accepted (Codex
 * T169): a self-consistently hashed snapshot with a wrong value type is
 * malformed agreement evidence, not an accepted agreement. Values are checked,
 * never normalised, so historical bytes and the nulls the builder could emit
 * stay valid. A supported version without a validator fails closed.
 */
const SNAPSHOT_VALUE_RULES: Record<number, (s: Record<string, unknown>) => boolean> = {
  // buildSnapshotV1's output shape.
  1: s => s.snapshot_version === 1
    && isStringOrNull(s.project_name)
    && Array.isArray(s.dod) && (s.dod as unknown[]).every(item => typeof item === 'string')
    && (s.amount === null || (typeof s.amount === 'number' && Number.isSafeInteger(s.amount)))
    && isStringOrNull(s.currency)
    && (s.deadline === null || (typeof s.deadline === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s.deadline)))
    && (s.performed_by === 'creator' || s.performed_by === 'counterparty')
    && isStringOrNull(s.offered_by),
}

/**
 * The accepted snapshot digest, derived only from a well-formed snapshot of a
 * SUPPORTED version that hashes to the single acceptance event's recorded
 * digest. Everything else is null with a reason, so agreement checks stay
 * indeterminate. Current contract fields are never used. Whether the
 * acceptance row's OWN hash verifies is a separate result (see the slice).
 *
 * `snapshotOf` says where the snapshot comes from: the server reads the stored
 * payload; a guest has only the snapshot the response actually sent.
 */
export async function acceptedAgreementOf(
  rows: readonly Record<string, unknown>[],
  snapshotOf: (acceptance: Record<string, unknown>) => unknown,
): Promise<AcceptedAgreement> {
  const indices = rows.flatMap((r, i) => (r?.type === 'dod.consent_recorded' ? [i] : []))
  if (indices.length === 0) return { hash: null, status: 'no_acceptance', acceptance_index: null }
  if (indices.length > 1) return { hash: null, status: 'multiple_acceptances', acceptance_index: null }
  const index = indices[0]
  const fail = (status: AcceptedAgreementStatus): AcceptedAgreement => ({ hash: null, status, acceptance_index: index })
  const recorded = ownData(rows[index], 'agreement_hash').value
  if (typeof recorded !== 'string' || !/^[0-9a-f]{64}$/.test(recorded)) return fail('no_recorded_digest')
  const snapshot = snapshotOf(rows[index])
  if (snapshot === undefined || snapshot === null) return fail('no_snapshot')
  if (typeof snapshot !== 'object' || Array.isArray(snapshot) || Object.getPrototypeOf(snapshot) !== Object.prototype) {
    return fail('malformed_snapshot')
  }
  const version = ownData(snapshot, 'snapshot_version')
  if (!version.present || !isSupportedSnapshotVersion(version.value)) return fail('unsupported_snapshot_version')
  const expectedKeys = Object.keys(buildAgreementSnapshot({}, version.value as number)).sort()
  if (stableStringify(Object.keys(snapshot).sort()) !== stableStringify(expectedKeys)) return fail('malformed_snapshot')
  const valuesOk = SNAPSHOT_VALUE_RULES[version.value as number]
  if (!valuesOk || !valuesOk(snapshot as Record<string, unknown>)) return fail('invalid_snapshot_values')
  if ((await sha256Hex(stableStringify(snapshot))) !== recorded) return fail('digest_mismatch')
  return { hash: recorded, status: 'ok', acceptance_index: index }
}

/** The server's accepted digest, from the stored acceptance payload. */
export function acceptedAgreementHashOf(rows: readonly Record<string, unknown>[]): Promise<AcceptedAgreement> {
  return acceptedAgreementOf(rows, r => (ownData(r, 'payload').value as Record<string, unknown> | null)?._agreement)
}

export interface GuestTrailVerdicts {
  /** Checked by TrustFlow over the stored rows with their FULL payloads. */
  server: SliceResult
  server_agreement: AcceptedAgreement
  /**
   * What the guest can recompute from the blocks and the snapshot actually
   * sent to it. Never `verified`: the guest does not hold the full payload.
   */
  local: SliceResult
  local_agreement: AcceptedAgreement
  local_cap: 'no_full_payload'
}

/**
 * Two verdicts, never merged.
 *
 *   start         'first_event' only when the read provably began at the
 *                 deal's first event; otherwise 'unknown' (completeness and
 *                 GENESIS links are then indeterminate).
 *   truncated     the row cap cut the tail.
 *   sentSnapshot  the accepted snapshot the response sends the guest; the
 *                 local digest is derived from it alone, never from the server.
 *   projected     the read selected the version and both authority columns.
 *
 * A raw row's invalidity (classification, projection or transport) is carried
 * into BOTH results as a known-invalid row; nothing is reclassified after
 * shaping, nothing falls back to unchecked input, and an absent event_hash is
 * left absent.
 */
export async function guestTrailVerdicts(
  rawRows: readonly Record<string, unknown>[],
  { contractId, truncated, start, sentSnapshot, projected = false }: {
    contractId: string, truncated: boolean, start: 'first_event' | 'unknown', sentSnapshot?: unknown, projected?: boolean,
  },
): Promise<GuestTrailVerdicts> {
  const startsAtChainStart = start === 'first_event'
  const base = { startsAtChainStart, tailComplete: !truncated, acceptance: 'unknown' as const, projected }

  const known: ({ field: string, reason: string } | null)[] = []
  const localRows: unknown[] = []
  for (const raw of rawRows) {
    const { kind, block } = guestCanonicalBlock(raw, contractId, { projected })
    const rawClass = classifyStoredEvent(raw, { projected })
    let failure = rawClass.kind === 'invalid' ? { field: rawClass.field, reason: rawClass.reason } : null
    const hash = ownData(raw, 'event_hash')
    const indicator = ownData(raw, 'canonical_version')
    const transportInput: Record<string, unknown> = { ...block }
    if (hash.present) transportInput.event_hash = hash.value
    if (indicator.present) transportInput.canonical_version = indicator.value
    const copy = fromV5Transport(transportInput)
    if (!copy.ok && !failure) failure = { field: copy.field, reason: `transport: ${copy.reason}` }
    known.push(failure)
    localRows.push(copy.ok ? copy.row : { kind })
  }

  // Descriptors, not a spread: a spread would CALL an accessor on a raw row.
  const withContract = rawRows.map(r => {
    if (ownData(r, 'contract_id').present) return r
    const copy = Object.defineProperties({}, Object.getOwnPropertyDescriptors(r))
    return Object.defineProperty(copy, 'contract_id', { value: contractId, enumerable: true })
  })
  const server_agreement = await acceptedAgreementHashOf(rawRows)
  const server = await verifyEvidenceSlice(withContract, {
    ...base, knownInvalid: known,
    acceptedAgreementHash: server_agreement.hash, legacyAgreementHash: server_agreement.hash,
  })

  const local_agreement = await acceptedAgreementOf(
    localRows.map(r => (r && typeof r === 'object' ? r : {}) as Record<string, unknown>), () => sentSnapshot)
  const local = await verifyEvidenceSlice(localRows, {
    ...base, projected: false, knownInvalid: known,
    acceptedAgreementHash: local_agreement.hash, legacyAgreementHash: local_agreement.hash,
  })
  // The guest never holds the full payload, so its whole-trail claim is capped
  // even where no row's format binds a payload (v1/v2). Failures stay failures.
  if (local.overall === 'verified') local.overall = 'incomplete'

  return { server, server_agreement, local, local_agreement, local_cap: 'no_full_payload' }
}

// ── Guest endpoint v1 shaping (row 3 step 3B-wire, Task 201) ────────────────
//
// Moved VERBATIM out of guest-contract-events/index.ts so the version-1 body
// can be unit-tested: the per-row loop below and describeActor are unchanged
// statements, now under test. The endpoint calls this and serializes exactly
// what it returns, so v1 is byte-identical by construction.

/**
 * Describe who acted, without making the reader look up an opaque id.
 *
 * actor_id is kept: it is part of the hashed canonical, so removing it would
 * make the chain impossible for the guest to re-verify independently, and
 * independent verifiability is the point of the trail. It is an opaque random
 * uuid for the Earner — not an email, a name or a credential — so exposing it
 * to their counterparty costs little next to what redacting it would break.
 */
/**
 * The credential a v5 row records it was written under, as recorded: today only
 * `'entry_agent_grant'`, a delegated write made with an owner-issued agent grant
 * (row 4). Read from the stored `_authentication.credential`, which the writer
 * required to be exactly that before it stored the row; the hash binds it.
 *
 * null for every row that is not v5, and for a v5 row without a non-empty string
 * there. Legacy rows carry their own `_authentication` (an account session, a
 * guest capability), and this field must not start naming those retroactively:
 * it exists for the version-2 response only, beside `provenance`, which stays
 * unchanged (Kenji, 2026-11-24 12:42 ET). Recorded, not verified: it says what
 * the record states, not who acted.
 */
export function recordedCredential(row: Record<string, unknown>): string | null {
  if (row.hash_version !== 5) return null
  const auth = (row.payload as Record<string, unknown> | null | undefined)?._authentication
  if (auth === null || typeof auth !== 'object' || Array.isArray(auth)) return null
  const credential = (auth as Record<string, unknown>).credential
  return typeof credential === 'string' && credential.trim().length > 0 ? credential : null
}

/**
 * A row written by the invited counterparty through its verified account
 * (row 11, Decisions.md 2026-12-04 D3). Every piece must agree, or the row is
 * not recognised and falls through to the legacy answer: a v5 row recorded
 * with `issuer_kind = 'counterpart_account'` and `_actor_role =
 * 'counterpart_account'`, whose actor is the account the deal is bound to and
 * not its owner. Recorded facts, not proof of who acted.
 */
export function isCounterpartAccountRow(
  actorId: string | null,
  contract: Record<string, unknown>,
  actorRole: string | null,
  row: Record<string, unknown> | null,
): boolean {
  return Boolean(row) && row!.hash_version === 5 && row!.issuer_kind === 'counterpart_account'
    && actorRole === 'counterpart_account'
    && typeof actorId === 'string' && actorId.length > 0
    && typeof contract.counterpart_account_id === 'string' && actorId === contract.counterpart_account_id
    && actorId !== contract.earner_user_id
}

/**
 * Whether a stored row is a counterpart-account ACCEPTANCE whose recorded
 * identity may be read as a verified account address (Codex T283 finding 1).
 * Every piece must agree; a lone `_claimed_identity_verified: true` on any
 * other row (legacy, unmatched, owner, malformed) is never enough:
 *   - the acceptance type, recognised by isCounterpartAccountRow (v5,
 *     counterpart issuer kind and actor role, the bound account, not the owner);
 *   - grant provenance: a credential id and `_authentication.credential =
 *     'entry_agent_grant'`;
 *   - a coherent identity: `_claimed_identity` a non-blank string equal to
 *     `counterparty_email`, and the recorded flag a literal true.
 */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function isVerifiedCounterpartAcceptance(
  row: Record<string, unknown> | null | undefined,
  contract: Record<string, unknown>,
): boolean {
  if (!row || row.type !== 'dod.consent_recorded') return false
  const payload = row.payload as Record<string, unknown> | null | undefined
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const actorRole = typeof payload._actor_role === 'string' ? payload._actor_role : null
  const actorId = typeof row.actor_id === 'string' ? row.actor_id : null
  if (!isCounterpartAccountRow(actorId, contract, actorRole, row)) return false
  // The canonical lowercase UUID a grant id is stored as; any other value is
  // malformed grant metadata, not provenance (Codex T284 finding 2).
  if (typeof row.credential_id !== 'string' || !CANONICAL_UUID.test(row.credential_id)) return false
  if (recordedCredential(row) !== 'entry_agent_grant') return false
  const identity = payload._claimed_identity
  return payload._claimed_identity_verified === true
    && typeof identity === 'string' && identity.trim().length > 0
    && identity === payload.counterparty_email
}

export function describeActor(
  actorId: string | null,
  contract: Record<string, unknown>,
  actorRole: string | null,
  // The stored row, for the counterpart-account case (row 11). Optional so a
  // caller that has none keeps the older answers exactly.
  row: Record<string, unknown> | null = null,
) {
  if (!actorId) return { id: null, role: 'unknown', label: 'Unknown' }

  if (actorId === contract.earner_user_id) {
    return {
      id: actorId,
      role: 'earner',
      label: (contract.earner_display_name as string | null) ?? 'The other party',
    }
  }
  if (actorId.startsWith('guest:')) {
    return { id: actorId, role: 'guest_hirer', label: actorId.slice('guest:'.length) }
  }
  if (isCounterpartAccountRow(actorId, contract, actorRole, row)) {
    const recorded = (row?.payload as Record<string, unknown> | null | undefined)?._claimed_identity
    return {
      id: actorId,
      role: 'counterpart_account',
      label: typeof recorded === 'string' && recorded.trim()
        ? recorded
        : (contract.hirer_email as string | null) ?? 'The counterparty',
      // Present, and true, only when the stricter identity classification
      // passes (Codex T284 finding 2). The role alone says who acted, not
      // that the recorded address is a verified one.
      ...(isVerifiedCounterpartAcceptance(row, contract) ? { verified_account: true } : {}),
    }
  }
  // Legacy rows: actor_id was whatever the browser supplied ('user', an email,
  // a display name). It identifies nobody reliably.
  // A recorded 'counterpart_account' that failed the check above is not passed
  // through: the role would read as this guest's own account ("you").
  return {
    id: actorId,
    role: actorRole === 'counterpart_account' ? 'unknown' : (actorRole ?? 'unknown'),
    label: 'Unverified actor',
  }
}

/** Version-1 `events`, exactly as the endpoint has always shaped them. */
// Rows typed as PostgREST hands them to the endpoint (untyped), as before the move.
// deno-lint-ignore no-explicit-any
type StoredRow = Record<string, any>

export async function shapeGuestEventsV1(
  rows: readonly StoredRow[],
  contract: Record<string, unknown> & { id: string },
): Promise<(Record<string, unknown> & ShapedEvent)[]> {
  let expectedPrev = GENESIS_HASH
  const events = []

  for (const row of rows) {
    // Three canonical formats now exist; a row is verified under the one it
    // was written with. Applying the newest to an older row reports an
    // untouched event as tampered with.
    const hashVersion = canonicalVersionOf(row)
    // Built once and both returned to the guest and used here, so what the
    // server checked and what the guest is given to check are by
    // construction the same inputs. If they could differ, the guest's
    // recomputation would be verifying something other than the record.
    const canonical = canonicalInputsOf(row, contract.id)
    const recomputed = await recomputeFromCanonicalBlock(canonical)

    // From v3 the payload is bound into the hash, so the substance of an
    // assertion can be checked as well as its authorship. null rather than
    // false for older rows: TrustFlow never attested their payloads, which is
    // a different statement from the check having failed.
    //
    // `versionSupported` first, because `hashVersion >= 3` would ASSUME the
    // payload semantics of a version this build does not know — Codex's
    // finding 1 again, one line along. An unknown version's payload coverage
    // is unknown, not v3-style.
    const versionSupported = isSupportedHashVersion(hashVersion)
    const substanceValid = versionSupported && hashVersion >= 3 && row.payload_hash
      ? (await payloadHash(row.payload ?? {})) === row.payload_hash
      : null

    const actorRole = (row.payload as Record<string, unknown> | null)?._actor_role as string | null

    events.push({
      id:         row.id,
      type:       row.type,
      created_at: row.created_at,
      actor:      describeActor(row.actor_id, contract, actorRole ?? null, row),
      dod_hash:   row.dod_hash ?? null,
      payload:    filterPayload(row.type, row.payload),
      // Every input the event_hash is taken over, so the guest can recompute
      // it with no access to TrustFlow. Redundant with the fields above on
      // purpose: this is the ten-field block scripts/verify-receipt.mjs
      // already consumes, so one verifier serves both parties.
      canonical,
      integrity: {
        // v1 rows were written by a browser that chose its own actor_id,
        // type and hash. They are preserved as history, not as attestation.
        trust_model:     hashVersion >= 2 ? 'server_attested' : 'client_asserted',
        event_hash:      row.event_hash ?? null,
        prev_event_hash: row.prev_event_hash ?? null,
        // `recomputed` is null when this build does not know the row's
        // canonical version. `null` here means CANNOT SAY, and conflating it
        // with `false` would tell a counterparty their record had been
        // altered when the truth is that this build cannot check it.
        hash_valid:      row.event_hash && recomputed !== null
          ? row.event_hash === recomputed
          : null,
        chain_linked:    row.prev_event_hash ? row.prev_event_hash === expectedPrev : null,
        substance_valid: substanceValid,
        // From v4 the whole deal is bound, not just its completion criteria —
        // and only for a version this build understands, so an unknown one
        // does not claim to bind anything.
        binds_whole_agreement: bindsWholeAgreement(hashVersion),
        // Stated rather than left to be inferred from three nulls. The
        // version itself is here too: `canonical` carries it for
        // recomputation, but a reader deciding what to do about an
        // unsupported row should not have to go looking in another object.
        canonical_version: hashVersion,
        canonical_version_supported: versionSupported,
      },
    })

    // Advance regardless of match, so a break also surfaces on the next
    // event rather than silently resetting the expected chain.
    expectedPrev = row.event_hash ?? expectedPrev
  }
  return events
}

/**
 * The strict v5 reader as the endpoint runs it (server-side, full payloads).
 * Not serialized into version 1: what a response carries waits for the
 * response-version decision. `start` is 'first_event' because the endpoint
 * reads one deal ascending from its first event; `truncated` is the row cap.
 */
export function guestStrictVerdicts(
  rows: readonly Record<string, unknown>[],
  contract: { id: string },
  { truncated, acceptedAgreement }: { truncated: boolean, acceptedAgreement: unknown },
): Promise<GuestTrailVerdicts> {
  return guestTrailVerdicts(rows, {
    contractId: contract.id, truncated, start: 'first_event', sentSnapshot: acceptedAgreement, projected: true,
  })
}
