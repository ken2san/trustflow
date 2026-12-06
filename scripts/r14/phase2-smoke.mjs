#!/usr/bin/env node
// Row 14 R14-8: the PRODUCTION Phase 2 smoke + revoke procedure (card
// "Build needed" #1). One positive action per flag, on one dedicated production
// test deal, through the product's own API, then every grant it issued is
// revoked and read back as REVOKED. Runbook: .ada/r14-prod-runbook.md (R14-8).
//
// BOUND TO PRODUCTION ONLY, AND ONLY WHEN TOLD SO
//   Every stage needs `--project-ref fqgpzhwvvfsxswlnbbgg` spelled out and a
//   0700 run dir outside the repo. The E2E ref anywhere in argv or the
//   environment, `--linked`, or a credential variable in the environment is
//   refused before anything runs. Every HTTP request goes to the production
//   Supabase origin or nowhere, and redirects are errors. The R13/E2E tools are
//   unchanged and still refuse production.
//
// NO SERVICE ROLE, NO SIGN-IN
//   Production enforces CAPTCHA on sign-in, so no tool can sign in, and Row 14
//   uses no service_role. Grants are issued, listed and revoked by the
//   COUNTERPART ACCOUNT through `manage-entry-agent-credential`, with a session
//   refreshed from a refresh token Kenji hands over once (`stage-key`; the
//   scripts/lib/ownerKey.mjs mechanism: a refresh is not a sign-in). Its
//   rotation is written back 0600. Containment for that credential: sign the
//   counterpart session out in the browser it came from.
//
// STAGES (single-shot, in R14-8 order; each claims `.claim-<stage>`)
//   stage-key   stdin: the counterpart's refresh token (or the whole
//               `sb-…-auth-token` localStorage JSON); writes counterpart-key.json
//   stage-deal  --contract <uuid>; stdin: the invite link or token; writes deal.json
//   accept      flag ENTRY_DELEGATED_ACCEPT on: issue {read, accept} with the
//               invite → preview → v2 digest → accept 201 → revoke → list
//   read        flag ENTRY_DELEGATED_COUNTERPART_READ on: issue {read} → read 200
//               (private, no-store; holds the acceptance event) → revoke → list
//   append      flag ENTRY_DELEGATED_COUNTERPART_APPEND on: issue
//               {payment.reported} → append 201 → same request replays 200 →
//               revoke → list
//   revoke-all  recovery: revoke every live grant this counterpart holds on
//               the deal, then require none live
// Every stage that issued a grant revokes it in `finally`, success or not, and
// requires the list readback to show it REVOKED with none live.
// Exit: 0 verified; 1 refused or failed with the state known (grants revoked);
// 3 AMBIGUOUS (a grant may be live, or the write outcome is unknown) → run
// revoke-all and the card's per-flag recovery.
// Output: one JSON line of labels and non-secret ids; never a token or secret.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { constants, existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { PROD, R14Error, REPO_ROOT, AMBIGUOUS, refuseForeignTarget } from './lib.mjs'
import { writeCredentialFile } from '../lib/credentialFile.mjs'
import { ownerSessionFromKey } from '../lib/ownerKey.mjs'
import { readPublishableKey } from '../../tests/e2e/publishableKey.js'
import { digestV2 } from '../agents/published-digest.mjs'
import { isOwnEvent } from '../agents/counterpart-phase2-agent.mjs'
import { isOwnAcceptance } from '../agents/counterpart-accept-agent.mjs'

export const PROD_ORIGIN = `https://${PROD.ref}.supabase.co`
export const STAGES = Object.freeze(['accept', 'read', 'append'])
export const KEY_FILE = 'counterpart-key.json'
export const DEAL_FILE = 'deal.json'
export const STATE_FILE = 'smoke-state.json'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const GRANT_TTL_MS = 60 * 60 * 1000
const SCOPES = Object.freeze({ accept: ['read', 'accept'], read: ['read'], append: ['payment.reported'] })
const PREV = Object.freeze({ accept: null, read: 'accept', append: 'read' })

const fail = label => { throw new R14Error(label) }
const ambiguous = label => { throw new R14Error(label, AMBIGUOUS) }

/** Every request goes to the production Supabase origin or nowhere; redirects are errors. */
export function pinProdFetch(base) {
  return (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    let origin = null
    try { origin = new URL(url).origin } catch { /* refused below */ }
    if (origin !== PROD_ORIGIN) return Promise.reject(new Error('phase2 smoke: refused a destination other than production'))
    return base(input, { ...init, redirect: 'error' })
  }
}

function assertRunDir(dir) {
  if (!dir || !path.isAbsolute(dir)) fail('run_dir_required')
  let st
  try { st = lstatSync(dir) } catch { fail('run_dir_missing') }
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700) fail('run_dir_not_private_0700')
  if (path.resolve(dir).startsWith(REPO_ROOT + path.sep)) fail('run_dir_inside_repo')
  return dir
}

function readPrivateJson(file, label) {
  let st
  try { st = lstatSync(file) } catch { fail(`missing:${label}`) }
  if (!st.isFile() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o600) fail(`unsafe_file:${label}`)
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fail(`malformed:${label}`) }
}

function writeNew(file, value, label) {
  try {
    writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL })
  } catch (e) {
    fail(e?.code === 'EEXIST' ? `already_recorded:${label}` : `write_failed:${label}`)
  }
}

/** stage-key: keep only the refresh token from what Kenji pastes; print nothing of it. */
export async function stageKey({ dir, input }) {
  assertRunDir(dir)
  const text = String(input ?? '').trim()
  let token = text
  if (text.startsWith('{')) {
    let v
    try { v = JSON.parse(text) } catch { fail('key_input_malformed') }
    token = typeof v?.refresh_token === 'string' ? v.refresh_token : (typeof v?.currentSession?.refresh_token === 'string' ? v.currentSession.refresh_token : '')
  }
  if (!/^[A-Za-z0-9_-]{8,512}$/.test(token)) fail('key_input_has_no_refresh_token')
  const file = path.join(dir, KEY_FILE)
  if (existsSync(file)) fail(`already_recorded:${KEY_FILE}`)
  await writeCredentialFile(file, { refresh_token: token, minted_at: new Date().toISOString(),
    note: 'Phase 2 production smoke: the counterpart account refresh token. Sign that session out after the smoke.' })
  return { ok: true, staged: KEY_FILE }
}

/** stage-deal: the dedicated test deal and its invite token (a capability: 0600, never printed). */
export function stageDeal({ dir, contractId, input }) {
  assertRunDir(dir)
  if (!UUID.test(contractId ?? '')) fail('contract_id_required')
  const found = String(input ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []
  const tokens = [...new Set(found.map(t => t.toLowerCase()))].filter(t => t !== contractId)
  if (tokens.length !== 1) fail('invite_token_not_unique')
  writeNew(path.join(dir, DEAL_FILE), { contract_id: contractId, invite_token: tokens[0] }, DEAL_FILE)
  return { ok: true, staged: DEAL_FILE, contract_id: contractId }
}

/** The product API, for one counterpart session: each returns { status, json, cacheControl }. */
export function makeApi({ fetchImpl, pub }) {
  const call = async (fn, { body, bearer, grant }) => {
    const headers = { 'Content-Type': 'application/json', apikey: pub }
    if (bearer) headers.Authorization = `Bearer ${bearer}`
    if (grant) headers['x-trustflow-grant'] = grant
    const r = await fetchImpl(`${PROD_ORIGIN}/functions/v1/${fn}`, { method: 'POST', headers, body: JSON.stringify(body) })
    let json = null
    try { json = JSON.parse(await r.text()) } catch { /* status only */ }
    return { status: r.status, json, cacheControl: r.headers?.get?.('cache-control') ?? null }
  }
  return {
    issue: (token, contractId, scopes, expiresAt, invite) => call('manage-entry-agent-credential', { bearer: token,
      body: { action: 'issue', contract_id: contractId, issuer_kind: 'counterpart_account', scopes, expires_at: expiresAt, ...(invite ? { invite } : {}) } }),
    revoke: (token, contractId, id) => call('manage-entry-agent-credential', { bearer: token, body: { action: 'revoke', contract_id: contractId, id } }),
    list: (token, contractId) => call('manage-entry-agent-credential', { bearer: token, body: { action: 'list', contract_id: contractId } }),
    preview: invite => call('validate-invite-token', { body: { invite_token: invite } }),
    accept: (grant, invite, digest) => call('delegated-counterpart-accept', { grant, body: { invite_token: invite, shown_terms_digest: digest, shown_terms_version: 2 } }),
    read: (grant, contractId) => call('delegated-counterpart-read', { grant, body: { contract_id: contractId } }),
    append: (grant, body) => call('log-event', { grant, body }),
  }
}

/** Revoke one grant and prove from the list that it is REVOKED and nothing is live. */
async function revokeAndConfirm(api, token, contractId, grantId) {
  const rv = await api.revoke(token, contractId, grantId)
  const ls = await api.list(token, contractId)
  const grants = ls.status === 200 && Array.isArray(ls.json?.grants) ? ls.json.grants : null
  const row = grants?.find(g => g?.id === grantId)
  const revoked = Boolean(row?.revoked_at)
  const noneLive = ls.json?.live_count === 0
  return { revoked_status: rv.status, revoked, none_live: noneLive, confirmed: rv.status === 200 && revoked && noneLive }
}

/**
 * Run one flag stage. deps (injectable for offline tests): fetchImpl, pub,
 * session(keyFile) → { token, userId }, now(), runId.
 */
export async function runStage({ dir, stage, deps }) {
  if (!STAGES.includes(stage)) fail(`unknown_stage:${stage}`)
  assertRunDir(dir)
  const deal = readPrivateJson(path.join(dir, DEAL_FILE), DEAL_FILE)
  if (!UUID.test(deal.contract_id ?? '') || !UUID.test(deal.invite_token ?? '')) fail(`malformed:${DEAL_FILE}`)
  readPrivateJson(path.join(dir, KEY_FILE), KEY_FILE)
  const statePath = path.join(dir, STATE_FILE)
  const state = existsSync(statePath) ? readPrivateJson(statePath, STATE_FILE) : {}
  if (PREV[stage] && state[PREV[stage]]?.status !== 'ok') fail(`previous_stage_not_ok:${PREV[stage]}`)
  // Single shot: the claim is taken before any credential is used or request sent.
  writeNew(path.join(dir, `.claim-${stage}`), { stage, at: new Date(deps.now()).toISOString() }, `.claim-${stage}`)

  const api = makeApi({ fetchImpl: deps.fetchImpl, pub: deps.pub })
  const session = await deps.session(path.join(dir, KEY_FILE))
  if (!session?.token || !UUID.test(session.userId ?? '')) fail('counterpart_session_failed')
  const contractId = deal.contract_id
  const expiresAt = new Date(deps.now() + GRANT_TTL_MS).toISOString()

  // Write-ahead: an issue whose response is lost is still revoked by revoke-all.
  const record = { stage, status: 'issuing', contract_id: contractId, issuer_id: session.userId, started_at: new Date(deps.now()).toISOString() }
  saveState(statePath, { ...state, [stage]: record })
  let issued
  try {
    issued = await api.issue(session.token, contractId, [...SCOPES[stage]], expiresAt, stage === 'accept' ? deal.invite_token : undefined)
  } catch {
    saveState(statePath, { ...state, [stage]: { ...record, status: 'issue_outcome_unknown' } })
    return ambiguous('issue_outcome_unknown')
  }
  if (issued.status !== 201 || !UUID.test(issued.json?.grant?.id ?? '') || !/^[0-9a-f]{64}$/.test(issued.json?.secret ?? '')) {
    saveState(statePath, { ...state, [stage]: { ...record, status: 'issue_refused', issue_status: issued.status } })
    // A refusal answer means nothing was written (the API's contract); anything else is unknown.
    return [400, 403, 429, 503].includes(issued.status) ? fail(`issue_refused:${issued.status}`) : ambiguous(`issue_outcome_unknown:${issued.status}`)
  }
  const grantId = issued.json.grant.id
  const grant = `${grantId}.${issued.json.secret}`
  let result
  let error = null
  try {
    result = await act(stage, { api, grant, grantId, deal, state, runId: deps.runId })
  } catch (e) {
    // A thrown request (lost response) leaves the write outcome unknown.
    error = e instanceof R14Error ? e : new R14Error(`${stage}_outcome_unknown`, AMBIGUOUS)
  }
  // Always: revoke what this stage issued, and prove it.
  let rev
  try { rev = await revokeAndConfirm(api, session.token, contractId, grantId) } catch { rev = { confirmed: false } }
  const outcome = error ? { status: 'failed', error: error.label ?? 'error' } : { status: 'ok', ...result }
  saveState(statePath, { ...state, [stage]: { ...record, ...outcome, grant_id: grantId, revocation: rev, finished_at: new Date(deps.now()).toISOString() } })
  if (!rev.confirmed) return ambiguous(`grant_not_confirmed_revoked:${grantId}`)
  if (error) throw error
  return { ok: true, stage, contract_id: contractId, grant_id: grantId, revoked: true, ...result }
}

function saveState(file, value) {
  writeFileSync(file, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 })
}

/** The one positive action per flag, on the issued grant. */
async function act(stage, { api, grant, grantId, deal, state, runId }) {
  const contractId = deal.contract_id
  if (stage === 'accept') {
    const shown = await api.preview(deal.invite_token)
    if (shown.status !== 200 || !shown.json || typeof shown.json !== 'object') fail(`preview_failed:${shown.status}`)
    let digest
    try { digest = digestV2(shown.json) } catch { digest = null }
    if (!/^[0-9a-f]{64}$/.test(digest ?? '')) fail('digest_failed')
    const r = await api.accept(grant, deal.invite_token, digest)
    if (r.status !== 201 || r.json?.status !== 'accepted' || r.json?.contract_id !== contractId || !isOwnAcceptance(r.json, grantId)) {
      return r.status >= 500 || r.status === 0 ? ambiguous(`accept_outcome_unknown:${r.status}`) : fail(`accept_failed:${r.status}`)
    }
    return { event_id: r.json.event.id, event_type: 'dod.consent_recorded' }
  }
  if (stage === 'read') {
    const r = await api.read(grant, contractId)
    if (r.status !== 200 || r.cacheControl !== 'private, no-store') fail(`read_failed:${r.status}`)
    const acceptEvent = state.accept?.event_id
    const events = Array.isArray(r.json?.events) ? r.json.events : []
    if (!UUID.test(acceptEvent ?? '') || !events.some(e => e?.id === acceptEvent && e?.type === 'dod.consent_recorded')) fail('read_lacks_acceptance_event')
    return { events_seen: events.length, acceptance_event: acceptEvent }
  }
  const key = `smoke-${runId}-payment-reported`
  const body = { type: 'payment.reported', contract_id: contractId, payload: { note: `Phase 2 production smoke ${runId}` }, idempotency_key: key }
  const first = await api.append(grant, body)
  const ev = { contractId, grantId, type: 'payment.reported', key }
  if (first.status !== 201 || first.json?.deduplicated !== false || !isOwnEvent(first.json, ev)) {
    return first.status >= 500 || first.status === 0 ? ambiguous(`append_outcome_unknown:${first.status}`) : fail(`append_failed:${first.status}`)
  }
  const again = await api.append(grant, body)
  if (again.status !== 200 || again.json?.deduplicated !== true || again.json?.event?.id !== first.json.event.id) fail(`replay_not_same_event:${again.status}`)
  return { event_id: first.json.event.id, event_type: 'payment.reported' }
}

/** Recovery: revoke every live grant this counterpart holds on the deal; require none live. */
export async function revokeAll({ dir, deps }) {
  assertRunDir(dir)
  const deal = readPrivateJson(path.join(dir, DEAL_FILE), DEAL_FILE)
  const api = makeApi({ fetchImpl: deps.fetchImpl, pub: deps.pub })
  const session = await deps.session(path.join(dir, KEY_FILE))
  if (!session?.token) fail('counterpart_session_failed')
  const ls = await api.list(session.token, deal.contract_id)
  if (ls.status !== 200 || !Array.isArray(ls.json?.grants)) return ambiguous(`list_failed:${ls.status}`)
  const live = ls.json.grants.filter(g => g && !g.revoked_at && Date.parse(g.expires_at) > deps.now())
  for (const g of live) await api.revoke(session.token, deal.contract_id, g.id)
  const after = await api.list(session.token, deal.contract_id)
  if (after.status !== 200 || after.json?.live_count !== 0) return ambiguous('grants_still_live')
  return { ok: true, revoked: live.map(g => g.id), live_count: 0 }
}

/** --key value pairs; unknown keys refused. */
function parseArgs(argv) {
  const [op, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]
    if (!['--run-dir', '--project-ref', '--contract'].includes(k) || rest[i + 1] === undefined) fail(`bad_argument:${k ?? ''}`)
    opts[k.slice(2)] = rest[i + 1]
  }
  return { op, opts }
}

const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s }

/** CLI: one JSON line out; exit 0 / 1 / 3. */
export async function main({ argv = process.argv.slice(2), env = process.env, deps, input = readStdin, out = s => console.log(s), exit = c => process.exit(c) }) {
  try {
    refuseForeignTarget(PROD, argv, env)
    const { op, opts } = parseArgs(argv)
    if (opts['project-ref'] !== PROD.ref) fail('project_ref_must_be_production')
    let result
    if (op === 'stage-key') result = await stageKey({ dir: opts['run-dir'], input: await input() })
    else if (op === 'stage-deal') result = stageDeal({ dir: opts['run-dir'], contractId: opts.contract, input: await input() })
    else if (STAGES.includes(op)) result = await runStage({ dir: opts['run-dir'], stage: op, deps: await deps() })
    else if (op === 'revoke-all') result = await revokeAll({ dir: opts['run-dir'], deps: await deps() })
    else fail(`unknown_operation:${op ?? ''}`)
    out(JSON.stringify({ target: 'production', op, ...result }))
    exit(0)
  } catch (e) {
    const code = e instanceof R14Error ? e.exitCode : 1
    out(JSON.stringify({ target: 'production', ok: false, error: e instanceof R14Error ? e.label : 'unexpected_error', ambiguous: code === AMBIGUOUS }))
    exit(code)
  }
}

/** Real dependencies, built only when a stage runs. */
async function liveDeps() {
  const fetchImpl = pinProdFetch(globalThis.fetch)
  globalThis.fetch = fetchImpl
  const pub = readPublishableKey(PROD_ORIGIN)
  return {
    fetchImpl, pub, now: () => Date.now(), runId: randomBytes(6).toString('hex'),
    session: async keyFile => { const s = await ownerSessionFromKey(PROD_ORIGIN, pub, keyFile); return { token: s.token, userId: s.userId } },
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main({ deps: liveDeps })
