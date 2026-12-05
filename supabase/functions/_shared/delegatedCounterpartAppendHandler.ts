// supabase/functions/_shared/delegatedCounterpartAppendHandler.ts
//
// Row 12, slice R12-5: pure handler for counterpart_account delegated append
// inside `log-event`.
//
// Invariants (docs/plans/row12-counterpart-delegated.md §4, §6 R12-5, OD-1..OD-6):
//   - Default-off behind `ENTRY_DELEGATED_COUNTERPART_APPEND === 'on'` -> 503.
//   - Calls `public.append_delegated_counterpart_event` via POST RPC only;
//     never puts `secret_hash`, `invite_token`, or `guest_access_token` in any
//     PostgREST GET query string.
//   - Uniform `403 delegation_refused` on every authorization refusal; never
//     falls back to owner or guest credentials.
//   - Strictly post-accept (`invite_token_used_at` set, state not in
//     PRE_ACCEPTANCE_STATES, `counterpart_account_id` set and != `earner_user_id`),
//     verified both before proposal build and authoritatively under SQL lock.

import {
  DELEGATED_UNAVAILABLE, DELEGATION_REFUSED, delegatedAdmission, publishableKeys, refusalAnswer,
} from './delegatedAuth.ts'
import {
  DELEGATED_TYPES, buildDelegatedCounterpartEventV5, inDelegatedDomain,
} from './delegatedEvent.ts'
import { PRE_ACCEPTANCE_STATES } from './eventRecord.ts'
import { isolationFaultLine } from './eventWriteRules.ts'

const MAX_CHAIN_RETRIES = 5
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export type CounterpartAppendRpcResult = {
  data: { status?: string, event?: unknown } | null
  error: { code?: string, message?: string } | null
}

export type CounterpartAppendDb = {
  readContract: (contractId: string) => Promise<{
    data: Record<string, unknown> | null
    error: { code?: string, message?: string } | null
  }>
  readTipHash: (contractId: string) => Promise<{
    data: { event_hash?: string | null } | null
    error: { code?: string, message?: string } | null
  }>
  appendCounterpart: (args: {
    p_contract_id: string
    p_credential_id: string
    p_secret_hash: string
    p_performed_by: 'creator' | 'counterparty'
    p_hashed_inputs: { dod: unknown, agreement: unknown }
    p_event: Record<string, unknown>
  }) => Promise<CounterpartAppendRpcResult>
}

export type CounterpartAppendOp = {
  type: string
  contractId: string
  payload: unknown
  idempotencyKey: string | null
}

export type CounterpartAppendDeps = {
  db: CounterpartAppendDb
  json: (body: unknown, status: number) => Response
  warn?: (line: string) => void
  error?: (line: string) => void
  now?: () => Date
  maxRetries?: number
}

/**
 * Execute the counterpart_account delegated append loop once admission & body
 * shape have already been validated (used both by `log-event` after owner/
 * counterpart dispatch and by standalone unit tests).
 */
export async function executeCounterpartDelegatedAppend(
  grant: { credentialId: string, secretHash: string },
  op: CounterpartAppendOp,
  deps: CounterpartAppendDeps,
): Promise<Response> {
  const { db, json } = deps
  const logWarn = deps.warn ?? ((line: string) => console.warn(line))
  const logError = deps.error ?? ((line: string) => console.error(line))
  const maxRetries = deps.maxRetries ?? MAX_CHAIN_RETRIES
  const loggedContractId = UUID_RE.test(op.contractId) ? op.contractId : null

  const refuse = (reason: string) => {
    logWarn(JSON.stringify({
      fn: 'log-event',
      delegated_refusal: reason,
      contract_id: loggedContractId,
      credential_id: grant.credentialId,
    }))
    return json({ error: DELEGATION_REFUSED.error }, DELEGATION_REFUSED.status)
  }

  const gateMissing = () => {
    logError(JSON.stringify({ fn: 'log-event', v5_gate_missing: true, contract_id: loggedContractId }))
  }

  const answer = (status: string | undefined, event: unknown): Response | null => {
    if (status === 'appended') return json({ event, deduplicated: false }, 201)
    if (status === 'replayed') return json({ event, deduplicated: true }, 200)
    if (status === 'idempotency_key_in_use') return json({ error: 'idempotency_key_in_use' }, 409)
    if (status === 'wrong_party_for_event_type') return json({ error: 'wrong_party_for_event_type' }, 403)
    if (status === 'agreement_unavailable') return json({ error: 'accepted_version_unsupported' }, 409)
    if (status === 'gate_missing') gateMissing()
    const refused = refusalAnswer(status ?? '')
    if (refused === DELEGATION_REFUSED) return refuse(status as string)
    if (refused) return json({ error: refused.error }, refused.status)
    if (status === 'reserved_fields_mismatch' || status === 'binding_mismatch') {
      logError(JSON.stringify({
        fn: 'log-event',
        delegated_fault: status,
        contract_id: loggedContractId,
        credential_id: grant.credentialId,
      }))
      return json({ error: 'insert_failed' }, 500)
    }
    return null
  }

  const rpcFault = (err: { code?: string, message?: string }): Response => {
    if (err.code === 'PGRST202') {
      logError('[log-event] delegated counterpart append functions are missing: apply 20261211130000 before enabling')
      return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
    }
    if ((err.code === '23514' && err.message?.includes('events_v5_writes_disabled'))
        || err.code === 'TF012' || err.code === 'TF013') {
      if (err.code === 'TF012') gateMissing()
      logError(JSON.stringify({ fn: 'log-event', delegated_closed: err.code, contract_id: loggedContractId }))
      return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
    }
    if (err.code === 'TF010' || err.code === 'TF011' || err.code === 'TF014') {
      logError(JSON.stringify({
        fn: 'log-event',
        delegated_fault: err.code,
        contract_id: loggedContractId,
        credential_id: grant.credentialId,
      }))
      return json({ error: 'insert_failed' }, 500)
    }
    if (err.code === 'TF001') return json({ error: 'wrong_state_for_event_type' }, 409)
    const isolationFault = isolationFaultLine('log-event', err)
    if (isolationFault) logError(isolationFault)
    return json({ error: 'insert_failed' }, 500)
  }

  if (!DELEGATED_TYPES.has(op.type)) return refuse('allowlist')
  if (loggedContractId === null) return refuse('grant_unknown')

  let last = 'chain_conflict'
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const { data: contract, error: contractError } = await db.readContract(op.contractId)
    if (contractError) return json({ error: 'lookup_failed' }, 500)
    if (!contract) return refuse('grant_unknown')
    if (!contract.invite_token_used_at || PRE_ACCEPTANCE_STATES.has(String(contract.state ?? ''))) {
      return refuse('not_accepted')
    }
    if (typeof contract.counterpart_account_id !== 'string' || !UUID_RE.test(contract.counterpart_account_id)) {
      return refuse('account_bound')
    }
    if (contract.counterpart_account_id === contract.earner_user_id) {
      return refuse('issuer_is_owner')
    }

    const tipRead = await db.readTipHash(op.contractId)
    if (tipRead.error) return json({ error: 'lookup_failed' }, 500)

    const proposal = await buildDelegatedCounterpartEventV5({
      type: op.type,
      contract,
      issuerId: contract.counterpart_account_id,
      credentialId: grant.credentialId,
      clientPayload: op.payload ?? {},
      prevEventHash: (tipRead.data?.event_hash as string | undefined) ?? null,
      idempotencyKey: op.idempotencyKey,
      acceptedVersion: 1,
      now: deps.now,
    })

    const { data, error } = await db.appendCounterpart({
      p_contract_id: op.contractId,
      p_credential_id: grant.credentialId,
      p_secret_hash: grant.secretHash,
      p_performed_by: proposal.performedBy,
      p_hashed_inputs: proposal.hashedInputs,
      p_event: proposal.event,
    })
    if (error) {
      if (error.code === '23505') { last = 'chain_conflict'; continue }
      if (error.code === 'TF003') { last = 'clock_window'; continue }
      return rpcFault(error)
    }
    const status = data?.status
    if (status === 'chain_conflict' || status === 'context_changed' || status === 'clock_window') {
      last = status
      continue
    }
    return answer(status, data?.event) ?? json({ error: 'insert_failed' }, 500)
  }

  if (last === 'clock_window') return json({ error: 'clock_skew' }, 409)
  if (last === 'context_changed') {
    logError(JSON.stringify({
      fn: 'log-event',
      delegated_context_exhausted: true,
      contract_id: loggedContractId,
      credential_id: grant.credentialId,
    }))
    return json({ error: 'context_changed' }, 409)
  }
  return json({ error: 'chain_contention' }, 409)
}

/**
 * Full counterpart-only delegated append entry point (flag + body + admission +
 * execution) for clean offline testing of the OD-6 A flag, admission refusals,
 * and end-to-end RPC dispatch.
 */
export async function handleCounterpartDelegatedAppend(
  req: Request,
  body: Record<string, unknown>,
  op: CounterpartAppendOp,
  deps: CounterpartAppendDeps & {
    flagValue: string | undefined
    publishableKeysEnv: string | undefined
  },
): Promise<Response> {
  const { json } = deps
  const logWarn = deps.warn ?? ((line: string) => console.warn(line))
  if (deps.flagValue !== 'on') {
    return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
  }
  if ('credential_id' in body || 'issuer_kind' in body) {
    return json({ error: 'authority_is_server_derived' }, 400)
  }
  if (op.payload !== undefined && op.payload !== null
      && (typeof op.payload !== 'object' || Array.isArray(op.payload))) {
    return json({ error: 'invalid_payload' }, 400)
  }
  if (!inDelegatedDomain(op.payload ?? {})) return json({ error: 'invalid_payload' }, 400)
  if (op.idempotencyKey === '') return json({ error: 'invalid_idempotency_key' }, 400)

  const delegation = await delegatedAdmission(req.headers, publishableKeys(deps.publishableKeysEnv))
  const loggedContractId = UUID_RE.test(op.contractId) ? op.contractId : null
  if (!delegation.delegated || !delegation.ok) {
    logWarn(JSON.stringify({
      fn: 'log-event',
      delegated_refusal: delegation.delegated ? delegation.reason : 'not_delegated',
      contract_id: loggedContractId,
      credential_id: null,
    }))
    return json({ error: DELEGATION_REFUSED.error }, DELEGATION_REFUSED.status)
  }

  return executeCounterpartDelegatedAppend(
    { credentialId: delegation.credentialId, secretHash: delegation.secretHash },
    op,
    deps,
  )
}
