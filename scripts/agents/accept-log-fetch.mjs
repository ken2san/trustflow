#!/usr/bin/env node
// Hosted log fetch for the positive log audit (Row 11, R11-6). Kenji runs it;
// workers never do, because it needs his Supabase Management API token.
//
//   SUPABASE_ACCESS_TOKEN="$(op read '<Kenji's op:// reference>')" \
//     TF_CHANNEL_DIR=/tmp/tf-r116-normal.yVuSY8 node scripts/agents/accept-log-fetch.mjs
//
// The token is read from SUPABASE_ACCESS_TOKEN once, removed from this
// process's environment, and only ever sent as the Authorization header to
// https://api.supabase.com. It is never written, printed, or put in a URL.
//
// For each of the four sources it makes exactly two GET requests to
// /v1/projects/yqjtawffpesplqyurlpj/analytics/endpoints/logs, both over the
// run window from scripts/agents/accept-log-intake.mjs (runWindow), both
// filtered ONLY by `source`:
//   1. rows:  select * (plus top-level aliases the audit reads) ... limit ROW_LIMIT
//   2. count: select count(*) ... (separate completeness evidence, v3 recipe)
// It refuses to start before the window's fetch-not-before time, and refuses
// any project ref other than E2E.
//
// Each successful rows response becomes <dir>/capture/<source>.json (0700 dir,
// 0600 file, staged then linked: never overwritten). An existing capture is
// skipped untouched, so a rerun fetches only what is missing. Completeness is
// recorded as {method: "count_query", total_count} only when the count query
// returned one integer; otherwise {method: "unknown"} and `truncated: null`,
// and the intake rejects it. `truncated: false` is written only when the
// count equals the rows returned and that is below the limit.
//
// Output: one line per source with a status label and row/count numbers, never
// a row, value, URL with parameters, or the token.

import path from 'node:path'
import { lstatSync, mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, assertPrivateDir } from '../lib/delegatedClient.mjs'
import { REQUIRED_LOG_SOURCES } from './accept-log-audit.mjs'
import { publishAtomically, runWindow } from './accept-log-intake.mjs'

export const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
export const API_ORIGIN = 'https://api.supabase.com'
export const ROW_LIMIT = 1000
export const TOKEN_ENV = 'SUPABASE_ACCESS_TOKEN'
const TIMEOUT_MS = 60_000
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024

// Top-level aliases the audit recognizes. Values in log_attributes are strings;
// a missing key reads as '', so nullIf keeps it out (the audit ignores null).
// Key names are not verified against hosted output: a wrong one stays null and
// the audit fails closed (missing anchor), never a false pass.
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

/** Read the token once and remove it from the environment. */
export function takeToken(env = process.env) {
  const token = env[TOKEN_ENV]
  delete env[TOKEN_ENV]
  if (typeof token !== 'string' || !/^\S{20,512}$/.test(token)) throw new ClientError(`${TOKEN_ENV} is not set (or not a token)`)
  return token
}

/** One GET to the logs endpoint. Returns { ok, rows } or { ok: false, label }; never throws text from the wire. */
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
  if (!res || res.status !== 200) return { ok: false, label: `http_${Number.isInteger(res?.status) ? res.status : 'unknown'}` }
  let text
  try { text = await res.text() } catch { return { ok: false, label: 'read_error' } }
  if (typeof text !== 'string' || text.length > MAX_RESPONSE_BYTES) return { ok: false, label: 'oversized_response' }
  let body
  try { body = JSON.parse(text) } catch { return { ok: false, label: 'not_json' } }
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
 * Fetch all four sources into <dir>/capture/. Returns per-source results with
 * labels and numbers only.
 */
export async function fetchSources({ dir: given, token, projectRef = E2E_PROJECT_REF, fetchImpl = globalThis.fetch, now = () => Date.now() }) {
  if (projectRef !== E2E_PROJECT_REF) throw new ClientError('refusing: project ref is not the E2E project')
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
    const countRes = await query({ fetchImpl, token, projectRef, sql: q.count, fromIso, toIso })
    const total = countRes.ok ? countFrom(countRes.rows) : null
    const rows = rowsRes.rows
    const proven = total !== null
    const container = {
      source, status: 'ok', project_ref: projectRef, window_from: fromIso, window_to: toIso, fetched_at: fetchedAt,
      row_limit: ROW_LIMIT,
      truncated: proven && total === rows.length && rows.length < ROW_LIMIT ? false : null,
      completeness: proven ? { method: 'count_query', total_count: total } : { method: 'unknown' },
      rows,
    }
    const published = publishAtomically(captureDir, file, JSON.stringify(container))
    results.push({ source, label: published === 'published' ? (proven ? 'ok' : `ok_count_${countRes.ok ? 'unreadable' : countRes.label}`) : published,
      rows: rows.length, count: total })
  }
  return results
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    process.umask(0o077)
    const args = process.argv.slice(2)
    let projectRef = E2E_PROJECT_REF
    if (args.length === 2 && args[0] === '--project-ref') projectRef = args[1]
    else if (args.length !== 0) throw new ClientError('usage: accept-log-fetch.mjs [--project-ref yqjtawffpesplqyurlpj]')
    if (projectRef !== E2E_PROJECT_REF) throw new ClientError('refusing: project ref is not the E2E project')
    const token = takeToken()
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
