// Row 11, slice R11-1: reader support for the counterpart-account acceptance,
// proven BEFORE any writer exists (Decisions.md 2026-12-04, D5).
//
// A v5 acceptance written through a counterpart agent credential is built by
// the pure writer-shape builder (delegatedEvent.ts), then read back through
// every reader: the v5 verifier, the guest projection (v1 and v2) and its
// client parser, the strict trail reader, the receipt and its standalone
// verifier, the audit export, and the client's actor naming. Legacy guest
// acceptances must read exactly as before.

import { describe, it, expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  buildCounterpartAcceptanceV5, counterpartAcceptancePayload, inDelegatedDomain, normalizedAccountEmail,
  validCounterpartyName,
} from '../../supabase/functions/_shared/delegatedEvent.ts'
import { shownTermsDigest } from '../../supabase/functions/_shared/shownTerms.ts'
import { roleInAgreement, acceptanceFacts, PARTIES } from '../../supabase/functions/_shared/eventRecord.ts'
import { verifyEventHashV5, buildEventCanonicalV5 } from '../../supabase/functions/_shared/eventCanonicalV5.ts'
import {
  buildAgreementSnapshot, deriveAgreementHash, deriveDodHash, payloadHash, sha256Hex, stableStringify,
} from '../../supabase/functions/_shared/eventCanonical.ts'
import {
  describeActor, isCounterpartAccountRow, isVerifiedCounterpartAcceptance, shapeGuestEventsV1,
} from '../../supabase/functions/_shared/guestEventView.ts'
import { guestResponse, recordedIdClass } from '../../supabase/functions/_shared/guestResponse.ts'
import { classifyStoredEvent } from '../../supabase/functions/_shared/eventVerifyV5.ts'
import { buildReceiptV2 } from '../../scripts/lib/receiptV2.mjs'
import { parseGuestEvidence, RECORDED_ID_CLASSES } from '../../src/lib/eventFormat.js'
import { claimantOfShapedActor, SERVER_RECORDED_PROVENANCE } from '../../src/lib/contractStatus.js'
import { buildAuditDocument } from '../../src/lib/auditExport.js'

// The v2 shown terms recomputed from an IMMUTABLE accepted snapshot, with the
// exact shownTerms.ts v2 names (Codex T283 finding 3): the receipt's
// same-intent check reads the acceptance, never the mutable contract row.
const shownTermsFromSnapshot = (s) => ({
  v: 2, project_name: s.project_name, dod: s.dod, amount_minor: s.amount, currency: s.currency,
  deadline: s.deadline, performed_by: s.performed_by, earner_display_name: s.offered_by,
})

const DEAL = '11111111-1111-4111-8111-111111111111'
const OWNER = '44444444-4444-4444-8444-444444444444'
const CP = '77777777-7777-4777-8777-777777777777'
const GRANT = '33333333-3333-4333-8333-333333333333'
const EVENT_ID = '55555555-5555-4555-8555-555555555555'
const CREATED = '2026-12-09T10:00:00.000Z'

const CONTRACT = {
  id: DEAL, project_name: 'Row 11 deal', dod: ['Deliver the logo', 'Two revisions'], amount_minor: 50000,
  amount_jpy: null, currency: 'CAD', deadline: '2026-12-20', state: 'TERMS_ACCEPTED', performed_by: 'creator',
  earner_user_id: OWNER, earner_display_name: 'Offline Owner', invited_hirer_email: 'Guest@Example.com',
  hirer_email: 'guest@example.com', counterpart_account_id: CP,
}

const build = (over = {}) => buildCounterpartAcceptanceV5({
  contract: CONTRACT, issuerId: CP, issuerEmail: ' Guest@Example.com ', credentialId: GRANT,
  counterpartyName: 'Guest Person', prevEventHash: null, now: () => new Date(CREATED), id: EVENT_ID, ...over,
})

describe('R11-1 writer shape: the counterpart-account acceptance', () => {
  it('records the account, the verified identity, grant authority and a server-built shown-terms check', async () => {
    const row = await build()
    expect(row).toMatchObject({
      type: 'dod.consent_recorded', actor_id: CP, hash_version: 5, credential_id: GRANT,
      issuer_kind: 'counterpart_account', idempotency_key: `acceptance:${DEAL}`, prev_event_hash: 'GENESIS',
    })
    const p = row.payload
    expect(p._actor_role).toBe('counterpart_account')
    expect(p._role_in_agreement).toBe('receiver')
    expect(p.counterparty_email).toBe('guest@example.com')
    expect(p._claimed_identity).toBe('guest@example.com')
    expect(p._claimed_identity_verified).toBe(true)
    expect(p._invited_recipient).toBe('Guest@Example.com')
    expect(p._shown_terms_check).toEqual({ presented: true, verified: true, version: 2, digest: await shownTermsDigest(CONTRACT, 2) })
    expect(p._authentication).toMatchObject({ credential: 'entry_agent_grant' })
    expect(p._agreement).toEqual(buildAgreementSnapshot(CONTRACT))
    expect(p.dod_items).toEqual(CONTRACT.dod)
  })

  it('binds every digest to its canonical input and verifies as v5', async () => {
    const row = await build()
    expect(row.payload_hash).toBe(await payloadHash(row.payload))
    expect(row.agreement_hash).toBe(await deriveAgreementHash(CONTRACT))
    expect(row.agreement_hash).toBe(await sha256Hex(stableStringify(row.payload._agreement)))
    expect(row.dod_hash).toBe(await deriveDodHash(CONTRACT.dod))
    expect(await verifyEventHashV5(row, row.event_hash)).toMatchObject({ verdict: 'match' })
    expect(classifyStoredEvent(row).kind).toBe('v5')
    // Authority is inside the hash: swapping the issuer kind breaks it.
    expect(await verifyEventHashV5({ ...row, issuer_kind: 'owner_account' }, row.event_hash)).not.toMatchObject({ verdict: 'match' })
  })

  it('refuses the owner as counterpart, a blank email and malformed ids', async () => {
    await expect(build({ issuerId: OWNER })).rejects.toThrow(/owner/)
    await expect(build({ issuerEmail: '   ' })).rejects.toThrow(/email/)
    await expect(build({ credentialId: 'not-a-uuid' })).rejects.toThrow(/UUID/)
    expect(normalizedAccountEmail('  A@B.C ')).toBe('a@b.c')
    expect(normalizedAccountEmail('')).toBeNull()
    expect(normalizedAccountEmail(null)).toBeNull()
  })

  it('names the counterparty side the performer when the counterparty does the work', () => {
    expect(PARTIES).toContain('counterpart_account')
    expect(roleInAgreement('counterpart_account', 'counterparty')).toBe('performer')
    expect(roleInAgreement('counterpart_account', 'creator')).toBe('receiver')
    // Legacy meanings are unchanged.
    expect(roleInAgreement('guest_hirer', 'counterparty')).toBe('performer')
    expect(roleInAgreement('earner', 'counterparty')).toBe('receiver')
    expect(roleInAgreement('earner', null)).toBe('performer')
    expect(counterpartAcceptancePayload({ contract: { ...CONTRACT, performed_by: 'counterparty' },
      issuerEmail: 'g@e.com', counterpartyName: null, shownTermsDigest: 'a'.repeat(64) })._role_in_agreement).toBe('performer')
  })

  it('keeps every guest acceptance recorded as unverified', () => {
    expect(acceptanceFacts(CONTRACT)._claimed_identity_verified).toBe(false)
    expect(acceptanceFacts(CONTRACT, null, { identityVerified: 'yes' })._claimed_identity_verified).toBe(false)
  })

  // A pinned vector: the SQL writer of R11-3 must reproduce these bytes.
  it('pins the canonical payload, snapshot and shown-terms bytes', async () => {
    const row = await build()
    const snapshot = stableStringify(row.payload._agreement)
    expect(snapshot).toBe('{"amount":50000,"currency":"CAD","deadline":"2026-12-20","dod":["Deliver the logo","Two revisions"],'
      + '"offered_by":"Offline Owner","performed_by":"creator","project_name":"Row 11 deal","snapshot_version":1}')
    expect(stableStringify(row.payload._shown_terms_check))
      .toBe(`{"digest":"${await shownTermsDigest(CONTRACT, 2)}","presented":true,"verified":true,"version":2}`)
    // Unicode, control characters and nulls survive the same canonical form.
    const odd = await build({ counterpartyName: 'Zoë "Z" \\ \u0001\n😀', contract: { ...CONTRACT, deadline: null } })
    expect(stableStringify({ n: odd.payload.counterparty_name })).toBe('{"n":"Zoë \\"Z\\" \\\\ \\u0001\\n😀"}')
    expect(odd.payload._agreement.deadline).toBeNull()
    expect(odd.payload_hash).toBe(await payloadHash(odd.payload))
  })
})

describe('R11-1 readers', () => {
  it('describeActor names the bound counterpart account only when every recorded fact agrees', async () => {
    const row = await build()
    expect(isCounterpartAccountRow(CP, CONTRACT, 'counterpart_account', row)).toBe(true)
    expect(describeActor(CP, CONTRACT, 'counterpart_account', row))
      .toEqual({ id: CP, role: 'counterpart_account', label: 'guest@example.com', verified_account: true })
    for (const [label, args] of [
      ['unbound deal', [CP, { ...CONTRACT, counterpart_account_id: null }, 'counterpart_account', row]],
      ['other account', [CP, { ...CONTRACT, counterpart_account_id: OWNER }, 'counterpart_account', row]],
      ['owner kind', [CP, CONTRACT, 'counterpart_account', { ...row, issuer_kind: 'owner_account' }]],
      ['legacy version', [CP, CONTRACT, 'counterpart_account', { ...row, hash_version: 4 }]],
      ['other role', [CP, CONTRACT, 'guest_hirer', row]],
      ['no row', [CP, CONTRACT, 'counterpart_account', null]],
    ]) {
      expect(describeActor(...args).role, label).not.toBe('counterpart_account')
      // A row recorded as a counterpart account but not recognised must never
      // read as this guest's own act. (A recorded 'guest_hirer' keeps its
      // legacy reading; that path is unchanged here.)
      if (args[2] === 'counterpart_account') {
        expect(claimantOfShapedActor(describeActor(...args), SERVER_RECORDED_PROVENANCE), label).not.toBe('you')
      }
    }
    // Legacy actors read as before.
    expect(describeActor('guest:a@b.c', CONTRACT, 'guest_hirer', null)).toEqual({ id: 'guest:a@b.c', role: 'guest_hirer', label: 'a@b.c' })
    expect(describeActor(OWNER, CONTRACT, 'earner', null).role).toBe('earner')
  })

  it('the guest projection and its client parser carry the counterpart acceptance (v1 and v2)', async () => {
    const row = await build()
    const [shaped] = await shapeGuestEventsV1([row], CONTRACT)
    expect(shaped.actor).toEqual({ id: CP, role: 'counterpart_account', label: 'guest@example.com', verified_account: true })
    // Version 1's loop does not check v5 (null = cannot say), exactly as for
    // row 4's owner v5 rows; version 2's strict reader below is what verifies.
    expect(shaped.integrity).toMatchObject({ hash_valid: null, chain_linked: true, substance_valid: null, canonical_version: 5 })

    const v1 = (await guestResponse([row], CONTRACT, { version: 1, maxEvents: 500 })).body
    expect(v1.acceptance_identity).toMatchObject({
      invited_recipient: 'Guest@Example.com', claimed_identity: 'guest@example.com', claimed_identity_verified: true,
    })
    expect(v1.accepted_agreement).toEqual(buildAgreementSnapshot(CONTRACT))
    expect(v1.terms_changed_since_acceptance).toEqual([])
    expect(parseGuestEvidence(v1)).toEqual({ ok: true, version: 1 })

    const v2 = (await guestResponse([row], CONTRACT, { version: 2, maxEvents: 500, count: 1 })).body
    expect(parseGuestEvidence(v2)).toEqual({ ok: true, version: 2 })
    expect(v2.strict_verification.server.overall).toBe('verified')
    // Version 2 names no role: the id as recorded, and the class of that string.
    expect(v2.events[0].actor).toEqual({
      id: CP, attribution: 'as_recorded_not_verified', recorded_id_class: 'matches_contract_counterpart_account_id',
    })
    expect(v2.events[0].recorded_credential).toBe('entry_agent_grant')
    // Privacy: the projection never carries the binding column itself.
    expect(Object.keys(v2.contract)).not.toContain('counterpart_account_id')
  })

  it('recordedIdClass has one new class, known to the client', () => {
    expect(recordedIdClass(CP, CONTRACT)).toBe('matches_contract_counterpart_account_id')
    expect(recordedIdClass(OWNER, CONTRACT)).toBe('matches_contract_earner_id')
    expect(recordedIdClass(CP, { ...CONTRACT, counterpart_account_id: null })).toBe('other')
    expect(RECORDED_ID_CLASSES).toContain('matches_contract_counterpart_account_id')
  })

  it('the guest client names a counterpart-account act in the third person, only with server provenance', () => {
    const actor = { id: CP, role: 'counterpart_account', label: 'guest@example.com', verified_account: true }
    expect(claimantOfShapedActor(actor, SERVER_RECORDED_PROVENANCE)).toBe("the counterparty's verified account")
    expect(claimantOfShapedActor({ ...actor, verified_account: undefined }, SERVER_RECORDED_PROVENANCE)).toBe('the counterparty')
    expect(claimantOfShapedActor(actor, undefined)).toBeNull()
  })

  it('a legacy guest acceptance projects exactly as before', async () => {
    const legacyPayload = { counterparty_email: 'g@e.com', _actor_role: 'guest_hirer', ...acceptanceFacts({ ...CONTRACT, hirer_email: 'g@e.com' }) }
    const v1 = (await guestResponse([{ id: EVENT_ID, type: 'dod.consent_recorded', actor_id: 'guest:g@e.com',
      payload: legacyPayload, hash_version: 4, created_at: CREATED }], CONTRACT, { version: 1, maxEvents: 500 })).body
    expect(v1.acceptance_identity.claimed_identity_verified).toBe(false)
    expect(v1.events[0].actor.role).toBe('guest_hirer')
  })

  it('the audit export reports the recorded verification and recomputes the v5 hash', async () => {
    const row = await build()
    const doc = (await buildAuditDocument({ contractId: DEAL, dodHash: row.dod_hash, events: [row] })).trustflow_audit_trail
    expect(doc.counterparty_consent).toMatchObject({
      counterparty_email: 'guest@example.com',
      counterparty_identity_claim: { verified_as_recorded: true, interpretation: 'as_recorded_not_classified' },
    })
    expect(doc.events[0]._export_verification.hash_match).toBe(true)
  })
})

describe('R11-1 receipt', () => {
  it('a receipt with the counterpart acceptance first verifies with the standalone verifier', async () => {
    const accept = await build()
    // A later owner v5 act on the accepted terms, as a real deal would carry.
    const payload = { note: 'delivered' }
    const act = { id: '66666666-6666-4666-8666-666666666666', type: 'performance.asserted', contract_id: DEAL, actor_id: OWNER,
      dod_hash: accept.dod_hash, created_at: '2026-12-09T10:00:05.000Z', prev_event_hash: accept.event_hash, payload,
      payload_hash: await payloadHash(payload), agreement_hash: accept.agreement_hash, hash_version: 5,
      credential_id: '88888888-8888-4888-8888-888888888888', issuer_kind: 'owner_account' }
    const built = buildEventCanonicalV5(act)
    act.event_hash = await sha256Hex(built.canonical)
    const receipt = await buildReceiptV2({
      contract: CONTRACT, rows: [accept, act],
      read: { start: 'first_event', tail_complete: true, pages: 1, row_cap: 10000 },
      source: { project_ref: 'test', api: 'test', issued_for_role: 'owner' }, issuedAt: '2026-12-09T11:00:00.000Z',
    })
    expect(receipt.agreement.accepted_status).toBe('ok')
    expect(receipt.acts[0].canonical.issuer_kind).toBe('counterpart_account')
    const dir = mkdtempSync(path.join(tmpdir(), 'tf-r11-'))
    const file = path.join(dir, 'counterpart-accept.json')
    writeFileSync(file, JSON.stringify(receipt, null, 2))
    const out = execFileSync('node', [path.resolve('scripts/verify-receipt.mjs'), file], { encoding: 'utf8', timeout: 15_000 })
    expect(out).toContain('RECEIPT VERIFIED')
  }, 20_000)
})

describe('T393: Codex T283 findings', () => {
  // Finding 1: a stored true is read only on a recognised acceptance.
  it('reads a verified identity only on a recognised counterpart acceptance with grant provenance', async () => {
    const row = await build()
    expect(isVerifiedCounterpartAcceptance(row, CONTRACT)).toBe(true)
    const legacyTrue = { id: EVENT_ID, type: 'dod.consent_recorded', actor_id: 'guest:g@e.com', hash_version: 4,
      created_at: CREATED, payload: { ...row.payload, _actor_role: 'guest_hirer' }, credential_id: null, issuer_kind: null }
    for (const [label, candidate, contract] of [
      ['legacy row carrying literal true', legacyTrue, CONTRACT],
      ['unmatched account', row, { ...CONTRACT, counterpart_account_id: OWNER }],
      ['unbound deal', row, { ...CONTRACT, counterpart_account_id: null }],
      ['no credential id', { ...row, credential_id: null }, CONTRACT],
      ['other provenance', { ...row, payload: { ...row.payload, _authentication: { credential: 'account_session' } } }, CONTRACT],
      ['incoherent identity', { ...row, payload: { ...row.payload, _claimed_identity: 'x@y.z' } }, CONTRACT],
      ['blank identity', { ...row, payload: { ...row.payload, _claimed_identity: ' ', counterparty_email: ' ' } }, CONTRACT],
      ['string true', { ...row, payload: { ...row.payload, _claimed_identity_verified: 'true' } }, CONTRACT],
      ['not an acceptance', { ...row, type: 'performance.asserted' }, CONTRACT],
    ]) {
      expect(isVerifiedCounterpartAcceptance(candidate, contract), label).toBe(false)
    }
    // The projection follows: a legacy row with literal true stays unverified,
    // so the guest page keeps its address-divergence note.
    const v1 = (await guestResponse([legacyTrue], CONTRACT, { version: 1, maxEvents: 500 })).body
    expect(legacyTrue.payload._claimed_identity_verified).toBe(true)
    expect(v1.acceptance_identity.claimed_identity_verified).toBe(false)
    const unmatched = (await guestResponse([row], { ...CONTRACT, counterpart_account_id: OWNER }, { version: 1, maxEvents: 500 })).body
    expect(unmatched.acceptance_identity.claimed_identity_verified).toBe(false)
  })

  it('the audit export labels the stored claim as recorded and never interprets it', async () => {
    const row = await build()
    const forged = { ...row, actor_id: 'guest:g@e.com', hash_version: 4, credential_id: null, issuer_kind: null }
    for (const ev of [row, forged]) {
      const doc = (await buildAuditDocument({ contractId: DEAL, dodHash: row.dod_hash, events: [ev] })).trustflow_audit_trail
      expect(doc.counterparty_consent.counterparty_identity_claim)
        .toEqual({ verified_as_recorded: true, interpretation: 'as_recorded_not_classified' })
      expect(doc.counterparty_consent).not.toHaveProperty('counterparty_email_verified')
    }
  })

  // Finding 2: third person on the bearer view.
  it('names a recognised counterpart-account act in the third person on the guest bearer view, never "you"', async () => {
    const row = await build()
    const [shaped] = await shapeGuestEventsV1([row], CONTRACT)
    expect(shaped.actor.role).toBe('counterpart_account')
    expect(claimantOfShapedActor(shaped.actor, SERVER_RECORDED_PROVENANCE)).toBe("the counterparty's verified account")
    const [unmatched] = await shapeGuestEventsV1([row], { ...CONTRACT, counterpart_account_id: OWNER })
    expect(unmatched.actor.role).toBe('unknown')
    expect(claimantOfShapedActor(unmatched.actor, SERVER_RECORDED_PROVENANCE)).toBeNull()
    // The legacy guest label is unchanged.
    expect(claimantOfShapedActor({ id: 'guest:a@b.c', role: 'guest_hirer', label: 'a@b.c' }, SERVER_RECORDED_PROVENANCE)).toBe('you')
  })

  // Finding 3: the persisted digest, from the immutable snapshot.
  it('persists the server v2 digest, equal to the one recomputed from the immutable accepted snapshot', async () => {
    const row = await build()
    const fromSnapshot = await sha256Hex(stableStringify(shownTermsFromSnapshot(row.payload._agreement)))
    expect(row.payload._shown_terms_check.digest).toBe(fromSnapshot)
    // A later edit to the contract cannot move it: the snapshot is in the event.
    const edited = { ...CONTRACT, amount_minor: 99999 }
    expect(await shownTermsDigest(edited, 2)).not.toBe(row.payload._shown_terms_check.digest)
    expect(await sha256Hex(stableStringify(shownTermsFromSnapshot(row.payload._agreement)))).toBe(fromSnapshot)
    // Defaults carry over: null amount_minor falls back to amount_jpy, missing performed_by is 'creator'.
    const yen = { ...CONTRACT, amount_minor: null, amount_jpy: 5000, currency: 'JPY', performed_by: null, deadline: null }
    const yenRow = await build({ contract: yen })
    expect(yenRow.payload._shown_terms_check.digest).toBe(await shownTermsDigest(yen, 2))
    expect(yenRow.payload._shown_terms_check.digest)
      .toBe(await sha256Hex(stableStringify(shownTermsFromSnapshot(yenRow.payload._agreement))))
  })

  // Frozen normalization; these are the boundary vectors R11-2 pins in SQL.
  it('freezes one name rule: 1..200 code points, no NUL or lone surrogate, never sliced', async () => {
    const emoji200 = '😀'.repeat(200)
    expect(emoji200.length).toBe(400) // UTF-16 units: slicing would have cut it
    expect(validCounterpartyName(emoji200)).toBe(true)
    expect(validCounterpartyName('😀'.repeat(201))).toBe(false)
    expect(validCounterpartyName('a'.repeat(200))).toBe(true)
    expect(validCounterpartyName('a'.repeat(201))).toBe(false)
    expect(validCounterpartyName('')).toBe(false)
    expect(validCounterpartyName(null)).toBe(true)
    expect(validCounterpartyName('a\u0000b')).toBe(false)
    expect(validCounterpartyName('a\uD800b')).toBe(false)
    expect(validCounterpartyName('  spaced  ')).toBe(true)
    await expect(build({ counterpartyName: 'a'.repeat(201) })).rejects.toThrow(/name/)
    expect((await build({ counterpartyName: emoji200 })).payload.counterparty_name).toBe(emoji200)
    expect((await build({ counterpartyName: '  spaced  ' })).payload.counterparty_name).toBe('  spaced  ')
  })

  it('freezes one email rule: ASCII whitespace trim, ASCII-only lowercase', () => {
    expect(normalizedAccountEmail('\t Guest@Example.COM \r\n')).toBe('guest@example.com')
    expect(normalizedAccountEmail('\u00a0a@b.c')).toBe('\u00a0a@b.c') // NBSP is not ASCII whitespace
    expect(normalizedAccountEmail('İÉ@B.C')).toBe('İÉ@b.c')             // non-ASCII case is kept
    expect(normalizedAccountEmail('\v\f')).toBeNull()
  })
})

describe('T394: Codex T284 findings', () => {
  // Finding 1: U+000B is whitespace; the letter v never is.
  it('strips vertical tabs and never an edge letter v', () => {
    expect(normalizedAccountEmail('\u000bA@B.C\u000b')).toBe('a@b.c')
    expect(normalizedAccountEmail('\u000b\u000c')).toBeNull()
    expect(normalizedAccountEmail('va@b.cv')).toBe('va@b.cv')
    expect(normalizedAccountEmail('V@B.CV')).toBe('v@b.cv')
    expect(normalizedAccountEmail(' v ')).toBe('v')
  })

  // Finding 2: canonical UUID provenance, and wording by classification.
  it('requires a canonical UUID credential id for a verified identity', async () => {
    const row = await build()
    for (const id of ['x', 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', ` ${GRANT}`, GRANT.replace(/-/g, ''), `${GRANT}0`]) {
      expect(isVerifiedCounterpartAcceptance({ ...row, credential_id: id }, CONTRACT), id).toBe(false)
    }
    expect(isVerifiedCounterpartAcceptance(row, CONTRACT)).toBe(true)
  })

  it('says "verified account" only when the identity classification passes; the role alone is neutral', async () => {
    const row = await build()
    const verified = describeActor(CP, CONTRACT, 'counterpart_account', row)
    expect(verified.verified_account).toBe(true)
    expect(claimantOfShapedActor(verified, SERVER_RECORDED_PROVENANCE)).toBe("the counterparty's verified account")
    for (const [label, candidate] of [
      ['malformed credential id', { ...row, credential_id: 'not-a-uuid' }],
      ['other provenance', { ...row, payload: { ...row.payload, _authentication: { credential: 'account_session' } } }],
      ['incoherent identity', { ...row, payload: { ...row.payload, _claimed_identity: 'x@y.z' } }],
      ['not an acceptance', { ...row, type: 'performance.asserted' }],
    ]) {
      const actor = describeActor(CP, CONTRACT, 'counterpart_account', candidate)
      expect(actor.role, label).toBe('counterpart_account')
      expect(actor, label).not.toHaveProperty('verified_account')
      expect(claimantOfShapedActor(actor, SERVER_RECORDED_PROVENANCE), label).toBe('the counterparty')
    }
    // A shaped actor that merely claims the flag without the role reads as before.
    expect(claimantOfShapedActor({ role: 'unknown', verified_account: true }, SERVER_RECORDED_PROVENANCE)).toBeNull()
  })
})

// Codex T285: the integer rule, TS side of the planned TS<->SQL parity
// vectors. The SQL side (outline §1, TF940) is checked in R11-2.
describe('T285: integer range parity vectors (TS side)', () => {
  const MAX = 9007199254740991
  it('accepts both inclusive safe-integer endpoints with the bytes SQL must reproduce', () => {
    for (const [value, bytes] of [[MAX, '9007199254740991'], [-MAX, '-9007199254740991'], [0, '0'], [-1, '-1'],
      [JSON.parse('1e3'), '1000'], [-0, '0']]) {
      expect(inDelegatedDomain(value), String(value)).toBe(true)
      expect(stableStringify(value), String(value)).toBe(bytes)
    }
    expect(Number.isSafeInteger(MAX) && !Number.isSafeInteger(MAX + 1)).toBe(true)
  })

  it('refuses values just outside the range, and non-integers', () => {
    for (const value of [MAX + 1, -(MAX + 1), 1e16, 1.5, 0.1, Number.NaN, Infinity]) {
      expect(inDelegatedDomain(value), String(value)).toBe(false)
      expect(inDelegatedDomain({ amount: value }), String(value)).toBe(false)
    }
    // 1.0 is the integer 1 in JS; the SQL side refuses the text '1.0', which
    // JSON.stringify never produces.
    expect(stableStringify(1.0)).toBe('1')
  })
})
