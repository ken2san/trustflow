// supabase/functions/_shared/delegatedCounterpartReadHandler.ts
//
// Pure request handler for `delegated-counterpart-read` (Row 12, slice R12-3;
// docs/plans/row12-counterpart-delegated.md, Decisions.md 2026-12-05 OD-1..OD-6).
//
// Separated from `delegated-counterpart-read/index.ts` (Deno.serve + esm.sh)
// so offline Vitest unit tests can exercise every refusal, flag-off, cap,
// provenance, and log-privacy path directly.
//
// AUTHORITY & PRIVACY:
//   - Default-off behind `ENTRY_DELEGATED_COUNTERPART_READ === 'on'` (OD-6 A).
//   - `apikey: <publishable key>` is transport only; `x-trustflow-grant` carries
//     `<credential_id>.<secret>` and only SHA-256(secret) leaves this module.
//   - Any `Authorization` or `x-guest-access-token` header is refused as mixed
//     credentials (403 delegation_refused) with zero fallback.
//   - Calls ONLY the 12a POST RPC `read_delegated_counterpart_deal`; never
//     performs any PostgREST GET table query.
//   - Enforces a 2 MiB UTF-8 request cap AND a 2 MiB UTF-8 response cap; every
//     response carries `Cache-Control: private, no-store`.

import { corsHeaders } from './cors.ts'
import { DELEGATION_REFUSED, delegatedAdmission, publishableKeys } from './delegatedAuth.ts'
import { MAX_RESPONSE_BYTES, encodeCounterpartRead, shapeCounterpartRead } from './counterpartReadResponse.ts'

export const DELEGATED_COUNTERPART_READ_UNAVAILABLE = {
  error: 'delegated_counterpart_read_unavailable',
  status: 503,
} as const

export const MAX_REQUEST_BYTES = 2 * 1024 * 1024
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NO_STORE = 'private, no-store'

// Exact refusal vocabulary returned by `private.resolve_counterpart_read_grant`
// and `private.v5_grant_precheck` (Migration 12a). Every one maps to uniform 403.
export const COUNTERPART_READ_REFUSALS = new Set([
  'malformed',
  'grant_unknown',
  'secret_mismatch',
  'issuer_kind',
  'issuer_is_owner',
  'not_accepted',
  'account_bound',
  'invite_generation',
  'revoked',
  'expired',
  'scope',
  'account',
])

const LOGGED_ERROR_CODES = new Set([
  '40001', '40P01', '55P03', '57014', '25P02', '53300', '08006', 'TF005',
  'PGRST000', 'PGRST001', 'PGRST002', 'PGRST003', 'PGRST301',
])

export interface CounterpartReadDeps {
  getEnv: (key: string) => string | undefined
  callRpc: (params: {
    p_contract_id: string
    p_credential_id: string
    p_secret_hash: string
  }) => Promise<{ data: Record<string, unknown> | null, error: { code?: string } | null }>
  log?: (level: 'warn' | 'error', fields: Record<string, unknown>) => void
}

async function readBoundedText(req: Request, maxBytes: number): Promise<{ ok: true, text: string } | { ok: false, reason: 'too_large' | 'read_error' }> {
  const cl = req.headers.get('content-length')
  if (cl !== null) {
    const parsedLen = Number(cl)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      return { ok: false, reason: 'too_large' }
    }
  }
  if (!req.body) return { ok: true, text: '' }
  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return { ok: false, reason: 'too_large' }
        }
        chunks.push(value)
      }
    }
  } catch {
    return { ok: false, reason: 'read_error' }
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return { ok: true, text: new TextDecoder('utf-8').decode(merged) }
}

export async function handleDelegatedCounterpartRead(
  req: Request,
  deps: CounterpartReadDeps,
): Promise<Response> {
  const cors = corsHeaders(req)
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: { ...cors, 'Cache-Control': NO_STORE } })
  }
  const json = (body: unknown, status: number) => new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': NO_STORE },
  })
  const log = deps.log ?? ((level, fields) =>
    console[level](JSON.stringify({ fn: 'delegated-counterpart-read', ...fields })))

  try {
    if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

    // OD-6 A: dedicated default-off feature flag for independent rollout/containment.
    if (deps.getEnv('ENTRY_DELEGATED_COUNTERPART_READ') !== 'on') {
      return json(
        { error: DELEGATED_COUNTERPART_READ_UNAVAILABLE.error },
        DELEGATED_COUNTERPART_READ_UNAVAILABLE.status,
      )
    }

    const rawBody = await readBoundedText(req, MAX_REQUEST_BYTES)
    if (!rawBody.ok) {
      if (rawBody.reason === 'too_large') return json({ error: 'payload_too_large' }, 413)
      return json({ error: 'invalid_body' }, 400)
    }

    let body: unknown = null
    try {
      body = JSON.parse(rawBody.text)
    } catch {
      body = null
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).length !== 1
        || typeof (body as Record<string, unknown>).contract_id !== 'string'
        || !UUID_RE.test((body as Record<string, unknown>).contract_id as string)) {
      return json({ error: 'invalid_body' }, 400)
    }
    const contractId = (body as { contract_id: string }).contract_id

    const delegation = await delegatedAdmission(
      req.headers,
      publishableKeys(deps.getEnv('SUPABASE_PUBLISHABLE_KEYS')),
    )
    const credentialId = delegation.delegated && delegation.ok ? delegation.credentialId : null
    const refuse = (reason: string) => {
      log('warn', { delegated_counterpart_read_refusal: reason, contract_id: contractId, credential_id: credentialId })
      return json({ error: DELEGATION_REFUSED.error }, DELEGATION_REFUSED.status)
    }
    if (!delegation.delegated) return refuse('not_delegated')
    if (!delegation.ok) return refuse(delegation.reason)

    const { data, error } = await deps.callRpc({
      p_contract_id: contractId,
      p_credential_id: delegation.credentialId,
      p_secret_hash: delegation.secretHash,
    })
    if (error) {
      if (error.code === 'PGRST202') {
        log('error', { delegated_counterpart_read_fault: 'rpc_missing', contract_id: contractId })
        return json(
          { error: DELEGATED_COUNTERPART_READ_UNAVAILABLE.error },
          DELEGATED_COUNTERPART_READ_UNAVAILABLE.status,
        )
      }
      const code = typeof error.code === 'string' && LOGGED_ERROR_CODES.has(error.code) ? error.code : 'rpc_error'
      log('error', { delegated_counterpart_read_fault: code, contract_id: contractId, credential_id: credentialId })
      return json({ error: 'internal_error' }, 500)
    }

    const status = data?.status
    if (!data || status !== 'ok') {
      if (typeof status === 'string' && COUNTERPART_READ_REFUSALS.has(status)) return refuse(status)
      log('error', { delegated_counterpart_read_fault: 'unexpected_status', contract_id: contractId, credential_id: credentialId })
      return json({ error: 'internal_error' }, 500)
    }

    const encoded = encodeCounterpartRead(await shapeCounterpartRead(data))
    if (encoded.over) {
      log('error', {
        delegated_counterpart_read_fault: 'response_too_large',
        bytes: encoded.bytes,
        limit: MAX_RESPONSE_BYTES,
        contract_id: contractId,
        credential_id: credentialId,
      })
      return json({ error: 'response_too_large' }, 500)
    }
    return new Response(encoded.text, {
      status: 200,
      headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': NO_STORE },
    })
  } catch {
    log('error', { delegated_counterpart_read_fault: 'unexpected_throw' })
    return json({ error: 'internal_error' }, 500)
  }
}
