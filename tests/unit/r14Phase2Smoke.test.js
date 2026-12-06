import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { E2E, PROD } from '../../scripts/r14/lib.mjs'
import {
  DEAL_FILE, KEY_FILE, PROD_ORIGIN, STATE_FILE, main, pinProdFetch, revokeAll, runStage, stageDeal, stageKey,
} from '../../scripts/r14/phase2-smoke.mjs'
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
const ready = () => { writePrivate(DEAL_FILE, { contract_id: CID, invite_token: INVITE }); writePrivate(KEY_FILE, { refresh_token: REFRESH }) }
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
  const answer = (status, json, cacheControl) => new Response(JSON.stringify(json), { status, headers: cacheControl ? { 'cache-control': cacheControl } : {} })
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
        grants.push({ id, secret, scopes: body.scopes, revoked_at: null, expires_at: body.expires_at })
        return answer(201, { grant: { id, status: 'issued', scopes: body.scopes }, secret })
      }
      if (body.action === 'revoke') { const g = grants.find(x => x.id === body.id); if (!g) return answer(403, { error: 'not_authorized' }); g.revoked_at = '2026-12-06T21:01:00Z'; return answer(200, { status: 'revoked' }) }
      if (body.action === 'list') {
        return answer(200, { grants: grants.map(({ id, scopes, revoked_at, expires_at }) => ({ id, scopes, revoked_at, expires_at })), live_count: grants.filter(g => !g.revoked_at).length, inactive_omitted: 0 })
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
  return { fetchImpl, calls, grants }
}
const depsFor = (fake, over = {}) => ({ fetchImpl: fake.fetchImpl, pub: 'sb_publishable_x', now: () => NOW, runId: 'run1',
  session: async () => ({ token: TOKEN, userId: USER }), ...over })
const state = () => JSON.parse(readFileSync(path.join(dir, STATE_FILE), 'utf8'))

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
      await main({ argv, env, deps: async () => { depsCalled = true; return {} }, input: async () => '', out: l => lines.push(l), exit: c => { code = c } })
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
    expect((await err(() => stageDeal({ dir, contractId: CID, input: INVITE }))).label).toBe('run_dir_not_private_0700')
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
    stageDeal({ dir, contractId: CID, input: `https://project-trustflow.vercel.app/invite/${INVITE.toUpperCase()}?c=${CID}` })
    expect(JSON.parse(readFileSync(path.join(dir, DEAL_FILE), 'utf8'))).toEqual({ contract_id: CID, invite_token: INVITE })
    expect(statSync(path.join(dir, DEAL_FILE)).mode & 0o777).toBe(0o600)
    rmSync(path.join(dir, DEAL_FILE))
    expect((await err(() => stageDeal({ dir, contractId: CID, input: `${INVITE} ${'66666666-6666-4666-8666-666666666666'}` }))).label).toBe('invite_token_not_unique')
    expect((await err(() => stageDeal({ dir, contractId: 'nope', input: INVITE }))).label).toBe('contract_id_required')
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
      ['append', { 'log-event': (b, h, calls) => (calls.filter(c => c.fn === 'log-event').length === 2 ? { status: 201, json: { deduplicated: false, event: { id: 'x' } } } : null) }, 'replay_not_same_event:201', 1],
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
    }
  })
})

describe('revoke-all (recovery)', () => {
  it('revokes every live grant and requires none live; a remaining live grant is ambiguous', async () => {
    ready()
    const fake = fakeProd()
    fake.grants.push({ id: 'aaaaaaaa-0000-4000-8000-0000000000aa', secret: 'a'.repeat(64), revoked_at: null, expires_at: '2026-12-07T00:00:00Z' },
      { id: 'aaaaaaaa-0000-4000-8000-0000000000bb', secret: 'b'.repeat(64), revoked_at: '2026-12-06T20:00:00Z', expires_at: '2026-12-07T00:00:00Z' })
    expect(await revokeAll({ dir, deps: depsFor(fake) })).toEqual({ ok: true, revoked: ['aaaaaaaa-0000-4000-8000-0000000000aa'], live_count: 0 })
    const stuck = fakeProd({ 'manage-entry-agent-credential': b => (b.action === 'revoke' ? { status: 500, json: {} } : null) })
    stuck.grants.push({ id: 'aaaaaaaa-0000-4000-8000-0000000000cc', secret: 'c'.repeat(64), revoked_at: null, expires_at: '2026-12-07T00:00:00Z' })
    const e = await err(() => revokeAll({ dir, deps: depsFor(stuck) }))
    expect([e.label, e.exitCode]).toEqual(['grants_still_live', 3])
  })

  it('the R13/E2E tools are unchanged by this module (still E2E-pinned)', () => {
    const helper = readFileSync(path.join(process.cwd(), 'scripts/agents/r13-fixture-helper.mjs'), 'utf8')
    expect(helper).toMatch(/yqjtawffpesplqyurlpj|E2E_ORIGIN/)
    expect(existsSync(path.join(process.cwd(), 'scripts/r14/phase2-smoke.mjs'))).toBe(true)
  })
})
