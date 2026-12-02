import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.99.1'
import { corsHeaders } from '../_shared/cors.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SCOPES = new Set(['read', 'accept', 'performance.asserted', 'performance.accepted',
  'performance.rejected', 'payment.reported', 'payment.acknowledged', 'payment.disputed'])
const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
// The same technical cap as the table and the RPC; the database stays the authority.
const MAX_GRANT_MS = 30 * 24 * 60 * 60 * 1000
const INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/
// A strict ISO 8601 instant naming a real calendar date and time, as epoch ms;
// null for anything else (no rollover of impossible dates, no lenient parsing).
const instantMs = (value: unknown): number | null => {
  const m = typeof value === 'string' ? INSTANT.exec(value) : null
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number)
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate() || h > 23 || mi > 59 || s > 59) return null
  const at = Date.parse(value as string)
  return Number.isFinite(at) ? at : null
}
// An expiry inside (now, now + 30 days], passed on in canonical UTC form so the
// database never parses a string Date.parse read differently. Anything else is
// a 400, not a database error.
const parseExpiry = (value: unknown): string | null => {
  const at = instantMs(value), now = Date.now()
  return at !== null && at > now && at <= now + MAX_GRANT_MS ? new Date(at).toISOString() : null
}
const isCount = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(req) })
  const json = (body: unknown, status: number, extra: Record<string, string> = {}) => new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders(req), 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  })
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid_body' }, 400)
    if (body.action === 'issue' && Deno.env.get('ENTRY_CREDENTIAL_ISSUANCE') !== 'on') {
      return json({ error: 'issuance_disabled' }, 503)
    }
    if (!['issue', 'revoke', 'list'].includes(body.action) || typeof body.contract_id !== 'string' || !UUID.test(body.contract_id)) {
      return json({ error: 'invalid_body' }, 400)
    }
    const authorization = req.headers.get('Authorization')
    if (!authorization?.startsWith('Bearer ')) return json({ error: 'not_authorized' }, 403)
    const admin = createClient(Deno.env.get('SUPABASE_URL') ?? '', Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '')
    const { data, error } = await admin.auth.getUser(authorization.slice(7))
    if (error || !data?.user || data.user.is_anonymous !== false) return json({ error: 'not_authorized' }, 403)
    if (body.action === 'list') {
      const result = await admin.rpc('list_entry_agent_credentials_bounded', { p_contract_id: body.contract_id, p_issuer_id: data.user.id })
      const list = result.data
      if (result.error || !list || typeof list !== 'object' || Array.isArray(list) || !Array.isArray(list.grants)
        || list.grants.some((g: unknown) => !g || typeof g !== 'object' || Array.isArray(g))
        || ![list.live_count, list.live_omitted, list.inactive_omitted].every(isCount)) return json({ error: 'list_failed' }, 500)
      // Live grants left out means the caller could not see, or revoke, every
      // credential that still works: refuse rather than answer with part of it.
      if (list.live_omitted > 0) return json({ error: 'list_incomplete' }, 500)
      return json({ grants: list.grants, live_count: list.live_count, inactive_omitted: list.inactive_omitted }, 200)
    }
    if (body.action === 'revoke') {
      if (typeof body.id !== 'string' || !UUID.test(body.id)) return json({ error: 'invalid_body' }, 400)
      const result = await admin.rpc('revoke_entry_agent_credential', {
        p_contract_id: body.contract_id, p_id: body.id, p_issuer_id: data.user.id,
      })
      if (result.error) return json({ error: 'revoke_failed' }, 500)
      return result.data?.status === 'revoked' ? json({ status: 'revoked' }, 200) : json({ error: 'not_authorized' }, 403)
    }
    if (!['owner_account', 'counterpart_account'].includes(body.issuer_kind)
      || !Array.isArray(body.scopes) || body.scopes.length === 0
      || body.scopes.some((s: unknown) => typeof s !== 'string' || !SCOPES.has(s))
      || new Set(body.scopes).size !== body.scopes.length
      || (body.issuer_kind === 'owner_account' && body.scopes.includes('accept'))
      || (body.invite !== undefined && typeof body.invite !== 'string')) return json({ error: 'invalid_grant' }, 400)
    const expiresAt = parseExpiry(body.expires_at)
    if (!expiresAt) return json({ error: 'invalid_grant' }, 400)
    const secret = hex(crypto.getRandomValues(new Uint8Array(32)))
    const hash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))))
    const result = await admin.rpc('issue_entry_agent_credential', {
      p_id: crypto.randomUUID(), p_contract_id: body.contract_id, p_issuer_id: data.user.id,
      p_issuer_kind: body.issuer_kind, p_secret_hash: hash, p_scopes: body.scopes,
      p_expires_at: expiresAt, p_invite: body.invite ?? null,
    })
    if (result.error) return json({ error: 'issue_failed' }, 500)
    const outcome = result.data
    if (outcome?.status === 'issued') return json({ grant: outcome, secret }, 201)
    if (outcome?.status === 'invalid_grant') return json({ error: 'invalid_grant' }, 400)
    if (outcome?.status === 'not_authorized') return json({ error: 'not_authorized' }, 403)
    if (outcome?.status === 'limit') {
      if (outcome.kind === 'live' && outcome.retry_at === null) {
        return json({ error: 'issue_limit', kind: 'live', retry_at: null }, 429)
      }
      // retry_at is the database's instant, passed on verbatim; it may already
      // be past by now, so only its form is checked. Retry-After is advisory.
      const retryMs = outcome.kind === 'window' ? instantMs(outcome.retry_at) : null
      if (retryMs !== null) {
        // Date.parse keeps milliseconds only; round a microsecond remainder up
        // so the advisory header is never earlier than the database's instant.
        const subMs = /\.\d{3}\d*[1-9]/.test(outcome.retry_at) ? 1 : 0
        return json({ error: 'issue_limit', kind: 'window', retry_at: outcome.retry_at }, 429,
          { 'Retry-After': String(Math.max(1, Math.ceil((retryMs + subMs - Date.now()) / 1000))) })
      }
    }
    // Any other answer is outside the RPC's contract, so whether a row was
    // written is unknown: never report it as a refusal.
    return json({ error: 'issue_failed' }, 500)
  } catch {
    return json({ error: 'internal_error' }, 500)
  }
})
