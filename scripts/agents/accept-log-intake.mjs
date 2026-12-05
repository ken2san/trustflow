#!/usr/bin/env node
// Local intake for the positive log audit (Row 11, R11-6): turns four private
// per-source captures into the `logs.fetched.json` bundle that
// scripts/agents/accept-log-audit.mjs reads. It fetches nothing.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/accept-log-intake.mjs --window     # non-secret fetch parameters
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/accept-log-intake.mjs              # assemble the bundle
//
// --window prints only what a fetch may use as filters: the E2E project ref,
// the four source names, the route path, and the UTC window computed from the
// runner's normal-accept.json (from started_at - 5s, so the invitation preview
// is inside it, to finished_at + 60s), plus the earliest fetch time. Never a
// grant, invite, hash, address or token.
//
// Assembly reads <dir>/capture/ (0700) holding exactly one 0600 file per
// source, <source>.json:
//   { "source": "<name>", "status": "ok", "project_ref": "<E2E ref>",
//     "window_from": ISO, "window_to": ISO, "fetched_at": ISO,
//     "row_limit": <int the query used>, "truncated": false,
//     "completeness": { "method": "count_query", "total_count": <int> },
//     "rows": [ ... ] }
// `completeness` is affirmative evidence, not inferred from success or row
// count: a SEPARATE count(*) over the same source and window, recorded by the
// fetcher. Anything else (missing, another method, unknown) is rejected.
// The bundle is staged in a private temp file and published with link(2), so
// <dir>/logs.fetched.json (0600) appears complete or not at all, and an
// existing one is never replaced. It fails closed, publishing nothing, on any
// of: missing / malformed / non-regular / oversized capture (reads are capped
// at the per-file and remaining aggregate budget, counted in actual bytes), a
// wrong source or project, status not ok, a window not covering the run
// window or longer than 24 h, truncation (claimed or unstated, OR
// rows.length >= row_limit), completeness not proven (rows.length !==
// total_count), a row timestamp in an unrecognized format, or a row that
// already has a `timestamp_raw` field normalization would overwrite.
// Timestamps are normalized to ISO UTC (the audit parses only ISO): ISO with
// Z/offset is kept; `YYYY-MM-DD HH:MM:SS[.f]` (ClickHouse, no zone) is read as
// UTC; an integer in the epoch-microsecond range is converted. The original is
// kept as `timestamp_raw`. Nothing else in a row is changed.
// Output: category labels and row counts only, never a value or a row.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readSync, unlinkSync, writeSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, RUN_ID, UUID, assertPrivateDir } from '../lib/delegatedClient.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { INGEST_LAG_MS, REQUIRED_LOG_SOURCES, ROUTE_PATH, WINDOW_AFTER_MS, WINDOW_BEFORE_MS } from './accept-log-audit.mjs'

const E2E_PROJECT_REF = 'yqjtawffpesplqyurlpj'
export const MAX_CAPTURE_BYTES = 16 * 1024 * 1024
export const MAX_TOTAL_BYTES = 48 * 1024 * 1024
export const MAX_ROWS = 10_000
export const MAX_WINDOW_MS = 24 * 60 * 60 * 1000
export const BUNDLE_FILE = 'logs.fetched.json'
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const NAIVE_UTC = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?$/

/**
 * A regular 0600 file owned by this user, opened without following a symlink
 * and without blocking (a FIFO or device is rejected, never waited on). Reads
 * at most maxBytes + 1 sentinel byte and counts the bytes actually read.
 */
function readPrivateFile(filePath, label, maxBytes) {
  let fd
  try { fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch {
    throw new ClientError(`missing:${label}`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new ClientError(`unsafe_file:${label}`)
    const buf = Buffer.alloc(Math.max(0, maxBytes) + 1)
    let n = 0
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null)
      if (got === 0) break
      n += got
      if (n > maxBytes) throw new ClientError(`oversized:${label}`)
    }
    return { text: buf.subarray(0, n).toString('utf8'), bytes: n }
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`unreadable:${label}`)
  } finally {
    closeSync(fd)
  }
}

const parseZoned = v => (typeof v === 'string' && ISO_ZONED.test(v) ? Date.parse(v) : NaN)

/** The run window from normal-accept.json (non-secret fields only). */
export function runWindow(dir) {
  let s
  try { s = JSON.parse(readPrivateFile(path.join(dir, 'normal-accept.json'), 'normal-accept.json', 65_536).text) } catch (e) {
    throw e instanceof ClientError ? e : new ClientError('malformed:normal-accept.json')
  }
  const run = parseZoned(s?.started_at)
  const sent = parseZoned(s?.accept_sent_at)
  const end = parseZoned(s?.finished_at)
  if (s?.mode !== 'normal-only' || s?.outcome !== 'accepted' || !UUID.test(String(s?.contract_id))
    || ![run, sent, end].every(Number.isFinite) || run > sent || sent > end) {
    throw new ClientError('malformed:normal-accept.json')
  }
  const from = Math.floor((run - WINDOW_BEFORE_MS) / 1000) * 1000
  const to = Math.ceil((end + WINDOW_AFTER_MS) / 1000) * 1000
  return { fromMs: from, toMs: to, earliestFetchMs: to + INGEST_LAG_MS }
}

const CANARY_UA_RE = /^trustflow-r116-canary\/[0-9a-f]{32}$/

/**
 * The window of a formal R3 run (Row 11, R11-6 §10c R3), from the reviewed
 * harness's own non-secret <dir>/correlation.json (counterpart-accept-agent.mjs):
 * [started_at - 5 s, finished_at + 60 s], the same margins the harness's
 * --check-logs applies. Validates the fields that check requires (run,
 * grant_id, route path, canary User-Agent marker) and, more strictly, a zoned
 * finished_at at or after started_at: an interrupted run (no finished_at) is a
 * §7a case, not a log fetch. Refuses a dir that also holds a normal-only run
 * (normal-accept.json), so the two kinds of evidence never mix.
 */
export function r3Window(dir) {
  let exists = true
  try { lstatSync(path.join(dir, 'normal-accept.json')) } catch { exists = false }
  if (exists) throw new ClientError('refusing: this channel dir holds a normal-only run; R3 needs its own dir')
  let c
  try { c = JSON.parse(readPrivateFile(path.join(dir, 'correlation.json'), 'correlation.json', 65_536).text) } catch (e) {
    throw e instanceof ClientError ? e : new ClientError('malformed:correlation.json')
  }
  const run = parseZoned(c?.started_at)
  const end = parseZoned(c?.finished_at)
  if (!RUN_ID.test(c?.run ?? '') || !UUID.test(c?.grant_id ?? '') || c?.path !== ROUTE_PATH
    || !CANARY_UA_RE.test(c?.canary_user_agent ?? '') || !Number.isFinite(run) || !Number.isFinite(end) || end < run) {
    throw new ClientError('malformed:correlation.json')
  }
  const from = Math.floor((run - WINDOW_BEFORE_MS) / 1000) * 1000
  const to = Math.ceil((end + WINDOW_AFTER_MS) / 1000) * 1000
  return { fromMs: from, toMs: to, earliestFetchMs: to + INGEST_LAG_MS }
}

export const WIDE_CAPTURE_DIR = 'capture-wide'
export const WIDE_BUNDLE_FILE = 'logs.wide.json'

/**
 * An explicit privacy-scan window (e.g. a run's whole fixture window), from two
 * zoned ISO timestamps. It is widened, never narrowed, to include this run's
 * runner window (runWindow), so it always covers the run itself; the result
 * must be at most 24 h. Returns { fromMs, toMs, earliestFetchMs }.
 */
export function wideWindow(dir, fromIso, toIso) {
  const from = parseZoned(fromIso)
  const to = parseZoned(toIso)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new ClientError('refusing: --wide needs two zoned ISO timestamps, from < to')
  const run = runWindow(dir)
  const fromMs = Math.min(Math.floor(from / 1000) * 1000, run.fromMs)
  const toMs = Math.max(Math.ceil(to / 1000) * 1000, run.toMs)
  if (toMs - fromMs > MAX_WINDOW_MS) throw new ClientError('refusing: the explicit window is longer than 24 h')
  return { fromMs, toMs, earliestFetchMs: toMs + INGEST_LAG_MS }
}

/** A row timestamp as ISO UTC, or null when the format is not one we read unambiguously. */
export function normalizeTimestamp(v) {
  if (typeof v === 'string') {
    if (ISO_ZONED.test(v)) return Number.isFinite(Date.parse(v)) ? v : null
    const m = NAIVE_UTC.exec(v)
    if (m) {
      const ms = Date.parse(`${m[1]}T${m[2]}.${(m[3] ?? '0').padEnd(3, '0').slice(0, 3)}Z`)
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null
    }
    return null
  }
  // Epoch microseconds only (2001..2286); milliseconds or seconds are ambiguous here.
  if (Number.isSafeInteger(v) && v >= 1e15 && v < 1e16) return new Date(Math.floor(v / 1000)).toISOString()
  return null
}

/** Validate one capture against the run window; returns a bundle source or failure labels. */
function intakeSource(name, raw, win, nowMs) {
  const fail = []
  let c
  try { c = JSON.parse(raw) } catch { return { fail: [`malformed:${name}`] } }
  if (!c || typeof c !== 'object' || Array.isArray(c) || c.source !== name || !Array.isArray(c.rows)) return { fail: [`malformed:${name}`] }
  if (c.status !== 'ok') fail.push(`status_not_ok:${name}`)
  if (c.project_ref !== E2E_PROJECT_REF) fail.push(`wrong_project:${name}`)
  const from = parseZoned(c.window_from)
  const to = parseZoned(c.window_to)
  const fetched = parseZoned(c.fetched_at)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > win.fromMs || to < win.toMs) fail.push(`window_not_covered:${name}`)
  else if (to - from > MAX_WINDOW_MS) fail.push(`window_too_long:${name}`)
  if (!Number.isFinite(fetched) || fetched < win.earliestFetchMs || fetched > nowMs + 60_000) fail.push(`stale_or_early_fetch:${name}`)
  if (!Number.isSafeInteger(c.row_limit) || c.row_limit <= 0) fail.push(`malformed:${name}`)
  else if (c.truncated !== false || c.rows.length >= c.row_limit) fail.push(`truncated:${name}`)
  if (c.rows.length > MAX_ROWS) fail.push(`oversized:${name}`)
  const proof = c.completeness
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) || proof.method !== 'count_query'
    || !Number.isSafeInteger(proof.total_count) || proof.total_count < 0 || proof.total_count !== c.rows.length) {
    fail.push(`completeness_unproven:${name}`)
  }
  if (fail.length) return { fail }

  let badTs = 0
  let collision = 0
  const rows = c.rows.map(r => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) { badTs += 1; return r }
    const iso = normalizeTimestamp(r.timestamp)
    if (iso === null) { badTs += 1; return r }
    if (iso === r.timestamp) return r
    if (Object.hasOwn(r, 'timestamp_raw')) { collision += 1; return r }
    return { ...r, timestamp: iso, timestamp_raw: r.timestamp }
  })
  if (badTs) fail.push(`timestamp_unrecognized:${name}`)
  if (collision) fail.push(`field_collision:${name}`)
  if (fail.length) return { fail }
  return { source: { status: 'ok', project_ref: E2E_PROJECT_REF, fetched_at: c.fetched_at, window_from: c.window_from,
    window_to: c.window_to, truncated: false, row_limit: c.row_limit, completeness: { method: 'count_query', total_count: proof.total_count }, rows } }
}

/**
 * Stage `content` in a private temp file in `dir`, then publish it as `name`
 * with link(2): atomic, and it fails (never clobbers) if `name` exists. The
 * temp file is removed on every path. `write` is injectable for tests.
 */
export function publishAtomically(dir, name, content, { write = writeSync } = {}) {
  const tmp = path.join(dir, `.${name}.${randomBytes(8).toString('hex')}.tmp`)
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  try {
    try {
      const data = Buffer.from(content, 'utf8')
      let off = 0
      while (off < data.length) {
        const n = write(fd, data, off, data.length - off)
        if (!Number.isInteger(n) || n <= 0) throw new Error('no write progress')
        off += n
      }
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try { linkSync(tmp, path.join(dir, name)) } catch (e) {
      if (e?.code === 'EEXIST') return 'bundle_exists'
      throw e
    }
    return 'published'
  } catch {
    return 'publish_failed'
  } finally {
    try { unlinkSync(tmp) } catch { /* already gone */ }
  }
}

/**
 * Assemble <dir>/logs.fetched.json from <dir>/capture/*.json. Returns
 * { ok, labels, counts }; writes the bundle only when ok.
 */
export function assembleBundle({ dir: given, nowMs = Date.now(), write, limits = { file: MAX_CAPTURE_BYTES, total: MAX_TOTAL_BYTES },
  window = null, captureName = 'capture', bundleName = BUNDLE_FILE }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const win = window ?? runWindow(dir)
  const captureDir = assertPrivateDir(path.join(dir, captureName))
  const labels = []
  const counts = {}
  const sources = {}
  let total = 0
  for (const name of REQUIRED_LOG_SOURCES) {
    const budget = Math.min(limits.file, limits.total - total)
    let file
    try { file = readPrivateFile(path.join(captureDir, `${name}.json`), name, budget) } catch (e) {
      if (!(e instanceof ClientError)) throw e
      labels.push(e.message)
      // Any oversized read consumed up to its cap + 1 byte without returning a
      // count, so the aggregate budget can no longer be trusted: stop here.
      if (e.message === `oversized:${name}`) {
        if (budget < limits.file) labels.push('oversized:total')
        break
      }
      continue
    }
    total += file.bytes
    const r = intakeSource(name, file.text, win, nowMs)
    if (r.fail) { labels.push(...r.fail); continue }
    sources[name] = r.source
    counts[name] = r.source.rows.length
  }
  if (labels.length) return { ok: false, labels, counts }

  let exists = true
  try { lstatSync(path.join(dir, bundleName)) } catch { exists = false }
  if (exists) return { ok: false, labels: ['bundle_exists'], counts }
  const outcome = publishAtomically(dir, bundleName, JSON.stringify({ sources }), { write })
  return outcome === 'published' ? { ok: true, labels: [], counts } : { ok: false, labels: [outcome], counts }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    assertGrantOnly()
    const mode = process.argv.slice(2)
    if (!(mode.length === 0 || (mode.length === 1 && (mode[0] === '--window' || mode[0] === '--r3')) || (mode.length === 3 && mode[0] === '--wide'))) {
      throw new ClientError('usage: accept-log-intake.mjs [--window | --r3 | --wide <from ISO> <to ISO>]')
    }
    if (mode[0] === '--r3') {
      const dir = assertPrivateDir(process.env.TF_CHANNEL_DIR)
      const r = assembleBundle({ dir, window: r3Window(dir) })
      const counts = REQUIRED_LOG_SOURCES.filter(n => n in r.counts).map(n => `${n}:${r.counts[n]}`).join(',') || 'none'
      console.log(`intake (r3): ${r.ok ? 'READY' : 'FAIL'} (rows=${counts}, labels=${r.labels.length ? r.labels.join(',') : 'none'})`)
      if (!r.ok) process.exit(1)
    } else if (mode[0] === '--wide') {
      const dir = assertPrivateDir(process.env.TF_CHANNEL_DIR)
      const r = assembleBundle({ dir, window: wideWindow(dir, mode[1], mode[2]), captureName: WIDE_CAPTURE_DIR, bundleName: WIDE_BUNDLE_FILE })
      const counts = REQUIRED_LOG_SOURCES.filter(n => n in r.counts).map(n => `${n}:${r.counts[n]}`).join(',') || 'none'
      console.log(`intake (wide): ${r.ok ? 'READY' : 'FAIL'} (rows=${counts}, labels=${r.labels.length ? r.labels.join(',') : 'none'})`)
      if (!r.ok) process.exit(1)
    } else if (mode[0] === '--window') {
      const dir = assertPrivateDir(process.env.TF_CHANNEL_DIR)
      const w = runWindow(dir)
      console.log(`project_ref=${E2E_PROJECT_REF} sources=${REQUIRED_LOG_SOURCES.join(',')} route=${ROUTE_PATH}`)
      console.log(`window_from=${new Date(w.fromMs).toISOString()} window_to=${new Date(w.toMs).toISOString()} fetch_not_before=${new Date(w.earliestFetchMs).toISOString()}`)
    } else {
      const r = assembleBundle({ dir: process.env.TF_CHANNEL_DIR })
      const counts = REQUIRED_LOG_SOURCES.filter(n => n in r.counts).map(n => `${n}:${r.counts[n]}`).join(',') || 'none'
      console.log(`intake: ${r.ok ? 'READY' : 'FAIL'} (rows=${counts}, labels=${r.labels.length ? r.labels.join(',') : 'none'})`)
      if (!r.ok) process.exit(1)
    }
  } catch (e) {
    console.error(e instanceof ClientError ? e.message : 'log intake failed (unexpected error; nothing printed from it)')
    process.exit(1)
  }
}
