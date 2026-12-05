#!/usr/bin/env node
// Offline de-risk (Row 11, R11-6): does hosted logging keep a client's
// User-Agent value exactly? Reads an already-fetched bundle in a private
// channel dir and compares IN MEMORY; prints only labels, counts and lengths,
// never a User-Agent or any other value.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<dir> \
//     node scripts/agents/ua-preservation-check.mjs [logs.fetched.json|logs.wide.json]
//
// The verdict needs the exact UA the client SENT, recorded at send time
// (`normal-accept.json`/`correlation.json` field `accept_user_agent`). The
// normal-only runner records none and sets no UA, so for its runs the verdict
// is `unknown`. As side evidence only, it learns this Node's default fetch UA
// from a LOOPBACK-only request (127.0.0.1; nothing leaves the machine) and
// counts logged rows whose UA equals it.

import path from 'node:path'
import http from 'node:http'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { ClientError, assertPrivateDir } from '../lib/delegatedClient.mjs'

const ROUTE = '/functions/v1/delegated-counterpart-accept'
const MAX_BYTES = 48 * 1024 * 1024

function readPrivateJson(file, label) {
  let fd
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) } catch { throw new ClientError(`missing:${label}`) }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new ClientError(`unsafe_file:${label}`)
    const buf = Buffer.alloc(MAX_BYTES + 1)
    let n = 0
    for (;;) { const got = readSync(fd, buf, n, buf.length - n, null); if (got === 0) break; n += got; if (n > MAX_BYTES) throw new ClientError(`oversized:${label}`) }
    return JSON.parse(buf.subarray(0, n).toString('utf8'))
  } catch (e) { throw e instanceof ClientError ? e : new ClientError(`malformed:${label}`) } finally { closeSync(fd) }
}

/** This Node's default fetch User-Agent, observed on a loopback-only server. */
export async function nodeDefaultUserAgent() {
  const server = http.createServer((req, res) => { server.seen = req.headers['user-agent'] ?? null; res.end('ok') })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  try {
    const { port } = server.address()
    await (await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: 'x' }, body: '{}' })).text()
    return server.seen
  } finally { server.close() }
}

const uaOf = row => {
  const a = row?.log_attributes && typeof row.log_attributes === 'object' ? row.log_attributes : {}
  const v = a['request.headers.user_agent'] ?? row?.request?.headers?.user_agent
  return typeof v === 'string' ? v : null
}
const isRoute201 = row => {
  const a = row?.log_attributes ?? {}
  const p = a['request.pathname'] ?? row?.pathname
  const s = Number(a['response.status_code'] ?? row?.status_code)
  return p === ROUTE && s === 201
}

/** Compare in memory; returns labels and numbers only. */
export function compare({ bundle, sentUa, defaultUa }) {
  const fe = bundle?.sources?.function_edge_logs?.rows ?? []
  const anchors = fe.filter(isRoute201)
  const anchorUas = anchors.map(uaOf)
  const allRows = Object.values(bundle?.sources ?? {}).flatMap(s => (Array.isArray(s?.rows) ? s.rows : []))
  const withUa = allRows.map(uaOf).filter(v => v !== null)
  return {
    route201Rows: anchors.length,
    anchorUaPresent: anchorUas.filter(v => v !== null).length,
    anchorUaLengths: anchorUas.filter(v => v !== null).map(v => v.length),
    preserved: sentUa ? (anchors.length === 1 && anchorUas[0] === sentUa ? 'yes' : anchors.length === 1 ? 'no' : 'unknown') : 'unknown',
    sentRecorded: Boolean(sentUa),
    defaultUaLength: defaultUa ? defaultUa.length : 0,
    anchorEqualsNodeDefault: anchors.length === 1 && defaultUa ? (anchorUas[0] === defaultUa ? 'yes' : 'no') : 'n/a',
    rowsWithUa: withUa.length,
    rowsUaEqualNodeDefault: defaultUa ? withUa.filter(v => v === defaultUa).length : 0,
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    const dir = assertPrivateDir(process.env.TF_CHANNEL_DIR)
    const name = process.argv[2] ?? 'logs.fetched.json'
    if (!['logs.fetched.json', 'logs.wide.json'].includes(name)) throw new ClientError('usage: ua-preservation-check.mjs [logs.fetched.json|logs.wide.json]')
    const bundle = readPrivateJson(path.join(dir, name), name)
    let state = null
    for (const f of ['normal-accept.json', 'correlation.json']) { try { state = readPrivateJson(path.join(dir, f), f); break } catch { /* next */ } }
    const sentUa = typeof state?.accept_user_agent === 'string' ? state.accept_user_agent : null
    const r = compare({ bundle, sentUa, defaultUa: await nodeDefaultUserAgent() })
    console.log(`bundle=${name} route_201_rows=${r.route201Rows} anchor_ua_present=${r.anchorUaPresent} anchor_ua_lengths=${r.anchorUaLengths.join(',') || 'none'}`)
    console.log(`sent_ua_recorded=${r.sentRecorded ? 'yes' : 'no'} node_default_ua_length=${r.defaultUaLength} anchor_equals_node_default=${r.anchorEqualsNodeDefault} rows_with_ua=${r.rowsWithUa} rows_ua_equal_node_default=${r.rowsUaEqualNodeDefault}`)
    console.log(`ua_value_preserved: ${r.preserved}`)
  })().catch(e => { console.error(e instanceof ClientError ? e.message : 'ua check failed (nothing printed from it)'); process.exit(1) })
}
