#!/usr/bin/env node
// Positive log audit for ONE authorized ordinary acceptance (Row 11, R11-6),
// as made by scripts/agents/counterpart-accept-normal.mjs.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/accept-log-audit.mjs
//
// NOT R3 GATE EVIDENCE. The reviewed gate's log check is
// `counterpart-accept-agent.mjs --check-logs`, anchored on its synthetic 403
// canary. This verifier sends nothing and has no canary: it anchors on the one
// ordinary 201 the normal runner recorded, and passing it does not certify R3.
//
// Everything is local. It reads, from the 0700 channel dir, only 0600
// non-symlink regular files owned by this user:
//   accept.json, grant      the run's invite and grant (as the runner used them);
//   normal-accept.json      the runner's state: outcome `accepted`, the
//                           non-secret ids, and started_at (before the
//                           invitation preview) <= accept_sent_at <= finished_at;
//   privacy.json            {counterpart_address, guest_tokens?}, written after
//                           the run, never given to the runner;
//   logs.fetched.json       the captured rows, fetched elsewhere with NON-SECRET
//                           filters only (time window, route path, contract_id,
//                           grant_id). Never a secret, token, hash or address in
//                           a query.
//
// logs.fetched.json shape, one entry per required source:
//   { "sources": { "<name>": { "status": "ok", "project_ref": "<E2E ref>",
//       "fetched_at": ISO, "window_from": ISO, "window_to": ISO,
//       "truncated": false, "rows": [ ... ] } } }
//
// Checks (fail closed; output is category labels only, never a value or row):
//   provenance  all 4 sources present, status ok, E2E ref, not truncated, the
//               recorded query window covers the WHOLE run window (from
//               started_at, so the invitation preview is inside it), and
//               fetched_at is at least INGEST_LAG_MS after the window end;
//   anchor      exactly one function_edge_logs row on the route inside the
//               ACCEPT window (from accept_sent_at), status 201, consistent
//               same-row identity, a non-secret execution_id. The runner keeps
//               no run-bound identifier the platform also logs, so this match is
//               reported as `unverified_window_match`, never as bound to this
//               acceptance: the result is a scan of the supplied window only;
//   join        function_logs rows with that execution_id: `verified` when one
//               carries this route's identity, `unverifiable` when none exists
//               (the route logs nothing on success), a finding on any conflict;
//               and no route refusal/fault line inside the window;
//   privacy     no captured row in any source holds the grant token, an 8-hex
//               window of its secret, sha256(secret), the invite, the
//               counterpart address, a guest token, or a grant/guest header
//               value. Every string in a row (keys and values, and JSON nested
//               inside strings) is also matched after bounded URL decoding
//               (%XX runs and `+`, up to MAX_DECODE_ROUNDS rounds). Evidence the
//               scan cannot fully read fails closed: an undecodable %XX run,
//               encoding deeper than the bound, an oversized string, or a row
//               nested past the bound.

import path from 'node:path'
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, UUID, assertPrivateDir, readGrantFile } from '../lib/delegatedClient.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { readAcceptConfig } from './counterpart-accept-agent.mjs'

export const ROUTE_PATH = '/functions/v1/delegated-counterpart-accept'
const ROUTE_SLUG = 'delegated-counterpart-accept'
const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
export const REQUIRED_LOG_SOURCES = Object.freeze(['edge_logs', 'function_edge_logs', 'function_logs', 'postgres_logs'])
export const WINDOW_BEFORE_MS = 5_000
export const WINDOW_AFTER_MS = 60_000
export const INGEST_LAG_MS = 120_000
export const NOT_GATE_EVIDENCE = 'positive log audit of one ordinary acceptance: NOT R3 gate evidence; scan of the supplied window only'
export const MAX_DECODE_ROUNDS = 3
const MAX_STRING = 65_536
const MAX_DEPTH = 32
const EXEC_ID_RE = /^[A-Za-z0-9._:-]{6,128}$/
const sha256Hex = s => createHash('sha256').update(s, 'utf8').digest('hex')

/** A regular 0600 file owned by this user, opened without following a symlink. */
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

function readPrivateJson(dir, name) {
  try { return JSON.parse(readPrivateFile(path.join(dir, name), name)) } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`${name} is malformed`)
  }
}

const parseIsoMs = v => {
  if (typeof v !== 'string' || !v.trim()) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) ? ms : null
}
const isUuidString = v => typeof v === 'string' && UUID.test(v)

/** normal-accept.json: only an `accepted` run with its non-secret ids and times. */
function readRunState(dir, grantId) {
  const s = readPrivateJson(dir, 'normal-accept.json')
  const runMs = parseIsoMs(s?.started_at)
  const sentMs = parseIsoMs(s?.accept_sent_at)
  const endMs = parseIsoMs(s?.finished_at)
  if (s?.mode !== 'normal-only' || s?.outcome !== 'accepted' || s?.grant_id !== grantId
    || !isUuidString(s?.contract_id) || !isUuidString(s?.event_id) || runMs === null || sentMs === null || endMs === null || runMs > sentMs || sentMs > endMs) {
    throw new ClientError('normal-accept.json is not an accepted normal-only run for this grant')
  }
  return { runMs, sentMs, endMs }
}

function readPrivacyInputs(dir) {
  const p = readPrivateJson(dir, 'privacy.json')
  const address = typeof p?.counterpart_address === 'string' ? p.counterpart_address.trim() : ''
  if (!address) throw new ClientError('privacy.json must include a non-empty counterpart_address')
  const guest = p?.guest_tokens === undefined ? [] : p.guest_tokens
  if (!Array.isArray(guest) || guest.some(t => typeof t !== 'string' || t.trim().length === 0)) {
    throw new ClientError('privacy.json guest_tokens must be an array of non-empty strings')
  }
  return { address: address.toLowerCase(), guestTokens: guest.map(t => t.trim().toLowerCase()) }
}

/** Every populated alias must agree after normalization, or the field is a conflict. */
function consistent(rawValues, normalize) {
  const populated = rawValues.filter(v => v !== undefined && v !== null)
  if (populated.length === 0) return { present: false, value: null, conflict: false }
  const seen = new Set()
  for (const v of populated) {
    const n = normalize(v)
    if (n === null) return { present: true, value: null, conflict: true }
    seen.add(n)
  }
  return seen.size === 1 ? { present: true, value: [...seen][0], conflict: false } : { present: true, value: null, conflict: true }
}
const normText = v => (typeof v === 'string' && v.trim() ? v.trim() : null)
const normLower = v => { const s = normText(v); return s ? s.toLowerCase() : null }
const normExec = v => { const s = normText(v); return s && EXEC_ID_RE.test(s) ? s : null }
const normStatus = v => {
  if (Number.isInteger(v) && v >= 100 && v <= 599) return v
  if (typeof v === 'string' && /^[1-5][0-9]{2}$/.test(v.trim())) return Number(v.trim())
  return null
}

export function rowFields(e) {
  const a = e.log_attributes && typeof e.log_attributes === 'object' ? e.log_attributes : null
  return {
    pathname: consistent([e.request?.pathname, e.metadata?.request?.pathname, e['request.pathname'], a?.['request.pathname'], a?.request?.pathname, e.pathname], normText),
    status: consistent([e.response?.status_code, e.metadata?.response?.status_code, e['response.status_code'], a?.['response.status_code'], a?.response?.status_code, e.status_code], normStatus),
    exec: consistent([e.execution_id, e.metadata?.execution_id, a?.execution_id], normExec),
    fnId: consistent([e.function_id, e.metadata?.function_id, a?.function_id], normText),
    slug: consistent([e.function_name, e.slug, e.metadata?.function_name, e.metadata?.slug, a?.function_name, a?.slug], normText),
    ref: consistent([e.project_ref, e.metadata?.project_ref, a?.project_ref], normText),
    grantId: consistent([e.credential_id, e.grant_id, e.metadata?.credential_id, e.metadata?.grant_id], normLower),
  }
}
const anyConflict = f => Object.values(f).some(x => x.conflict)
const tsMs = e => (e && typeof e === 'object' ? parseIsoMs(e.timestamp ?? e.event_timestamp ?? null) : null)

/** Decode each run of %XX escapes; a run that is not valid UTF-8 marks the text undecodable. */
function decodePercentRuns(text) {
  let bad = false
  const out = text.replace(/(?:%[0-9a-f]{2})+/gi, run => {
    try { return decodeURIComponent(run) } catch { bad = true; return run }
  })
  return { out, bad }
}

/**
 * Every string in a row (keys, values, and JSON nested inside strings), each
 * with its bounded URL-decoded forms. Unreadable evidence adds a finding.
 */
export function readableStrings(row, add) {
  const texts = []
  const visit = (v, depth) => {
    if (depth > MAX_DEPTH) { add('unsupported_row_structure'); return }
    if (typeof v === 'string') {
      if (v.length > MAX_STRING) { add('oversized_value'); return }
      for (const form of decodedForms(v, add)) {
        texts.push(form)
        const t = form.trim()
        if ((t.startsWith('{') || t.startsWith('[')) && form !== v) {
          try { visit(JSON.parse(t), depth + 1) } catch { /* not JSON: matched as text */ }
        }
      }
      const t = v.trim()
      if (t.startsWith('{') || t.startsWith('[')) {
        try { visit(JSON.parse(t), depth + 1) } catch { /* not JSON: matched as text */ }
      }
      return
    }
    if (Array.isArray(v)) { for (const x of v) visit(x, depth + 1); return }
    if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) { visit(k, depth + 1); visit(x, depth + 1) }
    }
  }
  visit(row, 0)
  return texts
}

/** The string, its `+`-as-space variant, and each decoding round of both, bounded. */
export function decodedForms(text, add) {
  const forms = new Set([text])
  let frontier = [text]
  for (let round = 0; round < MAX_DECODE_ROUNDS && frontier.length; round += 1) {
    const next = []
    for (const cur of frontier) {
      for (const candidate of [cur, cur.replace(/\+/g, ' ')]) {
        const { out, bad } = decodePercentRuns(candidate)
        if (bad) add('undecodable_url_component')
        if (!forms.has(candidate)) forms.add(candidate)
        if (out !== candidate && !forms.has(out)) { forms.add(out); next.push(out) }
      }
    }
    frontier = next
  }
  if (frontier.some(f => decodePercentRuns(f).out !== f)) add('url_decoding_depth_exceeded')
  return [...forms]
}

export function hasHexWindow(lower, hex) {
  for (let i = 0; i + 8 <= hex.length; i += 1) if (lower.includes(hex.slice(i, i + 8))) return true
  return false
}

/**
 * Audit the captured rows. `logs` is the parsed bundle; `nowMs` bounds
 * fetched_at against the future. Returns category labels only.
 */
export function auditAcceptLogs({ dir: given, logs, nowMs = Date.now() }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readAcceptConfig(dir)
  const { grant, grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  const { runMs, sentMs, endMs } = readRunState(dir, grantId)
  const { address, guestTokens } = readPrivacyInputs(dir)
  // The run window (coverage, route-log lines) starts before the preview; the
  // acceptance anchor is scoped to the accept request alone.
  const winFrom = runMs - WINDOW_BEFORE_MS
  const winTo = endMs + WINDOW_AFTER_MS
  const acceptFrom = sentMs - WINDOW_BEFORE_MS
  const inWindow = e => { const t = tsMs(e); return t !== null && t >= winFrom && t <= winTo }
  const inAcceptWindow = e => { const t = tsMs(e); return t !== null && t >= acceptFrom && t <= winTo }

  const findings = []
  const add = l => { if (!findings.includes(l)) findings.push(l) }
  const result = extra => ({ ok: findings.length === 0, scope: 'supplied_window_only', sourcesChecked, anchor: 'none', join: 'not_run', findings, ...extra })

  const { valid, sourcesChecked, rows } = checkProvenance({ logs, winFrom, winTo, nowMs, add })
  if (!valid) return result()

  // ── Positive anchor: the one ordinary 201 on the route ──
  let anchor = null
  const routeRows = []
  for (const e of rows.function_edge_logs ?? []) {
    if (!e || typeof e !== 'object' || !inAcceptWindow(e)) continue
    const f = rowFields(e)
    if (!(f.pathname.conflict || f.pathname.value === ROUTE_PATH)) continue
    routeRows.push(f)
  }
  if (routeRows.length === 0) add('missing_positive_anchor')
  else if (routeRows.length > 1) add('ambiguous_route_rows')
  else {
    const f = routeRows[0]
    if (anyConflict(f)) add('inconsistent_anchor_identity')
    else if (f.status.value !== 201) add('anchor_status_not_201')
    else if ((f.ref.present && f.ref.value !== E2E_PROJECT_REF) || (f.slug.present && f.slug.value !== ROUTE_SLUG)
      || (f.grantId.present && f.grantId.value !== grantId)) add('inconsistent_anchor_identity')
    else if (!f.exec.present) add('missing_anchor_execution_id')
    else anchor = { exec: f.exec.value, fnId: f.fnId.value }
  }

  // ── Join by the non-secret execution id, when verifiable ──
  let join = 'not_run'
  if (anchor && rows.function_logs) {
    let matched = 0
    let positive = false
    for (const e of rows.function_logs) {
      if (!e || typeof e !== 'object' || !inWindow(e)) continue
      const f = rowFields(e)
      if (f.exec.conflict) {
        if (JSON.stringify(e).includes(anchor.exec)) add('inconsistent_join_identity')
        continue
      }
      if (f.exec.value !== anchor.exec) continue
      matched += 1
      if (anyConflict(f) || (f.ref.present && f.ref.value !== E2E_PROJECT_REF) || (f.slug.present && f.slug.value !== ROUTE_SLUG)
        || (f.grantId.present && f.grantId.value !== grantId) || (anchor.fnId && f.fnId.present && f.fnId.value !== anchor.fnId)) {
        add('inconsistent_join_identity')
        continue
      }
      if ((anchor.fnId && f.fnId.value === anchor.fnId) || f.slug.value === ROUTE_SLUG) positive = true
    }
    join = findings.includes('inconsistent_join_identity') ? 'conflict' : positive ? 'verified' : matched === 0 ? 'unverifiable' : 'no_identity'
    if (join === 'no_identity') add('join_without_route_identity')
  }

  // ── The route logs only refusals and faults; a positive run must show none ──
  for (const e of rows.function_logs ?? []) {
    if (!e || typeof e !== 'object' || !inWindow(e)) continue
    const raw = JSON.stringify(e)
    if (raw.includes('delegated_accept_refusal') || raw.includes('delegated_accept_fault')) add('route_refusal_or_fault_logged')
  }

  // ── Privacy: every captured row in every verified source ──
  scanPrivacy({ rows, sourcesChecked, grant, grantId, invite: cfg.invite_token, address, guestTokens, add })

  return result({ anchor: anchor !== null ? 'unverified_window_match' : 'none', join })
}

/**
 * Provenance and freshness per source against [winFrom, winTo]: all four
 * present, status ok, E2E ref, truncated === false, the recorded query window
 * covers [winFrom, winTo], and fetched_at is at least INGEST_LAG_MS after
 * winTo (and not in the future). Returns the sources that passed.
 */
export function checkProvenance({ logs, winFrom, winTo, nowMs, add }) {
  const sourcesChecked = []
  const rows = {}
  if (!logs || typeof logs !== 'object' || Array.isArray(logs) || !logs.sources || typeof logs.sources !== 'object' || Array.isArray(logs.sources)) {
    add('invalid_log_bundle')
    return { valid: false, sourcesChecked, rows }
  }
  for (const name of REQUIRED_LOG_SOURCES) {
    const src = logs.sources[name]
    if (!src || typeof src !== 'object' || Array.isArray(src)) { add(`missing_source:${name}`); continue }
    const fetched = parseIsoMs(src.fetched_at)
    const from = parseIsoMs(src.window_from)
    const to = parseIsoMs(src.window_to)
    if (src.status !== 'ok' || src.project_ref !== E2E_PROJECT_REF || !Array.isArray(src.rows)) { add(`unverified_source:${name}`); continue }
    if (src.truncated !== false) { add(`truncated_or_unstated:${name}`); continue }
    if (from === null || to === null || from > winFrom || to < winTo) { add(`window_not_covered:${name}`); continue }
    if (fetched === null || fetched < winTo + INGEST_LAG_MS || fetched > nowMs + 60_000) { add(`stale_or_early_fetch:${name}`); continue }
    sourcesChecked.push(name)
    rows[name] = src.rows
  }
  return { valid: true, sourcesChecked, rows }
}

/** The exact-value privacy scan over every row of every verified source (raw and decoded forms). */
function scanPrivacy({ rows, sourcesChecked, grant, grantId, invite, address, guestTokens, add, extraNeedles = [] }) {
  const secret = grant.slice(grantId.length + 1)
  const needles = [
    ['grant_token', grant.toLowerCase()],
    ['grant_secret_sha256', sha256Hex(secret)],
    ['invite_token', invite.toLowerCase()],
    ['counterpart_address', address],
    ...extraNeedles,
  ]
  const scanText = raw => {
    const lower = raw.toLowerCase()
    for (const [label, needle] of needles) if (lower.includes(needle)) add(label)
    if (hasHexWindow(lower, secret)) add('grant_secret_window')
    if (guestTokens.some(t => lower.includes(t))) add('guest_token')
    if (/guest[_-]?access[_-]?token["']?\s*[:=]\s*["']?[^"'\s,&\r\n]*[0-9a-f]{8}/i.test(raw)) add('guest_token')
    if (/x-trustflow-grant["']?\s*[:=]\s*["']?[^"'\s,&\r\n]*[0-9a-f]{8}/i.test(raw)) add('grant_header_value')
  }
  for (const name of sourcesChecked) {
    for (const e of rows[name]) {
      scanText(typeof e === 'string' ? e : JSON.stringify(e ?? ''))
      for (const text of readableStrings(e, add)) scanText(text)
    }
  }
}

export const WINDOW_SCOPE = 'explicit_window_privacy_only'

/**
 * Coverage floors: the bundle must hold at least `floors[source]` rows whose
 * timestamp lies in [fromMs, toMs) — the exact window the floors were recorded
 * over. This is what catches rows lost to retention, which a present-day
 * count(*) cannot: it agrees with whatever remains. Meeting a floor is a lower
 * bound only; it does not prove the rows are the same rows. Returns labels:
 * [] when every floor is met, else coverage_deficit:<source> /
 * baseline_inapplicable.
 */
export function coverageLabels({ rows, sourcesChecked, coverage, window }) {
  const ok = coverage && Number.isFinite(coverage.fromMs) && Number.isFinite(coverage.toMs) && coverage.fromMs < coverage.toMs
    && coverage.fromMs >= window.fromMs && coverage.toMs <= window.toMs
    && coverage.floors && typeof coverage.floors === 'object'
    && REQUIRED_LOG_SOURCES.every(s => Number.isSafeInteger(coverage.floors[s]) && coverage.floors[s] >= 0)
    && Object.keys(coverage.floors).length === REQUIRED_LOG_SOURCES.length
  if (!ok) return ['baseline_inapplicable']
  const labels = []
  for (const name of REQUIRED_LOG_SOURCES) {
    if (!sourcesChecked.includes(name)) { labels.push(`coverage_unverified:${name}`); continue }
    const inside = rows[name].filter(e => { const t = tsMs(e); return t !== null && t >= coverage.fromMs && t < coverage.toMs }).length
    if (inside < coverage.floors[name]) labels.push(`coverage_deficit:${name}`)
  }
  return labels
}

/**
 * Privacy-only audit over an EXPLICIT window (e.g. the whole fixture window of
 * a run, wider than the runner window). Same provenance and exact-value rules
 * as auditAcceptLogs, plus sha256(invite) as a needle; no anchor and no join
 * are attempted, so a pass says nothing about which request did what. The
 * caller supplies a validated `window` ({ fromMs, toMs }; see
 * accept-log-intake.mjs wideWindow()) and a `coverage` baseline
 * ({ fromMs, toMs, floors }) recorded independently for that run.
 * verdict: FAIL on any finding (a leak or bad provenance); else UNVERIFIABLE
 * when coverage is not shown (deficit, or no applicable baseline); else PASS.
 * Returns category labels only.
 */
export function auditWindowPrivacy({ dir: given, logs, window, coverage = null, nowMs = Date.now() }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  if (!window || !Number.isFinite(window.fromMs) || !Number.isFinite(window.toMs) || window.fromMs >= window.toMs) {
    throw new ClientError('no valid explicit window')
  }
  const cfg = readAcceptConfig(dir)
  const { grant, grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  const { address, guestTokens } = readPrivacyInputs(dir)
  const findings = []
  const add = l => { if (!findings.includes(l)) findings.push(l) }
  const { valid, sourcesChecked, rows } = checkProvenance({ logs, winFrom: window.fromMs, winTo: window.toMs, nowMs, add })
  if (valid) {
    scanPrivacy({ rows, sourcesChecked, grant, grantId, invite: cfg.invite_token, address, guestTokens, add,
      extraNeedles: [['invite_sha256', sha256Hex(cfg.invite_token)]] })
  }
  const coverageFindings = valid ? coverageLabels({ rows, sourcesChecked, coverage, window }) : ['coverage_unverified:bundle']
  const verdict = findings.length ? 'FAIL' : coverageFindings.length ? 'UNVERIFIABLE' : 'PASS'
  return { ok: verdict === 'PASS', verdict, scope: WINDOW_SCOPE, sourcesChecked, findings, coverage: coverageFindings }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    assertGrantOnly()
    if (process.argv.length !== 2) throw new ClientError('usage: accept-log-audit.mjs (reads <TF_CHANNEL_DIR>/logs.fetched.json; no arguments)')
    const given = process.env.TF_CHANNEL_DIR
    const dir = assertPrivateDir(given)
    let logs
    try { logs = JSON.parse(readPrivateFile(path.join(dir, 'logs.fetched.json'), 'logs.fetched.json')) } catch (e) {
      throw e instanceof ClientError ? e : new ClientError('logs.fetched.json is malformed')
    }
    const r = auditAcceptLogs({ dir, logs })
    console.log(NOT_GATE_EVIDENCE)
    console.log(`logs: ${r.ok ? 'PASS' : 'FAIL'} (scope=${r.scope}, sources=${r.sourcesChecked.length}/${REQUIRED_LOG_SOURCES.length}, anchor=${r.anchor}, join=${r.join}, findings=${r.findings.length ? r.findings.join(',') : 'none'})`)
    if (!r.ok) process.exit(1)
  } catch (e) {
    console.error(e instanceof ClientError ? e.message : 'log audit failed (unexpected error; nothing printed from it)')
    process.exit(1)
  }
}
