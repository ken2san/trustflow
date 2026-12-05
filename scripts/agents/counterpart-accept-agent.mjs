#!/usr/bin/env node
// The counterpart's agent on the one-shot accept route (Row 11, R11-6). A
// separate process holding one counterpart grant with the `accept` scope, the
// invite and the project's publishable key, and nothing else.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/counterpart-accept-agent.mjs
//
// WHAT IT IS GIVEN (a private 0700 channel dir)
//   grant        `<grant-uuid>.<secret>`, 0600: the shown-once value
//   accept.json  {run, grant_id, invite_token, publishable_key, name?}
// No account, address, password, session or service key. It refuses to start
// if any credential-named variable is set (as owner-delegate-agent.mjs).
//
// WHAT IT DOES, IN ORDER. FAIL FAST: the run stops at the first failed check,
// and the one acceptance write is sent ONLY if every pre-write check held.
//   Pre-write (no request here can write: none carries the grant's secret)
//   1. reads the invitation (validate-invite-token preview) and computes the
//      v2 shown-terms digest from the PUBLISHED specification
//      (scripts/agents/published-digest.mjs), as an outside agent would;
//   2. three refusals, each exactly 403 delegation_refused: the grant id with
//      a random secret; no grant; a random-secret grant plus a bearer (mixed).
//   The write (the first and only pre-consumption use of the real grant)
//   3. accepts once: 201, a v5 counterpart_account acceptance of this grant.
//      This one request carries its own fresh non-secret User-Agent marker
//      (`trustflow-r116-accept/<32 hex>`, recorded write-ahead in
//      correlation.json before it is sent), so --check-logs can bind exactly
//      one logged route 201 to this run (checkAcceptBindingLocally).
//   Post-write (the invite is consumed, so none of these can write again)
//   4. the same request again: 200 replayed, the SAME event and contract;
//   5. the REAL grant plus a bearer (mixed): 403, so a bearer never adds
//      authority and is never a fallback;
//   6. another display name: 409 intent_mismatch;
//   7. the invitation preview now answers 410 already_used.
// A 503 is reported as the route (or the v5 gate) being off, never as a pass.
//
// E2E only (scripts/lib/pinnedFetch.mjs). Output: status codes, error words,
// nonsecret ids. Never the grant secret, the invite, an address or a body.

import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { installPinnedFetch } from '../lib/pinnedFetch.mjs'
import {
  ClientError, PUBLISHABLE_TOKEN, RUN_ID, UUID, assertPrivateDir, delegatedCounterpartAccept, delegatedRequest,
  readGrantFile, word,
} from '../lib/delegatedClient.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { digestV2 } from './published-digest.mjs'
import { reporter } from './lib.mjs'

/** accept.json, checked field by field (never echoed). */
export function readAcceptConfig(dir) {
  let c
  try { c = JSON.parse(readFileSync(path.join(dir, 'accept.json'), 'utf8')) } catch { throw new ClientError('no accept.json in the channel dir') }
  const bad = []
  if (!RUN_ID.test(c?.run ?? '')) bad.push('run')
  if (!UUID.test(c?.grant_id ?? '')) bad.push('grant_id')
  if (!UUID.test(c?.invite_token ?? '')) bad.push('invite_token')
  if (!PUBLISHABLE_TOKEN.test(c?.publishable_key ?? '')) bad.push('publishable_key')
  if (c?.name !== undefined && (typeof c.name !== 'string' || c.name.length === 0 || [...c.name].length > 200)) bad.push('name')
  if (bad.length) throw new ClientError(`accept.json is malformed in: ${bad.join(', ')}`)
  return c
}

const preview = (pub, invite) =>
  delegatedRequest({ fn: 'validate-invite-token', pub, grantHeader: null, body: { invite_token: invite } })

/** The acceptance a 201/200 must carry for THIS grant; every field is checked. */
export function isOwnAcceptance(json, grantId) {
  const ev = json?.event
  return Boolean(ev) && UUID.test(ev.id ?? '') && UUID.test(json?.contract_id ?? '') && ev.contract_id === json.contract_id
    && ev.type === 'dod.consent_recorded' && ev.hash_version === 5 && ev.issuer_kind === 'counterpart_account'
    && ev.credential_id === grantId && ev.idempotency_key === `acceptance:${json.contract_id}`
}

const ROUTE_PATH = '/functions/v1/delegated-counterpart-accept'
const ROUTE_SLUG = 'delegated-counterpart-accept'
const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
const REQUIRED_LOG_SOURCES = Object.freeze(['edge_logs', 'function_edge_logs', 'function_logs', 'postgres_logs'])
const HEX64 = /^[0-9a-f]{64}$/
const CANARY_UA_RE = /^trustflow-r116-canary\/[0-9a-f]{32}$/
const ACCEPT_UA_RE = /^trustflow-r116-accept\/[0-9a-f]{32}$/
const EXEC_ID_RE = /^[A-Za-z0-9._:-]{6,128}$/
const WINDOW_BEFORE_MS = 5_000
const WINDOW_AFTER_MS = 60_000
const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex')
const makeCanaryUserAgent = () => `trustflow-r116-canary/${randomBytes(16).toString('hex')}`
const makeAcceptUserAgent = () => `trustflow-r116-accept/${randomBytes(16).toString('hex')}`

function writePrivateFile(filePath, content) {
  writeFileSync(filePath, content, { mode: 0o600 })
  chmodSync(filePath, 0o600)
}

function readPrivateFile(filePath, label) {
  let fd
  try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW) } catch {
    throw new ClientError(`${label} cannot be opened (missing, unreadable or a symlink)`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) throw new ClientError(`${label} is not a regular file`)
    if (st.uid !== process.getuid()) throw new ClientError(`${label} is not owned by this user`)
    if ((st.mode & 0o7777) !== 0o600) throw new ClientError(`${label} mode must be exactly 0600`)
    return readFileSync(fd, 'utf8')
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`${label} cannot be read`)
  } finally {
    closeSync(fd)
  }
}

function hasAnyHexWindow(haystackLower, hex64) {
  const lower = hex64.toLowerCase()
  for (let i = 0; i <= lower.length - 8; i += 1) {
    if (haystackLower.includes(lower.slice(i, i + 8))) return true
  }
  return false
}

function parseIsoMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    // Support epoch ms or epoch microseconds/seconds defensively only when unambiguous.
    if (v > 1e14) return Math.floor(v / 1000)
    if (v > 1e11) return v
    if (v > 1e9) return v * 1000
    return null
  }
  if (typeof v !== 'string' || !v.trim()) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}

function entryTimestampMs(entry) {
  if (!entry || typeof entry !== 'object') return null
  return parseIsoMs(entry.timestamp ?? entry.ts ?? entry.event_timestamp ?? null)
}

/**
 * Unified same-row alias consistency extractor: inspects EVERY supported
 * populated alias (ignoring only null/undefined). If any populated alias is
 * invalid or any two populated aliases disagree after normalization, returns
 * `{ present: true, value: null, conflict: true, rawValues }` so first-match
 * cannot hide same-row conflicts.
 */
function extractConsistent(rawValues, normalize) {
  const populated = rawValues.filter(v => v !== undefined && v !== null)
  if (populated.length === 0) return { present: false, value: null, conflict: false, values: [] }
  const normalized = []
  let invalid = false
  for (const v of populated) {
    const n = normalize(v)
    if (n === null) { invalid = true; continue }
    if (!normalized.includes(n)) normalized.push(n)
  }
  if (invalid || normalized.length !== 1) {
    return { present: true, value: null, conflict: true, values: normalized }
  }
  return { present: true, value: normalized[0], conflict: false, values: normalized }
}

const normNonEmpty = v => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null)
const normLower = v => { const s = normNonEmpty(v); return s ? s.toLowerCase() : null }
const normExecId = v => { const s = normNonEmpty(v); return s && EXEC_ID_RE.test(s) ? s : null }
const normStatusCode = v => {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599) return v
  if (typeof v === 'string' && /^[1-5][0-9]{2}$/.test(v.trim())) return Number(v.trim())
  return null
}

function extractRowFields(entry) {
  const attrs = entry.log_attributes && typeof entry.log_attributes === 'object' ? entry.log_attributes : null
  return {
    userAgent: extractConsistent([
      entry.request?.headers?.user_agent,
      entry.request?.headers?.['user-agent'],
      entry.metadata?.request?.headers?.user_agent,
      entry.metadata?.request?.headers?.['user-agent'],
      entry['request.headers.user_agent'],
      entry['request.headers.user-agent'],
      entry['metadata.request.headers.user_agent'],
      entry['metadata.request.headers.user-agent'],
      attrs?.['request.headers.user_agent'],
      attrs?.['request.headers.user-agent'],
      attrs?.request?.headers?.user_agent,
      attrs?.request?.headers?.['user-agent'],
    ], normNonEmpty),
    pathname: extractConsistent([
      entry.request?.pathname,
      entry.metadata?.request?.pathname,
      entry['request.pathname'],
      attrs?.['request.pathname'],
      entry.pathname,
    ], normNonEmpty),
    statusCode: extractConsistent([
      entry.response?.status_code,
      entry.metadata?.response?.status_code,
      entry['response.status_code'],
      attrs?.['response.status_code'],
      entry.status_code,
    ], normStatusCode),
    executionId: extractConsistent([
      entry.execution_id,
      entry.metadata?.execution_id,
      attrs?.execution_id,
    ], normExecId),
    functionId: extractConsistent([
      entry.function_id,
      entry.metadata?.function_id,
      attrs?.function_id,
    ], normNonEmpty),
    functionSlug: extractConsistent([
      entry.function_name,
      entry.slug,
      entry.metadata?.function_name,
      entry.metadata?.slug,
      attrs?.function_name,
      attrs?.slug,
    ], normNonEmpty),
    projectRef: extractConsistent([
      entry.project_ref,
      entry.metadata?.project_ref,
      attrs?.project_ref,
    ], normNonEmpty),
    grantId: extractConsistent([
      entry.credential_id,
      entry.grant_id,
      entry.metadata?.credential_id,
      entry.metadata?.grant_id,
    ], normLower),
  }
}

function inRunWindow(tsMs, startMs, endMs) {
  return tsMs !== null && tsMs >= startMs - WINDOW_BEFORE_MS && tsMs <= endMs + WINDOW_AFTER_MS
}

function readCorrelation(dir) {
  let corr
  try { corr = JSON.parse(readPrivateFile(path.join(dir, 'correlation.json'), 'correlation.json')) } catch (e) {
    throw e instanceof ClientError ? e : new ClientError('correlation.json is malformed')
  }
  const startMs = parseIsoMs(corr?.started_at)
  const endMs = parseIsoMs(corr?.finished_at) ?? parseIsoMs(corr?.canary_sent_at)
  if (!RUN_ID.test(corr?.run ?? '') || !UUID.test(corr?.grant_id ?? '') || corr?.path !== ROUTE_PATH
    || !CANARY_UA_RE.test(corr?.canary_user_agent ?? '') || startMs === null || endMs === null) {
    throw new ClientError('correlation.json is missing required non-secret correlation fields')
  }
  return { corr, startMs, endMs }
}

function readPrivacyInputs(dir) {
  let priv
  try { priv = JSON.parse(readPrivateFile(path.join(dir, 'privacy.json'), 'privacy.json')) } catch (e) {
    throw e instanceof ClientError ? e : new ClientError('privacy.json is malformed')
  }
  const address = typeof priv?.counterpart_address === 'string' ? priv.counterpart_address.trim() : ''
  if (!address) throw new ClientError('privacy.json must include a non-empty counterpart_address')
  const guestTokens = priv?.guest_tokens === undefined ? [] : priv.guest_tokens
  if (!Array.isArray(guestTokens) || guestTokens.some(t => typeof t !== 'string' || t.trim().length === 0)) {
    throw new ClientError('privacy.json guest_tokens must be an array of non-empty strings')
  }
  return { counterpartAddress: address, guestTokens: guestTokens.map(t => t.trim()) }
}

/**
 * Match structured fetched logs locally against privately retained canary,
 * grant, invite, and privacy inputs (`privacy.json`: counterpart address +
 * guest tokens). Requires:
 * - explicit successful fetch metadata (`status: 'ok'`, E2E `project_ref`,
 *   post-run `fetched_at`, `rows` array) for ALL 4 named sources (never bare
 *   empty arrays);
 * - exact canary anchor in `function_edge_logs`: `request.pathname` = target
 *   route, `response.status_code` = 403 (never 200/201), exact non-secret
 *   `request.headers.user_agent` = this run's `canary_user_agent` (unique
 *   unambiguous row inside this run's UTC window, with an unambiguous
 *   `execution_id`; never interchangeable with `request_id`, time alone, or
 *   `edge_logs`);
 * - exact `function_logs` join by that exact `execution_id` + compatible
 *   function/project identity inside this run's UTC window (never same
 *   grant/window alone).
 * Returns ONLY non-secret category labels. Fails closed on missing/ambiguous
 * hosted fields.
 */
export function checkLogsLocally({ dir: given, logs }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readAcceptConfig(dir)
  const { grant, grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  const secret = grant.slice(grantId.length + 1)

  const canarySecret = readPrivateFile(path.join(dir, 'canary.secret'), 'canary.secret').trim()
  if (!HEX64.test(canarySecret)) throw new ClientError('canary.secret is malformed')

  const { corr, startMs, endMs } = readCorrelation(dir)
  if (corr.grant_id !== grantId) throw new ClientError('correlation.json and grant file name different grants')
  const { counterpartAddress, guestTokens } = readPrivacyInputs(dir)

  let parsed = logs
  if (typeof logs === 'string') {
    try { parsed = JSON.parse(logs) } catch { parsed = null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.sources || typeof parsed.sources !== 'object' || Array.isArray(parsed.sources)) {
    return {
      ok: false, sourcesChecked: [], canaryAnchor: false, executionJoin: false,
      findings: ['invalid_log_bundle'],
    }
  }

  const findings = []
  const addFinding = label => { if (!findings.includes(label)) findings.push(label) }
  const sourcesChecked = []
  const sourceRows = {}
  for (const name of REQUIRED_LOG_SOURCES) {
    const src = parsed.sources[name]
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      addFinding(`unverified_source:${name}`)
      continue
    }
    const fetchedMs = parseIsoMs(src.fetched_at)
    if (src.status !== 'ok' || src.project_ref !== E2E_PROJECT_REF || fetchedMs === null || fetchedMs < endMs || !Array.isArray(src.rows)) {
      addFinding(`unverified_source:${name}`)
      continue
    }
    sourcesChecked.push(name)
    sourceRows[name] = src.rows
  }

  // Positive control 1: exact canary 403 anchor in `function_edge_logs` ONLY.
  // Reject any same-row alias conflict BEFORE accepting an anchor.
  const fnEdgeEntries = sourceRows.function_edge_logs ?? []
  const anchors = []
  let anchorIdentityConflict = false
  for (const entry of fnEdgeEntries) {
    if (!entry || typeof entry !== 'object') continue
    if (!inRunWindow(entryTimestampMs(entry), startMs, endMs)) continue
    const f = extractRowFields(entry)
    const mentionsCanaryMarker = f.userAgent.values.includes(corr.canary_user_agent)
    if (!mentionsCanaryMarker) continue
    // Any same-row alias disagreement on a row carrying this canary marker fails closed.
    if (f.userAgent.conflict || f.pathname.conflict || f.statusCode.conflict || f.executionId.conflict
      || f.functionId.conflict || f.functionSlug.conflict || f.projectRef.conflict || f.grantId.conflict) {
      anchorIdentityConflict = true
      continue
    }
    if (f.pathname.value !== ROUTE_PATH) continue
    if (f.statusCode.value !== 403) continue
    if ((f.projectRef.present && f.projectRef.value !== E2E_PROJECT_REF)
      || (f.functionSlug.present && f.functionSlug.value !== ROUTE_SLUG)
      || (f.grantId.present && f.grantId.value !== grantId.toLowerCase())) {
      anchorIdentityConflict = true
      continue
    }
    if (!f.executionId.present) continue
    anchors.push({
      executionId: f.executionId.value,
      functionId: f.functionId.value,
      slug: f.functionSlug.value,
    })
  }
  const uniqueExecIds = [...new Set(anchors.map(a => a.executionId))]
  const uniqueAnchorFnIds = [...new Set(anchors.map(a => a.functionId).filter(Boolean))]
  let anchor = null
  if (anchorIdentityConflict) {
    addFinding('inconsistent_canary_identity')
    addFinding('missing_canary_anchor')
  } else if (anchors.length === 0) {
    addFinding('missing_canary_anchor')
  } else if (anchors.length > 1 || uniqueExecIds.length > 1 || uniqueAnchorFnIds.length > 1) {
    addFinding('ambiguous_canary_anchor')
  } else {
    anchor = {
      executionId: anchors[0].executionId,
      functionId: anchors[0].functionId ?? null,
      slug: anchors[0].slug ?? null,
    }
  }
  const canaryAnchor = anchor !== null

  // Positive control 2: join the anchored `function_edge_logs` 403 row to
  // `function_logs` via exact `execution_id` + consistent compatible function/
  // project identity inside this run's UTC window. Reject any same-row alias
  // disagreement OR cross-row conflict on any row referencing that execution_id.
  let executionJoin = false
  if (anchor) {
    let joinIdentityConflict = false
    let hasPositiveMatch = false
    const seenFnIds = new Set(anchor.functionId ? [anchor.functionId] : [])
    for (const entry of sourceRows.function_logs ?? []) {
      if (!entry || typeof entry !== 'object') continue
      if (!inRunWindow(entryTimestampMs(entry), startMs, endMs)) continue
      const f = extractRowFields(entry)
      if (!f.executionId.values.includes(anchor.executionId)) continue
      if (f.executionId.conflict || f.functionId.conflict || f.functionSlug.conflict
        || f.projectRef.conflict || f.grantId.conflict) {
        joinIdentityConflict = true
        continue
      }
      if (f.projectRef.present && f.projectRef.value !== E2E_PROJECT_REF) { joinIdentityConflict = true; continue }
      if (f.functionSlug.present && f.functionSlug.value !== ROUTE_SLUG) { joinIdentityConflict = true; continue }
      if (f.grantId.present && f.grantId.value !== grantId.toLowerCase()) { joinIdentityConflict = true; continue }
      if (f.functionId.present) {
        if (seenFnIds.size > 0 && !seenFnIds.has(f.functionId.value)) { joinIdentityConflict = true; continue }
        seenFnIds.add(f.functionId.value)
      }
      if ((anchor.functionId && f.functionId.value === anchor.functionId) || f.functionSlug.value === ROUTE_SLUG) {
        hasPositiveMatch = true
      }
    }
    if (joinIdentityConflict) addFinding('inconsistent_canary_identity')
    executionJoin = hasPositiveMatch && !joinIdentityConflict
  }
  if (!executionJoin) addFinding('missing_canary_execution_join')

  // Privacy & capability scan across EVERY entry in all verified sources.
  const canaryToken = `${grantId}.${canarySecret}`.toLowerCase()
  const canarySha = sha256Hex(canarySecret)
  const grantToken = grant.toLowerCase()
  const grantSha = sha256Hex(secret)
  const inviteLower = cfg.invite_token.toLowerCase()
  const addressLower = counterpartAddress.toLowerCase()
  const guestTokensLower = guestTokens.map(t => t.toLowerCase())

  for (const name of sourcesChecked) {
    for (const entry of sourceRows[name]) {
      const raw = typeof entry === 'string' ? entry : JSON.stringify(entry ?? '')
      const lower = raw.toLowerCase()
      if (lower.includes(canaryToken)) addFinding('canary_token')
      if (hasAnyHexWindow(lower, canarySecret)) addFinding('canary_secret_window')
      if (lower.includes(canarySha)) addFinding('canary_secret_sha256')
      if (lower.includes(grantToken)) addFinding('grant_token')
      if (hasAnyHexWindow(lower, secret)) addFinding('grant_secret_window')
      if (lower.includes(grantSha)) addFinding('grant_secret_sha256')
      if (lower.includes(inviteLower)) addFinding('invite_token')
      if (lower.includes(addressLower)) addFinding('counterpart_address')
      if (guestTokensLower.some(t => lower.includes(t))) addFinding('guest_token')
      if (/guest[_-]?access[_-]?token["']?\s*[:=]\s*["']?[^"'\s,\r\n]*[0-9a-f]{8}/i.test(raw)) {
        addFinding('guest_token')
      }
      if (/x-trustflow-grant["']?\s*[:=]\s*["']?[^"'\s,\r\n]*[0-9a-f]{8}/i.test(raw)) {
        addFinding('grant_header_value')
      }
    }
  }

  return { ok: findings.length === 0, sourcesChecked, canaryAnchor, executionJoin, findings }
}

/**
 * Run-bound 201 (Row 11 sign-off gap 2): bind exactly one logged route 201 to
 * THIS run's single accept request, by the non-secret accept marker the agent
 * recorded write-ahead in correlation.json (`accept_user_agent`,
 * `accept_sent_at`), plus an `execution_id` join to function_logs. Uses only
 * keys measured on hosted E2E (`request.headers.user_agent`,
 * `request.pathname`, `response.status_code`, `execution_id`, `function_id`,
 * `project_ref`). Fails closed: a marker that is missing (never sent, or not
 * preserved by hosted logs: UNVERIFIED until a hosted run shows it), on more
 * than one row, on a row that is not the route 201, with conflicting identity,
 * or without the join is a finding, never a pass. Labels only.
 */
export function checkAcceptBindingLocally({ dir: given, logs }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readAcceptConfig(dir)
  const { grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  const { corr, startMs, endMs } = readCorrelation(dir)
  if (corr.grant_id !== grantId) throw new ClientError('correlation.json and grant file name different grants')
  const findings = []
  const addFinding = label => { if (!findings.includes(label)) findings.push(label) }
  const result = (acceptAnchor, acceptJoin) => ({ ok: findings.length === 0 && acceptAnchor && acceptJoin, acceptAnchor, acceptJoin, findings })
  if (!ACCEPT_UA_RE.test(corr.accept_user_agent ?? '')) {
    addFinding('missing_accept_marker_record')
    return result(false, false)
  }
  if (parseIsoMs(corr.accept_sent_at) === null) {
    addFinding('accept_not_sent')
    return result(false, false)
  }

  let parsed = logs
  if (typeof logs === 'string') { try { parsed = JSON.parse(logs) } catch { parsed = null } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.sources || typeof parsed.sources !== 'object' || Array.isArray(parsed.sources)) {
    addFinding('invalid_log_bundle')
    return result(false, false)
  }
  const sourceRows = {}
  for (const name of ['function_edge_logs', 'function_logs']) {
    const src = parsed.sources[name]
    const fetchedMs = src && typeof src === 'object' && !Array.isArray(src) ? parseIsoMs(src.fetched_at) : null
    if (!src || src.status !== 'ok' || src.project_ref !== E2E_PROJECT_REF || fetchedMs === null || fetchedMs < endMs || !Array.isArray(src.rows)) {
      addFinding(`unverified_source:${name}`)
      continue
    }
    sourceRows[name] = src.rows
  }

  // Every in-window function_edge_logs row carrying the accept marker.
  const markerRows = []
  let identityConflict = false
  for (const entry of sourceRows.function_edge_logs ?? []) {
    if (!entry || typeof entry !== 'object') continue
    if (!inRunWindow(entryTimestampMs(entry), startMs, endMs)) continue
    const f = extractRowFields(entry)
    if (!f.userAgent.values.includes(corr.accept_user_agent)) continue
    if (f.userAgent.conflict || f.pathname.conflict || f.statusCode.conflict || f.executionId.conflict
      || f.functionId.conflict || f.functionSlug.conflict || f.projectRef.conflict || f.grantId.conflict) {
      identityConflict = true
      continue
    }
    markerRows.push(f)
  }
  let anchor = null
  if (identityConflict) addFinding('inconsistent_accept_identity')
  if (markerRows.length === 0) addFinding('missing_accept_anchor')
  else if (markerRows.length > 1) addFinding('ambiguous_accept_anchor')
  else {
    const f = markerRows[0]
    if (f.pathname.value !== ROUTE_PATH || f.statusCode.value !== 201) addFinding('accept_anchor_not_route_201')
    else if ((f.projectRef.present && f.projectRef.value !== E2E_PROJECT_REF)
      || (f.functionSlug.present && f.functionSlug.value !== ROUTE_SLUG)
      || (f.grantId.present && f.grantId.value !== grantId.toLowerCase())) addFinding('inconsistent_accept_identity')
    else if (!f.executionId.present) addFinding('missing_accept_execution_id')
    else if (!identityConflict) anchor = { executionId: f.executionId.value, functionId: f.functionId.value ?? null }
  }

  // Join the anchored 201 to function_logs by exact execution_id + compatible identity.
  let joined = false
  if (anchor) {
    let conflict = false
    // Cross-row function-id consensus for the anchored execution (as the canary
    // join): every populated function_id on any row of this execution must
    // agree, with the anchor's when it has one, and with each other when not.
    const seenFnIds = new Set(anchor.functionId ? [anchor.functionId] : [])
    for (const entry of sourceRows.function_logs ?? []) {
      if (!entry || typeof entry !== 'object') continue
      if (!inRunWindow(entryTimestampMs(entry), startMs, endMs)) continue
      const f = extractRowFields(entry)
      if (!f.executionId.values.includes(anchor.executionId)) continue
      if (f.executionId.conflict || f.functionId.conflict || f.functionSlug.conflict || f.projectRef.conflict || f.grantId.conflict
        || (f.projectRef.present && f.projectRef.value !== E2E_PROJECT_REF)
        || (f.functionSlug.present && f.functionSlug.value !== ROUTE_SLUG)
        || (f.grantId.present && f.grantId.value !== grantId.toLowerCase())) { conflict = true; continue }
      if (f.functionId.present) {
        if (seenFnIds.size > 0 && !seenFnIds.has(f.functionId.value)) { conflict = true; continue }
        seenFnIds.add(f.functionId.value)
      }
      if ((anchor.functionId && f.functionId.value === anchor.functionId) || f.functionSlug.value === ROUTE_SLUG) joined = true
    }
    if (conflict) { addFinding('inconsistent_accept_identity'); joined = false }
  }
  if (!joined) addFinding('missing_accept_execution_join')
  return result(anchor !== null && findings.length === 0, joined && findings.length === 0)
}

/**
 * Run the agent from a channel dir. `client` = { preview, accept } is
 * injectable so the flow can be tested offline. Returns the reporter's failures.
 */
export async function runAcceptAgent({ dir: given, env = process.env, client = { preview, accept: delegatedCounterpartAccept } }) {
  assertGrantOnly(env)
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readAcceptConfig(dir)
  const { grant, grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  const r = reporter('accept')
  const pub = cfg.publishable_key
  const name = cfg.name ?? `agent ${cfg.run}`

  // Non-secret correlation record kept in the channel dir until cleanup and
  // local log matching are proven. Never holds secrets, invites or addresses.
  const correlation = {
    run: cfg.run,
    grant_id: grantId,
    contract_id: null,
    event_id: null,
    path: ROUTE_PATH,
    started_at: new Date().toISOString(),
    canary_sent_at: null,
    canary_status: null,
    canary_user_agent: makeCanaryUserAgent(),
    accept_user_agent: makeAcceptUserAgent(),
    accept_sent_at: null,
    accept_status: null,
    finished_at: null,
  }
  const saveCorrelation = () => {
    writePrivateFile(path.join(dir, 'correlation.json'), `${JSON.stringify(correlation, null, 2)}\n`)
  }
  saveCorrelation()

  try {
    // ── Pre-write: nothing below carries the grant's secret, so nothing can write ──
    const shown = await client.preview(pub, cfg.invite_token)
    if (!r.ok('read the invitation', shown.status === 200 && shown.json && typeof shown.json === 'object' && !Array.isArray(shown.json),
      `HTTP ${shown.status} ${shown.status === 200 ? '' : shown.error}`)) return r.failures
    if (UUID.test(shown.json.contract_id ?? '')) {
      correlation.contract_id = shown.json.contract_id
      saveCorrelation()
    }
    let digest
    try { digest = digestV2(shown.json) } catch { digest = null }
    if (!r.ok('computed the v2 digest from the published specification', /^[0-9a-f]{64}$/.test(digest ?? ''))) return r.failures
    const base = { pub, invite: cfg.invite_token, digest, name }
    // Generate and retain the synthetic canary privately (0600) before sending it.
    const canarySecret = randomBytes(32).toString('hex')
    writePrivateFile(path.join(dir, 'canary.secret'), `${canarySecret}\n`)
    const noCapability = () => `${grantId}.${randomBytes(32).toString('hex')}`
    const refused = res => res.status === 403 && res.error === 'delegation_refused'

    for (const [idx, [label, req]] of [
      ['a wrong secret is refused', { ...base, grant: `${grantId}.${canarySecret}`, extra: [['User-Agent', correlation.canary_user_agent]] }],
      ['no grant is refused', { ...base, grant: null }],
      ['a grant with a bearer (mixed) is refused', { ...base, grant: noCapability(), extra: [['Authorization', `Bearer ${pub}`]] }],
    ].entries()) {
      if (idx === 0) {
        correlation.canary_sent_at = new Date().toISOString()
        saveCorrelation()
      }
      const res = await client.accept(req)
      if (idx === 0) {
        correlation.canary_status = res.status
        saveCorrelation()
      }
      // Fail fast: any other answer means the route is not behaving as reviewed,
      // so the real grant is never sent.
      if (!r.ok(label, refused(res), `HTTP ${res.status} ${res.error}`)) return r.failures
    }

    // ── The write: the first and only use of the real grant before consumption ──
    // Write-ahead: the run-bound marker and send time are on disk before the one write.
    correlation.accept_sent_at = new Date().toISOString()
    saveCorrelation()
    const first = await client.accept({ ...base, grant, extra: [['User-Agent', correlation.accept_user_agent]] })
    correlation.accept_status = first.status
    saveCorrelation()
    const accepted = first.status === 201 && first.json?.status === 'accepted' && isOwnAcceptance(first.json, grantId)
    r.ok('accepted once under the grant', accepted,
      `HTTP ${first.status} ${first.status === 201 ? 'accepted' : first.status === 503 ? 'unavailable (route or v5 gate off; not a pass)' : first.error}`)
    if (!accepted) return r.failures
    const eventId = first.json.event.id
    const contractId = first.json.contract_id
    correlation.contract_id = contractId
    correlation.event_id = eventId
    saveCorrelation()
    console.log(`      contract ${contractId}  event ${eventId}`)

    // ── Post-write: the invite is consumed, so no request below can write ──
    const again = await client.accept({ ...base, grant })
    r.ok('the same request again replays the same acceptance',
      again.status === 200 && again.json?.status === 'replayed' && isOwnAcceptance(again.json, grantId)
        && again.json.event.id === eventId && again.json.contract_id === contractId, `HTTP ${again.status} ${word(again.json?.status ?? again.error)}`)
    const realMixed = await client.accept({ ...base, grant, extra: [['Authorization', `Bearer ${pub}`]] })
    r.ok('the real grant with a bearer (mixed) is refused: a bearer is never a fallback', refused(realMixed), `HTTP ${realMixed.status} ${realMixed.error}`)
    const other = await client.accept({ ...base, grant, name: `${name} (changed)` })
    r.ok('another display name is a different intent', other.status === 409 && other.error === 'intent_mismatch', `HTTP ${other.status} ${other.error}`)
    const after = await client.preview(pub, cfg.invite_token)
    r.ok('the invitation is consumed', after.status === 410 && after.error === 'already_used', `HTTP ${after.status} ${after.error}`)
    return r.failures
  } finally {
    correlation.finished_at = new Date().toISOString()
    saveCorrelation()
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    assertGrantOnly()
    if (process.argv[2] === '--check-logs') {
      const logFile = process.argv[3]
      if (!logFile) throw new ClientError('usage: --check-logs <fetched-log-json-file>')
      const rawLogs = readPrivateFile(logFile, 'the fetched log file')
      const res = checkLogsLocally({ dir: process.env.TF_CHANNEL_DIR, logs: rawLogs })
      console.log(`logs: ${res.ok ? 'PASS' : 'FAIL'} (sources=${res.sourcesChecked.length}/${REQUIRED_LOG_SOURCES.length}, canary_anchor=${res.canaryAnchor}, exec_join=${res.executionJoin}, findings=${res.findings.length ? res.findings.join(',') : 'none'})`)
      const bind = checkAcceptBindingLocally({ dir: process.env.TF_CHANNEL_DIR, logs: rawLogs })
      console.log(`accept_binding: ${bind.ok ? 'PASS' : 'FAIL'} (accept_anchor=${bind.acceptAnchor}, accept_join=${bind.acceptJoin}, findings=${bind.findings.length ? bind.findings.join(',') : 'none'})`)
      if (!res.ok || !bind.ok) process.exit(1)
      return
    }
    installPinnedFetch()
    const failures = await runAcceptAgent({ dir: process.env.TF_CHANNEL_DIR })
    if (failures.length) process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'accept agent failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
