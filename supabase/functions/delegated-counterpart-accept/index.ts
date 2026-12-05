// supabase/functions/delegated-counterpart-accept/index.ts
//
// Row 11, slice R11-5: the counterpart AI one-shot acceptance (Decisions.md
// 2026-12-04 "Row 11", D1-D7). An agent holding a counterpart_account grant
// with the `accept` scope accepts the invited deal in one request.
//
// AUTHORITY
// `apikey: <publishable key>` is transport only; the grant travels in
// `x-trustflow-grant` and only the SHA-256 of its secret leaves this function
// (_shared/delegatedAuth.ts). An Authorization header or a guest token makes
// the request mixed and refused. There is NO fallback: this route never reads a
// user session, never calls the guest acceptance (accept_invitation), and a
// refusal here is final; an agent must not retry through validate-invite-token.
// Every decision is the database's, under its locks, in the two reviewed RPCs
// (20261209130000): accept_invitation_delegated and counterpart_accept_receipt.
//
// WHAT THIS FUNCTION READS TO BUILD THE PROPOSAL (no new access):
//   - invite_acceptance_context: the same RPC the guest accept uses (terms,
//     row version, chain tip, invited address);
//   - the grant's issuer_id, by credential id AND deal AND the secret's hash,
//     through service_role's existing SELECT on entry_agent_credentials; so it
//     is learned only by a caller holding the secret, and re-checked under lock;
//   - the recorded address is NOT read from auth.users: the writer accepts only
//     when normalized(account email) = normalized(invited address) (C3) and
//     records that value, so it is the invited address under the frozen
//     normalization (normalizedAccountEmail; TS<->SQL parity in R11-2).
//
// ANSWERS
// 201 accepted / 200 replayed (the authorized receipt, same intent only);
// 400 invalid_body / authority_is_server_derived / invalid_counterparty_name;
// 405; 409 terms_check_unsupported / terms_changed / intent_mismatch /
// contract_changed; 403 delegation_refused for every authorization refusal,
// every receipt not_found (no oracle) and every expiry. No 410: the reviewed
// SQL cannot establish an UNUSED-INVITE expiry specifically under its locks
// (the writer's 'expired' also names a grant's expiry, a receipt miss has
// several causes, and the pre-read is unlocked), so an expired invite is not
// told apart (Codex R11-5 NO-GO 2); 503 delegated_accept_unavailable (route off,
// gate closed, RPC absent); 500 internal_error. Neither success shape carries a
// guest capability (D2). Log lines carry a fixed reason and validated ids only.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.99.1'
import { corsHeaders } from '../_shared/cors.ts'
import { DELEGATION_REFUSED, delegatedAdmission, publishableKeys } from '../_shared/delegatedAuth.ts'
import { buildCounterpartAcceptanceV5, normalizedAccountEmail, validCounterpartyName } from '../_shared/delegatedEvent.ts'

export const DELEGATED_ACCEPT_UNAVAILABLE = { error: 'delegated_accept_unavailable', status: 503 } as const
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const HEX64 = /^[0-9a-f]{64}$/
function constantTimeHexEq(a: string, b: string): boolean {
  if (!HEX64.test(a) || !HEX64.test(b)) return false
  let diff = 0
  for (let i = 0; i < 64; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
const NO_STORE = 'private, no-store'
const MAX_ATTEMPTS = 3
const ALLOWED_KEYS = new Set(['invite_token', 'shown_terms_digest', 'shown_terms_version', 'counterparty_name'])
const AUTHORITY_KEYS = ['hirer_email', 'credential_id', 'issuer_kind', 'actor_id', 'contract_id', 'accept', 'issuer_id']
// Resolver / precheck refusals: one uniform 403. 'expired' is here too: from
// the writer it can be the GRANT's expiry, so it is never read as the invite's.
const AUTHORIZATION_REFUSALS = new Set([
  'malformed', 'invite_unknown', 'grant_unknown', 'secret_mismatch', 'issuer_kind', 'issuer_is_owner', 'revoked',
  'expired', 'scope', 'invite_generation', 'account', 'account_email', 'account_bound', 'not_found',
])
const GATE_STATES = new Set(['gate_closed', 'gate_missing'])
const RETRYABLE = new Set(['contract_changed', 'chain_conflict', 'clock_window'])

Deno.serve(async (req: Request) => {
  const cors = corsHeaders(req)
  if (req.method === 'OPTIONS') return new Response('ok', { headers: { ...cors, 'Cache-Control': NO_STORE } })
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body), {
    status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': NO_STORE },
  })
  const log = (level: 'warn' | 'error', fields: Record<string, unknown>) =>
    console[level](JSON.stringify({ fn: 'delegated-counterpart-accept', ...fields }))
  const unavailable = () => json({ error: DELEGATED_ACCEPT_UNAVAILABLE.error }, DELEGATED_ACCEPT_UNAVAILABLE.status)

  try {
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
    if (Deno.env.get('ENTRY_DELEGATED_ACCEPT') !== 'on') return unavailable()

    // ── Body: shape only, the same answer for every deal ──
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_body' }, 400)
    if (AUTHORITY_KEYS.some(k => k in body)) return json({ error: 'authority_is_server_derived' }, 400)
    if (Object.keys(body).some(k => !ALLOWED_KEYS.has(k))
        || typeof body.invite_token !== 'string' || !UUID.test(body.invite_token.toLowerCase())) {
      return json({ error: 'invalid_body' }, 400)
    }
    // D4: an agent must present an explicit v2 digest of the terms it was shown.
    if (body.shown_terms_version !== 2 || typeof body.shown_terms_digest !== 'string' || !HEX64.test(body.shown_terms_digest)) {
      return json({ error: 'terms_check_unsupported' }, 409)
    }
    const counterpartyName = body.counterparty_name ?? null
    if (!validCounterpartyName(counterpartyName)) return json({ error: 'invalid_counterparty_name' }, 400)
    const invite: string = body.invite_token
    const digest: string = body.shown_terms_digest

    // ── Admission: the grant and the publishable key, nothing else ──
    const delegation = await delegatedAdmission(req.headers, publishableKeys(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS')))
    const credentialId = delegation.delegated && delegation.ok ? delegation.credentialId : null
    let contractId: string | null = null
    const refuse = (reason: string) => {
      log('warn', { delegated_accept_refusal: reason, contract_id: contractId, credential_id: credentialId })
      return json({ error: DELEGATION_REFUSED.error }, DELEGATION_REFUSED.status)
    }
    if (!delegation.delegated) return refuse('not_delegated')
    if (!delegation.ok) return refuse(delegation.reason)

    const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
    const fault = (reason: string) => {
      log('error', { delegated_accept_fault: reason, contract_id: contractId, credential_id: credentialId })
      return json({ error: 'internal_error' }, 500)
    }
    const rpcError = (error: { code?: string } | null) =>
      error?.code === 'PGRST202' ? (log('error', { delegated_accept_fault: 'rpc_missing', contract_id: contractId }), unavailable())
        : fault('rpc_error')

    // The authorized receipt: for a consumed invite, a retry, or an invite the
    // unlocked pre-read saw as expired (it may have been accepted since).
    const receipt = async (): Promise<Response> => {
      const { data, error } = await admin.rpc('counterpart_accept_receipt', {
        p_invite_token: invite, p_credential_id: delegation.credentialId, p_secret_hash: delegation.secretHash,
        p_shown_terms_digest: digest, p_counterparty_name: counterpartyName,
      })
      if (error) return rpcError(error)
      const status = data?.status
      if (status === 'replayed') {
        // The contract id comes from the validated receipt event, never from a
        // pre-read (which, for a used invite, never read the contract).
        const ev = data?.event
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)
            || typeof ev.contract_id !== 'string' || !UUID.test(ev.contract_id)
            || typeof ev.id !== 'string' || !UUID.test(ev.id)
            || ev.type !== 'dod.consent_recorded' || ev.hash_version !== 5
            || ev.issuer_kind !== 'counterpart_account' || ev.credential_id !== delegation.credentialId
            || ev.idempotency_key !== `acceptance:${ev.contract_id}`
            || (contractId !== null && ev.contract_id !== contractId)) {
          return fault('receipt_shape')
        }
        contractId = ev.contract_id
        return json({ status: 'replayed', contract_id: ev.contract_id, event: ev }, 200)
      }
      if (status === 'intent_mismatch') return json({ error: 'intent_mismatch' }, 409)
      if (GATE_STATES.has(status)) return unavailable()
      if (AUTHORIZATION_REFUSALS.has(status)) return refuse(status)
      return fault('unexpected_receipt_status')
    }

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { data: context, error: contextError } = await admin.rpc('invite_acceptance_context', { p_invite_token: invite })
      if (contextError) return rpcError(contextError)
      // Never a public answer on its own (Codex T281 H1): a used or expired
      // invite goes to the authorized receipt; an unknown one is a refusal.
      if (context?.status === 'already_used' || context?.status === 'expired') return await receipt()
      if (context?.status !== 'ok') return refuse('invite_unknown')
      const contract = context.contract as Record<string, unknown>
      contractId = typeof contract?.id === 'string' && UUID.test(contract.id) ? contract.id : null
      if (contractId === null) return fault('context_shape')

      // Look up by non-secret ids only so secret_hash never enters a PostgREST
      // GET URL query string (edge_logs records request.search in plaintext);
      // verify secret_hash in constant time inside Deno before using issuer_id.
      const { data: grant, error: grantError } = await admin.from('entry_agent_credentials')
        .select('issuer_id,secret_hash').eq('id', delegation.credentialId).eq('contract_id', contractId)
        .maybeSingle()
      if (grantError) return fault('grant_lookup')
      if (!grant || typeof grant.secret_hash !== 'string' || !constantTimeHexEq(grant.secret_hash, delegation.secretHash)
          || typeof grant.issuer_id !== 'string' || !UUID.test(grant.issuer_id)) return refuse('grant_unknown')
      const issuerEmail = normalizedAccountEmail(contract.invited_hirer_email)
      if (issuerEmail === null) return refuse('account_email')

      let proposal
      try {
        proposal = await buildCounterpartAcceptanceV5({
          contract, issuerId: grant.issuer_id, issuerEmail, credentialId: delegation.credentialId,
          counterpartyName, prevEventHash: typeof context.chain_tip === 'string' ? context.chain_tip : null,
        })
      } catch {
        return fault('proposal')
      }
      // Authority never rides in the proposal: the writer derives it.
      const { hash_version: _v, credential_id: _c, issuer_kind: _k, ...event } = proposal

      const { data, error } = await admin.rpc('accept_invitation_delegated', {
        p_invite_token: invite, p_credential_id: delegation.credentialId, p_secret_hash: delegation.secretHash,
        p_row_version: context.row_version, p_shown_terms_digest: digest, p_counterparty_name: counterpartyName,
        p_event: event,
      })
      if (error) return rpcError(error)
      const status = data?.status
      if (status === 'accepted') return json({ status: 'accepted', contract_id: contractId, event: data.event }, 201)
      if (status === 'already_used') return await receipt()
      if (status === 'terms_changed') return json({ error: 'terms_changed' }, 409)
      if (RETRYABLE.has(status)) continue
      if (GATE_STATES.has(status)) return unavailable()
      if (AUTHORIZATION_REFUSALS.has(status)) return refuse(status)
      // binding_mismatch or anything unknown: this build and the database disagree.
      return fault(status === 'binding_mismatch' ? 'binding_mismatch' : 'unexpected_status')
    }
    return json({ error: 'contract_changed' }, 409)
  } catch {
    log('error', { delegated_accept_fault: 'unexpected_throw' })
    return json({ error: 'internal_error' }, 500)
  }
})
