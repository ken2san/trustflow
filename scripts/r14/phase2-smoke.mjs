#!/usr/bin/env node
// Row 14 R14-8: the PRODUCTION Phase 2 smoke + revoke procedure (card
// "Build needed" #1). One positive action per flag, on one dedicated production
// test deal, through the product's own API, then every grant it issued is
// revoked and read back as REVOKED. Runbook: .ada/r14-prod-runbook.md (R14-8).
//
// BOUND TO PRODUCTION ONLY, AND ONLY WHEN TOLD SO
//   Every call needs `--project-ref fqgpzhwvvfsxswlnbbgg` spelled out and a
//   0700 run dir outside the repo. The E2E ref anywhere in argv or the
//   environment, `--linked`, or a credential variable in the environment is
//   refused before anything runs. API requests go to the production Supabase
//   origin or nowhere; `stage-pub` reads only the production app origin.
//   Redirects are errors. The R13/E2E tools are unchanged and refuse production.
//
// NO SERVICE ROLE, NO SIGN-IN, PUBLIC KEY ONLY
//   Production enforces CAPTCHA, so no tool can sign in, and Row 14 uses no
//   service_role. Grants are issued, listed and revoked by the COUNTERPART
//   ACCOUNT through `manage-entry-agent-credential`, with a session refreshed
//   from a refresh token Kenji hands over once (`stage-key`; the
//   scripts/lib/ownerKey.mjs mechanism: a refresh is not a sign-in). That
//   token carries the counterpart account's authority until its browser session
//   is signed out; `session-check` confirms it no longer refreshes. The
//   publishable key is read from the served app bundle (`stage-pub`), never
//   from a project key inventory.
//
// OPERATIONS
//   stage-pub     the sb_publishable_ key from the production app bundle → pub.json
//   stage-key     stdin: the counterpart's refresh token (or the whole
//                 `sb-…-auth-token` localStorage JSON) → counterpart-key.json
//   stage-deal    --contract <uuid> --counterpart-email <approved address>;
//                 stdin: the invite link or token → deal.json
//   accept        flag ENTRY_DELEGATED_ACCEPT on: issue {read, accept} with the
//                 invite → preview → v2 digest → accept 201 → revoke → readback
//   read          flag ENTRY_DELEGATED_COUNTERPART_READ on: issue {read} → read
//                 200 (private, no-store; holds the acceptance event) → revoke
//   append        flag ENTRY_DELEGATED_COUNTERPART_APPEND on: issue
//                 {payment.reported} → append 201 → replay 200 (same event) → revoke
//   revoke-all    recovery: revoke every live grant this counterpart holds on the
//                 deal, require per-grant REVOKED; an unknown issue stays unresolved
//   logout        K5 containment: refresh the staged counterpart session once,
//                 then end every session of that account server-side
//                 (/auth/v1/logout?scope=global); session-check confirms it
//   session-check after logout or sign-out: exit 0 only if the handed-over
//                 refresh token is refused
// Stages are single-shot and ordered; a stage counts as done only when its
// grant is confirmed REVOKED. Any ambiguity sets `recovery_required`, which
// blocks further stages until revoke-all succeeds; the gate is written before
// every issue. Stages, recovery and session-check hold a no-clobber session lock
// over the whole state transaction. Every session must be the counterpart
// account Kenji approved (email) and the invite must name it.
// Exit: 0 verified; 1 refused or failed with the state known; 3 AMBIGUOUS
// (a grant may be live, a write outcome is unknown, or state could not be
// recorded) → revoke-all and the card's per-flag recovery.
// Output: one JSON line of labels and non-secret ids; never a token or secret.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, lstatSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { APPROVED_APP, PROD, R14Error, REPO_ROOT, AMBIGUOUS, refuseForeignTarget } from './lib.mjs'
import { writeCredentialFile } from '../lib/credentialFile.mjs'
import { loadOwnerKey } from '../lib/ownerKey.mjs'
import { digestV2 } from '../agents/published-digest.mjs'
import { isOwnEvent } from '../agents/counterpart-phase2-agent.mjs'
import { isOwnAcceptance } from '../agents/counterpart-accept-agent.mjs'

export const PROD_ORIGIN = `https://${PROD.ref}.supabase.co`
export const STAGES = Object.freeze(['accept', 'read', 'append'])
export const KEY_FILE = 'counterpart-key.json'
export const DEAL_FILE = 'deal.json'
export const PUB_FILE = 'pub.json'
export const STATE_FILE = 'smoke-state.json'
export const LOCK_FILE = '.session.lock'
/**
 * Written before every refresh, removed only when its outcome is fully known
 * (a verified rotation saved, or the session confirmed gone). While it exists,
 * the key file may name a consumed token: stages refuse, and session-check can
 * conclude containment only with Kenji's sign-out-everywhere attestation.
 */
export const REFRESH_MARKER = '.refresh-unresolved'
export const ATTEST_SIGNED_OUT_EVERYWHERE = 'signed-out-everywhere'
const REFRESH_TOKEN = /^[A-Za-z0-9_-]{8,512}$/
/** GoTrue's answers that prove a refresh token's session is gone (anything else is unresolved). */
export const SESSION_GONE_CODES = Object.freeze(['refresh_token_not_found', 'session_not_found'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PUBLISHABLE = /sb_publishable_[A-Za-z0-9_-]{10,}/g
const GRANT_TTL_MS = 60 * 60 * 1000
const SCOPES = Object.freeze({ accept: ['read', 'accept'], read: ['read'], append: ['payment.reported'] })
const PREV = Object.freeze({ accept: null, read: 'accept', append: 'read' })
const PENDING = new Set(['issuing', 'issue_outcome_unknown'])

const fail = label => { throw new R14Error(label) }
const ambiguous = label => { throw new R14Error(label, AMBIGUOUS) }
const asAmbiguous = (e, label) => (e instanceof R14Error ? e : new R14Error(label, AMBIGUOUS))

/** Requests go to `origin` or nowhere; redirects are errors. */
export function pinFetch(base, origin) {
  return (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    let o = null
    try { o = new URL(url).origin } catch { /* refused below */ }
    if (o !== origin) return Promise.reject(new Error('phase2 smoke: refused a destination outside the pinned origin'))
    return base(input, { ...init, redirect: 'error' })
  }
}
export const pinProdFetch = base => pinFetch(base, PROD_ORIGIN)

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

function readState(dir) {
  const file = path.join(dir, STATE_FILE)
  return existsSync(file) ? readPrivateJson(file, STATE_FILE) : {}
}
/** A state write that fails is reported to the caller; it never passes silently. */
function writeState(dir, value, write = writeFileSync) {
  write(path.join(dir, STATE_FILE), `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 })
}

/** One holder of the counterpart session at a time (stages and recovery). */
function acquireLock(dir) {
  let fd
  try { fd = openSync(path.join(dir, LOCK_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600) } catch (e) {
    fail(e?.code === 'EEXIST' ? 'session_locked' : 'lock_failed')
  }
  closeSync(fd)
  return () => { try { rmSync(path.join(dir, LOCK_FILE)) } catch { /* a leftover lock blocks the next run, which is safe */ } }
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
    note: 'Phase 2 production smoke: the counterpart account refresh token. Live until that browser session is signed out.' })
  return { ok: true, staged: KEY_FILE }
}

const normEmail = e => (typeof e === 'string' ? e.trim().toLowerCase() : '')
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * stage-deal: the dedicated test deal, its invite token (a capability) and the
 * counterpart account's email Kenji approves; 0600, never printed. Every
 * session and the invite itself are checked against that email.
 */
export function stageDeal({ dir, contractId, counterpartEmail, input }) {
  assertRunDir(dir)
  if (!UUID.test(contractId ?? '')) fail('contract_id_required')
  const email = normEmail(counterpartEmail)
  if (!EMAIL.test(email)) fail('counterpart_email_required')
  const found = String(input ?? '').match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? []
  const tokens = [...new Set(found.map(t => t.toLowerCase()))].filter(t => t !== contractId)
  if (tokens.length !== 1) fail('invite_token_not_unique')
  writeNew(path.join(dir, DEAL_FILE), { contract_id: contractId, invite_token: tokens[0], counterpart_email: email }, DEAL_FILE)
  return { ok: true, staged: DEAL_FILE, contract_id: contractId }
}

function readDeal(dir) {
  const deal = readPrivateJson(path.join(dir, DEAL_FILE), DEAL_FILE)
  if (!UUID.test(deal.contract_id ?? '') || !UUID.test(deal.invite_token ?? '') || !EMAIL.test(deal.counterpart_email ?? '')) fail(`malformed:${DEAL_FILE}`)
  return deal
}

/**
 * The counterpart session from the handed-over refresh token (a refresh, not a
 * sign-in). A durable marker brackets the request: it is removed only after a
 * verified rotation has been saved, or the token was refused as gone. Any other
 * outcome leaves it, because the token may have been consumed. Returns
 * { token, userId, email }.
 */
export async function refreshSession({ fetchImpl, pub, keyFile }) {
  const marker = path.join(path.dirname(keyFile), REFRESH_MARKER)
  if (existsSync(marker)) fail('session_rotation_unresolved')
  const refreshToken = await loadOwnerKey(keyFile)
  writeNew(marker, { at: new Date().toISOString() }, REFRESH_MARKER)
  let r
  let s
  try {
    r = await fetchImpl(`${PROD_ORIGIN}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST', headers: { apikey: pub, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: refreshToken }),
    })
    s = await r.json().catch(() => null)
  } catch { return ambiguous('session_refresh_outcome_unknown') }
  if (r.status === 400 && SESSION_GONE_CODES.includes(s?.error_code)) {
    rmSync(marker)
    return fail('counterpart_session_gone')
  }
  if (r.status !== 200) return ambiguous(`session_refresh_outcome_unknown:${r.status}`)
  if (!s?.access_token || typeof s.refresh_token !== 'string' || !REFRESH_TOKEN.test(s.refresh_token) || s.refresh_token === refreshToken) {
    return ambiguous('session_rotation_unknown')
  }
  try {
    await writeCredentialFile(keyFile, { refresh_token: s.refresh_token, rotated_at: new Date().toISOString() })
  } catch { return ambiguous('session_rotation_not_saved') }
  rmSync(marker)
  return { token: s.access_token, userId: s.user?.id ?? null, email: normEmail(s.user?.email) }
}

/** stage-pub: the one sb_publishable_ key the production app bundle carries (public). */
export async function stagePub({ dir, fetchImpl }) {
  assertRunDir(dir)
  const html = await fetchImpl(`${APPROVED_APP}/`).then(r => (r.status === 200 ? r.text() : fail(`app_unavailable:${r.status}`)))
  const asset = html.match(/\/assets\/index-[A-Za-z0-9_-]+\.js/)?.[0] ?? fail('app_bundle_not_found')
  const js = await fetchImpl(`${APPROVED_APP}${asset}`).then(r => (r.status === 200 ? r.text() : fail(`bundle_unavailable:${r.status}`)))
  if (!js.includes(PROD_ORIGIN.replace('https://', ''))) fail('bundle_not_production')
  const keys = [...new Set(js.match(PUBLISHABLE) ?? [])]
  if (keys.length !== 1) fail('publishable_key_not_unique')
  writeNew(path.join(dir, PUB_FILE), { publishable_key: keys[0], asset }, PUB_FILE)
  return { ok: true, staged: PUB_FILE }
}

/** The product API for one counterpart session: each returns { status, json, cacheControl }. */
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
  let rvStatus = null
  try { rvStatus = (await api.revoke(token, contractId, grantId)).status } catch { /* the readback decides */ }
  const ls = await api.list(token, contractId)
  const grants = ls.status === 200 && Array.isArray(ls.json?.grants) ? ls.json.grants : null
  const row = grants?.find(g => g?.id === grantId)
  const revoked = Boolean(row?.revoked_at)
  const noneLive = ls.json?.live_count === 0
  return { revoked_status: rvStatus, revoked, none_live: noneLive, confirmed: rvStatus === 200 && revoked && noneLive }
}

/**
 * The counterpart session, bound to the email Kenji approved at stage-deal and
 * to the user id recorded on first use.
 */
async function boundSession(deps, dir, state, deal) {
  const session = await deps.session(path.join(dir, KEY_FILE))
  if (!session?.token || !UUID.test(session.userId ?? '')) fail('counterpart_session_failed')
  if (normEmail(session.email) !== deal.counterpart_email) fail('counterpart_not_approved_account')
  if (state.counterpart_user_id && state.counterpart_user_id !== session.userId) fail('counterpart_identity_changed')
  return session
}

/**
 * Run one flag stage. deps (injectable for offline tests): fetchImpl, pub,
 * session(keyFile) → { token, userId }, now(), runId, writeState?.
 */
export async function runStage({ dir, stage, deps }) {
  if (!STAGES.includes(stage)) fail(`unknown_stage:${stage}`)
  assertRunDir(dir)
  // The lock covers the whole state transaction: read, check, claim, act, record.
  const release = acquireLock(dir)
  try {
    const deal = readDeal(dir)
    readPrivateJson(path.join(dir, KEY_FILE), KEY_FILE)
    const state = readState(dir)
    if (state.recovery_required) fail('recovery_required:run_revoke_all')
    const prev = PREV[stage] ? state[PREV[stage]] : null
    if (PREV[stage] && !(prev?.status === 'ok' && prev?.revocation?.confirmed === true)) fail(`previous_stage_not_ok:${PREV[stage]}`)
    const save = value => (deps.writeState ?? writeState)(dir, value)
    writeNew(path.join(dir, `.claim-${stage}`), { stage, at: new Date(deps.now()).toISOString() }, `.claim-${stage}`)
    return await stageUnderLock({ dir, stage, deps, deal, state, save })
  } finally {
    release()
  }
}

async function stageUnderLock({ dir, stage, deps, deal, state, save }) {
  const api = makeApi({ fetchImpl: deps.fetchImpl, pub: deps.pub })
  const session = await boundSession(deps, dir, state, deal)
  const contractId = deal.contract_id
  const base = { ...state, counterpart_user_id: session.userId }
  const expiresAt = new Date(deps.now() + GRANT_TTL_MS).toISOString()
  const record = { stage, status: 'issuing', contract_id: contractId, issuer_id: session.userId, scopes: [...SCOPES[stage]],
    requested_expires_at: expiresAt, started_at: new Date(deps.now()).toISOString() }
  // Write-ahead, with the recovery gate already set: if this cannot be
  // recorded, nothing is issued; once recorded, only an affirmative success clears it.
  try { save({ ...base, recovery_required: true, [stage]: record }) } catch { fail('state_write_failed_before_issue') }

  const markAmbiguous = (extra, label) => {
    try { save({ ...base, recovery_required: true, [stage]: { ...record, ...extra } }) } catch { /* still ambiguous */ }
    return ambiguous(label)
  }
  let issued
  try {
    issued = await api.issue(session.token, contractId, [...SCOPES[stage]], expiresAt, stage === 'accept' ? deal.invite_token : undefined)
  } catch {
    return markAmbiguous({ status: 'issue_outcome_unknown' }, 'issue_outcome_unknown')
  }
  const grantId = UUID.test(issued.json?.grant?.id ?? '') ? issued.json.grant.id : null
  if (issued.status !== 201 || !grantId) {
    // A refusal answer means nothing was written (the API's contract); anything else is unknown.
    if ([400, 403, 429, 503].includes(issued.status)) {
      try { save({ ...base, recovery_required: false, [stage]: { ...record, status: 'issue_refused', issue_status: issued.status } }) } catch {
        return markAmbiguous({ status: 'issue_refused' }, 'state_write_failed')
      }
      return fail(`issue_refused:${issued.status}`)
    }
    return markAmbiguous({ status: 'issue_outcome_unknown', issue_status: issued.status }, `issue_outcome_unknown:${issued.status}`)
  }
  // A grant exists from here on: it is revoked whatever happens next.
  let error = null
  let result
  const g = issued.json.grant
  if (!/^[0-9a-f]{64}$/.test(issued.json?.secret ?? '') || g.contract_id !== contractId || g.issuer_id !== session.userId
    || g.issuer_kind !== 'counterpart_account' || JSON.stringify(g.scopes) !== JSON.stringify(SCOPES[stage])) {
    error = new R14Error('issued_grant_not_as_requested', AMBIGUOUS)
  } else {
    try {
      result = await act(stage, { api, grant: `${grantId}.${issued.json.secret}`, grantId, deal, state, runId: deps.runId })
    } catch (e) {
      error = asAmbiguous(e, `${stage}_outcome_unknown`)
    }
  }
  let rev
  try { rev = await revokeAndConfirm(api, session.token, contractId, grantId) } catch { rev = { confirmed: false } }
  const ok = !error && rev.confirmed
  const finalRecord = { ...record, grant_id: grantId, revocation: rev, finished_at: new Date(deps.now()).toISOString(),
    ...(error ? { status: 'failed', error: error.label } : rev.confirmed ? { status: 'ok', ...result } : { status: 'revocation_unconfirmed', ...result }) }
  const needsRecovery = !rev.confirmed || error?.exitCode === AMBIGUOUS
  try { save({ ...base, recovery_required: needsRecovery, [stage]: finalRecord }) } catch {
    return ambiguous('state_write_failed')
  }
  if (!rev.confirmed) return ambiguous(`grant_not_confirmed_revoked:${grantId}`)
  if (error) throw error
  if (!ok) return ambiguous('unexpected_state')
  return { ok: true, stage, contract_id: contractId, grant_id: grantId, revoked: true, ...result }
}

/**
 * The one positive action per flag. A refusal (4xx) of a write is a known
 * failure; a 2xx whose evidence does not check out, a 5xx or a thrown request
 * is ambiguous: the write may have happened.
 */
async function act(stage, { api, grant, grantId, deal, state, runId }) {
  const contractId = deal.contract_id
  const writeOutcome = (r, label) => (r.status >= 400 && r.status < 500 ? fail(`${label}_failed:${r.status}`) : ambiguous(`${label}_outcome_unknown:${r.status}`))
  if (stage === 'accept') {
    const shown = await api.preview(deal.invite_token)
    if (shown.status !== 200 || !shown.json || typeof shown.json !== 'object') fail(`preview_failed:${shown.status}`)
    if (normEmail(shown.json.invited_hirer_email) !== deal.counterpart_email || shown.json.contract_id !== contractId) fail('invite_not_for_approved_counterpart')
    let digest
    try { digest = digestV2(shown.json) } catch { digest = null }
    if (!/^[0-9a-f]{64}$/.test(digest ?? '')) fail('digest_failed')
    const r = await api.accept(grant, deal.invite_token, digest)
    if (r.status === 201 && r.json?.status === 'accepted' && r.json?.contract_id === contractId && isOwnAcceptance(r.json, grantId)) {
      return { event_id: r.json.event.id, event_type: 'dod.consent_recorded' }
    }
    return writeOutcome(r, 'accept')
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
  if (!(first.status === 201 && first.json?.deduplicated === false && isOwnEvent(first.json, { contractId, grantId, type: 'payment.reported', key }))) {
    return writeOutcome(first, 'append')
  }
  const again = await api.append(grant, body)
  if (again.status !== 200 || again.json?.deduplicated !== true || again.json?.event?.id !== first.json.event.id) {
    return ambiguous(`replay_not_same_event:${again.status}`)
  }
  return { event_id: first.json.event.id, event_type: 'payment.reported' }
}

/**
 * Recovery: settle pending issues, revoke every live grant this counterpart
 * holds on the deal (each attempted independently), then require a per-grant
 * REVOKED readback for every target and every grant the state recorded, and
 * none live. Any unexpected error is ambiguous.
 */
export async function revokeAll({ dir, deps }) {
  assertRunDir(dir)
  const release = acquireLock(dir)
  try {
    const deal = readDeal(dir)
    const state = readState(dir)
    const save = value => (deps.writeState ?? writeState)(dir, value)
    const api = makeApi({ fetchImpl: deps.fetchImpl, pub: deps.pub })
    const session = await boundSession(deps, dir, state, deal)
    const stages = STAGES.map(s => state[s]).filter(Boolean)
    const ls = await api.list(session.token, deal.contract_id)
    if (ls.status !== 200 || !Array.isArray(ls.json?.grants)) return ambiguous(`list_failed:${ls.status}`)
    const known = stages.map(r => r.grant_id).filter(Boolean)
    // An issue whose outcome is unknown cannot be bound to any listed row (the
    // id is server-generated), and the product API exposes no database-clock
    // reading to prove its requested expiry has passed. So the tool never
    // clears it: every listed grant is still revoked and read back, but the run
    // stays unresolved (exit 3), contained by the flag being off (card).
    const unresolved = stages.filter(r => PENDING.has(r.status))
    const targets = ls.json.grants.filter(g => g && !g.revoked_at).map(g => g.id)
    for (const id of targets) {
      try { await api.revoke(session.token, deal.contract_id, id) } catch { /* the readback decides */ }
    }
    const after = await api.list(session.token, deal.contract_id)
    const rows = after.status === 200 && Array.isArray(after.json?.grants) ? after.json.grants : null
    const isRevoked = id => Boolean(rows?.find(g => g?.id === id)?.revoked_at)
    const unrevoked = [...new Set([...targets, ...known])].filter(id => !isRevoked(id))
    const contained = rows !== null && after.json?.live_count === 0 && unrevoked.length === 0 && unresolved.length === 0
    try {
      save({ ...state, recovery_required: !contained, recovery: { at: new Date(deps.now()).toISOString(), targets, known, unrevoked,
        unresolved_issues: unresolved.map(r => r.stage), contained } })
    } catch { return ambiguous('state_write_failed') }
    if (unresolved.length) return ambiguous(`issue_outcome_unresolved:${unresolved.map(r => r.stage).join(',')}`)
    if (!contained) return ambiguous(`grants_not_confirmed_revoked:${unrevoked.join(',') || 'live_count'}`)
    return { ok: true, revoked: targets, confirmed_revoked: [...new Set([...targets, ...known])], live_count: 0 }
  } catch (e) {
    throw asAmbiguous(e, 'revoke_all_outcome_unknown')
  } finally {
    release()
  }
}

/**
 * After sign-out: the handed-over refresh token must be refused with GoTrue's
 * session-gone answer (SESSION_GONE_CODES). Any other refusal is unresolved.
 * If an earlier refresh left its outcome unknown (REFRESH_MARKER), the file may
 * hold a consumed token whose successor is live, so a gone-answer proves
 * nothing alone: containment then also needs Kenji's attestation that he signed
 * the account out of ALL sessions (`--attest signed-out-everywhere`).
 */
export async function sessionCheck({ dir, deps, attest }) {
  assertRunDir(dir)
  const release = acquireLock(dir)
  try {
    const marker = path.join(dir, REFRESH_MARKER)
    const priorUnknown = existsSync(marker)
    if (priorUnknown && attest !== ATTEST_SIGNED_OUT_EVERYWHERE) return ambiguous('session_rotation_unresolved:attest_signed_out_everywhere')
    const token = await loadOwnerKey(path.join(dir, KEY_FILE)).catch(() => fail(`missing:${KEY_FILE}`))
    if (!priorUnknown) writeNew(marker, { at: new Date().toISOString() }, REFRESH_MARKER)
    let r
    let body
    try {
      r = await deps.fetchImpl(`${PROD_ORIGIN}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST', headers: { apikey: deps.pub, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: token }),
      })
      body = await r.json().catch(() => null)
    } catch { return ambiguous('session_check_outcome_unknown') }
    if (r.status === 400 && SESSION_GONE_CODES.includes(body?.error_code)) {
      rmSync(marker)
      return { ok: true, session: 'contained', ...(priorUnknown ? { attested: ATTEST_SIGNED_OUT_EVERYWHERE } : {}) }
    }
    if (r.status === 200) {
      // Still live, and this refresh consumed the stored token: the rotation must be saved and verified.
      if (typeof body?.refresh_token !== 'string' || !REFRESH_TOKEN.test(body.refresh_token) || body.refresh_token === token) return ambiguous('session_rotation_unknown')
      try {
        await writeCredentialFile(path.join(dir, KEY_FILE), { refresh_token: body.refresh_token, rotated_at: new Date().toISOString() })
      } catch { return ambiguous('session_rotation_not_saved') }
      rmSync(marker)
      return fail('session_still_live')
    }
    return ambiguous(`session_check_unresolved:${r.status}`)
  } finally {
    release()
  }
}

/**
 * K5 containment that does not depend on the browser: the tool's own stage
 * refreshes rotate the staged session away from the tab, so a browser sign-out
 * (scope local) cannot reach it. This refreshes the staged session once (bound
 * to the approved counterpart, marker-bracketed), then asks GoTrue to end every
 * session of that account (scope global). 204 is the only success; anything
 * else, a throw, or an unrecordable result is ambiguous. session-check is the
 * readback. A session already gone at the refresh is a known exit 1
 * (counterpart_session_gone): session-check then confirms containment.
 */
export async function logout({ dir, deps }) {
  assertRunDir(dir)
  const release = acquireLock(dir)
  try {
    const deal = readDeal(dir)
    const state = readState(dir)
    const save = value => (deps.writeState ?? writeState)(dir, value)
    const session = await boundSession(deps, dir, state, deal)
    const record = { at: new Date(deps.now()).toISOString(), scope: 'global', user_id: session.userId }
    try { save({ ...state, counterpart_user_id: session.userId, logout: { ...record, status: 'requested' } }) } catch {
      return fail('state_write_failed_before_logout')
    }
    let status = null
    try {
      const r = await deps.fetchImpl(`${PROD_ORIGIN}/auth/v1/logout?scope=global`, {
        method: 'POST', headers: { apikey: deps.pub, Authorization: `Bearer ${session.token}` },
      })
      status = r.status
    } catch { /* outcome unknown */ }
    const ok = status === 204
    try { save({ ...state, counterpart_user_id: session.userId, logout: { ...record, status: ok ? 'done' : 'outcome_unknown', http_status: status } }) } catch {
      return ambiguous('state_write_failed')
    }
    if (!ok) return ambiguous(`logout_outcome_unknown:${status ?? 'no_response'}`)
    return { ok: true, logout: 'global', user_id: session.userId, next: 'session-check' }
  } catch (e) {
    throw asAmbiguous(e, 'logout_outcome_unknown')
  } finally {
    release()
  }
}

/** --key value pairs; unknown keys refused. */
function parseArgs(argv) {
  const [op, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]
    if (!['--run-dir', '--project-ref', '--contract', '--counterpart-email', '--attest'].includes(k) || rest[i + 1] === undefined) fail(`bad_argument:${k ?? ''}`)
    opts[k.slice(2)] = rest[i + 1]
  }
  return { op, opts }
}

const readStdin = async () => { let s = ''; for await (const c of process.stdin) s += c; return s }

/** CLI: one JSON line out; exit 0 / 1 / 3. `deps(dir)` builds the live dependencies. */
export async function main({ argv = process.argv.slice(2), env = process.env, deps, appFetch, input = readStdin, out = s => console.log(s), exit = c => process.exit(c) }) {
  try {
    refuseForeignTarget(PROD, argv, env)
    const { op, opts } = parseArgs(argv)
    if (opts['project-ref'] !== PROD.ref) fail('project_ref_must_be_production')
    const dir = opts['run-dir']
    let result
    if (op === 'stage-key') result = await stageKey({ dir, input: await input() })
    else if (op === 'stage-deal') result = stageDeal({ dir, contractId: opts.contract, counterpartEmail: opts['counterpart-email'], input: await input() })
    else if (op === 'stage-pub') result = await stagePub({ dir, fetchImpl: appFetch ?? pinFetch(globalThis.fetch, APPROVED_APP) })
    else if (STAGES.includes(op)) result = await runStage({ dir, stage: op, deps: await deps(dir) })
    else if (op === 'revoke-all') result = await revokeAll({ dir, deps: await deps(dir) })
    else if (op === 'logout') result = await logout({ dir, deps: await deps(dir) })
    else if (op === 'session-check') result = await sessionCheck({ dir, deps: await deps(dir), attest: opts.attest })
    else fail(`unknown_operation:${op ?? ''}`)
    out(JSON.stringify({ target: 'production', op, ...result }))
    exit(0)
  } catch (e) {
    const code = e instanceof R14Error ? e.exitCode : 1
    out(JSON.stringify({ target: 'production', ok: false, error: e instanceof R14Error ? e.label : 'unexpected_error', ambiguous: code === AMBIGUOUS }))
    exit(code)
  }
}

/** Real dependencies, built only when a stage runs; the public key comes from pub.json (stage-pub). */
async function liveDeps(dir) {
  assertRunDir(dir)
  const pubFile = readPrivateJson(path.join(dir, PUB_FILE), PUB_FILE)
  const pub = pubFile.publishable_key
  if (!/^sb_publishable_[A-Za-z0-9_-]{10,}$/.test(pub ?? '')) fail(`malformed:${PUB_FILE}`)
  const fetchImpl = pinProdFetch(globalThis.fetch)
  globalThis.fetch = fetchImpl
  return {
    fetchImpl, pub, now: () => Date.now(), runId: randomBytes(6).toString('hex'),
    session: keyFile => refreshSession({ fetchImpl, pub, keyFile }),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main({ deps: liveDeps })
