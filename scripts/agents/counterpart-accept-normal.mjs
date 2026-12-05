#!/usr/bin/env node
// Normal-only QA path for the counterpart one-shot accept (Row 11, R11-6).
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/counterpart-accept-normal.mjs --normal-only
//
// NOT R3 GATE EVIDENCE. The reviewed release gate is counterpart-accept-agent.mjs
// (refusal probes, replay, mixed-auth, intent, consumed preview, and the canary
// that anchors the §6 log check). This runner sends none of those, so a pass
// here certifies only that one authorized acceptance succeeded. It never
// replaces or weakens that gate.
//
// It reads the same channel dir as the reviewed agent (accept.json + grant,
// written by r11-6-fixture-helper.mjs mint-grant) and makes at most two
// requests, both to the pinned E2E origin:
//   1. the invitation preview (validate-invite-token; carries no grant), to
//      compute the v2 shown-terms digest from the published specification;
//   2. ONE acceptance under the real grant, with no extra headers.
// Zero retries, in-process or across processes: a write-ahead state file
// (normal-accept.json, created exclusively, 0600) is claimed before any
// request, and its presence makes every later invocation refuse with zero
// requests. It also refuses if the reviewed agent already started on this dir
// (correlation.json present), so the two runs never mix.
//
// Outcomes (exit 0 only for `accepted`):
//   accepted        201 and the event is a v5 counterpart_account acceptance of
//                   THIS grant;
//   stopped         stopped before the acceptance request was sent (no write);
//   not_accepted    ONLY an exact recognized refusal (REFUSALS: status + error
//                   pair the route returns before any write commits); still
//                   reconcile against B1;
//   unknown         everything else: no response, a malformed or unlisted
//                   status, a gateway or server fault, a replay, an intent
//                   mismatch, or a 201 that is not exactly this grant's
//                   acceptance of the previewed contract. Treat as runbook §7a
//                   C4u (0 or 1 event; settle by authoritative reconciliation
//                   before declaring anything). Never retried.
// The acceptance is sent only if the preview named the contract as a UUID
// string; otherwise zero acceptance requests.
// Output: status codes, error labels from a fixed allowlist (anything else is
// `unlisted_error`), non-secret ids. No server-derived text reaches stdout or
// the state file. Never the grant secret, the invite, an address, or a body.

import path from 'node:path'
import { closeSync, constants, openSync, statSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { installPinnedFetch } from '../lib/pinnedFetch.mjs'
import {
  ClientError, UUID, assertPrivateDir, delegatedCounterpartAccept, delegatedRequest, readGrantFile,
} from '../lib/delegatedClient.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { isOwnAcceptance, readAcceptConfig } from './counterpart-accept-agent.mjs'
import { digestV2 } from './published-digest.mjs'

export const STATE_FILE = 'normal-accept.json'
export const NOT_GATE_EVIDENCE = 'normal-only QA path: NOT R3 gate evidence (no refusal, replay, mixed-auth or log-canary checks)'

// The error words each function is reviewed to return
// (supabase/functions/validate-invite-token, delegated-counterpart-accept).
export const PREVIEW_ERRORS = Object.freeze(['not_found', 'already_used', 'expired', 'terms_changed',
  'method_not_allowed', 'invalid_body', 'lookup_failed', 'internal_error'])
export const ACCEPT_ERRORS = Object.freeze(['delegated_accept_unavailable', 'method_not_allowed', 'invalid_body',
  'authority_is_server_derived', 'terms_check_unsupported', 'invalid_counterparty_name', 'delegation_refused',
  'intent_mismatch', 'terms_changed', 'contract_changed', 'internal_error'])
export const UNLISTED_ERROR = 'unlisted_error'

/**
 * The only answers classified `not_accepted`: exact status + error pairs that
 * delegated-counterpart-accept returns before any write commits for the
 * request. Deliberately absent (so `unknown`): 500 internal_error (a fault may
 * follow a commit), 200 replayed and 409 intent_mismatch (an acceptance exists
 * that this call did not make), and every gateway or unlisted answer.
 */
export const REFUSALS = Object.freeze([
  [503, 'delegated_accept_unavailable'],
  [405, 'method_not_allowed'],
  [400, 'invalid_body'],
  [400, 'authority_is_server_derived'],
  [400, 'invalid_counterparty_name'],
  [403, 'delegation_refused'],
  [409, 'terms_check_unsupported'],
  [409, 'terms_changed'],
  [409, 'contract_changed'],
])
const isRefusal = (status, label) => REFUSALS.some(([s, l]) => s === status && l === label)
const isUuidString = v => typeof v === 'string' && UUID.test(v)
const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/** A response's error as a fixed label: exact allowlist match, `none`, or `unlisted_error`. */
export const errorLabel = (allowed, res) => {
  const e = res?.json && typeof res.json === 'object' && !Array.isArray(res.json) ? res.json.error : undefined
  if (e === undefined || e === null) return 'none'
  return typeof e === 'string' && allowed.includes(e) ? e : UNLISTED_ERROR
}

/** An HTTP status as an integer 100-599, or null. */
const httpStatus = v => (Number.isInteger(v) && v >= 100 && v <= 599 ? v : null)

const preview = (pub, invite) =>
  delegatedRequest({ fn: 'validate-invite-token', pub, grantHeader: null, body: { invite_token: invite } })

function exists(p) {
  try { statSync(p); return true } catch { return false }
}

/** Claim the write-ahead state file exclusively; refuse if it already exists. */
function claimState(file, state) {
  let fd
  try { fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600) } catch {
    throw new ClientError(`${STATE_FILE} already exists: this channel dir was already used by the normal-only path; refusing (zero requests)`)
  }
  try { writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`) } finally { closeSync(fd) }
}

/** Rewrite the claimed state file in place (it is ours, 0600, not a symlink). */
function saveState(file, state) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW)
  try { writeFileSync(fd, `${JSON.stringify(state, null, 2)}\n`) } finally { closeSync(fd) }
}

/**
 * One normal authorized acceptance from a channel dir. `client` = { preview,
 * accept } is injectable so the flow can be tested offline. Returns the final
 * state (non-secret fields only).
 */
export async function runNormalAccept({ dir: given, env = process.env, client = { preview, accept: delegatedCounterpartAccept } }) {
  assertGrantOnly(env)
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readAcceptConfig(dir)
  const { grant, grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  if (exists(path.join(dir, 'correlation.json'))) {
    throw new ClientError('correlation.json present: the reviewed agent already ran on this channel dir; refusing (zero requests)')
  }

  const file = path.join(dir, STATE_FILE)
  const state = {
    mode: 'normal-only',
    gate_evidence: false,
    run: cfg.run,
    grant_id: grantId,
    contract_id: null,
    event_id: null,
    outcome: 'stopped',
    preview_status: null,
    preview_error: null,
    accept_status: null,
    accept_error: null,
    started_at: new Date().toISOString(),
    accept_sent_at: null,
    finished_at: null,
  }
  claimState(file, state)
  console.log(NOT_GATE_EVIDENCE)

  try {
    let shown
    try { shown = await client.preview(cfg.publishable_key, cfg.invite_token) } catch {
      console.log('STOP preview: no response; the acceptance was not sent')
      return state
    }
    state.preview_status = httpStatus(shown?.status)
    state.preview_error = errorLabel(PREVIEW_ERRORS, shown)
    if (!(shown.status === 200 && shown.json && typeof shown.json === 'object' && !Array.isArray(shown.json))) {
      console.log(`STOP preview: HTTP ${state.preview_status} ${state.preview_error}; the acceptance was not sent`)
      return state
    }
    if (!isUuidString(shown.json.contract_id)) {
      console.log('STOP preview: no contract id (UUID string); the acceptance was not sent')
      return state
    }
    state.contract_id = shown.json.contract_id
    let digest
    try { digest = digestV2(shown.json) } catch { digest = null }
    if (!/^[0-9a-f]{64}$/.test(digest ?? '')) {
      console.log('STOP digest: the v2 digest could not be computed; the acceptance was not sent')
      return state
    }

    // Write-ahead: from here on, an interruption means the outcome is unknown.
    state.outcome = 'unknown'
    state.accept_sent_at = new Date().toISOString()
    saveState(file, state)

    let res
    try {
      res = await client.accept({ pub: cfg.publishable_key, grant, invite: cfg.invite_token, digest, name: cfg.name ?? `agent ${cfg.run}` })
    } catch {
      console.log('UNKNOWN accept: no response (lost or timed out); reconcile per runbook §7a (C4u); do not retry')
      return state
    }
    state.accept_status = httpStatus(res?.status)
    state.accept_error = errorLabel(ACCEPT_ERRORS, res)
    if (state.accept_status === 201) {
      const body = res.json
      if (isPlainObject(body) && body.status === 'accepted' && isPlainObject(body.event)
        && isUuidString(body.contract_id) && body.contract_id === state.contract_id
        && isUuidString(body.event.id) && isOwnAcceptance(body, grantId)) {
        state.outcome = 'accepted'
        state.event_id = body.event.id
        console.log(`ok accepted once under the grant  contract ${state.contract_id}  event ${state.event_id}`)
      } else {
        console.log('UNKNOWN accept: HTTP 201 but not exactly this grant\'s acceptance of the previewed contract; reconcile per runbook §7a (C4u); do not retry')
      }
      return state
    }
    if (isRefusal(state.accept_status, state.accept_error)) {
      state.outcome = 'not_accepted'
      console.log(`FAIL accept: HTTP ${state.accept_status} ${state.accept_error}${state.accept_status === 503 ? ' (route or v5 gate off)' : ''}; reconcile against B1; do not retry`)
      return state
    }
    console.log(`UNKNOWN accept: HTTP ${state.accept_status} ${state.accept_error} is not a recognized refusal; reconcile per runbook §7a (C4u); do not retry`)
    return state
  } finally {
    state.finished_at = new Date().toISOString()
    saveState(file, state)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    assertGrantOnly()
    if (process.argv[2] !== '--normal-only' || process.argv.length !== 3) {
      throw new ClientError('usage: counterpart-accept-normal.mjs --normal-only (NOT R3 gate evidence)')
    }
    installPinnedFetch()
    const state = await runNormalAccept({ dir: process.env.TF_CHANNEL_DIR })
    console.log(`outcome: ${state.outcome}`)
    if (state.outcome !== 'accepted') process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'normal accept failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
