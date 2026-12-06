// supabase/functions/_shared/delegatedCounterpartAppendHandler.ts
//
// Row 12, slice R12-5: authoritative delegated-append dispatch and pure
// counterpart_account append handler used directly by `log-event/index.ts`.
//
// Invariants (docs/plans/row12-counterpart-delegated.md §4.2, §6 R12-5, OD-1..OD-6):
//   - Independent default-off flags: `ENTRY_DELEGATED_APPEND` (owner) and
//     `ENTRY_DELEGATED_COUNTERPART_APPEND` (counterpart) -> 503 when off.
//   - Authorizes under SQL lock (`authorize_delegated_counterpart_append` POST
//     RPC) BEFORE any privileged service-role read of `contracts` or `events`,
//     and re-checks authoritatively inside `append_delegated_counterpart_event`.
//   - Uniform `403 delegation_refused` on every counterpart authorization
//     refusal (including `wrong_party_for_event_type`, logged internally only);
//     zero fallback to owner or guest credentials.
//   - Zero `secret_hash`, `invite_token`, or `guest_access_token` in GET URLs.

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
  authorizeCounterpart: (args: {
    p_contract_id: string
    p_credential_id: string
    p_secret_hash: string
    p_type: string
  }) => Promise<CounterpartAppendRpcResult>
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
  verifyDisabledOwner?: () => Promise<CounterpartAppendRpcResult>
  warn?: (line: string) => void
  error?: (line: string) => void
  now?: () => Date
  maxRetries?: number
}

export type DelegatedDispatchDeps = CounterpartAppendDeps & {
  ownerFlagValue: string | undefined
  counterpartFlagValue: string | undefined
  publishableKeysEnv: string | undefined
  replayOwner: (args: {
    p_contract_id: string
    p_credential_id: string
    p_secret_hash: string
    p_type: string
    p_idempotency_key: string | null
  }) => Promise<CounterpartAppendRpcResult>
  continueOwner: (
    grant: { credentialId: string, secretHash: string },
    replay: CounterpartAppendRpcResult,
  ) => Promise<Response>
}

/**
 * Execute the counterpart_account delegated append path:
 *   1. Pre-authorize under SQL lock (`authorize_delegated_counterpart_append`)
 *      BEFORE any privileged service-role read of `contracts` or `events`.
 *   2. Read contract + tip, build canonical v5 proposal, and call
 *      `append_delegated_counterpart_event` (which re-checks everything under lock).
 *   3. Normalize all counterpart authorization refusals (including
 *      `wrong_party_for_event_type`) to uniform `403 delegation_refused`.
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
    if (status === 'agreement_unavailable') return json({ error: 'accepted_version_unsupported' }, 409)
    // Section 4.2: performed_by party restriction is part of counterpart append
    // authorization and returns uniform 403 delegation_refused (reason logged).
    if (status === 'wrong_party_for_event_type') return refuse('wrong_party_for_event_type')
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
      logError('[log-event] delegated counterpart append functions are missing: apply 20261211130000 and 20261211140000 before enabling')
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

  // AUTHORIZE BEFORE READING ANYTHING ABOUT THE DEAL.
  {
    const auth = await db.authorizeCounterpart({
      p_contract_id: op.contractId,
      p_credential_id: grant.credentialId,
      p_secret_hash: grant.secretHash,
      p_type: op.type,
    })
    if (auth.error) return rpcFault(auth.error)
    if (auth.data?.status !== 'authorized') {
      if (auth.data?.status === 'issuer_kind' && deps.verifyDisabledOwner) {
        const ownerAuth = await deps.verifyDisabledOwner()
        if (ownerAuth.error) {
          if (ownerAuth.error.code === 'PGRST202') {
            logError('[log-event] replay_delegated_event is missing while verifying disabled owner issuer')
            return refuse('owner_auth_unavailable')
          }
          const isolationFault = isolationFaultLine('log-event', ownerAuth.error)
          if (isolationFault) logError(isolationFault)
          return json({ error: 'lookup_failed' }, 500)
        }
        if (ownerAuth.data?.status === 'none') {
          return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
        }
        return answer(ownerAuth.data?.status, undefined) ?? json({ error: 'lookup_failed' }, 500)
      }
      return answer(auth.data?.status, undefined) ?? json({ error: 'lookup_failed' }, 500)
    }
  }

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
 * Authoritative delegated append dispatch called directly by `log-event/index.ts`.
 * Enforces independent flag isolation for `ENTRY_DELEGATED_APPEND` (owner) and
 * `ENTRY_DELEGATED_COUNTERPART_APPEND` (counterpart) with zero pre-authorization
 * deal reads on either path.
 */
export async function dispatchDelegatedAppend(
  req: Request,
  body: Record<string, unknown>,
  op: CounterpartAppendOp,
  deps: DelegatedDispatchDeps,
): Promise<Response> {
  const { json } = deps
  const logWarn = deps.warn ?? ((line: string) => console.warn(line))
  const logError = deps.error ?? ((line: string) => console.error(line))
  const ownerEnabled = deps.ownerFlagValue === 'on'
  const counterpartEnabled = deps.counterpartFlagValue === 'on'

  if (!ownerEnabled && !counterpartEnabled) {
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
  const credentialId = delegation.delegated && delegation.ok ? delegation.credentialId : null
  const loggedContractId = UUID_RE.test(op.contractId) ? op.contractId : null
  const refuse = (reason: string) => {
    logWarn(JSON.stringify({
      fn: 'log-event',
      delegated_refusal: reason,
      contract_id: loggedContractId,
      credential_id: credentialId,
    }))
    return json({ error: DELEGATION_REFUSED.error }, DELEGATION_REFUSED.status)
  }

  if (!delegation.delegated || !delegation.ok) {
    return refuse(delegation.delegated ? delegation.reason : 'not_delegated')
  }
  if (!DELEGATED_TYPES.has(op.type)) return refuse('allowlist')
  if (loggedContractId === null) return refuse('grant_unknown')

  const grant = { credentialId: delegation.credentialId, secretHash: delegation.secretHash }

  if (!ownerEnabled) {
    return executeCounterpartDelegatedAppend(grant, op, {
      ...deps,
      verifyDisabledOwner: () => deps.replayOwner({
        p_contract_id: op.contractId,
        p_credential_id: grant.credentialId,
        p_secret_hash: grant.secretHash,
        p_type: op.type,
        p_idempotency_key: null,
      }),
    })
  }

  const replay = await deps.replayOwner({
    p_contract_id: op.contractId,
    p_credential_id: grant.credentialId,
    p_secret_hash: grant.secretHash,
    p_type: op.type,
    p_idempotency_key: op.idempotencyKey,
  })
  if (!replay.error && replay.data?.status === 'issuer_kind') {
    if (!counterpartEnabled) {
      const cpAuth = await deps.db.authorizeCounterpart({
        p_contract_id: op.contractId,
        p_credential_id: grant.credentialId,
        p_secret_hash: grant.secretHash,
        p_type: op.type,
      })
      if (cpAuth.error) {
        if (cpAuth.error.code === 'PGRST202') {
          logError('[log-event] authorize_delegated_counterpart_append is missing while verifying disabled counterpart issuer')
          return refuse('counterpart_auth_unavailable')
        }
        const isolationFault = isolationFaultLine('log-event', cpAuth.error)
        if (isolationFault) logError(isolationFault)
        return json({ error: 'lookup_failed' }, 500)
      }
      const cpStatus = cpAuth.data?.status
      if (cpStatus === 'authorized') {
        return json({ error: DELEGATED_UNAVAILABLE.error }, DELEGATED_UNAVAILABLE.status)
      }
      if (cpStatus === 'wrong_party_for_event_type') {
        return refuse('wrong_party_for_event_type')
      }
      if (cpStatus === 'gate_missing') {
        logError(JSON.stringify({ fn: 'log-event', v5_gate_missing: true, contract_id: loggedContractId }))
      }
      const refused = refusalAnswer(cpStatus ?? '')
      if (refused === DELEGATION_REFUSED) return refuse(cpStatus as string)
      if (refused) return json({ error: refused.error }, refused.status)
      return json({ error: 'lookup_failed' }, 500)
    }
    return executeCounterpartDelegatedAppend(grant, op, deps)
  }

  return deps.continueOwner(grant, replay)
}
