// supabase/functions/log-event/index.ts
//
// The general writer for party-asserted events — NOT the only writer to the
// `events` table. `validate-invite-token` appends the acceptance inside the
// transaction that consumes the invitation, and `reissue-guest-access` appends
// `access.reissued` inside the transaction that replaces the credential; both
// go through their own RPCs. This line claimed sole authorship, was reported in
// three consecutive deliverables, and was deliberately left because a one-line
// comment edit was not worth redeploying a function for (Kenji, 2026-11-08:
// fix it the next time this function changes for another reason). It changed in
// Tasks 17 and 20, so the condition is met and this is that fix.
//
// WHAT THE CLIENT MAY SAY, AND WHAT IT MAY NOT
// A caller supplies only: type, contract_id, payload, dod_hash, idempotency_key.
// Everything that determines whether the record is evidence is derived here:
//
//   actor_id        — from the verified session, never from the body. An Earner
//                     is identified by their JWT's sub; a guest Hirer by the
//                     guest_access_token issued at invite acceptance.
//   created_at      — the server's clock.
//   event_hash      — computed here, over the server's own field values.
//   prev_event_hash — read from the contract's current chain tip here.
//   type            — checked against ALLOWED_TYPES; anything else is rejected,
//                     except a keyed replay of a REPLAY_ONLY_TYPES event.
//
// The actor must also be a party to the referenced contract, and the contract
// must be a real row in `contracts`. Events referencing marketplace fixtures
// (contract_id '1', 'mock', …) are rejected by design: a server-authoritative
// record of a contract that does not exist is not evidence, and carving out an
// exception for them would put a permanent bypass in this validator.
//
// CHAIN SERIALIZATION
// No advisory locks. `events_chain_no_fork_idx` makes (contract_id,
// prev_event_hash) unique, so two concurrent writers that read the same tip
// cannot both commit — the loser gets 23505 and retries against the new tip.
// Forking is structurally impossible rather than merely unlikely.
//
// Deploy:
//   npx supabase functions deploy log-event

// DEPENDENCIES, AND WHY THEY LOOK LIKE THIS
// No std/http import: the HTTP entry point is the runtime's own `Deno.serve`.
// This used to import `serve` from deno.land/std@0.177.0, from early 2023. That
// `serve` is deprecated and its own docs point at `Deno.serve`, so the
// dependency is removed rather than carried forward — Supabase's guidance is the
// built-in. A newer std would also have worked: 0.224.0 still exports `serve`,
// deprecated and scheduled for removal at 1.0. An earlier version of this
// comment said the pin could only be dropped and not moved forward, which Codex
// checked and found untrue; the reason to drop it is the deprecation, not an
// absence of alternatives.
//
// `@supabase/supabase-js` is pinned to an EXACT version. It was `@2`, which
// esm.sh resolves to the latest 2.x at deploy time: a redeploy that changed
// nothing in this repository could change the client library underneath an
// auth and evidence path, and the bundle digests two releases compare would
// disagree for no reason anybody could name. 2.99.1 is the release the web
// client's lockfile names, so both halves declare the SAME SDK RELEASE.
//
// Not the same bytes, and the distinction is the point: esm.sh builds for a
// different target than npm packs for, and a declared version is not an
// artifact. Comparing measured `ezbr_sha256` between projects stays the check
// that production got what E2E tested; this pin only stops the input drifting
// on its own.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.99.1'
import { corsHeaders } from '../_shared/cors.ts'
import { GENESIS_HASH } from '../_shared/eventCanonical.ts'
import {
  ACCEPTANCE_TYPE, PRE_ACCEPTANCE_STATES, acceptedSnapshotVersion, buildEventRecord, roleInAgreement,
} from '../_shared/eventRecord.ts'
import {
  createdAtFollows, eventWriteFault, guestCredentialStillValid,
  isolationFaultLine, ownerKeyedOutcome, typeAdmission,
} from '../_shared/eventWriteRules.ts'
import {
  type AuthAssurance, assuranceFromClaims, bearerAssurance, claimsFromVerifiedJwt,
} from '../_shared/authAssurance.ts'
import {
  DELEGATED_UNAVAILABLE, DELEGATION_REFUSED, GRANT_HEADER, delegatedAdmission, publishableKeys, refusalAnswer,
} from '../_shared/delegatedAuth.ts'
import {
  DELEGATED_TYPES, buildDelegatedEventV5, finalRecordedTree, inDelegatedDomain,
} from '../_shared/delegatedEvent.ts'
import { executeCounterpartDelegatedAppend } from '../_shared/delegatedCounterpartAppendHandler.ts'

// CORS is per request now, from ../_shared/cors.ts: the allowed origin depends
// on who asked, so there is no constant to share. A caller that sends no Origin
// — every server-side client, including the harnesses and anything following
// /agent-protocol.md — is unaffected. The header list lives there too, as one
// union for all four functions; see that file for why that is safer than a
// per-function list.

// Types a party may record about their own contract. Deliberately excludes
// runtime.snapshot (application state, now in runtime_snapshots) and every
// type whose truth would have to be decided by something other than a party's
// assertion — the processor-verified payment.*, trustpoints.* and the dispute
// verdicts.
//
// NOTHING WRITES THOSE. Until Task 20 this comment said they were "written by
// capture-payment / cancel-payment with the service role", and Decisions.md
// (2026-11-06) had already recorded that as describing an implementation that
// never existed: those functions wrote no events at all. Their source is now
// deleted too, so the names below are absent from this set because no writer
// exists and none is planned — not because one lives elsewhere.
const ALLOWED_TYPES = new Set([
  'contract.initiated',
  'contract.accepted',
  // What a party SAYS about performance. These names are deliberate: the
  // Earner asserting they performed is not the same fact as the work having
  // been delivered, and TrustFlow can only attest the first. The projection in
  // derive_contract_state() is built on exactly this distinction.
  'performance.asserted',
  'performance.accepted',
  'performance.rejected',
  // contract.cancelled is not here: new writes are refused until its meaning
  // is decided, and only a keyed replay of one already recorded is answered.
  // See REPLAY_ONLY_TYPES in _shared/eventWriteRules.ts.
  'contract.completed',
  'dispute.opened',
  'rating.submitted',
  // What a party SAYS about payment, made for a rail TrustFlow does not
  // control — bank transfer, cash, anything outside Stripe. Deliberately the
  // same shape as performance.*: a claim, not a processor fact. These three
  // leaf names are the only payment.* types a party may ever write. Every
  // other payment.* name (intent_created, captured, refunded) stays absent on
  // purpose: they would be processor-verified facts, no code has ever written
  // one, and the functions that were supposed to are gone — see the comment
  // above ALLOWED_TYPES. They must never be confused with a party's say-so.
  'payment.reported',
  'payment.acknowledged',
  'payment.disputed',
])

// Written by the server as part of another operation, never on a party's say-so.
//
// dod.consent_recorded is the authoritative record of what was accepted, and it
// is now appended inside the same transaction that consumes the invitation —
// see validate-invite-token. Accepting one here as well would let a guest add a
// second, later acceptance to the same agreement, with a snapshot taken at a
// different moment, and leave a reader with two records and no rule for which
// one is the agreement. Existing rows are untouched and verify as before.
//
// access.reissued is the same kind of fact: it records that the owner replaced
// the counterparty's access credential, written by reissue-guest-access inside
// the transaction that replaces it. A party asserting it themselves would be
// claiming the credential changed when it did not.
const SERVER_RECORDED_TYPES = new Set([ACCEPTANCE_TYPE, 'access.reissued'])

// Written before the vocabulary above. Still readable and still verifiable
// under the canonical they were written with — the log is append-only, so
// their names are permanent — but no longer accepted for new events, and they
// do not drive the projection. 'work.submitted' in particular could be read as
// "the work arrived", which is precisely the claim TrustFlow cannot make.
const RETIRED_TYPES = new Set(['work.submitted', 'work.approved', 'work.rejected'])

// Which FUNCTIONAL role an event type may come from.
//
// Being a party to the contract is not enough. Confirming an assertion is the
// other side's act by definition — a performer who could emit
// performance.accepted would be confirming their own claim and walking the
// agreement to the edge of an irreversible transfer alone. Party authorisation
// answers "may you write here"; this answers "is this yours to say".
//
// These are roles in the deal, not sides of the account/guest divide. Which
// party holds which role comes from contracts.performed_by, so the guarantee
// holds in both directions: whoever performs may assert, whoever receives may
// answer, and neither can do the other's part.
//
// Types absent from this map may come from either party.
const ROLE_REQUIRED: Record<string, 'performer' | 'receiver'> = {
  'performance.asserted': 'performer',
  'performance.accepted': 'receiver',
  'performance.rejected': 'receiver',
  // Payment flows the other way: whoever receives the work is the one paying
  // for it, and whoever performs is the one being paid.
  'payment.reported':     'receiver',
  'payment.acknowledged': 'performer',
  'payment.disputed':     'performer',
}

// append_guest_event's refusals. The two credential reasons are deliberately
// not the `not_a_party` the same failure answers at the top of the handler: a
// credential that was good when the request arrived and is not good under the
// lock is a revocation (or an expiry) taking effect, and a log that cannot
// tell that from "never a party" cannot show it happening.
const GUEST_APPEND_REFUSALS: Record<string, { error: string; status: number }> = {
  not_found:                { error: 'contract_deleted',         status: 409 },
  guest_credential_revoked: { error: 'guest_credential_revoked', status: 403 },
  guest_credential_expired: { error: 'guest_credential_expired', status: 403 },
  not_a_party:              { error: 'not_a_party',              status: 403 },
  idempotency_key_in_use:   { error: 'idempotency_key_in_use',   status: 409 },
}

const MAX_PAYLOAD_BYTES = 16 * 1024
const MAX_CHAIN_RETRIES = 5

/**
 * Resolve who is making this request, from credentials only.
 *
 * An Earner presents their Supabase JWT as the bearer token. A guest Hirer has
 * no auth.users row, so they present the contract's guest_access_token in
 * x-guest-access-token — the credential validate-invite-token issued when they
 * accepted the invite.
 */
async function resolveActor(
  req: Request,
  admin: ReturnType<typeof createClient>,
  contract: Record<string, unknown>,
): Promise<{ actorId: string; role: 'earner' | 'guest_hirer'; assurance: AuthAssurance } | null> {
  const guestToken = req.headers.get('x-guest-access-token')
  if (guestToken) {
    // One statement of what a live guest capability is, shared with the
    // re-check made just before the insert. See eventWriteRules.ts.
    if (!guestCredentialStillValid(contract, guestToken)) return null
    // The accepting email is the guest's established identity on this
    // contract — recorded by validate-invite-token, not chosen by the client.
    const hirerEmail = contract.hirer_email as string | null
    if (!hirerEmail) return null
    // A capability, and nothing more: no credential of this actor's own was
    // tested, so there is no authentication event to record.
    return {
      actorId: `guest:${hirerEmail}`,
      role: 'guest_hirer',
      assurance: bearerAssurance('guest_access_token'),
    }
  }

  const authHeader = req.headers.get('Authorization')
  if (!authHeader?.startsWith('Bearer ')) return null
  const jwt = authHeader.slice('Bearer '.length)

  const { data, error } = await admin.auth.getUser(jwt)
  if (error || !data?.user) return null
  // An anonymous session is a browser, not a party. Contracts can only be
  // created by a verified Earner (verified_earner_only_insert), so an
  // anonymous caller can never legitimately be a party to one.
  if (data.user.is_anonymous) return null
  if (data.user.id !== contract.earner_user_id) return null
  // Only now, with the token accepted by the auth server and its subject
  // matched against the user it verified, are its claims read. See
  // claimsFromVerifiedJwt for why that ordering is a check and not a comment.
  const claims = claimsFromVerifiedJwt(jwt, data.user.id)
  return {
    actorId: data.user.id,
    role: 'earner',
    assurance: assuranceFromClaims(claims),
  }
}

// ── Delegated append (row 4, docs/plans/row4-owner-append.md §4a–§4b) ────────
//
// A request carrying `x-trustflow-grant` is dispatched here before the legacy
// contract lookup and its 404, and before resolveActor. It never falls back to
// the owner session or the guest token. Authorization is decided by the
// database under its locks (append_delegated_event / replay_delegated_event);
// every authorization refusal is one uniform 403, and the reason goes only to
// a redacted log line: reason, contract id, credential id. Never the secret,
// never a header.
async function delegatedAppend(
  req: Request,
  json: (body: unknown, status: number) => Response,
  body: Record<string, unknown>,
  op: { type: string, contractId: string, payload: unknown, idempotencyKey: string | null },
): Promise<Response> {
  // Owner append is behind ENTRY_DELEGATED_APPEND; counterpart append is
  // independently default-off behind ENTRY_DELEGATED_COUNTERPART_APPEND (OD-6 A).
  const ownerEnabled = Deno.env.get('ENTRY_DELEGATED_APPEND') === 'on'
  const counterpartEnabled = Deno.env.get('ENTRY_DELEGATED_COUNTERPART_APPEND') === 'on'
  if (!ownerEnabled && !counterpartEnabled) {
    return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
  }
  // Authority comes from the resolved grant, never the body.
  if ('credential_id' in body || 'issuer_kind' in body) return json({ error: 'authority_is_server_derived' }, 400)
  // Body shape is settled before admission and answered the same for every
  // deal, so it reveals nothing (Antigravity M1). A payload is a plain object
  // or absent; an array is `typeof 'object'` and was not refused before.
  if (op.payload !== undefined && op.payload !== null
      && (typeof op.payload !== 'object' || Array.isArray(op.payload))) {
    return json({ error: 'invalid_payload' }, 400)
  }
  if (!inDelegatedDomain(op.payload ?? {})) return json({ error: 'invalid_payload' }, 400)
  // An empty key would skip the replay lookup yet occupy the key in the index.
  if (op.idempotencyKey === '') return json({ error: 'invalid_idempotency_key' }, 400)

  const delegation = await delegatedAdmission(req.headers, publishableKeys(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS')))
  const credentialId = delegation.delegated && delegation.ok ? delegation.credentialId : null
  // The only contract id any delegated log line may carry: the request value
  // once it is a canonical lowercase UUID, otherwise null. Computed before the
  // logger exists, so a malformed body value (misplaced credentials included)
  // never reaches a log (Codex T193 must-fix 2).
  const loggedContractId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(op.contractId)
    ? op.contractId : null
  const refuse = (reason: string) => {
    console.warn(JSON.stringify({ fn: 'log-event', delegated_refusal: reason, contract_id: loggedContractId, credential_id: credentialId }))
    return json({ error: DELEGATION_REFUSED.error }, DELEGATION_REFUSED.status)
  }
  if (!delegation.delegated || !delegation.ok) return refuse(delegation.delegated ? delegation.reason : 'not_delegated')
  if (!DELEGATED_TYPES.has(op.type)) return refuse('allowlist')
  if (loggedContractId === null) return refuse('grant_unknown')

  const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
  const grant = { p_contract_id: op.contractId, p_credential_id: delegation.credentialId, p_secret_hash: delegation.secretHash }

  // What the database said, as a response. null means "go on / retry".
  const answer = (status: string | undefined, event: unknown): Response | null => {
    if (status === 'appended') return json({ event, deduplicated: false }, 201)
    if (status === 'replayed') return json({ event, deduplicated: true }, 200)
    if (status === 'idempotency_key_in_use') return json({ error: 'idempotency_key_in_use' }, 409)
    if (status === 'wrong_party_for_event_type') return json({ error: 'wrong_party_for_event_type' }, 403)
    if (status === 'agreement_unavailable') return json({ error: 'accepted_version_unsupported' }, 409)
    // The plan's loud line for a missing gate row (§4c), on the resolver path.
    if (status === 'gate_missing') gateMissing()
    const refused = refusalAnswer(status ?? '')
    if (refused === DELEGATION_REFUSED) return refuse(status as string)
    if (refused) return json({ error: refused.error }, refused.status)
    // Only a caller other than this function, or TS/SQL drift, can produce these.
    if (status === 'reserved_fields_mismatch' || status === 'binding_mismatch') {
      console.error(JSON.stringify({ fn: 'log-event', delegated_fault: status, contract_id: loggedContractId, credential_id: credentialId }))
      return json({ error: 'insert_failed' }, 500)
    }
    return null
  }
  function gateMissing() {
    console.error(JSON.stringify({ fn: 'log-event', v5_gate_missing: true, contract_id: loggedContractId }))
  }
  const rpcFault = (error: { code?: string, message?: string }): Response => {
    if (error.code === 'PGRST202') {
      console.error('[log-event] delegated append functions are missing: apply 20261124130000 before enabling')
      return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
    }
    // Closed, operationally: the v5 CHECK, or the gate as the ticket trigger
    // saw it (TF012 missing, TF013 closed). A 503, and a missing row is loud.
    if ((error.code === '23514' && error.message?.includes('events_v5_writes_disabled'))
        || error.code === 'TF012' || error.code === 'TF013') {
      if (error.code === 'TF012') gateMissing()
      console.error(JSON.stringify({ fn: 'log-event', delegated_closed: error.code, contract_id: loggedContractId }))
      return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
    }
    // The writer issues its own ticket just before its insert, so a missing
    // (TF011) or unconfirmed (TF014) ticket from it, or a stored row unlike its
    // proposal (TF010), is an integrity fault, not a closed gate (Antigravity M4).
    if (error.code === 'TF010' || error.code === 'TF011' || error.code === 'TF014') {
      console.error(JSON.stringify({ fn: 'log-event', delegated_fault: error.code, contract_id: loggedContractId, credential_id: credentialId }))
      return json({ error: 'insert_failed' }, 500)
    }
    if (error.code === 'TF001') return json({ error: 'wrong_state_for_event_type' }, 409)
    const isolationFault = isolationFaultLine('log-event', error)
    if (isolationFault) console.error(isolationFault)
    return json({ error: 'insert_failed' }, 500)
  }

  const runCounterpart = () => executeCounterpartDelegatedAppend(
    { credentialId: delegation.credentialId, secretHash: delegation.secretHash },
    op,
    {
      json,
      db: {
        readContract: async (contractId) => {
          const { data, error } = await admin
            .from('contracts')
            .select('id, state, project_name, dod, amount_jpy, amount_minor, currency, deadline, performed_by, '
              + 'earner_display_name, earner_user_id, counterpart_account_id, invite_token_used_at')
            .eq('id', contractId)
            .maybeSingle()
          return { data: data as unknown as Record<string, unknown> | null, error }
        },
        readTipHash: async (contractId) => {
          const { data, error } = await admin
            .from('events')
            .select('event_hash')
            .eq('contract_id', contractId)
            .not('event_hash', 'is', null)
            .order('created_at', { ascending: false })
            .order('id', { ascending: false })
            .limit(1)
            .maybeSingle()
          return { data: data as { event_hash?: string | null } | null, error }
        },
        appendCounterpart: async (args) => {
          const { data, error } = await admin.rpc('append_delegated_counterpart_event', args)
          return { data: data as { status?: string, event?: unknown } | null, error }
        },
      },
    },
  )

  if (!ownerEnabled) {
    return await runCounterpart()
  }

  // AUTHORIZE BEFORE READING ANYTHING ABOUT THE DEAL (Antigravity M1).
  // replay_delegated_event runs the resolver and the locked-role check under
  // the contract lock on EVERY request, keyed or not; a null key answers
  // 'none' once authorized. Only then are the contract, tip and acceptance
  // pre-read, so an unauthorized grant cannot learn whether a deal exists,
  // what state it is in, or make the build fail. A keyed retry is answered
  // here too, before anything that only matters for building a new event.
  {
    const { data, error } = await admin.rpc('replay_delegated_event', {
      ...grant, p_type: op.type, p_idempotency_key: op.idempotencyKey,
    })
    if (error) return rpcFault(error)
    if (data?.status === 'issuer_kind') {
      if (!counterpartEnabled) {
        return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
      }
      return await runCounterpart()
    }
    if (data?.status !== 'none') {
      return answer(data?.status, data?.event) ?? json({ error: 'lookup_failed' }, 500)
    }
  }

  // The last retryable refusal decides the answer when retries run out, so an
  // exhausted clock window is never reported as a changed context.
  let last = 'chain_conflict'
  for (let attempt = 0; attempt < MAX_CHAIN_RETRIES; attempt++) {
    const { data: contractRow, error: contractError } = await admin
      .from('contracts')
      .select('id, state, project_name, dod, amount_jpy, amount_minor, currency, deadline, performed_by, '
        + 'earner_display_name, earner_user_id')
      .eq('id', op.contractId)
      .maybeSingle()
    if (contractError) return json({ error: 'lookup_failed' }, 500)
    // An untyped client: the concatenated select is not parsed into a row type.
    const contract = contractRow as unknown as Record<string, unknown> | null
    if (!contract) return refuse('grant_unknown')
    // Authorized above, so the owner is the grant's issuer; a missing one can
    // only be a concurrent change, refused rather than built into a throw.
    if (typeof contract.earner_user_id !== 'string') return refuse('issuer_not_owner')

    const tipRead = await admin
      .from('events')
      .select('event_hash')
      .eq('contract_id', op.contractId)
      .not('event_hash', 'is', null)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (tipRead.error) return json({ error: 'lookup_failed' }, 500)

    const preAcceptance = PRE_ACCEPTANCE_STATES.has(String(contract.state ?? ''))
    let acceptedVersion: number | null = null
    if (!preAcceptance) {
      const accepted = await acceptedSnapshotVersion(admin, op.contractId, { mustBeAccepted: true })
      if ('error' in accepted) return json({ error: accepted.error }, 409)
      acceptedVersion = accepted.version
    }

    const tree = finalRecordedTree(op.payload, contract.performed_by === 'counterparty' ? 'counterparty' : 'creator')
    if (!tree) return json({ error: 'invalid_payload' }, 400)
    const proposal = await buildDelegatedEventV5({
      type: op.type,
      contract,
      ownerId: contract.earner_user_id,
      credentialId: delegation.credentialId,
      issuerKind: 'owner_account',
      tree,
      prevEventHash: (tipRead.data?.event_hash as string | undefined) ?? null,
      idempotencyKey: op.idempotencyKey,
      acceptedVersion,
    })

    const { data, error } = await admin.rpc('append_delegated_event', {
      ...grant,
      p_performed_by: proposal.performedBy,
      p_hashed_inputs: proposal.hashedInputs,
      p_event: proposal.event,
    })
    if (error) {
      // Another event took the tip between the RPC's checks and its insert.
      if (error.code === '23505') { last = 'chain_conflict'; continue }
      // The created_at trigger saw a later stamp than the writer's window did.
      // The writer now checks the same max(created_at), so this is a backstop:
      // a retryable clock refusal, not a 500.
      if (error.code === 'TF003') { last = 'clock_window'; continue }
      return rpcFault(error)
    }
    const status = data?.status as string | undefined
    if (status === 'chain_conflict' || status === 'context_changed' || status === 'clock_window') {
      last = status
      continue
    }
    return answer(status, data?.event) ?? json({ error: 'insert_failed' }, 500)
  }
  if (last === 'clock_window') return json({ error: 'clock_skew' }, 409)
  if (last === 'context_changed') {
    // Five rebuilt proposals in a row unlike the locked deal is not a busy
    // deal; said out loud so a drift is not mistaken for contention (M3).
    console.error(JSON.stringify({ fn: 'log-event', delegated_context_exhausted: true, contract_id: loggedContractId, credential_id: credentialId }))
    return json({ error: 'context_changed' }, 409)
  }
  return json({ error: 'chain_contention' }, 409)
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) })

  // Built here, not at module scope, because the allowed origin depends on
  // this request. Every `json(...)` call below is inside this handler, so the
  // signature stays two arguments and no call site changed — which matters for
  // a commit that cannot be deploy-tested: there is no third argument to forget
  // at one of the twenty-odd refusal paths.
  const cors = corsHeaders(req)
  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { ...cors, 'Content-Type': 'application/json' },
    })

  // A database that predates 20261114120000. Refused rather than written the
  // old way: a fallback would keep the race those functions close, silently,
  // for as long as the deploy order stayed wrong.
  const guestRpcUnavailable = (error: { code?: string }) => {
    if (error.code !== 'PGRST202') return null
    console.error('[log-event] guest append functions are missing: apply 20261114120000 before this function')
    return json({ error: 'guest_append_unavailable' }, 503)
  }


  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return json({ error: 'invalid_body' }, 400)
    }

    const { type, contract_id, payload, dod_hash, idempotency_key } = body as Record<string, unknown>

    const admission = typeAdmission(type, ALLOWED_TYPES, idempotency_key)
    if (typeof type !== 'string' || admission === 'refuse') {
      const retired = typeof type === 'string' && RETIRED_TYPES.has(type)
      const serverRecorded = typeof type === 'string' && SERVER_RECORDED_TYPES.has(type)
      return json({
        error: serverRecorded ? 'type_is_server_recorded'
          : retired ? 'type_retired'
          : 'type_not_allowed',
      }, 400)
    }
    if (typeof contract_id !== 'string' || !contract_id) {
      return json({ error: 'missing_contract_id' }, 400)
    }
    if (payload !== undefined && payload !== null && typeof payload !== 'object') {
      return json({ error: 'invalid_payload' }, 400)
    }
    if (JSON.stringify(payload ?? {}).length > MAX_PAYLOAD_BYTES) {
      return json({ error: 'payload_too_large' }, 413)
    }
    // Rejected, not ignored. The terms an assertion refers to are derived from
    // the agreement itself further down; a caller offering its own value is
    // either confused or trying to pin its assertion to terms that were never
    // agreed. Silently dropping it would hide both.
    if (dod_hash !== undefined && dod_hash !== null) {
      return json({ error: 'dod_hash_is_server_derived' }, 400)
    }
    if (idempotency_key !== undefined && idempotency_key !== null && typeof idempotency_key !== 'string') {
      return json({ error: 'invalid_idempotency_key' }, 400)
    }

    // A present grant header commits the request to the delegated route, before
    // the contract lookup below and its 404, and before resolveActor.
    if (req.headers.has(GRANT_HEADER)) {
      // Its own catch: an unexpected throw on this route is a generic 500 with
      // no detail, never the shared catch's String(err) (Codex T193 nit).
      try {
        return await delegatedAppend(req, json, body as Record<string, unknown>, {
          type, contractId: contract_id, payload, idempotencyKey: (idempotency_key as string | null) ?? null,
        })
      } catch {
        console.error(JSON.stringify({ fn: 'log-event', delegated_fault: 'unexpected_throw' }))
        return json({ error: 'internal_error' }, 500)
      }
    }

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    )

    // The contract must exist. A UUID shape is required up front so that
    // marketplace fixture ids ('1', 'mock') fail here rather than as a
    // Postgres cast error.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(contract_id)) {
      return json({ error: 'contract_not_found' }, 404)
    }

    const { data: contract, error: contractError } = await admin
      .from('contracts')
      // `state` is selected for one reason: to know whether an acceptance MUST
      // exist. A contract past AWAITING_ACCEPTANCE has been accepted, so a
      // missing acceptance event means the evidence this act should refer to
      // cannot be found — see acceptedSnapshotVersion's mustBeAccepted.
      .select('id, state, project_name, dod, amount_jpy, amount_minor, currency, deadline, performed_by, '
        + 'earner_display_name, earner_user_id, invited_hirer_email, hirer_email, '
        + 'guest_access_token, guest_access_token_expires_at')
      .eq('id', contract_id)
      .maybeSingle()

    if (contractError) return json({ error: 'lookup_failed' }, 500)
    if (!contract) return json({ error: 'contract_not_found' }, 404)

    const presentedGuestToken = req.headers.get('x-guest-access-token')
    const actor = await resolveActor(req, admin, contract)
    if (!actor) return json({ error: 'not_a_party' }, 403)

    const roleHere = roleInAgreement(actor.role, contract.performed_by as string | null)
    const requiredRole = ROLE_REQUIRED[type]
    if (requiredRole && roleHere !== requiredRole) {
      return json({ error: 'wrong_party_for_event_type' }, 403)
    }

    // Idempotency: a retry returns what THIS caller already wrote.
    //
    // THE DISCLOSURE THIS CLOSES
    // The match used to be contract_id + key, and the row was returned raw.
    // So a guest who supplied a key an owner had used received the owner's
    // event in full — payload, internal fields and all — bypassing the
    // allowlist projection that `guest-contract-events` exists to apply.
    // Measured 2026-11-06: an owner wrote `performance.asserted` carrying an
    // internal note under a known key, a guest called this function with
    // `performance.accepted` and the same key, and got back HTTP 200,
    // `deduplicated: true`, and the note. Found by Codex's sweep for
    // transaction boundaries; it is not one, which is why it had survived.
    //
    // A key is scoped to an operation, not to a contract. Matching the type
    // and the actor as well makes a retry a retry, and makes a collision a
    // collision — answered as one, rather than handed someone else's record.
    //
    // That rule is `idempotencyOutcome` in _shared/eventWriteRules.ts, and it
    // is the same call at all three places this function answers a key hit.
    // It was fixed here on 2026-11-06 and left unfixed in the unique-violation
    // branch below, where the row was still returned without asking whose it
    // was — one rule, three copies, and the drift went the only direction
    // drift ever goes.
    //
    // Owner path only. A guest's replay is answered by append_guest_event,
    // under the contract lock and after the credential is re-checked there:
    // answering it here would hand a retry the earlier event on the strength
    // of a check made before the lock, which a reissue can already have
    // overtaken (20261114120000).
    if (idempotency_key && actor.role !== 'guest_hirer') {
      const lookup = await admin
        .from('events')
        .select('*')
        .eq('contract_id', contract_id)
        .eq('idempotency_key', idempotency_key)
        .maybeSingle()
      const outcome = ownerKeyedOutcome(lookup, { type, actorId: actor.actorId, credentialId: null })
      // Fail closed: without the lookup, neither a replay nor a collision can
      // be told from a new write. Same answer as the guest path's RPC error.
      if (outcome === 'lookup_failed') return json({ error: 'lookup_failed' }, 500)
      if (outcome === 'replay') return json({ event: lookup.data, deduplicated: true }, 200)
      // Same key, different operation. Refusing names the real problem;
      // returning the other event would disclose it, and writing a second
      // row under one key would make "idempotent" meaningless.
      if (outcome === 'conflict') return json({ error: 'idempotency_key_in_use' }, 409)
    }

    // A keyed guest retry is answered here, under the contract lock and after
    // the credential, and BEFORE the tip, accepted-version and clock checks
    // below. Those exist to build a new event; letting them refuse a retry of
    // a write that already landed broke the promise idempotency makes (Codex
    // Task 76, Q1). 'none' means no earlier write: go on and build one, and
    // append_guest_event looks again under its own lock for a twin that
    // commits in between.
    if (idempotency_key && actor.role === 'guest_hirer') {
      const { data: result, error: rpcError } = await admin.rpc('replay_guest_event', {
        p_contract_id:     contract_id,
        p_guest_token:     presentedGuestToken,
        p_type:            type,
        p_actor_id:        actor.actorId,
        p_idempotency_key: idempotency_key,
      })
      if (rpcError) {
        const unavailable = guestRpcUnavailable(rpcError)
        if (unavailable) return unavailable
        const isolationFault = isolationFaultLine('log-event', rpcError)
        if (isolationFault) console.error(isolationFault)
        return json({ error: 'lookup_failed' }, 500)
      }
      const status = result?.status as string | undefined
      if (status === 'replayed') return json({ event: result.event, deduplicated: true }, 200)
      const refused = GUEST_APPEND_REFUSALS[status ?? '']
      if (refused) return json({ error: refused.error }, refused.status)
      if (status !== 'none') return json({ error: 'lookup_failed' }, 500)
    }

    // A replay-only type that found no earlier write of this caller's is a new
    // write, and new writes of it are refused. Both replay lookups above have
    // answered by now; nothing below may build or insert one.
    if (admission === 'replay_only') return json({ error: 'type_not_allowed' }, 400)

    // Set when an attempt was abandoned, or refused by the database, because
    // this isolate's clock was not ahead of the chain — so the refusal at the
    // end of the loop can say which of the two things went wrong. Holds the
    // sentence to report, since the two sources word it differently: the
    // pre-check knows the tip it read, and the trigger knows both stamps.
    // Cleared whenever an attempt gets past the pre-check, since a later
    // contention failure is a different fault.
    let clockRefusal: string | null = null

    // Whether an acceptance MUST exist for this contract. A contract still
    // awaiting acceptance may legitimately carry owner events with none; past
    // that, the acceptance is the evidence a later act refers to and its
    // absence is a refusal rather than a default.
    const mustBeAccepted = !PRE_ACCEPTANCE_STATES.has(String(contract.state ?? ''))

    for (let attempt = 0; attempt < MAX_CHAIN_RETRIES; attempt++) {
      const tipRead = await admin
        .from('events')
        // created_at comes back too: the stamp this event will carry has to be
        // later than its predecessor's, and this is the predecessor.
        .select('event_hash, created_at')
        .eq('contract_id', contract_id)
        .not('event_hash', 'is', null)
        // Same ordering as accept_invitation and derive_contract_state. Two
        // events can share a millisecond, and a tip that depends on which row
        // the planner returns is a tip two writers can disagree about.
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle()
      // A failed read is not an empty chain. Taken as one, it built against
      // GENESIS and was refused by the fork index as contention (Task 94).
      if (tipRead.error) return json({ error: 'lookup_failed' }, 500)
      const tip = tipRead.data

      const prevHash = tip?.event_hash ?? GENESIS_HASH

      // THE ACCEPTED VERSION IS READ PER ATTEMPT, beside the tip, and that
      // placement is the fix rather than an optimisation left undone.
      //
      // It used to be read once before the loop. A draft permits owner events,
      // so a writer could read "no acceptance", cache the current version, and
      // then have an acceptance commit before its own insert — appending after
      // that acceptance while still carrying the assumption it made before it
      // existed. During a mixed-version rollout the acceptance could have bound
      // a different supported version, or one this writer cannot build, and the
      // write would not have refused. Codex's finding 2 on the re-review.
      //
      // WHAT MAKES RE-READING SUFFICIENT, rather than merely likelier to be
      // right: `events_chain_no_fork_idx` is unique on
      // `(contract_id, prev_event_hash)`. Any acceptance that commits between
      // this read and this insert must claim the same predecessor this attempt
      // read, so the insert loses the race with 23505 and the loop comes back
      // here and reads both again. The version decision is therefore tied to
      // the state the successful append actually happened against — the
      // existing index does the serialising, and nothing new has to.
      const accepted = await acceptedSnapshotVersion(admin, contract_id, { mustBeAccepted })
      if ('error' in accepted) {
        // Refused rather than written against a guess. An append-only record of
        // an act whose terms could not be established is worse than no record:
        // nobody can correct it afterwards.
        return json({ error: accepted.error }, 409)
      }

      // Everything that makes this row evidence — the terms pin, the agreement
      // snapshot and its hash, the actor's role, how they were authenticated —
      // is derived in _shared/eventRecord.ts, the one place that assembles an
      // event, so an assertion written here and an acceptance written by
      // validate-invite-token are the same kind of object.
      const event = await buildEventRecord({
        type,
        contract,
        actorId: actor.actorId,
        party: actor.role,
        assurance: actor.assurance,
        payload,
        prevEventHash: prevHash,
        idempotencyKey: (idempotency_key as string | null) ?? null,
        agreementSnapshotVersion: accepted.version,
      })

      // The stamp this event carries must be later than the one it follows.
      //
      // `created_at` is this isolate's clock, it is inside the event hash, and
      // every reader in the system orders by it — the tip read above,
      // `derive_contract_state()`, and the trail both parties are shown.
      // Nothing made it advance. Two events in the same millisecond are
      // ordered by a random UUID, and two isolates whose clocks disagree can
      // write a chain whose stamps run backwards: the tip read then returns
      // the wrong row, the fork index refuses every later write, and the
      // projected state is the one the inverted event names.
      //
      // So it is checked here, where the predecessor is in hand, and the
      // attempt is abandoned rather than written. A tie resolves itself on
      // the next pass, one round trip later; a real skew does not, and ends
      // as a refusal that names itself. See createdAtFollows for the two
      // alternatives — clamping the stamp, or ordering every reader by the
      // chain — and why neither was taken without the owner.
      if (!createdAtFollows(tip?.created_at as string | null | undefined, event.created_at)) {
        clockRefusal = `chain tip is stamped ${(tip?.created_at as string | null) ?? '(none)'}`
        continue
      }
      clockRefusal = null

      // A GUEST'S WRITE IS RE-AUTHORISED INSIDE ITS OWN TRANSACTION.
      //
      // A guest's authority was tested once, against the contract row read at
      // the top of the handler, and the insert used to follow in a separate
      // round trip — so a reissue that committed in between was outlived by
      // a write using the token it replaced. append_guest_event takes the
      // contract lock reissue_guest_access takes, re-checks the presented
      // token and its expiry under it, answers an idempotent replay only
      // after that, and inserts in the same transaction. After a reissue
      // commits, the old token cannot create an event. See 20261114120000
      // for the lock order and the clock.
      //
      // The token goes to the database as a parameter and nowhere else: it
      // is not part of `event`, and no refusal below echoes it.
      let insertError: { code?: string, message?: string, hint?: string | null }
      if (actor.role === 'guest_hirer') {
        const { data: result, error: rpcError } = await admin.rpc('append_guest_event', {
          p_contract_id:     contract_id,
          p_guest_token:     presentedGuestToken,
          p_prev_event_hash: prevHash,
          p_event:           event,
        })
        if (!rpcError) {
          const status = result?.status as string | undefined
          if (status === 'appended') return json({ event: result.event, deduplicated: false }, 201)
          if (status === 'replayed') return json({ event: result.event, deduplicated: true }, 200)
          // Another event took the tip between the read above and the lock.
          if (status === 'chain_conflict') continue
          const refused = GUEST_APPEND_REFUSALS[status ?? '']
          if (refused) return json({ error: refused.error }, refused.status)
          return json({ error: 'insert_failed' }, 500)
        }
        const unavailable = guestRpcUnavailable(rpcError)
        if (unavailable) return unavailable
        insertError = rpcError
      } else {
        const { data: inserted, error } = await admin
          .from('events')
          .insert({
            ...event,
            server_recorded_at: new Date().toISOString(),
            tsa_token: null,
          })
          .select()
          .single()
        if (!error) return json({ event: inserted, deduplicated: false }, 201)
        insertError = error
      }

      // The agreement is not in a state where this event can follow. Raised
      // by `enforce_performance_order`, inside the insert's own transaction
      // and under a lock on the contract row — see that migration for why an
      // Edge-side check would not have been enough.
      //
      // Answered here rather than falling through to `insert_failed`/500,
      // which is what a migration alone would have produced: a refusal that
      // reads as a server fault teaches the caller to retry something that
      // can never succeed. It is deliberately NOT routed into the retry below
      // — the loop exists for a contested chain tip, and retrying a
      // wrong-state refusal does nothing the caller did not already do. (Not
      // "refused identically forever": a later re-assertion after a rejection
      // legitimately changes the state. What is wrong is retrying it here,
      // automatically, inside one request.)
      const fault = eventWriteFault(insertError.code)

      // The contract was deleted while this request was in flight.
      //
      // WHAT THIS ANSWERS
      // The handler read the contract and authorised the caller near the top;
      // the owner may legally delete an unaccepted draft that carries no
      // evidence, and while this insert has not landed it carries none. The
      // event used to land anyway, against a parent that was gone — text
      // `contract_id`, no foreign key, and nothing to refuse it. Permanent
      // evidence for an agreement no party can ever reach again.
      //
      // Closed in the database, under a lock on the contract row, because
      // that is the only place the answer stays true between the check and
      // the write: enforce_event_parent_contract, 20261108121000. Here there
      // is only the reply, which is deliberately not `contract_not_found`:
      // the contract WAS found, this request began against it, and a log that
      // cannot tell "never existed" from "deleted under you" cannot show a
      // deletion taking effect. Not retried — nothing brings it back.
      if (fault === 'contract_gone') {
        return json({ error: 'contract_deleted', detail: insertError.message }, 409)
      }

      // The same rule as the pre-check above, enforced where it holds: inside
      // the insert's own transaction, under the lock on the contract row
      // (enforce_event_created_at_follows, 20261108121500). Reaching it means
      // an event landed between the pre-check and this insert, so a retry is
      // right — it re-reads the tip and stamps a new time. A clock that is
      // genuinely behind exhausts the loop and is answered below.
      if (fault === 'clock_behind_chain') {
        clockRefusal = insertError.message
        continue
      }

      if (fault === 'wrong_state') {
        // ...unless this IS the operation that moved the state. Two requests
        // carrying the same idempotency key can both miss the lookup above;
        // one inserts and changes the state, the other waits on the lock and
        // is then refused by the trigger for a state its own twin created.
        // Answering 409 there would break the contract that a retry of one
        // operation returns what was written. Codex found this, 2026-11-06.
        //
        // Matched on type and actor as well as the key, so a different
        // operation that happens to reuse a key is still refused rather than
        // handed someone else's event.
        //
        // Not for a guest: append_guest_event already looked for the twin
        // under the lock, after the credential, so a TF001 there is genuine,
        // and looking again here would be a replay outside that check.
        if (idempotency_key && actor.role !== 'guest_hirer') {
          const twinRead = await admin
            .from('events')
            .select('*')
            .eq('contract_id', contract_id)
            .eq('idempotency_key', idempotency_key as string)
            .maybeSingle()
          // Fail closed, as the pre-check does: a failed read cannot tell a
          // twin from no twin (Task 94).
          const twinOutcome = ownerKeyedOutcome(twinRead, { type, actorId: actor.actorId, credentialId: null })
          if (twinOutcome === 'lookup_failed') return json({ error: 'lookup_failed' }, 500)
          if (twinOutcome === 'replay') return json({ event: twinRead.data, deduplicated: true }, 200)
        }
        return json({
          error: 'wrong_state_for_event_type',
          detail: insertError.message,
          hint: insertError.hint ?? null,
        }, 409)
      }

      // 23505 on the fork index means another event claimed this tip first.
      // Re-read the tip and try again.
      if (fault === 'tip_taken') {
        // A guest retries instead, so the next attempt answers the key through
        // append_guest_event, under the lock and after the credential.
        if (actor.role !== 'guest_hirer' && insertError.message?.includes('events_idempotency_idx')) {
          // The same disclosure as the lookup above, reached the other way.
          // This branch runs when a row under the key was committed between
          // that lookup and this insert, so the row it finds is exactly as
          // likely to be the other party's — and until now it was returned
          // raw, without asking whose it was. Narrower than the lookup path,
          // and the same leak.
          const racedRead = await admin
            .from('events')
            .select('*')
            .eq('contract_id', contract_id)
            .eq('idempotency_key', idempotency_key as string)
            .maybeSingle()
          // Fail closed: a failed read used to loop and end as contention (Task 94).
          const racedOutcome = ownerKeyedOutcome(racedRead, { type, actorId: actor.actorId, credentialId: null })
          if (racedOutcome === 'lookup_failed') return json({ error: 'lookup_failed' }, 500)
          if (racedOutcome === 'replay') return json({ event: racedRead.data, deduplicated: true }, 200)
          if (racedOutcome === 'conflict') return json({ error: 'idempotency_key_in_use' }, 409)
        }
        continue
      }

      // Said out loud before the 500, because a 500 says nothing about which
      // of a dozen things went wrong and this one is a misconfigured server
      // rather than a bad request. See isolationFaultLine.
      const isolationFault = isolationFaultLine('log-event', insertError)
      if (isolationFault) console.error(isolationFault)

      return json({ error: 'insert_failed', detail: insertError.message }, 500)
    }

    if (clockRefusal) {
      // Not contention. This isolate's clock is not ahead of the chain, and
      // no number of retries fixes that. Said plainly so it is diagnosed as
      // the infrastructure fault it is rather than as a busy contract.
      return json({ error: 'clock_behind_chain', detail: clockRefusal }, 409)
    }
    return json({ error: 'chain_contention' }, 409)

  } catch (err) {
    return json({ error: 'internal_error', detail: String(err) }, 500)
  }
})
