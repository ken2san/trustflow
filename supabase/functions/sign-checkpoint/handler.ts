// sign-checkpoint (design §3, Lean v1). Injected dependencies keep this file
// testable without Deno or a database; index.ts wires the real ones.
//
// Order: method → trigger secret → fence generation → configuration → prepare → drain the anchor
// backlog (authenticating each pending checkpoint first, within a wall-clock
// budget) → authenticate the predecessor → recheck its leaves against events →
// unchanged? → key check → snapshot age (re-prepare once) → sign → record →
// anchor. Nothing is written before the configuration and trigger checks, and
// nothing is signed if any check fails. A write whose outcome cannot be read
// (transport error, exception, timeout, or an acknowledgement that is neither a
// bound success nor a known refusal) is reported as unknown; the next prepare
// is authoritative. The signer never writes the permanent unanchorable mark
// (T479): a pending checkpoint whose key has a compromise in effect halts the
// run (compromise_halt), whatever the row's authorization, with nothing
// anchored, signed or recorded. Only a reviewed migration admits a mark, after
// the recovery authorization is verified offline; prepare then excludes the
// marked checkpoint, so it no longer blocks later anchors or recovery-key signing.
//
// Fence generation (v12, decision 24 A): the trigger request carries the
// admission generation in x-tf-generation. It is bound to the request, never
// read from the database at run time, and passed unchanged to both write RPCs,
// which refuse it (fence_closed / generation_mismatch, nothing written) unless
// it is the generation open when the write runs. So an invocation that starts
// late, or a write that waited in a queue, cannot write after a close or a
// reopen.

import {
  authenticateCheckpoint, checkpointHash, keyHistoryHash, keyIdOf, rootOfLeaves, rowsRecordedAtOrBefore,
  signingKeyAt, signingPayload, toHex, CheckpointFormatError, GENESIS,
  type CheckpointHeader, type KeyHistoryRow, type Leaf,
} from '../_shared/checkpointCanonical.ts'
import { recomputeEventHash, GENESIS_HASH } from '../_shared/eventCanonical.ts'
import { classifyStoredEvent, verifyV5EventHash } from '../_shared/eventVerifyV5.ts'
import { anchorDigest, TSAS, type Deadline, type Tsa, type TsaDeps } from './tsa.ts'
import { parsePrepared, type PreparedSnapshot, type SnapshotCheckpoint, type SnapshotEvent } from './snapshot.ts'

export const REQUIRED_ENV = ['TF_CHECKPOINT_SIGNING_KEY', 'TF_CHECKPOINT_TRIGGER_SECRET', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']
const MAX_REPORTED_FAILURES = 50
/** x-tf-generation: a positive decimal integer without leading zeros, within the safe integer range. */
const GENERATION = /^[1-9][0-9]{0,14}$/
/** The fence refusals both write RPCs can return (nothing written). */
const FENCE_REASONS = new Set(['fence_closed', 'generation_mismatch'])

type Rpc = (name: string, args?: Record<string, unknown>, signal?: AbortSignal) => Promise<{ data: unknown, error: unknown }>
export interface HandlerDeps extends TsaDeps {
  env: (name: string) => string | undefined
  makeRpc: (url: string, serviceKey: string) => Rpc
  /** TSAs with pinned roots; defaults to TSAS. Injected only by tests. */
  tsas?: Tsa[]
  /** Monotonic clock (ms) for the snapshot-age rule and the stage deadlines; performance.now by default. */
  now?: () => number
  /** Upper bound on one RPC wait (ms); RPC_TIMEOUT_MS by default. Injected only by tests. */
  rpcTimeoutMs?: number
}

const json = (body: unknown, status: number) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
})

async function sameSecret(a: string, b: string): Promise<boolean> {
  const digest = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  const [x, y] = await Promise.all([digest(a), digest(b)])
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** The PKCS#8 Ed25519 key and its public half (hex), or null if it is not one. */
async function loadSigningKey(pkcs8B64: string): Promise<{ key: CryptoKey, publicHex: string } | null> {
  try {
    const key = await crypto.subtle.importKey('pkcs8', fromBase64(pkcs8B64.trim()), { name: 'Ed25519' }, true, ['sign'])
    const jwk = await crypto.subtle.exportKey('jwk', key)
    if (!jwk.x) return null
    const x = atob(jwk.x.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (jwk.x.length % 4)) % 4))
    return { key, publicHex: toHex(Uint8Array.from(x, c => c.charCodeAt(0))) }
  } catch {
    return null
  }
}

/** The validated, typed copy of a prepare body (snapshot.ts): the only snapshot data the handler reads. */
type Prepared = PreparedSnapshot

type Ack = Record<string, unknown> | null
/** Refusal reasons checkpoint_anchor_record can return (nothing written). */
const ANCHOR_REASONS = new Set(['checkpoint_mismatch', 'malformed', 'key_compromised', 'unknown_checkpoint', ...FENCE_REASONS])
const boundTo = (d: Ack, seq: number, hash: string) => d?.seq === seq && d?.checkpoint_hash === hash
/**
 * An anchor write's acknowledgement, bound to the seq and checkpoint hash asked
 * for. The RPC is idempotent, so a concurrent or repeated run may find the
 * anchor already there; both successes carry the anchor id. 'unanchorable': the
 * server refused because a reviewed migration has marked the checkpoint (the
 * anchor RPC never writes a mark).
 * Anything else is unknown: it may have committed.
 */
function anchorAck(d: Ack, seq: number, hash: string): 'recorded' | 'unanchorable' | 'refused' | 'unknown' {
  if (!boundTo(d, seq, hash)) return 'unknown'
  if ((d?.status === 'anchored' || d?.status === 'already_anchored') && typeof d.id === 'string' && d.id) return 'recorded'
  if (d?.status === 'refused' && d.reason === 'key_compromised' && d.unanchorable === true) return 'unanchorable'
  if (d?.status === 'refused' && ANCHOR_REASONS.has(d.reason as string)) return 'refused'
  return 'unknown'
}
/** Does the snapshot show a compromise of this key in effect at `at`? Any such row halts (T479). */
const compromisedBy = (rows: KeyHistoryRow[], keyId: string, at: string) =>
  rows.some(r => r?.kind === 'status' && r.key_id === keyId && r.status === 'compromised' && r.effective_at <= at)

/**
 * Preflight on a whole prepare snapshot, before any TSA call or write (T480,
 * T481): it must be well formed throughout, and no pending checkpoint (all of
 * them, not only the ones this run would reach) may have a key whose
 * compromise is in effect.
 */
function preflight(body: unknown): { refusal: { reason: 'snapshot_malformed' } | { reason: 'compromise_halt', seq: number, key_id: string } }
  | { snapshot: Prepared } {
  // One strict schema for the whole body (snapshot.ts, T482); from here on only its typed copy is used (T483).
  const p = parsePrepared(body)
  if (!p) return { refusal: { reason: 'snapshot_malformed' } }
  const hit = p.pending.find(c => compromisedBy(p.key_rows, c.key_id, p.now))
  return hit ? { refusal: { reason: 'compromise_halt', seq: hit.seq, key_id: hit.key_id } } : { snapshot: p }
}

const leafOf = (l: Leaf) => ({ contract_id: l.contract_id, head_event_hash: l.head_event_hash, event_count: l.event_count })

/** Does this stored event's hash recompute? Legacy through eventCanonical, v5 through the frozen v5 builder. */
async function eventHashHolds(row: SnapshotEvent): Promise<boolean> {
  const kind = classifyStoredEvent(row).kind
  if (kind === 'invalid') return false
  if (kind === 'v5') return (await verifyV5EventHash(row, row.event_hash)).verdict === 'match'
  return await recomputeEventHash(row) === row.event_hash
}

/** Design §3 step 4: walk each previous leaf's chain from GENESIS to its head. */
async function recheckLeaves(prev: SnapshotCheckpoint, events: SnapshotEvent[]) {
  const byContract = new Map<string, SnapshotEvent[]>()
  for (const e of events) {
    const list = byContract.get(e.contract_id) ?? []
    list.push(e)
    byContract.set(e.contract_id, list)
  }
  const failures: Array<Record<string, unknown>> = []
  let failed = 0
  for (const leaf of prev.leaves) {
    const rows = byContract.get(leaf.contract_id) ?? []
    let link = GENESIS_HASH
    let problem: { event_id: unknown, check: string } | null = null
    const head = rows.findIndex(r => r.id === leaf.head_event_id)
    if (head < 0) problem = { event_id: leaf.head_event_id, check: 'head_missing' }
    for (let i = 0; !problem && i <= head; i++) {
      const r = rows[i]
      if ((r.prev_event_hash ?? GENESIS_HASH) !== link) problem = { event_id: r.id, check: 'chain_link' }
      else if (!await eventHashHolds(r)) problem = { event_id: r.id, check: 'event_hash' }
      link = r.event_hash ?? ''
    }
    if (!problem && head + 1 !== leaf.event_count) problem = { event_id: leaf.head_event_id, check: 'event_count' }
    if (!problem && rows[head].event_hash !== leaf.head_event_hash) problem = { event_id: leaf.head_event_id, check: 'head_event_hash' }
    if (problem) {
      failed++
      if (failures.length < MAX_REPORTED_FAILURES) {
        failures.push({
          contract_id: leaf.contract_id, seq: prev.seq,
          expected: { head_event_id: leaf.head_event_id, head_event_hash: leaf.head_event_hash, event_count: leaf.event_count },
          found: { event_count: head + 1, head_event_hash: head >= 0 ? rows[head].event_hash : null },
          first_failing_event_id: problem.event_id, check: problem.check,
        })
      }
    }
  }
  return { failed, failures }
}

/** At most this many pending checkpoints are anchored per invocation; the rest wait for the next run. */
export const MAX_BACKLOG_PER_RUN = 5
/**
 * A prepare snapshot older than this (record allows 5 minutes), measured from
 * before the prepare call, is replaced and re-authenticated right before signing.
 */
export const PREPARE_MAX_AGE_MS = 60_000
/**
 * Stage deadlines on a monotonic clock from the start of the invocation (the
 * hosted limit is 150 s). In each stage no write starts at or past its
 * deadline, every RPC wait is cut at the deadline (and at RPC_TIMEOUT_MS), and
 * TSA work stops RPC_TIMEOUT_MS earlier so the write that follows has time.
 * A timed-out write is unknown; work not started stays pending.
 */
export const BACKLOG_BUDGET_MS = 50_000
export const RECORD_BUDGET_MS = 95_000
export const ANCHOR_BUDGET_MS = 125_000
export const RPC_TIMEOUT_MS = 10_000
/** Refusal reasons checkpoint_record can return (nothing written); any other acknowledgement is unknown. */
const RECORD_REASONS = new Set(['already_done', 'too_soon', 'stale_leaf', 'created_at_out_of_window', 'key_history_mismatch',
  'signing_key_not_active', 'hash_mismatch', 'malformed', 'unsupported_version', ...FENCE_REASONS])

/**
 * A TSA attempt error as a fixed label: `<profile name>:<label>`. Raw library,
 * network or backend text never reaches the response or the log.
 */
function anchorErrorLabel(error: string, tsas: Tsa[]): string {
  const name = tsas.find(t => error.startsWith(`${t.url}:`))?.name ?? 'tsa'
  const label = error.includes('cleartext TSA refused') ? 'cleartext_refused'
    : error.includes('redirect refused') ? 'redirect_refused'
    : error.includes('response larger than') ? 'response_too_large'
    : error.includes('token not verified') ? 'token_not_verified'
    : error.includes('nonce mismatch') ? 'nonce_mismatch'
    : error.includes('deadline reached') ? 'deadline'
    : /: HTTP \d{3}$/.test(error) ? `http_${error.slice(-3)}`
    : error.includes('TSA status') ? 'status_refused'
    : /granted but no token|malformed response|not strict DER|not valid ASN\.1/.test(error) ? 'response_malformed'
    : 'network_error'
  return `${name}:${label}`
}

export async function handle(req: Request, deps: HandlerDeps): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)
  const now = deps.now ?? (() => performance.now())
  // The trigger first: nothing about signer readiness is disclosed to an unauthenticated caller.
  const trigger = deps.env('TF_CHECKPOINT_TRIGGER_SECRET')
  if (!trigger) {
    console.error('sign-checkpoint not configured: trigger secret missing')
    return json({ error: 'signer_not_configured' }, 503)
  }
  if (!await sameSecret(req.headers.get('x-tf-trigger') ?? '', trigger)) return json({ error: 'not_authorized' }, 401)
  // The admission generation this request was sent under; nothing is read or written without it.
  const generationHeader = req.headers.get('x-tf-generation') ?? ''
  if (!GENERATION.test(generationHeader)) return json({ error: 'generation_required' }, 400)
  const generation = Number(generationHeader)
  const missing = REQUIRED_ENV.filter(name => !deps.env(name))
  if (missing.length) {
    // Names only, never values. Nothing has been read or written.
    console.error(`sign-checkpoint not configured; missing: ${missing.join(', ')}`)
    return json({ error: 'signer_not_configured', missing }, 503)
  }

  const signer = await loadSigningKey(deps.env('TF_CHECKPOINT_SIGNING_KEY') as string)
  if (!signer) {
    console.error('sign-checkpoint: the signing-key secret is not a PKCS#8 Ed25519 key')
    return json({ error: 'signer_not_configured', missing: [] }, 503)
  }
  const keyId = await keyIdOf(signer.publicHex)
  const rpc = deps.makeRpc(deps.env('SUPABASE_URL') as string, deps.env('SUPABASE_SERVICE_ROLE_KEY') as string)
  const startedAt = now()
  const rpcTimeout = deps.rpcTimeoutMs ?? RPC_TIMEOUT_MS
  const until = (ms: number) => startedAt + ms
  const tsaDeadline = (ms: number): Deadline => ({ until: until(ms) - rpcTimeout, now })
  /**
   * One RPC, bounded by the stage deadline and RPC_TIMEOUT_MS (aborted, then
   * abandoned). Null when it could not be read: error, exception or timeout;
   * otherwise the body as returned, whatever it is. 'not_started' when the
   * deadline had already passed.
   */
  const readRpc = async (name: string, args: Record<string, unknown>, deadline: number): Promise<{ body: unknown } | null | 'not_started'> => {
    const left = deadline - now()
    if (left <= 0) return 'not_started'
    const ctl = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const expiry = new Promise<null>(resolve => { timer = setTimeout(() => { ctl.abort(); resolve(null) }, Math.min(rpcTimeout, left)) })
    try {
      const r = await Promise.race([rpc(name, args, ctl.signal), expiry])
      return !r || r.error ? null : { body: r.data }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }
  /** A write's acknowledgement: null unless the body is an object (unknown outcome). */
  const timed = async (name: string, args: Record<string, unknown>, deadline: number): Promise<Ack | 'not_started'> => {
    const r = await readRpc(name, args, deadline)
    if (r === 'not_started') return r
    if (!r || !r.body || typeof r.body !== 'object' || Array.isArray(r.body)) return null
    return r.body as Record<string, unknown>
  }
  let preparedAt = 0
  /**
   * The prepare body, unvalidated, or null when the RPC could not be read
   * (prepare_failed, 500). A body that was read but is malformed is the
   * preflight's snapshot_malformed (409), a different outcome (T482).
   */
  const prepare = async (): Promise<{ body: unknown } | null> => {
    preparedAt = now() // before the call: the snapshot is at least this old
    const r = await readRpc('checkpoint_prepare', {}, until(RECORD_BUDGET_MS))
    return r && r !== 'not_started' ? r : null
  }

  const initial = await prepare()
  if (!initial) return json({ status: 'error', reason: 'prepare_failed' }, 500)
  const refuse = (reason: string, extra: Record<string, unknown> = {}) => {
    console.error(`sign-checkpoint refused: ${reason}`)
    return json({ status: 'refused', reason, ...extra }, 409)
  }
  // A compromise anywhere in the pending set halts before anything is done (T479/T480):
  // a permanent mark is admitted only by a reviewed migration, never by this run.
  const first = preflight(initial.body)
  if ('refusal' in first) {
    const { reason, ...extra } = first.refusal
    return refuse(reason, { ...extra, backlog_anchored: 0, unanchorable_skipped: [] })
  }
  let p: Prepared = first.snapshot

  // Step 2: authenticate, then anchor, pending checkpoints (any compromise was refused above),
  // bounded in count and time, before any unchanged exit.
  let backlogAnchored = 0
  let backlogDeferred = false
  // Checkpoints the anchor RPC refused because a migration had just marked them.
  const unanchorableSkipped: number[] = []
  let tsaDown = false
  // Failed or unverified attempts are reported as fixed labels; the checkpoint stays pending.
  const anchorErrors: string[] = []
  const tsas = deps.tsas ?? TSAS
  const authenticated = new Set<number>()
  const confirmed = () => ({ backlog_anchored: backlogAnchored, unanchorable_skipped: unanchorableSkipped })
  const unknown = (operation: string, seq: number, hash: string) => {
    console.error(`sign-checkpoint ${operation} outcome unknown for seq ${seq}`)
    return json({ status: 'unknown', operation, seq, checkpoint_hash: hash, confirmed: confirmed() }, 502)
  }
  for (const c of p.pending.slice(0, MAX_BACKLOG_PER_RUN)) {
    if (now() >= tsaDeadline(BACKLOG_BUDGET_MS).until) { backlogDeferred = true; break }
    const auth = await authenticateCheckpoint(c, c.predecessor_hash, p.key_rows)
    if (!auth.ok) return refuse('checkpoint_invalid', { seq: c.seq, check: auth.check, code: auth.code })
    authenticated.add(c.seq)
    if (tsaDown) continue
    const { anchor, errors } = await anchorDigest(c.checkpoint_hash, deps, tsas, tsaDeadline(BACKLOG_BUDGET_MS))
    const labels = errors.map(e => anchorErrorLabel(e, tsas))
    anchorErrors.push(...labels.map(l => `seq ${c.seq}: ${l}`))
    if (!anchor) {
      if (labels.some(l => l.endsWith(':deadline'))) { backlogDeferred = true; break }
      tsaDown = true
      console.error(`sign-checkpoint anchor failed for seq ${c.seq}: ${labels.join(', ')}`)
      continue
    }
    const ack = await timed('checkpoint_anchor_record', {
      p_generation: generation, p_seq: c.seq, p_checkpoint_hash: c.checkpoint_hash, p_tsa_url: anchor.tsaUrl, p_token_der_b64: anchor.tokenDerB64, p_gen_time: anchor.genTime, p_tsa_chain_pem: anchor.chainPem,
    }, until(BACKLOG_BUDGET_MS))
    // A slow success past the deadline: this write is not started; the checkpoint stays pending.
    if (ack === 'not_started') { backlogDeferred = true; break }
    const state = anchorAck(ack, c.seq, c.checkpoint_hash)
    if (state === 'unknown') return unknown('anchor_record', c.seq, c.checkpoint_hash)
    if (state === 'unanchorable') { unanchorableSkipped.push(c.seq); continue }
    if (state === 'refused' && FENCE_REASONS.has(ack?.reason as string)) {
      return refuse(ack?.reason as string, { seq: c.seq, ...confirmed() })
    }
    if (state === 'refused') {
      return json({ status: 'error', reason: 'anchor_record_refused', refusal: ack?.reason, seq: c.seq, confirmed: confirmed() }, 500)
    }
    backlogAnchored++
  }

  // Steps 3–8 run on one snapshot; if it has aged by the time everything is
  // checked, it is replaced once and every step repeats on the fresh one.
  let refreshed = false
  for (;;) {
    // The fresh snapshot already excludes what was anchored or marked; the original one does not.
    const pendingLeft = refreshed ? p.pending.length : p.pending.length - backlogAnchored - unanchorableSkipped.length

    // Step 3: authenticate the predecessor (unless step 2 just did, on this snapshot).
    // A predecessor marked unanchorable still authenticates under its historical key set.
    const prev = p.previous
    if (prev && !authenticated.has(prev.seq)) {
      const auth = await authenticateCheckpoint(prev, prev.predecessor_hash, p.key_rows)
      if (!auth.ok) return refuse('predecessor_invalid', { seq: prev.seq, check: auth.check, code: auth.code })
    }

    // Step 4: recheck the predecessor's leaves against events.
    let recheck = 'none'
    if (prev) {
      const r = await recheckLeaves(prev, p.recheck_events)
      if (r.failed) return refuse('leaf_recheck_failed', { failed: r.failed, failures: r.failures })
      recheck = 'ok'
    }

    // Steps 5–6: the new leaves; unchanged means nothing to sign.
    const committed = rowsRecordedAtOrBefore(p.key_rows, p.now)
    let root: string
    let kh: string
    try {
      root = await rootOfLeaves(p.leaves.map(leafOf))
      kh = await keyHistoryHash(committed)
    } catch (e) {
      // Unreadable snapshot data (e.g. a status row without its authorization): a fixed refusal, nothing signed.
      if (!(e instanceof CheckpointFormatError)) throw e
      return refuse('snapshot_malformed', { confirmed: confirmed() })
    }
    // cutoff: the snapshot time this run's leaves, coverage and key history were taken at (T494), so an
    // operator can reconcile `unchanged` and `created` against exactly the state the signer saw.
    const summary = { cutoff: p.now, backlog_anchored: backlogAnchored, backlog_deferred: backlogDeferred, unanchorable_skipped: unanchorableSkipped,
      pending: pendingLeft, recheck, uncovered: p.uncovered, anchor_errors: anchorErrors }
    if (prev && prev.root === root && prev.tree_size === p.leaves.length && prev.key_history_hash === kh) {
      return json({ status: 'unchanged', ...summary }, 200)
    }

    // Step 7: the key must be an active signing key in the recorded history.
    const { key, code } = signingKeyAt(committed, keyId, p.now)
    if (!key || key.public_key !== signer.publicHex) return refuse('signing_key_not_active', { key_id: keyId, code })

    // The snapshot's cutoff, checked immediately before signing.
    if (now() - preparedAt > PREPARE_MAX_AGE_MS) {
      if (refreshed) return json({ status: 'error', reason: 'snapshot_aged', ...summary }, 503)
      const fresh = await prepare()
      if (!fresh) return json({ status: 'error', reason: 'prepare_failed', confirmed: confirmed() }, 500)
      // The refreshed snapshot gets the same preflight before anything resumes.
      const again = preflight(fresh.body)
      if ('refusal' in again) {
        const { reason, ...extra } = again.refusal
        return refuse(reason, { ...extra, ...confirmed() })
      }
      p = again.snapshot
      authenticated.clear()
      refreshed = true
      continue
    }

    // Steps 8–9: sign, authenticate the complete new checkpoint (payload, link, root,
    // the whole committed key history with every authorization, signature), then record.
    // The record RPC re-checks the key's current status under the recorder lock (T474).
    const header: CheckpointHeader = {
      checkpoint_version: 1, hash_alg: 'sha-256', sig_alg: 'ed25519', seq: p.next_seq, created_at: p.now,
      tree_size: p.leaves.length, root, prev_checkpoint_hash: prev?.checkpoint_hash ?? GENESIS, key_id: keyId, key_history_hash: kh,
    }
    const payload = signingPayload(header)
    const signature = toHex(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, signer.key, new TextEncoder().encode(payload))))
    const hash = await checkpointHash(header)
    const self = await authenticateCheckpoint({ ...header, checkpoint_hash: hash, signature, leaves: p.leaves }, prev?.checkpoint_hash ?? null, p.key_rows)
    if (!self.ok) return refuse('new_checkpoint_invalid', { check: self.check, code: self.code, ...summary })
    const rec = await timed('checkpoint_record', { p_generation: generation, p_header: { ...header, checkpoint_hash: hash }, p_leaves: p.leaves, p_signature: signature }, until(RECORD_BUDGET_MS))
    if (rec === 'not_started') return json({ status: 'error', reason: 'deadline', ...summary }, 503)
    const created = rec?.status === 'created' && boundTo(rec, header.seq, hash)
    const refusal = rec?.status === 'refused' && RECORD_REASONS.has(rec.reason as string) ? rec.reason as string : null
    if (!created && !refusal) {
      console.error(`sign-checkpoint record outcome unknown for seq ${header.seq}`)
      return json({ status: 'unknown', operation: 'record', seq: header.seq, checkpoint_hash: hash, confirmed: summary }, 502)
    }
    if (refusal) return refusal === 'already_done' ? json({ status: 'already_done', ...summary }, 200) : refuse(refusal, summary)

    // Step 10: anchor the new checkpoint; a failure or a deadline leaves it pending for the next run.
    let anchorState = 'pending'
    if (!tsaDown) {
      const { anchor, errors } = await anchorDigest(hash, deps, tsas, tsaDeadline(ANCHOR_BUDGET_MS))
      const labels = errors.map(e => anchorErrorLabel(e, tsas))
      anchorErrors.push(...labels.map(l => `seq ${header.seq}: ${l}`))
      if (anchor) {
        const ack = await timed('checkpoint_anchor_record', {
          p_generation: generation, p_seq: header.seq, p_checkpoint_hash: hash, p_tsa_url: anchor.tsaUrl, p_token_der_b64: anchor.tokenDerB64, p_gen_time: anchor.genTime, p_tsa_chain_pem: anchor.chainPem,
        }, until(ANCHOR_BUDGET_MS))
        if (ack !== 'not_started') {
          const a = anchorAck(ack, header.seq, hash)
          anchorState = a === 'recorded' ? 'anchored' : a === 'unanchorable' ? 'unanchorable' : a === 'refused' ? 'refused' : 'unknown'
        }
      } else {
        console.error(`sign-checkpoint anchor failed for seq ${header.seq}: ${labels.join(', ')}`)
        anchorState = 'failed'
      }
    }
    // 'unknown': whether the anchor committed is resolved by the next run's prepare (its pending list is authoritative).
    return json({ status: 'created', seq: header.seq, checkpoint_hash: hash, anchor: anchorState, ...summary,
      pending: anchorState === 'unknown' ? null : pendingLeft + (['anchored', 'unanchorable'].includes(anchorState) ? 0 : 1) }, 200)
  }
}
