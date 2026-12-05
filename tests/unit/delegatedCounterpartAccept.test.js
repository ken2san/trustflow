import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import { createHash } from 'node:crypto'

// The real delegated-counterpart-accept handler (R11-5), in-process, on a fake
// database. These tests pin what the Edge route does with each answer; what the
// RPCs decide is covered by tests/sql/counterpart_delegated_accept*.sh.

const state = vi.hoisted(() => {
  const s = { handler: null, env: {}, rpcCalls: [], rpcAnswers: {}, grantRow: null, grantFilters: null, fromTables: [] }
  globalThis.Deno = {
    serve: (handler) => { s.handler = handler },
    env: { get: (k) => s.env[k] },
  }
  return s
})

vi.mock('https://esm.sh/@supabase/supabase-js@2.99.1', () => ({
  createClient: () => ({
    from: (table) => {
      state.fromTables.push(table)
      const filters = {}
      const q = {
        select: () => q,
        eq: (k, v) => { filters[k] = v; return q },
        maybeSingle: async () => { state.grantFilters = filters; return { data: state.grantRow, error: null } },
        insert: () => { throw new Error('the accept route must never insert directly') },
        update: () => { throw new Error('the accept route must never update directly') },
      }
      return q
    },
    auth: { getUser: async () => { throw new Error('the accept route must never read a user session') } },
    rpc: async (name, args) => {
      state.rpcCalls.push({ name, args })
      const queue = state.rpcAnswers[name] ?? []
      if (queue.length) return queue.shift()
      return { data: null, error: { code: 'XX000', message: `unexpected rpc ${name}` } }
    },
  }),
}))

const CONTRACT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const INVITE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
const ISSUER = '22222222-2222-4222-8222-222222222222'
const GRANT_ID = 'cccccccc-0000-4000-8000-000000000001'
const SECRET = '7'.repeat(64)
const SECRET_HASH = createHash('sha256').update(SECRET, 'utf8').digest('hex')
const PUB = 'sb_publishable_testkeyAAAA'
const DIGEST = 'd'.repeat(64)
const CONTEXT = {
  status: 'ok', row_version: '1234', chain_tip: null,
  contract: {
    id: CONTRACT_ID, project_name: 'Deal', dod: ['Deliver'], amount_jpy: null, amount_minor: 1000, currency: 'CAD',
    deadline: '2026-12-20', performed_by: 'creator', earner_display_name: 'Owner',
    invited_hirer_email: 'CP@Example.test', state: 'AWAITING_ACCEPTANCE',
  },
}

const post = (body, headers = {}) => state.handler(new Request('http://fake.invalid/functions/v1/delegated-counterpart-accept', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', apikey: PUB, 'x-trustflow-grant': `${GRANT_ID}.${SECRET}`, ...headers },
  body: JSON.stringify(body),
}))
const reply = async (res) => ({ status: res.status, body: await res.json() })
const accept = { invite_token: INVITE, shown_terms_digest: DIGEST, shown_terms_version: 2, counterparty_name: 'Agent' }
const ok = (data) => ({ data, error: null })
const calls = (name) => state.rpcCalls.filter((c) => c.name === name)
const answer = (name, ...values) => { state.rpcAnswers[name] = values }

let logs
beforeAll(async () => {
  await import('../../supabase/functions/delegated-counterpart-accept/index.ts')
  expect(state.handler).toBeTypeOf('function')
})
beforeEach(() => {
  state.env = {
    ENTRY_DELEGATED_ACCEPT: 'on', SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: PUB }),
    SUPABASE_URL: 'http://fake.invalid', SUPABASE_SERVICE_ROLE_KEY: 'service',
  }
  state.rpcCalls = []
  state.rpcAnswers = {}
  state.grantRow = { issuer_id: ISSUER, secret_hash: SECRET_HASH }
  state.grantFilters = null
  state.fromTables = []
  logs = []
  vi.spyOn(console, 'warn').mockImplementation((l) => logs.push(l))
  vi.spyOn(console, 'error').mockImplementation((l) => logs.push(l))
})
afterEach(() => { vi.restoreAllMocks() })

describe('delegated-counterpart-accept: gate, body and admission', () => {
  it('is off unless ENTRY_DELEGATED_ACCEPT is exactly on, before any read', async () => {
    for (const v of [undefined, '', 'true', 'ON']) {
      state.env.ENTRY_DELEGATED_ACCEPT = v
      expect(await reply(await post(accept))).toEqual({ status: 503, body: { error: 'delegated_accept_unavailable' } })
    }
    expect(state.rpcCalls).toEqual([])
  })

  it('refuses authority in the body, unknown keys and a malformed invite', async () => {
    for (const k of ['hirer_email', 'credential_id', 'issuer_kind', 'actor_id', 'contract_id', 'accept', 'issuer_id']) {
      expect(await reply(await post({ ...accept, [k]: 'x' }))).toEqual({ status: 400, body: { error: 'authority_is_server_derived' } })
    }
    expect((await post({ ...accept, extra: 1 })).status).toBe(400)
    expect((await post({ ...accept, invite_token: 'not-a-uuid' })).status).toBe(400)
    expect((await post([accept])).status).toBe(400)
    expect(state.rpcCalls).toEqual([])
  })

  it('requires an explicit v2 shown-terms digest (D4)', async () => {
    for (const b of [{ ...accept, shown_terms_version: 1 }, { ...accept, shown_terms_version: undefined },
      { ...accept, shown_terms_digest: 'abc' }, { ...accept, shown_terms_digest: undefined }]) {
      expect(await reply(await post(b))).toEqual({ status: 409, body: { error: 'terms_check_unsupported' } })
    }
    expect(state.rpcCalls).toEqual([])
  })

  it('applies the frozen name rule: refused, never sliced', async () => {
    for (const name of ['', 'a'.repeat(201), 5]) {
      expect(await reply(await post({ ...accept, counterparty_name: name }))).toEqual({ status: 400, body: { error: 'invalid_counterparty_name' } })
    }
    expect(state.rpcCalls).toEqual([])
  })

  it('admits only the grant with a publishable key: no grant, mixed credentials or a bad key are refused with no read', async () => {
    const cases = [
      { 'x-trustflow-grant': undefined },
      { authorization: 'Bearer some.user.jwt' },
      { 'x-guest-access-token': 'guest' },
      { apikey: 'sb_publishable_other' },
      { 'x-trustflow-grant': 'malformed' },
    ]
    for (const h of cases) {
      const headers = Object.fromEntries(Object.entries(h).filter(([, v]) => v !== undefined))
      const res = h['x-trustflow-grant'] === undefined
        ? await state.handler(new Request('http://fake.invalid/x', { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: PUB }, body: JSON.stringify(accept) }))
        : await post(accept, headers)
      expect(await reply(res)).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    }
    expect(state.rpcCalls).toEqual([])
    expect(state.fromTables).toEqual([])
  })
})

describe('delegated-counterpart-accept: the accept', () => {
  it('builds the proposal from the context and the grant, sends no authority, and returns 201 without guest access', async () => {
    answer('invite_acceptance_context', ok(CONTEXT))
    answer('accept_invitation_delegated', ok({ status: 'accepted', event: { id: 'e1' } }))
    const res = await reply(await post(accept))
    expect(res).toEqual({ status: 201, body: { status: 'accepted', contract_id: CONTRACT_ID, event: { id: 'e1' } } })
    // The issuer is looked up by non-secret ids ONLY so secret_hash never enters
    // a PostgREST GET query string (logged by edge_logs); secret_hash is verified
    // in constant time inside Deno.
    expect(state.fromTables).toEqual(['entry_agent_credentials'])
    expect(state.grantFilters).toEqual({ id: GRANT_ID, contract_id: CONTRACT_ID })
    expect('secret_hash' in state.grantFilters).toBe(false)
    const [call] = calls('accept_invitation_delegated')
    expect(call.args).toMatchObject({
      p_invite_token: INVITE, p_credential_id: GRANT_ID, p_row_version: '1234', p_shown_terms_digest: DIGEST,
      p_counterparty_name: 'Agent',
    })
    expect(call.args.p_secret_hash).toMatch(/^[0-9a-f]{64}$/)
    const ev = call.args.p_event
    expect(Object.keys(ev).sort()).toEqual(['actor_id', 'agreement_hash', 'contract_id', 'created_at', 'dod_hash',
      'event_hash', 'id', 'idempotency_key', 'payload', 'payload_hash', 'prev_event_hash', 'type'])
    expect(ev).toMatchObject({ actor_id: ISSUER, contract_id: CONTRACT_ID, idempotency_key: `acceptance:${CONTRACT_ID}`, prev_event_hash: 'GENESIS' })
    // The recorded address is the invited one under the frozen normalization.
    expect(ev.payload).toMatchObject({ counterparty_email: 'cp@example.test', _claimed_identity: 'cp@example.test',
      _claimed_identity_verified: true, _actor_role: 'counterpart_account', counterparty_name: 'Agent' })
    expect(JSON.stringify(res.body)).not.toMatch(/guest_access/)
    // Never the guest path, never a session.
    expect(calls('accept_invitation')).toEqual([])
    expect(JSON.stringify(logs)).not.toContain(SECRET)
  })

  it('refuses with 403 and zero accept RPC calls when the stored secret_hash disagrees in Deno', async () => {
    answer('invite_acceptance_context', ok(CONTEXT))
    state.grantRow = { issuer_id: ISSUER, secret_hash: '0'.repeat(64) }
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    expect(state.grantFilters).toEqual({ id: GRANT_ID, contract_id: CONTRACT_ID })
    expect('secret_hash' in state.grantFilters).toBe(false)
    expect(calls('accept_invitation_delegated')).toEqual([])
  })

  it('an unknown grant for this deal is refused before the writer', async () => {
    answer('invite_acceptance_context', ok(CONTEXT))
    state.grantRow = null
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    expect(calls('accept_invitation_delegated')).toEqual([])
  })

  it('maps every authorization refusal to one uniform 403, including a grant expiry', async () => {
    for (const s of ['malformed', 'invite_unknown', 'grant_unknown', 'secret_mismatch', 'issuer_kind', 'issuer_is_owner',
      'revoked', 'expired', 'scope', 'invite_generation', 'account', 'account_email', 'account_bound']) {
      state.rpcCalls = []
      answer('invite_acceptance_context', ok(CONTEXT))
      answer('accept_invitation_delegated', ok({ status: s }))
      expect(await reply(await post(accept)), s).toEqual({ status: 403, body: { error: 'delegation_refused' } })
      expect(calls('accept_invitation')).toEqual([])
    }
    expect(logs.join('\n')).toContain('"delegated_accept_refusal":"account_email"')
    expect(logs.join('\n')).not.toContain(SECRET)
  })

  it('gate states are 503, terms_changed 409, binding_mismatch 500, a missing RPC 503', async () => {
    const run = async (answerValue) => {
      state.rpcCalls = []
      answer('invite_acceptance_context', ok(CONTEXT))
      answer('accept_invitation_delegated', answerValue)
      return reply(await post(accept))
    }
    expect(await run(ok({ status: 'gate_closed' }))).toEqual({ status: 503, body: { error: 'delegated_accept_unavailable' } })
    expect(await run(ok({ status: 'gate_missing' }))).toEqual({ status: 503, body: { error: 'delegated_accept_unavailable' } })
    expect(await run(ok({ status: 'terms_changed' }))).toEqual({ status: 409, body: { error: 'terms_changed' } })
    expect(await run(ok({ status: 'binding_mismatch' }))).toEqual({ status: 500, body: { error: 'internal_error' } })
    expect(await run({ data: null, error: { code: 'PGRST202' } })).toEqual({ status: 503, body: { error: 'delegated_accept_unavailable' } })
  })

  it('retries contention with a fresh context, then answers 409 contract_changed', async () => {
    answer('invite_acceptance_context', ok(CONTEXT), ok(CONTEXT), ok(CONTEXT))
    answer('accept_invitation_delegated', ok({ status: 'contract_changed' }), ok({ status: 'chain_conflict' }), ok({ status: 'clock_window' }))
    expect(await reply(await post(accept))).toEqual({ status: 409, body: { error: 'contract_changed' } })
    expect(calls('invite_acceptance_context')).toHaveLength(3)
    expect(calls('accept_invitation_delegated')).toHaveLength(3)
  })

  it('a retry that succeeds on the second attempt is 201', async () => {
    answer('invite_acceptance_context', ok(CONTEXT), ok(CONTEXT))
    answer('accept_invitation_delegated', ok({ status: 'chain_conflict' }), ok({ status: 'accepted', event: { id: 'e2' } }))
    expect((await reply(await post(accept))).status).toBe(201)
  })
})

describe('delegated-counterpart-accept: the authorized receipt (Codex T281 H1, R11-5 NO-GO)', () => {
  // A stored acceptance as counterpart_accept_receipt returns it (to_jsonb of the row).
  const EVENT_ID = 'eeeeeeee-0000-4000-8000-000000000001'
  const storedEvent = (over = {}) => ({
    id: EVENT_ID, type: 'dod.consent_recorded', contract_id: CONTRACT_ID, actor_id: ISSUER, hash_version: 5,
    credential_id: GRANT_ID, issuer_kind: 'counterpart_account', idempotency_key: `acceptance:${CONTRACT_ID}`,
    prev_event_hash: 'GENESIS', event_hash: 'a'.repeat(64), payload_hash: 'b'.repeat(64), agreement_hash: 'c'.repeat(64),
    dod_hash: 'd'.repeat(64), created_at: '2026-12-09T10:00:00.000Z', payload: { _actor_role: 'counterpart_account' },
    ...over,
  })
  const replayed = (ev = storedEvent()) => ok({ status: 'replayed', event: ev })
  const fullReplay = { status: 200, body: { status: 'replayed', contract_id: CONTRACT_ID, event: storedEvent() } }

  it('writer already_used -> receipt: the complete replay, intent_mismatch 409, not_found 403', async () => {
    for (const [r, want] of [
      [replayed(), fullReplay],
      [ok({ status: 'intent_mismatch' }), { status: 409, body: { error: 'intent_mismatch' } }],
      [ok({ status: 'not_found' }), { status: 403, body: { error: 'delegation_refused' } }],
    ]) {
      state.rpcCalls = []
      answer('invite_acceptance_context', ok(CONTEXT))
      answer('accept_invitation_delegated', ok({ status: 'already_used' }))
      answer('counterpart_accept_receipt', r)
      expect(await reply(await post(accept))).toEqual(want)
      expect(calls('counterpart_accept_receipt')[0].args).toMatchObject({
        p_invite_token: INVITE, p_credential_id: GRANT_ID, p_shown_terms_digest: DIGEST, p_counterparty_name: 'Agent',
      })
    }
  })

  it('a used invite in the pre-read goes to the authorized receipt; the replay names the contract from the event', async () => {
    // No contract was read on this path: the id can only come from the validated event.
    answer('invite_acceptance_context', ok({ status: 'already_used' }))
    answer('counterpart_accept_receipt', replayed())
    expect(await reply(await post(accept))).toEqual(fullReplay)
    expect(calls('accept_invitation_delegated')).toEqual([])
    expect(state.fromTables).toEqual([])
    answer('invite_acceptance_context', ok({ status: 'already_used' }))
    answer('counterpart_accept_receipt', ok({ status: 'secret_mismatch' }))
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
  })

  it('a receipt event that is not this grant\'s counterpart acceptance is a fault, never a 200', async () => {
    const OTHER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    for (const [label, ev] of [
      ['no event', null],
      ['array', []],
      ['bad contract id', storedEvent({ contract_id: 'x' })],
      ['bad event id', storedEvent({ id: 'x' })],
      ['other type', storedEvent({ type: 'performance.asserted' })],
      ['legacy version', storedEvent({ hash_version: 4 })],
      ['owner kind', storedEvent({ issuer_kind: 'owner_account' })],
      ['another grant', storedEvent({ credential_id: 'cccccccc-0000-4000-8000-000000000002' })],
      ['key of another deal', storedEvent({ idempotency_key: `acceptance:${OTHER}` })],
    ]) {
      answer('invite_acceptance_context', ok({ status: 'already_used' }))
      answer('counterpart_accept_receipt', replayed(ev))
      expect(await reply(await post(accept)), label).toEqual({ status: 500, body: { error: 'internal_error' } })
    }
    // Where a contract was read, the event must name that same contract.
    answer('invite_acceptance_context', ok(CONTEXT))
    answer('accept_invitation_delegated', ok({ status: 'already_used' }))
    answer('counterpart_accept_receipt', replayed(storedEvent({ contract_id: OTHER, idempotency_key: `acceptance:${OTHER}` })))
    expect(await reply(await post(accept))).toEqual({ status: 500, body: { error: 'internal_error' } })
    expect(logs.join('\n')).toContain('"delegated_accept_fault":"receipt_shape"')
  })

  it('no 410: an unused-invite expiry is never inferred from an unlocked read or a receipt miss', async () => {
    // The pre-read saw "expired", the receipt missed: ambiguous, so the uniform 403.
    answer('invite_acceptance_context', ok({ status: 'expired' }))
    answer('counterpart_accept_receipt', ok({ status: 'not_found' }))
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    // The pre-read was stale and the deal was accepted meanwhile by this grant: the replay.
    answer('invite_acceptance_context', ok({ status: 'expired' }))
    answer('counterpart_accept_receipt', replayed())
    expect(await reply(await post(accept))).toEqual(fullReplay)
    // A grant refusal or the gate behind an expired pre-read.
    answer('invite_acceptance_context', ok({ status: 'expired' }))
    answer('counterpart_accept_receipt', ok({ status: 'revoked' }))
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    answer('invite_acceptance_context', ok({ status: 'expired' }))
    answer('counterpart_accept_receipt', ok({ status: 'gate_closed' }))
    expect((await post(accept)).status).toBe(503)
    // The writer's 'expired' (a grant's, or an invite's under the lock) is the uniform 403.
    answer('invite_acceptance_context', ok(CONTEXT))
    answer('accept_invitation_delegated', ok({ status: 'expired' }))
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    expect(state.rpcCalls.every(c => c.name !== 'accept_invitation')).toBe(true)
  })

  it('an unknown invite is a refusal, not a 404', async () => {
    answer('invite_acceptance_context', ok({ status: 'not_found' }))
    expect(await reply(await post(accept))).toEqual({ status: 403, body: { error: 'delegation_refused' } })
    expect(state.fromTables).toEqual([])
  })
})
