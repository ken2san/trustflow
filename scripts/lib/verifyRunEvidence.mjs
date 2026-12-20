// Pure offline E2E run-evidence comparator over synthetic or captured state
// snapshots (runbook Section E and P0a "E2E evidence").
//
// Zero database, CLI, network, filesystem, or credential access.
// Compares S0 -> S1 projections field by field, validates required trigger
// summary fields, checks t0 <= c <= t1, verifies coverage and history prefix
// directly against S1 rows and V snapshot data, and binds external
// cryptographic verdicts (Ed25519 `authenticateCheckpoint` and offline
// RFC 3161 token verification) to the exact persisted S1 rows before returning
// `EVIDENCE PASS`.
//
// IMPORTANT BOUNDARY: This module does NOT execute Ed25519 or ASN.1/RFC 3161
// cryptography itself and never claims cryptographic validation it did not
// perform. Callers must run `authenticateCheckpoint` (checkpointCanonical.ts)
// and offline RFC 3161 verification (tsaVerify.ts) and pass their row-bound
// verdict objects (`authCheck`, `anchorCheck`); any unbound or mismatched
// verdict fails closed with `EVIDENCE HOLD`.

import { createHash } from 'node:crypto'

export const PROJECTION_TABLES = Object.freeze([
  'checkpoints',
  'checkpoint_anchors',
  'signing_keys',
  'checkpoint_recovery_pins',
  'checkpoint_recovery_pin_revocations',
  'checkpoint_unanchorable',
])

export const OTHER_PROJECTION_TABLES = Object.freeze([
  'signing_keys',
  'checkpoint_recovery_pins',
  'checkpoint_recovery_pin_revocations',
  'checkpoint_unanchorable',
])

/** Approved TSA provider identifiers (decision 9: primary + fallback accepted). */
/**
 * The tamper-evidence migrations T in applied order (runbook R2, N = 13; the
 * manifest's migrations_T_ordered: v12, then F3's PUBLIC EXECUTE revoke, then v11). Kept equal to
 * ops/prod/tamper-release-manifest*.json by a unit test.
 */
export const TAMPER_MIGRATIONS = Object.freeze([
  '20261213090000', '20261213100000', '20261213110000', '20261213120000', '20261213130000', '20261213140000',
  '20261213150000', '20261213160000', '20261213170000', '20261213180000', '20261213200000', '20261213205000',
  '20261213210000',
])

/** The migration in T that creates each projected table (checked against the migration files by a unit test). */
export const TABLE_CREATED_BY = Object.freeze({
  signing_keys: '20261213090000',
  checkpoints: '20261213090000',
  checkpoint_anchors: '20261213090000',
  checkpoint_unanchorable: '20261213140000',
  checkpoint_recovery_pins: '20261213160000',
  checkpoint_recovery_pin_revocations: '20261213180000',
})

/**
 * The projected tables a target at schema prefix `prefix` (the last applied
 * entry of T) must have, and those it must not have yet (runbook E: "A table
 * not present at the target's migration prefix is projected as absent and must
 * stay so"; P1, T403-7). Null for a version that is not in T.
 */
export function tablesAtPrefix(prefix) {
  const k = TAMPER_MIGRATIONS.indexOf(prefix)
  if (k < 0) return null
  const required = []
  const absent = []
  for (const t of PROJECTION_TABLES) {
    (TAMPER_MIGRATIONS.indexOf(TABLE_CREATED_BY[t]) <= k ? required : absent).push(t)
  }
  return { required, absent }
}

/** Presence violations of S0 and S1 against the schema prefix. */
function verifySchemaPrefix(schemaPrefix, snapshots) {
  const expected = tablesAtPrefix(schemaPrefix)
  if (!expected) return [`schema_prefix_invalid:${typeof schemaPrefix === 'string' && /^\d{14}$/.test(schemaPrefix) ? schemaPrefix : 'malformed'}`]
  const reasons = []
  for (const [label, snap] of snapshots) {
    if (!isPlainObject(snap)) continue // validateSnapshot reports it
    for (const t of expected.required) if (snap[t] === 'absent') reasons.push(`required_table_absent:${label}:${t}`)
    for (const t of expected.absent) if (snap[t] !== 'absent') reasons.push(`table_present_beyond_prefix:${label}:${t}`)
  }
  return reasons
}

export const APPROVED_TSA_PROVIDERS = Object.freeze(['freetsa', 'sectigo'])
const APPROVED_TSA_SET = new Set(APPROVED_TSA_PROVIDERS)

const HEX_64 = /^[0-9a-f]{64}$/
const CANONICAL_MS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

export function canonicalInstant(v) {
  if (typeof v !== 'string' || !CANONICAL_MS.test(v)) return null
  const ms = Date.parse(v)
  return Number.isFinite(ms) && new Date(ms).toISOString() === v ? v : null
}

function isNonNegInt(v) {
  return Number.isSafeInteger(v) && v >= 0
}

function isPlainObject(v) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

/** Deterministic canonical JSON string (sorted keys) for field-by-field equality. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

/** Deterministic SHA-256 hex digest over the canonical JSON representation. */
export function canonicalSha256(value) {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}

function isApprovedProvider(provider) {
  return typeof provider === 'string' && APPROVED_TSA_SET.has(provider.toLowerCase())
}

function validateSnapshot(snap, label) {
  const errors = []
  if (!isPlainObject(snap)) return [`${label}_not_object`]
  if (!canonicalInstant(snap.timestamp)) errors.push(`${label}_timestamp_invalid`)
  if (!isNonNegInt(snap.event_count)) errors.push(`${label}_event_count_invalid`)
  if (!isNonNegInt(snap.deal_count)) errors.push(`${label}_deal_count_invalid`)
  for (const t of PROJECTION_TABLES) {
    const v = snap[t]
    if (v !== 'absent' && (!Array.isArray(v) || v.some(r => !isPlainObject(r)))) {
      errors.push(`${label}_${t}_invalid`)
    }
  }
  return errors
}

/**
 * Compare two row arrays as multisets of canonicalized rows so row ordering
 * differences do not mask or fabricate changes, while any single-field edit,
 * addition, or removal is detected.
 */
function diffRowArrays(before, after) {
  const beforeCounts = new Map()
  for (const row of before) {
    const key = canonicalJson(row)
    beforeCounts.set(key, (beforeCounts.get(key) ?? 0) + 1)
  }
  const added = []
  for (const row of after) {
    const key = canonicalJson(row)
    const count = beforeCounts.get(key) ?? 0
    if (count > 0) {
      if (count === 1) beforeCounts.delete(key)
      else beforeCounts.set(key, count - 1)
    } else {
      added.push(row)
    }
  }
  const removed = []
  for (const [key, count] of beforeCounts.entries()) {
    for (let i = 0; i < count; i += 1) removed.push(JSON.parse(key))
  }
  return { added, removed }
}

function maxCheckpointSeq(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0
  let max = 0
  for (const r of rows) {
    if (Number.isSafeInteger(r.seq) && r.seq > max) max = r.seq
  }
  return max
}

/**
 * Compare state projections S0 -> S1 under Section E rules.
 * - mode === 'unchanged': every table and count must be identical.
 * - mode === 'created': allows exactly one new `checkpoints` row matching
 *   `{ seq, hash, cutoff }` and exactly one new `checkpoint_anchors` row
 *   matching `{ seq, kind: 'rfc3161' }`; every other row, table, and count
 *   must be unchanged.
 */
export function compareStateProjection(s0, s1, { mode, expectedSeq, expectedHash, expectedCutoff } = {}) {
  const reasons = [
    ...validateSnapshot(s0, 's0'),
    ...validateSnapshot(s1, 's1'),
  ]
  if (reasons.length > 0) {
    return { ok: false, reasons, createdCheckpoint: null, createdAnchor: null }
  }

  if (s0.event_count !== s1.event_count) {
    reasons.push(`event_count_changed:${s0.event_count}->${s1.event_count}`)
  }
  if (s0.deal_count !== s1.deal_count) {
    reasons.push(`deal_count_changed:${s0.deal_count}->${s1.deal_count}`)
  }

  for (const t of OTHER_PROJECTION_TABLES) {
    if (s0[t] === 'absent' || s1[t] === 'absent') {
      if (s0[t] !== s1[t]) reasons.push(`table_presence_changed:${t}`)
      continue
    }
    const { added, removed } = diffRowArrays(s0[t], s1[t])
    if (added.length > 0 || removed.length > 0) {
      reasons.push(`unauthorized_delta:${t}:+${added.length}/-${removed.length}`)
    }
  }

  if (mode === 'unchanged') {
    for (const t of ['checkpoints', 'checkpoint_anchors']) {
      if (s0[t] === 'absent' || s1[t] === 'absent') {
        if (s0[t] !== s1[t]) reasons.push(`table_presence_changed:${t}`)
        continue
      }
      const { added, removed } = diffRowArrays(s0[t], s1[t])
      if (added.length > 0 || removed.length > 0) {
        reasons.push(`unauthorized_delta:${t}:+${added.length}/-${removed.length}`)
      }
    }
    return { ok: reasons.length === 0, reasons, createdCheckpoint: null, createdAnchor: null }
  }

  if (mode !== 'created') {
    return { ok: false, reasons: ['invalid_mode'], createdCheckpoint: null, createdAnchor: null }
  }

  let createdCheckpoint = null
  let createdAnchor = null

  if (s0.checkpoints === 'absent' || s1.checkpoints === 'absent') {
    reasons.push('checkpoints_table_absent')
  } else {
    const s0Max = maxCheckpointSeq(s0.checkpoints)
    const { added, removed } = diffRowArrays(s0.checkpoints, s1.checkpoints)
    if (removed.length > 0) {
      reasons.push(`checkpoints_existing_rows_modified:-${removed.length}`)
    }
    if (added.length !== 1) {
      reasons.push(`checkpoints_added_count:${added.length}`)
    } else {
      const cp = added[0]
      createdCheckpoint = cp
      if (cp.seq !== s0Max + 1 || cp.seq !== expectedSeq) {
        reasons.push(`checkpoint_seq_mismatch:got_${String(cp.seq)}_expected_${s0Max + 1}`)
      }
      if (cp.checkpoint_hash !== expectedHash) {
        reasons.push('checkpoint_hash_mismatch')
      }
      if (cp.created_at !== expectedCutoff) {
        reasons.push('checkpoint_cutoff_mismatch')
      }
    }
  }

  if (s0.checkpoint_anchors === 'absent' || s1.checkpoint_anchors === 'absent') {
    reasons.push('checkpoint_anchors_table_absent')
  } else {
    const { added, removed } = diffRowArrays(s0.checkpoint_anchors, s1.checkpoint_anchors)
    if (removed.length > 0) {
      reasons.push(`checkpoint_anchors_existing_rows_modified:-${removed.length}`)
    }
    if (added.length !== 1) {
      reasons.push(`checkpoint_anchors_added_count:${added.length}`)
    } else {
      const anchor = added[0]
      createdAnchor = anchor
      if (anchor.seq !== expectedSeq) {
        reasons.push(`anchor_seq_mismatch:got_${String(anchor.seq)}_expected_${expectedSeq}`)
      }
      if (anchor.kind !== 'rfc3161') {
        reasons.push(`anchor_kind_not_rfc3161:${String(anchor.kind)}`)
      }
    }
  }

  return { ok: reasons.length === 0, reasons, createdCheckpoint, createdAnchor }
}

function validateTriggerResult(trigger) {
  const reasons = []
  if (!isPlainObject(trigger)) return { ok: false, status: null, reasons: ['trigger_missing'] }
  if (trigger.exitCode !== 0) reasons.push(`trigger_exit_nonzero:${String(trigger.exitCode)}`)
  if (trigger.pending !== 0) reasons.push(`trigger_pending_nonzero:${String(trigger.pending)}`)
  if (!isNonNegInt(trigger.uncovered)) reasons.push('trigger_uncovered_invalid')
  if (!canonicalInstant(trigger.cutoff)) reasons.push('trigger_cutoff_invalid')

  if (trigger.status === 'created') {
    if (!Number.isSafeInteger(trigger.seq) || trigger.seq < 1) reasons.push('trigger_seq_invalid')
    if (typeof trigger.hash !== 'string' || !HEX_64.test(trigger.hash)) reasons.push('trigger_hash_invalid')
    if (trigger.anchor !== 'anchored') reasons.push(`trigger_anchor_not_anchored:${String(trigger.anchor)}`)
    return { ok: reasons.length === 0, status: 'created', reasons }
  }
  if (trigger.status === 'unchanged') {
    return { ok: reasons.length === 0, status: 'unchanged', reasons }
  }
  reasons.push(`trigger_status_unsupported:${String(trigger.status)}`)
  return { ok: false, status: null, reasons }
}

function validateBreakdown(breakdown, expectedUncovered) {
  if (!isPlainObject(breakdown)) return null
  const { id_not_uuid_only: a, tip_hash_invalid_only: b, both: c } = breakdown
  if (!isNonNegInt(a) || !isNonNegInt(b) || !isNonNegInt(c)) return null
  if (a + b + c !== expectedUncovered) return null
  return { id_not_uuid_only: a, tip_hash_invalid_only: b, both: c }
}

/**
 * Bind an external `authenticateCheckpoint` verdict to the actual S1 checkpoint
 * row, the persisted `s1.signing_keys` rows, and the registration signing key.
 */
function verifyAuthBinding({ authCheck, targetCp, s1, registration }) {
  const reasons = []
  if (!isPlainObject(registration)
      || typeof registration.signing_key_id !== 'string' || registration.signing_key_id.length === 0
      || typeof registration.signing_public_key !== 'string' || !HEX_64.test(registration.signing_public_key)) {
    reasons.push('registration_signing_key_missing')
    return reasons
  }
  if (!isPlainObject(authCheck) || authCheck.ok !== true) {
    reasons.push(`authenticate_failed:${authCheck?.reason ?? 'missing'}`)
    return reasons
  }
  if (!targetCp) {
    reasons.push('authenticate_target_checkpoint_missing')
    return reasons
  }
  if (!Array.isArray(s1?.signing_keys)) {
    reasons.push('authenticate_s1_signing_keys_missing')
    return reasons
  }

  const persistedKey = s1.signing_keys.find(
    k => k.kind === 'key'
      && k.purpose === 'signing'
      && k.key_id === registration.signing_key_id
      && k.public_key === registration.signing_public_key,
  )
  if (!persistedKey) {
    reasons.push('registration_signing_key_not_in_s1')
  }
  if (targetCp.key_id !== registration.signing_key_id) {
    reasons.push('checkpoint_key_id_not_registration_key')
  }
  if (typeof targetCp.signature !== 'string' || targetCp.signature.length === 0) {
    reasons.push('checkpoint_signature_missing')
  }

  if (authCheck.seq !== targetCp.seq) reasons.push('auth_binding_seq_mismatch')
  if (authCheck.checkpoint_hash !== targetCp.checkpoint_hash) reasons.push('auth_binding_hash_mismatch')
  if (authCheck.key_id !== targetCp.key_id) reasons.push('auth_binding_key_id_mismatch')
  if (authCheck.signature !== targetCp.signature) reasons.push('auth_binding_signature_mismatch')
  if (authCheck.signing_public_key !== registration.signing_public_key) {
    reasons.push('auth_binding_public_key_mismatch')
  }
  const expectedKeysSha = canonicalSha256(s1.signing_keys)
  if (authCheck.signing_keys_sha256 !== expectedKeysSha) {
    reasons.push('auth_binding_signing_keys_mismatch')
  }
  return reasons
}

/**
 * Verify Section E history prefix directly against the earlier checkpoint's
 * leaves and the V snapshot's `qualifying_leaves` and `prefix_events` at cutoff `c`.
 */
function verifyHistoryBinding({ earlierCp, v, cutoff, requireGrowthFromPrev }) {
  const reasons = []
  if (!earlierCp || !Array.isArray(earlierCp.leaves)) {
    reasons.push('history_earlier_checkpoint_leaves_missing')
    return reasons
  }
  if (!isPlainObject(v) || !Array.isArray(v.prefix_events)) {
    reasons.push('history_prefix_events_missing')
    return reasons
  }

  // Index V qualifying leaves by deal_id for presence / monotonic event_count check.
  const currentByDeal = new Map()
  if (Array.isArray(v.qualifying_leaves)) {
    for (const leaf of v.qualifying_leaves) {
      if (isPlainObject(leaf) && typeof leaf.deal_id === 'string') {
        currentByDeal.set(leaf.deal_id, leaf)
      }
    }
  }

  // Index V prefix_events by deal_id (must be unique per deal).
  const prefixByDeal = new Map()
  for (const row of v.prefix_events) {
    if (!isPlainObject(row) || typeof row.deal_id !== 'string') {
      reasons.push('history_prefix_row_malformed')
      continue
    }
    if (prefixByDeal.has(row.deal_id)) {
      reasons.push(`history_prefix_duplicate:${row.deal_id}`)
    } else {
      prefixByDeal.set(row.deal_id, row)
    }
  }

  for (const leaf of earlierCp.leaves) {
    if (!isPlainObject(leaf) || typeof leaf.deal_id !== 'string'
        || !isNonNegInt(leaf.event_count) || typeof leaf.tip_hash !== 'string') {
      reasons.push('history_earlier_leaf_malformed')
      continue
    }
    if (requireGrowthFromPrev) {
      const cur = currentByDeal.get(leaf.deal_id)
      if (!cur) {
        reasons.push(`history_leaf_missing:${leaf.deal_id}`)
      } else if (!isNonNegInt(cur.event_count) || cur.event_count < leaf.event_count) {
        reasons.push(`history_event_count_regressed:${leaf.deal_id}`)
      }
    }
    const pRow = prefixByDeal.get(leaf.deal_id)
    if (!pRow) {
      reasons.push(`history_prefix_leaf_missing:${leaf.deal_id}`)
      continue
    }
    if (pRow.rank !== leaf.event_count || pRow.event_hash !== leaf.tip_hash) {
      reasons.push(`history_prefix_mismatch:${leaf.deal_id}`)
    }
    const evTime = canonicalInstant(pRow.created_at)
    if (!evTime || evTime > cutoff) {
      reasons.push(`history_prefix_after_cutoff:${leaf.deal_id}`)
    }
  }

  return reasons
}

/**
 * Bind an external offline RFC 3161 verification verdict (`anchorCheck`) to
 * the actual `rfc3161` row in `S1.checkpoint_anchors` and `targetCp`.
 */
function verifyAnchorBinding({ anchorCheck, targetAnchor, targetCp }) {
  const reasons = []
  if (!targetCp) {
    reasons.push('anchor_target_checkpoint_missing')
    return reasons
  }
  if (!targetAnchor) {
    reasons.push('anchor_row_missing_in_s1')
    return reasons
  }
  if (targetAnchor.seq !== targetCp.seq) {
    reasons.push('anchor_row_seq_mismatch')
  }
  if (targetAnchor.kind !== 'rfc3161') {
    reasons.push(`anchor_row_kind_not_rfc3161:${String(targetAnchor.kind)}`)
  }
  if (typeof targetAnchor.token_sha256 !== 'string' || !HEX_64.test(targetAnchor.token_sha256)) {
    reasons.push('anchor_row_token_sha256_invalid')
  }
  if (!isApprovedProvider(targetAnchor.provider)) {
    reasons.push(`anchor_row_provider_unapproved:${String(targetAnchor.provider)}`)
  }

  if (!isPlainObject(anchorCheck) || anchorCheck.ok !== true) {
    reasons.push(`anchor_verify_failed:${anchorCheck?.reason ?? 'missing'}`)
    return reasons
  }
  if (anchorCheck.seq !== targetAnchor.seq) reasons.push('anchor_binding_seq_mismatch')
  if (anchorCheck.kind !== 'rfc3161') reasons.push('anchor_binding_kind_mismatch')
  if (anchorCheck.hash !== targetCp.checkpoint_hash) reasons.push('anchor_hash_mismatch')
  if (anchorCheck.token_sha256 !== targetAnchor.token_sha256) reasons.push('anchor_binding_token_sha256_mismatch')
  if (anchorCheck.provider !== targetAnchor.provider) reasons.push('anchor_binding_provider_mismatch')
  if (!isApprovedProvider(anchorCheck.provider)) {
    reasons.push(`anchor_binding_provider_unapproved:${String(anchorCheck.provider)}`)
  }

  return reasons
}

/**
 * Evaluate the E2E variant of Section E over captured/synthetic snapshots.
 *
 * `schemaPrefix` is the last applied entry of TAMPER_MIGRATIONS on the target;
 * it is required. Every table that prefix creates must be present in S0 and S1,
 * and every table a later entry creates must be absent.
 *
 * All external cryptographic verdicts (`authCheck`, `anchorCheck`) must be
 * explicitly bound to the persisted `S1` rows; history prefix checks are
 * verified directly against `S1` checkpoint leaves and `V.prefix_events`.
 *
 * Returns `{ ok, evidenceLine, acceptanceLine, reasons, vEvidence, provider, anchorErrors }`.
 * `vEvidence` is populated ONLY when coverage stability matches the signer's
 * attested leaves and uncovered count (Section E check 3).
 */
export function evaluateE2eEvidence({
  trigger,
  s0,
  s1,
  v,
  registration,
  authCheck,
  anchorCheck,
  schemaPrefix,
} = {}) {
  const trig = validateTriggerResult(trigger)
  // Required tables first: a table missing at the reviewed prefix is never a pass, whatever else holds.
  const reasons = [...verifySchemaPrefix(schemaPrefix, [['s0', s0], ['s1', s1]]), ...trig.reasons]

  if (!trig.ok) {
    return {
      ok: false,
      evidenceLine: `EVIDENCE HOLD: ${reasons.join(', ')}`,
      acceptanceLine: 'ACCEPTANCE N/A (E2E)',
      reasons,
      vEvidence: null,
      provider: anchorCheck?.provider ?? null,
      anchorErrors: anchorCheck?.anchorErrors ?? [],
    }
  }

  const proj = compareStateProjection(s0, s1, {
    mode: trig.status,
    expectedSeq: trigger.seq,
    expectedHash: trigger.hash,
    expectedCutoff: trigger.cutoff,
  })
  reasons.push(...proj.reasons)

  // Window check: t0 <= c <= t1 (canonical UTC ms strings compare lexicographically).
  const t0 = canonicalInstant(s0?.timestamp)
  const t1 = canonicalInstant(s1?.timestamp)
  const c = trigger.cutoff
  if (t0 && t1 && (c < t0 || c > t1)) {
    reasons.push(`cutoff_outside_window:${c}_not_in_[${t0},${t1}]`)
  }

  // Target checkpoint and anchor rows in S1.
  let targetCp = null
  let prevCp = null
  let targetAnchor = null
  if (trig.status === 'created') {
    targetCp = proj.createdCheckpoint
    targetAnchor = proj.createdAnchor
    if (Array.isArray(s0?.checkpoints) && targetCp && targetCp.seq > 1) {
      prevCp = s0.checkpoints.find(cp => cp.seq === targetCp.seq - 1) ?? null
    }
  } else if (Array.isArray(s1?.checkpoints) && s1.checkpoints.length > 0) {
    const maxSeq = maxCheckpointSeq(s1.checkpoints)
    targetCp = s1.checkpoints.find(cp => cp.seq === maxSeq) ?? null
    if (Array.isArray(s1?.checkpoint_anchors) && targetCp) {
      const matchingAnchors = s1.checkpoint_anchors.filter(
        a => a.seq === targetCp.seq && a.kind === 'rfc3161',
      )
      if (matchingAnchors.length === 1) {
        targetAnchor = matchingAnchors[0]
      } else if (matchingAnchors.length > 1) {
        reasons.push(`unchanged_anchor_row_duplicate:${matchingAnchors.length}`)
      }
    }
  } else {
    reasons.push('unchanged_requires_existing_checkpoint')
  }

  // 2. Authentication check bound to S1 checkpoint, S1 signing_keys, and registration key.
  reasons.push(...verifyAuthBinding({ authCheck, targetCp, s1, registration }))

  // 3. Stability of coverage in V, bound to S1's transaction snapshot and cutoff c.
  let coverageStable = false
  if (!isPlainObject(v) || !Array.isArray(v.qualifying_leaves) || !isNonNegInt(v.non_qualifying_total)) {
    reasons.push('v_snapshot_invalid')
  } else {
    if (v.cutoff !== c) reasons.push('v_cutoff_mismatch')
    if (t1 && v.snapshot_timestamp !== t1) reasons.push('v_snapshot_timestamp_mismatch')

    if (!targetCp || !Array.isArray(targetCp.leaves)) {
      reasons.push('checkpoint_leaves_missing')
    } else {
      const leavesMatch = canonicalJson(v.qualifying_leaves) === canonicalJson(targetCp.leaves)
      const uncoveredMatch = v.non_qualifying_total === trigger.uncovered
      if (!leavesMatch) reasons.push('coverage_leaves_mismatch')
      if (!uncoveredMatch) reasons.push(`coverage_uncovered_mismatch:v=${v.non_qualifying_total},attested=${trigger.uncovered}`)
      if (leavesMatch && uncoveredMatch && v.cutoff === c && (!t1 || v.snapshot_timestamp === t1)) {
        coverageStable = true
      }
    }
  }

  let vEvidence = null
  if (coverageStable) {
    const parsedBreakdown = validateBreakdown(v.reason_breakdown, trigger.uncovered)
    if (!parsedBreakdown) {
      reasons.push('v_reason_breakdown_invalid')
    } else {
      vEvidence = parsedBreakdown
    }
  }

  // 4. History & key_history_hash checks directly bound to S1 leaves and V.prefix_events.
  if (trig.status === 'created' && targetCp && targetCp.seq > 1) {
    if (!prevCp) {
      reasons.push('previous_checkpoint_missing')
    } else {
      if (targetCp.key_history_hash !== prevCp.key_history_hash) {
        reasons.push('key_history_hash_changed')
      }
      reasons.push(...verifyHistoryBinding({
        earlierCp: prevCp,
        v,
        cutoff: c,
        requireGrowthFromPrev: true,
      }))
    }
  }
  if (trig.status === 'unchanged' && targetCp) {
    if (v?.key_history_hash !== targetCp.key_history_hash) {
      reasons.push('unchanged_key_history_hash_mismatch')
    }
    reasons.push(...verifyHistoryBinding({
      earlierCp: targetCp,
      v,
      cutoff: c,
      requireGrowthFromPrev: false,
    }))
  }

  // 5. Anchor check bound to actual S1.checkpoint_anchors row and targetCp.
  reasons.push(...verifyAnchorBinding({ anchorCheck, targetAnchor, targetCp }))

  const ok = reasons.length === 0
  return {
    ok,
    evidenceLine: ok ? 'EVIDENCE PASS' : `EVIDENCE HOLD: ${reasons.join(', ')}`,
    acceptanceLine: 'ACCEPTANCE N/A (E2E)',
    reasons,
    vEvidence: coverageStable ? vEvidence : null,
    provider: targetAnchor?.provider ?? anchorCheck?.provider ?? null,
    anchorErrors: anchorCheck?.anchorErrors ?? [],
  }
}
