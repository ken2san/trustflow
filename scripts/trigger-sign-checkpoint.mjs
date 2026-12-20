#!/usr/bin/env node
// Scheduled trigger for the sign-checkpoint Edge Function (tamper-evidence
// detailed design §3; Decisions.md 2026-12-08 "Checkpoint scheduler").
//
// One POST with no body. The gateway keeps verify_jwt on, so the public anon
// key goes as the bearer (and apikey); the function itself admits only the
// x-tf-trigger header, compared in constant time with its Edge secret
// TF_CHECKPOINT_TRIGGER_SECRET. This script reads that value from the
// environment variable of the same name and nothing else: never an argument,
// never a file, never a default. It never prints it.
//
// Fence generation (v12, decision 24 A, T500): the request also carries
// x-tf-generation from TF_CHECKPOINT_GENERATION (required, not secret: the
// operator's approved step or the workflow's Environment variable names the
// open generation). The function passes it unchanged to both write RPCs, which
// refuse any generation that is not open when the write runs.
//
// Output: one line of fixed fields (http status, status, reason, seq, anchor,
// pending, checkpoint hash, uncovered count, snapshot cutoff), each type-checked before it is printed; the raw response is
// written only to --out (the workflow keeps it as a 90-day artifact). With
// GITHUB_OUTPUT set it also writes `alert=true|false`: true for the refusals
// the design records as a `tamper-recheck` issue.
//
// Exit 0 only for a run that did its job (created, unchanged, already_done);
// 1 for everything else, so the workflow run fails visibly; 2 for a bad
// configuration (nothing sent).
//
// Target (T489, Codex T395): the project is read from SIGN_CHECKPOINT_URL.
// Production (fqgpzhwvvfsxswlnbbgg) is refused unless --allow-production is
// passed. --expect-ref <ref> refuses any other project. --check-config validates
// the configuration and prints the target URL (never the trigger value), then
// exits without sending anything: the readback before a run.
//
// Usage: node scripts/trigger-sign-checkpoint.mjs [--expect-ref <ref>] [--check-config] [--allow-production] [--out response.json]

import { appendFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const SECRET_NAME = 'TF_CHECKPOINT_TRIGGER_SECRET'
export const URL_NAME = 'SIGN_CHECKPOINT_URL'
export const KEY_NAME = 'SUPABASE_ANON_KEY'
export const GENERATION_NAME = 'TF_CHECKPOINT_GENERATION'
const GENERATION = /^[1-9][0-9]{0,14}$/
/** The function's 150 s limit plus a margin; the run is idempotent, so a cut-off one is retried next time. */
export const TIMEOUT_MS = 160_000
/** Refusals recorded as a `tamper-recheck` issue (design §3 step 4, T479): each needs Kenji. */
export const ALERT_REASONS = new Set(['leaf_recheck_failed', 'predecessor_invalid', 'checkpoint_invalid', 'compromise_halt', 'snapshot_malformed'])
const SUCCESS = new Set(['created', 'unchanged', 'already_done'])
const FUNCTION_URL = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/functions\/v1\/sign-checkpoint$/
export const PRODUCTION_REF = 'fqgpzhwvvfsxswlnbbgg'
const WORD = /^[a-z][a-z0-9_]{0,63}$/

export class ConfigError extends Error {}

/**
 * The three settings, validated. Errors name settings, never values. Production is refused unless
 * allowProduction; with expectRef, any other project is refused.
 */
export function readConfig(env, { allowProduction = false, expectRef = null } = {}) {
  const missing = [URL_NAME, KEY_NAME, SECRET_NAME, GENERATION_NAME].filter(n => typeof env[n] !== 'string' || env[n].trim() === '')
  if (missing.length) throw new ConfigError(`missing: ${missing.join(', ')}`)
  const url = env[URL_NAME].trim()
  const m = FUNCTION_URL.exec(url)
  if (!m) throw new ConfigError(`${URL_NAME} is not https://<project-ref>.supabase.co/functions/v1/sign-checkpoint`)
  const ref = m[1]
  if (ref === PRODUCTION_REF && !allowProduction) throw new ConfigError(`${URL_NAME} is the PRODUCTION project; refused without --allow-production`)
  if (expectRef !== null && ref !== expectRef) throw new ConfigError(`${URL_NAME} is project ${ref}, not the expected ${expectRef}`)
  const key = env[KEY_NAME].trim()
  if (/\s/.test(key)) throw new ConfigError(`${KEY_NAME} contains whitespace`)
  const secret = env[SECRET_NAME]
  // The value is compared byte for byte by the function, so a stray newline (gh secret set without
  // --body) would make every run 401. Refused here instead, by name.
  if (secret !== secret.trim() || /\s/.test(secret)) throw new ConfigError(`${SECRET_NAME} contains whitespace`)
  if (secret.length < 32) throw new ConfigError(`${SECRET_NAME} is shorter than 32 characters`)
  const generation = env[GENERATION_NAME].trim()
  if (!GENERATION.test(generation)) throw new ConfigError(`${GENERATION_NAME} is not a positive integer without leading zeros`)
  return { url, key, secret, ref, generation }
}

/** The one request: POST, no body, gateway bearer + apikey, the trigger header and the fence generation. */
export function buildRequest({ url, key, secret, generation }) {
  return {
    url,
    init: { method: 'POST', redirect: 'error', headers: { Authorization: `Bearer ${key}`, apikey: key, 'x-tf-trigger': secret, 'x-tf-generation': generation } },
  }
}

/** A real instant in canonical UTC with milliseconds (shape plus an exact Date round-trip, so 2026-99-99 is refused). */
export function canonicalInstant(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? v : null
}
const word = v => (typeof v === 'string' && WORD.test(v) ? v : null)
const count = v => (Number.isSafeInteger(v) && v >= 0 ? v : null)

/** Fixed, type-checked fields only; nothing else from the response is printed. */
export function summarize(httpStatus, body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  return {
    http: Number.isInteger(httpStatus) ? httpStatus : null,
    status: word(b.status) ?? word(b.error),
    reason: word(b.reason),
    seq: count(b.seq),
    anchor: word(b.anchor),
    pending: count(b.pending),
    // T492: the exact checkpoint hash (to match against the persisted row) and the uncovered count.
    hash: typeof b.checkpoint_hash === 'string' && /^[0-9a-f]{64}$/.test(b.checkpoint_hash) ? b.checkpoint_hash : null,
    uncovered: count(b.uncovered),
    // T494: the signer's snapshot cutoff (canonical UTC, milliseconds), for snapshot-bound reconciliation.
    cutoff: canonicalInstant(b.cutoff),
  }
}

/** ok: the run did its job. alert: a refusal the design records as a tamper-recheck issue. */
export function classify(httpStatus, body) {
  const s = summarize(httpStatus, body)
  const ok = httpStatus === 200 && SUCCESS.has(s.status)
  const alert = httpStatus === 409 && s.status === 'refused' && ALERT_REASONS.has(s.reason)
  return { ok, alert, summary: s }
}

const line = s => Object.entries(s).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join(' ')

/** One trigger run. Injected I/O keeps it testable; returns the exit code. */
export async function run({ env, fetchImpl = fetch, out = null, log = console.log, writeFile = writeFileSync, appendFile = appendFileSync,
  timeoutMs = TIMEOUT_MS, allowProduction = false, expectRef = null, checkOnly = false }) {
  let config
  try {
    config = readConfig(env, { allowProduction, expectRef })
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e
    log(`sign-checkpoint trigger not configured: ${e.message}`)
    return 2
  }
  if (checkOnly) {
    // The readback: the exact target, nothing sent. The trigger value is never printed.
    log(`sign-checkpoint target: ${config.url} (project ${config.ref}); generation ${config.generation}; configuration valid; nothing sent`)
    return 0
  }
  const { url, init } = buildRequest(config)
  let httpStatus = null
  let body = null
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    httpStatus = res.status
    const text = await res.text()
    try { body = JSON.parse(text) } catch { body = null } // a non-JSON body (gateway page) is neither printed nor saved
  } catch {
    log('sign-checkpoint trigger: no response (network error or timeout)')
  }
  const { ok, alert, summary } = classify(httpStatus, body)
  if (out) writeFile(out, `${JSON.stringify({ http_status: httpStatus, body }, null, 2)}\n`)
  if (env.GITHUB_OUTPUT) appendFile(env.GITHUB_OUTPUT, `alert=${alert}\n`)
  log(`sign-checkpoint ${ok ? 'ok' : 'failed'}: ${line(summary) || 'no response'}`)
  return ok ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = name => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] ?? '' : null }
  process.exitCode = await run({ env: process.env, out: arg('--out'), expectRef: arg('--expect-ref'),
    allowProduction: process.argv.includes('--allow-production'), checkOnly: process.argv.includes('--check-config') })
}
