import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { auditAcceptLogs, ROUTE_PATH, INGEST_LAG_MS, NOT_GATE_EVIDENCE, MAX_DECODE_ROUNDS } from '../../scripts/agents/accept-log-audit.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// The positive log audit, offline, on fabricated fixtures only: every id,
// secret, address and row below is invented. Nothing is fetched.

const REF = 'yqjtawffpesplqyurlpj'
const CID = '11111111-1111-4111-8111-111111111111'
const GID = '22222222-2222-4222-8222-222222222222'
const EID = '33333333-3333-4333-8333-333333333333'
const INVITE = '44444444-4444-4444-8444-444444444444'
const SECRET = 'e1'.repeat(32)
const ADDRESS = 'fabricated-counterpart@example.test'
const GUEST = 'fabricated-guest-token-0001'
const EXEC = 'exec-fabricated-0001'
const FNID = 'fn-fabricated-0001'
const STARTED = '2026-12-05T12:59:57.000Z' // the runner's started_at, before the invitation preview
const SENT = '2026-12-05T13:00:00.000Z'
const DONE = '2026-12-05T13:00:02.000Z'
const NOW = Date.parse(DONE) + 60_000 + INGEST_LAG_MS + 10_000
const at = s => new Date(Date.parse(SENT) + s * 1000).toISOString()

const writePrivate = (dir, name, content) => {
  writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
  chmodSync(path.join(dir, name), 0o600)
}

const anchorRow = (over = {}) => ({ timestamp: at(1), request: { pathname: ROUTE_PATH }, response: { status_code: 201 },
  execution_id: EXEC, function_id: FNID, project_ref: REF, ...over })
const bootRow = (over = {}) => ({ timestamp: at(1), execution_id: EXEC, function_id: FNID, event_message: 'booted', ...over })
const source = (rows, over = {}) => ({ status: 'ok', project_ref: REF, fetched_at: new Date(NOW - 5_000).toISOString(),
  window_from: at(-60), window_to: at(600), truncated: false, rows, ...over })
const bundle = (over = {}) => ({ sources: {
  edge_logs: source([{ timestamp: at(1), request: { method: 'POST', path: ROUTE_PATH }, response: { status_code: 201 } }]),
  function_edge_logs: source([anchorRow()]),
  function_logs: source([bootRow()]),
  postgres_logs: source([{ timestamp: at(1), event_message: `accepted contract ${CID} event ${EID}` }]),
  ...over,
} })

let dir
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-accept-audit-')))
  chmodSync(dir, 0o700)
  writePrivate(dir, 'grant', `${GID}.${SECRET}\n`)
  writePrivate(dir, 'accept.json', { run: 'r11-6-test', grant_id: GID, invite_token: INVITE, publishable_key: 'sb_publishable_fabricated' })
  writePrivate(dir, 'normal-accept.json', { mode: 'normal-only', gate_evidence: false, run: 'r11-6-test', grant_id: GID,
    contract_id: CID, event_id: EID, outcome: 'accepted', started_at: STARTED, accept_sent_at: SENT, finished_at: DONE })
  writePrivate(dir, 'privacy.json', { counterpart_address: ADDRESS, guest_tokens: [GUEST] })
})
afterEach(() => { vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }) })

const audit = logs => auditAcceptLogs({ dir, logs, nowMs: NOW })
const withRow = (name, row) => {
  const b = bundle()
  b.sources[name].rows.push(row)
  return b
}

describe('positive accept log audit (fabricated fixtures, offline)', () => {
  it('passes a clean bundle: 4 fresh sources, one 201 anchor, join verified, no privacy finding', () => {
    expect(audit(bundle())).toEqual({ ok: true, scope: 'supplied_window_only',
      sourcesChecked: ['edge_logs', 'function_edge_logs', 'function_logs', 'postgres_logs'],
      anchor: 'unverified_window_match', join: 'verified', findings: [] })
  })

  it('reports join unverifiable (not a failure) when no function_logs row carries the execution id', () => {
    const r = audit(bundle({ function_logs: source([]) }))
    expect(r).toMatchObject({ ok: true, anchor: 'unverified_window_match', join: 'unverifiable' })
  })

  it.each([
    ['a missing source', b => { delete b.sources.postgres_logs }, 'missing_source:postgres_logs'],
    ['a failed fetch', b => { b.sources.edge_logs.status = 'error' }, 'unverified_source:edge_logs'],
    ['another project', b => { b.sources.edge_logs.project_ref = 'fqgpzhwvvfsxswlnbbgg' }, 'unverified_source:edge_logs'],
    ['bare rows without provenance', b => { b.sources.function_logs = { rows: [] } }, 'unverified_source:function_logs'],
    ['truncation not stated', b => { delete b.sources.function_logs.truncated }, 'truncated_or_unstated:function_logs'],
    ['a truncated fetch', b => { b.sources.function_logs.truncated = true }, 'truncated_or_unstated:function_logs'],
    ['a window that starts late', b => { b.sources.edge_logs.window_from = at(0) }, 'window_not_covered:edge_logs'],
    ['a window that ends early', b => { b.sources.edge_logs.window_to = at(30) }, 'window_not_covered:edge_logs'],
    ['a fetch before ingestion settled', b => { b.sources.postgres_logs.fetched_at = at(70) }, 'stale_or_early_fetch:postgres_logs'],
    ['a fetch time in the future', b => { b.sources.postgres_logs.fetched_at = new Date(NOW + 3_600_000).toISOString() }, 'stale_or_early_fetch:postgres_logs'],
  ])('fails closed on %s', (_l, mutate, finding) => {
    const b = bundle()
    mutate(b)
    const r = audit(b)
    expect(r.ok).toBe(false)
    expect(r.findings).toContain(finding)
  })

  it.each([
    ['no route row', b => { b.sources.function_edge_logs.rows = [] }, 'missing_positive_anchor'],
    ['the route row outside the run window', b => { b.sources.function_edge_logs.rows = [anchorRow({ timestamp: at(-600) })] }, 'missing_positive_anchor'],
    ['a second route row in the window', b => { b.sources.function_edge_logs.rows.push(anchorRow({ execution_id: 'exec-fabricated-0002' })) }, 'ambiguous_route_rows'],
    ['a 403 instead of the 201', b => { b.sources.function_edge_logs.rows = [anchorRow({ response: { status_code: 403 } })] }, 'anchor_status_not_201'],
    ['same-row status aliases that disagree', b => { b.sources.function_edge_logs.rows = [anchorRow({ status_code: 500 })] }, 'inconsistent_anchor_identity'],
    ['another project on the row', b => { b.sources.function_edge_logs.rows = [anchorRow({ project_ref: 'fqgpzhwvvfsxswlnbbgg' })] }, 'inconsistent_anchor_identity'],
    ['another grant on the row', b => { b.sources.function_edge_logs.rows = [anchorRow({ credential_id: EID })] }, 'inconsistent_anchor_identity'],
    ['no execution id', b => { b.sources.function_edge_logs.rows = [anchorRow({ execution_id: undefined })] }, 'missing_anchor_execution_id'],
  ])('fails the anchor on %s', (_l, mutate, finding) => {
    const b = bundle()
    mutate(b)
    const r = audit(b)
    expect(r).toMatchObject({ ok: false, anchor: 'none' })
    expect(r.findings).toContain(finding)
  })

  it.each([
    ['another function id on the joined row', bootRow({ function_id: 'fn-fabricated-other' }), 'inconsistent_join_identity'],
    ['another slug on the joined row', bootRow({ function_name: 'log-event' }), 'inconsistent_join_identity'],
    ['conflicting execution-id aliases naming the anchor', bootRow({ metadata: { execution_id: 'exec-fabricated-9999' } }), 'inconsistent_join_identity'],
    ['a route refusal line in the window', { timestamp: at(1), event_message: '{"fn":"delegated-counterpart-accept","delegated_accept_refusal":"grant_unknown"}' }, 'route_refusal_or_fault_logged'],
    ['a route fault line in the window', { timestamp: at(1), event_message: '{"fn":"delegated-counterpart-accept","delegated_accept_fault":"rpc_error"}' }, 'route_refusal_or_fault_logged'],
  ])('fails the join or route-log check on %s', (_l, row, finding) => {
    const r = audit(withRow('function_logs', row))
    expect(r.ok).toBe(false)
    expect(r.findings).toContain(finding)
  })

  it('ignores conflicting rows of unrelated executions', () => {
    const r = audit(withRow('function_logs', { timestamp: at(1), execution_id: 'exec-unrelated-01', metadata: { execution_id: 'exec-unrelated-02' } }))
    expect(r).toMatchObject({ ok: true, join: 'verified' })
  })

  it.each([
    ['grant_token', `x-header ${GID}.${SECRET}`],
    ['grant_secret_window', `blob ${SECRET.slice(20, 30)} blob`],
    ['grant_secret_sha256', createHash('sha256').update(SECRET, 'utf8').digest('hex')],
    ['invite_token', `/rest/v1/contracts?invite_token=eq.${INVITE.toUpperCase()}`],
    ['counterpart_address', `user ${ADDRESS.toUpperCase()}`],
    ['guest_token', `t=${GUEST}`],
    ['guest_token', 'guest_access_token=abcdef0123456789'],
    ['grant_header_value', 'x-trustflow-grant: deadbeef0000'],
  ])('finds %s in any verified source, and prints no value', (label, text) => {
    for (const name of ['edge_logs', 'postgres_logs']) {
      const r = audit(withRow(name, { timestamp: at(1), event_message: text }))
      expect(r.ok).toBe(false)
      expect(r.findings).toContain(label)
      const shown = JSON.stringify(r)
      for (const v of [SECRET, INVITE, ADDRESS, GUEST, text]) expect(shown).not.toContain(v)
    }
  })

  // ── Finding 1: the preview precedes the acceptance ──
  // The run window starts at STARTED - 5s = at(-8); the accept window at SENT - 5s = at(-5).
  const beforeAcceptAllowance = at(-7)

  it('requires every source window to cover the run from started_at, not only from accept_sent_at', () => {
    const b = bundle()
    b.sources.edge_logs.window_from = at(-6) // covers the accept allowance, misses the preview allowance
    const r = audit(b)
    expect(r.ok).toBe(false)
    expect(r.findings).toContain('window_not_covered:edge_logs')
  })

  it.each([['edge_logs'], ['function_edge_logs'], ['function_logs'], ['postgres_logs']])(
    'finds a preview-time invite leak in %s earlier than the acceptance allowance', (name) => {
      const r = audit(withRow(name, { timestamp: beforeAcceptAllowance,
        request: { pathname: '/functions/v1/validate-invite-token', search: `?invite_token=${INVITE}` } }))
      expect(r.ok).toBe(false)
      expect(r.findings).toContain('invite_token')
      expect(JSON.stringify(r)).not.toContain(INVITE)
    })

  it('flags a route refusal line logged during the preview, before the acceptance allowance', () => {
    const r = audit(withRow('function_logs', { timestamp: beforeAcceptAllowance,
      event_message: '{"fn":"delegated-counterpart-accept","delegated_accept_refusal":"grant_unknown"}' }))
    expect(r.findings).toContain('route_refusal_or_fault_logged')
  })

  it('scopes the acceptance anchor to the accept window: a 201 before it is not the anchor', () => {
    const b = bundle()
    b.sources.function_edge_logs.rows = [anchorRow({ timestamp: beforeAcceptAllowance })]
    const r = audit(b)
    expect(r).toMatchObject({ ok: false, anchor: 'none' })
    expect(r.findings).toContain('missing_positive_anchor')
  })

  // ── Finding 2: the anchor is never claimed as bound to this acceptance ──
  it('reports a unique route 201 only as an unverified window match, with a window-only scope', () => {
    const r = audit(bundle({ function_logs: source([]) }))
    expect(r).toMatchObject({ ok: true, scope: 'supplied_window_only', anchor: 'unverified_window_match', join: 'unverifiable' })
    expect(r.anchor).not.toBe(true)
  })

  // ── Finding 3: values hidden by URL encoding ──
  const pct = text => [...Buffer.from(text, 'utf8')].map(b => `%${b.toString(16).padStart(2, '0').toUpperCase()}`).join('')
  const PLUS_ADDRESS = 'fabricated+tag@example.test'

  it.each([
    ['invite_token', 'a fully percent-encoded invite in a query', () => ({ request: { search: `?invite_token=eq.${pct(INVITE)}` } })],
    ['invite_token', 'a percent-encoded invite in an object key', () => ({ metadata: { [`q_${pct(INVITE)}`]: 1 } })],
    ['counterpart_address', 'an address with an encoded @', () => ({ request: { search: `?email=${ADDRESS.replace('@', '%40')}` } })],
    ['counterpart_address', 'a double-encoded address', () => ({ request: { search: `?email=${ADDRESS.replace('@', '%2540')}` } })],
    ['grant_secret_window', 'an encoded slice of the grant secret', () => ({ request: { search: `?h=${pct(SECRET.slice(0, 12))}` } })],
    ['grant_token', 'an encoded full grant token', () => ({ request: { search: `?g=${pct(`${GID}.${SECRET}`)}` } })],
    ['guest_token', 'a form-encoded guest token with + for space', () => ({ body: `t=${GUEST.replace(/-/g, '+')}`.replace(/\+/g, '%2D') })],
    ['counterpart_address', 'JSON nested in a string with a \\u-escaped @', () => ({ event_message: `{"to":"${ADDRESS.replace('@', '\\u0040')}"}` })],
    ['counterpart_address', 'JSON nested inside a percent-encoded string', () => ({ event_message: encodeURIComponent(JSON.stringify({ to: ADDRESS })) })],
  ])('finds %s: %s', (label, _desc, make) => {
    const r = audit(withRow('edge_logs', { timestamp: at(1), ...make() }))
    expect(r.ok).toBe(false)
    expect(r.findings).toContain(label)
    for (const v of [SECRET, INVITE, ADDRESS, GUEST]) expect(JSON.stringify(r)).not.toContain(v)
  })

  it('matches a literal + in an address both encoded (%2B) and raw', () => {
    writePrivate(dir, 'privacy.json', { counterpart_address: PLUS_ADDRESS })
    for (const text of [`?email=${PLUS_ADDRESS.replace('+', '%2B').replace('@', '%40')}`, `?email=${PLUS_ADDRESS}`]) {
      const r = audit(withRow('postgres_logs', { timestamp: at(1), event_message: text }))
      expect(r.findings).toContain('counterpart_address')
    }
  })

  it.each([
    ['undecodable_url_component', 'an invalid UTF-8 %XX run', () => ({ request: { search: '?x=%E0%A4' } })],
    ['url_decoding_depth_exceeded', 'encoding deeper than the bound', () => {
      let v = pct(INVITE) // one round, then MAX_DECODE_ROUNDS more: one past the bound
      for (let i = 0; i < MAX_DECODE_ROUNDS; i += 1) v = encodeURIComponent(v)
      return { request: { search: `?invite_token=${v}` } }
    }],
    ['oversized_value', 'an oversized string', () => ({ event_message: 'a'.repeat(70_000) })],
    ['unsupported_row_structure', 'nesting past the bound', () => {
      let v = { leaf: 1 }
      for (let i = 0; i < 40; i += 1) v = { n: v }
      return { metadata: v }
    }],
  ])('fails closed with %s on %s', (label, _desc, make) => {
    const r = audit(withRow('function_logs', { timestamp: at(1), ...make() }))
    expect(r.ok).toBe(false)
    expect(r.findings).toContain(label)
  })

  it('does not treat a lone percent sign as undecodable', () => {
    const r = audit(withRow('function_logs', { timestamp: at(1), event_message: 'cpu 100% then 50%z' }))
    expect(r.ok).toBe(true)
  })

  it('treats contract, event and grant ids as expected non-secret correlation ids', () => {
    const r = audit(withRow('function_logs', { timestamp: at(1), event_message: `credential_id ${GID} contract ${CID} event ${EID}` }))
    expect(r.ok).toBe(true)
  })

  it.each([
    ['a run that was not accepted', { outcome: 'unknown' }],
    ['a run for another grant', { grant_id: EID }],
    ['a run without an event id', { event_id: null }],
    ['a run without timestamps', { accept_sent_at: null }],
    ['a run without started_at', { started_at: undefined }],
    ['a run whose started_at is after accept_sent_at', { started_at: '2026-12-05T13:00:01.000Z' }],
    ['a run whose accept_sent_at is after finished_at', { accept_sent_at: '2026-12-05T13:00:03.000Z' }],
  ])('refuses to audit %s', (_l, over) => {
    writePrivate(dir, 'normal-accept.json', { mode: 'normal-only', run: 'r11-6-test', grant_id: GID, contract_id: CID, event_id: EID,
      outcome: 'accepted', started_at: STARTED, accept_sent_at: SENT, finished_at: DONE, ...over })
    expect(() => audit(bundle())).toThrow(ClientError)
  })

  it('refuses private inputs that are not 0600 regular files, and a symlinked one', () => {
    chmodSync(path.join(dir, 'privacy.json'), 0o644)
    expect(() => audit(bundle())).toThrow(/0600/)
    chmodSync(path.join(dir, 'privacy.json'), 0o600)
    rmSync(path.join(dir, 'normal-accept.json'))
    symlinkSync(path.join(dir, 'privacy.json'), path.join(dir, 'normal-accept.json'))
    expect(() => audit(bundle())).toThrow(/symlink/)
  })

  it('refuses a channel dir that is not 0700', () => {
    chmodSync(dir, 0o755)
    expect(() => audit(bundle())).toThrow(/0700/)
    chmodSync(dir, 0o700)
  })

  it('the CLI reads only the fixed bundle file, prints labels only, and refuses arguments and credential env', () => {
    const script = path.resolve('scripts/agents/accept-log-audit.mjs')
    const b = bundle()
    // The CLI uses the real clock: keep fetched_at in its accepted range.
    for (const s of Object.values(b.sources)) s.fetched_at = new Date().toISOString()
    b.sources.postgres_logs.rows.push({ timestamp: at(1), event_message: `invite ${INVITE}` })
    writePrivate(dir, 'logs.fetched.json', b)
    let err
    try {
      execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, stdio: 'pipe' })
    } catch (e) { err = e }
    expect(err?.status).toBe(1)
    const out = String(err.stdout) + String(err.stderr)
    expect(out).toContain(NOT_GATE_EVIDENCE)
    expect(out).toContain('scope=supplied_window_only')
    expect(out).toContain('invite_token')
    for (const v of [SECRET, INVITE, ADDRESS, GUEST]) expect(out).not.toContain(v)

    let argErr
    try { execFileSync(process.execPath, [script, 'logs.json'], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, stdio: 'pipe' }) } catch (e) { argErr = e }
    expect(argErr?.status).toBe(1)
    let envErr
    try { execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir, SUPABASE_SERVICE_ROLE_KEY: 'x' }, stdio: 'pipe' }) } catch (e) { envErr = e }
    expect(envErr?.status).toBe(1)
  })
})
