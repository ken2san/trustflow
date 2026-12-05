#!/usr/bin/env node
// Hosted log fetch for the positive log audit (Row 11, R11-6). Kenji runs it;
// workers never do, because it needs his Supabase Management API token.
//
//   set +x; set -o pipefail
//   op read '<Kenji's op:// reference>' | \
//     TF_CHANNEL_DIR=/tmp/tf-r116-normal.yVuSY8 node scripts/agents/accept-log-fetch.mjs --token-stdin
//
// The token arrives ONLY on stdin from a pipe: never in an environment
// variable (any process environment is visible from process start), argv, a
// URL, a file, or output. A TTY stdin, an empty one (the reader failed), or a
// SUPABASE_ACCESS_TOKEN in the environment is refused before any request. The
// token is sent only as the Authorization header to https://api.supabase.com.
// Keep shell tracing and HTTP debug output off while running it.
//
// For each source it makes exactly two GET requests to
// /v1/projects/yqjtawffpesplqyurlpj/analytics/endpoints/logs, over the run
// window from accept-log-intake.mjs (runWindow), filtered ONLY by `source`:
//   1. rows:  select * (plus top-level aliases the audit reads) ... limit ROW_LIMIT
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
import { lstatSync, mkdirSync, readSync } from 'node:fs'
import { isatty } from 'node:tty'
import { pathToFileURL } from 'node:url'
import { ClientError, assertPrivateDir } from '../lib/delegatedClient.mjs'
import { REQUIRED_LOG_SOURCES } from './accept-log-audit.mjs'
import { MAX_CAPTURE_BYTES, publishAtomically, runWindow } from './accept-log-intake.mjs'

export const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
export const API_ORIGIN = 'https://api.supabase.com'
export const ROW_LIMIT = 1000
export const TOKEN_ENV = 'SUPABASE_ACCESS_TOKEN'
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const TIMEOUT_MS = 60_000
const TOKEN_RE = /^[\x21-\x7e]{20,512}$/

// Top-level aliases the audit recognizes. Values in log_attributes are strings;
// a missing key reads as '', so nullIf keeps it out (the audit ignores null).
const ALIASES = [
  "nullIf(log_attributes['request.path'], '') as pathname",
  "toInt32OrNull(nullIf(log_attributes['response.status_code'], '')) as status_code",
  "nullIf(log_attributes['execution_id'], '') as execution_id",
  "nullIf(log_attributes['function_id'], '') as function_id",
]

/** The two queries for one source. `source` is one of the four fixed names. */
export function queriesFor(source) {
  if (!REQUIRED_LOG_SOURCES.includes(source)) throw new ClientError('unknown source')
  return {
    rows: `select *, ${ALIASES.join(', ')} from logs where source = '${source}' order by timestamp asc limit ${ROW_LIMIT}`,
    count: `select count(*) as total_count from logs where source = '${source}'`,
  }
}

/**
 * The token from a piped stdin (at most 1 KiB, one line). Refuses a TTY, an
 * empty pipe (the credential reader failed), or the token in the environment.
 * `fd`, `env` and `isTty` are injectable for tests.
 */
export function takeTokenFromStdin({ fd = 0, env = process.env, isTty = isatty } = {}) {
  if (env[TOKEN_ENV] !== undefined) throw new ClientError(`refusing: ${TOKEN_ENV} is set in the environment; pipe the token on stdin instead`)
  if (isTty(fd)) throw new ClientError('refusing: stdin is a terminal; pipe the token from the credential reader')
  const buf = Buffer.alloc(1025)
  let n = 0
  try {
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null)
      if (got === 0) break
      n += got
      if (n > 1024) throw new ClientError('refusing: stdin is longer than a token')
    }
  } catch (e) {
    if (e instanceof ClientError) throw e
    throw new ClientError('refusing: cannot read the token from stdin')
  }
  const token = buf.subarray(0, n).toString('utf8').replace(/\r?\n$/, '')
  buf.fill(0)
  if (!TOKEN_RE.test(token)) throw new ClientError('refusing: no token on stdin (did the credential reader fail?)')
  return token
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
export async function fetchSources({ dir: given, token, projectRef = E2E_PROJECT_REF, fetchImpl = globalThis.fetch, now = () => Date.now(), captureCap = MAX_CAPTURE_BYTES }) {
  if (projectRef !== E2E_PROJECT_REF) throw new ClientError('refusing: project ref is not the E2E project')
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw new ClientError('refusing: no token')
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const win = runWindow(dir)
  if (now() < win.earliestFetchMs) throw new ClientError(`refusing: before fetch_not_before ${new Date(win.earliestFetchMs).toISOString()}`)
  const fromIso = new Date(win.fromMs).toISOString()
  const toIso = new Date(win.toMs).toISOString()
  const captureDir = path.join(dir, 'capture')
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
    if (args.length === 3 && args[0] === '--token-stdin' && args[1] === '--project-ref') projectRef = args[2]
    else if (!(args.length === 1 && args[0] === '--token-stdin')) {
      throw new ClientError('usage: <credential reader> | accept-log-fetch.mjs --token-stdin [--project-ref yqjtawffpesplqyurlpj]')
    }
    if (projectRef !== E2E_PROJECT_REF) throw new ClientError('refusing: project ref is not the E2E project')
    const token = takeTokenFromStdin()
    const results = await fetchSources({ dir: process.env.TF_CHANNEL_DIR, token, projectRef })
    for (const r of results) {
      console.log(`fetch: ${r.source} ${r.label}${r.rows === undefined ? '' : ` rows=${r.rows} count=${r.count ?? 'unknown'}`}`)
    }
    if (results.some(r => r.label !== 'ok' && r.label !== 'exists')) process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'log fetch failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
