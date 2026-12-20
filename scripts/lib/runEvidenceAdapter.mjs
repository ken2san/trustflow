// Offline adapter for run evidence E (tamper-evidence runbook section E, E2E
// variant). File-only: it reads captured artifacts, runs the project's existing
// verifiers on the persisted rows, and hands the results to the comparator in
// scripts/lib/verifyRunEvidence.mjs. No network, database, CLI or credential.
//
// Inputs (captured artifacts, JSON):
//   trigger       the trigger script's --out file: {http_status, body}
//   s0, s1        ops/prod/prod-snapshot.sql output (raw to_jsonb rows)
//   v             the V capture, raw (shape RAW_V_KEYS below): the second line of ops/prod/prod-s1v-capture.sql,
//                 whose first line is s1 (one read-only REPEATABLE READ transaction)
//   registration  {signing_key_id, signing_public_key}
//   schemaPrefix  the target's last applied tamper migration (option, required by the comparator)
// What it computes, never takes from an input:
//   authCheck     authenticateCheckpoint (supabase/functions/_shared/checkpointCanonical.ts)
//                 on the target checkpoint row, its stored predecessor hash and S1's key rows;
//   anchorCheck   verifyTimeStampToken (supabase/functions/_shared/tsaVerify.ts) on the S1
//                 anchor row's token, over the checkpoint hash, under the one pinned profile
//                 whose url equals the row's tsa_url;
//   V totals      qualifying leaves, the non-qualifying total and the reason breakdown,
//                 recomputed from the raw leaf-set rows with checkpoint_leaf_set's rules.
// Anything missing, malformed, lossy to convert or unverifiable is a HOLD, never a pass.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { authenticateCheckpoint, keyIdOf, rowsRecordedAtOrBefore, signingKeyAt } from '../../supabase/functions/_shared/checkpointCanonical.ts'
import { verifyTimeStampToken } from '../../supabase/functions/_shared/tsaVerify.ts'
import { TSA_PROFILES } from '../../supabase/functions/_shared/tsaProfiles.ts'
import { classify } from '../trigger-sign-checkpoint.mjs'
import { PROJECTION_TABLES, canonicalSha256, evaluateE2eEvidence } from './verifyRunEvidence.mjs'

const HEX64 = /^[0-9a-f]{64}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
// PostgreSQL's JSON rendering of timestamptz (to_jsonb): 0-6 fractional digits and a numeric offset.
const PG_TS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?([+-])(\d{2}):(\d{2})$/

/** Column sets of the v1 tables (20261213090000), as prod-snapshot.sql projects them. */
export const CHECKPOINT_COLUMNS = ['seq', 'checkpoint_version', 'created_at', 'tree_size', 'root', 'prev_checkpoint_hash', 'key_id',
  'key_history_hash', 'checkpoint_hash', 'signature', 'leaves', 'recorded_at']
export const ANCHOR_COLUMNS = ['id', 'seq', 'kind', 'tsa_url', 'token_der', 'gen_time', 'tsa_chain_pem', 'revocation_der', 'recorded_at']
export const SIGNING_KEY_COLUMNS = ['id', 'kind', 'key_id', 'alg', 'purpose', 'public_key', 'valid_from', 'status', 'effective_at',
  'reason', 'authorized_by', 'authorization_signature', 'recorded_at']
export const STORED_LEAF_KEYS = ['contract_id', 'head_event_id', 'head_event_hash', 'event_count']
export const SNAPSHOT_KEYS = ['timestamp', 'event_count', 'deal_count', ...PROJECTION_TABLES]
export const RAW_V_KEYS = ['cutoff', 'snapshot_timestamp', 'key_history_hash', 'leaf_set', 'prefix_events']
export const LEAF_SET_KEYS = ['contract_id', 'head_event_id', 'head_event_hash', 'event_count', 'qualifies']
export const PREFIX_EVENT_KEYS = ['contract_id', 'rank', 'event_id', 'event_hash', 'created_at']

/** An input the adapter refuses; its message is the HOLD reason. */
export class ArtifactError extends Error {}
const refuse = reason => { throw new ArtifactError(reason) }

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const sameKeys = (o, keys) => isObj(o) && Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k))
const isCount = v => Number.isSafeInteger(v) && v >= 0

/** A to_jsonb timestamptz as [epoch ms, extra microseconds], or null. Calendar fields must exist. */
function pgInstant(v) {
  if (typeof v !== 'string') return null
  const m = PG_TS.exec(v)
  if (!m) return null
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number)
  const local = Date.UTC(y, mo - 1, d, h, mi, s)
  const check = new Date(local)
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d
      || check.getUTCHours() !== h || check.getUTCMinutes() !== mi || check.getUTCSeconds() !== s) return null
  if (Number(m[9]) > 23 || Number(m[10]) > 59) return null
  const frac = (m[7] ?? '').padEnd(6, '0')
  const offset = (m[8] === '-' ? -1 : 1) * (Number(m[9]) * 60 + Number(m[10])) * 60_000
  return [local - offset + Number(frac.slice(0, 3)), Number(frac.slice(3))]
}

/** A timestamptz the schema keeps at millisecond precision, as the canonical instant; anything finer is refused. */
export function canonicalFromPg(v, what) {
  const t = pgInstant(v)
  if (!t || t[1] !== 0) refuse(`${what}_not_a_millisecond_instant`)
  return new Date(t[0]).toISOString()
}

/** bytea as to_jsonb renders it ("\\x" + hex), decoded. */
function byteaOf(v, what) {
  if (typeof v !== 'string' || !/^\\x(?:[0-9a-f]{2})+$/.test(v)) refuse(`${what}_not_bytea_hex`)
  return new Uint8Array(Buffer.from(v.slice(2), 'hex'))
}

function leafOf(l, what) {
  if (!sameKeys(l, STORED_LEAF_KEYS)) refuse(`${what}_leaf_malformed`)
  // The comparator's leaf model: deal_id and tip_hash, with the stored head event id kept.
  return { deal_id: l.contract_id, tip_hash: l.head_event_hash, event_count: l.event_count, head_event_id: l.head_event_id }
}

/** A profile for a tsa_url, by exact url equality only. */
const profileFor = (url, profiles) => profiles.find(p => p.url === url) ?? null

/**
 * A prod-snapshot.sql projection in the comparator's model. The three v1 tables
 * must have exactly their columns. Rows keep every column; the comparator's
 * derived fields are added: canonical instants for the millisecond columns,
 * leaves renamed, and for anchors the token's SHA-256 and the pinned provider
 * its tsa_url names (null when none). The other tables pass through unchanged.
 */
export function normalizeSnapshot(raw, label, profiles = TSA_PROFILES) {
  if (!sameKeys(raw, SNAPSHOT_KEYS)) refuse(`${label}_keys_not_pinned`)
  if (typeof raw.timestamp !== 'string' || !CANONICAL.test(raw.timestamp)) refuse(`${label}_timestamp_invalid`)
  if (!isCount(raw.event_count) || !isCount(raw.deal_count)) refuse(`${label}_counts_invalid`)
  const out = { timestamp: raw.timestamp, event_count: raw.event_count, deal_count: raw.deal_count }
  for (const t of PROJECTION_TABLES) {
    const rows = raw[t]
    if (rows === 'absent') { out[t] = 'absent'; continue }
    if (!Array.isArray(rows) || !rows.every(isObj)) refuse(`${label}_${t}_invalid`)
    out[t] = rows.map(r => {
      if (t === 'checkpoints') {
        if (!sameKeys(r, CHECKPOINT_COLUMNS) || !Array.isArray(r.leaves)) refuse(`${label}_checkpoints_columns`)
        return { ...r, created_at: canonicalFromPg(r.created_at, `${label}_checkpoint_created_at`), leaves: r.leaves.map(l => leafOf(l, label)) }
      }
      if (t === 'checkpoint_anchors') {
        if (!sameKeys(r, ANCHOR_COLUMNS)) refuse(`${label}_checkpoint_anchors_columns`)
        const token = byteaOf(r.token_der, `${label}_anchor_token_der`)
        const profile = profileFor(r.tsa_url, profiles)
        return { ...r, token_sha256: createHash('sha256').update(token).digest('hex'), provider: profile ? profile.name.toLowerCase() : null }
      }
      if (t === 'signing_keys') {
        if (!sameKeys(r, SIGNING_KEY_COLUMNS)) refuse(`${label}_signing_keys_columns`)
        const ts = c => (r[c] === null ? null : canonicalFromPg(r[c], `${label}_signing_key_${c}`))
        return { ...r, valid_from: ts('valid_from'), effective_at: ts('effective_at'), recorded_at: ts('recorded_at') }
      }
      return r
    })
  }
  return out
}

/** S1's signing_keys rows as the key-history rows authenticateCheckpoint takes (exact fields per kind). */
function keyHistoryRows(rows) {
  return rows.map(r => (r.kind === 'key'
    ? { kind: 'key', key_id: r.key_id, alg: r.alg, purpose: r.purpose, public_key: r.public_key, valid_from: r.valid_from,
      authorized_by: r.authorized_by, authorization_signature: r.authorization_signature, recorded_at: r.recorded_at }
    : { kind: 'status', key_id: r.key_id, status: r.status, effective_at: r.effective_at, recorded_at: r.recorded_at,
      authorized_by: r.authorized_by, authorization_signature: r.authorization_signature }))
}

/** A normalized checkpoint row back in the stored form (header constants, original leaf keys). */
function storedCheckpoint(cp) {
  return {
    checkpoint_version: cp.checkpoint_version, hash_alg: 'sha-256', sig_alg: 'ed25519', seq: cp.seq, created_at: cp.created_at,
    tree_size: cp.tree_size, root: cp.root, prev_checkpoint_hash: cp.prev_checkpoint_hash, key_id: cp.key_id,
    key_history_hash: cp.key_history_hash, checkpoint_hash: cp.checkpoint_hash, signature: cp.signature,
    leaves: cp.leaves.map(l => ({ contract_id: l.deal_id, head_event_id: l.head_event_id, head_event_hash: l.tip_hash, event_count: l.event_count })),
  }
}

/**
 * authenticateCheckpoint over the target row, the stored hash of seq - 1 (from
 * S1; refused if that row is missing) and S1's key rows. The public key in the
 * result is the one the key rows say signed, never the registration's.
 */
export async function authenticateTarget(targetCp, s1) {
  if (!targetCp) return { ok: false, reason: 'target_checkpoint_missing' }
  if (!Array.isArray(s1.checkpoints) || !Array.isArray(s1.signing_keys)) return { ok: false, reason: 's1_tables_absent' }
  let predecessorHash = null
  if (targetCp.seq > 1) {
    const prev = s1.checkpoints.find(c => c.seq === targetCp.seq - 1)
    if (!prev) return { ok: false, reason: 'predecessor_row_missing' }
    predecessorHash = prev.checkpoint_hash
  }
  const keyRows = keyHistoryRows(s1.signing_keys)
  let result, key
  try {
    result = await authenticateCheckpoint(storedCheckpoint(targetCp), predecessorHash, keyRows)
    if (result.ok) ({ key } = signingKeyAt(rowsRecordedAtOrBefore(keyRows, targetCp.created_at), targetCp.key_id, targetCp.created_at))
  } catch {
    return { ok: false, reason: 'authenticate_error' } // the verifier's message may quote artifact data; it is not passed on
  }
  if (!result.ok) return { ok: false, reason: result.code ?? 'authenticate_failed' }
  if (!key) return { ok: false, reason: 'signing_key_not_found' }
  return {
    ok: true, seq: targetCp.seq, checkpoint_hash: targetCp.checkpoint_hash, key_id: targetCp.key_id, signature: targetCp.signature,
    signing_public_key: key.public_key, signing_keys_sha256: canonicalSha256(s1.signing_keys),
  }
}

/**
 * verifyTimeStampToken over the S1 anchor row for targetCp: exactly one rfc3161
 * row for its seq, the profile its tsa_url names, the token over the
 * checkpoint hash, and the token's genTime equal to the stored gen_time.
 */
export async function verifyAnchorRow(targetCp, s1, profiles = TSA_PROFILES) {
  if (!targetCp) return { ok: false, reason: 'target_checkpoint_missing' }
  if (!Array.isArray(s1.checkpoint_anchors)) return { ok: false, reason: 'anchors_table_absent' }
  const rows = s1.checkpoint_anchors.filter(a => a.seq === targetCp.seq && a.kind === 'rfc3161')
  if (rows.length !== 1) return { ok: false, reason: `anchor_rows_for_seq:${rows.length}` }
  const row = rows[0]
  const profile = profileFor(row.tsa_url, profiles)
  if (!profile) return { ok: false, reason: 'tsa_url_not_pinned' }
  let verdict
  try {
    verdict = await verifyTimeStampToken(byteaOf(row.token_der, 'anchor_token_der'), targetCp.checkpoint_hash, profile)
  } catch {
    return { ok: false, reason: 'anchor_verify_error' }
  }
  if (!verdict.ok) return { ok: false, reason: `token_not_verified:${verdict.reason}` }
  const stored = pgInstant(row.gen_time)
  if (!stored || stored[1] !== 0 || new Date(stored[0]).toISOString() !== verdict.genTime) return { ok: false, reason: 'gen_time_mismatch' }
  return {
    ok: true, seq: row.seq, kind: 'rfc3161', hash: targetCp.checkpoint_hash, token_sha256: row.token_sha256,
    provider: profile.name.toLowerCase(), genTime: verdict.genTime, anchorErrors: [],
  }
}

/**
 * The raw V capture in the comparator's model. The qualifying set, the
 * non-qualifying total and the breakdown are recomputed from the leaf-set rows
 * (checkpoint_leaf_set: lowercase UUID id and 64-hex tip); a row whose
 * `qualifies` disagrees is refused. A prefix event later than the cutoff, even
 * by a microsecond, keeps its raw time so the comparator holds it.
 */
export function normalizeV(raw) {
  if (!sameKeys(raw, RAW_V_KEYS)) refuse('v_keys_not_pinned')
  if (typeof raw.cutoff !== 'string' || !CANONICAL.test(raw.cutoff)) refuse('v_cutoff_invalid')
  if (typeof raw.snapshot_timestamp !== 'string' || !CANONICAL.test(raw.snapshot_timestamp)) refuse('v_snapshot_timestamp_invalid')
  if (typeof raw.key_history_hash !== 'string' || !HEX64.test(raw.key_history_hash)) refuse('v_key_history_hash_invalid')
  if (!Array.isArray(raw.leaf_set) || !Array.isArray(raw.prefix_events)) refuse('v_lists_invalid')
  const breakdown = { id_not_uuid_only: 0, tip_hash_invalid_only: 0, both: 0 }
  const qualifying = []
  const seen = new Set()
  for (const r of raw.leaf_set) {
    if (!sameKeys(r, LEAF_SET_KEYS) || typeof r.contract_id !== 'string' || typeof r.qualifies !== 'boolean'
        || !Number.isSafeInteger(r.event_count) || r.event_count < 1) refuse('v_leaf_set_row_malformed')
    if (seen.has(r.contract_id)) refuse('v_leaf_set_duplicate_deal')
    seen.add(r.contract_id)
    const idOk = UUID.test(r.contract_id)
    const tipOk = typeof r.head_event_hash === 'string' && HEX64.test(r.head_event_hash)
    if (r.qualifies !== (idOk && tipOk)) refuse('v_leaf_set_qualifies_inconsistent')
    if (r.qualifies) qualifying.push(leafOf({ contract_id: r.contract_id, head_event_id: r.head_event_id, head_event_hash: r.head_event_hash, event_count: r.event_count }, 'v'))
    else if (!idOk && !tipOk) breakdown.both++
    else if (!idOk) breakdown.id_not_uuid_only++
    else breakdown.tip_hash_invalid_only++
  }
  // The signer's order: contract_id collate "C" (byte order; ids are ASCII).
  qualifying.sort((a, b) => (a.deal_id < b.deal_id ? -1 : a.deal_id > b.deal_id ? 1 : 0))
  const cutoffMs = Date.parse(raw.cutoff)
  const prefix_events = raw.prefix_events.map(p => {
    if (!sameKeys(p, PREFIX_EVENT_KEYS) || typeof p.contract_id !== 'string' || !isCount(p.rank)) refuse('v_prefix_event_malformed')
    const t = pgInstant(p.created_at)
    if (!t) refuse('v_prefix_event_time_invalid')
    const after = t[0] > cutoffMs || (t[0] === cutoffMs && t[1] > 0)
    return { deal_id: p.contract_id, rank: p.rank, event_hash: p.event_hash, event_id: p.event_id,
      created_at: after ? p.created_at : new Date(t[0]).toISOString() }
  })
  return {
    cutoff: raw.cutoff, snapshot_timestamp: raw.snapshot_timestamp, key_history_hash: raw.key_history_hash,
    qualifying_leaves: qualifying, non_qualifying_total: raw.leaf_set.length - qualifying.length,
    reason_breakdown: breakdown, prefix_events,
  }
}

/** The trigger --out file in the comparator's trigger model, through the trigger script's own classify. */
export function normalizeTrigger(raw) {
  if (!sameKeys(raw, ['http_status', 'body'])) refuse('trigger_keys_not_pinned')
  const { ok, summary } = classify(raw.http_status, raw.body)
  return { exitCode: ok ? 0 : 1, status: summary.status, seq: summary.seq, hash: summary.hash,
    uncovered: summary.uncovered, cutoff: summary.cutoff, anchor: summary.anchor, pending: summary.pending }
}

/** The registration identity; its key id must be the one the public key derives. */
export async function normalizeRegistration(raw) {
  if (!sameKeys(raw, ['signing_key_id', 'signing_public_key'])) refuse('registration_keys_not_pinned')
  if (typeof raw.signing_public_key !== 'string' || !HEX64.test(raw.signing_public_key)) refuse('registration_public_key_invalid')
  if (raw.signing_key_id !== await keyIdOf(raw.signing_public_key)) refuse('registration_key_id_mismatch')
  return raw
}

/** The target the comparator will bind: the trigger's seq when created, the newest row when unchanged. */
function targetOf(trigger, s1) {
  if (!Array.isArray(s1.checkpoints) || s1.checkpoints.length === 0) return null
  if (trigger.status === 'created') return s1.checkpoints.find(c => c.seq === trigger.seq) ?? null
  const max = Math.max(...s1.checkpoints.map(c => c.seq))
  return s1.checkpoints.find(c => c.seq === max) ?? null
}

const hold = reasons => ({ ok: false, evidenceLine: `EVIDENCE HOLD: ${reasons.join(', ')}`, acceptanceLine: 'ACCEPTANCE N/A (E2E)',
  reasons, vEvidence: null, provider: null, anchorErrors: [], authCheck: null, anchorCheck: null })

/**
 * Evaluate parsed artifacts. `schemaPrefix` (required) is the target's last
 * applied tamper migration, stated by the operator from the manifest or the
 * recorded state read; `profiles` defaults to the pinned TSA profiles. Any
 * unexpected error is a HOLD naming only the stage, never the error's text,
 * which may quote artifact data.
 */
export async function evaluateArtifacts(raw, { profiles = TSA_PROFILES, schemaPrefix } = {}) {
  let stage = 'normalize'
  try {
    let trigger, s0, s1, v, registration
    try {
      if (!isObj(raw)) refuse('artifacts_not_an_object')
      trigger = normalizeTrigger(raw.trigger)
      s0 = normalizeSnapshot(raw.s0, 's0', profiles)
      s1 = normalizeSnapshot(raw.s1, 's1', profiles)
      v = normalizeV(raw.v)
      registration = await normalizeRegistration(raw.registration)
    } catch (e) {
      if (e instanceof ArtifactError) return hold([`artifact_invalid:${e.message}`])
      throw e
    }
    stage = 'verify'
    const target = targetOf(trigger, s1)
    const authCheck = await authenticateTarget(target, s1)
    const anchorCheck = await verifyAnchorRow(target, s1, profiles)
    stage = 'compare'
    const result = evaluateE2eEvidence({ trigger, s0, s1, v, registration, authCheck, anchorCheck, schemaPrefix })
    return { ...result, authCheck, anchorCheck }
  } catch {
    return hold([`internal_error:${stage}`])
  }
}

/** Read the five artifact files; an unreadable or non-JSON file is a HOLD. */
export async function evaluateFiles(paths, options) {
  const raw = {}
  for (const name of ['trigger', 's0', 's1', 'v', 'registration']) {
    if (typeof paths[name] !== 'string') return hold([`artifact_missing:${name}`])
    try {
      raw[name] = JSON.parse(readFileSync(paths[name], 'utf8'))
    } catch {
      return hold([`artifact_unreadable:${name}`])
    }
  }
  return evaluateArtifacts(raw, options)
}
