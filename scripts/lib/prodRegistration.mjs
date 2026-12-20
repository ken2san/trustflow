// Tamper-evidence production registration core (runbook .ada/prod-tamper-evidence-runbook.md P3d, P4, R1/R3 dual-pin;
// Route A batch 5). Pure functions shared by scripts/prod-setup-keys.mjs (P4) and scripts/prod-pin-incident.mjs (P4
// incident): constant derivation from public keys, exact template rendering, the one-session psql script and the
// classification of its outcome into the runbook's exits. No I/O here; nothing connects anywhere.
//
// One session (P4 "Channel"): the probe, the pre-read, the apply and the readback run in ONE psql process. The script
//   1. probes host(inet_server_addr()) and refuses unless it is in production's AAAA set and in neither E2E's set nor
//      the empty set (the sets come from DNS, resolved by the caller, never from the server);
//   2. sets tf.prod_setup_server_addr to that address (the filled SQL's guard 00 re-checks it: continuity);
//   3. pre-reads the state projection; 4. runs the filled SQL (its own guards, writes and self-test, one transaction);
//   5. reads the same projection back. Each step prints one framed JSON line, so the caller can tell how far it got.
// Exits (runbook P4): 0 acknowledged, exact readback, counts unchanged; 2 refused before any write; 3 a database-
// acknowledged failure (rolled back); 4 outcome unknown (never retry; R6); 5 acknowledged, readback not exact;
// 6 acknowledged and exact, but event/deal counts changed.
import { createHash } from 'node:crypto'
import { isIPv6 } from 'node:net'

export const SETUP_TEMPLATE = 'ops/prod/prod-checkpoint-setup-keys.template.sql'
export const SETUP_FILLED = 'ops/prod/prod-checkpoint-setup-keys.sql'
export const INCIDENT_TEMPLATE = 'ops/prod/prod-pin-incident.template.sql'
export const INCIDENT_FILLED = 'ops/prod/prod-pin-incident.sql'
export const EXIT = Object.freeze({ OK: 0, REFUSED: 2, FAILED: 3, UNKNOWN: 4, NOT_EXACT: 5, COUNTS_CHANGED: 6 })
export const FRAME = '@@TFREG:'
const HEX64 = /^[0-9a-f]{64}$/
const VERSION14 = /^\d{14}$/
const REASON = /^[A-Za-z0-9 .,:_()-]{1,200}$/
const sha256Hex = hex => createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex')

/** key_id = ed25519:<first 16 hex of SHA-256(pubkey)>; fingerprint = SHA-256(pubkey). Same rule as the SQL guards. */
export function deriveKey(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !HEX64.test(publicKeyHex)) throw new Error('public_key_invalid')
  const fp = sha256Hex(publicKeyHex)
  return { publicKey: publicKeyHex, keyId: `ed25519:${fp.slice(0, 16)}`, fingerprint: fp }
}

/**
 * The registration constants from the two public keys and the frozen terminal version. Refuses identical keys (the
 * signing and recovery keys must differ). Returns a frozen map of template placeholder → value.
 */
export function setupConstants({ signingPublicKey, recoveryPublicKey, terminalVersion }) {
  const s = deriveKey(signingPublicKey)
  const r = deriveKey(recoveryPublicKey)
  if (s.publicKey === r.publicKey) throw new Error('keys_not_distinct')
  if (typeof terminalVersion !== 'string' || !VERSION14.test(terminalVersion)) throw new Error('terminal_version_invalid')
  return Object.freeze({
    PROD_SIGNING_PUBLIC_KEY: s.publicKey, PROD_SIGNING_KEY_ID: s.keyId, PROD_RECOVERY_PUBLIC_KEY: r.publicKey,
    PROD_RECOVERY_KEY_ID: r.keyId, PROD_RECOVERY_FINGERPRINT: r.fingerprint, TERMINAL_MIGRATION_VERSION: terminalVersion,
  })
}

/** The incident constants: the setup constants plus the wrong pin, the correct pin and a plain reason. */
export function incidentConstants({ signingPublicKey, recoveryPublicKey, terminalVersion, wrongPinFingerprint, reason }) {
  const c = setupConstants({ signingPublicKey, recoveryPublicKey, terminalVersion })
  if (typeof wrongPinFingerprint !== 'string' || !HEX64.test(wrongPinFingerprint)) throw new Error('wrong_pin_invalid')
  if (wrongPinFingerprint === c.PROD_RECOVERY_FINGERPRINT) throw new Error('wrong_pin_equals_correct_pin')
  if (typeof reason !== 'string' || !REASON.test(reason)) throw new Error('reason_invalid')
  return Object.freeze({ PROD_SIGNING_KEY_ID: c.PROD_SIGNING_KEY_ID, PROD_SIGNING_PUBLIC_KEY: c.PROD_SIGNING_PUBLIC_KEY,
    PROD_RECOVERY_KEY_ID: c.PROD_RECOVERY_KEY_ID, PROD_RECOVERY_PUBLIC_KEY: c.PROD_RECOVERY_PUBLIC_KEY, WRONG_PIN_FINGERPRINT: wrongPinFingerprint,
    CORRECT_PIN_FINGERPRINT: c.PROD_RECOVERY_FINGERPRINT, REVOCATION_REASON: reason, TERMINAL_MIGRATION_VERSION: terminalVersion })
}

/**
 * Render a template byte-exactly: every `{{NAME}}` must be a key of `constants`, every constant must be used, and no
 * `{{` may remain. Values are already validated plain text (hex, key ids, a 14-digit version, a restricted reason).
 */
export function renderTemplate(templateText, constants) {
  if (typeof templateText !== 'string' || templateText.length === 0) throw new Error('template_invalid')
  const used = new Set()
  const out = templateText.replace(/\{\{([A-Z_]+)\}\}/g, (m, name) => {
    if (!Object.hasOwn(constants, name)) throw new Error(`template_placeholder_unknown:${name}`)
    used.add(name)
    return constants[name]
  })
  if (out.includes('{{') || out.includes('}}')) throw new Error('template_placeholder_malformed')
  for (const k of Object.keys(constants)) if (!used.has(k)) throw new Error(`template_constant_unused:${k}`)
  return out
}

/** Full 8-group lowercase IPv6, so two spellings of one address compare equal; null for anything else. */
export function canonicalIPv6(addr) {
  if (typeof addr !== 'string' || !isIPv6(addr) || addr.includes('.') || addr.includes('%')) return null
  const [head, tail = null] = addr.toLowerCase().split('::')
  const h = head ? head.split(':') : []
  const t = tail === null ? [] : tail ? tail.split(':') : []
  const fill = tail === null ? [] : Array(8 - h.length - t.length).fill('0')
  const groups = [...h, ...fill, ...t]
  return groups.length === 8 ? groups.map(g => g.padStart(4, '0')).join(':') : null
}

/** DNS sets for production and E2E: both non-empty, canonical and disjoint, or a refusal reason. */
export function checkAddressSets(prodAddrs, e2eAddrs) {
  const canon = list => (Array.isArray(list) ? list.map(canonicalIPv6).filter(Boolean) : [])
  const prod = canon(prodAddrs)
  const e2e = canon(e2eAddrs)
  if (prod.length === 0) return { ok: false, reason: 'prod_dns_empty' }
  if (e2e.length === 0) return { ok: false, reason: 'e2e_dns_empty_cannot_exclude' }
  if (prod.some(a => e2e.includes(a))) return { ok: false, reason: 'prod_and_e2e_share_an_address' }
  return { ok: true, prod, e2e }
}

/** The state projection read before and after, in the same session. */
export const STATE_SQL = "select jsonb_build_object('server_addr', host(inet_server_addr()), 'db_user', current_user, "
  + "'latest_migration', (select max(version) from supabase_migrations.schema_migrations), "
  + "'keys', (select coalesce(jsonb_agg(jsonb_build_object('kind', k.kind, 'key_id', k.key_id, 'purpose', k.purpose, 'public_key', k.public_key, "
  + "'alg', k.alg, 'authorized_by', k.authorized_by, 'status', k.status) order by k.key_id), '[]'::jsonb) from public.signing_keys k), "
  + "'pins', (select coalesce(jsonb_agg(r.fingerprint order by r.fingerprint), '[]'::jsonb) from public.checkpoint_recovery_pins r), "
  + "'revocations', (select coalesce(jsonb_agg(v.fingerprint order by v.fingerprint), '[]'::jsonb) from public.checkpoint_recovery_pin_revocations v), "
  + "'checkpoints', (select count(*) from public.checkpoints), 'anchors', (select count(*) from public.checkpoint_anchors), "
  + "'marks', (select count(*) from public.checkpoint_unanchorable), "
  + "'events', (select count(*) from public.events), 'deals', (select count(distinct e.contract_id) from public.events e))::text"

/**
 * The single psql script. `allowed` are the canonical production addresses; the probe compares the server's own
 * canonical address with them inside SQL, so the session itself refuses before any write. The filled SQL is inlined
 * after the probe and pre-read; ON_ERROR_STOP ends the session at the first error.
 */
export function buildSessionScript(filledSql, { allowed }) {
  if (typeof filledSql !== 'string' || !filledSql.includes('commit;')) throw new Error('filled_sql_invalid')
  if (!Array.isArray(allowed) || allowed.length === 0 || !allowed.every(a => /^[0-9a-f]{4}(:[0-9a-f]{4}){7}$/.test(a))) throw new Error('allowed_invalid')
  const list = allowed.map(a => `'${a}'`).join(', ')
  return [
    '\\set ON_ERROR_STOP on', '\\set QUIET on', '\\pset tuples_only on', '\\pset format unaligned',
    // 1. probe: the server's own address must be one of production's (inet equality ignores spelling); null refuses.
    `select coalesce(host(inet_server_addr())::inet = any(array[${list}]::inet[]), false) as probe_ok, `
      + `coalesce(host(inet_server_addr()), '') as probe_addr \\gset`,
    "\\if :probe_ok\n\\else\n\\echo '@@TFREG:refused:server_not_production'\n\\q\n\\endif",
    "select set_config('tf.prod_setup_server_addr', host(inet_server_addr()), false) is not null as continuity_set \\gset",
    // psql's :'var' would print a quoted SQL literal ('::1'); :var prints the bare address. \\echo runs no SQL.
    `\\echo '${FRAME}probe:' :probe_addr`,
    // 3. pre-read
    `select '${FRAME}pre:' || (${STATE_SQL});`,
    // 4. the filled SQL (its own transaction, guards and self-test)
    `\\echo '${FRAME}apply:begin'`,
    filledSql,
    `\\echo '${FRAME}apply:committed'`,
    // 5. readback in the same session
    `select '${FRAME}post:' || (${STATE_SQL});`,
    '',
  ].join('\n')
}

/**
 * Parse the framed lines of a session's stdout into an ORDERED list of { kind, value }. kind is one of refused, probe,
 * pre, apply:begin, apply:committed, post, or invalid (an unknown frame or malformed JSON).
 */
export function parseSession(stdout) {
  const frames = []
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.startsWith(FRAME)) continue
    const body = line.slice(FRAME.length)
    const json = (kind, text) => { try { frames.push({ kind, value: JSON.parse(text) }) } catch { frames.push({ kind: 'invalid', value: null }) } }
    if (body.startsWith('refused:')) frames.push({ kind: 'refused', value: body.slice(8) })
    else if (body.startsWith('probe:')) frames.push({ kind: 'probe', value: body.slice(6).trim() })
    else if (body.startsWith('pre:')) json('pre', body.slice(4))
    else if (body === 'apply:begin' || body === 'apply:committed') frames.push({ kind: body, value: null })
    else if (body.startsWith('post:')) json('post', body.slice(5))
    else frames.push({ kind: 'invalid', value: null })
  }
  return frames
}

/** Exactly the setup's expected state: the two keys, one pin, nothing else in the checkpoint family. */
export function isExactSetup(s, c) {
  if (!s || !Array.isArray(s.keys) || !Array.isArray(s.pins) || !Array.isArray(s.revocations)) return false
  const key = (purpose, id, pub) => s.keys.filter(k => k.kind === 'key' && k.purpose === purpose && k.key_id === id && k.public_key === pub
    && k.alg === 'ed25519' && k.authorized_by === null && k.status === null).length === 1
  return s.keys.length === 2 && key('signing', c.PROD_SIGNING_KEY_ID, c.PROD_SIGNING_PUBLIC_KEY) && key('recovery', c.PROD_RECOVERY_KEY_ID, c.PROD_RECOVERY_PUBLIC_KEY)
    && s.pins.length === 1 && s.pins[0] === c.PROD_RECOVERY_FINGERPRINT && s.revocations.length === 0
    && Number(s.checkpoints) === 0 && Number(s.anchors) === 0 && Number(s.marks) === 0
}

/**
 * The incident's exact post-state: the key rows byte-equal to the pre-read's (every projected field: kind, key_id,
 * purpose, public_key, alg, authorized_by, status; Codex round 1), pins = {wrong, correct}, revocations = {wrong},
 * nothing else.
 */
export function isExactIncidentPost(s, c, pre) {
  if (!s || !Array.isArray(s.keys) || !Array.isArray(s.pins) || !Array.isArray(s.revocations)) return false
  if (!pre || !Array.isArray(pre.keys) || JSON.stringify(s.keys) !== JSON.stringify(pre.keys)) return false
  const key = (purpose, id, pub) => s.keys.filter(k => k.kind === 'key' && k.purpose === purpose && k.key_id === id && k.public_key === pub).length === 1
  return s.keys.length === 2 && key('signing', c.PROD_SIGNING_KEY_ID, c.PROD_SIGNING_PUBLIC_KEY) && key('recovery', c.PROD_RECOVERY_KEY_ID, c.PROD_RECOVERY_PUBLIC_KEY)
    && JSON.stringify([...s.pins].sort()) === JSON.stringify([c.WRONG_PIN_FINGERPRINT, c.CORRECT_PIN_FINGERPRINT].sort())
    && JSON.stringify(s.revocations) === JSON.stringify([c.WRONG_PIN_FINGERPRINT])
    && Number(s.checkpoints) === 0 && Number(s.anchors) === 0 && Number(s.marks) === 0
}

/**
 * Classify one session (Codex rounds 1–2). Only an observed integer exit status with a COHERENT, ORDERED frame sequence
 * establishes an outcome; anything incomplete, reordered or contradictory is UNKNOWN (never retry; R6):
 *   REFUSED   exactly [refused]                                   (the probe refused; nothing else ran), or
 *             exactly [probe, pre] or [probe] with a non-zero status (an error after the probe, before the apply began);
 *   FAILED    exactly [probe, pre, apply:begin] with status 3      (the filled SQL raised under ON_ERROR_STOP: rolled back);
 *   committed exactly [probe, pre, apply:begin, apply:committed, post] with status 0, then:
 *             the probe address is one of `allowed` (canonical) and equals pre's and post's server address (the readback
 *             is bound to the observed production probe), the terminal migration holds and isExact(post, pre)
 *             → OK, or COUNTS_CHANGED when events/deals moved; any binding failure → NOT_EXACT.
 * `isExact(post, pre)` is isExactSetup or isExactIncidentPost bound to the constants.
 */
export function classifySession({ status, stdout }, { isExact, expectedTerminal, allowed }) {
  if (!Number.isInteger(status)) return { exit: EXIT.UNKNOWN, reason: 'session_result_lost' }
  const frames = parseSession(stdout)
  const seq = frames.map(f => f.kind).join(',')
  const val = kind => frames.find(f => f.kind === kind)?.value
  if (seq === 'refused') return { exit: EXIT.REFUSED, reason: `refused:${val('refused')}` }
  if ((seq === 'probe' || seq === 'probe,pre') && status !== 0) return { exit: EXIT.REFUSED, reason: 'stopped_before_apply' }
  if (seq === 'probe,pre,apply:begin' && status === 3) return { exit: EXIT.FAILED, reason: 'database_refused_rolled_back' }
  if (seq !== 'probe,pre,apply:begin,apply:committed,post' || status !== 0) return { exit: EXIT.UNKNOWN, reason: 'session_evidence_incomplete' }
  const probe = canonicalIPv6(val('probe'))
  const pre = val('pre')
  const post = val('post')
  const okAllowed = Array.isArray(allowed) && probe !== null && allowed.includes(probe)
  if (!okAllowed || canonicalIPv6(pre?.server_addr) !== probe || canonicalIPv6(post?.server_addr) !== probe) {
    return { exit: EXIT.NOT_EXACT, reason: 'readback_not_bound_to_probe' }
  }
  if (post.latest_migration !== expectedTerminal || !isExact(post, pre)) return { exit: EXIT.NOT_EXACT, reason: 'readback_not_exact' }
  if (Number(post.events) !== Number(pre.events) || Number(post.deals) !== Number(pre.deals)) return { exit: EXIT.COUNTS_CHANGED, reason: 'events_or_deals_changed' }
  return { exit: EXIT.OK, reason: null }
}
