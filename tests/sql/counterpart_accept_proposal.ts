// Test helper for tests/sql/counterpart_delegated_accept.sh: runs the REAL
// TypeScript writer-shape builder and readers on rows the local database
// produced, so the SQL suite proves TS<->SQL parity on actual data.
//
//   build   stdin {contract, issuerId, issuerEmail, credentialId, counterpartyName, tip, createdAt?}
//           -> {event, digest}: the proposal as the R11-5 Edge route will send it
//              (authority fields stripped) and the v2 shown-terms digest
//   guest   stdin {contract, email, tip} -> {event}: the legacy guest acceptance (R11-4)
//   verify  stdin {row, proposal} -> "<v5 verdict>|<payload hash ok>|<payload equals proposal>|<verified reader>"
//
// Local only; reads stdin, writes stdout, no network.
import { buildCounterpartAcceptanceV5 } from '../../supabase/functions/_shared/delegatedEvent.ts'
import { shownTermsDigest } from '../../supabase/functions/_shared/shownTerms.ts'
import { verifyEventHashV5 } from '../../supabase/functions/_shared/eventCanonicalV5.ts'
import { payloadHash, stableStringify } from '../../supabase/functions/_shared/eventCanonical.ts'
import { isVerifiedCounterpartAcceptance } from '../../supabase/functions/_shared/guestEventView.ts'
import { ACCEPTANCE_TYPE, buildEventRecord } from '../../supabase/functions/_shared/eventRecord.ts'
import { GENESIS_HASH, SNAPSHOT_VERSION } from '../../supabase/functions/_shared/eventCanonical.ts'
import { bearerAssurance } from '../../supabase/functions/_shared/authAssurance.ts'

const input = JSON.parse(await new Response(Deno.stdin.readable).text())
const mode = Deno.args[0]

if (mode === 'build') {
  const full = await buildCounterpartAcceptanceV5({
    contract: input.contract, issuerId: input.issuerId, issuerEmail: input.issuerEmail,
    credentialId: input.credentialId, counterpartyName: input.counterpartyName ?? null,
    prevEventHash: input.tip ?? null,
    ...(input.createdAt ? { now: () => new Date(input.createdAt) } : {}),
  })
  // The Edge route never sends authority: the writer derives it from the grant.
  const { hash_version: _v, credential_id: _c, issuer_kind: _k, ...event } = full
  console.log(JSON.stringify({ event, digest: await shownTermsDigest(input.contract, 2) }))
} else if (mode === 'guest') {
  // The legacy guest acceptance exactly as validate-invite-token builds it
  // (for the R11-4 agent-vs-guest race): stdin {contract, email, tip}.
  const email = String(input.email)
  const event = await buildEventRecord({
    type: ACCEPTANCE_TYPE, agreementSnapshotVersion: SNAPSHOT_VERSION,
    contract: { ...input.contract, hirer_email: email }, actorId: `guest:${email}`, party: 'guest_hirer',
    assurance: bearerAssurance('invite_token'),
    payload: { counterparty_name: 'Guest', counterparty_email: email, dod_items: input.contract.dod ?? [] },
    prevEventHash: input.tip ?? GENESIS_HASH, idempotencyKey: `acceptance:${input.contract.id}`,
    shownTermsCheck: { presented: true, verified: true, version: 2 },
  })
  console.log(JSON.stringify({ event }))
} else if (mode === 'verify') {
  const row = input.row
  const v = await verifyEventHashV5(row, row.event_hash)
  const payloadOk = (await payloadHash(row.payload)) === row.payload_hash
  const same = stableStringify(row.payload) === stableStringify(input.proposal.payload)
  const reader = isVerifiedCounterpartAcceptance(row, input.contract)
  console.log(`${v.verdict}|${payloadOk}|${same}|${reader}`)
} else {
  console.error('usage: build | verify')
  Deno.exit(2)
}
