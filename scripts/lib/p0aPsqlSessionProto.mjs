// PROTOTYPE ONLY (Option A, P0a-psql-proto, 2026-12-10). Not an adopted design and
// not approved for live use. There is no entrypoint and no real child launcher:
// the caller injects `spawn`, and the tests inject an inert fake. Nothing here
// runs psql, SQL, a network call or a database connection.
//
// Option A sequencing on ONE psql session (the script keeps owning its transaction):
//   1. prevalidate the operator policy (reviewed validatePolicy) and the approved D1
//      reference before any spawn; spawn once, never retry or reconnect;
//   2. identity phase: framed, single-line JSON identity, checked by the reviewed
//      guard's checkIdentity (session must default to read-only) BEFORE the
//      projection is sent;
//   3. projection phase: exactly `\i ops/prod/state-read.sql` (bytes unchanged; the
//      script opens, asserts and rolls back its own transaction), then a completion
//      frame carrying psql's :SQLSTATE, which must be 00000 after the script's rollback;
//   4. identity again, compared with the pinned first observation;
//   5. `\q` and a clean exit (code 0, no signal) observed within a bound;
//   6. only then is the projection compared with the approved reference.
// Every read is bounded (line bytes, lines per phase, per-read timeout, total
// deadline). On any STOP the child is sent SIGTERM, then SIGKILL, each bounded;
// cleanup is 'confirmed' only when the child's exit is observed.
//
// Injected child interface (prototype): send(text), readLine() -> Promise<string|null>
// (null = stdout closed), kill(signal), exit: Promise<{ code, signal }>.
import { randomBytes } from 'node:crypto'
import { REASON_CODES, validatePolicy } from './p0aReadSession.mjs'
import { canonicalAddress, checkIdentity, compareStateRead } from './p0aReadGuard.mjs'

export const PROJECTION_PATH = 'ops/prod/state-read.sql'
export const KILL_STEP_MS = 5_000
export const MAX_LINE_BYTES = 65_536
export const MAX_LINES_PER_PHASE = 16

const IDENTITY_SQL = "select json_build_object('user', current_user, 'address', host(inet_server_addr()), "
  + "'ssl', coalesce((select ssl from pg_stat_ssl where pid = pg_backend_pid()), false), "
  + "'tlsVersion', coalesce((select version from pg_stat_ssl where pid = pg_backend_pid()), ''), "
  + "'readOnly', current_setting('default_transaction_read_only') = 'on');"

export const PROTO_REASON_CODES = Object.freeze(new Set([
  ...REASON_CODES,
  'spawn_failed', 'framing_invalid', 'read_timeout', 'child_exited_early', 'child_io_failed',
  'completion_not_confirmed', 'exit_not_clean', 'exit_unobserved', 'output_bound_exceeded', 'nonce_invalid',
]))

/** An observed process exit: an integer code with no signal, or a named signal with no code. */
const isObservedExit = e => isPlain(e)
  && ((Number.isInteger(e.code) && e.signal === null)
    || (e.code === null && typeof e.signal === 'string' && e.signal.length > 0))

/**
 * Watch a handle's exit observation. `settled` resolves true only for a valid
 * observed exit; false when the observation is missing, rejected or malformed.
 */
function watchExit(h) {
  const w = { exit: null }
  if (!h || !h.exit || typeof h.exit.then !== 'function') {
    w.settled = Promise.resolve(false)
    return w
  }
  w.settled = Promise.resolve(h.exit).then(
    e => { if (isObservedExit(e)) { w.exit = e; return true } return false },
    () => false,
  )
  return w
}

/** Bounded wait for an observed exit; false on timeout or failed observation. */
function awaitObserved(w, ms) {
  let t
  const timer = new Promise(r => { t = setTimeout(() => r(false), ms) })
  return Promise.race([w.settled, timer]).finally(() => clearTimeout(t))
}

/**
 * Terminate boundedly: SIGTERM then SIGKILL (when the handle can be signalled),
 * each followed by a bounded wait. Returns true only for an observed exit.
 */
async function terminate(h, w) {
  if (w.exit) return true
  for (const sig of ['SIGTERM', 'SIGKILL']) {
    if (h && typeof h.kill === 'function') {
      try { h.kill(sig) } catch { /* the bounded wait decides */ }
    }
    if (await awaitObserved(w, KILL_STEP_MS)) return true
  }
  return false
}

class ProtoStop extends Error {
  constructor(reason) { super(reason); this.reason = reason }
}

const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const NONCE = /^[A-Za-z0-9]{4,64}$/

export async function runPsqlProto(deps, options) {
  const early = reason => ({ status: 'STOP', reason, cleanup: 'none' })
  if (!deps || typeof deps.spawn !== 'function') return early('driver_invalid')
  if (!isPlain(options)) return early('options_invalid')
  let policy, approved
  try {
    policy = Object.freeze(JSON.parse(JSON.stringify(options.policy)))
    approved = JSON.parse(JSON.stringify(options.approved))
  } catch {
    return early('options_invalid')
  }
  const pv = validatePolicy(policy)
  if (!pv.ok) return early(pv.reason)
  if (compareStateRead(null, approved).reason === 'approved_invalid') return early('approved_invalid')
  const nonce = deps.nonce ? deps.nonce() : randomBytes(16).toString('hex')
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) return early('nonce_invalid')

  const expected = {
    user: policy.user, addresses: policy.addresses, forbiddenAddresses: policy.forbiddenAddresses,
    tlsVersions: policy.tlsVersions, readOnly: true,
  }
  const params = Object.freeze({
    host: policy.host, port: policy.port, database: policy.database, user: policy.user,
    sslmode: 'verify-full', caSha256: policy.caSha256, minTlsVersion: 'TLSv1.3',
    connectTimeoutMs: policy.timeouts.connectMs,
    sessionOptions: ['default_transaction_read_only=on', `statement_timeout=${policy.timeouts.statementMs}`,
      `lock_timeout=${policy.timeouts.lockMs}`],
    flags: ['-X', '-q', '-w', '-v', 'ON_ERROR_STOP=1'],
  })

  let child
  try {
    child = deps.spawn(params)
  } catch {
    return early('spawn_failed')
  }
  const watch = watchExit(child)
  if (!child || typeof child.send !== 'function' || typeof child.readLine !== 'function'
      || typeof child.kill !== 'function' || !child.exit || typeof child.exit.then !== 'function') {
    // Something came back from spawn, so a process may exist: terminate what can be
    // signalled and confirm only an observed exit.
    const confirmed = await terminate(child, watch)
    return { status: 'STOP', reason: 'spawn_failed', cleanup: confirmed ? 'confirmed' : 'unconfirmed' }
  }

  let expired = false
  const frame = kind => `@@TF:${nonce}:${kind}`
  const ours = `@@TF:${nonce}:`

  const timeout = (ms, value) => {
    let t
    const p = new Promise(r => { t = setTimeout(() => r(value), ms) })
    return { p, cancel: () => clearTimeout(t) }
  }

  const send = text => {
    if (expired) throw new ProtoStop('deadline_exceeded')
    try {
      child.send(text)
    } catch {
      throw new ProtoStop('child_io_failed')
    }
  }

  const TIMED_OUT = Symbol('timeout')
  const readLine = async ms => {
    if (expired) throw new ProtoStop('deadline_exceeded')
    const t = timeout(ms, TIMED_OUT)
    let line
    try {
      line = await Promise.race([child.readLine(), t.p])
    } catch {
      throw new ProtoStop('child_io_failed')
    } finally {
      t.cancel()
    }
    if (expired) throw new ProtoStop('deadline_exceeded')
    if (line === TIMED_OUT) throw new ProtoStop('read_timeout')
    if (line === null) throw new ProtoStop('child_exited_early')
    if (typeof line !== 'string' || Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
      throw new ProtoStop('output_bound_exceeded')
    }
    return line
  }

  /** Read `begin`, then body lines up to the first frame of ours, which is returned as `end`. */
  const readPhase = async (begin, ms) => {
    const first = await readLine(ms)
    if (first !== begin) throw new ProtoStop('framing_invalid')
    const body = []
    for (;;) {
      const line = await readLine(ms)
      if (line.startsWith(ours)) return { body, end: line }
      if (line.startsWith('@@TF:')) throw new ProtoStop('framing_invalid')
      body.push(line)
      if (body.length > MAX_LINES_PER_PHASE) throw new ProtoStop('output_bound_exceeded')
    }
  }

  const identityPhase = async () => {
    send(`\\pset tuples_only on\n\\pset format unaligned\n\\echo ${frame('identity-begin')}\n${IDENTITY_SQL}\n\\echo ${frame('identity-end')}\n`)
    const { body, end } = await readPhase(frame('identity-begin'), policy.timeouts.connectMs)
    if (end !== frame('identity-end') || body.length !== 1) throw new ProtoStop('framing_invalid')
    let obs
    try {
      obs = JSON.parse(body[0])
    } catch {
      throw new ProtoStop('identity_shape_invalid')
    }
    const c = checkIdentity(obs, expected)
    if (!c.ok) throw new ProtoStop(c.reason)
    return Object.freeze({ address: canonicalAddress(obs.address), user: obs.user, tlsVersion: obs.tlsVersion })
  }

  const work = (async () => {
    const pinned = await identityPhase()

    send(`\\echo ${frame('projection-begin')}\n\\i ${PROJECTION_PATH}\n\\echo ${frame('complete')} :SQLSTATE\n`)
    const { body, end } = await readPhase(frame('projection-begin'), policy.timeouts.statementMs)
    const m = /^@@TF:[A-Za-z0-9]+:complete (.*)$/.exec(end)
    if (!m || !end.startsWith(frame('complete'))) throw new ProtoStop('framing_invalid')
    if (body.length !== 1) throw new ProtoStop('framing_invalid')
    if (m[1] !== '00000') throw new ProtoStop('completion_not_confirmed')
    let state
    try {
      state = JSON.parse(body[0])
    } catch {
      throw new ProtoStop('state_shape_invalid')
    }

    const again = await identityPhase()
    if (again.address !== pinned.address || again.user !== pinned.user || again.tlsVersion !== pinned.tlsVersion) {
      throw new ProtoStop('identity_changed')
    }

    send('\\q\n')
    const t = timeout(KILL_STEP_MS, TIMED_OUT)
    const observed = await Promise.race([watch.settled, t.p])
    t.cancel()
    if (observed === TIMED_OUT) throw new ProtoStop('cleanup_unconfirmed')
    if (observed !== true) throw new ProtoStop('exit_unobserved')
    if (watch.exit.code !== 0 || watch.exit.signal !== null) throw new ProtoStop('exit_not_clean')

    // Stream integrity: stdout must end cleanly after the final frame, with no
    // trailing output and no adapter framing or bound failure.
    const tail = timeout(KILL_STEP_MS, TIMED_OUT)
    let rest
    try {
      rest = await Promise.race([child.readLine(), tail.p])
    } catch {
      throw new ProtoStop('child_io_failed')
    } finally {
      tail.cancel()
    }
    if (rest === TIMED_OUT) throw new ProtoStop('read_timeout')
    if (rest !== null) throw new ProtoStop('framing_invalid')

    const cmp = compareStateRead(state, approved)
    if (!cmp.ok) throw new ProtoStop(cmp.reason)
    return { status: 'MATCH', reason: null }
  })().catch(err => ({ status: 'STOP', reason: err instanceof ProtoStop ? err.reason : 'child_io_failed' }))

  const dl = timeout(policy.timeouts.totalMs, { status: 'STOP', reason: 'deadline_exceeded' })
  const raced = await Promise.race([work, dl.p])
  dl.cancel()
  const result = raced
  expired = true // nothing may be sent or accepted from here on, whatever happened

  // Cleanup: confirmed only for a valid observed exit; otherwise bounded escalation.
  const confirmed = await terminate(child, watch)
  const cleanup = confirmed ? 'confirmed' : 'unconfirmed'
  if (result.status === 'MATCH') {
    return confirmed ? { status: 'MATCH', reason: null, cleanup } : { status: 'STOP', reason: 'cleanup_unconfirmed', cleanup }
  }
  return { status: 'STOP', reason: result.reason, cleanup }
}
