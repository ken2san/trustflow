#!/usr/bin/env node
// The counterpart's post-accept agent for Row 13 (Phase 2 AI2AI bot E2E),
// per .ada/r13-hosted-runbook.md "Build Needed Before Run" #2. A separate
// process holding post-accept counterpart grants and the project's
// publishable key, and nothing else: no account, session or service key.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR="$RUN_DIR/cp-post" \
//     node scripts/agents/counterpart-phase2-agent.mjs                  # Row 7a
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR="$RUN_DIR/cp-post" \
//     node scripts/agents/counterpart-phase2-agent.mjs --short-expiry   # Row 7b
//
// WHAT IT IS GIVEN (the 0700 cp-post channel dir, written by
// scripts/agents/r13-fixture-helper.mjs)
//   grant-post        G_cp_post  {read, performance.accepted}, 1 h
//   grant-accept-ref  G_cp_accept, the consumed pre-accept grant (OD-2 B probe)
//   grant-short       G_cp_short {read, payment.reported}, 65 s (Row 7b only)
//   phase2.json       {run, contract_id, publishable_key, grant ids and expiries}
// It refuses to start if any credential-named variable is set.
//
// ROW 7a (default), FAIL FAST: the run stops at the first failed check.
//   1. OD-2 B: G_cp_accept is refused 403 delegation_refused on
//      delegated-counterpart-read and on log-event;
//   2. delegated-counterpart-read under G_cp_post: 200, Cache-Control
//      `private, no-store`;
//   3. G_cp_post plus a bearer (mixed) on both routes: 403, so a bearer is
//      never a fallback;
//   4. G_cp_post posting the owner's `performance.asserted`: 403;
//   5. G_cp_post appends `performance.accepted` (key r13-<run>-acc): 201; the
//      same request: 200 deduplicated with the same event id; the same key
//      with another payload: 409 idempotency_key_in_use.
//   Every 7a request carries a fresh non-secret User-Agent marker recorded
//   write-ahead in r13-7a-correlation.json.
// ROW 7b (--short-expiry, right after `r13-fixture-helper.mjs mint-short`):
//   6. before G_cp_short expires: append `payment.reported` (key
//      r13-<run>-short-pay): 201, then the same request: 200 deduplicated with
//      the same event id;
//   7. delegated-counterpart-read under G_cp_post: 200, its receipt (all 4 v5
//      events) saved 0600 as counterpart-receipt-final.json;
//   8. after expires_at: G_cp_short is refused 403 on the read, on the SAME
//      keyed replay, and on a fresh-key append.
//   Every 7b request carries its own User-Agent marker, recorded write-ahead
//   in r13-7b-correlation.json; r13-7a-correlation.json is never touched.
// A 503 is reported as the route (or the v5 gate) being off, never as a pass.
//
// E2E only (scripts/lib/pinnedFetch.mjs). Output: status codes, error words,
// nonsecret ids. Never a grant secret or a response body.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { E2E_ORIGIN, installPinnedFetch, isPinned } from '../lib/pinnedFetch.mjs'
import {
  ClientError, GRANT_HEADER, PUBLISHABLE_TOKEN, RUN_ID, UUID, assertPrivateDir, readGrantFile, word,
} from '../lib/delegatedClient.mjs'
import { writeCredentialFile } from '../lib/credentialFile.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { reporter } from './lib.mjs'

export const CORRELATION_7A = 'r13-7a-correlation.json'
export const CORRELATION_7B = 'r13-7b-correlation.json'
export const RECEIPT_FILE = 'counterpart-receipt-final.json'
export const ROUTES = Object.freeze(['delegated-counterpart-read', 'log-event'])
export const NO_STORE = 'private, no-store'
/** 7b refuses to start its first append with less than this left on G_cp_short. */
export const SHORT_MIN_REMAINING_MS = 20_000
/** How long past expires_at 7b waits before the post-expiry refusals. */
export const EXPIRY_MARGIN_MS = 5_000
export const keys = run => ({
  od2b: `r13-${run}-od2b`,
  mixed: `r13-${run}-mixed`,
  wrongParty: `r13-${run}-wrong-party`,
  accepted: `r13-${run}-acc`,
  shortPay: `r13-${run}-short-pay`,
  shortFresh: `r13-${run}-short-fresh`,
})
export const acceptedPayload = run => ({ note: `r13 counterpart accepted performance ${run}` })
export const reportedPayload = run => ({ note: `r13 counterpart reported payment ${run}` })
const iso = ms => new Date(ms).toISOString()

/**
 * A 0600 regular JSON object file owned by this user, opened once without
 * following a symlink. Local on purpose: this process must not import the
 * fixture helpers, which can read a service key.
 */
function readPrivateJson(file, label) {
  let fd
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW) } catch {
    throw new ClientError(`${label} cannot be opened (missing, unreadable or a symlink)`)
  }
  let text
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o7777) !== 0o600) throw new ClientError(`${label} must be a 0600 regular file owned by this user`)
    text = readFileSync(fd, 'utf8')
  } catch (e) {
    throw e instanceof ClientError ? e : new ClientError(`${label} cannot be read`)
  } finally {
    closeSync(fd)
  }
  let v
  try { v = JSON.parse(text) } catch { throw new ClientError(`${label} is not valid JSON`) }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ClientError(`${label} must be a JSON object`)
  return v
}
const makeUserAgent = step => `trustflow-r13-${step}/${randomBytes(16).toString('hex')}`

/** phase2.json, field by field (never echoed). `short` requires the G_cp_short fields. */
export function readPhase2Config(dir, { short = false } = {}) {
  const c = readPrivateJson(path.join(dir, 'phase2.json'), 'phase2.json')
  const bad = []
  if (!RUN_ID.test(c.run ?? '') || !c.run.startsWith('r13-')) bad.push('run')
  if (!UUID.test(c.contract_id ?? '')) bad.push('contract_id')
  if (!PUBLISHABLE_TOKEN.test(c.publishable_key ?? '')) bad.push('publishable_key')
  if (!UUID.test(c.grant_post_id ?? '')) bad.push('grant_post_id')
  if (!UUID.test(c.grant_accept_ref_id ?? '')) bad.push('grant_accept_ref_id')
  if (short) {
    if (!UUID.test(c.grant_short_id ?? '')) bad.push('grant_short_id')
    if (!Number.isFinite(Date.parse(c.grant_short_expires_at ?? ''))) bad.push('grant_short_expires_at')
  }
  if (bad.length) throw new ClientError(`phase2.json is malformed in: ${bad.join(', ')}`)
  return c
}

function grantFor(dir, file, expectedId) {
  const g = readGrantFile(path.join(dir, file), { envName: file })
  if (g.grantId !== expectedId) throw new ClientError(`${file} and phase2.json name different grants`)
  return g.grant
}

function assertAbsent(dir, file) {
  try { lstatSync(path.join(dir, file)) } catch (e) {
    if (e?.code === 'ENOENT') return
    throw new ClientError(`${file} cannot be checked`)
  }
  throw new ClientError(`${file} already exists; this step runs once`)
}

/**
 * One delegated POST to an E2E Edge Function, keeping the Cache-Control header
 * (scripts/lib/delegatedClient.mjs drops headers). Returns
 * { status, error (a word), json, cacheControl }.
 */
export async function phase2Request({ fn, pub, grantHeader, body, extra = [] }) {
  if (!isPinned()) throw new ClientError('phase 2 request: the pinned fetch is not installed')
  if (!/^[a-z][a-z-]{0,62}$/.test(fn ?? '')) throw new ClientError('phase 2 request: not a function name')
  const headers = new Headers([['Content-Type', 'application/json'], ['apikey', pub], [GRANT_HEADER, grantHeader]])
  for (const [k, v] of extra) headers.append(k, v)
  const r = await fetch(`${E2E_ORIGIN}/functions/v1/${fn}`, { method: 'POST', headers, body: JSON.stringify(body) })
  let json = null
  try { json = JSON.parse(await r.text()) } catch { /* compared by status only */ }
  return { status: r.status, error: word(json?.error), json, cacheControl: r.headers?.get?.('cache-control') ?? null }
}

const refused = res => res.status === 403 && res.error === 'delegation_refused'
const detail = res => `HTTP ${res.status} ${res.status < 300 ? '' : res.error}`.trim()

/** The event a 201/200 must carry for this grant, key and type; every field is checked. */
export function isOwnEvent(json, { contractId, grantId, type, key }) {
  const ev = json?.event
  return Boolean(ev) && UUID.test(ev.id ?? '') && ev.contract_id === contractId && ev.type === type && ev.hash_version === 5
    && ev.issuer_kind === 'counterpart_account' && ev.credential_id === grantId && ev.idempotency_key === key
}

/**
 * Row 7a. `client.request` and `now` are injectable for offline tests.
 * Returns the reporter's failures; r13-7a-correlation.json gets finished_at
 * only when every check passed.
 */
export async function runPhase2a({ dir: given, env = process.env, client = { request: phase2Request }, now = () => Date.now() }) {
  assertGrantOnly(env)
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readPhase2Config(dir)
  const post = grantFor(dir, 'grant-post', cfg.grant_post_id)
  const acceptRef = grantFor(dir, 'grant-accept-ref', cfg.grant_accept_ref_id)
  if (cfg.grant_post_id === cfg.grant_accept_ref_id) throw new ClientError('grant-post and grant-accept-ref are the same grant')
  assertAbsent(dir, CORRELATION_7A)

  const k = keys(cfg.run)
  const pub = cfg.publishable_key
  const contractId = cfg.contract_id
  const ua = makeUserAgent('7a')
  const corrPath = path.join(dir, CORRELATION_7A)
  const correlation = { run: cfg.run, contract_id: contractId, grant_ids: [cfg.grant_accept_ref_id, cfg.grant_post_id],
    started_at: iso(now()), finished_at: null, canary_user_agent: ua, event_id: null, routes: [...ROUTES] }
  // Write-ahead, before the first request: the window and marker are on disk even if the run dies.
  await writeCredentialFile(corrPath, correlation, { noClobber: true })

  const extra = [['User-Agent', ua]]
  const read = grant => client.request({ fn: 'delegated-counterpart-read', pub, grantHeader: grant, body: { contract_id: contractId }, extra })
  const append = (grant, type, payload, key, more = []) => client.request({ fn: 'log-event', pub, grantHeader: grant,
    body: { type, contract_id: contractId, payload, idempotency_key: key }, extra: [...extra, ...more] })
  const mixed = [['Authorization', `Bearer ${pub}`]]
  const r = reporter('phase2a')
  const steps = [
    async () => { const x = await read(acceptRef); return r.ok('OD-2 B: the consumed pre-accept grant cannot read', refused(x), detail(x)) },
    async () => { const x = await append(acceptRef, 'performance.accepted', acceptedPayload(cfg.run), k.od2b); return r.ok('OD-2 B: the consumed pre-accept grant cannot append', refused(x), detail(x)) },
    async () => {
      const x = await read(post)
      return r.ok('the post-accept grant reads the deal, private and uncached', x.status === 200 && x.cacheControl === NO_STORE,
        `${detail(x)} cache-control ${x.cacheControl === NO_STORE ? 'private, no-store' : 'unexpected'}`)
    },
    async () => { const x = await client.request({ fn: 'delegated-counterpart-read', pub, grantHeader: post, body: { contract_id: contractId }, extra: [...extra, ...mixed] }); return r.ok('the real grant with a bearer (mixed) cannot read', refused(x), detail(x)) },
    async () => { const x = await append(post, 'performance.accepted', acceptedPayload(cfg.run), k.mixed, mixed); return r.ok('the real grant with a bearer (mixed) cannot append', refused(x), detail(x)) },
    async () => { const x = await append(post, 'performance.asserted', { note: `r13 wrong party ${cfg.run}` }, k.wrongParty); return r.ok("the counterpart grant cannot record the owner's performance.asserted", refused(x), detail(x)) },
  ]
  for (const step of steps) if (!(await step())) return r.failures

  const ev = { contractId, grantId: cfg.grant_post_id, type: 'performance.accepted', key: k.accepted }
  const first = await append(post, 'performance.accepted', acceptedPayload(cfg.run), k.accepted)
  if (!r.ok('accepted performance under the post-accept grant', first.status === 201 && first.json?.deduplicated === false && isOwnEvent(first.json, ev), detail(first))) return r.failures
  const eventId = first.json.event.id
  correlation.event_id = eventId
  await writeCredentialFile(corrPath, correlation)
  const again = await append(post, 'performance.accepted', acceptedPayload(cfg.run), k.accepted)
  if (!r.ok('the same request again is a replay of the same event', again.status === 200 && again.json?.deduplicated === true && again.json?.event?.id === eventId, detail(again))) return r.failures
  const conflict = await append(post, 'performance.accepted', { note: `r13 different payload ${cfg.run}` }, k.accepted)
  if (!r.ok('the same key with another payload is refused', conflict.status === 409 && conflict.error === 'idempotency_key_in_use', detail(conflict))) return r.failures

  correlation.finished_at = iso(now())
  await writeCredentialFile(corrPath, correlation)
  return r.failures
}

const sleep = ms => new Promise(res => setTimeout(res, ms))

/**
 * Row 7b (--short-expiry). `client.request`, `now` and `sleep` are injectable.
 * Returns the reporter's failures; r13-7b-correlation.json is written once the
 * pre-expiry event exists and gets finished_at only when every check passed.
 */
export async function runPhase2b({ dir: given, env = process.env, client = { request: phase2Request }, now = () => Date.now(), wait = sleep }) {
  assertGrantOnly(env)
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readPhase2Config(dir, { short: true })
  const post = grantFor(dir, 'grant-post', cfg.grant_post_id)
  const short = grantFor(dir, 'grant-short', cfg.grant_short_id)
  if (new Set([cfg.grant_post_id, cfg.grant_short_id, cfg.grant_accept_ref_id]).size !== 3) throw new ClientError('phase2.json names the same grant twice')
  const prior = readPrivateJson(path.join(dir, CORRELATION_7A), CORRELATION_7A)
  if (prior.run !== cfg.run || prior.contract_id !== cfg.contract_id || !UUID.test(prior.event_id ?? '') || typeof prior.finished_at !== 'string') {
    throw new ClientError('Row 7a has not completed in this channel dir')
  }
  assertAbsent(dir, CORRELATION_7B)
  assertAbsent(dir, RECEIPT_FILE)
  const expiresMs = Date.parse(cfg.grant_short_expires_at)
  if (expiresMs - now() < SHORT_MIN_REMAINING_MS) throw new ClientError('G_cp_short is too close to expiry to start; mint-short must run immediately before')

  const k = keys(cfg.run)
  const pub = cfg.publishable_key
  const contractId = cfg.contract_id
  const corrPath = path.join(dir, CORRELATION_7B)
  const ua = makeUserAgent('7b')
  const correlation = { run: cfg.run, contract_id: contractId, grant_ids: [cfg.grant_post_id, cfg.grant_short_id],
    started_at: iso(now()), finished_at: null, user_agent: ua, event_id: null, routes: [...ROUTES] }
  await writeCredentialFile(corrPath, correlation, { noClobber: true })
  const extra = [['User-Agent', ua]]
  const read = grant => client.request({ fn: 'delegated-counterpart-read', pub, grantHeader: grant, body: { contract_id: contractId }, extra })
  const pay = key => client.request({ fn: 'log-event', pub, grantHeader: short,
    body: { type: 'payment.reported', contract_id: contractId, payload: reportedPayload(cfg.run), idempotency_key: key }, extra })
  const r = reporter('phase2b')

  const first = await pay(k.shortPay)
  const ev = { contractId, grantId: cfg.grant_short_id, type: 'payment.reported', key: k.shortPay }
  if (!r.ok('reported payment under the short grant before it expires', first.status === 201 && first.json?.deduplicated === false && isOwnEvent(first.json, ev), detail(first))) return r.failures
  const eventId = first.json.event.id
  correlation.event_id = eventId
  await writeCredentialFile(corrPath, correlation)
  const again = await pay(k.shortPay)
  const beforeExpiry = now() < expiresMs
  if (!r.ok('the same request before expiry is a replay of the same event', beforeExpiry && again.status === 200 && again.json?.deduplicated === true && again.json?.event?.id === eventId,
    `${detail(again)}${beforeExpiry ? '' : ' (after expiry)'}`)) return r.failures

  const final = await read(post)
  const events = Array.isArray(final.json?.events) ? final.json.events : []
  const v5 = events.filter(e => e?.hash_version === 5 && e?.contract_id === contractId)
  const receipt = final.json?.receipt
  const complete = final.status === 200 && v5.length === 4 && events.length === 4 && Array.isArray(receipt?.acts) && receipt.acts.length === 4
    && v5.some(e => e.id === eventId) && v5.some(e => e.id === prior.event_id)
  if (!r.ok('the post-accept grant reads all four v5 events and a receipt', complete, `${detail(final)} events=${v5.length}`)) return r.failures
  await writeCredentialFile(path.join(dir, RECEIPT_FILE), receipt, { noClobber: true })

  const remaining = expiresMs + EXPIRY_MARGIN_MS - now()
  if (remaining > 0) await wait(remaining)
  if (!r.ok('waited until the short grant expired', now() >= expiresMs + EXPIRY_MARGIN_MS)) return r.failures
  const steps = [
    ['the expired short grant cannot read', () => read(short)],
    ['the expired short grant cannot replay its own keyed append', () => pay(k.shortPay)],
    ['the expired short grant cannot append with a fresh key', () => pay(k.shortFresh)],
  ]
  for (const [label, call] of steps) {
    const x = await call()
    if (!r.ok(label, refused(x), detail(x))) return r.failures
  }
  correlation.finished_at = iso(now())
  await writeCredentialFile(corrPath, correlation)
  return r.failures
}

/** `[]` → Row 7a; `['--short-expiry']` → Row 7b; anything else is refused. */
export function parseMode(argv) {
  if (argv.length === 0) return '7a'
  if (argv.length === 1 && argv[0] === '--short-expiry') return '7b'
  throw new ClientError('usage: counterpart-phase2-agent.mjs [--short-expiry]')
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    // The environment first, before anything is read or any module could use it.
    assertGrantOnly()
    const mode = parseMode(process.argv.slice(2))
    installPinnedFetch()
    const run = mode === '7a' ? runPhase2a : runPhase2b
    const failures = await run({ dir: process.env.TF_CHANNEL_DIR })
    if (failures.length) process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'phase 2 agent failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
