import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { E2E, PROD } from '../../scripts/r14/lib.mjs'
import {
  DEAL_FILE, KEY_FILE, LOCK_FILE, PROD_ORIGIN, PUB_FILE, STATE_FILE, main, pinFetch, pinProdFetch, revokeAll, runStage,
  REFRESH_MARKER, logout, refreshSession, sessionCheck, stageDeal, stageKey, stagePub,
} from '../../scripts/r14/phase2-smoke.mjs'
import { APPROVED_APP, R14Error } from '../../scripts/r14/lib.mjs'
import { digestV2 } from '../../scripts/agents/published-digest.mjs'

const CID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const USER = '55555555-5555-4555-8555-555555555555'
const TOKEN = 'access-token-must-not-leak'
const REFRESH = 'refreshTokenMustNotLeak_0123456789'
const PREVIEW = { contract_id: CID, project_name: 'Phase 2 production smoke', dod: ['Smoke'], amount_jpy: null, amount_minor: 1000,
  currency: 'CAD', deadline: '2026-12-20', earner_display_name: 'Owner', invited_hirer_email: 'cp@example.test', performed_by: 'creator' }
const NOW = Date.parse('2026-12-06T21:00:00Z')

let dir
const runArgs = op => [op, '--run-dir', dir, '--project-ref', PROD.ref]
const writePrivate = (name, value) => { writeFileSync(path.join(dir, name), JSON.stringify(value), { mode: 0o600 }); chmodSync(path.join(dir, name), 0o600) }
beforeEach(() => {
  dir = path.join(realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-smoke-'))), 'run')
  mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700)
})
afterEach(() => rmSync(path.dirname(dir), { recursive: true, force: true }))
const EMAIL = 'cp@example.test'
const ready = () => { writePrivate(DEAL_FILE, { contract_id: CID, invite_token: INVITE, counterpart_email: EMAIL }); writePrivate(KEY_FILE, { refresh_token: REFRESH }) }
const err = async fn => { try { await fn(); return null } catch (e) { return e } }

/**
 * A stateful fake of the production API. `over` replaces a route's answer:
 * over[fn] = (body, headers) => ({ status, json, cacheControl }) | 'throw'.
 */
function fakeProd(over = {}) {
  const grants = []
  const calls = []
  const events = [{ id: 'eeeeeeee-0000-4000-8000-000000000000', type: 'contract.created' }]
  let seq = 0
  const clock = { now: NOW }
  const answer = (status, json, cacheControl) => new Response(JSON.stringify(json), { status,
    headers: { date: new Date(clock.now).toUTCString(), ...(cacheControl ? { 'cache-control': cacheControl } : {}) } })
  const fetchImpl = async (url, init) => {
    const u = new URL(url)
    expect(u.origin).toBe(PROD_ORIGIN)
    const fn = u.pathname.replace('/functions/v1/', '')
    const body = JSON.parse(init.body)
    const headers = init.headers
    calls.push({ fn, body, headers })
    if (over[fn]) {
      const o = over[fn](body, headers, calls)
      if (o === 'throw') throw new TypeError('network')
      if (o) return answer(o.status, o.json, o.cacheControl)
    }
    if (fn === 'manage-entry-agent-credential') {
      if (headers.Authorization !== `Bearer ${TOKEN}`) return answer(403, { error: 'not_authorized' })
      if (body.action === 'issue') {
        const id = `aaaaaaaa-0000-4000-8000-${String(++seq).padStart(12, '0')}`
        const secret = String(seq).repeat(64).slice(0, 64).replace(/[^0-9a-f]/g, 'a')
        grants.push({ id, secret, scopes: body.scopes, revoked_at: null, expires_at: body.expires_at, created_at: new Date(NOW).toISOString() })
        return answer(201, { grant: { id, status: 'issued', contract_id: body.contract_id, issuer_id: USER, issuer_kind: body.issuer_kind, scopes: body.scopes }, secret })
      }
      if (body.action === 'revoke') { const g = grants.find(x => x.id === body.id); if (!g) return answer(403, { error: 'not_authorized' }); g.revoked_at = '2026-12-06T21:01:00Z'; return answer(200, { status: 'revoked' }) }
      if (body.action === 'list') {
        return answer(200, { grants: grants.map(({ id, scopes, revoked_at, expires_at, created_at }) => ({ id, scopes, revoked_at, expires_at, created_at })), live_count: grants.filter(g => !g.revoked_at).length, inactive_omitted: 0 })
      }
    }
    const grantOf = () => grants.find(g => `${g.id}.${g.secret}` === headers['x-trustflow-grant'])
    if (fn === 'validate-invite-token') return answer(200, PREVIEW)
    if (fn === 'delegated-counterpart-accept') {
      const g = grantOf()
      if (!g || body.shown_terms_digest !== digestV2(PREVIEW)) return answer(403, { error: 'delegation_refused' })
      const ev = { id: 'eeeeeeee-0000-4000-8000-000000000001', contract_id: CID, type: 'dod.consent_recorded', hash_version: 5,
        issuer_kind: 'counterpart_account', credential_id: g.id, idempotency_key: `acceptance:${CID}` }
      events.push(ev)
      return answer(201, { status: 'accepted', contract_id: CID, event: ev })
    }
    if (fn === 'delegated-counterpart-read') return grantOf() ? answer(200, { contract: { id: CID }, events, receipt: {} }, 'private, no-store') : answer(403, { error: 'delegation_refused' })
    if (fn === 'log-event') {
      const g = grantOf()
      if (!g) return answer(403, { error: 'delegation_refused' })
      const existing = events.find(e => e.idempotency_key === body.idempotency_key && e.type === body.type)
      if (existing) return answer(200, { deduplicated: true, event: existing })
      const ev = { id: 'eeeeeeee-0000-4000-8000-000000000002', contract_id: CID, type: body.type, hash_version: 5, issuer_kind: 'counterpart_account', credential_id: g.id, idempotency_key: body.idempotency_key }
      events.push(ev)
      return answer(201, { deduplicated: false, event: ev })
    }
    return answer(404, { error: 'not_found' })
  }
  return { fetchImpl, calls, grants, clock }
}
const depsFor = (fake, over = {}) => ({ fetchImpl: fake.fetchImpl, pub: 'sb_publishable_x', now: () => NOW, runId: 'run1',
  session: async () => ({ token: TOKEN, userId: USER, email: EMAIL }), ...over })
const state = () => JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8'))
const fresh = () => { rmSync(dir, { recursive: true }); mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); ready() }

describe('bound to production, and only when told so', () => {
  it('refuses before anything runs: E2E ref, missing or wrong --project-ref, credentials in env, --linked, unknown op', async () => {
    const cases = [
      [[...runArgs('accept').slice(0, 3), '--project-ref', E2E.ref], {}, /e2e_ref_in_arguments/],
      [['accept', '--run-dir', dir], {}, /project_ref_must_be_production/],
      [runArgs('accept'), { X: `https://${E2E.ref}.supabase.co` }, /e2e_ref_in_environment/],
      [runArgs('accept'), { PGPASSWORD: 'x' }, /credential_in_environment/],
      [[...runArgs('accept'), '--linked'], {}, /refused:linked|bad_argument/],
      [runArgs('deploy'), {}, /unknown_operation/],
    ]
    for (const [argv, env, re] of cases) {
      let depsCalled = false
      const lines = []
      let code
      await main({ argv, env, deps: async () => { depsCalled = true; return {} }, appFetch: async () => { depsCalled = true }, input: async () => '', out: l => lines.push(l), exit: c => { code = c } })
      expect(code, String(re)).toBe(1)
      expect(JSON.parse(lines[0]).error, String(re)).toMatch(re)
      expect(depsCalled).toBe(false)
    }
  })

  it('the pinned fetch reaches only the production origin and turns redirects into errors', async () => {
    const seen = []
    const f = pinProdFetch(async (u, init) => { seen.push(init.redirect); return new Response('{}') })
    await f(`${PROD_ORIGIN}/functions/v1/log-event`, { method: 'POST' })
    expect(seen).toEqual(['error'])
    for (const bad of [`https://${E2E.ref}.supabase.co/x`, `http://${PROD.ref}.supabase.co/x`, `${PROD_ORIGIN}.evil.example/x`, 'https://project-trustflow.vercel.app/']) {
      await expect(f(bad)).rejects.toThrow(/refused a destination/)
    }
  })

  it('the run dir must be private, absolute and outside the repo', async () => {
    chmodSync(dir, 0o755)
    expect((await err(() => stageDeal({ dir, contractId: CID, counterpartEmail: EMAIL, input: INVITE }))).label).toBe('run_dir_not_private_0700')
  })
})

describe('staging the handed-over inputs', () => {
  it('stage-key keeps only the refresh token (plain or localStorage JSON), 0600, and never prints it', async () => {
    const lines = []
    await main({ argv: runArgs('stage-key'), env: {}, deps: async () => ({}), input: async () => JSON.stringify({ access_token: TOKEN, refresh_token: REFRESH, user: { email: 'cp@example.test' } }), out: l => lines.push(l), exit: () => {} })
    expect(JSON.parse(lines[0])).toMatchObject({ ok: true, staged: KEY_FILE })
    expect(lines.join('\n')).not.toContain(REFRESH)
    const file = path.join(dir, KEY_FILE)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    expect(saved.refresh_token).toBe(REFRESH)
    expect(JSON.stringify(saved)).not.toContain(TOKEN)
    expect(JSON.stringify(saved)).not.toContain('cp@example.test')
    expect((await err(() => stageKey({ dir, input: REFRESH }))).label).toBe(`already_recorded:${KEY_FILE}`)
  })

  it('stage-key refuses input without a refresh token', async () => {
    for (const input of ['', '{"access_token":"x"}', 'has spaces and !', '{not json']) {
      expect((await err(() => stageKey({ dir, input }))).label, input).toMatch(/^key_input_/)
    }
  })

  it('stage-deal takes the one invite token from a pasted link (never the contract id), 0600', async () => {
    stageDeal({ dir, contractId: CID, counterpartEmail: ' CP@Example.test ', input: `https://project-trustflow.vercel.app/invite/${INVITE.toUpperCase()}?c=${CID}` })
    expect(JSON.parse(readFileSync(path.join(dir, DEAL_FILE), 'utf8'))).toEqual({ contract_id: CID, invite_token: INVITE, counterpart_email: EMAIL })
    expect(statSync(path.join(dir, DEAL_FILE)).mode & 0o777).toBe(0o600)
    rmSync(path.join(dir, DEAL_FILE))
    expect((await err(() => stageDeal({ dir, contractId: CID, counterpartEmail: EMAIL, input: `${INVITE} ${'66666666-6666-4666-8666-666666666666'}` }))).label).toBe('invite_token_not_unique')
    expect((await err(() => stageDeal({ dir, contractId: 'nope', counterpartEmail: EMAIL, input: INVITE }))).label).toBe('contract_id_required')
    expect((await err(() => stageDeal({ dir, contractId: CID, input: INVITE }))).label).toBe('counterpart_email_required')
  })
})

describe('the three flag stages', () => {
  it('accept: issues {read, accept} with the invite, accepts with the v2 digest, then revokes and confirms REVOKED', async () => {
    ready()
    const fake = fakeProd()
    const r = await runStage({ dir, stage: 'accept', deps: depsFor(fake) })
    expect(r).toMatchObject({ ok: true, stage: 'accept', contract_id: CID, revoked: true, event_type: 'dod.consent_recorded' })
    const issue = fake.calls.find(c => c.body.action === 'issue')
    expect(issue.body).toMatchObject({ issuer_kind: 'counterpart_account', scopes: ['read', 'accept'], invite: INVITE, contract_id: CID })
    expect(Date.parse(issue.body.expires_at) - NOW).toBe(3_600_000)
    expect(fake.calls.map(c => c.body.action ?? c.fn)).toEqual(['issue', 'validate-invite-token', 'delegated-counterpart-accept', 'revoke', 'list'])
    expect(fake.grants.every(g => g.revoked_at)).toBe(true)
    expect(state().accept).toMatchObject({ status: 'ok', grant_id: r.grant_id, revocation: { confirmed: true } })
    // No secret or access token in the state file or the result.
    const persisted = readFileSync(path.join(dir, STATE_FILE), 'utf8') + JSON.stringify(r)
    for (const g of fake.grants) expect(persisted).not.toContain(g.secret)
    expect(persisted).not.toContain(TOKEN)
  })

  it('read and append follow in order; append replays the same event; every grant ends REVOKED', async () => {
    ready()
    const fake = fakeProd()
    await runStage({ dir, stage: 'accept', deps: depsFor(fake) })
    const read = await runStage({ dir, stage: 'read', deps: depsFor(fake) })
    expect(read).toMatchObject({ ok: true, stage: 'read', acceptance_event: 'eeeeeeee-0000-4000-8000-000000000001' })
    expect(fake.calls.filter(c => c.body.action === 'issue').at(-1).body).toMatchObject({ scopes: ['read'] })
    expect(fake.calls.filter(c => c.body.action === 'issue').at(-1).body.invite).toBeUndefined()
    const app = await runStage({ dir, stage: 'append', deps: depsFor(fake) })
    expect(app).toMatchObject({ ok: true, stage: 'append', event_type: 'payment.reported' })
    const appends = fake.calls.filter(c => c.fn === 'log-event')
    expect(appends).toHaveLength(2)
    expect(appends[0].body).toEqual({ type: 'payment.reported', contract_id: CID, payload: { note: 'Phase 2 production smoke run1' }, idempotency_key: 'smoke-run1-payment-reported' })
    expect(fake.grants).toHaveLength(3)
    expect(fake.grants.every(g => g.revoked_at)).toBe(true)
  })

  it('stages are ordered and single-shot', async () => {
    ready()
    const fake = fakeProd()
    expect((await err(() => runStage({ dir, stage: 'read', deps: depsFor(fake) }))).label).toBe('previous_stage_not_ok:accept')
    expect(fake.calls).toEqual([])
    await runStage({ dir, stage: 'accept', deps: depsFor(fake) })
    expect((await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake) }))).label).toBe('already_recorded:.claim-accept')
  })

  it('a failed action still revokes its grant (exit 1); an unconfirmed revoke is ambiguous (exit 3)', async () => {
    ready()
    const refused = fakeProd({ 'delegated-counterpart-accept': () => ({ status: 403, json: { error: 'delegation_refused' } }) })
    const e = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(refused) }))
    expect([e.label, e.exitCode]).toEqual(['accept_failed:403', 1])
    expect(refused.grants.every(g => g.revoked_at)).toBe(true)
    expect(state().accept).toMatchObject({ status: 'failed', revocation: { confirmed: true } })

    rmSync(dir, { recursive: true }); mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); ready()
    const stuck = fakeProd({ 'manage-entry-agent-credential': b => (b.action === 'revoke' ? { status: 500, json: { error: 'revoke_failed' } } : null) })
    const e2 = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(stuck) }))
    expect(e2.exitCode).toBe(3)
    expect(e2.label).toMatch(/^grant_not_confirmed_revoked:/)
  })

  it('a revoke that answers 200 but leaves the grant live in the list readback is ambiguous (exit 3)', async () => {
    ready()
    const liar = fakeProd({ 'manage-entry-agent-credential': b => (b.action === 'revoke' ? { status: 200, json: { status: 'revoked' } } : null) })
    const e = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(liar) }))
    expect(e.exitCode).toBe(3)
    expect(e.label).toMatch(/^grant_not_confirmed_revoked:/)
    expect(state().accept.revocation).toMatchObject({ revoked_status: 200, revoked: false, none_live: false, confirmed: false })
  })

  it('issue: a refusal is a known failure with nothing to revoke; a 5xx or a thrown request is ambiguous', async () => {
    for (const [o, code, label] of [[{ status: 403, json: { error: 'not_authorized' } }, 1, 'issue_refused:403'], [{ status: 429, json: {} }, 1, 'issue_refused:429'],
      [{ status: 500, json: {} }, 3, 'issue_outcome_unknown:500'], ['throw', 3, 'issue_outcome_unknown']]) {
      rmSync(dir, { recursive: true }); mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); ready()
      const fake = fakeProd({ 'manage-entry-agent-credential': b => (b.action === 'issue' ? o : null) })
      const e = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake) }))
      expect([e.label, e.exitCode], label).toEqual([label, code])
      expect(fake.calls.some(c => c.body.action === 'revoke'), label).toBe(false)
    }
  })

  it('read without the acceptance event, or cached, fails after revoking; a lost append is ambiguous after revoking', async () => {
    for (const [stage, over, label, code] of [
      ['read', { 'delegated-counterpart-read': () => ({ status: 200, json: { events: [] }, cacheControl: 'private, no-store' }) }, 'read_lacks_acceptance_event', 1],
      ['read', { 'delegated-counterpart-read': () => ({ status: 200, json: { events: [] }, cacheControl: 'max-age=60' }) }, 'read_failed:200', 1],
      ['append', { 'log-event': () => 'throw' }, 'append_outcome_unknown', 3],
      ['append', { 'log-event': (b, h, calls) => (calls.filter(c => c.fn === 'log-event').length === 2 ? { status: 201, json: { deduplicated: false, event: { id: 'x' } } } : null) }, 'replay_not_same_event:201', 3],
    ]) {
      rmSync(dir, { recursive: true }); mkdirSync(dir, { mode: 0o700 }); chmodSync(dir, 0o700); ready()
      const live = {}
      const fake = fakeProd(live)
      await runStage({ dir, stage: 'accept', deps: depsFor(fake) })
      if (stage === 'append') await runStage({ dir, stage: 'read', deps: depsFor(fake) })
      Object.assign(live, over)
      const e = await err(() => runStage({ dir, stage, deps: depsFor(fake) }))
      expect([e.label, e.exitCode], label).toEqual([label, code])
      expect(fake.grants.filter(g => !g.revoked_at), label).toEqual([])
      expect(state()[stage], label).toMatchObject({ status: 'failed', revocation: { confirmed: true } })
      expect(Boolean(state().recovery_required), label).toBe(code === 3)
    }
  })
})

describe('revoke-all (recovery)', () => {
  it('revokes every live grant (each independently) and requires a per-grant REVOKED readback; leftovers are ambiguous', async () => {
    ready()
    const fake = fakeProd()
    fake.grants.push({ id: 'aaaaaaaa-0000-4000-8000-0000000000aa', secret: 'a'.repeat(64), revoked_at: null, expires_at: '2026-12-07T00:00:00Z' },
      { id: 'aaaaaaaa-0000-4000-8000-0000000000bb', secret: 'b'.repeat(64), revoked_at: '2026-12-06T20:00:00Z', expires_at: '2026-12-07T00:00:00Z' })
    expect(await revokeAll({ dir, deps: depsFor(fake) })).toEqual({ ok: true, revoked: ['aaaaaaaa-0000-4000-8000-0000000000aa'],
      confirmed_revoked: ['aaaaaaaa-0000-4000-8000-0000000000aa'], live_count: 0 })
    expect(state().recovery).toMatchObject({ contained: true, unrevoked: [] })
    const stuck = fakeProd({ 'manage-entry-agent-credential': b => (b.action === 'revoke' ? { status: 500, json: {} } : null) })
    stuck.grants.push({ id: 'aaaaaaaa-0000-4000-8000-0000000000cc', secret: 'c'.repeat(64), revoked_at: null, expires_at: '2026-12-07T00:00:00Z' })
    const e = await err(() => revokeAll({ dir, deps: depsFor(stuck) }))
    expect([e.label, e.exitCode]).toEqual(['grants_not_confirmed_revoked:aaaaaaaa-0000-4000-8000-0000000000cc', 3])
  })

  it('a thrown revoke does not stop the others; the readback still decides', async () => {
    ready()
    let n = 0
    const fake = fakeProd({ 'manage-entry-agent-credential': b => (b.action === 'revoke' && n++ === 0 ? 'throw' : null) })
    for (const x of ['d', 'e']) fake.grants.push({ id: `aaaaaaaa-0000-4000-8000-0000000000${x}${x}`, secret: x.repeat(64), revoked_at: null, expires_at: '2026-12-07T00:00:00Z' })
    const e = await err(() => revokeAll({ dir, deps: depsFor(fake) }))
    expect(e.exitCode).toBe(3)
    expect(fake.grants.find(g => g.id.endsWith('ee')).revoked_at).not.toBeNull()
  })

  it('an unknown issue is never cleared by the tool: listed grants are still revoked and read back, the run stays unresolved', async () => {
    ready()
    const pending = { stage: 'accept', status: 'issue_outcome_unknown', scopes: ['read', 'accept'],
      requested_expires_at: new Date(NOW + 3_600_000).toISOString(), started_at: new Date(NOW - 10 * 60_000).toISOString() }
    writePrivate(STATE_FILE, { counterpart_user_id: USER, recovery_required: true, accept: pending })
    const e = await err(() => revokeAll({ dir, deps: depsFor(fakeProd()) }))
    expect([e.label, e.exitCode]).toEqual(['issue_outcome_unresolved:accept', 3])
    expect(state().recovery_required).toBe(true)
    // A same-scope grant is revoked and confirmed, yet does not resolve the request; nor does any amount of time.
    const lookalike = fakeProd()
    lookalike.clock.now = NOW + 7_200_000
    lookalike.grants.push({ id: 'aaaaaaaa-0000-4000-8000-0000000000a1', secret: 'a'.repeat(64), scopes: ['read', 'accept'], revoked_at: null,
      expires_at: pending.requested_expires_at, created_at: new Date(NOW - 9 * 60_000).toISOString() })
    const e1 = await err(() => revokeAll({ dir, deps: depsFor(lookalike, { now: () => NOW + 7_200_000 }) }))
    expect([e1.label, e1.exitCode]).toEqual(['issue_outcome_unresolved:accept', 3])
    expect(lookalike.grants[0].revoked_at).not.toBeNull()
    expect(state().recovery).toMatchObject({ targets: ['aaaaaaaa-0000-4000-8000-0000000000a1'], unrevoked: [], unresolved_issues: ['accept'], contained: false })

    writePrivate(STATE_FILE, { counterpart_user_id: USER, read: { stage: 'read', status: 'revocation_unconfirmed', grant_id: 'aaaaaaaa-0000-4000-8000-0000000000ff', started_at: new Date(NOW).toISOString() } })
    const e3 = await err(() => revokeAll({ dir, deps: depsFor(fakeProd()) }))
    expect([e3.label, e3.exitCode]).toEqual(['grants_not_confirmed_revoked:aaaaaaaa-0000-4000-8000-0000000000ff', 3])
  })

  it('an unexpected error in recovery is ambiguous, not a known failure', async () => {
    ready()
    const e = await err(() => revokeAll({ dir, deps: depsFor(fakeProd(), { session: async () => { throw new Error('boom') } }) }))
    expect([e.label, e.exitCode]).toEqual(['revoke_all_outcome_unknown', 3])
    expect(existsSync(path.join(dir, LOCK_FILE))).toBe(false)
  })
})

describe('binding, serialization and durable ambiguity', () => {
  it('recovery_required blocks every further stage until revoke-all succeeds', async () => {
    ready()
    const fake = fakeProd({ 'delegated-counterpart-accept': () => ({ status: 502, json: {} }) })
    expect((await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake) }))).exitCode).toBe(3)
    expect(state().recovery_required).toBe(true)
    expect((await err(() => runStage({ dir, stage: 'read', deps: depsFor(fakeProd()) }))).label).toBe('recovery_required:run_revoke_all')
    await revokeAll({ dir, deps: depsFor(fake) })
    expect(state().recovery_required).toBe(false)
  })

  it('only the approved counterpart account may act, on an invite that names it', async () => {
    ready()
    const fake = fakeProd()
    const e = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake, { session: async () => ({ token: TOKEN, userId: USER, email: 'someone@else.test' }) }) }))
    expect(e.label).toBe('counterpart_not_approved_account')
    expect(fake.calls).toEqual([])
    fresh()
    const wrongInvite = fakeProd({ 'validate-invite-token': () => ({ status: 200, json: { ...PREVIEW, invited_hirer_email: 'other@example.test' } }) })
    const e2 = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(wrongInvite) }))
    expect(e2.label).toBe('invite_not_for_approved_counterpart')
    expect(wrongInvite.calls.some(c => c.fn === 'delegated-counterpart-accept')).toBe(false)
    expect(wrongInvite.grants.every(g => g.revoked_at)).toBe(true)
  })

  it('the recovery gate is written before the issue and stays set unless the stage affirmatively succeeds', async () => {
    ready()
    const seen = []
    const fake = fakeProd()
    await runStage({ dir, stage: 'accept', deps: depsFor(fake, { writeState: (d, v) => { seen.push(v.recovery_required); writeFileSync(path.join(d, STATE_FILE), JSON.stringify(v), { mode: 0o600 }) } }) })
    expect(seen).toEqual([true, false])
    fresh()
    let n = 0
    const fake2 = fakeProd()
    await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake2, { writeState: (d, v) => { if (n++ > 0) throw new Error('disk'); writeFileSync(path.join(d, STATE_FILE), JSON.stringify(v), { mode: 0o600 }) } }) }))
    expect(state().recovery_required).toBe(true)
  })

  it('a held session lock refuses before any request; the lock is released afterwards', async () => {
    ready()
    writePrivate(LOCK_FILE, {})
    const fake = fakeProd()
    expect((await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake) }))).label).toBe('session_locked')
    expect((await err(() => revokeAll({ dir, deps: depsFor(fake) }))).label).toBe('session_locked')
    expect((await err(() => sessionCheck({ dir, deps: depsFor(fake) }))).label).toBe('session_locked')
    expect(fake.calls).toEqual([])
    rmSync(path.join(dir, LOCK_FILE))
    fresh()
    await runStage({ dir, stage: 'accept', deps: depsFor(fakeProd()) })
    expect(existsSync(path.join(dir, LOCK_FILE))).toBe(false)
  })

  it('the counterpart identity is bound on first use; a different account refuses before issuing', async () => {
    ready()
    const fake = fakeProd()
    await runStage({ dir, stage: 'accept', deps: depsFor(fake) })
    expect(state().counterpart_user_id).toBe(USER)
    const other = fakeProd()
    const e = await err(() => runStage({ dir, stage: 'read', deps: depsFor(other, { session: async () => ({ token: TOKEN, userId: '66666666-6666-4666-8666-666666666666', email: EMAIL }) }) }))
    expect(e.label).toBe('counterpart_identity_changed')
    expect(other.calls).toEqual([])
  })

  it('an issued grant that is not what was requested is revoked and ambiguous', async () => {
    for (const mutate of [g => { g.contract_id = '99999999-9999-4999-8999-999999999999' }, g => { g.issuer_id = '99999999-9999-4999-8999-999999999999' }, g => { g.scopes = ['read'] }]) {
      fresh()
      let fake
      fake = fakeProd({ 'manage-entry-agent-credential': b => {
        if (b.action !== 'issue') return null
        const id = 'aaaaaaaa-0000-4000-8000-000000000077'
        fake.grants.push({ id, secret: '7'.repeat(64), scopes: b.scopes, revoked_at: null, expires_at: b.expires_at })
        const grant = { id, contract_id: CID, issuer_id: USER, issuer_kind: 'counterpart_account', scopes: b.scopes }
        mutate(grant)
        return { status: 201, json: { grant, secret: '7'.repeat(64) } }
      } })
      const e = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake) }))
      expect([e.label, e.exitCode]).toEqual(['issued_grant_not_as_requested', 3])
      expect(fake.calls.some(c => c.body.action === 'revoke' && c.body.id === 'aaaaaaaa-0000-4000-8000-000000000077')).toBe(true)
      expect(fake.calls.some(c => c.fn === 'delegated-counterpart-accept')).toBe(false)
    }
  })

  it('a 2xx write whose evidence does not check out is ambiguous; a 4xx refusal is a known failure', async () => {
    fresh()
    const odd = fakeProd({ 'delegated-counterpart-accept': () => ({ status: 201, json: { status: 'accepted', contract_id: CID, event: { id: 'not-a-uuid' } } }) })
    expect((await err(() => runStage({ dir, stage: 'accept', deps: depsFor(odd) }))).exitCode).toBe(3)
    fresh()
    const refused = fakeProd({ 'delegated-counterpart-accept': () => ({ status: 409, json: { error: 'terms_changed' } }) })
    expect((await err(() => runStage({ dir, stage: 'accept', deps: depsFor(refused) }))).label).toBe('accept_failed:409')
  })

  it('a state write that fails before the issue stops with nothing issued; after the issue it is ambiguous', async () => {
    fresh()
    const fake = fakeProd()
    const e = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake, { writeState: () => { throw new Error('disk') } }) }))
    expect([e.label, e.exitCode]).toEqual(['state_write_failed_before_issue', 1])
    expect(fake.calls).toEqual([])
    fresh()
    let n = 0
    const fake2 = fakeProd()
    const e2 = await err(() => runStage({ dir, stage: 'accept', deps: depsFor(fake2, { writeState: (d, v) => { if (n++ > 0) throw new Error('disk'); writeFileSync(path.join(d, STATE_FILE), JSON.stringify(v), { mode: 0o600 }) } }) }))
    expect([e2.label, e2.exitCode]).toEqual(['state_write_failed', 3])
    expect(fake2.grants.every(g => g.revoked_at)).toBe(true)
  })
})

describe('public key and session containment', () => {
  it('refreshSession: verified rotation saved 0600 and the marker cleared; any uncertain outcome leaves the marker and blocks', async () => {
    const keyFile = path.join(dir, KEY_FILE)
    const marker = path.join(dir, REFRESH_MARKER)
    const reset = () => { rmSync(marker, { force: true }); writeFileSync(keyFile, JSON.stringify({ refresh_token: REFRESH }), { mode: 0o600 }) }
    const reply = (status, body) => async (u, init) => {
      expect(u).toBe(`${PROD_ORIGIN}/auth/v1/token?grant_type=refresh_token`)
      expect(init.headers.apikey).toBe('sb_publishable_x')
      expect(existsSync(marker)).toBe(true)
      return new Response(JSON.stringify(body), { status })
    }
    reset()
    expect(await refreshSession({ fetchImpl: reply(200, { access_token: TOKEN, refresh_token: 'nextToken_1234567890', user: { id: USER, email: ' CP@example.test ' } }), pub: 'sb_publishable_x', keyFile }))
      .toEqual({ token: TOKEN, userId: USER, email: EMAIL })
    expect(JSON.parse(readFileSync(keyFile, 'utf8')).refresh_token).toBe('nextToken_1234567890')
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    expect(existsSync(marker)).toBe(false)
    for (const [fetchImpl, label] of [
      [reply(200, { access_token: TOKEN, user: { id: USER } }), 'session_rotation_unknown'],
      [reply(200, { access_token: TOKEN, refresh_token: REFRESH, user: { id: USER } }), 'session_rotation_unknown'],
      [reply(200, { access_token: TOKEN, refresh_token: 'bad token!' }), 'session_rotation_unknown'],
      [reply(502, {}), 'session_refresh_outcome_unknown:502'],
      [async () => { throw new Error('net') }, 'session_refresh_outcome_unknown'],
    ]) {
      reset()
      const e = await err(() => refreshSession({ fetchImpl, pub: 'sb_publishable_x', keyFile }))
      expect([e.label, e.exitCode, existsSync(marker)], label).toEqual([label, 3, true])
    }
    // While the marker stands, nothing refreshes again.
    let called = false
    expect((await err(() => refreshSession({ fetchImpl: async () => { called = true }, pub: 'p', keyFile }))).label).toBe('session_rotation_unresolved')
    expect(called).toBe(false)
    reset()
    const gone = await err(() => refreshSession({ fetchImpl: reply(400, { error_code: 'refresh_token_not_found' }), pub: 'sb_publishable_x', keyFile }))
    expect([gone.label, gone.exitCode, existsSync(marker)]).toEqual(['counterpart_session_gone', 1, false])
  })

  it('stage-pub takes the one sb_publishable_ key from the production bundle, via the app origin only', async () => {
    const page = (html, js) => async u => (u === `${APPROVED_APP}/` ? new Response(html) : u === `${APPROVED_APP}/assets/index-abc.js` ? new Response(js) : new Response('', { status: 404 }))
    const html = '<script src="/assets/index-abc.js"></script>'
    expect(await stagePub({ dir, fetchImpl: page(html, `x="${PROD.ref}.supabase.co";k="sb_publishable_AbCdEfGhIjKl"`) })).toEqual({ ok: true, staged: PUB_FILE })
    expect(JSON.parse(readFileSync(path.join(dir, PUB_FILE), 'utf8')).publishable_key).toBe('sb_publishable_AbCdEfGhIjKl')
    rmSync(path.join(dir, PUB_FILE))
    for (const [js, label] of [[`x="${E2E.ref}.supabase.co";k="sb_publishable_AbCdEfGhIjKl"`, 'bundle_not_production'],
      [`x="${PROD.ref}.supabase.co";a="sb_publishable_AbCdEfGhIjKl";b="sb_publishable_ZzZzZzZzZzZz"`, 'publishable_key_not_unique'],
      [`x="${PROD.ref}.supabase.co"`, 'publishable_key_not_unique']]) {
      expect((await err(() => stagePub({ dir, fetchImpl: page(html, js) }))).label).toBe(label)
    }
    const appOnly = pinFetch(async () => new Response(''), APPROVED_APP)
    await expect(appOnly(`${PROD_ORIGIN}/rest/v1/`)).rejects.toThrow(/pinned origin/)
  })

  it("session-check: only GoTrue's session-gone answer is containment; uncertain rotation needs the sign-out-everywhere attestation", async () => {
    ready()
    const marker = path.join(dir, REFRESH_MARKER)
    const reset = () => { rmSync(marker, { force: true }); writeFileSync(path.join(dir, KEY_FILE), JSON.stringify({ refresh_token: REFRESH }), { mode: 0o600 }) }
    const at = (status, body) => ({ fetchImpl: async (u, init) => { expect(u).toBe(`${PROD_ORIGIN}/auth/v1/token?grant_type=refresh_token`); expect(init.body).toContain(REFRESH); return new Response(JSON.stringify(body), { status }) }, pub: 'sb_publishable_x' })
    for (const code of ['refresh_token_not_found', 'session_not_found']) {
      reset()
      expect(await sessionCheck({ dir, deps: at(400, { error_code: code }) })).toEqual({ ok: true, session: 'contained' })
      expect(existsSync(marker)).toBe(false)
    }
    for (const [status, body] of [[401, { message: 'Invalid API key' }], [400, { error_code: 'validation_failed' }], [400, {}], [503, {}], [200, {}], [200, { refresh_token: REFRESH }]]) {
      reset()
      expect((await err(() => sessionCheck({ dir, deps: at(status, body) }))).exitCode, `${status}`).toBe(3)
      expect(existsSync(marker), `${status}`).toBe(true)
    }
    reset()
    expect((await err(() => sessionCheck({ dir, deps: { fetchImpl: async () => { throw new Error('net') }, pub: 'p' } }))).exitCode).toBe(3)
    // A prior unknown rotation: a gone-answer alone proves nothing; it needs the attestation.
    const e = await err(() => sessionCheck({ dir, deps: at(400, { error_code: 'refresh_token_not_found' }) }))
    expect([e.label, e.exitCode]).toEqual(['session_rotation_unresolved:attest_signed_out_everywhere', 3])
    expect(await sessionCheck({ dir, deps: at(400, { error_code: 'refresh_token_not_found' }), attest: 'signed-out-everywhere' }))
      .toEqual({ ok: true, session: 'contained', attested: 'signed-out-everywhere' })
    expect(existsSync(marker)).toBe(false)
    // Still live: the verified rotation is saved and the check refuses.
    reset()
    expect((await err(() => sessionCheck({ dir, deps: at(200, { refresh_token: 'rotatedToken_1234567890' }) }))).label).toBe('session_still_live')
    expect(JSON.parse(readFileSync(path.join(dir, KEY_FILE), 'utf8')).refresh_token).toBe('rotatedToken_1234567890')
    expect(existsSync(marker)).toBe(false)
    expect(existsSync(path.join(dir, LOCK_FILE))).toBe(false)
  })



  it('the R13/E2E tools are unchanged by this module (still E2E-pinned)', () => {
    const helper = readFileSync(path.join(process.cwd(), 'scripts/agents/r13-fixture-helper.mjs'), 'utf8')
    expect(helper).toMatch(/yqjtawffpesplqyurlpj|E2E_ORIGIN/)
    expect(existsSync(path.join(process.cwd(), 'scripts/r14/phase2-smoke.mjs'))).toBe(true)
  })
})

describe('logout (K5 containment, server side)', () => {
  const auth = handler => {
    const calls = []
    return { calls, fetchImpl: async (u, init) => { calls.push({ u, init }); return handler(u, init) } }
  }
  it('ends every session of the approved counterpart: one refresh, then POST /auth/v1/logout?scope=global with its access token; 204 only', async () => {
    fresh()
    const a = auth(() => new Response(null, { status: 204 }))
    const out = await logout({ dir, deps: { ...depsFor(fakeProd()), fetchImpl: a.fetchImpl, pub: 'sb_publishable_x' } })
    expect(out).toEqual({ ok: true, logout: 'global', user_id: USER, next: 'session-check' })
    expect(a.calls).toHaveLength(1)
    expect(a.calls[0].u).toBe(`${PROD_ORIGIN}/auth/v1/logout?scope=global`)
    expect(a.calls[0].init).toMatchObject({ method: 'POST', headers: { apikey: 'sb_publishable_x', Authorization: `Bearer ${TOKEN}` } })
    expect(state().logout).toMatchObject({ status: 'done', scope: 'global', user_id: USER, http_status: 204 })
    expect(JSON.stringify(state())).not.toContain(TOKEN)
    expect(existsSync(path.join(dir, LOCK_FILE))).toBe(false)
  })

  it('anything but 204, or a thrown request, is ambiguous and recorded', async () => {
    for (const [h, label] of [[() => new Response('{}', { status: 401 }), 'logout_outcome_unknown:401'],
      [() => new Response('{}', { status: 500 }), 'logout_outcome_unknown:500'],
      [() => new Response(null, { status: 200 }), 'logout_outcome_unknown:200'],
      [() => { throw new Error('net') }, 'logout_outcome_unknown:no_response']]) {
      fresh()
      const e = await err(() => logout({ dir, deps: { ...depsFor(fakeProd()), fetchImpl: auth(h).fetchImpl } }))
      expect([e.label, e.exitCode], label).toEqual([label, 3])
      expect(state().logout.status, label).toBe('outcome_unknown')
    }
  })

  it('refuses before any request: a different account, a held lock, or a state write that fails first', async () => {
    fresh()
    let a = auth(() => new Response(null, { status: 204 }))
    let e = await err(() => logout({ dir, deps: { ...depsFor(fakeProd(), { session: async () => ({ token: TOKEN, userId: USER, email: 'x@else.test' }) }), fetchImpl: a.fetchImpl } }))
    expect([e.label, a.calls.length]).toEqual(['counterpart_not_approved_account', 0])
    writePrivate(STATE_FILE, { counterpart_user_id: '66666666-6666-4666-8666-666666666666' })
    e = await err(() => logout({ dir, deps: { ...depsFor(fakeProd()), fetchImpl: a.fetchImpl } }))
    expect([e.label, a.calls.length]).toEqual(['counterpart_identity_changed', 0])
    fresh()
    writePrivate(LOCK_FILE, {})
    e = await err(() => logout({ dir, deps: { ...depsFor(fakeProd()), fetchImpl: a.fetchImpl } }))
    expect([e.label, a.calls.length]).toEqual(['session_locked', 0])
    fresh()
    e = await err(() => logout({ dir, deps: { ...depsFor(fakeProd(), { writeState: () => { throw new Error('disk') } }), fetchImpl: a.fetchImpl } }))
    expect([e.label, e.exitCode, a.calls.length]).toEqual(['state_write_failed_before_logout', 1, 0])
  })

  it('a result that cannot be recorded is ambiguous; a session already gone at the refresh stays a known exit 1', async () => {
    fresh()
    let n = 0
    const a = auth(() => new Response(null, { status: 204 }))
    const e = await err(() => logout({ dir, deps: { ...depsFor(fakeProd(), { writeState: (d, v) => { if (n++ > 0) throw new Error('disk'); writeFileSync(path.join(d, STATE_FILE), JSON.stringify(v), { mode: 0o600 }) } }), fetchImpl: a.fetchImpl } }))
    expect([e.label, e.exitCode, a.calls.length]).toEqual(['state_write_failed', 3, 1])
    fresh()
    const gone = await err(() => logout({ dir, deps: { ...depsFor(fakeProd(), { session: async () => { throw new R14Error('counterpart_session_gone') } }), fetchImpl: a.fetchImpl } }))
    expect([gone.label, gone.exitCode]).toEqual(['counterpart_session_gone', 1])
    const odd = await err(() => logout({ dir, deps: { ...depsFor(fakeProd(), { session: async () => { throw new Error('boom') } }), fetchImpl: a.fetchImpl } }))
    expect([odd.label, odd.exitCode]).toEqual(['logout_outcome_unknown', 3])
  })
})
