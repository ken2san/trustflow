#!/usr/bin/env node
// E2E-only fixture, grant and export helper for Row 13 (Phase 2 AI2AI bot E2E),
// per .ada/r13-hosted-runbook.md "Build Needed Before Run" #1. Extends
// scripts/agents/r11-6-fixture-helper.mjs (whose guards, owner session,
// private-file and service_role helpers are reused, not copied) to a run
// directory with one isolated 0700 subdir per actor:
//
//   $RUN_DIR/admin/     fixture-input.json, fixture-state.json, deal.private.json,
//                       owner-receipt-final.json; transient owner-auth.private.json
//   $RUN_DIR/cp-accept/ grant (G_cp_accept), accept.json
//   $RUN_DIR/owner/     grant (G_owner), agent.json
//   $RUN_DIR/cp-post/   grant-post (G_cp_post), grant-short (G_cp_short),
//                       grant-accept-ref (copy of G_cp_accept), phase2.json
//
//   TF_CHANNEL_DIR="$RUN_DIR" node scripts/agents/r13-fixture-helper.mjs <stage>
//
// Stages, each a separate operator step with its own approval; none is ever
// retried automatically after an ambiguous write:
//   create-deal           ephemeral in-memory QA earner session (no session
//                         cache), one `[R13 E2E TEST] <run>` deal, 0600
//                         deal.private.json; owner-auth.private.json is
//                         deleted in `finally`.
//   mint-pre-accept       service_role in memory: G_cp_accept
//                         (counterpart_account, {read, accept}, 1 h, invite_hash
//                         set) and G_owner (owner_account, {read,
//                         performance.asserted, payment.acknowledged}, 1 h,
//                         invite_hash null), each with authoritative readback.
//   mint-post-accept      service_role in memory: G_cp_post (counterpart_account,
//                         {read, performance.accepted}, 1 h, invite_hash null),
//                         after the deal is verified bound to the counterpart;
//                         copies G_cp_accept to grant-accept-ref; phase2.json.
//   mint-short            service_role in memory, run immediately before the
//                         phase 2 agent's --short-expiry mode: G_cp_short
//                         ({read, payment.reported}, 65 s, invite_hash null);
//                         adds it to phase2.json.
//   run-owner-delegate    runs owner-delegate-agent.mjs with only PATH, HOME,
//                         TF_CHANNEL_DIR=$RUN_DIR/owner and TF_USER_AGENT (the
//                         non-secret `trustflow-r13-owner-agent/` marker on its
//                         read, append and replay), then reads the deal
//                         under G_owner and requires exactly one v5
//                         performance.asserted event of that grant; writes
//                         owner/owner-correlation.json.
//   export-owner-receipt  ephemeral QA earner session: owner receipt to
//                         admin/owner-receipt-final.json, then the OD-4 A check
//                         that reissue-guest-access answers 409
//                         counterpart_account_bound; admin/export-correlation.json.
//   revoke-all            service_role in memory: every grant bound to the run's
//                         contract, queried authoritatively (never from local
//                         state alone), revoked, and re-read; success only when
//                         every listed and every locally recorded grant carries
//                         revoked_at (an unlisted pending/ambiguous mint is
//                         UNRESOLVED). Records the evidence in the state. No
//                         probes: it is the containment action and may re-run.
//   probe-revoked         Row 9 step 3, publishable key and revoked grants only:
//                         needs revoke-all's evidence for exactly the four run
//                         grants; G_cp_post on delegated-counterpart-read and
//                         log-event (fresh key and the prior r13-<run>-acc key),
//                         G_owner on delegated-owner-read and log-event, each
//                         exactly 403 delegation_refused; revoke-correlation.json.
//   teardown-probes       Row 10 step 4: the card's four Group B probes
//                         (synthetic grant), each 503 with its route's word;
//                         teardown-correlation.json bound to the run.
//
// Single-shot stages take an exclusive claim (admin/.claim-<stage>, O_EXCL)
// before any side effect; a claim is never cleared here. Every hosted step
// that feeds the Row 11 log audit sends its own User-Agent marker
// (`trustflow-r13-<step>/<32 hex>`) and records it in its correlation file.
//
// ENTRY_CREDENTIAL_ISSUANCE must stay unset (grants go through the reviewed
// issue_entry_agent_credential RPC; only sha256(secret) leaves the machine).
// E2E ONLY (`yqjtawffpesplqyurlpj`; production is refused by name). Zero
// secrets, invite tokens, grant tokens or addresses in argv or output: output
// is one JSON line of status labels and non-secret ids.

import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { open, rename, unlink } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { E2E_ORIGIN, installPinnedFetch, isPinned } from '../lib/pinnedFetch.mjs'
import {
  ClientError, PUBLISHABLE_TOKEN, RUN_ID, UUID, assertPrivateDir, delegatedRequest, readGrantFile, word,
} from '../lib/delegatedClient.mjs'
import { writeCredentialFile } from '../lib/credentialFile.mjs'
import { fetchAllEvents } from '../lib/pagedEvents.mjs'
import { readPublishableKey } from '../../tests/e2e/publishableKey.js'
import { readAcceptConfig } from './counterpart-accept-agent.mjs'
import { readAgentConfig } from './owner-delegate-agent.mjs'
import {
  assertChannelDirOutsideRepo, assertOwnerAuthAbsent, assertStep3bEnvironment, deadlineUtcDate, disposeOwnerAuthFile,
  ephemeralOwnerSession, normalizeEmail, readE2EServiceRoleKey, readPrivateJson, safeReason, writePrivateTextNoClobber,
} from './r11-6-fixture-helper.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export const ALLOWED_STAGES = Object.freeze([
  'create-deal', 'mint-pre-accept', 'mint-post-accept', 'mint-short', 'run-owner-delegate', 'export-owner-receipt', 'revoke-all',
  'probe-revoked', 'teardown-probes',
])
/** Stages that may run once only; each takes an exclusive claim file before any side effect. */
export const CLAIMED_STAGES = Object.freeze(['mint-pre-accept', 'mint-post-accept', 'mint-short', 'run-owner-delegate',
  'export-owner-receipt', 'probe-revoked', 'teardown-probes'])
/** The synthetic grant of the card's Pinned HTTP Probes (Group A/B). Not a credential. */
export const FAKE_GRANT = `00000000-0000-4000-8000-000000000000.${'0'.repeat(64)}`
export const FAKE_ID = '00000000-0000-4000-8000-000000000000'
export const TEST_RUN_PREFIX = 'r13-'
export const TEST_DEAL_PREFIX = '[R13 E2E TEST] '
export const TEST_EARNER_DISPLAY_NAME = 'R13 E2E QA Earner'
export const TEST_DOD = Object.freeze([
  'Deliver R13 E2E synthetic fixture',
  'Confirm Phase 2 delegated AI2AI lifecycle',
])
export const TEST_AMOUNT_MINOR = 1000
export const TEST_CURRENCY = 'JPY'
export const TEST_PERFORMED_BY = 'creator'
export const ACTOR_DIRS = Object.freeze(['admin', 'cp-accept', 'owner', 'cp-post'])
export const HOUR_MS = 60 * 60 * 1000
export const SHORT_TTL_MS = 65 * 1000
export const REVOKE_LIST_LIMIT = 100

/** The four run grants, exactly as the card specifies them. */
export const GRANT_SPECS = Object.freeze({
  cp_accept: Object.freeze({ issuerKind: 'counterpart_account', scopes: Object.freeze(['read', 'accept']), ttlMs: HOUR_MS, invite: true, dir: 'cp-accept', file: 'grant' }),
  owner: Object.freeze({ issuerKind: 'owner_account', scopes: Object.freeze(['read', 'performance.asserted', 'payment.acknowledged']), ttlMs: HOUR_MS, invite: false, dir: 'owner', file: 'grant' }),
  cp_post: Object.freeze({ issuerKind: 'counterpart_account', scopes: Object.freeze(['read', 'performance.accepted']), ttlMs: HOUR_MS, invite: false, dir: 'cp-post', file: 'grant-post' }),
  cp_short: Object.freeze({ issuerKind: 'counterpart_account', scopes: Object.freeze(['read', 'payment.reported']), ttlMs: SHORT_TTL_MS, invite: false, dir: 'cp-post', file: 'grant-short' }),
})

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const VERIFIED_BY_RE = /^[A-Za-z0-9._:-]{2,64}$/
const HEX64_RE = /^[0-9a-f]{64}$/
const OWNER_ONLY = 0o600
const OWNER_AGENT = path.join(REPO_ROOT, 'scripts', 'agents', 'owner-delegate-agent.mjs')
const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex')
const httpLabel = s => `http_${Number.isInteger(s) ? s : 'unknown'}`
const iso = ms => new Date(ms).toISOString()
/** A fresh non-secret User-Agent marker binding one step's requests to its correlation file. */
export const makeUserAgent = step => `trustflow-r13-${step}/${randomBytes(16).toString('hex')}`

/** Exactly one stage and nothing else, so nothing private can arrive in argv. */
export function parseCliArgs(argv) {
  if (!Array.isArray(argv) || argv.length !== 1 || !ALLOWED_STAGES.includes(argv[0])) {
    throw new ClientError(`usage: TF_CHANNEL_DIR=<0700 run dir outside repo> node scripts/agents/r13-fixture-helper.mjs <${ALLOWED_STAGES.join('|')}> (no extra args allowed)`)
  }
  return argv[0]
}

/**
 * The run dir (0700, outside the repo) and its four actor subdirs, each a real
 * 0700 directory owned by this user. Created by the operator in Row 0, never here.
 */
export function resolveRunDirs(dir, repoRoot = REPO_ROOT) {
  const root = assertChannelDirOutsideRepo(dir, repoRoot)
  const dirs = { root }
  for (const name of ACTOR_DIRS) {
    try { dirs[name] = assertPrivateDir(path.join(root, name)) } catch (e) {
      throw new ClientError(`run subdir ${name}: ${e instanceof ClientError ? e.message : 'unusable'}`)
    }
  }
  return dirs
}

/** admin/fixture-input.json, validated field by field (no value is ever echoed). */
export function readFixtureInput(adminDir) {
  const raw = readPrivateJson(path.join(adminDir, 'fixture-input.json'), 'fixture-input.json')
  const bad = []
  if (raw.project_ref !== E2E_PROJECT_REF) bad.push('project_ref')
  if (typeof raw.run !== 'string' || !RUN_ID.test(raw.run) || !raw.run.startsWith(TEST_RUN_PREFIX)) bad.push('run')
  if (typeof raw.approved_earner_user_id !== 'string' || !UUID.test(raw.approved_earner_user_id)) bad.push('approved_earner_user_id')
  const email = typeof raw.invited_hirer_email === 'string' ? raw.invited_hirer_email.trim() : ''
  const normalized = normalizeEmail(email)
  if (!EMAIL_RE.test(email)) bad.push('invited_hirer_email')
  const lookup = raw.counterpart_lookup
  if (!lookup || typeof lookup !== 'object' || Array.isArray(lookup)) {
    bad.push('counterpart_lookup')
  } else {
    if (lookup.project_ref !== E2E_PROJECT_REF) bad.push('counterpart_lookup.project_ref')
    if (lookup.run !== raw.run) bad.push('counterpart_lookup.run')
    if (typeof lookup.user_id !== 'string' || !UUID.test(lookup.user_id)) bad.push('counterpart_lookup.user_id')
    else if (lookup.user_id === raw.approved_earner_user_id) bad.push('counterpart_lookup.user_id_matches_earner')
    if (typeof lookup.normalized_email !== 'string' || lookup.normalized_email !== normalized || !EMAIL_RE.test(normalized)) {
      bad.push('counterpart_lookup.normalized_email')
    }
    if (typeof lookup.verified_by !== 'string' || !VERIFIED_BY_RE.test(lookup.verified_by)) bad.push('counterpart_lookup.verified_by')
  }
  if (raw.counterparty_name !== undefined
    && (typeof raw.counterparty_name !== 'string' || !raw.counterparty_name.trim() || [...raw.counterparty_name].length > 200)) {
    bad.push('counterparty_name')
  }
  if (bad.length) throw new ClientError(`fixture-input.json invalid in: ${bad.join(', ')}`)
  return {
    run: raw.run,
    approved_earner_user_id: raw.approved_earner_user_id,
    invited_hirer_email: email,
    normalized_invited_email: normalized,
    counterpart_id: lookup.user_id,
    counterparty_name: raw.counterparty_name,
  }
}

/** The exact test-only `create_entry_contract` payload for this run. */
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

function assertAbsent(p, label) {
  try { lstatSync(p) } catch (e) {
    if (e?.code === 'ENOENT') return
    throw new ClientError(`${label}_check_failed`)
  }
  throw new ClientError(`${label}_already_exists_refusing_repeat`)
}

/** Replace an existing private 0600 JSON file atomically (fresh O_EXCL staging file + rename). */
async function replacePrivateJson(filePath, next, label) {
  let st
  try { st = lstatSync(filePath) } catch { throw new ClientError(`${label} missing during update`) }
  if (st.isSymbolicLink() || !st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== OWNER_ONLY) {
    throw new ClientError(`${label} failed private file check`)
  }
  const staging = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const handle = await open(staging, 'wx', OWNER_ONLY)
  try {
    try { await handle.writeFile(JSON.stringify(next, null, 2), 'utf8') } finally { await handle.close() }
    await rename(staging, filePath)
  } catch {
    await unlink(staging).catch(() => {})
    throw new ClientError(`${label}_update_failed`)
  }
  return next
}

const updateState = (statePath, next) => replacePrivateJson(statePath, next, 'fixture-state.json')

/**
 * Take this stage's exclusive claim: admin/.claim-<stage>, created with
 * O_CREAT|O_EXCL semantics (link(2), never clobbering) before any side effect.
 * Of two concurrent launches exactly one gets it; a claim left by an
 * interrupted run is never cleared here, so the stage refuses until the
 * operator has reconciled it.
 */
export async function claimStage(adminDir, stage, nowMs) {
  if (!CLAIMED_STAGES.includes(stage)) throw new ClientError('unknown_claim')
  try {
    await writeCredentialFile(path.join(adminDir, `.claim-${stage}`), { stage, pid: process.pid, claimed_at: iso(nowMs) }, { noClobber: true })
  } catch (e) {
    if (e?.code === 'EEXIST') throw new ClientError(`stage_already_claimed_${stage}`)
    throw new ClientError(`stage_claim_failed_${stage}`)
  }
}

/** State and deal file, cross-checked against the fixture input. */
function readRunRecords(dirs, input) {
  const state = readPrivateJson(path.join(dirs.admin, 'fixture-state.json'), 'fixture-state.json')
  if (state.project_ref !== E2E_PROJECT_REF || state.run !== input.run
    || state.approved_earner_user_id !== input.approved_earner_user_id || state.counterpart_issuer_id !== input.counterpart_id) {
    throw new ClientError('fixture-state.json identity mismatch')
  }
  if (state.deal_status !== 'created' || !UUID.test(state.contract_id ?? '')) throw new ClientError('deal_not_confirmed_created')
  const deal = readPrivateJson(path.join(dirs.admin, 'deal.private.json'), 'deal.private.json')
  if (deal.project_ref !== E2E_PROJECT_REF || deal.run !== input.run || deal.contract_id !== state.contract_id
    || deal.earner_user_id !== input.approved_earner_user_id || deal.counterpart_issuer_id !== input.counterpart_id
    || deal.normalized_invited_email !== input.normalized_invited_email || !UUID.test(deal.invite_token ?? '')) {
    throw new ClientError('deal.private.json identity mismatch')
  }
  return { state, deal }
}

// ---------------------------------------------------------------------------
// Default pinned network calls (all injectable for offline tests).

async function readJsonBody(r) {
  try { return JSON.parse(await r.text()) } catch { return null }
}

function serviceRoleHeaders(serviceAuth, extra = {}) {
  const headers = { apikey: serviceAuth.key, ...extra }
  if (serviceAuth.kind === 'legacy_jwt') headers.Authorization = `Bearer ${serviceAuth.key}`
  return headers
}

async function serviceRpc({ serviceAuth, fn, payload }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/rpc/${fn}`, {
    method: 'POST', headers: serviceRoleHeaders(serviceAuth, { 'Content-Type': 'application/json' }), body: JSON.stringify(payload),
  })
  return { status: r.status, body: await readJsonBody(r) }
}

async function serviceSelect({ serviceAuth, query }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/${query}`, { method: 'GET', headers: serviceRoleHeaders(serviceAuth, { Accept: 'application/json' }) })
  return { status: r.status, body: await readJsonBody(r) }
}

const GRANT_COLUMNS = 'id,contract_id,issuer_id,issuer_kind,secret_hash,invite_hash,scopes,created_at,expires_at,revoked_at'

export const defaultService = Object.freeze({
  issueGrant: ({ serviceAuth, payload }) => serviceRpc({ serviceAuth, fn: 'issue_entry_agent_credential', payload }),
  readGrant: ({ serviceAuth, grantId }) => {
    if (!UUID.test(grantId ?? '')) throw new ClientError('invalid_grant_id_for_readback')
    return serviceSelect({ serviceAuth, query: `entry_agent_credentials?id=eq.${grantId}&select=${GRANT_COLUMNS}` })
  },
  listContractGrants: ({ serviceAuth, contractId }) => {
    if (!UUID.test(contractId ?? '')) throw new ClientError('invalid_contract_id')
    return serviceSelect({ serviceAuth, query: `entry_agent_credentials?contract_id=eq.${contractId}&select=id,contract_id,issuer_id,issuer_kind,expires_at,revoked_at&order=created_at.asc,id.asc&limit=${REVOKE_LIST_LIMIT + 1}` })
  },
  revokeGrant: ({ serviceAuth, contractId, grantId, issuerId }) =>
    serviceRpc({ serviceAuth, fn: 'revoke_entry_agent_credential', payload: { p_contract_id: contractId, p_id: grantId, p_issuer_id: issuerId } }),
  readContract: ({ serviceAuth, contractId }) => {
    if (!UUID.test(contractId ?? '')) throw new ClientError('invalid_contract_id')
    return serviceSelect({ serviceAuth, query: `contracts?id=eq.${contractId}&select=id,earner_user_id,counterpart_account_id,invite_token_used_at` })
  },
})

async function postCreateDeal({ ownerToken, apiKey, payload }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/rpc/create_entry_contract`, {
    method: 'POST', headers: { apikey: apiKey, Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  })
  return { status: r.status, body: await readJsonBody(r) }
}

async function ownerRest({ ownerToken, apiKey, query }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/rest/v1/${query}`, { method: 'GET', headers: { apikey: apiKey, Authorization: `Bearer ${ownerToken}`, Accept: 'application/json' } })
  return { status: r.status, body: await readJsonBody(r) }
}

async function postReissue({ ownerToken, apiKey, contractId, userAgent }) {
  if (!isPinned()) throw new ClientError('pinned_fetch_not_installed')
  const r = await fetch(`${E2E_ORIGIN}/functions/v1/reissue-guest-access`, {
    method: 'POST', headers: { apikey: apiKey, Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json', 'User-Agent': userAgent },
    body: JSON.stringify({ contract_id: contractId }),
  })
  const body = await readJsonBody(r)
  return { status: r.status, error: word(body?.error) }
}

export const defaultOwner = Object.freeze({ createDeal: postCreateDeal, rest: ownerRest, reissue: postReissue })

// ---------------------------------------------------------------------------
// Grants

function sameScopes(actual, expected) {
  if (!Array.isArray(actual) || actual.length !== expected.length) return false
  const a = [...actual].sort()
  const e = [...expected].sort()
  return a.every((v, i) => v === e[i])
}

/**
 * The single authoritative readback row must match the grant exactly: id, deal,
 * issuer, kind, secret_hash, scopes, not revoked, expires_at within 1 s of the
 * request, a TTL no longer than the spec (+60 s skew), and invite_hash equal to
 * `expectedInviteHash` — a 64-hex value for the pre-accept counterpart grant,
 * exactly null for every other grant.
 */
export function verifyGrantReadback({ readbackRes, grantId, contractId, issuerId, spec, secretHash, expectedInviteHash, expectedExpiresMs }) {
  if (readbackRes?.status !== 200) return { ok: false, reason: `readback_${httpLabel(readbackRes?.status)}` }
  const rows = readbackRes.body
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object') return { ok: false, reason: 'readback_row_count_mismatch' }
  const row = rows[0]
  if (row.id !== grantId) return { ok: false, reason: 'readback_grant_id_mismatch' }
  if (row.contract_id !== contractId) return { ok: false, reason: 'readback_contract_mismatch' }
  if (row.issuer_id !== issuerId) return { ok: false, reason: 'readback_issuer_mismatch' }
  if (row.issuer_kind !== spec.issuerKind) return { ok: false, reason: 'readback_issuer_kind_mismatch' }
  if (row.secret_hash !== secretHash) return { ok: false, reason: 'readback_secret_hash_mismatch' }
  if (expectedInviteHash === null) {
    if (row.invite_hash !== null) return { ok: false, reason: 'readback_invite_hash_not_null' }
  } else if (typeof row.invite_hash !== 'string' || !HEX64_RE.test(row.invite_hash) || row.invite_hash !== expectedInviteHash) {
    return { ok: false, reason: 'readback_invite_hash_mismatch' }
  }
  if (!sameScopes(row.scopes, spec.scopes)) return { ok: false, reason: 'readback_scopes_mismatch' }
  if (row.revoked_at !== null) return { ok: false, reason: 'readback_grant_revoked' }
  const createdMs = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN
  const expiresMs = typeof row.expires_at === 'string' ? Date.parse(row.expires_at) : NaN
  if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs)) return { ok: false, reason: 'readback_timestamp_invalid' }
  if (Math.abs(expiresMs - expectedExpiresMs) > 1000) return { ok: false, reason: 'readback_expires_at_mismatch' }
  const ttl = expiresMs - createdMs
  if (ttl <= 0 || ttl > spec.ttlMs + 60_000) return { ok: false, reason: 'readback_ttl_mismatch' }
  return { ok: true, row }
}

/**
 * Mint one grant: generate it locally, write `<id>.<secret>` 0600 (no clobber)
 * into the actor dir BEFORE the RPC, record it write-ahead in the state, issue
 * through the reviewed RPC (only sha256(secret) is sent), then require the
 * authoritative readback. Returns { ok, state, grantId, expiresAt, status, reason }.
 */
async function mintOne({ key, dirs, deal, issuerId, serviceAuth, state, statePath, service, now, newGrantId, newSecretHex }) {
  const spec = GRANT_SPECS[key]
  const grantId = newGrantId()
  const secret = newSecretHex()
  if (!UUID.test(grantId) || !HEX64_RE.test(secret)) throw new ClientError('generated_grant_malformed')
  const secretHash = sha256Hex(secret)
  const nowMs = now()
  const expectedExpiresMs = nowMs + spec.ttlMs
  const expiresAt = iso(expectedExpiresMs)
  await writePrivateTextNoClobber(path.join(dirs[spec.dir], spec.file), `${grantId}.${secret}\n`)
  const record = { status: 'pending', grant_id: grantId, issuer_id: issuerId, issuer_kind: spec.issuerKind, scopes: [...spec.scopes], expires_at: expiresAt }
  let cur = await updateState(statePath, { ...state, grants: { ...state.grants, [key]: record }, updated_at: iso(nowMs) })
  const finish = async (status, reason = null) => {
    cur = await updateState(statePath, { ...cur, grants: { ...cur.grants, [key]: { ...record, status, ...(reason ? { error: reason } : {}) } }, updated_at: iso(now()) })
    return { ok: status === 'issued', state: cur, grantId, expiresAt, status, reason }
  }

  let res
  try {
    res = await service.issueGrant({ serviceAuth, payload: {
      p_id: grantId, p_contract_id: deal.contract_id, p_issuer_id: issuerId, p_issuer_kind: spec.issuerKind,
      p_secret_hash: secretHash, p_scopes: [...spec.scopes], p_expires_at: expiresAt, p_invite: spec.invite ? deal.invite_token : null,
    } })
  } catch {
    return finish('ambiguous', 'network_or_timeout')
  }
  const body = res?.body
  if (res?.status === 200 && ['not_authorized', 'invalid_grant', 'limit'].includes(body?.status)) return finish('refused', safeReason(body.status, 'grant_refused'))
  const bodyExpiresMs = typeof body?.expires_at === 'string' ? Date.parse(body.expires_at) : NaN
  const issued = res?.status === 200 && body?.status === 'issued' && body?.id === grantId && body?.contract_id === deal.contract_id
    && body?.issuer_id === issuerId && body?.issuer_kind === spec.issuerKind && sameScopes(body?.scopes, spec.scopes)
    && Number.isFinite(bodyExpiresMs) && Math.abs(bodyExpiresMs - expectedExpiresMs) <= 1000
  if (!issued) return finish('ambiguous', safeReason(res?.status === 200 ? 'unexpected_response' : httpLabel(res?.status), 'ambiguous_response'))

  let readbackRes
  try { readbackRes = await service.readGrant({ serviceAuth, grantId }) } catch { return finish('readback_failed', 'readback_network_or_timeout') }
  const check = verifyGrantReadback({ readbackRes, grantId, contractId: deal.contract_id, issuerId, spec, secretHash,
    expectedInviteHash: spec.invite ? sha256Hex(deal.invite_token) : null, expectedExpiresMs })
  if (!check.ok) return finish('readback_failed', safeReason(check.reason, 'readback_mismatch'))
  return finish('issued')
}

function checkServiceAuth(serviceAuth) {
  if (!serviceAuth || !['legacy_jwt', 'secret_key'].includes(serviceAuth.kind) || typeof serviceAuth.key !== 'string' || !serviceAuth.key) {
    throw new ClientError('invalid_service_role_key')
  }
}

async function checkPublishableKey(getPublishableKey) {
  const k = await getPublishableKey()
  if (typeof k !== 'string' || !PUBLISHABLE_TOKEN.test(k)) throw new ClientError('invalid_publishable_key')
  return k
}

// ---------------------------------------------------------------------------
// Stages

function setup({ dir, env, repoRoot, supabaseUrl }) {
  const projectRef = assertStep3bEnvironment({ supabaseUrl, env, repoRoot })
  const dirs = resolveRunDirs(dir, repoRoot)
  const input = readFixtureInput(dirs.admin)
  return { projectRef, dirs, input }
}

/** Stage `create-deal`: one test-only deal, owner session in memory only. */
export async function runCreateDeal({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  getOwnerSession, owner = defaultOwner, disposeOwnerAuth = disposeOwnerAuthFile,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  const statePath = path.join(dirs.admin, 'fixture-state.json')
  const dealPath = path.join(dirs.admin, 'deal.private.json')
  let disposed = null
  const disposeOnce = () => { if (disposed === null) disposed = disposeOwnerAuth(dirs.admin); return disposed }
  try {
    assertAbsent(dealPath, 'deal_private')
    const nowMs = now()
    const initial = {
      run: input.run, project_ref: projectRef, approved_earner_user_id: input.approved_earner_user_id,
      counterpart_issuer_id: input.counterpart_id, deal_status: 'pending', contract_id: null,
      pre_accept_status: 'not_started', post_accept_status: 'not_started', short_status: 'not_started',
      owner_run_status: 'not_started', export_status: 'not_started', grants: {}, started_at: iso(nowMs), updated_at: iso(nowMs),
    }
    // Write-ahead run lock before any authentication: a prior run refuses with zero calls.
    try { await writeCredentialFile(statePath, initial, { noClobber: true }) } catch (err) {
      if (err?.code === 'EEXIST') throw new ClientError('fixture_state_already_exists_refusing_repeat')
      throw new ClientError('fixture_state_create_failed')
    }
    const out = (status, reason, extra = {}) => ({ status, stage: 'create_deal', project_ref: projectRef, run: input.run, ...extra, ...(reason ? { reason } : {}), owner_auth_disposed: disposeOnce() })
    const fail = async (dealStatus, status, reason) => {
      const o = out(status, reason)
      await updateState(statePath, { ...initial, deal_status: dealStatus, error: reason, owner_auth_disposed: o.owner_auth_disposed, updated_at: iso(now()) })
      return o
    }

    let session
    try { session = await getOwnerSession() } catch { return fail('failed_before_write', 'failed', 'owner_session_failed') }
    if (!session?.token || !UUID.test(session.userId ?? '') || !session.apiKey) return fail('failed_before_write', 'failed', 'invalid_owner_session')
    if (session.userId !== input.approved_earner_user_id) return fail('failed_before_write', 'failed', 'earner_identity_mismatch')

    const payload = buildTestDealPayload({ run: input.run, invitedHirerEmail: input.invited_hirer_email, nowMs })
    let res
    try { res = await owner.createDeal({ ownerToken: session.token, apiKey: session.apiKey, payload }) } catch {
      return fail('ambiguous', 'ambiguous_write', 'network_or_timeout')
    }
    const body = res?.body
    if (res?.status === 200 && (body?.status === 'not_authorized' || body?.status === 'invalid_terms')) {
      return fail('refused', 'refused', safeReason(body.status, 'deal_refused'))
    }
    const c = res?.status === 200 && body?.status === 'created' ? body.contract : null
    const valid = Boolean(c) && UUID.test(c.id ?? '') && UUID.test(c.invite_token ?? '')
      && c.earner_user_id === input.approved_earner_user_id && c.project_name === payload.p_project_name
      && typeof c.invited_hirer_email === 'string' && normalizeEmail(c.invited_hirer_email) === input.normalized_invited_email
    if (!valid) return fail('ambiguous', 'ambiguous_write', safeReason(res?.status === 200 ? 'unexpected_response' : httpLabel(res?.status), 'ambiguous_response'))

    await writeCredentialFile(dealPath, {
      run: input.run, project_ref: projectRef, contract_id: c.id, earner_user_id: input.approved_earner_user_id,
      counterpart_issuer_id: input.counterpart_id, normalized_invited_email: input.normalized_invited_email,
      invite_token: c.invite_token, created_at: iso(now()),
    }, { noClobber: true })
    const d = disposeOnce()
    const disposalOk = d === 'deleted' || d === 'not_present'
    await updateState(statePath, { ...initial, deal_status: 'created', contract_id: c.id, owner_auth_disposed: d,
      ...(disposalOk ? {} : { error: 'owner_auth_disposal_failed' }), updated_at: iso(now()) })
    return out(disposalOk ? 'ok' : 'failed', disposalOk ? null : 'owner_auth_disposal_failed', { contract_id: c.id })
  } finally {
    disposeOnce()
  }
}

/** Stage `mint-pre-accept`: G_cp_accept then G_owner; stops at the first failure. */
export async function runMintPreAccept({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  newGrantId = () => randomUUID(), newSecretHex = () => randomBytes(32).toString('hex'),
  getPublishableKey, getServiceRoleKey, service = defaultService,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  assertOwnerAuthAbsent(dirs.admin)
  for (const [d, f] of [['cp-accept', 'grant'], ['cp-accept', 'accept.json'], ['owner', 'grant'], ['owner', 'agent.json']]) {
    assertAbsent(path.join(dirs[d], f), `${d}/${f}`)
  }
  const statePath = path.join(dirs.admin, 'fixture-state.json')
  const { state, deal } = readRunRecords(dirs, input)
  if (state.pre_accept_status !== 'not_started') throw new ClientError(`pre_accept_already_${safeReason(state.pre_accept_status, 'attempted')}_refusing_repeat`)
  await claimStage(dirs.admin, 'mint-pre-accept', now())
  const publishableKey = await checkPublishableKey(getPublishableKey)
  const serviceAuth = await getServiceRoleKey()
  checkServiceAuth(serviceAuth)

  let cur = await updateState(statePath, { ...state, pre_accept_status: 'pending', updated_at: iso(now()) })
  const base = { dirs, deal, serviceAuth, statePath, service, now, newGrantId, newSecretHex }
  const out = { stage: 'mint_pre_accept', project_ref: projectRef, run: input.run, contract_id: deal.contract_id }
  const stop = async (key, r) => {
    await updateState(statePath, { ...r.state, pre_accept_status: 'failed', updated_at: iso(now()) })
    return { ...out, status: r.status === 'ambiguous' ? 'ambiguous_write' : 'failed', grant: key, grant_id: r.grantId, reason: r.reason }
  }

  const acc = await mintOne({ ...base, key: 'cp_accept', issuerId: input.counterpart_id, state: cur })
  if (!acc.ok) return stop('cp_accept', acc)
  cur = acc.state
  await writeCredentialFile(path.join(dirs['cp-accept'], 'accept.json'), {
    run: input.run, grant_id: acc.grantId, invite_token: deal.invite_token, publishable_key: publishableKey,
    ...(input.counterparty_name !== undefined ? { name: input.counterparty_name } : {}),
  }, { noClobber: true })

  const own = await mintOne({ ...base, key: 'owner', issuerId: input.approved_earner_user_id, state: cur })
  if (!own.ok) return stop('owner', own)
  await writeCredentialFile(path.join(dirs.owner, 'agent.json'), {
    run: input.run, contract_id: deal.contract_id, grant_id: own.grantId, scopes: [...GRANT_SPECS.owner.scopes],
    expires_at: own.expiresAt, publishable_key: publishableKey,
  }, { noClobber: true })
  await updateState(statePath, { ...own.state, pre_accept_status: 'issued', updated_at: iso(now()) })
  return { ...out, status: 'ok', grants: { cp_accept: acc.grantId, owner: own.grantId }, readback_verified: true }
}

/** Stage `mint-post-accept`: G_cp_post, after the deal is bound to the counterpart. */
export async function runMintPostAccept({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  newGrantId = () => randomUUID(), newSecretHex = () => randomBytes(32).toString('hex'),
  getPublishableKey, getServiceRoleKey, service = defaultService,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  assertOwnerAuthAbsent(dirs.admin)
  for (const f of ['grant-post', 'grant-short', 'grant-accept-ref', 'phase2.json']) assertAbsent(path.join(dirs['cp-post'], f), `cp-post/${f}`)
  const statePath = path.join(dirs.admin, 'fixture-state.json')
  const { state, deal } = readRunRecords(dirs, input)
  if (state.pre_accept_status !== 'issued' || state.grants?.cp_accept?.status !== 'issued') throw new ClientError('pre_accept_not_issued')
  if (state.post_accept_status !== 'not_started') throw new ClientError(`post_accept_already_${safeReason(state.post_accept_status, 'attempted')}_refusing_repeat`)
  // G_cp_accept is copied for the OD-2 B negative probe; it must be the grant this run minted.
  const acceptRef = readGrantFile(path.join(dirs['cp-accept'], 'grant'), { envName: 'cp-accept/grant' })
  if (acceptRef.grantId !== state.grants.cp_accept.grant_id) throw new ClientError('cp_accept_grant_mismatch')
  await claimStage(dirs.admin, 'mint-post-accept', now())
  const publishableKey = await checkPublishableKey(getPublishableKey)
  const serviceAuth = await getServiceRoleKey()
  checkServiceAuth(serviceAuth)

  // The deal must be accepted and bound to exactly this counterpart before any post-accept grant.
  let contract
  try { contract = await service.readContract({ serviceAuth, contractId: deal.contract_id }) } catch { throw new ClientError('contract_readback_failed') }
  const row = contract?.status === 200 && Array.isArray(contract.body) && contract.body.length === 1 ? contract.body[0] : null
  if (!row || row.id !== deal.contract_id || row.earner_user_id !== input.approved_earner_user_id) throw new ClientError('contract_readback_mismatch')
  if (row.counterpart_account_id !== input.counterpart_id || row.invite_token_used_at === null || row.invite_token_used_at === undefined) {
    throw new ClientError('contract_not_bound_to_counterpart')
  }

  const cur = await updateState(statePath, { ...state, post_accept_status: 'pending', updated_at: iso(now()) })
  const out = { stage: 'mint_post_accept', project_ref: projectRef, run: input.run, contract_id: deal.contract_id }
  const post = await mintOne({ dirs, deal, serviceAuth, statePath, service, now, newGrantId, newSecretHex, issuerId: input.counterpart_id, key: 'cp_post', state: cur })
  if (!post.ok) {
    await updateState(statePath, { ...post.state, post_accept_status: 'failed', updated_at: iso(now()) })
    return { ...out, status: post.status === 'ambiguous' ? 'ambiguous_write' : 'failed', grant: 'cp_post', grant_id: post.grantId, reason: post.reason }
  }
  await writePrivateTextNoClobber(path.join(dirs['cp-post'], 'grant-accept-ref'), `${acceptRef.grant}\n`)
  await writeCredentialFile(path.join(dirs['cp-post'], 'phase2.json'), {
    run: input.run, contract_id: deal.contract_id, publishable_key: publishableKey,
    grant_post_id: post.grantId, grant_post_expires_at: post.expiresAt, grant_accept_ref_id: acceptRef.grantId,
  }, { noClobber: true })
  await updateState(statePath, { ...post.state, post_accept_status: 'issued', updated_at: iso(now()) })
  return { ...out, status: 'ok', grants: { cp_post: post.grantId }, readback_verified: true }
}

/**
 * Stage `mint-short` (Row 7b, immediately before the phase 2 agent's
 * --short-expiry mode): G_cp_short with its 65 s TTL, read back, then added to
 * phase2.json so the agent learns its id and expiry.
 */
export async function runMintShort({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  newGrantId = () => randomUUID(), newSecretHex = () => randomBytes(32).toString('hex'),
  getServiceRoleKey, service = defaultService,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  assertOwnerAuthAbsent(dirs.admin)
  assertAbsent(path.join(dirs['cp-post'], 'grant-short'), 'cp-post/grant-short')
  const statePath = path.join(dirs.admin, 'fixture-state.json')
  const phase2Path = path.join(dirs['cp-post'], 'phase2.json')
  const { state, deal } = readRunRecords(dirs, input)
  if (state.post_accept_status !== 'issued' || state.grants?.cp_post?.status !== 'issued') throw new ClientError('post_accept_not_issued')
  if ((state.short_status ?? 'not_started') !== 'not_started') throw new ClientError(`short_already_${safeReason(state.short_status, 'attempted')}_refusing_repeat`)
  const phase2 = readPrivateJson(phase2Path, 'phase2.json')
  if (phase2.run !== input.run || phase2.contract_id !== deal.contract_id || phase2.grant_post_id !== state.grants.cp_post.grant_id
    || phase2.grant_short_id !== undefined) {
    throw new ClientError('phase2.json mismatch')
  }
  await claimStage(dirs.admin, 'mint-short', now())
  const serviceAuth = await getServiceRoleKey()
  checkServiceAuth(serviceAuth)

  const cur = await updateState(statePath, { ...state, short_status: 'pending', updated_at: iso(now()) })
  const out = { stage: 'mint_short', project_ref: projectRef, run: input.run, contract_id: deal.contract_id }
  const short = await mintOne({ dirs, deal, serviceAuth, statePath, service, now, newGrantId, newSecretHex, issuerId: input.counterpart_id, key: 'cp_short', state: cur })
  if (!short.ok) {
    await updateState(statePath, { ...short.state, short_status: 'failed', updated_at: iso(now()) })
    return { ...out, status: short.status === 'ambiguous' ? 'ambiguous_write' : 'failed', grant: 'cp_short', grant_id: short.grantId, reason: short.reason }
  }
  await replacePrivateJson(phase2Path, { ...phase2, grant_short_id: short.grantId, grant_short_expires_at: short.expiresAt }, 'phase2.json')
  await updateState(statePath, { ...short.state, short_status: 'issued', updated_at: iso(now()) })
  return { ...out, status: 'ok', grants: { cp_short: short.grantId }, cp_short_expires_at: short.expiresAt, readback_verified: true }
}

/**
 * Run owner-delegate-agent.mjs with nothing but PATH, HOME, its own channel dir
 * and its non-secret User-Agent marker (sent on its read, append and replay).
 */
export function spawnOwnerAgent({ ownerDir, userAgent, env = process.env }) {
  if (typeof env.PATH !== 'string' || typeof env.HOME !== 'string') throw new ClientError('PATH and HOME are required')
  if (!/^trustflow-r13-owner-agent\/[0-9a-f]{32}$/.test(userAgent ?? '')) throw new ClientError('owner agent marker is required')
  // The agent's report lines go to stderr, so stdout stays one JSON line.
  const r = spawnSync(process.execPath, [OWNER_AGENT], {
    env: { PATH: env.PATH, HOME: env.HOME, TF_CHANNEL_DIR: ownerDir, TF_USER_AGENT: userAgent }, stdio: ['ignore', 2, 2], timeout: 300_000,
  })
  return { status: r.status, signal: r.signal ?? null }
}

/** The single v5 performance.asserted event of `grantId` on the deal, from an owner read. */
export function ownerAssertedEvent(res, { contractId, grantId }) {
  if (res?.status !== 200 || !Array.isArray(res.json?.events)) return { ok: false, reason: `owner_read_${httpLabel(res?.status)}` }
  const hits = res.json.events.filter(e => e && e.type === 'performance.asserted' && e.hash_version === 5
    && e.issuer_kind === 'owner_account' && e.credential_id === grantId && e.contract_id === contractId)
  if (hits.length !== 1 || !UUID.test(hits[0].id ?? '')) return { ok: false, reason: hits.length ? 'asserted_event_ambiguous' : 'asserted_event_missing' }
  return { ok: true, eventId: hits[0].id }
}

/** The authoritative owner read, carrying this step's User-Agent marker for the log audit. */
const markedOwnerRead = ({ pub, grant, contractId, userAgent }) =>
  delegatedRequest({ fn: 'delegated-owner-read', pub, grantHeader: grant, body: { contract_id: contractId }, extra: [['User-Agent', userAgent]] })

/**
 * Stage `run-owner-delegate` (Row 6): the owner agent in a minimal environment,
 * then an authoritative read under G_owner requiring exactly one v5
 * performance.asserted event of that grant; writes owner/owner-correlation.json.
 */
export async function runOwnerDelegate({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  runAgent = spawnOwnerAgent, readOwner = markedOwnerRead,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  const corrPath = path.join(dirs.owner, 'owner-correlation.json')
  assertAbsent(corrPath, 'owner/owner-correlation.json')
  const statePath = path.join(dirs.admin, 'fixture-state.json')
  const { state, deal } = readRunRecords(dirs, input)
  if (state.pre_accept_status !== 'issued' || state.grants?.owner?.status !== 'issued') throw new ClientError('owner_grant_not_issued')
  if ((state.owner_run_status ?? 'not_started') !== 'not_started') {
    throw new ClientError(`owner_run_already_${safeReason(state.owner_run_status, 'attempted')}_refusing_repeat`)
  }
  const cfg = readAgentConfig(dirs.owner)
  const { grant, grantId } = readGrantFile(path.join(dirs.owner, 'grant'), { envName: 'owner/grant' })
  if (cfg.grant_id !== grantId || grantId !== state.grants.owner.grant_id || cfg.contract_id !== deal.contract_id || cfg.run !== input.run) {
    throw new ClientError('owner channel mismatch')
  }
  await claimStage(dirs.admin, 'run-owner-delegate', now())
  const out = { stage: 'run_owner_delegate', project_ref: projectRef, run: input.run, contract_id: deal.contract_id, grant_id: grantId }
  const startedAt = iso(now())
  let cur = await updateState(statePath, { ...state, owner_run_status: 'pending', updated_at: startedAt })
  const fail = async reason => {
    cur = await updateState(statePath, { ...cur, owner_run_status: 'failed', owner_run_error: reason, updated_at: iso(now()) })
    return { ...out, status: 'failed', reason }
  }

  const agentUserAgent = makeUserAgent('owner-agent')
  const child = runAgent({ ownerDir: dirs.owner, userAgent: agentUserAgent, env })
  if (child?.status !== 0) return fail(child?.signal ? 'owner_agent_killed' : 'owner_agent_failed')
  let res
  const userAgent = makeUserAgent('owner')
  try { res = await readOwner({ pub: cfg.publishable_key, grant, contractId: deal.contract_id, userAgent }) } catch { return fail('owner_read_network_or_timeout') }
  const found = ownerAssertedEvent(res, { contractId: deal.contract_id, grantId })
  if (!found.ok) return fail(found.reason)
  const finishedAt = iso(now())
  await writeCredentialFile(corrPath, { run: input.run, contract_id: deal.contract_id, grant_id: grantId, started_at: startedAt,
    finished_at: finishedAt, event_id: found.eventId, user_agent: userAgent, agent_user_agent: agentUserAgent,
    routes: ['delegated-owner-read', 'log-event'] }, { noClobber: true })
  await updateState(statePath, { ...cur, owner_run_status: 'done', owner_event_id: found.eventId, updated_at: finishedAt })
  return { ...out, status: 'ok', event_id: found.eventId }
}

/** The columns make-receipt.mjs reads, including the v5 authority pair. */
export const RECEIPT_COLUMNS = [
  'id', 'type', 'contract_id', 'actor_id', 'payload', 'dod_hash', 'created_at', 'event_hash', 'prev_event_hash', 'hash_version',
  'payload_hash', 'agreement_hash', 'idempotency_key', 'tsa_token', 'credential_id', 'issuer_kind',
].join(',')

/**
 * Stage `export-owner-receipt`: the owner's receipt (as make-receipt.mjs builds
 * it) through an ephemeral session, then OD-4 A: reissue-guest-access must
 * answer 409 counterpart_account_bound. owner-auth.private.json is deleted in `finally`.
 */
export async function runExportOwnerReceipt({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  getOwnerSession, owner = defaultOwner, disposeOwnerAuth = disposeOwnerAuthFile, buildReceipt = null,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  let disposed = null
  const disposeOnce = () => { if (disposed === null) disposed = disposeOwnerAuth(dirs.admin); return disposed }
  try {
    const receiptPath = path.join(dirs.admin, 'owner-receipt-final.json')
    const corrPath = path.join(dirs.admin, 'export-correlation.json')
    assertAbsent(receiptPath, 'owner_receipt')
    assertAbsent(corrPath, 'export_correlation')
    const statePath = path.join(dirs.admin, 'fixture-state.json')
    const { state, deal } = readRunRecords(dirs, input)
    if (state.export_status !== 'not_started') throw new ClientError(`export_already_${safeReason(state.export_status, 'attempted')}_refusing_repeat`)
    await claimStage(dirs.admin, 'export-owner-receipt', now())
    const startedAt = iso(now())
    let cur = await updateState(statePath, { ...state, export_status: 'pending', updated_at: startedAt })
    const out = { stage: 'export_owner_receipt', project_ref: projectRef, run: input.run, contract_id: deal.contract_id }
    const done = async (status, reason, extra = {}) => {
      const d = disposeOnce()
      cur = await updateState(statePath, { ...cur, export_status: status === 'ok' ? 'done' : 'failed', ...(reason ? { export_error: reason } : {}), updated_at: iso(now()) })
      return { ...out, status, ...extra, ...(reason ? { reason } : {}), owner_auth_disposed: d }
    }

    let session
    try { session = await getOwnerSession() } catch { return done('failed', 'owner_session_failed') }
    if (!session?.token || !UUID.test(session.userId ?? '') || !session.apiKey) return done('failed', 'invalid_owner_session')
    if (session.userId !== input.approved_earner_user_id) return done('failed', 'earner_identity_mismatch')
    const call = q => owner.rest({ ownerToken: session.token, apiKey: session.apiKey, query: q })

    let contract
    let events
    try {
      const c = await call(`contracts?id=eq.${deal.contract_id}&select=*`)
      contract = c?.status === 200 && Array.isArray(c.body) && c.body.length === 1 ? c.body[0] : null
      if (!contract || contract.id !== deal.contract_id) return done('failed', 'contract_unreadable')
      events = await fetchAllEvents(call, deal.contract_id, RECEIPT_COLUMNS)
    } catch {
      return done('failed', 'owner_read_failed')
    }
    if (!events.rows.length || !events.read.tail_complete) return done('failed', 'events_incomplete')
    const build = buildReceipt ?? (await import('../lib/receiptV2.mjs')).buildReceiptV2
    const receipt = await build({ contract, rows: events.rows, read: events.read,
      source: { project_ref: projectRef, api: E2E_ORIGIN, issued_for_role: 'owner' } })
    await writeCredentialFile(receiptPath, receipt, { noClobber: true })
    const acts = Array.isArray(receipt?.acts) ? receipt.acts.length : null

    let re
    const userAgent = makeUserAgent('export')
    try { re = await owner.reissue({ ownerToken: session.token, apiKey: session.apiKey, contractId: deal.contract_id, userAgent }) } catch {
      return done('failed', 'reissue_check_network_or_timeout', { acts })
    }
    const refused = re?.status === 409 && re?.error === 'counterpart_account_bound'
    // The request was sent whatever it answered, so its window is recorded either way.
    await writeCredentialFile(corrPath, { run: input.run, contract_id: deal.contract_id, started_at: startedAt, finished_at: iso(now()),
      reissue_status: Number.isInteger(re?.status) ? re.status : null, user_agent: userAgent, routes: ['reissue-guest-access'] }, { noClobber: true })
    return done(refused ? 'ok' : 'failed', refused ? null : 'reissue_not_refused_as_bound',
      { acts, reissue_status: Number.isInteger(re?.status) ? re.status : null, reissue_error: word(re?.error) })
  } finally {
    disposeOnce()
  }
}

/** The Row 9 post-revoke probes: each must be exactly 403 delegation_refused. */
export function postRevokeProbes({ run, contractId }) {
  const append = (type, key) => ({ fn: 'log-event', body: { type, contract_id: contractId, payload: { note: `r13 post-revoke probe ${run}` }, idempotency_key: key } })
  return {
    cp_post: [
      { name: 'cp_post_counterpart_read', fn: 'delegated-counterpart-read', body: { contract_id: contractId } },
      { name: 'cp_post_append_fresh', ...append('performance.accepted', `r13-${run}-revoked-acc`) },
      { name: 'cp_post_append_prior_key', ...append('performance.accepted', `r13-${run}-acc`) },
    ],
    owner: [
      { name: 'owner_read', fn: 'delegated-owner-read', body: { contract_id: contractId } },
      { name: 'owner_append_fresh', ...append('performance.asserted', `r13-${run}-revoked-owner`) },
    ],
  }
}

/** The card's Group B (flag-off) probes: synthetic grant, each exactly 503 with its route's word. */
export const GROUP_B_PROBES = Object.freeze([
  { fn: 'delegated-counterpart-read', body: { contract_id: FAKE_ID }, error: 'delegated_counterpart_read_unavailable' },
  { fn: 'log-event', body: { type: 'performance.accepted', contract_id: FAKE_ID, payload: {} }, error: 'delegated_append_unavailable' },
  { fn: 'delegated-owner-read', body: { contract_id: FAKE_ID }, error: 'delegated_read_unavailable' },
  { fn: 'delegated-counterpart-accept', body: { invite_token: FAKE_ID, shown_terms_version: 2, shown_terms_digest: '0'.repeat(64) }, error: 'delegated_accept_unavailable' },
])

const isRevoked = g => typeof g?.revoked_at === 'string' && Number.isFinite(Date.parse(g.revoked_at))

/**
 * Stage `revoke-all` (Row 9 step 1 and every containment): list every grant on
 * the run's contract from entry_agent_credentials (service_role), revoke each
 * live one through the reviewed RPC (each attempted independently), re-list,
 * and succeed only when (a) every grant listed before is listed again with a
 * revoked_at, (b) every listed grant is revoked, and (c) every grant this run
 * ever recorded locally is listed and revoked, except one the server
 * definitively refused. A pending or ambiguous mint that is not listed is
 * UNRESOLVED (it may still land), never success. On success the revocation
 * evidence is recorded in fixture-state.json for `probe-revoked`. Grants on any
 * other contract are never touched. No probes here: it is safe to re-run.
 */
export async function runRevokeAll({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(),
  getServiceRoleKey, service = defaultService,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  const statePath = path.join(dirs.admin, 'fixture-state.json')
  const { state, deal } = readRunRecords(dirs, input)
  const contractId = deal.contract_id
  const startedAt = iso(now())
  const serviceAuth = await getServiceRoleKey()
  checkServiceAuth(serviceAuth)
  const out = { stage: 'revoke_all', project_ref: projectRef, run: input.run, contract_id: contractId }

  const list = async () => {
    let r
    try { r = await service.listContractGrants({ serviceAuth, contractId }) } catch { return { ok: false, reason: 'list_network_or_timeout' } }
    if (r?.status !== 200 || !Array.isArray(r.body)) return { ok: false, reason: `list_${httpLabel(r?.status)}` }
    if (r.body.length > REVOKE_LIST_LIMIT) return { ok: false, reason: 'list_over_limit' }
    const rows = r.body
    if (rows.some(g => !g || !UUID.test(g.id ?? '') || g.contract_id !== contractId || !UUID.test(g.issuer_id ?? ''))) {
      return { ok: false, reason: 'list_row_invalid' }
    }
    return { ok: true, rows }
  }

  const before = await list()
  if (!before.ok) return { ...out, status: 'failed', reason: before.reason }
  const revokeErrors = []
  for (const g of before.rows.filter(g => !isRevoked(g))) {
    let r
    try { r = await service.revokeGrant({ serviceAuth, contractId, grantId: g.id, issuerId: g.issuer_id }) } catch { r = null }
    if (!(r?.status === 200 && r.body?.status === 'revoked')) revokeErrors.push(g.id)
  }
  const after = await list()
  if (!after.ok) return { ...out, status: 'failed', reason: `reverify_${after.reason}`, revoke_errors: revokeErrors }

  const byId = new Map(after.rows.map(g => [g.id, g]))
  const live = after.rows.filter(g => !isRevoked(g)).map(g => g.id)
  const vanished = before.rows.filter(g => !isRevoked(byId.get(g.id))).map(g => g.id).filter(id => !live.includes(id))
  const unresolved = Object.entries(state.grants ?? {})
    .filter(([, g]) => UUID.test(g?.grant_id ?? '') && !(g.status === 'refused' && !byId.has(g.grant_id)) && !isRevoked(byId.get(g.grant_id)))
    .map(([key]) => key)
  const reasons = [
    ...(live.length ? ['grants_still_live'] : []), ...(revokeErrors.length ? ['revoke_rpc_failed'] : []),
    ...(vanished.length ? ['revocation_evidence_missing'] : []), ...(unresolved.length ? ['local_grant_unresolved'] : []),
  ]
  const revocation = {
    run_grants_total: after.rows.length, run_grants_live: live.length, grant_ids: after.rows.map(g => g.id),
    live_grant_ids: live, revoke_errors: revokeErrors, revocation_evidence_missing: vanished, unresolved_local_grants: unresolved,
  }
  if (reasons.length) return { ...out, status: reasons.includes('local_grant_unresolved') && reasons.length === 1 ? 'unresolved' : 'failed', reason: reasons.join(','), ...revocation }
  await updateState(statePath, { ...state, revocation: { started_at: startedAt, verified_at: iso(now()),
    grants: Object.fromEntries(after.rows.map(g => [g.id, g.revoked_at])) }, updated_at: iso(now()) })
  return { ...out, status: 'ok', ...revocation }
}

function publishableKeyOf(dirs) {
  return readAcceptConfig(dirs['cp-accept']).publishable_key
}

/**
 * Stage `probe-revoked` (Row 9 step 3, publishable key and revoked grants only,
 * no service key): requires revoke-all's recorded evidence that exactly the four
 * run grants are revoked, then runs every post-revoke probe with this step's
 * User-Agent marker. revoke-correlation.json is written only when all five
 * probes ran and each was 403 delegation_refused. Runs once.
 */
export async function runProbeRevoked({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(), probe = delegatedRequest,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  const corrPath = path.join(dirs.admin, 'revoke-correlation.json')
  assertAbsent(corrPath, 'revoke_correlation')
  const { state, deal } = readRunRecords(dirs, input)
  const keysOf = ['cp_accept', 'owner', 'cp_post', 'cp_short']
  const runIds = keysOf.map(k => (state.grants?.[k]?.status === 'issued' ? state.grants[k].grant_id : null))
  if (!runIds.every(id => UUID.test(id ?? ''))) throw new ClientError('run_grants_not_all_issued')
  const rev = state.revocation?.grants
  if (!rev || typeof rev !== 'object' || Object.keys(rev).length !== 4 || !runIds.every(id => isRevoked({ revoked_at: rev[id] }))) {
    throw new ClientError('revocation_not_verified_for_all_run_grants')
  }
  const held = {
    cp_post: readGrantFile(path.join(dirs['cp-post'], 'grant-post'), { envName: 'cp-post/grant-post' }),
    owner: readGrantFile(path.join(dirs.owner, 'grant'), { envName: 'owner/grant' }),
  }
  if (held.cp_post.grantId !== state.grants.cp_post.grant_id || held.owner.grantId !== state.grants.owner.grant_id) throw new ClientError('probe_grant_mismatch')
  const pub = publishableKeyOf(dirs)
  await claimStage(dirs.admin, 'probe-revoked', now())

  const userAgent = makeUserAgent('revoke')
  const startedAt = iso(now())
  const plan = postRevokeProbes({ run: input.run, contractId: deal.contract_id })
  const probes = {}
  for (const who of ['cp_post', 'owner']) {
    for (const p of plan[who]) {
      let r
      try { r = await probe({ fn: p.fn, pub, grantHeader: held[who].grant, body: p.body, extra: [['User-Agent', userAgent]] }) } catch { r = null }
      probes[p.name] = Number.isInteger(r?.status) ? `${r.status} ${word(r.error)}` : 'no_response'
    }
  }
  const out = { stage: 'probe_revoked', project_ref: projectRef, run: input.run, contract_id: deal.contract_id, probes }
  if (!Object.values(probes).every(v => v === '403 delegation_refused')) return { ...out, status: 'failed', reason: 'post_revoke_probe_not_refused' }
  await writeCredentialFile(corrPath, { run: input.run, contract_id: deal.contract_id, grant_ids: runIds, started_at: startedAt,
    finished_at: iso(now()), revocation_verified_at: state.revocation.verified_at, probe_statuses: 403, user_agent: userAgent,
    routes: ['delegated-counterpart-read', 'log-event', 'delegated-owner-read'] }, { noClobber: true })
  return { ...out, status: 'ok' }
}

/**
 * Stage `teardown-probes` (Row 10 step 4, after the flags are unset and the
 * gate closed): the card's four Group B probes with the synthetic grant and
 * this step's User-Agent marker; each must be 503 with its route's word.
 * teardown-correlation.json (bound to this run and contract) is written only
 * when all four pass. Runs once.
 */
export async function runTeardownProbes({
  dir, env = process.env, repoRoot = REPO_ROOT, supabaseUrl = E2E_ORIGIN, now = () => Date.now(), probe = delegatedRequest,
} = {}) {
  const { projectRef, dirs, input } = setup({ dir, env, repoRoot, supabaseUrl })
  const corrPath = path.join(dirs.admin, 'teardown-correlation.json')
  assertAbsent(corrPath, 'teardown_correlation')
  const { deal } = readRunRecords(dirs, input)
  const pub = publishableKeyOf(dirs)
  await claimStage(dirs.admin, 'teardown-probes', now())
  const userAgent = makeUserAgent('teardown')
  const startedAt = iso(now())
  const probes = {}
  for (const p of GROUP_B_PROBES) {
    let r
    try { r = await probe({ fn: p.fn, pub, grantHeader: FAKE_GRANT, body: p.body, extra: [['User-Agent', userAgent]] }) } catch { r = null }
    probes[p.fn] = Number.isInteger(r?.status) ? `${r.status} ${word(r.error)}` : 'no_response'
  }
  const out = { stage: 'teardown_probes', project_ref: projectRef, run: input.run, contract_id: deal.contract_id, probes }
  if (!GROUP_B_PROBES.every(p => probes[p.fn] === `503 ${p.error}`)) return { ...out, status: 'failed', reason: 'flag_off_probe_not_503' }
  await writeCredentialFile(corrPath, { run: input.run, contract_id: deal.contract_id, started_at: startedAt, finished_at: iso(now()),
    probe_statuses: 503, user_agent: userAgent, routes: GROUP_B_PROBES.map(p => p.fn) }, { noClobber: true })
  return { ...out, status: 'ok' }
}

async function main() {
  let stage = null
  try {
    stage = parseCliArgs(process.argv.slice(2))
    assertStep3bEnvironment({ env: process.env })
    installPinnedFetch()
    const dir = process.env.TF_CHANNEL_DIR
    const getPublishableKey = () => readPublishableKey(E2E_ORIGIN)
    const ownerSession = () => ephemeralOwnerSession({ dir: resolveRunDirs(dir).admin, getPublishableKey })
    const getServiceRoleKey = () => readE2EServiceRoleKey()
    const run = {
      'create-deal': () => runCreateDeal({ dir, getOwnerSession: ownerSession }),
      'mint-pre-accept': () => runMintPreAccept({ dir, getPublishableKey, getServiceRoleKey }),
      'mint-post-accept': () => runMintPostAccept({ dir, getPublishableKey, getServiceRoleKey }),
      'mint-short': () => runMintShort({ dir, getServiceRoleKey }),
      'run-owner-delegate': () => runOwnerDelegate({ dir }),
      'export-owner-receipt': () => runExportOwnerReceipt({ dir, getOwnerSession: ownerSession }),
      'revoke-all': () => runRevokeAll({ dir, getServiceRoleKey }),
      'probe-revoked': () => runProbeRevoked({ dir }),
      'teardown-probes': () => runTeardownProbes({ dir }),
    }
    const result = await run[stage]()
    console.log(JSON.stringify(result))
    if (result.status !== 'ok') process.exit(1)
  } catch (err) {
    console.log(JSON.stringify({ status: 'failed', stage: stage ?? 'unknown', reason: err instanceof ClientError ? err.message : 'unexpected_error' }))
    process.exit(1)
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
if (isMain) main()
