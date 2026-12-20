// The one strict schema for checkpoint_prepare's response (T482), derived from
// the SQL that builds it:
//   * 20261213100000 (v2) checkpoint_prepare: now, next_seq, previous, pending,
//     recheck_events, leaves, uncovered, key_rows;
//   * 20261213090000 (v1) checkpoint_row_json: the stored checkpoint rows in
//     previous and pending, plus predecessor_hash;
//   * 20261213140000 (v6): the pending filter and the unanchorable list.
// Every key the SQL emits is required as an own property, no other key is
// accepted, each value has its exact type and bound, and SQL NULL is accepted
// only where the column or expression can be NULL. Pure: no I/O.
//
// The signer runs this on every prepare body (initial and refreshed) before
// any backlog work, TSA call, signing or write; a body that fails it is a
// fixed refusal (snapshot_malformed). An unreadable RPC is a different
// outcome and never reaches here.
//
// parsePrepared returns a typed, freshly built copy holding exactly the
// schema's fields (T483). The handler works only on that copy, so the type
// checker, not a grep, is what limits its reads to validated fields.

import {
  CHECKPOINT_INT_MAX, GENESIS, headerOf, isCanonicalTimestamp, keyHistoryLine, leafData, signingPayload,
  type CheckpointHeader, type KeyHistoryRow, type KeyRow, type Leaf, type StatusRow, type StoredCheckpoint,
} from '../_shared/checkpointCanonical.ts'
import { isSupportedHashVersion } from '../_shared/eventCanonical.ts'
import { buildEventCanonicalV5, V5_HASH_VERSION } from '../_shared/eventCanonicalV5.ts'

/** Top-level keys of checkpoint_prepare (v2 body plus v6 'unanchorable'). */
export const PREPARED_KEYS = ['now', 'next_seq', 'previous', 'pending', 'recheck_events', 'leaves', 'uncovered', 'key_rows', 'unanchorable'] as const
/** checkpoint_row_json (v1). */
export const CHECKPOINT_ROW_KEYS = ['checkpoint_version', 'hash_alg', 'sig_alg', 'seq', 'created_at', 'tree_size', 'root',
  'prev_checkpoint_hash', 'key_id', 'key_history_hash', 'checkpoint_hash', 'signature', 'leaves', 'predecessor_hash'] as const
/** A leaf as prepare lists it and as checkpoint_record stores it. */
export const LEAF_KEYS = ['contract_id', 'head_event_id', 'head_event_hash', 'event_count'] as const
/** The recheck_events projection (v2). */
export const EVENT_KEYS = ['id', 'type', 'contract_id', 'actor_id', 'dod_hash', 'created_at', 'prev_event_hash', 'payload_hash',
  'agreement_hash', 'hash_version', 'credential_id', 'issuer_kind', 'event_hash'] as const
export const KEY_ROW_KEYS = ['kind', 'key_id', 'alg', 'purpose', 'public_key', 'valid_from', 'authorized_by', 'authorization_signature', 'recorded_at'] as const
export const STATUS_ROW_KEYS = ['kind', 'key_id', 'status', 'effective_at', 'recorded_at', 'authorized_by', 'authorization_signature'] as const
/** The unanchorable list (v6). */
export const UNANCHORABLE_KEYS = ['seq', 'checkpoint_hash', 'reason', 'key_id', 'compromise_effective_at'] as const

/** A leaf as prepare lists it (the signer's leaf plus its head event id). */
export interface SnapshotLeaf extends Leaf { head_event_id: string }
/** A stored checkpoint row (checkpoint_row_json) with its predecessor's hash. */
export interface SnapshotCheckpoint extends StoredCheckpoint { leaves: SnapshotLeaf[], predecessor_hash: string | null }
/** One recheck event, exactly the v2 projection (NULL where the column allows it). */
export interface SnapshotEvent {
  id: string
  type: string
  contract_id: string
  actor_id: string
  dod_hash: string | null
  created_at: string
  prev_event_hash: string | null
  payload_hash: string | null
  agreement_hash: string | null
  hash_version: number | null
  credential_id: string | null
  issuer_kind: string | null
  event_hash: string | null
}
export interface SnapshotUnanchorable { seq: number, checkpoint_hash: string, reason: 'key_compromised', key_id: string, compromise_effective_at: string }
/** The whole prepare body, as the signer may use it. */
export interface PreparedSnapshot {
  now: string
  next_seq: number
  previous: SnapshotCheckpoint | null
  pending: SnapshotCheckpoint[]
  recheck_events: SnapshotEvent[]
  leaves: SnapshotLeaf[]
  uncovered: number
  key_rows: KeyHistoryRow[]
  unanchorable: SnapshotUnanchorable[]
}

const HEX64 = /^[0-9a-f]{64}$/
const HEX128 = /^[0-9a-f]{128}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const KEY_ID = /^ed25519:[0-9a-f]{16}$/
// PostgreSQL's JSON rendering of timestamptz: ISO 8601, 0–6 fractional digits, numeric offset.
const PG_TIMESTAMPTZ = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/

type Obj = Record<string, unknown>
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x) && Object.getPrototypeOf(x) === Object.prototype
/** Exactly these own data properties, no accessors, nothing else. */
function exactKeys(x: unknown, keys: readonly string[]): x is Obj {
  if (!isObj(x)) return false
  const own = Object.getOwnPropertyNames(x)
  if (own.length !== keys.length) return false
  for (const k of keys) {
    const d = Object.getOwnPropertyDescriptor(x, k)
    if (!d || !('value' in d) || d.value === undefined) return false
  }
  return true
}
const isInt = (x: unknown, min: number, max: number): x is number => Number.isSafeInteger(x) && (x as number) >= min && (x as number) <= max
const isSeq = (x: unknown): x is number => isInt(x, 1, CHECKPOINT_INT_MAX)
const hex64 = (x: unknown): x is string => typeof x === 'string' && HEX64.test(x)
const hex64OrNull = (x: unknown) => x === null || hex64(x)

/** A real instant in PostgreSQL's timestamptz JSON form (any offset; calendar fields must exist). */
export function isPgTimestamptz(x: unknown): x is string {
  if (typeof x !== 'string') return false
  const m = PG_TIMESTAMPTZ.exec(x)
  if (!m) return false
  const [y, mo, d, h, mi, s] = [1, 2, 3, 4, 5, 6].map(i => Number(m[i]))
  const local = new Date(Date.UTC(y, mo - 1, d, h, mi, s))
  return local.getUTCFullYear() === y && local.getUTCMonth() === mo - 1 && local.getUTCDate() === d
    && local.getUTCHours() === h && local.getUTCMinutes() === mi && local.getUTCSeconds() === s
    && Number(m[9]) <= 23 && Number(m[10]) <= 59 && Number(m[11] ?? 0) <= 59 && !Number.isNaN(Date.parse(x))
}

function leafOk(l: unknown): boolean {
  if (!exactKeys(l, LEAF_KEYS) || typeof l.head_event_id !== 'string' || !UUID.test(l.head_event_id)) return false
  leafData(l as unknown as Leaf) // contract_id UUID, head_event_hash 64 hex, event_count in 1..INT_MAX
  return true
}

function checkpointRowOk(c: unknown): c is Obj & { seq: number } {
  if (!exactKeys(c, CHECKPOINT_ROW_KEYS)) return false
  signingPayload(headerOf(c as unknown as CheckpointHeader)) // every header field, frozen v1 rules
  if (!hex64(c.checkpoint_hash) || typeof c.signature !== 'string' || !HEX128.test(c.signature)) return false
  if (!Array.isArray(c.leaves) || c.leaves.length !== c.tree_size || !c.leaves.every(leafOk)) return false
  // predecessor_hash: NULL for seq 1 (no row seq 0); otherwise the stored hash of seq - 1, which SQL
  // returns as NULL only if that row is missing — never legitimately, so it is refused.
  return c.seq === 1 ? c.predecessor_hash === null : hex64(c.predecessor_hash)
}

/** One recheck event, version-aware, as the walk consumes it (link, hash recomputation). */
function eventOk(e: unknown): boolean {
  if (!exactKeys(e, EVENT_KEYS)) return false
  // Columns NOT NULL in public.events: id (uuid), type, contract_id, actor_id, created_at.
  if (typeof e.id !== 'string' || !UUID.test(e.id) || typeof e.contract_id !== 'string' || !UUID.test(e.contract_id)) return false
  if (typeof e.type !== 'string' || e.type.length === 0 || typeof e.actor_id !== 'string') return false
  if (!isPgTimestamptz(e.created_at)) return false
  // Nullable columns: their own formats, or NULL.
  if (!hex64OrNull(e.dod_hash) || !hex64OrNull(e.payload_hash) || !hex64OrNull(e.agreement_hash) || !hex64OrNull(e.event_hash)) return false
  if (!(e.prev_event_hash === null || e.prev_event_hash === GENESIS || hex64(e.prev_event_hash))) return false
  if (e.hash_version === V5_HASH_VERSION) return buildEventCanonicalV5(e).ok
  // Legacy: NULL (pre-column, inferred 1 or 2) or a supported recorded version; never v5 authority values.
  if (!(e.hash_version === null || (Number.isInteger(e.hash_version) && isSupportedHashVersion(e.hash_version)))) return false
  return e.credential_id === null && e.issuer_kind === null
}

function keyRowOk(r: unknown): boolean {
  if (!isObj(r) || !exactKeys(r, r.kind === 'key' ? KEY_ROW_KEYS : STATUS_ROW_KEYS)) return false
  keyHistoryLine(r as unknown as KeyHistoryRow) // kind, ids, hex, purposes, statuses, canonical times, authorization shape
  return isCanonicalTimestamp(r.recorded_at)
}

function unanchorableOk(u: unknown): boolean {
  return exactKeys(u, UNANCHORABLE_KEYS) && isSeq(u.seq) && hex64(u.checkpoint_hash) && u.reason === 'key_compromised'
    && typeof u.key_id === 'string' && KEY_ID.test(u.key_id) && isCanonicalTimestamp(u.compromise_effective_at)
}

/** A fresh object with exactly `keys`, copied from a validated `o`. */
function pick<T>(o: unknown, keys: readonly string[]): T {
  const src = o as Obj
  return Object.fromEntries(keys.map(k => [k, src[k]])) as T
}
const leafCopy = (l: unknown) => pick<SnapshotLeaf>(l, LEAF_KEYS)
const checkpointCopy = (c: unknown): SnapshotCheckpoint =>
  ({ ...pick<SnapshotCheckpoint>(c, CHECKPOINT_ROW_KEYS), leaves: ((c as Obj).leaves as unknown[]).map(leafCopy) })
const keyRowCopy = (r: unknown): KeyHistoryRow => ((r as Obj).kind === 'key'
  ? pick<KeyRow>(r, KEY_ROW_KEYS) : pick<StatusRow>(r, STATUS_ROW_KEYS))

/**
 * The validated body as a typed, fresh copy holding exactly the schema's
 * fields, or null when it fails validatePrepared.
 */
export function parsePrepared(body: unknown): PreparedSnapshot | null {
  if (!validatePrepared(body)) return null
  const p = body as Obj
  return {
    now: p.now as string,
    next_seq: p.next_seq as number,
    previous: p.previous === null ? null : checkpointCopy(p.previous),
    pending: (p.pending as unknown[]).map(checkpointCopy),
    recheck_events: (p.recheck_events as unknown[]).map(e => pick<SnapshotEvent>(e, EVENT_KEYS)),
    leaves: (p.leaves as unknown[]).map(leafCopy),
    uncovered: p.uncovered as number,
    key_rows: (p.key_rows as unknown[]).map(keyRowCopy),
    unanchorable: (p.unanchorable as unknown[]).map(u => pick<SnapshotUnanchorable>(u, UNANCHORABLE_KEYS)),
  }
}

/**
 * The whole prepare body, or false. Also checks what the SQL guarantees
 * between fields: next_seq follows previous, pending is ascending and below
 * next_seq, and next_seq (the checkpoint about to be signed) is within the
 * frozen integer bound.
 */
export function validatePrepared(p: unknown): boolean {
  try {
    if (!exactKeys(p, PREPARED_KEYS)) return false
    if (!isCanonicalTimestamp(p.now) || !isSeq(p.next_seq) || !isInt(p.uncovered, 0, Number.MAX_SAFE_INTEGER)) return false
    if (p.previous === null) {
      if (p.next_seq !== 1) return false
    } else if (!checkpointRowOk(p.previous) || p.previous.seq !== p.next_seq - 1) {
      return false
    }
    for (const list of [p.pending, p.recheck_events, p.leaves, p.key_rows, p.unanchorable]) if (!Array.isArray(list)) return false
    let last = 0
    for (const c of p.pending as unknown[]) {
      if (!checkpointRowOk(c) || c.seq <= last || c.seq >= p.next_seq) return false
      last = c.seq
    }
    if (p.previous === null && (p.recheck_events as unknown[]).length) return false // SQL: only under a previous checkpoint
    return (p.recheck_events as unknown[]).every(eventOk) && (p.leaves as unknown[]).every(leafOk)
      && (p.key_rows as unknown[]).every(keyRowOk) && (p.unanchorable as unknown[]).every(unanchorableOk)
  } catch {
    // Any throw from the canonical format checks is a malformed body, by construction.
    return false
  }
}
