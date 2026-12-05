#!/usr/bin/env node
// Dedicated E2E-only fixture & private grant mint helper for Row 11, R11-6
// Step 3 option (b) (OTP-free, issuance flag never enabled).
//
// Two explicit, single-shot stages (never auto-retried after an ambiguous write):
//   1. `create-deal` — authenticates ephemerally in memory (no persistent session
//      cache write, no repo-local private files), verifies the loaded QA earner
//      identity matches the independently approved `approved_earner_user_id` and
//      that the operator-verified `counterpart_lookup` is bound to the same
//      fixture intent/run/normalized email, creates one test-only E2E deal via
//      `rpc/create_entry_contract`, and writes 0600 `deal.private.json`.
//   2. `mint-grant`  — re-verifies both bound actors, generates one
//      `counterpart_account` grant locally (scopes: ['read', 'accept'], TTL: 1 h),
//      writes `<grant_id>.<secret>` to 0600 `grant` (never sending raw secret
//      over the wire), calls reviewed `rpc/issue_entry_agent_credential` via
//      project-wide E2E `service_role` (requires separate approval — see runbook),
//      performs an authoritative `entry_agent_credentials` readback checking
//      deal, actor, scope, TTL, non-revoked state, and exact non-null
//      `invite_hash` (rejecting any already-accepted/unbound variant), and ONLY
//      then writes 0600 `accept.json` for `counterpart-accept-agent.mjs`.
//
// E2E ONLY (`yqjtawffpesplqyurlpj`). Zero secrets, invite tokens, grant tokens,
// or email addresses in CLI args or stdout/stderr. All private files live in a
// 0700 non-symlink `TF_CHANNEL_DIR` strictly outside the repository root.

import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, unlinkSync } from 'node:fs'
import { link, open, rename, unlink } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { E2E_PROJECT_REF, assertE2EProject } from '../lib/e2eGuard.mjs'
import { E2E_ORIGIN, installPinnedFetch, isPinned } from '../lib/pinnedFetch.mjs'
import { ClientError, PUBLISHABLE_TOKEN, RUN_ID, UUID, assertPrivateDir, word } from '../lib/delegatedClient.mjs'
import { writeCredentialFile } from '../lib/credentialFile.mjs'
import { readPublishableKey } from '../../tests/e2e/publishableKey.js'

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
const VERIFIED_BY_RE = /^[A-Za-z0-9._:-]{2,64}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const SECRET_KEY_RE = /^sb_secret_[A-Za-z0-9_-]+$/
const SAFE_REASON_RE = /^[a-z0-9_:-]{1,64}$/
const OWNER_ONLY = 0o600

const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex')
export const normalizeEmail = s => (typeof s === 'string' ? s.trim().toLowerCase() : '')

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
      'usage: TF_CHANNEL_DIR=<0700 dir outside repo> node scripts/agents/r11-6-fixture-helper.mjs <create-deal|mint-grant> (no extra args allowed)',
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
 * Verify `dir` is a private 0700 non-symlink directory strictly OUTSIDE the
 * repository root so private material never lands in the repo.
 */
export function assertChannelDirOutsideRepo(dir, repoRoot = REPO_ROOT) {
  const resolved = assertPrivateDir(dir)
  let realDir
  let realRepo
  try {
    realDir = realpathSync(resolved)
    realRepo = realpathSync(repoRoot)
  } catch {
    throw new ClientError('channel_dir_or_repo_unresolvable')
  }
  const rel = path.relative(realRepo, realDir)
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new ClientError('channel_dir_must_be_outside_repo')
  }
  return resolved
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

/**
 * Validate private `fixture-input.json` (never echoing any field value).
 * Requires BOTH actors to be explicitly bound before any write:
 *   - `approved_earner_user_id`: independently approved E2E QA earner UUID;
 *   - `counterpart_lookup`: operator-verified E2E test-counterpart lookup
 *     bound to the exact same `project_ref`, `run`, and normalized
 *     `invited_hirer_email`, with `user_id !== approved_earner_user_id`.
 */
export function readFixtureInput(dir) {
  const raw = readPrivateJson(path.join(dir, 'fixture-input.json'), 'fixture-input.json')
  const bad = []
  if (raw.project_ref !== E2E_PROJECT_REF) bad.push('project_ref')
  if (typeof raw.run !== 'string' || !RUN_ID.test(raw.run) || !raw.run.startsWith(TEST_RUN_PREFIX)) {
    bad.push('run')
  }
  if (typeof raw.approved_earner_user_id !== 'string' || !UUID.test(raw.approved_earner_user_id)) {
    bad.push('approved_earner_user_id')
  }
  const email = typeof raw.invited_hirer_email === 'string' ? raw.invited_hirer_email.trim() : ''
  const normalizedInvitedEmail = normalizeEmail(email)
  if (!EMAIL_RE.test(email)) bad.push('invited_hirer_email')

  const lookup = raw.counterpart_lookup
  if (!lookup || typeof lookup !== 'object' || Array.isArray(lookup)) {
    bad.push('counterpart_lookup')
  } else {
    if (lookup.project_ref !== E2E_PROJECT_REF) bad.push('counterpart_lookup.project_ref')
    if (lookup.run !== raw.run) bad.push('counterpart_lookup.run')
    if (typeof lookup.user_id !== 'string' || !UUID.test(lookup.user_id)) {
      bad.push('counterpart_lookup.user_id')
    } else if (lookup.user_id === raw.approved_earner_user_id) {
      bad.push('counterpart_lookup.user_id_matches_earner')
    }
    if (typeof lookup.normalized_email !== 'string'
      || !EMAIL_RE.test(lookup.normalized_email)
      || lookup.normalized_email !== normalizeEmail(lookup.normalized_email)
      || lookup.normalized_email !== normalizedInvitedEmail) {
      bad.push('counterpart_lookup.normalized_email')
    }
    if (typeof lookup.verified_by !== 'string' || !VERIFIED_BY_RE.test(lookup.verified_by)) {
      bad.push('counterpart_lookup.verified_by')
    }
  }

  if (raw.counterparty_name !== undefined) {
    if (typeof raw.counterparty_name !== 'string' || raw.counterparty_name.trim().length === 0 || [...raw.counterparty_name].length > 200) {
      bad.push('counterparty_name')
    }
  }
  if (bad.length) throw new ClientError(`fixture-input.json invalid in: ${bad.join(', ')}`)
  return {
    project_ref: raw.project_ref,
    run: raw.run,
    approved_earner_user_id: raw.approved_earner_user_id,
    invited_hirer_email: email,
    normalized_invited_email: normalizedInvitedEmail,
    counterpart_lookup: {
      project_ref: lookup.project_ref,
      run: lookup.run,
      user_id: lookup.user_id,
      normalized_email: lookup.normalized_email,
      verified_by: lookup.verified_by,
    },
    counterparty_name: raw.counterparty_name,
  }
}

/**
 * Read ephemeral owner auth input from private 0600 `owner-auth.private.json`
 * inside `TF_CHANNEL_DIR` (never `.env.e2e`, never `tests/e2e/.earner-session.json`).
 * Supports `{ email, password }` for an in-memory password grant with ZERO
 * persistent session cache write.
 */
export function readOwnerAuthInput(dir) {
  const raw = readPrivateJson(path.join(dir, 'owner-auth.private.json'), 'owner-auth.private.json')
  const email = typeof raw.email === 'string' ? raw.email.trim() : ''
  const password = typeof raw.password === 'string' ? raw.password : ''
  if (!EMAIL_RE.test(email) || password.length === 0) {
    throw new ClientError('owner-auth.private.json invalid')
  }
  return { email, password }
}

/**
 * Safely dispose of ONLY `owner-auth.private.json` after a `create-deal`
 * attempt, because the QA earner password is not recovery evidence. Never
 * follows symlinks and never touches `fixture-state.json`, `deal.private.json`,
 * `fixture-input.json`, `grant`, or `accept.json`.
 */
export function disposeOwnerAuthFile(channelDir) {
  const ownerAuthPath = path.join(channelDir, 'owner-auth.private.json')
  let st
  try {
    st = lstatSync(ownerAuthPath)
  } catch (err) {
    return err?.code === 'ENOENT' ? 'not_present' : 'failed'
  }
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid()) {
    return 'refused_unsafe_file'
  }
  try {
    unlinkSync(ownerAuthPath)
    return 'deleted'
  } catch {
    return 'failed'
  }
}

/**
 * Require verified absence (`ENOENT`) of `<channelDir>/owner-auth.private.json`
 * before `mint-grant`. Uses `lstat` so regular files, symlinks, broken
 * symlinks, and non-ENOENT IO failures all fail closed.
 */
export function assertOwnerAuthAbsent(channelDir, lstatFn = lstatSync) {
  const ownerAuthPath = path.join(channelDir, 'owner-auth.private.json')
  try {
    lstatFn(ownerAuthPath)
  } catch (err) {
    if (err?.code === 'ENOENT') return true
    throw new ClientError('owner_auth_absence_check_failed')
  }
  throw new ClientError('owner_auth_file_still_present_refusing_mint')
}

/**
 * Ephemeral in-memory QA earner sign-in on pinned E2E origin.
 * Never writes a session cache file anywhere on disk.
 */
export async function ephemeralOwnerSession({ dir, getPublishableKey }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const { email, password } = readOwnerAuthInput(dir)
  const apiKey = await getPublishableKey()
  if (typeof apiKey !== 'string' || !PUBLISHABLE_TOKEN.test(apiKey)) {
    throw new ClientError('invalid_publishable_key')
  }
  const r = await fetch(`${E2E_ORIGIN}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  let body = null
  try { body = JSON.parse(await r.text()) } catch { body = null }
  if (r.status !== 200 || typeof body?.access_token !== 'string' || !UUID.test(body?.user?.id ?? '')) {
    throw new ClientError('owner_session_failed')
  }
  return { token: body.access_token, userId: body.user.id, apiKey }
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
async function postCreateDeal({ ownerToken, apiKey, payload }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/rpc/create_entry_contract`, {
    method: 'POST',
    headers: {
      apikey: apiKey,
      Authorization: `Bearer ${ownerToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  })
  let body = null
  try { body = JSON.parse(await r.text()) } catch { body = null }
  return { status: r.status, body }
}

function serviceRoleHeaders(serviceAuth, extra = {}) {
  const headers = { apikey: serviceAuth.key, ...extra }
  if (serviceAuth.kind === 'legacy_jwt') {
    headers.Authorization = `Bearer ${serviceAuth.key}`
  }
  return headers
}

/** Default pinned PostgREST call for `issue_entry_agent_credential` (service_role). */
async function postIssueGrant({ serviceAuth, payload }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/rpc/issue_entry_agent_credential`, {
    method: 'POST',
    headers: serviceRoleHeaders(serviceAuth, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  })
  let body = null
  try { body = JSON.parse(await r.text()) } catch { body = null }
  return { status: r.status, body }
}

/**
 * Default pinned PostgREST authoritative readback of one grant row from
 * `public.entry_agent_credentials` (SELECT granted to `service_role`).
 */
async function fetchGrantReadback({ serviceAuth, grantId }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  if (!UUID.test(grantId ?? '')) throw new ClientError('invalid_grant_id_for_readback')
  const select = 'id,contract_id,issuer_id,issuer_kind,secret_hash,invite_hash,scopes,created_at,expires_at,revoked_at'
  const url = `${E2E_ORIGIN}/rest/v1/entry_agent_credentials?id=eq.${grantId}&select=${select}`
  const r = await fetch(url, {
    method: 'GET',
    headers: serviceRoleHeaders(serviceAuth, { Accept: 'application/json' }),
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
 * Authoritatively validate the single readback row from `entry_agent_credentials`.
 * Rejects missing/multiple rows, wrong deal/actor/kind/scope/secret_hash/TTL,
 * revoked grants, and any null/missing/mismatched `invite_hash` (never accepts
 * the already-accepted/unbound variant).
 */
export function verifyAuthoritativeGrantReadback({
  readbackRes,
  grantId,
  contractId,
  issuerId,
  secretHash,
  expectedInviteHash,
  expectedExpiresMs,
}) {
  if (readbackRes?.status !== 200) {
    return { ok: false, reason: `readback_http_${Number.isInteger(readbackRes?.status) ? readbackRes.status : 'unknown'}` }
  }
  const rows = readbackRes.body
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object') {
    return { ok: false, reason: 'readback_row_count_mismatch' }
  }
  const row = rows[0]
  if (row.id !== grantId) return { ok: false, reason: 'readback_grant_id_mismatch' }
  if (row.contract_id !== contractId) return { ok: false, reason: 'readback_contract_mismatch' }
  if (row.issuer_id !== issuerId) return { ok: false, reason: 'readback_issuer_mismatch' }
  if (row.issuer_kind !== GRANT_ISSUER_KIND) return { ok: false, reason: 'readback_issuer_kind_mismatch' }
  if (row.secret_hash !== secretHash) return { ok: false, reason: 'readback_secret_hash_mismatch' }
  // Critical: invite_hash must be non-null and equal sha256(invite_token).
  // A null invite_hash is the already-accepted/unbound variant and must fail closed.
  if (typeof row.invite_hash !== 'string' || !HEX64_RE.test(row.invite_hash) || row.invite_hash !== expectedInviteHash) {
    return { ok: false, reason: 'readback_invite_hash_mismatch' }
  }
  if (!sameScopes(row.scopes, GRANT_SCOPES)) return { ok: false, reason: 'readback_scopes_mismatch' }
  if (row.revoked_at !== null) return { ok: false, reason: 'readback_grant_revoked' }
  const createdMs = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
  const expiresMs = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : NaN
  if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs)) {
    return { ok: false, reason: 'readback_timestamp_invalid' }
  }
  if (Math.abs(expiresMs - expectedExpiresMs) > 1000) {
    return { ok: false, reason: 'readback_expires_at_mismatch' }
  }
  const ttlMs = expiresMs - createdMs
  if (ttlMs <= 0 || ttlMs > GRANT_TTL_MS + 60_000) {
    return { ok: false, reason: 'readback_ttl_mismatch' }
  }
  return { ok: true, row }
}

/**
 * Stage 1 (`create-deal`): create one test-only E2E fixture deal.
 * Verifies BOTH actors before any write: loaded QA earner identity must match
 * `approved_earner_user_id`, and `counterpart_lookup` must match this run,
 * project, and normalized invited address. Uses write-ahead `fixture-state.json`
 * (`noClobber`) so an ambiguous or prior run is never automatically repeated.
 */
export async function runCreateDeal({
  dir,
  env = process.env,
  repoRoot = REPO_ROOT,
  supabaseUrl = E2E_ORIGIN,
  now = () => Date.now(),
  getOwnerSession,
  createDealRpc = postCreateDeal,
  disposeOwnerAuth = disposeOwnerAuthFile,
} = {}) {
  const projectRef = assertStep3bEnvironment({ supabaseUrl, env, repoRoot })
  const channelDir = assertChannelDirOutsideRepo(dir, repoRoot)
  const input = readFixtureInput(channelDir)

  const statePath = path.join(channelDir, 'fixture-state.json')
  const dealPath = path.join(channelDir, 'deal.private.json')
  try { lstatSync(dealPath); throw new ClientError('deal_private_already_exists_refusing_repeat') } catch (e) {
    if (e instanceof ClientError) throw e
    if (e?.code !== 'ENOENT') throw new ClientError('deal_private_check_failed')
  }
  const nowMs = now()
  const startedAt = new Date(nowMs).toISOString()

  // Claim the write-ahead run lock BEFORE any authentication or RPC so that a
  // pending, interrupted, ambiguous, or completed run refuses with zero auth
  // calls and zero RPC calls.
  const initialState = {
    run: input.run,
    project_ref: projectRef,
    approved_earner_user_id: input.approved_earner_user_id,
    counterpart_issuer_id: input.counterpart_lookup.user_id,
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

  let ownerAuthDisposed = null
  const disposeOnce = () => {
    if (ownerAuthDisposed === null) ownerAuthDisposed = disposeOwnerAuth(channelDir)
    return ownerAuthDisposed
  }

  try {
    // Verify owner session & approved QA earner identity BEFORE calling create_entry_contract.
    let session
    try {
      session = await getOwnerSession()
    } catch {
      const disposed = disposeOnce()
      await updatePrivateState(statePath, {
        ...initialState,
        phase: 'deal_auth_failed',
        deal_status: 'failed_before_write',
        error: 'owner_session_failed',
        owner_auth_disposed: disposed,
        updated_at: new Date(now()).toISOString(),
      })
      return {
        status: 'failed',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        reason: 'owner_session_failed',
        owner_auth_disposed: disposed,
      }
    }
    if (!session?.token || !UUID.test(session.userId ?? '') || !session.apiKey) {
      const disposed = disposeOnce()
      await updatePrivateState(statePath, {
        ...initialState,
        phase: 'deal_auth_failed',
        deal_status: 'failed_before_write',
        error: 'invalid_owner_session',
        owner_auth_disposed: disposed,
        updated_at: new Date(now()).toISOString(),
      })
      return {
        status: 'failed',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        reason: 'invalid_owner_session',
        owner_auth_disposed: disposed,
      }
    }
    if (session.userId !== input.approved_earner_user_id) {
      const disposed = disposeOnce()
      await updatePrivateState(statePath, {
        ...initialState,
        phase: 'deal_auth_failed',
        deal_status: 'failed_before_write',
        error: 'earner_identity_mismatch',
        owner_auth_disposed: disposed,
        updated_at: new Date(now()).toISOString(),
      })
      return {
        status: 'failed',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        reason: 'earner_identity_mismatch',
        owner_auth_disposed: disposed,
      }
    }

    const payload = buildTestDealPayload({
      run: input.run,
      invitedHirerEmail: input.invited_hirer_email,
      nowMs,
    })

    let res
    try {
      res = await createDealRpc({ ownerToken: session.token, apiKey: session.apiKey, payload })
    } catch {
      const disposed = disposeOnce()
      await updatePrivateState(statePath, {
        ...initialState,
        phase: 'deal_ambiguous',
        deal_status: 'ambiguous',
        error: 'network_or_timeout',
        owner_auth_disposed: disposed,
        updated_at: new Date(now()).toISOString(),
      })
      return {
        status: 'ambiguous_write',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        reason: 'network_or_timeout',
        owner_auth_disposed: disposed,
      }
    }

    const disposed = disposeOnce()
    const body = res?.body
    if (res?.status === 200 && (body?.status === 'not_authorized' || body?.status === 'invalid_terms')) {
      const reason = safeReason(body.status, 'deal_refused')
      await updatePrivateState(statePath, {
        ...initialState,
        phase: 'deal_refused',
        deal_status: 'refused',
        error: reason,
        owner_auth_disposed: disposed,
        updated_at: new Date(now()).toISOString(),
      })
      return {
        status: 'refused',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        reason,
        owner_auth_disposed: disposed,
      }
    }

    const c = res?.status === 200 && body?.status === 'created' ? body.contract : null
    const validContract = Boolean(c)
      && UUID.test(c.id ?? '')
      && UUID.test(c.invite_token ?? '')
      && c.earner_user_id === input.approved_earner_user_id
      && c.project_name === payload.p_project_name
      && typeof c.invited_hirer_email === 'string'
      && normalizeEmail(c.invited_hirer_email) === input.normalized_invited_email

    if (!validContract) {
      const reason = res?.status === 200 ? 'unexpected_response' : `http_${Number.isInteger(res?.status) ? res.status : 'unknown'}`
      await updatePrivateState(statePath, {
        ...initialState,
        phase: 'deal_ambiguous',
        deal_status: 'ambiguous',
        error: safeReason(reason, 'ambiguous_response'),
        owner_auth_disposed: disposed,
        updated_at: new Date(now()).toISOString(),
      })
      return {
        status: 'ambiguous_write',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        reason: safeReason(reason, 'ambiguous_response'),
        owner_auth_disposed: disposed,
      }
    }

    const dealPrivate = {
      run: input.run,
      project_ref: projectRef,
      contract_id: c.id,
      earner_user_id: input.approved_earner_user_id,
      counterpart_issuer_id: input.counterpart_lookup.user_id,
      normalized_invited_email: input.normalized_invited_email,
      invite_token: c.invite_token,
      created_at: new Date(now()).toISOString(),
    }
    await writeCredentialFile(dealPath, dealPrivate, { noClobber: true })

    const disposalOk = disposed === 'deleted' || disposed === 'not_present'
    await updatePrivateState(statePath, {
      ...initialState,
      phase: disposalOk ? 'deal_created' : 'deal_created_owner_auth_disposal_failed',
      deal_status: 'created',
      contract_id: c.id,
      owner_auth_disposed: disposed,
      ...(disposalOk ? {} : { error: 'owner_auth_disposal_failed' }),
      updated_at: new Date(now()).toISOString(),
    })

    if (!disposalOk) {
      return {
        status: 'failed',
        stage: 'create_deal',
        project_ref: projectRef,
        run: input.run,
        contract_id: c.id,
        reason: 'owner_auth_disposal_failed',
        owner_auth_disposed: disposed,
      }
    }

    return {
      status: 'ok',
      stage: 'create_deal',
      project_ref: projectRef,
      run: input.run,
      contract_id: c.id,
      owner_auth_disposed: disposed,
    }
  } finally {
    disposeOnce()
  }
}

/**
 * Stage 2 (`mint-grant`): generate one scoped `counterpart_account` grant
 * locally (`read` + `accept`, 1 hour), write private 0600 `grant` before the
 * RPC, issue via reviewed `issue_entry_agent_credential` (only `sha256(secret)`
 * leaves the machine; no OTP; no issuance flag), require an authoritative
 * `entry_agent_credentials` readback matching deal, actor, scope, TTL, and
 * exact non-null `invite_hash`, and write 0600 `accept.json` ONLY after
 * readback succeeds.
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
  readbackGrant = fetchGrantReadback,
  lstatFn = lstatSync,
} = {}) {
  const projectRef = assertStep3bEnvironment({ supabaseUrl, env, repoRoot })
  const channelDir = assertChannelDirOutsideRepo(dir, repoRoot)
  assertOwnerAuthAbsent(channelDir, lstatFn)
  const input = readFixtureInput(channelDir)
  const counterpartId = input.counterpart_lookup.user_id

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
  if (state.project_ref !== projectRef || state.run !== input.run
    || state.approved_earner_user_id !== input.approved_earner_user_id
    || state.counterpart_issuer_id !== counterpartId) {
    throw new ClientError('fixture-state.json identity mismatch')
  }
  if (state.deal_status !== 'created' || !UUID.test(state.contract_id ?? '')) {
    throw new ClientError('deal_not_confirmed_created')
  }
  // Refuse automatic repeat if a mint was already attempted, refused, issued, readback-failed, or ambiguous.
  if (state.grant_status !== 'not_started') {
    throw new ClientError(`grant_already_${safeReason(state.grant_status, 'attempted')}_refusing_repeat`)
  }

  const deal = readPrivateJson(dealPath, 'deal.private.json')
  if (deal.project_ref !== projectRef || deal.run !== input.run
    || deal.contract_id !== state.contract_id
    || deal.earner_user_id !== input.approved_earner_user_id
    || deal.counterpart_issuer_id !== counterpartId
    || deal.normalized_invited_email !== input.normalized_invited_email
    || !UUID.test(deal.invite_token ?? '')) {
    throw new ClientError('deal.private.json identity mismatch')
  }
  if (counterpartId === deal.earner_user_id) {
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
  if (!UUID.test(grantId) || !HEX64_RE.test(secret)) {
    throw new ClientError('generated_grant_malformed')
  }
  const secretHash = sha256Hex(secret)
  const expectedInviteHash = sha256Hex(deal.invite_token)
  const nowMs = now()
  const expectedExpiresMs = nowMs + GRANT_TTL_MS
  const expiresAt = new Date(expectedExpiresMs).toISOString()

  // Persist local grant secret (0600, noClobber) and write-ahead state BEFORE the RPC
  // so an ambiguous write or readback failure never loses recovery/correlation material.
  await writePrivateTextNoClobber(grantPath, `${grantId}.${secret}\n`)
  const pendingState = {
    ...state,
    phase: 'grant_pending',
    grant_status: 'pending',
    grant_id: grantId,
    issuer_id: counterpartId,
    issuer_kind: GRANT_ISSUER_KIND,
    scopes: [...GRANT_SCOPES],
    expires_at: expiresAt,
    updated_at: new Date(nowMs).toISOString(),
  }
  await updatePrivateState(statePath, pendingState)

  const rpcPayload = {
    p_id: grantId,
    p_contract_id: deal.contract_id,
    p_issuer_id: counterpartId,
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
    && body?.issuer_id === counterpartId
    && body?.issuer_kind === GRANT_ISSUER_KIND
    && sameScopes(body?.scopes, GRANT_SCOPES)
    && Number.isFinite(bodyExpiresMs)
    && Math.abs(bodyExpiresMs - expectedExpiresMs) <= 1000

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

  // Authoritative readback from entry_agent_credentials BEFORE releasing accept.json.
  // Rejects any already-accepted/unbound variant (invite_hash IS NULL) or field mismatch.
  let readbackRes
  try {
    readbackRes = await readbackGrant({ serviceAuth, grantId })
  } catch {
    await updatePrivateState(statePath, {
      ...pendingState,
      phase: 'grant_readback_failed',
      grant_status: 'readback_failed',
      error: 'readback_network_or_timeout',
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'readback_failed',
      stage: 'mint_grant',
      project_ref: projectRef,
      run: input.run,
      contract_id: deal.contract_id,
      grant_id: grantId,
      reason: 'readback_network_or_timeout',
    }
  }

  const check = verifyAuthoritativeGrantReadback({
    readbackRes,
    grantId,
    contractId: deal.contract_id,
    issuerId: counterpartId,
    secretHash,
    expectedInviteHash,
    expectedExpiresMs,
  })
  if (!check.ok) {
    const reason = safeReason(check.reason, 'readback_mismatch')
    await updatePrivateState(statePath, {
      ...pendingState,
      phase: 'grant_readback_failed',
      grant_status: 'readback_failed',
      error: reason,
      updated_at: new Date(now()).toISOString(),
    })
    return {
      status: 'readback_failed',
      stage: 'mint_grant',
      project_ref: projectRef,
      run: input.run,
      contract_id: deal.contract_id,
      grant_id: grantId,
      reason,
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
    readback_verified: true,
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
    readback_verified: true,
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
      result = await runCreateDeal({
        dir,
        supabaseUrl: E2E_ORIGIN,
        getOwnerSession: () => ephemeralOwnerSession({
          dir: assertChannelDirOutsideRepo(dir, REPO_ROOT),
          getPublishableKey: () => readPublishableKey(E2E_ORIGIN),
        }),
      })
    } else {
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
