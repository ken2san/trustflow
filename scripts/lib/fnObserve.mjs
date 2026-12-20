// Pure parser and contract classifier for already-captured
// `supabase functions list -o json` output (runbook P0a: `fnObserve`).
//
// No CLI, network, filesystem, database, or credential access lives here.
// Unlike `fnRead` in scripts/r14/lib.mjs, `fnObserve` does NOT abort on an
// empty list, `status !== 'ACTIVE'`, or `verify_jwt === false`; it returns
// `absent` or the raw `present` row with its full key set so callers (P0a,
// P0b, P6, P10) can decide restoration or stop on contract violations.

export const CONTRACT_CATEGORIES = Object.freeze([
  'restorable_setting',
  'required_state',
  'generated_metadata',
  'verified_result',
  'setting_like_metadata',
])

const CATEGORY_SET = new Set(CONTRACT_CATEGORIES)
const ALLOWED_RESTORABLE_SETTINGS = new Set(['verify_jwt'])
const HEX_64 = /^[0-9a-f]{64}$/

function deepEqual(a, b) {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false
    return a.every((v, i) => deepEqual(v, b[i]))
  }
  const ak = Object.keys(a).sort()
  const bk = Object.keys(b).sort()
  if (ak.length !== bk.length) return false
  return ak.every((k, i) => k === bk[i] && deepEqual(a[k], b[k]))
}

export class FnObserveError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}:${detail}` : code)
    this.name = 'FnObserveError'
    this.code = code
    if (detail !== undefined) this.detail = detail
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Parse raw JSON text captured from `supabase functions list -o json`.
 * Fails closed on invalid JSON, non-array payloads, non-object rows, or rows
 * lacking a non-empty string `slug`. An empty array `[]` is valid.
 */
export function parseFunctionsListJson(rawJson) {
  if (typeof rawJson !== 'string') {
    throw new FnObserveError('functions_list_not_string')
  }
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    throw new FnObserveError('functions_list_not_json')
  }
  if (!Array.isArray(parsed)) {
    throw new FnObserveError('functions_list_not_array')
  }
  for (let i = 0; i < parsed.length; i += 1) {
    const row = parsed[i]
    if (!isPlainObject(row)) {
      throw new FnObserveError('functions_list_malformed_row', `index_${i}`)
    }
    if (typeof row.slug !== 'string' || row.slug.length === 0) {
      throw new FnObserveError('functions_list_malformed_slug', `index_${i}`)
    }
  }
  return parsed
}

/**
 * Validate a caller-provided raw-key contract (`{ [rawKey]: category }`).
 * Returns a null-prototype copy of the contract plus any restorable settings
 * outside the P0a-allowed set (`verify_jwt`).
 */
export function validateContract(contract) {
  if (!isPlainObject(contract)) {
    throw new FnObserveError('contract_not_object')
  }
  const normalized = Object.create(null)
  const disallowedRestorableSettings = []
  for (const key of Object.keys(contract).sort()) {
    const category = contract[key]
    if (typeof category !== 'string' || !CATEGORY_SET.has(category)) {
      throw new FnObserveError('contract_invalid_category', `${key}=${String(category)}`)
    }
    normalized[key] = category
    if (category === 'restorable_setting' && !ALLOWED_RESTORABLE_SETTINGS.has(key)) {
      disallowedRestorableSettings.push(key)
    }
  }
  return { normalized, disallowedRestorableSettings }
}

/**
 * Classify every own enumerable raw key of a present function row under a
 * caller-provided contract.
 *
 * Unknown raw keys and any `restorable_setting` other than `verify_jwt` flag
 * `stop: true` (runbook P0a: unknown key stop and applicability stop).
 */
export function classifyRawRow(row, contract) {
  if (!isPlainObject(row)) {
    throw new FnObserveError('row_not_object')
  }
  const { normalized, disallowedRestorableSettings } = validateContract(contract)
  const rawKeys = Object.keys(row).sort()
  const unknownKeys = []
  const classified = {}
  const byCategory = Object.fromEntries(CONTRACT_CATEGORIES.map(c => [c, {}]))

  for (const key of rawKeys) {
    if (!Object.hasOwn(normalized, key)) {
      unknownKeys.push(key)
      continue
    }
    const category = normalized[key]
    classified[key] = { category, value: row[key] }
    byCategory[category][key] = row[key]
  }

  const stopReasons = []
  if (unknownKeys.length > 0) {
    stopReasons.push(`unknown_raw_keys:${unknownKeys.join(',')}`)
  }
  if (disallowedRestorableSettings.length > 0) {
    stopReasons.push(`disallowed_restorable_settings:${disallowedRestorableSettings.join(',')}`)
  }

  return {
    rawKeys,
    unknownKeys,
    disallowedRestorableSettings,
    classified,
    byCategory,
    complete: unknownKeys.length === 0,
    applicable: unknownKeys.length === 0 && disallowedRestorableSettings.length === 0,
    stop: stopReasons.length > 0,
    stopReasons,
  }
}

/**
 * Pure `fnObserve`: observe one function slug from already-captured
 * `supabase functions list -o json` output.
 *
 * - Never suppresses `status !== 'ACTIVE'` or `verify_jwt === false` (or
 *   missing/null values).
 * - Returns `{ state: 'absent', slug, row: null, rawKeys: [], classification: null }`
 *   when no row matches `slug` (including an empty list `[]`).
 * - Returns `{ state: 'present', slug, row, rawKeys, classification }` when
 *   exactly one row matches `slug`, with `classification` populated whenever
 *   `options.contract` is provided.
 * - Fails closed on malformed JSON/rows or duplicate matching slugs.
 */
export function fnObserve(rawJson, slug, { contract } = {}) {
  if (typeof slug !== 'string' || slug.length === 0) {
    throw new FnObserveError('slug_required')
  }
  // Validate caller-supplied contract eagerly even when the function is absent,
  // so a broken contract is never masked by absence.
  if (contract !== undefined) {
    validateContract(contract)
  }

  const rows = parseFunctionsListJson(rawJson)
  const matches = rows.filter(r => r.slug === slug)
  if (matches.length > 1) {
    throw new FnObserveError('duplicate_function_slug', slug)
  }
  if (matches.length === 0) {
    return {
      state: 'absent',
      slug,
      row: null,
      rawKeys: [],
      classification: null,
    }
  }

  const rawRow = matches[0]
  const row = { ...rawRow }
  const rawKeys = Object.keys(row).sort()
  const classification = contract !== undefined ? classifyRawRow(row, contract) : null

  return {
    state: 'present',
    slug,
    row,
    rawKeys,
    classification,
  }
}

/**
 * Capture a P0a baseline from an observed, contract-classified present row.
 * Requires a complete, applicable classification, `status === 'ACTIVE'`,
 * `verify_jwt === true`, and a 64-hex `ezbr_sha256`.
 */
export function captureBaseline(observed) {
  if (!observed || observed.state !== 'present' || !observed.classification) {
    throw new FnObserveError('baseline_requires_classified_present_row')
  }
  const { classification, row, slug } = observed
  if (classification.stop) {
    throw new FnObserveError('baseline_contract_stop', classification.stopReasons.join(';'))
  }
  if (row.status !== 'ACTIVE') {
    throw new FnObserveError('baseline_status_not_active', String(row.status))
  }
  if (row.verify_jwt !== true) {
    throw new FnObserveError('baseline_verify_jwt_not_true', String(row.verify_jwt))
  }
  if (typeof row.ezbr_sha256 !== 'string' || !HEX_64.test(row.ezbr_sha256)) {
    throw new FnObserveError('baseline_ezbr_invalid')
  }
  return {
    slug,
    status: row.status,
    verify_jwt: row.verify_jwt,
    ezbr_sha256: row.ezbr_sha256,
    settingLike: structuredClone(classification.byCategory.setting_like_metadata),
  }
}

/**
 * Compare a post-deploy/restoration `fnObserve` result against a captured
 * P0a baseline (update vs recreation). Pure: returns `{ ok, mismatches }`.
 *
 * - `mode: 'update'` requires `predecessorVersion` (integer) and checks
 *   `row.version > predecessorVersion`.
 * - `mode: 'recreation'` skips the version increment check (no predecessor).
 * - The observed slug (requested and raw row) must equal `baseline.slug`;
 *   otherwise the result is `slug_mismatch` and nothing else is compared.
 */
export function compareReadback(observed, baseline, { mode, predecessorVersion } = {}) {
  if (mode !== 'update' && mode !== 'recreation') {
    throw new FnObserveError('readback_invalid_mode', String(mode))
  }
  if (mode === 'update' && !Number.isInteger(predecessorVersion)) {
    throw new FnObserveError('readback_predecessor_version_required')
  }
  if (
    !baseline ||
    typeof baseline !== 'object' ||
    !HEX_64.test(baseline.ezbr_sha256 ?? '') ||
    typeof baseline.slug !== 'string' ||
    baseline.slug.length === 0
  ) {
    throw new FnObserveError('readback_invalid_baseline')
  }

  const mismatches = []
  if (!observed || observed.state !== 'present') {
    mismatches.push('function_absent')
    return { ok: false, mismatches }
  }
  // Function identity: the readback must be of the baseline's function, by both
  // the requested slug and the raw row's own slug. Fail closed before comparing
  // any other field, since another function's fields are not comparable.
  if (observed.slug !== baseline.slug || observed.row?.slug !== baseline.slug) {
    mismatches.push(`slug_mismatch:${String(observed.row?.slug)}`)
    return { ok: false, mismatches }
  }
  if (!observed.classification) {
    mismatches.push('classification_missing')
    return { ok: false, mismatches }
  }
  if (observed.classification.stop) {
    mismatches.push(...observed.classification.stopReasons)
  }
  if (observed.row.status !== baseline.status) {
    mismatches.push(`status_mismatch:${String(observed.row.status)}`)
  }
  if (observed.row.verify_jwt !== baseline.verify_jwt) {
    mismatches.push(`verify_jwt_mismatch:${String(observed.row.verify_jwt)}`)
  }
  if (observed.row.ezbr_sha256 !== baseline.ezbr_sha256) {
    mismatches.push('ezbr_mismatch')
  }
  if (mode === 'update') {
    if (!Number.isInteger(observed.row.version) || observed.row.version <= predecessorVersion) {
      mismatches.push(`version_not_incremented:${String(observed.row.version)}<=${predecessorVersion}`)
    }
  }

  const observedSettingLike = observed.classification.byCategory.setting_like_metadata
  const baselineSettingLike = baseline.settingLike ?? {}
  const settingKeys = new Set([
    ...Object.keys(baselineSettingLike),
    ...Object.keys(observedSettingLike),
  ])
  for (const key of [...settingKeys].sort()) {
    const inBase = Object.hasOwn(baselineSettingLike, key)
    const inObs = Object.hasOwn(observedSettingLike, key)
    if (!inBase || !inObs || !deepEqual(observedSettingLike[key], baselineSettingLike[key])) {
      mismatches.push(`setting_like_mismatch:${key}`)
    }
  }

  return { ok: mismatches.length === 0, mismatches }
}
