import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runNormalAccept, STATE_FILE, NOT_GATE_EVIDENCE, UNLISTED_ERROR } from '../../scripts/agents/counterpart-accept-normal.mjs'
import { digestV2 } from '../../scripts/agents/published-digest.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// The normal-only QA path, offline: the client is injected, so no request
// leaves the process. All values are invented. What is pinned: at most one
// preview and ONE acceptance, zero retries, no refusal/replay/mixed probes,
// fail-closed outcomes, and nothing secret printed.

const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const EID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const SECRET = 'cd'.repeat(32)
const PUB = 'sb_publishable_test_key_1'
const PREVIEW = { contract_id: CID, project_name: 'Deal', dod: ['Deliver'], amount_jpy: null, amount_minor: 1000,
  currency: 'CAD', deadline: '2026-12-20', earner_display_name: 'Owner', invited_hirer_email: 'cp@example.test', performed_by: 'creator' }
const event = (over = {}) => ({ id: EID, contract_id: CID, type: 'dod.consent_recorded', hash_version: 5,
  issuer_kind: 'counterpart_account', credential_id: GID, idempotency_key: `acceptance:${CID}`, ...over })
const ACCEPTED = { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: event() } }

let dir, out
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-accept-normal-')))
  chmodSync(dir, 0o700)
  writeFileSync(path.join(dir, 'grant'), `${GID}.${SECRET}\n`); chmodSync(path.join(dir, 'grant'), 0o600)
  writeFileSync(path.join(dir, 'accept.json'), JSON.stringify({ run: 'r11-6-test', grant_id: GID, invite_token: INVITE, publishable_key: PUB }))
  out = []
  vi.spyOn(console, 'log').mockImplementation((l) => out.push(String(l)))
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

function fake({ previewRes, acceptRes } = {}) {
  const calls = []
  const client = {
    preview: async (pub, invite) => {
      calls.push({ kind: 'preview', pub, invite })
      if (previewRes instanceof Error) throw previewRes
      return previewRes ?? { status: 200, error: 'none', json: PREVIEW }
    },
    accept: async (req) => {
      calls.push({ kind: 'accept', ...req })
      if (acceptRes instanceof Error) throw acceptRes
      return acceptRes ?? ACCEPTED
    },
  }
  return { calls, client }
}
const state = () => JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8'))

describe('counterpart accept, normal-only QA path (offline)', () => {
  it('sends one preview and ONE acceptance under the real grant, with no extra headers', async () => {
    const { calls, client } = fake()
    const s = await runNormalAccept({ dir, env: {}, client })
    expect(s.outcome).toBe('accepted')
    expect(calls.map(c => c.kind)).toEqual(['preview', 'accept'])
    const [, acc] = calls
    expect(acc.grant).toBe(`${GID}.${SECRET}`)
    expect(acc.extra).toBeUndefined()
    expect(acc.digest).toBe(digestV2(PREVIEW))
    expect(state()).toMatchObject({ outcome: 'accepted', gate_evidence: false, contract_id: CID, event_id: EID, accept_status: 201 })
    expect(out[0]).toBe(NOT_GATE_EVIDENCE)
    const printed = out.join('\n') + JSON.stringify(state())
    expect(printed).not.toContain(SECRET)
    expect(printed).not.toContain(INVITE)
    expect(printed).not.toContain('cp@example.test')
    expect((statSync(path.join(dir, STATE_FILE)).mode & 0o7777)).toBe(0o600)
  })

  it('refuses a second invocation on the same channel dir with zero requests (no retry across processes)', async () => {
    await runNormalAccept({ dir, env: {}, client: fake().client })
    const { calls, client } = fake()
    await expect(runNormalAccept({ dir, env: {}, client })).rejects.toThrow(ClientError)
    expect(calls).toEqual([])
  })

  it('refuses with zero requests when the reviewed agent already ran on this dir', async () => {
    writeFileSync(path.join(dir, 'correlation.json'), '{}')
    const { calls, client } = fake()
    await expect(runNormalAccept({ dir, env: {}, client })).rejects.toThrow(/correlation\.json/)
    expect(calls).toEqual([])
  })

  it('refuses to start with a credential-named variable in the environment', async () => {
    const { calls, client } = fake()
    await expect(runNormalAccept({ dir, env: { SUPABASE_SERVICE_ROLE_KEY: 'x' }, client })).rejects.toThrow(ClientError)
    expect(calls).toEqual([])
  })

  it.each([
    ['a non-200 preview', { status: 410, error: 'already_used', json: { error: 'already_used' } }],
    ['a lost preview', new Error('timeout')],
    ['a 200 preview that is not an object', { status: 200, error: 'none', json: [PREVIEW] }],
    ['a preview without a contract id', { status: 200, error: 'none', json: { ...PREVIEW, contract_id: undefined } }],
    ['a preview whose contract id is not a UUID', { status: 200, error: 'none', json: { ...PREVIEW, contract_id: 'not-a-uuid' } }],
    ['a preview whose contract id is a non-string that stringifies to a UUID', { status: 200, error: 'none', json: { ...PREVIEW, contract_id: [CID] } }],
    ['a preview whose contract id is an object', { status: 200, error: 'none', json: { ...PREVIEW, contract_id: { toString: () => CID } } }],
  ])('stops before the write on %s', async (_label, previewRes) => {
    const { calls, client } = fake({ previewRes })
    const s = await runNormalAccept({ dir, env: {}, client })
    expect(s.outcome).toBe('stopped')
    expect(calls.filter(c => c.kind === 'accept')).toEqual([])
    expect(state().accept_sent_at).toBeNull()
  })

  it.each([
    ['a lost acceptance', new Error('timeout')],
    ['a 201 for another grant', { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: event({ credential_id: EID }) } }],
    ['a 201 for another deal', { status: 201, error: 'none', json: { status: 'accepted', contract_id: EID, event: event({ contract_id: EID, idempotency_key: `acceptance:${EID}` }) } }],
    ['a 201 whose event id is a non-string that stringifies to a UUID', { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: event({ id: [EID] }) } }],
    ['a 201 whose contract id is a non-string that stringifies to a UUID', { status: 201, error: 'none', json: { status: 'accepted', contract_id: [CID], event: event() } }],
    ['a 201 without an event id', { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: event({ id: undefined }) } }],
    ['a 201 whose event is an array', { status: 201, error: 'none', json: { status: 'accepted', contract_id: CID, event: [event()] } }],
    ['a 201 with no body', { status: 201, error: 'none', json: null }],
    ['a 200 replay (an acceptance this call did not make)', { status: 200, error: 'none', json: { status: 'replayed', contract_id: CID, event: event() } }],
    ['a 409 intent_mismatch', { status: 409, error: 'intent_mismatch', json: { error: 'intent_mismatch' } }],
    ['a 500 internal_error', { status: 500, error: 'internal_error', json: { error: 'internal_error' } }],
    ['a gateway 502 with no body', { status: 502, error: 'none', json: null }],
    ['a gateway 504 with no body', { status: 504, error: 'none', json: null }],
    ['a gateway 401', { status: 401, error: 'none', json: { message: 'Invalid JWT' } }],
    ['a 503 without the route label', { status: 503, error: 'none', json: null }],
    ['a refusal word under the wrong status', { status: 500, error: 'delegation_refused', json: { error: 'delegation_refused' } }],
    ['a malformed (string) status', { status: '403', error: 'delegation_refused', json: { error: 'delegation_refused' } }],
    ['an out-of-range status', { status: 999, error: 'delegation_refused', json: { error: 'delegation_refused' } }],
    ['a missing status', { error: 'delegation_refused', json: { error: 'delegation_refused' } }],
  ])('records unknown on %s and never retries', async (_label, acceptRes) => {
    const { calls, client } = fake({ acceptRes })
    const s = await runNormalAccept({ dir, env: {}, client })
    expect(s.outcome).toBe('unknown')
    expect(s.event_id).toBeNull()
    expect(state()).toMatchObject({ outcome: 'unknown', event_id: null, contract_id: CID })
    expect(calls.map(c => c.kind)).toEqual(['preview', 'accept'])
    expect(state().accept_sent_at).not.toBeNull()
  })

  it.each([
    [503, 'delegated_accept_unavailable'],
    [405, 'method_not_allowed'],
    [400, 'invalid_body'],
    [400, 'authority_is_server_derived'],
    [400, 'invalid_counterparty_name'],
    [403, 'delegation_refused'],
    [409, 'terms_check_unsupported'],
    [409, 'terms_changed'],
    [409, 'contract_changed'],
  ])('records not_accepted only on the recognized refusal HTTP %i %s, sends nothing more', async (status, label) => {
    const { calls, client } = fake({ acceptRes: { status, error: label, json: { error: label } } })
    const s = await runNormalAccept({ dir, env: {}, client })
    expect(s.outcome).toBe('not_accepted')
    expect(state()).toMatchObject({ accept_status: status, accept_error: label, event_id: null })
    expect(calls.map(c => c.kind)).toEqual(['preview', 'accept'])
  })

  // Invented placeholder text. It is a valid [a-z_] word, so word() alone would
  // have passed it through; only the exact allowlist keeps it out.
  const PLACEHOLDER = 'zz_placeholder_server_text'
  const DETAIL = 'zz placeholder detail text'
  const leaked = () => {
    const printed = out.join('\n') + readFileSync(path.join(dir, STATE_FILE), 'utf8')
    return printed.includes(PLACEHOLDER) || printed.includes(DETAIL)
  }

  it('omits unknown preview error text from stdout and the state file', async () => {
    const previewRes = { status: 418, error: PLACEHOLDER, json: { error: PLACEHOLDER, detail: DETAIL } }
    const { calls, client } = fake({ previewRes })
    const s = await runNormalAccept({ dir, env: {}, client })
    expect(s.outcome).toBe('stopped')
    expect(calls.filter(c => c.kind === 'accept')).toEqual([])
    expect(state()).toMatchObject({ preview_status: 418, preview_error: UNLISTED_ERROR })
    expect(leaked()).toBe(false)
  })

  it('omits unknown accept error text from stdout and the state file', async () => {
    const acceptRes = { status: 500, error: PLACEHOLDER, json: { error: PLACEHOLDER, detail: DETAIL } }
    const { client } = fake({ acceptRes })
    const s = await runNormalAccept({ dir, env: {}, client })
    expect(s.outcome).toBe('unknown')
    expect(state()).toMatchObject({ accept_status: 500, accept_error: UNLISTED_ERROR })
    expect(leaked()).toBe(false)
  })

  it('omits non-string, oversized and non-integer-status server values', async () => {
    const acceptRes = { status: '500 zz_placeholder_server_text', error: 'unexpected',
      json: { error: { nested: PLACEHOLDER }, detail: DETAIL } }
    const { client } = fake({ acceptRes })
    await runNormalAccept({ dir, env: {}, client })
    expect(state()).toMatchObject({ accept_status: null, accept_error: UNLISTED_ERROR })
    expect(leaked()).toBe(false)
  })

  it('keeps an allowlisted label, and only the label (preview 410, accept 503)', async () => {
    const p = fake({ previewRes: { status: 410, error: 'already_used', json: { error: 'already_used', detail: DETAIL } } })
    await runNormalAccept({ dir, env: {}, client: p.client })
    expect(state()).toMatchObject({ preview_status: 410, preview_error: 'already_used' })
    expect(leaked()).toBe(false)
    rmSync(path.join(dir, STATE_FILE))
    out.length = 0
    const a = fake({ acceptRes: { status: 503, error: 'delegated_accept_unavailable', json: { error: 'delegated_accept_unavailable', detail: DETAIL } } })
    await runNormalAccept({ dir, env: {}, client: a.client })
    expect(state()).toMatchObject({ accept_status: 503, accept_error: 'delegated_accept_unavailable' })
    expect(leaked()).toBe(false)
  })

  it('the CLI refuses without --normal-only, before any request', () => {
    const script = path.resolve('scripts/agents/counterpart-accept-normal.mjs')
    let err
    try {
      execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, stdio: 'pipe' })
    } catch (e) { err = e }
    expect(err?.status).toBe(1)
    expect(String(err.stderr)).toContain('NOT R3 gate evidence')
    expect(() => statSync(path.join(dir, STATE_FILE))).toThrow()
  })
})
