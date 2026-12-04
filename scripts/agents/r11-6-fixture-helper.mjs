#!/usr/bin/env node
// Dedicated E2E-only fixture & private grant mint helper for Row 11, R11-6
// Step 3 option (b) (OTP-free, issuance flag never enabled).
//
// Two explicit, single-shot stages (never auto-retried after an ambiguous write):
//   1. `create-deal` — creates one test-only E2E deal via `rpc/create_entry_contract`
//      as the QA earner, inviting the counterpart test mailbox read from private
//      0600 `fixture-input.json` inside the 0700 `TF_CHANNEL_DIR`.
//   2. `mint-grant`  — generates one `counterpart_account` grant locally
//      (scopes: ['read', 'accept'], TTL: 1 hour), writes `<grant_id>.<secret>`
//      to 0600 `grant` (never sending the raw secret over the wire), calls the
//      reviewed `rpc/issue_entry_agent_credential` on E2E with `sha256(secret)`,
//      and on confirmed issuance writes 0600 `accept.json` for
//      `scripts/agents/counterpart-accept-agent.mjs`.
//
// E2E ONLY (`yqjtawffpesplqyurlpj`). Zero secrets, invite tokens, grant tokens,
// or email addresses in CLI args or stdout/stderr. Every private file is
// owner-only (0600), non-symlink, inside a 0700 non-symlink channel directory.

import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { link, open, rename, unlink } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { E2E_PROJECT_REF, assertE2EProject } from '../lib/e2eGuard.mjs'
import { E2E_ORIGIN, installPinnedFetch, isPinned } from '../lib/pinnedFetch.mjs'
import { ClientError, PUBLISHABLE_TOKEN, RUN_ID, UUID, assertPrivateDir, word } from '../lib/delegatedClient.mjs'
import { writeCredentialFile } from '../lib/credentialFile.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export const ALLOWED_STAGES = Object.freeze(['create-deal', 'mint-grant'])
export const TEST_RUN_PREFIX = 'r11-6-'
export const TEST_DEAL_PREFIX = '[R11-6 E2E TEST] '
export const TEST_EARNER_DISPLAY_NAME = 'R11-6 E2E QA Earner'
export const TEST_DOD = Object.freeze([
  'Deliver R11-6 E2E synthetic fixture',
  'Confirm one-shot delegated counterpart acceptance',
])
export const TEST_AMOUNT_MINOR = 1000
export const TEST_CURRENCY = 'JPY'
export const TEST_PERFORMED_BY = 'creator'
export const GRANT_ISSUER_KIND = 'counterpart_account'
export const GRANT_SCOPES = Object.freeze(['read', 'accept'])
export const GRANT_TTL_MS = 60 * 60 * 1000 // exact 1 hour
export const DEAL_DEADLINE_DAYS = 14

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const SECRET_KEY_RE = /^sb_secret_[A-Za-z0-9_-]+$/
const SAFE_REASON_RE = /^[a-z0-9_:-]{1,64}$/
const OWNER_ONLY = 0o600

const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex')

/** Reduce any reason to a safe normalized label (never raw errors or bodies). */
export function safeReason(v, fallback = 'unexpected_error') {
  if (typeof v === 'string' && SAFE_REASON_RE.test(v)) return v
  const w = word(v)
  return w !== 'none' && w !== 'unexpected' ? w : fallback
}

/**
 * Parse CLI arguments strictly: exactly one stage (`create-deal` or `mint-grant`)
 * and zero extra arguments or flags so secrets/emails/tokens can never be passed
 * on the command line.
 */
export function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 1 || !ALLOWED_STAGES.includes(argv[0])) {
    throw new ClientError(
      'usage: TF_CHANNEL_DIR=<0700 dir> node scripts/agents/r11-6-fixture-helper.mjs <create-deal|mint-grant> (no extra args allowed)',
    )
  }
  return argv[0]
}

/**
 * Verify CLI link file `supabase/.temp/project-ref` is a regular non-symlink
 * file containing exactly the E2E project ref. Fails closed on missing,
 * symlink, or mismatched ref (including production).
 */
export function verifyLinkedProjectRef(repoRoot = REPO_ROOT) {
  const refFile = path.join(repoRoot, 'supabase', '.temp', 'project-ref')
  let fd
  try { fd = openSync(refFile, constants.O_RDONLY | constants.O_NOFOLLOW) } catch {
    throw new ClientError('linked project-ref file missing, unreadable, or a symlink')
  }
  let raw
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new ClientError('linked project-ref is not a regular file')
    raw = readFileSync(fd, 'utf8').trim()
  } finally {
    closeSync(fd)
  }
  if (raw !== E2E_PROJECT_REF) {
    throw new ClientError('linked project-ref does not match E2E project')
  }
  return raw
}

/**
 * Fail closed unless all target & option-(b) guards hold:
 * - supabaseUrl is E2E only (`yqjtawffpesplqyurlpj`),
 * - `supabase/.temp/project-ref` matches E2E,
 * - any env URL overrides (SUPABASE_URL, VITE_SUPABASE_URL) do not point elsewhere,
 * - ENTRY_CREDENTIAL_ISSUANCE is not set (option (b) never uses the issuance flag).
 */
export function assertStep3bEnvironment({
  supabaseUrl = E2E_ORIGIN,
  env = process.env,
  repoRoot = REPO_ROOT,
} = {}) {
  let ref
  try {
    ref = assertE2EProject(supabaseUrl)
  } catch {
    throw new ClientError('target url is not the E2E project')
  }
  for (const key of ['SUPABASE_URL', 'VITE_SUPABASE_URL']) {
    if (env?.[key]) {
      try { assertE2EProject(env[key]) } catch {
        throw new ClientError(`environment ${key} does not point to the E2E project`)
      }
    }
  }
  if (env?.ENTRY_CREDENTIAL_ISSUANCE !== undefined && env.ENTRY_CREDENTIAL_ISSUANCE !== '') {
    throw new ClientError('option_b_forbids_issuance_flag')
  }
  verifyLinkedProjectRef(repoRoot)
  return ref
}

/** Read a private regular 0600 non-symlink JSON file owned by this user. */
export function readPrivateJson(filePath, label) {
  let fd
  try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW) } catch {
    throw new ClientError(`${label} cannot be opened (missing, unreadable, or a symlink)`)
  }
  let text
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new ClientError(`${label} is not a regular file`)
    if (st.uid !== process.getuid()) throw new ClientError(`${label} is not owned by this user`)
    if ((st.mode & 0o7777) !== OWNER_ONLY) throw new ClientError(`${label} mode must be exactly 0600`)
    text = readFileSync(fd, 'utf8')
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`${label} cannot be read`)
  } finally {
    closeSync(fd)
  }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    throw new ClientError(`${label} is not valid JSON`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ClientError(`${label} must be a JSON object`)
  }
  return parsed
}

/**
 * Write UTF-8 text atomically to a new 0600 non-symlink file, refusing to
 * overwrite an existing file (`link(2)` -> EEXIST).
 */
export async function writePrivateTextNoClobber(filePath, text) {
  const staging = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(staging, 'wx', OWNER_ONLY)
  let published = false
  try {
    try {
      await handle.writeFile(text, 'utf8')
    } finally {
      await handle.close()
    }
    await link(staging, filePath)
    published = true
    await unlink(staging)
  } catch (err) {
    await unlink(staging).catch(() => { /* best effort */ })
    if (published) {
      throw new ClientError('file_published_cleanup_failed')
    }
    if (err?.code === 'EEXIST') {
      throw new ClientError('private_file_already_exists')
    }
    throw new ClientError('private_file_write_failed')
  }
  return filePath
}

/**
 * Atomically update an existing private 0600 non-symlink JSON state file.
 * Verifies the destination is still a regular 0600 file owned by this user
 * before replacing it via a fresh 0600 O_EXCL staging file + rename.
 */
async function updatePrivateState(statePath, nextState) {
  let st
  try { st = lstatSync(statePath) } catch {
    throw new ClientError('fixture-state.json missing during state update')
  }
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== OWNER_ONLY) {
    throw new ClientError('fixture-state.json failed private file check')
  }
  const staging = `${statePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(staging, 'wx', OWNER_ONLY)
  try {
    try {
      await handle.writeFile(JSON.stringify(nextState, null, 2), 'utf8')
    } finally {
      await handle.close()
    }
    await rename(staging, statePath)
  } catch {
    await unlink(staging).catch(() => { /* best effort */ })
    throw new ClientError('state_update_failed')
  }
}

/** Validate private `fixture-input.json` (never echoing any field value). */
export function readFixtureInput(dir, { requireCounterpartIssuer = false } = {}) {
  const raw = readPrivateJson(path.join(dir, 'fixture-input.json'), 'fixture-input.json')
  const bad = []
  if (typeof raw.run !== 'string' || !RUN_ID.test(raw.run) || !raw.run.startsWith(TEST_RUN_PREFIX)) {
    bad.push('run')
  }
  const email = typeof raw.invited_hirer_email === 'string' ? raw.invited_hirer_email.trim() : ''
  if (!EMAIL_RE.test(email)) bad.push('invited_hirer_email')
  if (requireCounterpartIssuer) {
    if (typeof raw.counterpart_issuer_id !== 'string' || !UUID.test(raw.counterpart_issuer_id)) {
      bad.push('counterpart_issuer_id')
    }
  } else if (raw.counterpart_issuer_id !== undefined && !UUID.test(String(raw.counterpart_issuer_id))) {
    bad.push('counterpart_issuer_id')
  }
  if (raw.counterparty_name !== undefined) {
    if (typeof raw.counterparty_name !== 'string' || raw.counterparty_name.length === 0 || [...raw.counterparty_name].length > 200) {
      bad.push('counterparty_name')
    }
  }
  if (bad.length) throw new ClientError(`fixture-input.json invalid in: ${bad.join(', ')}`)
  return {
    run: raw.run,
    invited_hirer_email: email,
    counterpart_issuer_id: raw.counterpart_issuer_id ?? null,
    counterparty_name: raw.counterparty_name,
  }
}

/**
 * Select the E2E service_role credential from `supabase projects api-keys -o json`
 * output. Prefers the legacy `service_role` JWT (usable as both apikey and Bearer);
 * falls back to default `sb_secret_` key (apikey only, no Bearer). Fails closed
 * on ambiguous, masked, or missing keys.
 */
export function selectServiceRoleKey(json) {
  let rows
  try { rows = JSON.parse(json) } catch { throw new ClientError('api_keys_not_json') }
  if (!Array.isArray(rows)) throw new ClientError('api_keys_not_list')

  const legacyHits = rows.filter(r => r && r.type === 'legacy' && r.name === 'service_role')
  if (legacyHits.length === 1 && typeof legacyHits[0].api_key === 'string' && JWT_RE.test(legacyHits[0].api_key)) {
    return { kind: 'legacy_jwt', key: legacyHits[0].api_key }
  }
  if (legacyHits.length > 1) throw new ClientError('ambiguous_service_role_key')

  const secretHits = rows.filter(r => r && r.type === 'secret' && r.name === 'default')
  if (secretHits.length === 1 && typeof secretHits[0].api_key === 'string' && SECRET_KEY_RE.test(secretHits[0].api_key)) {
    return { kind: 'secret_key', key: secretHits[0].api_key }
  }
  throw new ClientError('service_role_key_unavailable')
}

/** Read E2E service_role key via logged-in Supabase CLI by explicit E2E ref. */
export function readE2EServiceRoleKey() {
  let out
  try {
    out = execFileSync('supabase', ['projects', 'api-keys', '--project-ref', E2E_PROJECT_REF, '-o', 'json'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000,
    })
  } catch {
    throw new ClientError('supabase_api_keys_failed')
  }
  return selectServiceRoleKey(out)
}

/** Deterministic UTC YYYY-MM-DD deadline `days` ahead of `nowMs`. */
export function deadlineUtcDate(nowMs, days = DEAL_DEADLINE_DAYS) {
  const d = new Date(nowMs + days * 24 * 60 * 60 * 1000)
  return d.toISOString().slice(0, 10)
}

/** Build the exact test-only `create_entry_contract` RPC payload. */
export function buildTestDealPayload({ run, invitedHirerEmail, nowMs }) {
  return {
    p_earner_display_name: TEST_EARNER_DISPLAY_NAME,
    p_project_name: `${TEST_DEAL_PREFIX}${run}`,
    p_dod: [...TEST_DOD],
    p_amount_minor: TEST_AMOUNT_MINOR,
    p_currency: TEST_CURRENCY,
    p_deadline: deadlineUtcDate(nowMs),
    p_invited_hirer_email: invitedHirerEmail,
    p_performed_by: TEST_PERFORMED_BY,
  }
}

/** Default pinned PostgREST call for `create_entry_contract` (owner JWT). */
async function postCreateDeal({ ownerToken, anonKey, payload }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/rpc/create_entry_contract`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  let body = null
  try { body = JSON.parse(await r.text()) } catch { body = null }
  return { status: r.status, body }
}

/** Default pinned PostgREST call for `issue_entry_agent_credential` (service_role). */
async function postIssueGrant({ serviceAuth, payload }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const headers = {
    apikey: serviceAuth.key,
    'Content-Type': 'application/json',
  }
  if (serviceAuth.kind === 'legacy_jwt') {
    headers.Authorization = `Bearer ${serviceAuth.key}`
  }
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/rpc/issue_entry_agent_credential`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
  let body = null
  try { body = JSON.parse(await r.text()) } catch { body = null }
  return { status: r.status, body }
}

function sameScopes(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  const a = [...actual].sort()
  const e = [...expected].sort()
  return a.every((v, i) => v === e[i])
}

/**
 * Stage 1 (`create-deal`): create one test-only E2E fixture deal.
 * Uses write-ahead `fixture-state.json` (noClobber) so an ambiguous or prior
 * run is never automatically repeated.
 */
export async function runCreateDeal({
  dir,
  env = process.env,
  repoRoot = REPO_ROOT,
  supabaseUrl = E2E_ORIGIN,
  now = () => Date.now(),
  getOwnerSession,
  createDealRpc = postCreateDeal,
} = {}) {
  const projectRef = assertStep3bEnvironment({ supabaseUrl, env, repoRoot })
  const channelDir = assertPrivateDir(dir)
  const input = readFixtureInput(channelDir, { requireCounterpartIssuer: false })

  const statePath = path.join(channelDir, 'fixture-state.json')
  const dealPath = path.join(channelDir, 'deal.private.json')
  try { lstatSync(dealPath); throw new ClientError('deal_private_already_exists_refusing_repeat') } catch (e) {
    if (e instanceof ClientError) throw e
    if (e?.code !== 'ENOENT') throw new ClientError('deal_private_check_failed')
  }
  const nowMs = now()
  const startedAt = new Date(nowMs).toISOString()

  // Fail closed if state or deal file already exists (no automatic repeat).
  const initialState = {
    run: input.run,
    project_ref: projectRef,
    phase: 'deal_pending',
    deal_status: 'pending',
    grant_status: 'not_started',
    contract_id: null,
    grant_id: null,
    started_at: startedAt,
    updated_at: startedAt,
  }
  try {
    await writeCredentialFile(statePath, initialState, { noClobber: true })
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new ClientError('fixture_state_already_exists_refusing_repeat')
    }
    throw new ClientError('fixture_state_create_failed')
  }

  let session
  try {
    session = await getOwnerSession()
  } catch {
    await updatePrivateState(statePath, {
      ...initialState,
      phase: 'deal_auth_failed',
      deal_status: 'failed_before_write',
      error: 'owner_session_failed',
      updated_at: new Date(now()).toISOString(),
    })
    return { status: 'failed', stage: 'create_deal', project_ref: projectRef, run: input.run, reason: 'owner_session_failed' }
  }
  if (!session?.token || !UUID.test(session.userId ?? '') || !session.anonKey) {
    await updatePrivateState(statePath, {
      ...initialState,
      phase: 'deal_auth_failed',
      deal_status: 'failed_before_write',
      error: 'invalid_owner_session',
      updated_at: new Date(now()).toISOString(),
    })
    return { status: 'failed', stage: 'create_deal', project_ref: projectRef, run: input.run, reason: 'invalid_owner_session' }
  }

  const payload = buildTestDealPayload({
    run: input.run,
    invitedHirerEmail: input.invited_hirer_email,
    nowMs,
  })

  let res
  try {
    res = await createDealRpc({ ownerToken: session.token, anonKey: session.anonKey, payload })
  } catch {
    await updatePrivateState(statePath, {
      ...initialState,
      phase: 'deal_ambiguous',
      deal_status: 'ambiguous',
      error: 'network_or_timeout',
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'ambiguous_write',
      stage: 'create_deal',
      project_ref: projectRef,
      run: input.run,
      reason: 'network_or_timeout',
    }
  }

  const body = res?.body
  if (res?.status === 200 && (body?.status === 'not_authorized' || body?.status === 'invalid_terms')) {
    const reason = safeReason(body.status, 'deal_refused')
    await updatePrivateState(statePath, {
      ...initialState,
      phase: 'deal_refused',
      deal_status: 'refused',
      error: reason,
      updated_at: new Date(now()).toISOString(),
    })
    return { status: 'refused', stage: 'create_deal', project_ref: projectRef, run: input.run, reason }
  }

  const c = res?.status === 200 && body?.status === 'created' ? body.contract : null
  const validContract = Boolean(c)
    && UUID.test(c.id ?? '')
    && UUID.test(c.invite_token ?? '')
    && c.earner_user_id === session.userId
    && c.project_name === payload.p_project_name
    && typeof c.invited_hirer_email === 'string'
    && c.invited_hirer_email.trim().toLowerCase() === input.invited_hirer_email.toLowerCase()

  if (!validContract) {
    const reason = res?.status === 200 ? 'unexpected_response' : `http_${Number.isInteger(res?.status) ? res.status : 'unknown'}`
    await updatePrivateState(statePath, {
      ...initialState,
      phase: 'deal_ambiguous',
      deal_status: 'ambiguous',
      error: safeReason(reason, 'ambiguous_response'),
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'ambiguous_write',
      stage: 'create_deal',
      project_ref: projectRef,
      run: input.run,
      reason: safeReason(reason, 'ambiguous_response'),
    }
  }

  const dealPrivate = {
    run: input.run,
    project_ref: projectRef,
    contract_id: c.id,
    earner_user_id: session.userId,
    invite_token: c.invite_token,
    created_at: new Date(now()).toISOString(),
  }
  await writeCredentialFile(dealPath, dealPrivate, { noClobber: true })
  await updatePrivateState(statePath, {
    ...initialState,
    phase: 'deal_created',
    deal_status: 'created',
    contract_id: c.id,
    updated_at: new Date(now()).toISOString(),
  })

  return {
    status: 'ok',
    stage: 'create_deal',
    project_ref: projectRef,
    run: input.run,
    contract_id: c.id,
  }
}

/**
 * Stage 2 (`mint-grant`): generate one scoped `counterpart_account` grant
 * locally (`read` + `accept`, 1 hour), write private 0600 `grant` before the
 * RPC, issue via reviewed `issue_entry_agent_credential` (only `sha256(secret)`
 * leaves the machine; no OTP; no issuance flag), and write 0600 `accept.json`
 * ONLY after confirmed issuance.
 */
export async function runMintGrant({
  dir,
  env = process.env,
  repoRoot = REPO_ROOT,
  supabaseUrl = E2E_ORIGIN,
  now = () => Date.now(),
  newGrantId = () => randomUUID(),
  newSecretHex = () => randomBytes(32).toString('hex'),
  getPublishableKey,
  getServiceRoleKey,
  issueGrantRpc = postIssueGrant,
} = {}) {
  const projectRef = assertStep3bEnvironment({ supabaseUrl, env, repoRoot })
  const channelDir = assertPrivateDir(dir)
  const input = readFixtureInput(channelDir, { requireCounterpartIssuer: true })

  const statePath = path.join(channelDir, 'fixture-state.json')
  const dealPath = path.join(channelDir, 'deal.private.json')
  const grantPath = path.join(channelDir, 'grant')
  const acceptPath = path.join(channelDir, 'accept.json')
  for (const [p, label] of [[grantPath, 'grant'], [acceptPath, 'accept_json']]) {
    try { lstatSync(p); throw new ClientError(`${label}_already_exists_refusing_repeat`) } catch (e) {
      if (e instanceof ClientError) throw e
      if (e?.code !== 'ENOENT') throw new ClientError(`${label}_check_failed`)
    }
  }

  const state = readPrivateJson(statePath, 'fixture-state.json')
  if (state.project_ref !== projectRef || state.run !== input.run) {
    throw new ClientError('fixture-state.json identity mismatch')
  }
  if (state.deal_status !== 'created' || !UUID.test(state.contract_id ?? '')) {
    throw new ClientError('deal_not_confirmed_created')
  }
  // Refuse automatic repeat if a mint was already attempted, refused, issued, or ambiguous.
  if (state.grant_status !== 'not_started') {
    throw new ClientError(`grant_already_${safeReason(state.grant_status, 'attempted')}_refusing_repeat`)
  }

  const deal = readPrivateJson(dealPath, 'deal.private.json')
  if (deal.project_ref !== projectRef || deal.run !== input.run
    || deal.contract_id !== state.contract_id
    || !UUID.test(deal.invite_token ?? '')
    || !UUID.test(deal.earner_user_id ?? '')) {
    throw new ClientError('deal.private.json identity mismatch')
  }
  if (input.counterpart_issuer_id === deal.earner_user_id) {
    throw new ClientError('counterpart_issuer_matches_earner')
  }

  const publishableKey = await getPublishableKey()
  if (typeof publishableKey !== 'string' || !PUBLISHABLE_TOKEN.test(publishableKey)) {
    throw new ClientError('invalid_publishable_key')
  }
  const serviceAuth = await getServiceRoleKey()
  if (!serviceAuth || !['legacy_jwt', 'secret_key'].includes(serviceAuth.kind) || typeof serviceAuth.key !== 'string' || !serviceAuth.key) {
    throw new ClientError('invalid_service_role_key')
  }

  const grantId = newGrantId()
  const secret = newSecretHex()
  if (!UUID.test(grantId) || !/^[0-9a-f]{64}$/.test(secret)) {
    throw new ClientError('generated_grant_malformed')
  }
  const secretHash = sha256Hex(secret)
  const nowMs = now()
  const expiresAt = new Date(nowMs + GRANT_TTL_MS).toISOString()

  // Persist local grant secret (0600, noClobber) and write-ahead state BEFORE the RPC
  // so an ambiguous write never loses local recovery/correlation material.
  await writePrivateTextNoClobber(grantPath, `${grantId}.${secret}\n`)
  const pendingState = {
    ...state,
    phase: 'grant_pending',
    grant_status: 'pending',
    grant_id: grantId,
    issuer_id: input.counterpart_issuer_id,
    issuer_kind: GRANT_ISSUER_KIND,
    scopes: [...GRANT_SCOPES],
    expires_at: expiresAt,
    updated_at: new Date(nowMs).toISOString(),
  }
  await updatePrivateState(statePath, pendingState)

  const rpcPayload = {
    p_id: grantId,
    p_contract_id: deal.contract_id,
    p_issuer_id: input.counterpart_issuer_id,
    p_issuer_kind: GRANT_ISSUER_KIND,
    p_secret_hash: secretHash,
    p_scopes: [...GRANT_SCOPES],
    p_expires_at: expiresAt,
    p_invite: deal.invite_token,
  }

  let res
  try {
    res = await issueGrantRpc({ serviceAuth, payload: rpcPayload })
  } catch {
    await updatePrivateState(statePath, {
      ...pendingState,
      phase: 'grant_ambiguous',
      grant_status: 'ambiguous',
      error: 'network_or_timeout',
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'ambiguous_write',
      stage: 'mint_grant',
      project_ref: projectRef,
      run: input.run,
      contract_id: deal.contract_id,
      grant_id: grantId,
      reason: 'network_or_timeout',
    }
  }

  const body = res?.body
  if (res?.status === 200 && ['not_authorized', 'invalid_grant', 'limit'].includes(body?.status)) {
    const reason = safeReason(body.status, 'grant_refused')
    await updatePrivateState(statePath, {
      ...pendingState,
      phase: 'grant_refused',
      grant_status: 'refused',
      error: reason,
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'refused',
      stage: 'mint_grant',
      project_ref: projectRef,
      run: input.run,
      contract_id: deal.contract_id,
      grant_id: grantId,
      reason,
    }
  }

  const bodyExpiresMs = typeof body?.expires_at === 'string' ? Date.parse(body.expires_at) : NaN
  const validIssued = res?.status === 200
    && body?.status === 'issued'
    && body?.id === grantId
    && body?.contract_id === deal.contract_id
    && body?.issuer_id === input.counterpart_issuer_id
    && body?.issuer_kind === GRANT_ISSUER_KIND
    && sameScopes(body?.scopes, GRANT_SCOPES)
    && Number.isFinite(bodyExpiresMs)
    && Math.abs(bodyExpiresMs - (nowMs + GRANT_TTL_MS)) <= 1000

  if (!validIssued) {
    const reason = res?.status === 200 ? 'unexpected_response' : `http_${Number.isInteger(res?.status) ? res.status : 'unknown'}`
    await updatePrivateState(statePath, {
      ...pendingState,
      phase: 'grant_ambiguous',
      grant_status: 'ambiguous',
      error: safeReason(reason, 'ambiguous_response'),
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'ambiguous_write',
      stage: 'mint_grant',
      project_ref: projectRef,
      run: input.run,
      contract_id: deal.contract_id,
      grant_id: grantId,
      reason: safeReason(reason, 'ambiguous_response'),
    }
  }

  const acceptConfig = {
    run: input.run,
    grant_id: grantId,
    invite_token: deal.invite_token,
    publishable_key: publishableKey,
    ...(input.counterparty_name !== undefined ? { name: input.counterparty_name } : {}),
  }
  await writeCredentialFile(acceptPath, acceptConfig, { noClobber: true })
  await updatePrivateState(statePath, {
    ...pendingState,
    phase: 'grant_issued',
    grant_status: 'issued',
    updated_at: new Date(now()).toISOString(),
  })

  return {
    status: 'ok',
    stage: 'mint_grant',
    project_ref: projectRef,
    run: input.run,
    contract_id: deal.contract_id,
    grant_id: grantId,
    issuer_kind: GRANT_ISSUER_KIND,
    scopes: [...GRANT_SCOPES],
    expires_at: expiresAt,
  }
}

async function main() {
  let stage = null
  try {
    stage = parseCliArgs(process.argv.slice(2))
    assertStep3bEnvironment({ env: process.env })
    installPinnedFetch()
    const dir = process.env.TF_CHANNEL_DIR
    let result
    if (stage === 'create-deal') {
      const [{ ownerSession }, { SUPABASE_URL, SUPABASE_KEY }] = await Promise.all([
        import('../lib/tfClient.mjs'),
        import('../../tests/e2e/liveEnv.js'),
      ])
      result = await runCreateDeal({
        dir,
        supabaseUrl: SUPABASE_URL,
        getOwnerSession: async () => {
          const s = await ownerSession()
          return { token: s.token, userId: s.userId, anonKey: SUPABASE_KEY }
        },
      })
    } else {
      const { readPublishableKey } = await import('../../tests/e2e/publishableKey.js')
      result = await runMintGrant({
        dir,
        supabaseUrl: E2E_ORIGIN,
        getPublishableKey: () => readPublishableKey(E2E_ORIGIN),
        getServiceRoleKey: () => readE2EServiceRoleKey(),
      })
    }
    console.log(JSON.stringify(result))
    if (result.status !== 'ok') process.exit(1)
  } catch (err) {
    const reason = err instanceof ClientError ? err.message : 'unexpected_error'
    console.log(JSON.stringify({
      status: 'failed',
      stage: stage ?? 'unknown',
      reason,
    }))
    process.exit(1)
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) main()
