// supabase/functions/_shared/checkpointCanonical.ts
//
// Canonical definitions for signed checkpoints, checkpoint_version 1
// (docs/plans/tamper-evidence-detailed-design.md §1, Lean v1). The signer and
// every verifier are meant to import this one file, as eventCanonical.ts is
// shared, so no second copy of these byte layouts can drift.
//
// Pure: no database, no network, no key material. Hashing and Ed25519
// verification go through WebCrypto (crypto.subtle), which Deno, Node 22+ and
// browsers all provide. No Edge Function imports this file yet.
//
// Every encoder validates its input and throws CheckpointFormatError rather
// than hash something that is not exactly the frozen format.

export const CHECKPOINT_VERSION = 1
export const HASH_ALG = 'sha-256'
export const SIG_ALG = 'ed25519'
export const GENESIS = 'GENESIS'
/**
 * One integer limit for every header field, leaf count and proof index: the
 * database `integer` maximum (checkpoints.tree_size). Within it the proof's
 * bit arithmetic is exact, and SQL and TS accept the same values.
 */
export const CHECKPOINT_INT_MAX = 2147483647
const isCheckpointInt = (v: unknown, min: number): v is number =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= CHECKPOINT_INT_MAX

const LEAF_TAG = 'tf-checkpoint-leaf/v1\n'
const PAYLOAD_TAG = 'tf-checkpoint/v1'
const KEY_HISTORY_TAG = 'tf-key-history/v1\n'

const HEX64 = /^[0-9a-f]{64}$/
const HEX128 = /^[0-9a-f]{128}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const KEY_ID = /^ed25519:[0-9a-f]{16}$/
const DECIMAL = /^(0|[1-9][0-9]*)$/

export class CheckpointFormatError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckpointFormatError'
  }
}

function need(cond: boolean, message: string): void {
  if (!cond) throw new CheckpointFormatError(message)
}

const encoder = new TextEncoder()

/** Bytes backed by a plain ArrayBuffer, as WebCrypto requires. */
type Bytes = Uint8Array<ArrayBuffer>

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}

export function fromHex(hex: string): Bytes {
  need(typeof hex === 'string' && /^([0-9a-f]{2})*$/.test(hex), 'not lowercase hex')
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

function concat(...parts: Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

async function sha256(bytes: Bytes): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

export async function sha256HexOfText(text: string): Promise<string> {
  return toHex(await sha256(encoder.encode(text)))
}

/**
 * Canonical timestamps compare correctly as strings. Exact round-trip through
 * Date: a normalised invalid date (Feb 30, hour 24, second 60) is refused.
 */
export function isCanonicalTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return false
  const ms = Date.parse(value)
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value
}

// ── Leaves and the Merkle tree (RFC 9162 §2.1) ─────────────────────────────

export interface Leaf {
  contract_id: string
  head_event_hash: string
  event_count: number
}

export function leafData(leaf: Leaf): string {
  need(typeof leaf?.contract_id === 'string' && UUID.test(leaf.contract_id), 'leaf contract_id is not a lowercase UUID')
  need(typeof leaf.head_event_hash === 'string' && HEX64.test(leaf.head_event_hash), 'leaf head_event_hash is not 64 hex')
  need(isCheckpointInt(leaf.event_count, 1), 'leaf event_count is not an integer in 1..2147483647')
  return `${LEAF_TAG}${leaf.contract_id}\n${leaf.head_event_hash}\n${leaf.event_count}\n`
}

export async function leafHash(leaf: Leaf): Promise<Bytes> {
  return sha256(concat(new Uint8Array([0x00]), encoder.encode(leafData(leaf))))
}

export async function nodeHash(left: Bytes, right: Bytes): Promise<Bytes> {
  return sha256(concat(new Uint8Array([0x01]), left, right))
}

/** Largest power of two strictly less than n (n > 1). */
function splitPoint(n: number): number {
  let k = 1
  while (k * 2 < n) k *= 2
  return k
}

/** RFC 9162 Merkle Tree Hash. Empty tree = SHA-256(""); nodes are never duplicated. */
export async function merkleRoot(leafHashes: Bytes[]): Promise<Bytes> {
  const n = leafHashes.length
  if (n === 0) return sha256(new Uint8Array(0))
  if (n === 1) return leafHashes[0]
  const k = splitPoint(n)
  return nodeHash(await merkleRoot(leafHashes.slice(0, k)), await merkleRoot(leafHashes.slice(k)))
}

/** RFC 9162 §2.1.3.1 inclusion proof (audit path), leaf to root. */
export async function inclusionProof(index: number, leafHashes: Bytes[]): Promise<Bytes[]> {
  const n = leafHashes.length
  need(isCheckpointInt(index, 0) && index < n && n <= CHECKPOINT_INT_MAX, 'leaf index out of range')
  if (n === 1) return []
  const k = splitPoint(n)
  return index < k
    ? [...await inclusionProof(index, leafHashes.slice(0, k)), await merkleRoot(leafHashes.slice(k))]
    : [...await inclusionProof(index - k, leafHashes.slice(k)), await merkleRoot(leafHashes.slice(0, k))]
}

/** RFC 9162 §2.1.3.2: the root an inclusion proof leads to, or null if the proof is malformed. */
export async function rootFromInclusionProof(
  index: number, treeSize: number, leaf: Bytes, proof: Bytes[],
): Promise<Bytes | null> {
  if (!isCheckpointInt(index, 0) || !isCheckpointInt(treeSize, 1) || index >= treeSize) return null
  let fn = index
  let sn = treeSize - 1
  let r = leaf
  for (const p of proof) {
    if (p.length !== 32 || sn === 0) return null
    if ((fn & 1) === 1 || fn === sn) {
      r = await nodeHash(p, r)
      if ((fn & 1) === 0) {
        while ((fn & 1) === 0 && fn !== 0) { fn >>= 1; sn >>= 1 }
      }
    } else {
      r = await nodeHash(r, p)
    }
    fn >>= 1
    sn >>= 1
  }
  return sn === 0 ? r : null
}

/** Leaf order: by contract_id, bytewise ascending, no duplicates. */
export function leavesInOrder(leaves: Leaf[]): boolean {
  for (let i = 1; i < leaves.length; i++) {
    if (!(leaves[i - 1].contract_id < leaves[i].contract_id)) return false
  }
  return true
}

export async function rootOfLeaves(leaves: Leaf[]): Promise<string> {
  return toHex(await merkleRoot(await Promise.all(leaves.map(leafHash))))
}

// ── The signing payload ─────────────────────────────────────────────────────

export interface CheckpointHeader {
  checkpoint_version: number
  hash_alg: string
  sig_alg: string
  seq: number
  created_at: string
  tree_size: number
  root: string
  prev_checkpoint_hash: string
  key_id: string
  key_history_hash: string
}

/** The 11-line signing payload. Frozen for checkpoint_version 1. */
export function signingPayload(h: CheckpointHeader): string {
  need(h?.checkpoint_version === CHECKPOINT_VERSION, 'checkpoint_version is not 1')
  need(h.hash_alg === HASH_ALG, 'hash_alg is not sha-256')
  need(h.sig_alg === SIG_ALG, 'sig_alg is not ed25519')
  need(isCheckpointInt(h.seq, 1), 'seq is not an integer in 1..2147483647')
  need(isCanonicalTimestamp(h.created_at), 'created_at is not a canonical timestamp')
  need(isCheckpointInt(h.tree_size, 0), 'tree_size is not an integer in 0..2147483647')
  need(typeof h.root === 'string' && HEX64.test(h.root), 'root is not 64 hex')
  need(h.prev_checkpoint_hash === GENESIS || (typeof h.prev_checkpoint_hash === 'string' && HEX64.test(h.prev_checkpoint_hash)),
    'prev_checkpoint_hash is neither GENESIS nor 64 hex')
  need((h.seq === 1) === (h.prev_checkpoint_hash === GENESIS), 'only seq 1 links to GENESIS')
  need(typeof h.key_id === 'string' && KEY_ID.test(h.key_id), 'key_id is not ed25519:<16 hex>')
  need(typeof h.key_history_hash === 'string' && HEX64.test(h.key_history_hash), 'key_history_hash is not 64 hex')
  return [
    PAYLOAD_TAG,
    `checkpoint_version ${h.checkpoint_version}`,
    `hash_alg ${h.hash_alg}`,
    `sig_alg ${h.sig_alg}`,
    `seq ${h.seq}`,
    `created_at ${h.created_at}`,
    `tree_size ${h.tree_size}`,
    `root ${h.root}`,
    `prev_checkpoint_hash ${h.prev_checkpoint_hash}`,
    `key_id ${h.key_id}`,
    `key_history_hash ${h.key_history_hash}`,
  ].join('\n') + '\n'
}

export async function checkpointHash(h: CheckpointHeader): Promise<string> {
  return sha256HexOfText(signingPayload(h))
}

/** The header fields, picked from any object that carries them (a stored row or a receipt block). */
export function headerOf(c: CheckpointHeader): CheckpointHeader {
  return {
    checkpoint_version: c.checkpoint_version, hash_alg: c.hash_alg, sig_alg: c.sig_alg,
    seq: c.seq, created_at: c.created_at, tree_size: c.tree_size, root: c.root,
    prev_checkpoint_hash: c.prev_checkpoint_hash, key_id: c.key_id, key_history_hash: c.key_history_hash,
  }
}

// ── Keys ────────────────────────────────────────────────────────────────────

/** Full fingerprint: SHA-256 of the raw 32-byte public key. This is what pins hold. */
export async function keyFingerprint(publicKeyHex: string): Promise<string> {
  need(typeof publicKeyHex === 'string' && HEX64.test(publicKeyHex), 'public_key is not 64 hex')
  return toHex(await sha256(fromHex(publicKeyHex)))
}

/** A lookup handle only (64 bits): never a pin. */
export async function keyIdOf(publicKeyHex: string): Promise<string> {
  return `ed25519:${(await keyFingerprint(publicKeyHex)).slice(0, 16)}`
}

export async function verifyEd25519(publicKeyHex: string, message: string, signatureHex: string): Promise<boolean> {
  if (typeof signatureHex !== 'string' || !HEX128.test(signatureHex)) return false
  if (typeof publicKeyHex !== 'string' || !HEX64.test(publicKeyHex)) return false
  try {
    const key = await crypto.subtle.importKey('raw', fromHex(publicKeyHex), { name: 'Ed25519' }, false, ['verify'])
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, fromHex(signatureHex), encoder.encode(message))
  } catch {
    return false
  }
}

export interface KeyRow {
  kind: 'key'
  key_id: string
  alg: string
  purpose: 'signing' | 'recovery'
  public_key: string
  valid_from: string
  authorized_by: string | null
  authorization_signature: string | null
  recorded_at: string
}

export interface StatusRow {
  kind: 'status'
  key_id: string
  status: 'retired' | 'compromised'
  effective_at: string
  recorded_at: string
  authorized_by: string
  authorization_signature: string
}

export type KeyHistoryRow = KeyRow | StatusRow

function checkAuthorizationShape(row: { authorized_by: string | null, authorization_signature: string | null }, allowNull: boolean): void {
  if (row.authorized_by === null && row.authorization_signature === null) {
    need(allowNull, 'a status row must carry an authorization')
    return
  }
  need(typeof row.authorized_by === 'string' && KEY_ID.test(row.authorized_by), 'authorized_by is not ed25519:<16 hex>')
  need(typeof row.authorization_signature === 'string' && HEX128.test(row.authorization_signature), 'authorization_signature is not 128 hex')
}

// Every regex check below is behind a typeof check: RegExp.test coerces its argument, so a
// number, array or object whose string form matches would otherwise pass (Codex T390).
function keyLine(r: KeyRow): string {
  need(typeof r.key_id === 'string' && KEY_ID.test(r.key_id), 'key_id is not ed25519:<16 hex>')
  need(r.alg === SIG_ALG, 'alg is not ed25519')
  need(r.purpose === 'signing' || r.purpose === 'recovery', 'purpose is not signing or recovery')
  need(typeof r.public_key === 'string' && HEX64.test(r.public_key), 'public_key is not 64 hex')
  need(isCanonicalTimestamp(r.valid_from), 'valid_from is not a canonical timestamp')
  checkAuthorizationShape(r, true)
  return ['key', r.key_id, r.alg, r.purpose, r.public_key, r.valid_from,
    r.authorized_by ?? '-', r.authorization_signature ?? '-'].join('\t') + '\n'
}

function statusLine(r: StatusRow): string {
  need(typeof r.key_id === 'string' && KEY_ID.test(r.key_id), 'key_id is not ed25519:<16 hex>')
  need(r.status === 'retired' || r.status === 'compromised', 'status is not retired or compromised')
  need(isCanonicalTimestamp(r.effective_at), 'effective_at is not a canonical timestamp')
  need(isCanonicalTimestamp(r.recorded_at), 'recorded_at is not a canonical timestamp')
  checkAuthorizationShape(r, false)
  return ['status', r.key_id, r.status, r.effective_at, r.recorded_at, r.authorized_by, r.authorization_signature].join('\t') + '\n'
}

/** One canonical line per row, so rows can be compared as text (KEY_HISTORY_REGRESSION). */
export function keyHistoryLine(row: KeyHistoryRow): string {
  if (row?.kind === 'key') return keyLine(row)
  if (row?.kind === 'status') return statusLine(row)
  throw new CheckpointFormatError('row kind is not key or status')
}

const byKeys = (...fields: string[]) => (a: Record<string, string>, b: Record<string, string>): number => {
  for (const f of fields) {
    if (a[f] < b[f]) return -1
    if (a[f] > b[f]) return 1
  }
  return 0
}

export function keyHistoryText(rows: KeyHistoryRow[]): string {
  need(Array.isArray(rows), 'key history is not a list')
  const keys = rows.filter((r): r is KeyRow => r?.kind === 'key')
  const statuses = rows.filter((r): r is StatusRow => r?.kind === 'status')
  need(keys.length + statuses.length === rows.length, 'row kind is not key or status')
  const sortedKeys = [...keys].sort(byKeys('valid_from', 'key_id') as never)
  // Total order: two statuses of one key in the same millisecond sort by status (T468).
  const sortedStatuses = [...statuses].sort(byKeys('recorded_at', 'key_id', 'status') as never)
  return KEY_HISTORY_TAG + sortedKeys.map(keyLine).join('') + sortedStatuses.map(statusLine).join('')
}

export async function keyHistoryHash(rows: KeyHistoryRow[]): Promise<string> {
  return sha256HexOfText(keyHistoryText(rows))
}

export function keyIntroText(r: KeyRow): string {
  return `tf-key-intro/v1\nnew_key_id ${r.key_id}\npurpose ${r.purpose}\npublic_key ${r.public_key}\nvalid_from ${r.valid_from}\n`
}

export function keyStatusText(r: StatusRow): string {
  return `tf-key-status/v1\nkey_id ${r.key_id}\nstatus ${r.status}\neffective_at ${r.effective_at}\n`
}

/** Rows a checkpoint created at `at` commits to. */
export function rowsRecordedAtOrBefore<T extends { recorded_at: string }>(rows: T[], at: string): T[] {
  return rows.filter(r => r.recorded_at <= at)
}

export interface KeyCheck { ok: boolean, code?: string, detail?: string }
const fail = (code: string, detail: string): KeyCheck => ({ ok: false, code, detail })
const pass: KeyCheck = { ok: true }

function keyRowOf(rows: KeyHistoryRow[], keyId: string): KeyRow | undefined {
  return rows.find((r): r is KeyRow => r.kind === 'key' && r.key_id === keyId)
}

/** A key is active at `t` if it is valid from or before t and no other row retires or compromises it at or before t. */
export function isKeyActiveAt(rows: KeyHistoryRow[], keyId: string, t: string, ignore?: KeyHistoryRow): boolean {
  const key = keyRowOf(rows, keyId)
  if (!key || key.valid_from > t) return false
  return !rows.some(r => r !== ignore && r.kind === 'status' && r.key_id === keyId && r.effective_at <= t)
}

/**
 * Every row is well formed and self-certifying, and every non-setup row is
 * signed by an authorizer the §1 rules allow and that was active at the row's
 * own time. Only key rows may be unauthorized (the setup keys): at most one
 * signing and one recovery key.
 */
export async function verifyKeyHistory(rows: KeyHistoryRow[]): Promise<KeyCheck> {
  try {
    keyHistoryText(rows)
  } catch (e) {
    return fail('KEY_HISTORY_MALFORMED', (e as Error).message)
  }
  const keyIds = new Set<string>()
  for (const r of rows) {
    if (r.kind !== 'key') continue
    if (keyIds.has(r.key_id)) return fail('KEY_HISTORY_MALFORMED', `duplicate key row ${r.key_id}`)
    keyIds.add(r.key_id)
    if (await keyIdOf(r.public_key) !== r.key_id) return fail('KEY_ID_MISMATCH', `${r.key_id} does not derive from its public key`)
  }
  const setup = rows.filter((r): r is KeyRow => r.kind === 'key' && r.authorized_by === null)
  if (setup.filter(r => r.purpose === 'signing').length > 1 || setup.filter(r => r.purpose === 'recovery').length > 1) {
    return fail('KEY_AUTHORIZATION_INVALID', 'more than one unauthorized setup key of a purpose')
  }
  const statusSeen = new Set<string>()
  for (const r of rows) {
    if (r.kind === 'status') {
      if (!keyIds.has(r.key_id)) return fail('KEY_HISTORY_MALFORMED', `status row for unknown key ${r.key_id}`)
      const k = `${r.key_id}\t${r.status}`
      if (statusSeen.has(k)) return fail('KEY_HISTORY_MALFORMED', `duplicate ${r.status} row for ${r.key_id}`)
      statusSeen.add(k)
    }
    if (r.authorized_by === null) continue
    const authorizer = keyRowOf(rows, r.authorized_by)
    if (!authorizer) return fail('KEY_AUTHORIZATION_INVALID', `${r.authorized_by} is not in the history`)
    let allowed: boolean
    let at: string
    let text: string
    if (r.kind === 'key') {
      allowed = r.purpose === 'signing'
        ? authorizer.purpose === 'signing' || authorizer.purpose === 'recovery'
        : authorizer.purpose === 'recovery'
      at = r.valid_from
      text = keyIntroText(r)
    } else {
      allowed = r.status === 'retired'
        ? authorizer.key_id === r.key_id || authorizer.purpose === 'recovery'
        : authorizer.purpose === 'recovery'
      at = r.effective_at
      text = keyStatusText(r)
    }
    if (!allowed) return fail('KEY_AUTHORIZATION_INVALID', `${r.authorized_by} may not authorize this ${r.kind} row`)
    if (authorizer.key_id === r.key_id && r.kind === 'key') {
      return fail('KEY_AUTHORIZATION_INVALID', 'a key cannot introduce itself')
    }
    if (!isKeyActiveAt(rows, authorizer.key_id, at, r)) {
      return fail('KEY_AUTHORIZATION_INVALID', `${authorizer.key_id} was not active at ${at}`)
    }
    if (!await verifyEd25519(authorizer.public_key, text, r.authorization_signature as string)) {
      return fail('KEY_AUTHORIZATION_INVALID', `authorization signature on ${r.kind} row for ${r.key_id} does not verify`)
    }
  }
  return pass
}

/** The active signing key a checkpoint created at `at` must use, or why `keyId` is not it. */
export function signingKeyAt(rows: KeyHistoryRow[], keyId: string, at: string): { key?: KeyRow, code?: string } {
  const key = keyRowOf(rows, keyId)
  if (!key) return { code: 'KEY_HISTORY_MISMATCH' }
  if (key.purpose !== 'signing') return { code: 'KEY_NOT_A_SIGNING_KEY' }
  if (!isKeyActiveAt(rows, keyId, at)) return { code: 'KEY_NOT_VALID_AT_CHECKPOINT' }
  return { key }
}

/**
 * Earlier rows missing from, or changed in, a later history (bundle rule 4).
 * Each row is compared by its canonical line plus, for key rows, its
 * recorded_at. A key row's recorded_at is NOT covered by key_history_hash
 * (it only selects which rows a checkpoint covers), so this comparison is a
 * consistency check between pieces of evidence, never a protection of it.
 */
export function keyHistoryRegression(earlier: KeyHistoryRow[], later: KeyHistoryRow[]): string[] {
  const line = (r: KeyHistoryRow) => keyHistoryLine(r) + (r.kind === 'key' ? `recorded_at ${r.recorded_at}\n` : '')
  const laterLines = new Set(later.map(line))
  return earlier.map(line).filter(l => !laterLines.has(l))
}

// ── Authenticate(C) (§3), pure ──────────────────────────────────────────────

export interface StoredCheckpoint extends CheckpointHeader {
  checkpoint_hash: string
  signature: string
  leaves: Leaf[]
}

export interface AuthResult { ok: boolean, check?: 'a' | 'b' | 'c' | 'd' | 'e', code?: string, detail?: string }

/**
 * §3 Authenticate(C): (a) payload, (b) link, (c) root, (d) key history with
 * authorizations, (e) signature by an active signing key. `predecessorHash` is
 * the stored checkpoint_hash of seq-1, or null when C is seq 1. `keyRows` may
 * hold more rows than C commits to; only those recorded at or before C's
 * created_at are used.
 */
export async function authenticateCheckpoint(
  c: StoredCheckpoint, predecessorHash: string | null, keyRows: KeyHistoryRow[],
): Promise<AuthResult> {
  let rebuilt: string
  try {
    rebuilt = await checkpointHash(headerOf(c))
  } catch (e) {
    return { ok: false, check: 'a', code: 'CHECKPOINT_MALFORMED', detail: (e as Error).message }
  }
  if (rebuilt !== c.checkpoint_hash) return { ok: false, check: 'a', code: 'CHECKPOINT_HASH_MISMATCH' }

  const expectedPrev = predecessorHash ?? GENESIS
  if (c.prev_checkpoint_hash !== expectedPrev) {
    return { ok: false, check: 'b', code: 'CHAIN_LINK_BROKEN', detail: `${c.prev_checkpoint_hash} vs ${expectedPrev}` }
  }

  if (!Array.isArray(c.leaves) || c.leaves.length !== c.tree_size) return { ok: false, check: 'c', code: 'TREE_SIZE_MISMATCH' }
  if (!leavesInOrder(c.leaves)) return { ok: false, check: 'c', code: 'LEAF_ORDER_INVALID' }
  let root: string
  try {
    root = await rootOfLeaves(c.leaves)
  } catch (e) {
    return { ok: false, check: 'c', code: 'LEAF_MALFORMED', detail: (e as Error).message }
  }
  if (root !== c.root) return { ok: false, check: 'c', code: 'ROOT_MISMATCH' }

  const committed = rowsRecordedAtOrBefore(keyRows, c.created_at)
  let historyHash: string
  try {
    historyHash = await keyHistoryHash(committed)
  } catch (e) {
    return { ok: false, check: 'd', code: 'KEY_HISTORY_MALFORMED', detail: (e as Error).message }
  }
  if (historyHash !== c.key_history_hash) return { ok: false, check: 'd', code: 'KEY_HISTORY_MISMATCH' }
  const history = await verifyKeyHistory(committed)
  if (!history.ok) return { ok: false, check: 'd', code: history.code, detail: history.detail }

  const { key, code } = signingKeyAt(committed, c.key_id, c.created_at)
  if (!key) return { ok: false, check: 'e', code }
  if (!await verifyEd25519(key.public_key, signingPayload(headerOf(c)), c.signature)) {
    return { ok: false, check: 'e', code: 'SIGNATURE_INVALID' }
  }
  return { ok: true }
}
