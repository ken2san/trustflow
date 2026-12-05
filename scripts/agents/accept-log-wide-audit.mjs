#!/usr/bin/env node
// Privacy-only exact-value audit of a run's EXPLICIT (wider) window (Row 11,
// R11-6), over <dir>/logs.wide.json from
// `accept-log-intake.mjs --wide <from> <to>`.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/accept-log-wide-audit.mjs --wide <from ISO> <to ISO> \
//       --floor edge_logs=N,function_edge_logs=N,function_logs=N,postgres_logs=N
//
// --floor is REQUIRED: independently recorded per-source row counts for
// exactly the --wide <from> <to> window (for normal-02, ADA's 09:39 ET
// aggregate: 8/2/4/4). The bundle must hold at least that many rows per source
// inside that window, or the result is UNVERIFIABLE (exit 1): retention loss
// cannot be detected otherwise, because a present-day count(*) agrees with
// whatever remains. Meeting the floors is a lower bound, not row identity.
//
// NOT R3 GATE EVIDENCE and NOT run-bound: no anchor and no join are attempted.
// A pass says only that no captured row in the window holds this run's grant
// token, secret windows, sha256(secret), invite, sha256(invite), counterpart
// address, guest token or grant/guest header value (raw or URL-decoded). Keys
// held only in memory during the run (e.g. a service_role key) cannot be
// scanned for by value, and a pass does not cover them.
// Output: category labels and counts only.

import path from 'node:path'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, assertPrivateDir } from '../lib/delegatedClient.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { REQUIRED_LOG_SOURCES, auditWindowPrivacy } from './accept-log-audit.mjs'
import { MAX_TOTAL_BYTES, WIDE_BUNDLE_FILE, wideWindow } from './accept-log-intake.mjs'

export const NOT_GATE_EVIDENCE = 'privacy-only scan of an explicit window: NOT R3 gate evidence; no anchor, no run binding; in-memory keys not scannable'

/** The wide bundle: a 0600 regular file owned by this user, no symlink, no blocking, bounded. */
function readWideBundle(dir) {
  let fd
  try { fd = openSync(path.join(dir, WIDE_BUNDLE_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch {
    throw new ClientError(`missing:${WIDE_BUNDLE_FILE}`)
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new ClientError(`unsafe_file:${WIDE_BUNDLE_FILE}`)
    const buf = Buffer.alloc(MAX_TOTAL_BYTES + 1)
    let n = 0
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null)
      if (got === 0) break
      n += got
      if (n > MAX_TOTAL_BYTES) throw new ClientError(`oversized:${WIDE_BUNDLE_FILE}`)
    }
    return JSON.parse(buf.subarray(0, n).toString('utf8'))
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`malformed:${WIDE_BUNDLE_FILE}`)
  } finally {
    closeSync(fd)
  }
}

/** `edge_logs=8,function_edge_logs=2,...` → { source: n } for exactly the four sources, or null. */
export function parseFloors(text) {
  if (typeof text !== 'string' || !/^[a-z_]+=\d{1,6}(,[a-z_]+=\d{1,6})*$/.test(text)) return null
  const floors = {}
  for (const part of text.split(',')) {
    const [name, n] = part.split('=')
    if (!REQUIRED_LOG_SOURCES.includes(name) || name in floors) return null
    floors[name] = Number(n)
  }
  return Object.keys(floors).length === REQUIRED_LOG_SOURCES.length ? floors : null
}

/**
 * Read the wide bundle and audit it over the validated explicit window, with
 * coverage floors bound to exactly [from, to) as given (before widening).
 */
export function runWideAudit({ dir: given, fromIso, toIso, floorsText, nowMs = Date.now() }) {
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const window = wideWindow(dir, fromIso, toIso)
  const floors = parseFloors(floorsText)
  const coverage = floors ? { fromMs: Date.parse(fromIso), toMs: Date.parse(toIso), floors } : null
  return auditWindowPrivacy({ dir, logs: readWideBundle(dir), window, coverage, nowMs })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    assertGrantOnly()
    const args = process.argv.slice(2)
    if (!(args.length === 5 && args[0] === '--wide' && args[3] === '--floor')) {
      throw new ClientError('usage: accept-log-wide-audit.mjs --wide <from ISO> <to ISO> --floor edge_logs=N,function_edge_logs=N,function_logs=N,postgres_logs=N')
    }
    const r = runWideAudit({ dir: process.env.TF_CHANNEL_DIR, fromIso: args[1], toIso: args[2], floorsText: args[4] })
    console.log(NOT_GATE_EVIDENCE)
    console.log(`logs (wide): ${r.verdict} (scope=${r.scope}, sources=${r.sourcesChecked.length}/${REQUIRED_LOG_SOURCES.length}, findings=${r.findings.length ? r.findings.join(',') : 'none'}, coverage=${r.coverage.length ? r.coverage.join(',') : 'floors_met'})`)
    if (!r.ok) process.exit(1)
  } catch (e) {
    console.error(e instanceof ClientError ? e.message : 'wide log audit failed (unexpected error; nothing printed from it)')
    process.exit(1)
  }
}
