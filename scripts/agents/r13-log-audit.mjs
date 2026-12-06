#!/usr/bin/env node
// Row 13 (Phase 2 AI2AI bot E2E) 4-source log privacy audit, per
// .ada/r13-hosted-runbook.md "Build Needed Before Run" #3. Kenji runs it;
// workers never do, because it needs his Supabase Management API token.
//
//   set +x && env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR="$RUN_DIR" \
//     node scripts/agents/r13-log-audit.mjs --keychain
//   ... --op-ref '<op:// reference>'   # token from 1Password instead
//   ... --window                       # print the window only; no credential, no network
//
// It extends the reviewed Row 11 modules rather than copying them:
//   accept-log-fetch.mjs   credential readers, quiet-runtime refusal, and the
//                          per-source rows + count(*) fetch (captures are
//                          published only when complete and credential-free);
//   accept-log-intake.mjs  capture → bundle assembly and timestamp normalization;
//   accept-log-audit.mjs   provenance checks and the decoded-string privacy scan.
//
// THE WINDOW comes from all 7 non-secret correlation files of the run, and the
// audit refuses to start if any is missing or inconsistent:
//   cp-accept/correlation.json      Row 4  (counterpart-accept-agent.mjs)
//   owner/owner-correlation.json    Row 6  (r13-fixture-helper run-owner-delegate)
//   cp-post/r13-7a-correlation.json Row 7a (counterpart-phase2-agent.mjs)
//   cp-post/r13-7b-correlation.json Row 7b (counterpart-phase2-agent.mjs --short-expiry)
//   admin/export-correlation.json   Row 8  (r13-fixture-helper export-owner-receipt)
//   admin/revoke-correlation.json   Row 9  (r13-fixture-helper probe-revoked)
//   admin/teardown-correlation.json Row 10 (r13-fixture-helper teardown-probes)
// It is [min started_at, max finished_at], rounded outward to whole seconds;
// the fetch is refused before max finished_at + INGEST_LAG_MS. All files must
// name the same run and contract, every row must finish, rows must start in
// sequence order, the grant ids must chain (G_cp_accept, G_owner, G_cp_post,
// G_cp_short; revoke-correlation names exactly those four) and the four event
// ids must be distinct.
//
// THE CHECKS, fail closed, category labels only:
//   provenance  edge_logs, function_edge_logs, function_logs, postgres_logs
//               all present, status ok, E2E ref, truncated=false, window
//               covered, fetched after the ingest lag;
//   correlation every hosted step sent its own User-Agent marker, recorded in
//               its correlation file (MARKED_STEPS). In function_edge_logs,
//               the structured user-agent field must carry each marker on
//               EXACTLY the step's expected (route, status) rows, all inside
//               that step's own window (+/- STEP_SKEW_MS), each with an
//               execution id. Hosted function_logs carry no per-request key
//               (execution_id names an isolate shared by many requests;
//               their request_id is the isolate's boot request), so refusals
//               are joined per ISOLATE: for each execution_id and refusal
//               kind (JOIN_REQUIRED, the 403s), the number of 403 edge rows
//               must EQUAL the number of structured refusal records of that
//               route's handler, each naming the run's contract (or none on
//               accept) and a run grant or none. Every function_logs line,
//               attached to an isolate or not, must name no other contract,
//               grant or any other identity (any contract/credential/grant/
//               issuer/account/user/counterpart key); a line in an isolate
//               must come from its function; a refusal record with no usable
//               execution id fails. Unmarked edge rows must be exactly the
//               reused Row 4 agent's known requests (ROW4_UNMARKED_PROFILE:
//               route, status, method, Authorization presence; User-Agent
//               exactly `node`) inside the Row 4 window, and every edge
//               request_id must be distinct; anything else fails. No row is joined to a single function log line:
//               2xx/409/410/503 rows are `unverifiable`, counted, never
//               counted as joined;
//   privacy     no captured row in any source holds any of the four grant
//               tokens, an 8-hex window of any grant secret, sha256 of any
//               secret (= its secret_hash), the Row 4 canary secret, the
//               invite or sha256(invite), the counterpart address, any other
//               email address, a guest_access_token value, or an
//               x-trustflow-grant header value, raw or URL-decoded.
// Output: one summary line; never a row, value or token.

import path from 'node:path'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, RUN_ID, UUID, assertPrivateDir, readGrantFile } from '../lib/delegatedClient.mjs'
import { INGEST_LAG_MS, REQUIRED_LOG_SOURCES, checkProvenance, decodedForms, hasHexWindow, readableStrings, rowFields } from './accept-log-audit.mjs'
import { assertQuietRuntime, fetchSources, readCredential, readKeychainCredential } from './accept-log-fetch.mjs'
import { BUNDLE_FILE, MAX_TOTAL_BYTES, MAX_WINDOW_MS, assembleBundle } from './accept-log-intake.mjs'

export const ACTOR_DIRS = Object.freeze(['admin', 'cp-accept', 'owner', 'cp-post'])
export const CORRELATIONS = Object.freeze([
  ['cp_accept', 'cp-accept', 'correlation.json'],
  ['owner', 'owner', 'owner-correlation.json'],
  ['phase2a', 'cp-post', 'r13-7a-correlation.json'],
  ['phase2b', 'cp-post', 'r13-7b-correlation.json'],
  ['export', 'admin', 'export-correlation.json'],
  ['revoke', 'admin', 'revoke-correlation.json'],
  ['teardown', 'admin', 'teardown-correlation.json'],
])
/**
 * Each step's User-Agent marker must appear in function_edge_logs on EXACTLY
 * these (route, status) rows, inside that step's own window: the requests the
 * step's script sends, each with a fixed expected outcome. `field` names the
 * marker in the step's correlation file.
 */
export const MARKED_STEPS = Object.freeze([
  { step: 'cp_accept', field: 'canary_user_agent', re: /^trustflow-r116-canary\/[0-9a-f]{32}$/, expect: { 'delegated-counterpart-accept 403': 1 } },
  { step: 'cp_accept', field: 'accept_user_agent', re: /^trustflow-r116-accept\/[0-9a-f]{32}$/, expect: { 'delegated-counterpart-accept 201': 1 } },
  { step: 'owner', field: 'agent_user_agent', re: /^trustflow-r13-owner-agent\/[0-9a-f]{32}$/, expect: {
    'delegated-owner-read 200': 1, 'log-event 201': 1, 'log-event 200': 1 } },
  { step: 'owner', field: 'user_agent', re: /^trustflow-r13-owner\/[0-9a-f]{32}$/, expect: { 'delegated-owner-read 200': 1 } },
  { step: 'phase2a', field: 'canary_user_agent', re: /^trustflow-r13-7a\/[0-9a-f]{32}$/, expect: {
    'delegated-counterpart-read 403': 2, 'delegated-counterpart-read 200': 1, 'log-event 403': 3, 'log-event 201': 1, 'log-event 200': 1, 'log-event 409': 1 } },
  { step: 'phase2b', field: 'user_agent', re: /^trustflow-r13-7b\/[0-9a-f]{32}$/, expect: {
    'log-event 201': 1, 'log-event 200': 1, 'delegated-counterpart-read 200': 1, 'delegated-counterpart-read 403': 1, 'log-event 403': 2 } },
  { step: 'export', field: 'user_agent', re: /^trustflow-r13-export\/[0-9a-f]{32}$/, expect: { 'reissue-guest-access 409': 1 } },
  { step: 'revoke', field: 'user_agent', re: /^trustflow-r13-revoke\/[0-9a-f]{32}$/, expect: {
    'delegated-counterpart-read 403': 1, 'log-event 403': 3, 'delegated-owner-read 403': 1 } },
  { step: 'teardown', field: 'user_agent', re: /^trustflow-r13-teardown\/[0-9a-f]{32}$/, expect: {
    'delegated-counterpart-read 503': 1, 'log-event 503': 1, 'delegated-owner-read 503': 1, 'delegated-counterpart-accept 503': 1 } },
])
/**
 * (route, status) pairs whose handler always writes a function log line in the
 * request's isolate, keyed by the field that line carries: every 403
 * delegation_refused answer goes through the route's refuse(), which logs
 * contract_id and credential_id (delegated-counterpart-read via
 * _shared/delegatedCounterpartReadHandler.ts, log-event via log-event/index.ts
 * and _shared/delegatedCounterpartAppendHandler.ts, delegated-owner-read and
 * delegated-counterpart-accept in their index.ts). Joined per isolate (see
 * bindAnchors): a missing, extra or invalid refusal record fails the audit.
 * 2xx/409/410/503 answers log nothing by design.
 */
export const JOIN_REQUIRED = Object.freeze({
  'delegated-counterpart-read 403': 'delegated_counterpart_read_refusal',
  'log-event 403': 'delegated_refusal',
  'delegated-owner-read 403': 'delegated_read_refusal',
  'delegated-counterpart-accept 403': 'delegated_accept_refusal',
})
/** The handler route that writes each refusal kind. */
const REFUSAL_ROUTE = Object.freeze(Object.fromEntries(Object.entries(JOIN_REQUIRED).map(([k, f]) => [f, k.split(' ')[0]])))
/**
 * The reused Row 4 agent (counterpart-accept-agent.mjs, pinned) marks only its
 * canary and its accept. Its other requests carry the default Node User-Agent:
 * the invitation preview (200), "no grant is refused" (403), "a grant with a
 * bearer (mixed) is refused" (403), the same-request replay (200), "the real
 * grant with a bearer (mixed) is refused" (403), "another display name is a
 * different intent" (409) and the consumed-invite preview (410). Unmarked
 * function_edge_logs rows must be exactly this multiset, inside the Row 4 step
 * window; any other unmarked row fails the audit.
 */
export const ROW4_UNMARKED = Object.freeze({
  'validate-invite-token 200': 1, 'delegated-counterpart-accept 403': 3, 'delegated-counterpart-accept 200': 1,
  'delegated-counterpart-accept 409': 1, 'validate-invite-token 410': 1,
})
/**
 * The same requests as exact per-request profiles (route, status, method, and
 * whether an Authorization credential was presented): the two "mixed" checks
 * send a bearer, nothing else does. Each must also carry the default Node
 * User-Agent exactly and its own distinct edge request_id.
 */
export const ROW4_UNMARKED_PROFILE = Object.freeze({
  'validate-invite-token 200 POST auth=no': 1, 'validate-invite-token 410 POST auth=no': 1,
  'delegated-counterpart-accept 403 POST auth=no': 1, 'delegated-counterpart-accept 403 POST auth=yes': 2,
  'delegated-counterpart-accept 200 POST auth=no': 1, 'delegated-counterpart-accept 409 POST auth=no': 1,
})
const ROW4_USER_AGENT = 'node'
const ROW4_UNMARKED_LABEL = 'cp_accept_unmarked'
/** The fake grant id (and contract id) the teardown probes send (r13-fixture-helper FAKE_GRANT); never a run grant. */
export const SYNTHETIC_TEARDOWN_GRANT = '00000000-0000-4000-8000-000000000000'
/** Clock skew allowed between this machine and the platform when placing a row in its step window. */
export const STEP_SKEW_MS = 5_000
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const EXEC_ID_RE = /^[A-Za-z0-9._:-]{6,128}$/
const HEX64 = /^[0-9a-f]{64}$/
const EMAIL_IN_TEXT = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,63}/i
const MAX_JSON = 65_536
const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex')
const zonedMs = v => (typeof v === 'string' && ZONED.test(v) ? Date.parse(v) : NaN)

/** A 0600 regular file owned by this user, no symlink, no blocking, at most maxBytes. */
function readPrivate(file, label, maxBytes = MAX_JSON) {
  let fd
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch {
    throw new ClientError(`missing:${label}`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new ClientError(`unsafe_file:${label}`)
    const buf = Buffer.alloc(maxBytes + 1)
    let n = 0
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null)
      if (got === 0) break
      n += got
      if (n > maxBytes) throw new ClientError(`oversized:${label}`)
    }
    return buf.subarray(0, n).toString('utf8')
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`unreadable:${label}`)
  } finally {
    closeSync(fd)
  }
}

function readPrivateObject(file, label, maxBytes) {
  let v
  try { v = JSON.parse(readPrivate(file, label, maxBytes)) } catch (e) { throw e instanceof ClientError ? e : new ClientError(`malformed:${label}`) }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ClientError(`malformed:${label}`)
  return v
}

/** The run dir and its four 0700 actor subdirs. */
export function runDirs(given) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dirs = { root: assertPrivateDir(given) }
  for (const d of ACTOR_DIRS) dirs[d] = assertPrivateDir(path.join(dirs.root, d))
  return dirs
}

/**
 * All 7 correlation files, validated and cross-checked. Returns
 * { run, contractId, grants, eventIds, markers, window } or throws a label.
 */
export function readCorrelations(dirs) {
  const c = {}
  for (const [key, dir, file] of CORRELATIONS) c[key] = readPrivateObject(path.join(dirs[dir], file), `${dir}/${file}`)
  const bad = []
  const run = c.cp_accept.run
  const contractId = c.cp_accept.contract_id
  if (typeof run !== 'string' || !RUN_ID.test(run) || !run.startsWith('r13-')) bad.push('cp_accept.run')
  if (!UUID.test(contractId ?? '')) bad.push('cp_accept.contract_id')
  for (const [key] of CORRELATIONS) {
    const x = c[key]
    if (x.run !== run) bad.push(`${key}.run`)
    if (x.contract_id !== contractId) bad.push(`${key}.contract_id`)
    const s = zonedMs(x.started_at)
    const f = zonedMs(x.finished_at)
    if (!Number.isFinite(s) || !Number.isFinite(f) || f < s) bad.push(`${key}.times`)
  }
  const ids = v => Array.isArray(v) && v.every(x => UUID.test(x ?? ''))
  const grants = {
    cp_accept: c.cp_accept.grant_id, owner: c.owner.grant_id,
    cp_post: ids(c.phase2a.grant_ids) && c.phase2a.grant_ids.length === 2 ? c.phase2a.grant_ids[1] : null,
    cp_short: ids(c.phase2b.grant_ids) && c.phase2b.grant_ids.length === 2 ? c.phase2b.grant_ids[1] : null,
  }
  if (!Object.values(grants).every(g => UUID.test(g ?? '')) || new Set(Object.values(grants)).size !== 4) bad.push('grant_ids')
  if (c.phase2a.grant_ids?.[0] !== grants.cp_accept) bad.push('phase2a.grant_ids')
  if (c.phase2b.grant_ids?.[0] !== grants.cp_post) bad.push('phase2b.grant_ids')
  if (!ids(c.revoke.grant_ids) || c.revoke.grant_ids.length !== 4 || !Object.values(grants).every(g => c.revoke.grant_ids.includes(g))) bad.push('revoke.grant_ids')
  const eventIds = ['cp_accept', 'owner', 'phase2a', 'phase2b'].map(k => c[k].event_id)
  if (!eventIds.every(e => UUID.test(e ?? '')) || new Set(eventIds).size !== 4) bad.push('event_ids')
  if (c.cp_accept.path !== '/functions/v1/delegated-counterpart-accept' || c.cp_accept.accept_status !== 201) bad.push('cp_accept.accept')
  for (const m of MARKED_STEPS) if (!m.re.test(c[m.step][m.field] ?? '')) bad.push(`${m.step}.${m.field}`)
  if (c.export.reissue_status !== 409) bad.push('export.reissue_status')
  if (c.revoke.probe_statuses !== 403) bad.push('revoke.probe_statuses')
  if (c.teardown.probe_statuses !== 503) bad.push('teardown.probe_statuses')
  if (bad.length) throw new ClientError(`correlation_invalid:${bad.join(',')}`)

  const markers = MARKED_STEPS.map(m => ({ ...m, marker: c[m.step][m.field],
    fromMs: zonedMs(c[m.step].started_at) - STEP_SKEW_MS, toMs: zonedMs(c[m.step].finished_at) + STEP_SKEW_MS }))
  if (new Set(markers.map(m => m.marker)).size !== markers.length) throw new ClientError('correlation_invalid:duplicate_markers')
  const starts = CORRELATIONS.map(([k]) => zonedMs(c[k].started_at))
  if (starts.some((s, i) => i > 0 && s < starts[i - 1])) throw new ClientError('correlation_out_of_order')
  const fromMs = Math.floor(Math.min(...starts) / 1000) * 1000
  const toMs = Math.ceil(Math.max(...CORRELATIONS.map(([k]) => zonedMs(c[k].finished_at))) / 1000) * 1000
  if (toMs - fromMs > MAX_WINDOW_MS) throw new ClientError('window_longer_than_24h')
  return {
    run, contractId, grants, eventIds, markers,
    window: { fromMs, toMs, earliestFetchMs: toMs + INGEST_LAG_MS },
  }
}

/**
 * The exact values that must not appear in any log row, built from the run's
 * own private files: the four grants (checked against the correlation ids),
 * the Row 4 canary secret, the invite and the counterpart address.
 */
export function readNeedles(dirs, corr) {
  const grantFiles = [['cp_accept', dirs['cp-accept'], 'grant'], ['owner', dirs.owner, 'grant'],
    ['cp_post', dirs['cp-post'], 'grant-post'], ['cp_short', dirs['cp-post'], 'grant-short']]
  const secrets = []
  const exact = []
  for (const [key, dir, file] of grantFiles) {
    const { grant, grantId } = readGrantFile(path.join(dir, file), { envName: `${key} grant file` })
    if (grantId !== corr.grants[key]) throw new ClientError(`grant_mismatch:${key}`)
    const secret = grant.slice(grantId.length + 1)
    secrets.push(secret)
    exact.push(['grant_token', grant.toLowerCase()], ['grant_secret_sha256', sha256Hex(secret)])
  }
  const canary = readPrivate(path.join(dirs['cp-accept'], 'canary.secret'), 'cp-accept/canary.secret').trim()
  if (!HEX64.test(canary)) throw new ClientError('malformed:cp-accept/canary.secret')
  secrets.push(canary)
  exact.push(['canary_secret_sha256', sha256Hex(canary)])
  const accept = readPrivateObject(path.join(dirs['cp-accept'], 'accept.json'), 'cp-accept/accept.json')
  if (!UUID.test(accept.invite_token ?? '') || accept.grant_id !== corr.grants.cp_accept) throw new ClientError('malformed:cp-accept/accept.json')
  exact.push(['invite_token', accept.invite_token.toLowerCase()], ['invite_sha256', sha256Hex(accept.invite_token)])
  const input = readPrivateObject(path.join(dirs.admin, 'fixture-input.json'), 'admin/fixture-input.json')
  const address = typeof input.invited_hirer_email === 'string' ? input.invited_hirer_email.trim().toLowerCase() : ''
  if (!EMAIL_IN_TEXT.test(address) || input.run !== corr.run) throw new ClientError('malformed:admin/fixture-input.json')
  exact.push(['counterpart_address', address])
  return { exact, secrets }
}

const tsMs = e => (e && typeof e === 'object' ? zonedMs(e.timestamp) : NaN)

/**
 * Audit a parsed bundle against the run's correlation and needles. Returns
 * { ok, sourcesChecked, runCorrelated, joins, anchors, findings }; labels and
 * counts only. runCorrelated: 'none' (any anchor, join or unmarked finding),
 * 'partial' (every marker bound and every isolate's refusals balanced, but
 * some rows can have no function log: unverifiable), 'full' (no such rows).
 */
export function auditR13Logs({ logs, corr, needles, nowMs = Date.now() }) {
  const findings = []
  const add = l => { if (!findings.includes(l)) findings.push(l) }
  const { valid, sourcesChecked, rows } = checkProvenance({ logs, winFrom: corr.window.fromMs, winTo: corr.window.toMs, nowMs, add })
  if (!valid) return { ok: false, sourcesChecked, runCorrelated: 'none', joins: null, anchors: {}, findings }

  const scan = raw => {
    const lower = raw.toLowerCase()
    for (const [label, needle] of needles.exact) if (lower.includes(needle)) add(label)
    if (needles.secrets.some(s => hasHexWindow(lower, s))) add('secret_window')
    if (EMAIL_IN_TEXT.test(raw)) add('email_address')
    if (/guest[_-]?access[_-]?token["']?\s*[:=]\s*["']?[^"'\s,&\r\n]*[0-9a-f]{8}/i.test(raw)) add('guest_token')
    if (/x-trustflow-grant["']?\s*[:=]\s*["']?[^"'\s,&\r\n]*[0-9a-f]{8}/i.test(raw)) add('grant_header_value')
  }
  for (const name of sourcesChecked) {
    for (const e of rows[name]) {
      scan(typeof e === 'string' ? e : JSON.stringify(e ?? ''))
      for (const text of readableStrings(e, add)) scan(text)
    }
  }

  const anchors = bindAnchors({ rows, sourcesChecked, corr, add })
  const legs = Object.values(anchors)
  const joins = {
    rows: legs.reduce((n, a) => n + a.rows, 0),
    joined: legs.reduce((n, a) => n + a.joined, 0),
    required: legs.reduce((n, a) => n + a.required, 0),
    unverifiable: legs.reduce((n, a) => n + a.unverifiable, 0),
  }
  const runCorrelated = findings.some(f => /^(anchor_|join_|unmarked_)/.test(f)) ? 'none' : joins.unverifiable ? 'partial' : 'full'
  return { ok: findings.length === 0 && sourcesChecked.length === REQUIRED_LOG_SOURCES.length, sourcesChecked, runCorrelated, joins, anchors, findings }
}

/** Every populated alias of one field must agree; else the field is a conflict. */
function consistent(values) {
  const set = new Set()
  for (const v of values) {
    if (v === undefined || v === null || v === '') continue
    const t = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : null
    if (!t) return { value: null, conflict: true }
    set.add(t)
  }
  return set.size > 1 ? { value: null, conflict: true } : { value: set.size ? [...set][0] : null, conflict: false }
}

/** The User-Agent of a function_edge_logs row, under the aliases the Row 11 harness measured. */
function userAgentOf(e) {
  const a = e.log_attributes && typeof e.log_attributes === 'object' ? e.log_attributes : null
  return consistent([e.request?.headers?.user_agent, e.request?.headers?.['user-agent'], e.metadata?.request?.headers?.user_agent,
    e.metadata?.request?.headers?.['user-agent'], e['request.headers.user_agent'], e['request.headers.user-agent'],
    a?.['request.headers.user_agent'], a?.['request.headers.user-agent'], a?.request?.headers?.user_agent, a?.request?.headers?.['user-agent']])
}

const ROUTE_RE = /^\/functions\/v1\/([a-z][a-z-]{0,62})$/
// Identity-bearing names: any key (or key path) naming one of these words.
const IDENTITY_WORD = /contract|credential|grant|issuer|account|user|counterpart|actor|owner|earner|hirer|subject/i
const UUID_ONLY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// Any quoted key (dots, digits, dashes included) with a UUID value, in text
// and in JSON nested inside a string (escaped quotes).
const KEYED_UUID = /\\*"([^"\\]{1,256})\\*"\s*:\s*\\*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi
const MAX_IDENTITY_DEPTH = 16

/**
 * Every (key path, UUID) pair under an identity-bearing name in one row, found
 * three ways, so no field shape escapes: (1) a walk of the parsed row at any
 * depth, keyed by the full dotted path, so dotted keys (`request.sb.…`), keys
 * with digits and `{ user: { id } }` nesting are all named; (2) the same walk,
 * at the same path, over every JSON object or array in a string value or in
 * any of its decoded forms (the privacy scan's decodedForms: URL-decoded,
 * '+' as space, nested rounds), whole or embedded; (3) a text scan
 * of the serialized row and of every decoded/URL-decoded form readableStrings
 * yields, for any quoted key name.
 */
function identityHits(row, add) {
  const hits = []
  const walk = (v, path, depth) => {
    if (depth > MAX_IDENTITY_DEPTH) { add('unsupported_row_structure'); return }
    if (typeof v === 'string') {
      // The original string and every form the privacy scan's decoder yields
      // (URL-decoded, '+' as space, nested rounds), each walked at THIS field's
      // path, so a generic child (`id`) keeps its identity-bearing parent.
      const seen = new Set()
      for (const form of decodedForms(v, add)) {
        const t = form.trim()
        if (UUID_ONLY.test(t) && IDENTITY_WORD.test(path)) hits.push([path, t.toLowerCase()])
        const open = t.search(/[{[]/)
        const candidates = [t, open > 0 ? t.slice(open, Math.max(t.lastIndexOf('}'), t.lastIndexOf(']')) + 1) : '']
        for (const c of candidates) {
          if (!c || seen.has(c) || !(c.startsWith('{') || c.startsWith('['))) continue
          seen.add(c)
          try { walk(JSON.parse(c), path, depth + 1) } catch { /* text: covered by the scan below */ }
        }
      }
    } else if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1))
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k, depth + 1)
    }
  }
  walk(row, '', 0)
  for (const text of [JSON.stringify(row), ...readableStrings(row, add)]) {
    for (const [, key, id] of text.matchAll(KEYED_UUID)) if (IDENTITY_WORD.test(key)) hits.push([key, id.toLowerCase()])
  }
  return hits
}
/**
 * Classified by the last path segment that names an identity (else the whole
 * path): contract names may hold only the run contract, credential/grant names
 * only a run grant; any other identity name is foreign.
 */
const identityClass = path => {
  const seg = path.split(/[.[\]]+/).reverse().find(x => IDENTITY_WORD.test(x)) ?? path
  return /contract/i.test(seg) ? 'contract' : /credential|grant/i.test(seg) ? 'grant' : 'other'
}

/** One parsed function_logs line: its isolate, function and structured record (if any). */
function parseFnLog(e) {
  const f = rowFields(e)
  let record = null
  try {
    const v = typeof e.event_message === 'string' ? JSON.parse(e.event_message.trim()) : null
    if (v && typeof v === 'object' && !Array.isArray(v)) record = v
  } catch { /* not a structured record (boot/shutdown text) */ }
  const kinds = record ? Object.keys(record).filter(k => Object.hasOwn(REFUSAL_ROUTE, k)) : []
  return {
    exec: f.exec.present && !f.exec.conflict ? f.exec.value : null,
    fnId: f.fnId.present && !f.fnId.conflict ? f.fnId.value : null,
    conflict: f.exec.conflict || f.fnId.conflict, record, kinds, raw: JSON.stringify(e), row: e,
  }
}

/**
 * Bind each step to structured request evidence, per marker: exactly the
 * expected (route, status) rows inside the step's window, each with an
 * execution id (isolate). Then, per isolate:
 *   - its edge rows share one function id, and every function_logs line in it
 *     carries that function id;
 *   - for each refusal kind, the 403 edge rows (marked and Row 4 unmarked)
 *     equal the valid structured refusal records: record.fn is the kind's
 *     route, a non-empty reason, contract_id the run's (null only on accept),
 *     credential_id null or one of the four run grants. An invalid record is
 *     `join_conflict` and does not count; any imbalance is
 *     `join_count_mismatch:<kind>` plus `join_missing:<leg>` for each leg with
 *     a 403 of that kind in the isolate;
 *   - no line, attached or not, names another contract, a grant outside the
 *     run, or any other identity key; a refusal record without a usable
 *     execution id fails (no synthetic exception: flag-off 503s log nothing).
 * Unmarked rows must be exactly ROW4_UNMARKED_PROFILE (User-Agent `node`, own
 * request_id) inside the Row 4 window; edge request_ids are distinct. Returns
 * per leg { rows, joined, required, unverifiable, bound }.
 */
function bindAnchors({ rows, sourcesChecked, corr, add }) {
  const edge = sourcesChecked.includes('function_edge_logs') ? rows.function_edge_logs : []
  const fnLogs = (sourcesChecked.includes('function_logs') ? rows.function_logs : []).filter(e => e && typeof e === 'object').map(parseFnLog)
  const labelOf = m => (m.field === 'accept_user_agent' ? `${m.step}_accept` : m.field === 'canary_user_agent' && m.step === 'cp_accept' ? `${m.step}_canary`
    : m.field === 'agent_user_agent' ? `${m.step}_agent` : m.step)
  const legByMarker = new Map(corr.markers.map(m => [m.marker, labelOf(m)]))
  const parsed = []
  for (const e of edge) {
    if (!e || typeof e !== 'object') continue
    const f = rowFields(e)
    const ua = userAgentOf(e)
    const route = f.pathname.present && !f.pathname.conflict ? ROUTE_RE.exec(f.pathname.value)?.[1] ?? null : null
    const status = f.status.present && !f.status.conflict ? f.status.value : null
    const exec = f.exec.present && !f.exec.conflict && EXEC_ID_RE.test(f.exec.value) ? f.exec.value : null
    const fnId = f.fnId.present && !f.fnId.conflict ? f.fnId.value : null
    const leg = legByMarker.get(ua.value) ?? null
    const la = e.log_attributes && typeof e.log_attributes === 'object' ? e.log_attributes : {}
    const method = consistent([la['request.method'], la.request?.method, e.request?.method, e.metadata?.request?.method])
    const reqId = consistent([la.request_id, e.request_id, e.metadata?.request_id])
    const auth = Object.keys(la).some(k => /^request\.(?:headers\.authorization|sb\.(?:apikey|jwt)\.authorization\.)/i.test(k))
      || Boolean(la.request?.headers?.authorization || e.request?.headers?.authorization)
    parsed.push({ t: tsMs(e), ua, route, status, exec, fnId, leg, kind: JOIN_REQUIRED[`${route} ${status}`] ?? null,
      method: method.conflict ? null : method.value, reqId: reqId.conflict ? null : reqId.value, auth,
      conflict: ua.conflict || f.pathname.conflict || f.status.conflict || f.exec.conflict || f.fnId.conflict || method.conflict || reqId.conflict })
  }

  // Unmarked rows: exactly the reused Row 4 agent's known requests, in its window.
  const row4 = corr.markers.find(m => m.step === 'cp_accept')
  const unmarked = parsed.filter(p => p.leg === null)
  for (const p of unmarked) p.leg = ROW4_UNMARKED_LABEL
  let unmarkedOk = true
  const unmarkedFail = l => { unmarkedOk = false; add(l) }
  if (unmarked.some(p => p.conflict || p.route === null || p.status === null || p.exec === null)) unmarkedFail('unmarked_unparsed')
  if (unmarked.some(p => !Number.isFinite(p.t) || p.t < row4.fromMs || p.t > row4.toMs)) unmarkedFail('unmarked_outside_row4_window')
  if (unmarked.some(p => p.ua.value !== ROW4_USER_AGENT || !p.reqId)) unmarkedFail('unmarked_unexplained')
  const unmarkedGot = {}
  for (const p of unmarked) { const k = `${p.route} ${p.status} ${p.method} auth=${p.auth ? 'yes' : 'no'}`; unmarkedGot[k] = (unmarkedGot[k] ?? 0) + 1 }
  if (!Object.keys({ ...unmarkedGot, ...ROW4_UNMARKED_PROFILE }).every(k => unmarkedGot[k] === ROW4_UNMARKED_PROFILE[k])) unmarkedFail('unmarked_unexplained')
  // Every edge observation is a distinct request: a repeated request_id cannot stand in for a missing one.
  const reqIds = parsed.map(p => p.reqId).filter(Boolean)
  if (new Set(reqIds).size !== reqIds.length) add('anchor_duplicate_request')

  const runGrants = new Set(Object.values(corr.grants))
  const legsIn = exec => [...new Set(parsed.filter(p => p.exec === exec).map(p => p.leg))]
  const conflictIn = exec => { for (const l of (exec ? legsIn(exec) : [])) add(`join_conflict:${l}`); if (!exec || !legsIn(exec).length) add(`join_conflict:${exec ? 'unbound_isolate' : 'unattached_line'}`) }

  // Identity fields on EVERY function_logs line, attached to an isolate or not:
  // contract keys name only the run contract, credential/grant keys only a run
  // grant, and any other identity key is foreign. No synthetic exception: the
  // teardown probes hit flag-off routes, which answer 503 before logging.
  for (const l of fnLogs) {
    for (const [path, v] of identityHits(l.row, add)) {
      const cls = identityClass(path)
      if ((cls === 'contract' && v !== corr.contractId) || (cls === 'grant' && !runGrants.has(v)) || cls === 'other') conflictIn(l.exec)
    }
    // A refusal record that cannot be placed in an isolate is evidence nobody can balance.
    if (l.kinds.length && (!l.exec || l.conflict)) add('join_conflict:unattached_refusal')
  }

  // Per isolate: one function; every line from it; refusal records valid and balanced.
  const isolates = new Set([...parsed.map(p => p.exec), ...fnLogs.map(l => l.exec)].filter(Boolean))
  const balanced = new Set()
  for (const exec of isolates) {
    const rowsIn = parsed.filter(p => p.exec === exec)
    const fnIds = new Set(rowsIn.map(p => p.fnId))
    const fnId = fnIds.size === 1 ? [...fnIds][0] : null
    if (rowsIn.length && (fnId === null)) conflictIn(exec)
    const lines = fnLogs.filter(l => l.exec === exec)
    const validCount = {}
    for (const l of lines) {
      if (l.conflict || (rowsIn.length && l.fnId !== fnId)) conflictIn(exec)
      let validRefusal = false
      if (l.kinds.length) {
        const k = l.kinds.length === 1 ? l.kinds[0] : null
        const r = l.record
        const route = k ? REFUSAL_ROUTE[k] : null
        validRefusal = Boolean(k) && r.fn === route && typeof r[k] === 'string' && r[k] !== ''
          && (r.contract_id === corr.contractId || (r.contract_id === null && route === 'delegated-counterpart-accept'))
          && (r.credential_id === null || (typeof r.credential_id === 'string' && runGrants.has(r.credential_id.toLowerCase())))
          && !(rowsIn.length && l.fnId !== fnId)
        if (validRefusal) validCount[k] = (validCount[k] ?? 0) + 1
        else conflictIn(exec)
      }
    }
    const edgeCount = {}
    for (const p of rowsIn) if (p.kind) edgeCount[p.kind] = (edgeCount[p.kind] ?? 0) + 1
    for (const k of new Set([...Object.keys(edgeCount), ...Object.keys(validCount)])) {
      if ((edgeCount[k] ?? 0) === (validCount[k] ?? 0)) { balanced.add(`${exec} ${k}`); continue }
      add(`join_count_mismatch:${k}`)
      for (const p of rowsIn) if (p.kind === k) add(`join_missing:${p.leg}`)
    }
  }
  const joinedRow = p => Boolean(p.kind && p.exec && p.fnId && balanced.has(`${p.exec} ${p.kind}`))
  for (const p of parsed) if (p.kind && !p.fnId) add(`join_missing:${p.leg}`)

  const leg = (hits, bound) => ({
    rows: hits.length, required: hits.filter(p => p.kind).length, joined: hits.filter(joinedRow).length,
    unverifiable: hits.filter(p => !p.kind).length, bound,
  })
  const result = {}
  for (const m of corr.markers) {
    const label = labelOf(m)
    const hits = parsed.filter(p => p.ua.value === m.marker)
    if (hits.some(p => p.conflict || p.route === null || p.status === null)) add(`anchor_conflict:${label}`)
    if (hits.some(p => !Number.isFinite(p.t) || p.t < m.fromMs || p.t > m.toMs)) add(`anchor_outside_step:${label}`)
    if (hits.some(p => p.exec === null)) add(`anchor_without_execution:${label}`)
    const got = {}
    for (const p of hits) { const k = `${p.route} ${p.status}`; got[k] = (got[k] ?? 0) + 1 }
    const same = Object.keys({ ...got, ...m.expect }).every(k => got[k] === m.expect[k])
    if (!same) add(`anchor_mismatch:${label}`)
    result[label] = leg(hits, same)
  }
  result[ROW4_UNMARKED_LABEL] = leg(unmarked, unmarkedOk)
  return result
}

function readBundle(adminDir) {
  return readPrivateObject(path.join(adminDir, BUNDLE_FILE), `admin/${BUNDLE_FILE}`, MAX_TOTAL_BYTES)
}

/**
 * Fetch (only the sources not yet captured), assemble the bundle once, and
 * audit. Captures and the bundle live in $RUN_DIR/admin/. `token` is used only
 * by fetchSources, as the Authorization header to api.supabase.com.
 */
export async function runR13Audit({ dir: given, token, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  const dirs = runDirs(given)
  const corr = readCorrelations(dirs)
  const needles = readNeedles(dirs, corr)
  const fetched = await fetchSources({ dir: dirs.admin, token, fetchImpl, now, window: corr.window })
  const fetchFailures = fetched.filter(r => r.label !== 'ok' && r.label !== 'exists')
  if (fetchFailures.length) return { ok: false, stage: 'fetch', labels: fetchFailures.map(r => `${r.source}:${r.label}`), corr }
  let bundled = true
  try { lstatSync(path.join(dirs.admin, BUNDLE_FILE)) } catch { bundled = false }
  if (!bundled) {
    const b = assembleBundle({ dir: dirs.admin, nowMs: now(), window: corr.window })
    if (!b.ok) return { ok: false, stage: 'intake', labels: b.labels, corr }
  }
  const r = auditR13Logs({ logs: readBundle(dirs.admin), corr, needles, nowMs: now() })
  return { ...r, stage: 'audit', corr }
}

export function summary(r) {
  if (r.stage !== 'audit') return `logs: FAIL (stage=${r.stage}, labels=${r.labels.join(',') || 'none'})`
  const w = `${new Date(r.corr.window.fromMs).toISOString()}..${new Date(r.corr.window.toMs).toISOString()}`
  return `logs: ${r.ok ? 'PASS' : 'FAIL'} (sources=${r.sourcesChecked.length}/${REQUIRED_LOG_SOURCES.length} [${r.sourcesChecked.join(',')}], `
    + `truncated=false, window=[${w}], run_correlated=${r.runCorrelated}`
    + (r.joins ? `, joins=${r.joins.joined}/${r.joins.rows} (required=${r.joins.required}, unverifiable=${r.joins.unverifiable})` : '')
    + `, findings=${r.findings.length ? r.findings.join(',') : 'none'})`
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    process.umask(0o077)
    const args = process.argv.slice(2)
    const usage = 'usage: r13-log-audit.mjs (--keychain | --op-ref <op://...> | --window)'
    if (args.length === 1 && args[0] === '--window') {
      const corr = readCorrelations(runDirs(process.env.TF_CHANNEL_DIR))
      const w = corr.window
      console.log(`window_from=${new Date(w.fromMs).toISOString()} window_to=${new Date(w.toMs).toISOString()} fetch_not_before=${new Date(w.earliestFetchMs).toISOString()}`)
      return
    }
    if (!((args.length === 1 && args[0] === '--keychain') || (args.length === 2 && args[0] === '--op-ref'))) throw new ClientError(usage)
    assertQuietRuntime()
    // The correlation, window and needles are validated before the credential is read.
    const dirs = runDirs(process.env.TF_CHANNEL_DIR)
    const corr = readCorrelations(dirs)
    readNeedles(dirs, corr)
    if (Date.now() < corr.window.earliestFetchMs) throw new ClientError(`refusing: before fetch_not_before ${new Date(corr.window.earliestFetchMs).toISOString()}`)
    const token = args[0] === '--keychain' ? readKeychainCredential() : readCredential({ ref: args[1] })
    const r = await runR13Audit({ dir: process.env.TF_CHANNEL_DIR, token })
    console.log(summary(r))
    if (!r.ok) process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'r13 log audit failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
