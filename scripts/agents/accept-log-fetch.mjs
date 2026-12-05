#!/usr/bin/env node
// Hosted log fetch for the positive log audit (Row 11, R11-6). Kenji runs it;
// workers never do, because it needs his Supabase Management API token.
//
//   set +x
//   TF_CHANNEL_DIR=/tmp/tf-r116-normal.yVuSY8 node scripts/agents/accept-log-fetch.mjs --keychain
//   TF_CHANNEL_DIR=... node scripts/agents/accept-log-fetch.mjs --op-ref '<op:// reference>'
//   ... --keychain --r3   # a formal R3 run's window from the harness's
//       correlation.json (own channel dir; captures to <dir>/capture/)
//   ... --keychain --wide <from ISO> <to ISO>   # explicit privacy-scan window,
//       widened to include the runner window, ≤24 h; captures go to
//       <dir>/capture-wide/ so the runner-window captures are never touched.
//
// --keychain reads the Supabase CLI's own login token from the macOS login
// keychain (`/usr/bin/security find-generic-password -s "Supabase CLI" -a
// supabase -w`, fixed arguments; go-keyring's base64/hex encodings decoded).
// --op-ref reads a 1Password item (`op read <ref>`: only the reference in argv).
// Either way the script runs the credential reader itself (no shell),
// captures its stdout in memory (bounded), and uses the value ONLY if the
// reader exited 0. The reader's stderr is discarded (never shown, never
// buffered), so nothing it prints reaches this process's output. A non-zero
// exit, a signal, a timeout, oversized or malformed output is refused before
// any request, whatever the reader printed. The credential is never in an environment variable, argv, a
// URL, a file, or output; it is sent only as the Authorization header to
// https://api.supabase.com. Refused before reading the credential:
// SUPABASE_ACCESS_TOKEN in the environment, NODE_DEBUG / NODE_OPTIONS set, or
// Node started with extra flags (inspect/trace). Keep shell tracing off.
//
// For each source it makes exactly two GET requests to
// /v1/projects/yqjtawffpesplqyurlpj/analytics/endpoints/logs, over the run
// window from accept-log-intake.mjs (runWindow), filtered ONLY by `source`:
//   1. rows:  every content column (plus top-level aliases the audit reads) ... limit ROW_LIMIT
//   2. count: select count(*) ... (separate completeness evidence, v3 recipe)
// It refuses before the window's fetch-not-before time and any ref but E2E.
//
// A capture <dir>/capture/<source>.json (0700 dir, 0600 file, staged then
// linked, never overwritten) is published ONLY when it is usable evidence:
//   - each response is read as a stream, capped at MAX_RESPONSE_BYTES of raw
//     bytes (cancelled on overflow), strict UTF-8, an object with a `result`
//     array and no non-null `error`;
//   - neither response nor the capture contains the request credential (exact,
//     case-insensitive or percent-encoded): such a capture is withheld;
//   - the count returned one integer equal to the rows returned, and the rows
//     are fewer than ROW_LIMIT (so `truncated: false` is proven, not assumed);
//   - the serialized capture fits the intake's per-file cap.
// Anything else publishes nothing for that source and exits non-zero, so a
// rerun fetches it again; existing captures are skipped untouched.
//
// Output: one line per source with a status label and numbers, never a row,
// value, URL with parameters, or the token.
//
// Unverified against hosted output: the response envelope ({result, error})
// and the log_attributes keys behind the aliases. An envelope mismatch is a
// label with nothing published. The audit's 201 anchor needs path, status and
// execution id; if those aliases are wrong it reports missing_positive_anchor
// (FAIL). function_id is optional identity and may be absent.

import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, assertPrivateDir } from '../lib/delegatedClient.mjs'
import { REQUIRED_LOG_SOURCES } from './accept-log-audit.mjs'
import { MAX_CAPTURE_BYTES, WIDE_CAPTURE_DIR, publishAtomically, r3Window, runWindow, wideWindow } from './accept-log-intake.mjs'

export const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
export const API_ORIGIN = 'https://api.supabase.com'
export const ROW_LIMIT = 1000
export const TOKEN_ENV = 'SUPABASE_ACCESS_TOKEN'
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const TIMEOUT_MS = 60_000
const TOKEN_RE = /^[\x21-\x7e]{20,512}$/

// The logs API refuses `select *` ("restricted wildcard"), so every column is
// named. Measured on E2E 2026-12-05 (metadata-only probes): the `logs` table
// has id, timestamp, source, severity_text, event_message and the
// log_attributes map (an unknown column suggests only log_attributes), so the
// capture holds every content column. Timestamps come back as naive UTC
// `YYYY-MM-DDTHH:MM:SS.ffffff` (the intake reads that as UTC).
const COLUMNS = ['id', 'timestamp', 'source', 'severity_text', 'event_message', 'log_attributes']
// Top-level aliases the audit recognizes. Values in log_attributes are strings;
// a missing key reads as '', so nullIf keeps it out (the audit ignores null).
// function_edge_logs names the path `request.pathname`, edge_logs `request.path`.
// `pathname` takes whichever single key is set. When BOTH are set and differ
// (after trimming spaces), it is '' — a populated value the audit normalizes to
// invalid, so that row's path is a same-row conflict and fails closed instead
// of one key hiding the other. Semantics measured on E2E with constants only.
export const PATHNAME_ALIAS = "if(log_attributes['request.pathname'] != '' and log_attributes['request.path'] != ''"
  + " and trimBoth(log_attributes['request.pathname']) != trimBoth(log_attributes['request.path']), '',"
  + " coalesce(nullIf(log_attributes['request.pathname'], ''), nullIf(log_attributes['request.path'], ''))) as pathname"
const ALIASES = [
  PATHNAME_ALIAS,
  "toInt32OrNull(nullIf(log_attributes['response.status_code'], '')) as status_code",
  "nullIf(log_attributes['execution_id'], '') as execution_id",
  "nullIf(log_attributes['function_id'], '') as function_id",
]

/** The two queries for one source. `source` is one of the four fixed names. */
export function queriesFor(source) {
  if (!REQUIRED_LOG_SOURCES.includes(source)) throw new ClientError('unknown source')
  return {
    rows: `select ${[...COLUMNS, ...ALIASES].join(', ')} from logs where source = '${source}' order by timestamp asc limit ${ROW_LIMIT}`,
    count: `select count(*) as total_count from logs where source = '${source}'`,
  }
}

/**
 * Refuse a runtime that could echo the credential: the token in the
 * environment, Node debug/option variables, or extra Node flags.
 */
export function assertQuietRuntime({ env = process.env, execArgv = process.execArgv } = {}) {
  if (env[TOKEN_ENV] !== undefined) throw new ClientError(`refusing: ${TOKEN_ENV} is set in the environment; use --keychain or --op-ref`)
  if (env.NODE_DEBUG) throw new ClientError('refusing: NODE_DEBUG is set')
  if (env.NODE_OPTIONS) throw new ClientError('refusing: NODE_OPTIONS is set')
  if (execArgv.length) throw new ClientError('refusing: node was started with extra flags')
}

/**
 * The credential from `<program> read <ref>`, held only in memory and released
 * only after the reader exits 0. `program` is injectable for tests.
 */
export function readCredential({ ref, program = 'op', timeoutMs = 120_000 }) {
  if (typeof ref !== 'string' || !/^op:\/\/[^\s'"`$\\]{3,256}$/.test(ref)) throw new ClientError('refusing: --op-ref is not an op:// reference')
  return runReader(program, ['read', ref], timeoutMs)
}

export const KEYCHAIN_ARGS = Object.freeze(['find-generic-password', '-s', 'Supabase CLI', '-a', 'supabase', '-w'])

/**
 * The Supabase CLI login token from the macOS login keychain, under the same
 * exit-0 gate. `program` is injectable for tests; the arguments are fixed.
 */
export function readKeychainCredential({ program = '/usr/bin/security', timeoutMs = 120_000 } = {}) {
  return decodeKeyringValue(runReader(program, [...KEYCHAIN_ARGS], timeoutMs, { validate: false }))
}

// The Supabase access-token format the CLI accepts (personal or OAuth).
export const SUPABASE_TOKEN_RE = /^sbp_(?:oauth_)?[a-f0-9]{40}$/

/**
 * go-keyring stores values plain, `go-keyring-base64:<b64>` or
 * `go-keyring-encoded:<hex>`. Only a canonical encoding (re-encoding the
 * decoded bytes reproduces it exactly) of a Supabase access token is accepted;
 * anything else, including another secret of token-like length, is refused.
 */
export function decodeKeyringValue(value) {
  const refuse = () => { throw new ClientError('refusing: the keychain value is not a Supabase access token') }
  let token = value
  const b64 = /^go-keyring-base64:([A-Za-z0-9+/]+={0,2})$/.exec(value)
  const hex = /^go-keyring-encoded:([0-9a-f]+)$/.exec(value)
  if (b64) {
    const bytes = Buffer.from(b64[1], 'base64')
    if (bytes.toString('base64') !== b64[1]) refuse()
    token = bytes.toString('utf8')
  } else if (hex) {
    if (hex[1].length % 2 !== 0) refuse()
    const bytes = Buffer.from(hex[1], 'hex')
    if (bytes.toString('hex') !== hex[1]) refuse()
    token = bytes.toString('utf8')
  } else if (/^go-keyring-/i.test(value)) {
    refuse()
  }
  if (!SUPABASE_TOKEN_RE.test(token)) refuse()
  return token
}

/**
 * Run a credential reader without a shell: stdout captured in memory (≤1 KiB),
 * stderr discarded, value released only after exit 0 with no signal or error.
 */
function runReader(program, args, timeoutMs, { validate = true } = {}) {
  let res
  try {
    res = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 1024, timeout: timeoutMs, stdio: ['inherit', 'pipe', 'ignore'] })
  } catch {
    throw new ClientError('refusing: the credential reader could not run')
  }
  const out = typeof res.stdout === 'string' ? res.stdout : ''
  if (res.error || res.signal || res.status !== 0) throw new ClientError('refusing: the credential reader did not exit successfully')
  const value = out.replace(/\r?\n$/, '')
  if (validate && !TOKEN_RE.test(value)) throw new ClientError('refusing: the credential reader returned no usable token')
  if (!validate && !/^[\x21-\x7e]{1,1024}$/.test(value)) throw new ClientError('refusing: the credential reader returned no usable token')
  return value
}

/** Decode each run of %XX escapes (up to 3 rounds); an undecodable run is left as is. */
function percentDecoded(text) {
  let cur = text
  for (let round = 0; round < 3; round += 1) {
    const next = cur.replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run) } catch { return run } })
    if (next === cur) break
    cur = next
  }
  return cur
}

/** True when `text` carries the credential: exact, case-insensitive, or after percent-decoding. */
export function carriesCredential(text, token) {
  const needle = token.toLowerCase()
  return text.toLowerCase().includes(needle) || percentDecoded(text).toLowerCase().includes(needle)
}

/** A response body as text, read as a stream with a raw-byte cap, strict UTF-8. */
async function readCapped(res) {
  const body = res?.body
  if (!body || typeof body.getReader !== 'function') return { label: 'unexpected_shape' }
  const reader = body.getReader()
  const chunks = []
  let n = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      n += value.byteLength
      if (n > MAX_RESPONSE_BYTES) {
        try { await reader.cancel() } catch { /* already closed */ }
        return { label: 'oversized_response' }
      }
      chunks.push(value)
    }
  } catch {
    return { label: 'read_error' }
  }
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) } } catch { return { label: 'not_utf8' } }
}

/** One GET to the logs endpoint. Returns { ok, rows } or { ok: false, label }; never text from the wire. */
async function query({ fetchImpl, token, projectRef, sql, fromIso, toIso }) {
  const url = new URL(`/v1/projects/${projectRef}/analytics/endpoints/logs`, API_ORIGIN)
  url.searchParams.set('sql', sql)
  url.searchParams.set('iso_timestamp_start', fromIso)
  url.searchParams.set('iso_timestamp_end', toIso)
  let res
  try {
    res = await fetchImpl(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } })
  } catch {
    return { ok: false, label: 'network_error' }
  }
  if (!res || res.status !== 200) {
    try { await res?.body?.cancel?.() } catch { /* nothing to cancel */ }
    return { ok: false, label: `http_${Number.isInteger(res?.status) ? res.status : 'unknown'}` }
  }
  const read = await readCapped(res)
  if (read.label) return { ok: false, label: read.label }
  if (carriesCredential(read.text, token)) return { ok: false, label: 'credential_reflected' }
  let body
  try { body = JSON.parse(read.text) } catch { return { ok: false, label: 'not_json' } }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, label: 'unexpected_shape' }
  if (body.error !== undefined && body.error !== null) return { ok: false, label: 'api_error' }
  if (!Array.isArray(body.result)) return { ok: false, label: 'unexpected_shape' }
  return { ok: true, rows: body.result }
}

/** The count query's single integer, or null. ClickHouse may serialize UInt64 as a string. */
export function countFrom(rows) {
  if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || typeof rows[0] !== 'object') return null
  const v = rows[0].total_count
  if (Number.isSafeInteger(v) && v >= 0) return v
  if (typeof v === 'string' && /^\d{1,15}$/.test(v)) return Number(v)
  return null
}

/**
 * Fetch the missing sources into <dir>/capture/. Returns per-source results
 * with labels and numbers only; `ok` and `exists` are the only success labels.
 */
export async function fetchSources({ dir: given, token, projectRef = E2E_PROJECT_REF, fetchImpl = globalThis.fetch, now = () => Date.now(), captureCap = MAX_CAPTURE_BYTES,
  window = null, captureName = 'capture' }) {
  if (projectRef !== E2E_PROJECT_REF) throw new ClientError('refusing: project ref is not the E2E project')
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new ClientError('refusing: no token')
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const win = window ?? runWindow(dir)
  if (now() < win.earliestFetchMs) throw new ClientError(`refusing: before fetch_not_before ${new Date(win.earliestFetchMs).toISOString()}`)
  const fromIso = new Date(win.fromMs).toISOString()
  const toIso = new Date(win.toMs).toISOString()
  if (captureName !== 'capture' && captureName !== WIDE_CAPTURE_DIR) throw new ClientError('refusing: unknown capture dir')
  const captureDir = path.join(dir, captureName)
  try { mkdirSync(captureDir, { mode: 0o700 }) } catch (e) { if (e?.code !== 'EEXIST') throw new ClientError('cannot create the capture dir') }
  assertPrivateDir(captureDir)

  const results = []
  for (const source of REQUIRED_LOG_SOURCES) {
    const file = `${source}.json`
    let exists = true
    try { lstatSync(path.join(captureDir, file)) } catch { exists = false }
    if (exists) { results.push({ source, label: 'exists' }); continue }

    const q = queriesFor(source)
    const rowsRes = await query({ fetchImpl, token, projectRef, sql: q.rows, fromIso, toIso })
    const fetchedAt = new Date(now()).toISOString()
    if (!rowsRes.ok) { results.push({ source, label: rowsRes.label }); continue }
    const rows = rowsRes.rows
    const countRes = await query({ fetchImpl, token, projectRef, sql: q.count, fromIso, toIso })
    if (!countRes.ok) { results.push({ source, label: `incomplete_count_${countRes.label}`, rows: rows.length, count: null }); continue }
    const total = countFrom(countRes.rows)
    if (total === null) { results.push({ source, label: 'incomplete_count_unreadable', rows: rows.length, count: null }); continue }
    if (rows.length >= ROW_LIMIT) { results.push({ source, label: 'incomplete_full_page', rows: rows.length, count: total }); continue }
    if (total !== rows.length) { results.push({ source, label: 'incomplete_count_mismatch', rows: rows.length, count: total }); continue }

    const serialized = JSON.stringify({
      source, status: 'ok', project_ref: projectRef, window_from: fromIso, window_to: toIso, fetched_at: fetchedAt,
      row_limit: ROW_LIMIT, truncated: false, completeness: { method: 'count_query', total_count: total }, rows,
    })
    if (carriesCredential(serialized, token)) { results.push({ source, label: 'credential_reflected', rows: rows.length, count: total }); continue }
    if (Buffer.byteLength(serialized, 'utf8') > captureCap) { results.push({ source, label: 'capture_too_large', rows: rows.length, count: total }); continue }
    const published = publishAtomically(captureDir, file, serialized)
    results.push({ source, label: published === 'published' ? 'ok' : published, rows: rows.length, count: total })
  }
  return results
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    process.umask(0o077)
    const args = process.argv.slice(2)
    let projectRef = E2E_PROJECT_REF
    const usage = 'usage: accept-log-fetch.mjs (--keychain | --op-ref <op://...>) [--project-ref yqjtawffpesplqyurlpj] [--wide <from ISO> <to ISO> | --r3]'
    let rest = args[0] === '--keychain' ? args.slice(1) : args[0] === '--op-ref' && args.length >= 2 ? args.slice(2) : null
    if (rest === null) throw new ClientError(usage)
    if (rest[0] === '--project-ref' && rest.length >= 2) { projectRef = rest[1]; rest = rest.slice(2) }
    let wide = null
    let r3 = false
    if (rest[0] === '--wide' && rest.length === 3) { wide = [rest[1], rest[2]]; rest = [] }
    else if (rest[0] === '--r3' && rest.length === 1) { r3 = true; rest = [] }
    if (rest.length !== 0) throw new ClientError(usage)
    if (projectRef !== E2E_PROJECT_REF) throw new ClientError('refusing: project ref is not the E2E project')
    assertQuietRuntime()
    // The window is validated before the credential is read.
    const window = wide ? wideWindow(assertPrivateDir(process.env.TF_CHANNEL_DIR ?? ''), wide[0], wide[1])
      : r3 ? r3Window(assertPrivateDir(process.env.TF_CHANNEL_DIR ?? '')) : null
    const token = args[0] === '--keychain' ? readKeychainCredential() : readCredential({ ref: args[1] })
    const results = await fetchSources({ dir: process.env.TF_CHANNEL_DIR, token, projectRef,
      ...(wide ? { window, captureName: WIDE_CAPTURE_DIR } : r3 ? { window } : {}) })
    for (const r of results) {
      console.log(`fetch: ${r.source} ${r.label}${r.rows === undefined ? '' : ` rows=${r.rows} count=${r.count ?? 'unknown'}`}`)
    }
    if (results.some(r => r.label !== 'ok' && r.label !== 'exists')) process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'log fetch failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
