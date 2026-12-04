#!/usr/bin/env node
// The counterpart's agent on the one-shot accept route (Row 11, R11-6). A
// separate process holding one counterpart grant with the `accept` scope, the
// invite and the project's publishable key, and nothing else.
//
//   env -i PATH="$PATH" HOME="$HOME" TF_CHANNEL_DIR=<private dir> \
//     node scripts/agents/counterpart-accept-agent.mjs
//
// WHAT IT IS GIVEN (a private 0700 channel dir)
//   grant        `<grant-uuid>.<secret>`, 0600: the shown-once value
//   accept.json  {run, grant_id, invite_token, publishable_key, name?}
// No account, address, password, session or service key. It refuses to start
// if any credential-named variable is set (as owner-delegate-agent.mjs).
//
// WHAT IT DOES, IN ORDER. FAIL FAST: the run stops at the first failed check,
// and the one acceptance write is sent ONLY if every pre-write check held.
//   Pre-write (no request here can write: none carries the grant's secret)
//   1. reads the invitation (validate-invite-token preview) and computes the
//      v2 shown-terms digest from the PUBLISHED specification
//      (scripts/agents/published-digest.mjs), as an outside agent would;
//   2. three refusals, each exactly 403 delegation_refused: the grant id with
//      a random secret; no grant; a random-secret grant plus a bearer (mixed).
//   The write (the first and only pre-consumption use of the real grant)
//   3. accepts once: 201, a v5 counterpart_account acceptance of this grant.
//   Post-write (the invite is consumed, so none of these can write again)
//   4. the same request again: 200 replayed, the SAME event and contract;
//   5. the REAL grant plus a bearer (mixed): 403, so a bearer never adds
//      authority and is never a fallback;
//   6. another display name: 409 intent_mismatch;
//   7. the invitation preview now answers 410 already_used.
// A 503 is reported as the route (or the v5 gate) being off, never as a pass.
//
// E2E only (scripts/lib/pinnedFetch.mjs). Output: status codes, error words,
// nonsecret ids. Never the grant secret, the invite, an address or a body.

import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { installPinnedFetch } from '../lib/pinnedFetch.mjs'
import {
  ClientError, PUBLISHABLE_TOKEN, RUN_ID, UUID, assertPrivateDir, delegatedCounterpartAccept, delegatedRequest,
  readGrantFile, word,
} from '../lib/delegatedClient.mjs'
import { assertGrantOnly } from './owner-delegate-agent.mjs'
import { digestV2 } from './published-digest.mjs'
import { reporter } from './lib.mjs'

/** accept.json, checked field by field (never echoed). */
export function readAcceptConfig(dir) {
  let c
  try { c = JSON.parse(readFileSync(path.join(dir, 'accept.json'), 'utf8')) } catch { throw new ClientError('no accept.json in the channel dir') }
  const bad = []
  if (!RUN_ID.test(c?.run ?? '')) bad.push('run')
  if (!UUID.test(c?.grant_id ?? '')) bad.push('grant_id')
  if (!UUID.test(c?.invite_token ?? '')) bad.push('invite_token')
  if (!PUBLISHABLE_TOKEN.test(c?.publishable_key ?? '')) bad.push('publishable_key')
  if (c?.name !== undefined && (typeof c.name !== 'string' || c.name.length === 0 || [...c.name].length > 200)) bad.push('name')
  if (bad.length) throw new ClientError(`accept.json is malformed in: ${bad.join(', ')}`)
  return c
}

const preview = (pub, invite) =>
  delegatedRequest({ fn: 'validate-invite-token', pub, grantHeader: null, body: { invite_token: invite } })

/** The acceptance a 201/200 must carry for THIS grant; every field is checked. */
export function isOwnAcceptance(json, grantId) {
  const ev = json?.event
  return Boolean(ev) && UUID.test(ev.id ?? '') && UUID.test(json?.contract_id ?? '') && ev.contract_id === json.contract_id
    && ev.type === 'dod.consent_recorded' && ev.hash_version === 5 && ev.issuer_kind === 'counterpart_account'
    && ev.credential_id === grantId && ev.idempotency_key === `acceptance:${json.contract_id}`
}

/**
 * Run the agent from a channel dir. `client` = { preview, accept } is
 * injectable so the flow can be tested offline. Returns the reporter's failures.
 */
export async function runAcceptAgent({ dir: given, env = process.env, client = { preview, accept: delegatedCounterpartAccept } }) {
  assertGrantOnly(env)
  if (!given) throw new ClientError('TF_CHANNEL_DIR is not set')
  const dir = assertPrivateDir(given)
  const cfg = readAcceptConfig(dir)
  const { grant, grantId } = readGrantFile(path.join(dir, 'grant'), { envName: 'the grant file' })
  if (grantId !== cfg.grant_id) throw new ClientError('the grant file and accept.json name different grants')
  const r = reporter('accept')
  const pub = cfg.publishable_key
  const name = cfg.name ?? `agent ${cfg.run}`

  // ── Pre-write: nothing below carries the grant's secret, so nothing can write ──
  const shown = await client.preview(pub, cfg.invite_token)
  if (!r.ok('read the invitation', shown.status === 200 && shown.json && typeof shown.json === 'object' && !Array.isArray(shown.json),
    `HTTP ${shown.status} ${shown.status === 200 ? '' : shown.error}`)) return r.failures
  let digest
  try { digest = digestV2(shown.json) } catch { digest = null }
  if (!r.ok('computed the v2 digest from the published specification', /^[0-9a-f]{64}$/.test(digest ?? ''))) return r.failures
  const base = { pub, invite: cfg.invite_token, digest, name }
  const noCapability = () => `${grantId}.${randomBytes(32).toString('hex')}`
  const refused = res => res.status === 403 && res.error === 'delegation_refused'

  for (const [label, req] of [
    ['a wrong secret is refused', { ...base, grant: noCapability() }],
    ['no grant is refused', { ...base, grant: null }],
    ['a grant with a bearer (mixed) is refused', { ...base, grant: noCapability(), extra: [['Authorization', `Bearer ${pub}`]] }],
  ]) {
    const res = await client.accept(req)
    // Fail fast: any other answer means the route is not behaving as reviewed,
    // so the real grant is never sent.
    if (!r.ok(label, refused(res), `HTTP ${res.status} ${res.error}`)) return r.failures
  }

  // ── The write: the first and only use of the real grant before consumption ──
  const first = await client.accept({ ...base, grant })
  const accepted = first.status === 201 && first.json?.status === 'accepted' && isOwnAcceptance(first.json, grantId)
  r.ok('accepted once under the grant', accepted,
    `HTTP ${first.status} ${first.status === 201 ? 'accepted' : first.status === 503 ? 'unavailable (route or v5 gate off; not a pass)' : first.error}`)
  if (!accepted) return r.failures
  const eventId = first.json.event.id
  const contractId = first.json.contract_id
  console.log(`      contract ${contractId}  event ${eventId}`)

  // ── Post-write: the invite is consumed, so no request below can write ──
  const again = await client.accept({ ...base, grant })
  r.ok('the same request again replays the same acceptance',
    again.status === 200 && again.json?.status === 'replayed' && isOwnAcceptance(again.json, grantId)
      && again.json.event.id === eventId && again.json.contract_id === contractId, `HTTP ${again.status} ${word(again.json?.status ?? again.error)}`)
  const realMixed = await client.accept({ ...base, grant, extra: [['Authorization', `Bearer ${pub}`]] })
  r.ok('the real grant with a bearer (mixed) is refused: a bearer is never a fallback', refused(realMixed), `HTTP ${realMixed.status} ${realMixed.error}`)
  const other = await client.accept({ ...base, grant, name: `${name} (changed)` })
  r.ok('another display name is a different intent', other.status === 409 && other.error === 'intent_mismatch', `HTTP ${other.status} ${other.error}`)
  const after = await client.preview(pub, cfg.invite_token)
  r.ok('the invitation is consumed', after.status === 410 && after.error === 'already_used', `HTTP ${after.status} ${after.error}`)
  return r.failures
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  (async () => {
    assertGrantOnly()
    installPinnedFetch()
    const failures = await runAcceptAgent({ dir: process.env.TF_CHANNEL_DIR })
    if (failures.length) process.exit(1)
  })().catch(e => {
    console.error(e instanceof ClientError ? e.message : 'accept agent failed (unexpected error; nothing printed from it)')
    process.exit(1)
  })
}
