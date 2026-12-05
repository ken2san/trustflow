import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'

// Offline unit test for validate-invite-token preview path (ADA-R116-LOG-PRIVACY):
// verifies that preview uses POST RPC `invite_acceptance_context` instead of
// `.from('contracts').eq('invite_token', ...)` so invite_token never enters a
// PostgREST GET URL query string logged by edge_logs.

const state = vi.hoisted(() => {
  const s = { handler: null, env: {}, rpcCalls: [], rpcAnswer: null, fromTables: [] }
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
      throw new Error(`preview must not query table ${table} via GET filter`)
    },
    rpc: async (name, args) => {
      state.rpcCalls.push({ name, args })
      return state.rpcAnswer
    },
  }),
}))

const INVITE = '11111111-2222-4333-8444-555555555555'
const CONTRACT = {
  id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  project_name: 'Synthetic Preview Deal',
  dod: ['Deliver item'],
  amount_jpy: null,
  amount_minor: 1000,
  currency: 'JPY',
  deadline: '2026-12-20',
  performed_by: 'creator',
  earner_display_name: 'Synthetic Earner',
  invited_hirer_email: 'synthetic-cp@example.invalid',
  state: 'AWAITING_ACCEPTANCE',
}

const preview = (inviteToken = INVITE) => state.handler(new Request('http://fake.invalid/functions/v1/validate-invite-token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ invite_token: inviteToken }),
}))

beforeAll(async () => {
  await import('../../supabase/functions/validate-invite-token/index.ts')
  expect(state.handler).toBeTypeOf('function')
})

beforeEach(() => {
  state.env = { SUPABASE_URL: 'http://fake.invalid', SUPABASE_SERVICE_ROLE_KEY: 'synthetic-service-key' }
  state.rpcCalls = []
  state.rpcAnswer = { data: { status: 'ok', contract: CONTRACT }, error: null }
  state.fromTables = []
})

afterEach(() => { vi.restoreAllMocks() })

describe('validate-invite-token preview (offline privacy redaction)', () => {
  it('reads preview via POST RPC invite_acceptance_context with zero GET .from() queries', async () => {
    const res = await preview()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      contract_id: CONTRACT.id,
      project_name: CONTRACT.project_name,
      dod: CONTRACT.dod,
      amount_jpy: CONTRACT.amount_jpy,
      amount_minor: CONTRACT.amount_minor,
      currency: CONTRACT.currency,
      deadline: CONTRACT.deadline,
      earner_display_name: CONTRACT.earner_display_name,
      invited_hirer_email: CONTRACT.invited_hirer_email,
      performed_by: CONTRACT.performed_by,
    })
    expect(state.fromTables).toEqual([])
    expect(state.rpcCalls).toEqual([{ name: 'invite_acceptance_context', args: { p_invite_token: INVITE } }])
  })

  it('preserves 404 not_found, 410 already_used, and 410 expired without GET queries', async () => {
    for (const [status, expectedCode, expectedError] of [
      ['not_found', 404, 'not_found'],
      ['already_used', 410, 'already_used'],
      ['expired', 410, 'expired'],
    ]) {
      state.rpcAnswer = { data: { status }, error: null }
      const res = await preview()
      expect(res.status).toBe(expectedCode)
      expect(await res.json()).toEqual({ error: expectedError })
    }
    expect(state.fromTables).toEqual([])
  })
})
