// supabase/functions/reissue-guest-access/index.ts
//
// Give the counterparty a working credential again, on the owner's authority.
//
// THE PROBLEM THIS SOLVES
// A guest Hirer's guest_access_token exists in one place only: the localStorage
// of the browser they accepted in. The invite token is single-use and spent,
// send-acceptance-email is deleted, and no URL reopens the guest view. Clear
// the browser, change device, or accept in a private window, and the
// counterparty can never confirm delivery or report payment again — while the
// owner's side waits on a review that cannot arrive. The chain is untouched by
// any of this. What was lost is a cache.
//
// WHY THE OWNER AND NOT THE EMAIL
// Letting a signed-in account whose email matches contracts.hirer_email act as
// the guest was considered and rejected: that address is typed by the guest at
// acceptance and recorded as unverified, so it would move authorisation from a
// secret the owner handed over to a string the counterparty chose, and would
// admit a mistyped address, a shared mailbox, or anyone the guest named. Here
// the authority is the owner's, exactly as it was for the original invite, and
// no new principal is created — an owner can already mint guest access by
// accepting their own invite.
//
// A SIDE EFFECT WORTH NAMING
// The new token overwrites the old, so this is also the first way to revoke a
// guest credential that has leaked. There was none before.
//
// Deploy:
//   npx supabase functions deploy reissue-guest-access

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
  acceptedSnapshotVersion, buildEventRecord,
} from '../_shared/eventRecord.ts'
import { assuranceFromClaims, claimsFromVerifiedJwt } from '../_shared/authAssurance.ts'
import {
  GUEST_ACCESS_TOKEN_TTL_DAYS, createdAtFollows, eventWriteFault, isolationFaultLine,
} from '../_shared/eventWriteRules.ts'

// CORS is per request now, from ../_shared/cors.ts: the allowed origin depends
// on who asked, so there is no constant to share. A caller that sends no Origin
// — every server-side client, including the harnesses and anything following
// /agent-protocol.md — is unaffected. The header list lives there too, as one
// union for all four functions; see that file for why that is safer than a
// per-function list.

// Recorded so the chain shows that the credential changed hands, and when.
// Without it a reissue is invisible, and a reader cannot tell whether the
// guest events after it came from the same person as the ones before — which
// is precisely the kind of gap this product exists to close. It is in
// log-event's SERVER_RECORDED_TYPES, so no party can assert it themselves.
const REISSUE_TYPE = 'access.reissued'

// Matches what validate-invite-token issues at acceptance. The clock restarts:
// a counterparty who needed a new credential needs the same window the first
// one had, not whatever was left of it.
// GUEST_ACCESS_TOKEN_TTL_DAYS now comes from ../_shared/eventWriteRules.ts,
// which also holds the check that enforces it. It was 90 here and 90 there.

const MAX_CHAIN_RETRIES = 5

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const STATUS_RESPONSES: Record<string, { error: string, status: number }> = {
  not_found:    { error: 'contract_not_found', status: 404 },
  not_owner:    { error: 'not_the_owner',      status: 403 },
  // Before acceptance there is no counterparty to issue to, and the invite
  // token is still live and still the right thing to re-share. Minting a guest
  // credential here would be a way into the agreement that skips accepting it.
  not_accepted:              { error: 'not_accepted',              status: 409 },
  // OD-4 A: an agreement accepted by a verified counterpart account cannot be
  // reissued a guest capability token; the bound account is authoritative.
  counterpart_account_bound: { error: 'counterpart_account_bound', status: 409 },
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


  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') return json({ error: 'invalid_body' }, 400)

    const { contract_id } = body as Record<string, unknown>
    if (typeof contract_id !== 'string' || !UUID_RE.test(contract_id)) {
      return json({ error: 'contract_not_found' }, 404)
    }

    const admin = createClient(
      Deno.env.get('SUPABASE_URL') ?? '',
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '',
    )

    // Who is asking. Only an account session can reissue; there is no guest
    // path here on purpose, since a guest who still holds a working token does
    // not need one and a guest who does not cannot prove anything.
    const authHeader = req.headers.get('Authorization')
    if (!authHeader?.startsWith('Bearer ')) return json({ error: 'not_the_owner' }, 403)
    const { data: userData, error: userError } = await admin.auth.getUser(
      authHeader.slice('Bearer '.length))
    if (userError || !userData?.user || userData.user.is_anonymous) {
      return json({ error: 'not_the_owner' }, 403)
    }
    const earnerUserId = userData.user.id
    // Read only after getUser accepted the token, and cross-checked against the
    // identity it returned.
    const ownerAssurance = assuranceFromClaims(
      claimsFromVerifiedJwt(authHeader.slice('Bearer '.length), earnerUserId))

    const { data: contract, error: contractError } = await admin
      .from('contracts')
      .select('id, project_name, dod, amount_jpy, amount_minor, currency, deadline, performed_by, '
        + 'earner_display_name, earner_user_id, counterpart_account_id, invited_hirer_email, hirer_email, '
        + 'invite_token_used_at')
      .eq('id', contract_id)
      .maybeSingle()

    if (contractError) return json({ error: 'lookup_failed' }, 500)
    if (!contract) return json({ error: 'contract_not_found' }, 404)
    // Checked here for a clear answer, and again inside the transaction
    // because that function is SECURITY DEFINER and must not trust its caller.
    if (contract.earner_user_id !== earnerUserId) return json({ error: 'not_the_owner' }, 403)
    if (contract.counterpart_account_id) return json({ error: 'counterpart_account_bound' }, 409)

    const guestAccessToken = crypto.randomUUID()
    const guestAccessTokenExpiresAt = new Date(
      Date.now() + GUEST_ACCESS_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
    ).toISOString()

    // See log-event for what this guards. The same rule has to hold here: a
    // reissue is an event in the same chain, read back by the same readers,
    // and this function is as likely as any other to run on an isolate whose
    // clock is not ahead of the chain tip.
    let clockRefusal: string | null = null

    // The version this agreement was accepted under.
    //
    // `mustBeAccepted: true` unconditionally, because a reissue replaces an
    // ALREADY-ACCEPTED counterparty's credential — there is no such thing as
    // reissuing access to a draft, and the RPC below checks the row state
    // itself. So a missing acceptance event here is not "nothing is pinned
    // yet", it is "the evidence this act refers to cannot be found", and the
    // helper refuses. Codex's finding 3 on the re-review: the helper used to
    // default in that case and this function appended against the assumption.
    //
    // Read once rather than per attempt, unlike log-event: this function only
    // ever appends after an acceptance, so there is no draft-then-accepted
    // transition for a retry to cross. The acceptance's version cannot change
    // under it — an acceptance is written once and the chain is append-only.
    const accepted = await acceptedSnapshotVersion(admin, contract_id, { mustBeAccepted: true })
    if ('error' in accepted) return json({ error: accepted.error }, 409)

    for (let attempt = 0; attempt < MAX_CHAIN_RETRIES; attempt++) {
      const { data: tip } = await admin
        .from('events')
        .select('event_hash, created_at')
        .eq('contract_id', contract_id)
        .not('event_hash', 'is', null)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(1)
        .maybeSingle()

      const prevHash = tip?.event_hash ?? GENESIS_HASH

      // Built the same way every other event is, so a reissue is the same kind
      // of object as an acceptance or an assertion and a verifier needs no
      // special case for it. The payload carries nothing a party asserted —
      // the event's own type is the whole statement.
      const event = await buildEventRecord({
        type: REISSUE_TYPE,
        contract,
        actorId: earnerUserId,
        party: 'earner',
        assurance: ownerAssurance,
        payload: {},
        prevEventHash: prevHash,
        agreementSnapshotVersion: accepted.version,
      })

      // Abandoned rather than written: a stamp that is not later than its
      // predecessor's inverts the order every reader of this chain uses, and
      // it is inside the event hash, so it cannot be corrected later.
      if (!createdAtFollows(tip?.created_at as string | null | undefined, event.created_at)) {
        clockRefusal = `chain tip is stamped ${(tip?.created_at as string | null) ?? '(none)'}`
        continue
      }
      clockRefusal = null

      const { data: result, error: rpcError } = await admin.rpc('reissue_guest_access', {
        p_contract_id:         contract_id,
        p_earner_user_id:      earnerUserId,
        p_guest_token:         guestAccessToken,
        p_guest_token_expires: guestAccessTokenExpiresAt,
        p_prev_event_hash:     prevHash,
        p_event:               event,
      })

      if (rpcError) {
        // The ordering rule, refused inside the transaction rather than by the
        // pre-check above (enforce_event_created_at_follows, 20261108121500).
        // Retried for the same reason log-event retries it: the next attempt
        // reads the tip again and stamps a new time.
        if (eventWriteFault(rpcError.code) === 'clock_behind_chain') {
          clockRefusal = rpcError.message
          continue
        }
        const isolationFault = isolationFaultLine('reissue-guest-access', rpcError)
        if (isolationFault) console.error(isolationFault)

        return json({ error: 'reissue_failed', detail: rpcError.message }, 500)
      }

      const mapped = STATUS_RESPONSES[result?.status as string]
      if (mapped) return json({ error: mapped.error }, mapped.status)

      // Another event landed between reading the tip and the transaction.
      // Re-read and rebuild rather than linking to a predecessor that is no
      // longer last.
      if (result?.status === 'chain_conflict') continue

      if (result?.status !== 'reissued') return json({ error: 'reissue_failed' }, 500)

      return json({
        contract_id,
        guest_access_token: guestAccessToken,
        expires_at:         guestAccessTokenExpiresAt,
        event_id:           result.event?.id ?? null,
      }, 200)
    }

    if (clockRefusal) {
      return json({ error: 'clock_behind_chain', detail: clockRefusal }, 409)
    }
    return json({ error: 'chain_contention' }, 409)

  } catch (err) {
    return json({ error: 'internal_error', detail: String(err) }, 500)
  }
})
