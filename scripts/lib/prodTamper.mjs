// Tamper-evidence production tooling (runbook .ada/prod-tamper-evidence-runbook.md R1–R6, P1, P2; Route A, Kenji
// 2026-12-13 14:51 EST). The shared core of scripts/prod-tamper.mjs. Production only: it reuses the reviewed Row 14
// guards (scripts/r14/lib.mjs: refuseForeignTarget, guardCommand, the C-prod CA pin and 1Password reference, the dry-run
// list parser) unchanged and adds the tamper-specific rules:
//   - R1/R3 release-only check: HEAD equals the quoted PIN_REL, a clean tree under supabase/, scripts/ and ops/, the
//     manifest and every release artifact read from the commit (git show) equal to the quoted digests AND equal in the
//     working tree, status FROZEN, the pinned Supabase CLI version, and the committed migration list exactly B then T;
//   - both CLI migration calls run from a private workdir written from the committed blobs (Codex round 1);
//   - R4 history rule (classifyHistory) and P1's table-presence rule for the observed prefix k (classifyState);
//   - P2: dry run listing exactly T[k+1..N], apply, then the readback verdict (verifyP2) from state-read.sql,
//     reconcile.sql and p2-verify.sql;
//   - R5 function observation (fnObserve, raw rows) and the TF_CHECKPOINT_* Edge secret names; R6 reconcile; R7.
// Every operation runs only under Kenji's 🔑 for that step; nothing here decides to run. `run` is injectable, so every
// path is exercised offline with a fake runner. Exit codes: 0 verified (unchanged or increased counts recorded); 1
// refused or failed with a known state; 3 AMBIGUOUS (a write may have happened: reconcile, never retry); 4 event/deal
// count decreased since P1 (pre-apply: nothing applied; post-apply: migrations verified, stop for Kenji).
import { createHash } from 'node:crypto'
import { constants, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { AMBIGUOUS, CA_SHA256, PROD, R14Error, REPO_ROOT, defaultRun, dryRunList, guardCommand, refuseForeignTarget } from '../r14/lib.mjs'
import { fnObserve } from './fnObserve.mjs'

export { AMBIGUOUS, PROD, R14Error }
export const COUNTS_CHANGED = 4
export const MANIFEST_PATH = 'ops/prod/tamper-release-manifest.json'
export const MANIFEST_STATUS_FROZEN = 'FROZEN'
export const MIGRATIONS_DIR = 'supabase/migrations'
export const T_FIRST_VERSION = '20261213090000'
export const SQL = Object.freeze({
  stateRead: 'ops/prod/state-read.sql',
  reconcile: 'ops/prod/reconcile.sql',
  p2Verify: 'ops/prod/p2-verify.sql',
  eventsSchema: 'ops/prod/prod-events-schema.sql',
})
export const CHECKPOINT_TABLES = Object.freeze(['signing_keys', 'checkpoints', 'checkpoint_anchors', 'checkpoint_unanchorable',
  'checkpoint_recovery_pins', 'checkpoint_recovery_pin_revocations'])
/** The T migration version that first creates each checkpoint-family table state-read.sql reports. */
export const TABLE_CREATED_BY = Object.freeze({
  signing_keys: '20261213090000', checkpoints: '20261213090000', checkpoint_anchors: '20261213090000',
  checkpoint_unanchorable: '20261213140000', checkpoint_recovery_pins: '20261213160000', checkpoint_recovery_pin_revocations: '20261213180000',
})
export const F3_FUNCTIONS = Object.freeze(['public.enforce_event_created_at_follows()', 'public.enforce_event_parent_contract()',
  'public.enforce_performance_order()', 'public.refuse_delete_of_contract_with_evidence()', 'public.require_read_committed(text)',
  'public.set_updated_at()', 'public.validate_contract_creation_only()'])
export const F3_END_ACL = Object.freeze(['anon|postgres|EXECUTE|false', 'authenticated|postgres|EXECUTE|false',
  'postgres|postgres|EXECUTE|false', 'service_role|postgres|EXECUTE|false'])
export const GUARD_FUNCTIONS = Object.freeze(['checkpoint_unanchorable_guard', 'checkpoint_unanchorable_one_per_statement'])
export const READER_SCHEMAS = Object.freeze(['information_schema', 'pg_catalog', 'public', 'supabase_migrations'])
/** service_role's exact table privileges after T (runbook P2 "SELECT-only"; T[1] and v6 grant SELECT, the rest none). */
export const SERVICE_ROLE_TABLE_PRIVS = Object.freeze({
  signing_keys: ['SELECT'], checkpoints: ['SELECT'], checkpoint_anchors: ['SELECT'], checkpoint_unanchorable: ['SELECT'],
  checkpoint_recovery_pins: [], checkpoint_recovery_pin_revocations: [], checkpoint_signer_fence: [],
})
const CREDENTIAL_ENV = ['PGPASSWORD', 'PGPASSFILE', 'PGSERVICE', 'PGSERVICEFILE', 'SUPABASE_ACCESS_TOKEN', 'SUPABASE_DB_PASSWORD', 'DATABASE_URL']
const DB_CHILD_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TERM']
const HEX64 = /^[0-9a-f]{64}$/
const SHA40 = /^[0-9a-f]{40}$/
const VERSION14 = /^\d{14}$/
const MIGRATION_FILE = /^(\d{14})_[a-z0-9_]+\.sql$/
const sha256 = b => createHash('sha256').update(b).digest('hex')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v)
export const fail = label => { throw new R14Error(label) }
const ambiguous = label => { throw new R14Error(label, AMBIGUOUS) }

// ---- pure rules -------------------------------------------------------------------------------------------------
/**
 * R4: H must equal B followed by the first k entries of T (k = 0..N), exactly by version and order.
 * Returns { ok: true, k, pending } (pending = T[k+1..N] versions) or { ok: false, reason }.
 */
export function classifyHistory(history, base, t) {
  if (!Array.isArray(history) || !history.every(v => typeof v === 'string' && VERSION14.test(v))) return { ok: false, reason: 'history_malformed' }
  if (history.length < base.length) return { ok: false, reason: 'history_shorter_than_base' }
  for (let i = 0; i < base.length; i += 1) if (history[i] !== base[i]) return { ok: false, reason: 'history_not_base_prefix' }
  const rest = history.slice(base.length)
  if (rest.length > t.length) return { ok: false, reason: 'history_longer_than_base_plus_t' }
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] !== t[i]) return { ok: false, reason: t.includes(rest[i]) ? 'history_gap_or_disorder' : 'history_unknown_version' }
  }
  return { ok: true, k: rest.length, pending: t.slice(rest.length) }
}

/**
 * P1: a state-read result against the R4 rule. Every table created by T[1..k] must be present and EMPTY (a present,
 * non-empty checkpoint-family table is a stop before P2); every table first created later must be absent.
 */
export function classifyState(state, base, t) {
  if (!isPlain(state) || !isPlain(state.tables) || !Number.isSafeInteger(state.event_count) || !Number.isSafeInteger(state.deal_count)) {
    return { ok: false, reason: 'state_shape_invalid' }
  }
  const h = classifyHistory(state.history, base, t)
  if (!h.ok) return h
  for (const table of CHECKPOINT_TABLES) {
    const v = state.tables[table]
    const creator = t.indexOf(TABLE_CREATED_BY[table]) + 1 // 1-based position in T; 0 = not in T
    if (creator === 0) return { ok: false, reason: `table_creator_not_in_t:${table}` }
    const shouldExist = creator <= h.k
    if (shouldExist && v === 'absent') return { ok: false, reason: `table_missing_for_prefix:${table}` }
    if (!shouldExist && v !== 'absent') return { ok: false, reason: `table_present_before_prefix:${table}` }
    if (shouldExist && v !== 0) return { ok: false, reason: Number.isSafeInteger(v) ? `table_not_empty:${table}` : `table_count_invalid:${table}` }
  }
  return { ok: true, k: h.k, pending: h.pending, eventCount: state.event_count, dealCount: state.deal_count }
}

/**
 * Classify count transition between a prior snapshot and a newer snapshot (Kenji 2026-12-13 P2 exit-4 policy):
 *   - 'decreased' if either eventCount or dealCount fell (stop, exit 4);
 *   - 'increased' if neither fell and at least one rose (record before/after and continue);
 *   - 'unchanged' if both are equal;
 *   - 'unknown' if either snapshot is missing or non-integer.
 */
export function classifyCountDelta(before, after) {
  if (!isPlain(before) || !isPlain(after)
      || !Number.isSafeInteger(before.eventCount) || !Number.isSafeInteger(before.dealCount)
      || !Number.isSafeInteger(after.eventCount) || !Number.isSafeInteger(after.dealCount)) {
    return 'unknown'
  }
  if (after.eventCount < before.eventCount || after.dealCount < before.dealCount) return 'decreased'
  if (after.eventCount > before.eventCount || after.dealCount > before.dealCount) return 'increased'
  return 'unchanged'
}

/**
 * P2 readback verdict over the three post-apply reads. Returns { ok, failures, countsInvariant, countsDelta }.
 * `failures` lists every failed item (never short-circuits); counts are classified separately (Kenji 2026-12-13:
 * any decrease stops with exit 4; increase-only is recorded and continues).
 */
export function verifyP2({ state, reconcile, p2, p1Counts, preCounts = null, base, t, guardSha256 }) {
  const failures = []
  const f = label => failures.push(label)
  const s = classifyState(state, base, t)
  if (!s.ok) f(`state:${s.reason}`)
  else if (s.k !== t.length) f('state:prefix_not_terminal')
  if (!isPlain(reconcile)) f('reconcile:shape_invalid')
  else {
    if (!same(reconcile.history, [...base, ...t])) f('reconcile:history_not_b_plus_t')
    const o = reconcile.objects ?? {}
    for (const [k, v] of Object.entries(o.tables ?? {})) if (v !== true) f(`reconcile:table_absent:${k}`)
    if (Object.keys(o.tables ?? {}).length !== 7) f('reconcile:tables_incomplete')
    for (const [k, v] of Object.entries(o.functions ?? {})) if (v !== true) f(`reconcile:function:${k}`)
    if (Object.keys(o.functions ?? {}).length === 0) f('reconcile:functions_missing')
    const r = o.reader_role
    if (!isPlain(r) || r.exists !== true) f('reconcile:reader_absent')
    else {
      if (r.rolcanlogin !== false) f('reader:login_not_off')
      for (const k of ['rolbypassrls', 'rolsuper', 'rolcreaterole', 'rolcreatedb', 'rolreplication']) if (r[k] !== false) f(`reader:${k}`)
      if (r.outbound_memberships !== 0) f('reader:outbound_memberships')
      if (r.inbound_matches_pinned !== true) f('reader:inbound_not_pinned')
    }
    const st = reconcile.self_tests ?? {}
    const rls = st.rls_enabled ?? {}
    if (Object.keys(rls).length !== 7 || !Object.values(rls).every(v => v === true)) f('reconcile:rls_not_enabled')
    if (st.mark_rpc_absent !== true) f('reconcile:mark_rpc_present')
    const p = st.reader_effective_privileges
    if (!isPlain(p)) f('reconcile:reader_privileges_missing')
    else {
      for (const k of ['unexpected_table_privs', 'unexpected_public_fn_exec', 'unexpected_secdef_exec', 'unexpected_policies']) {
        if (p[k] !== 0) f(`reader:${k}`)
      }
      if (p.schema_usage_exact !== true || !same(p.schema_usage, [...READER_SCHEMAS])) f('reader:schema_usage')
    }
    for (const k of ['signing_keys', 'checkpoint_recovery_pins', 'checkpoint_recovery_pin_revocations', 'checkpoints', 'checkpoint_anchors',
      'checkpoint_unanchorable']) {
      if (!Array.isArray(reconcile[k]) || reconcile[k].length !== 0) f(`reconcile:not_empty:${k}`)
    }
    if (!isPlain(reconcile.fence) || reconcile.fence.generation !== 1 || reconcile.fence.state !== 'open') f('reconcile:fence_not_generation_1_open')
  }
  if (!isPlain(p2) || !isPlain(p2.f3_acls)) f('p2verify:shape_invalid')
  else {
    for (const fn of F3_FUNCTIONS) if (!same(p2.f3_acls[fn], [...F3_END_ACL])) f(`f3:${fn}`)
    if (Object.keys(p2.f3_acls).length !== F3_FUNCTIONS.length) f('f3:function_set')
    for (const g of GUARD_FUNCTIONS) {
      const want = guardSha256?.[g]
      if (!HEX64.test(want ?? '') || p2.guard_definitions_sha256?.[g] !== want) f(`v10:guard_definition:${g}`)
    }
    const sr = p2.service_role_table_privs
    if (!isPlain(sr) || Object.keys(sr).length !== Object.keys(SERVICE_ROLE_TABLE_PRIVS).length) f('service_role:evidence_missing')
    else for (const [t, want] of Object.entries(SERVICE_ROLE_TABLE_PRIVS)) if (!same(sr[t], want)) f(`service_role:${t}`)
    // Column-level grants (Codex round 2): table-level OR any column, for SELECT/INSERT/UPDATE/REFERENCES.
    const sc = p2.service_role_column_privs
    if (!isPlain(sc) || Object.keys(sc).length !== Object.keys(SERVICE_ROLE_TABLE_PRIVS).length) f('service_role:column_evidence_missing')
    else for (const [t, want] of Object.entries(SERVICE_ROLE_TABLE_PRIVS)) {
      if (!same(sc[t], want.filter(x => ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'].includes(x)))) f(`service_role:column:${t}`)
    }
  }
  const postCounts = s.ok ? { eventCount: s.eventCount, dealCount: s.dealCount } : null
  const vsP1 = classifyCountDelta(p1Counts, postCounts)
  const vsPre = preCounts ? classifyCountDelta(preCounts, postCounts) : 'unchanged'
  const countsDelta = (vsP1 === 'unknown' || vsPre === 'unknown') ? 'unknown'
    : (vsP1 === 'decreased' || vsPre === 'decreased') ? 'decreased'
      : (vsP1 === 'increased' || vsPre === 'increased') ? 'increased'
        : 'unchanged'
  const countsInvariant = countsDelta === 'unchanged'
  return { ok: failures.length === 0, failures, countsInvariant, countsDelta }
}

/** The migration directory split at T's first version: B (below) and the files from T_FIRST_VERSION on. */
export function splitMigrations(fileNames) {
  const names = [...fileNames].sort()
  if (!names.every(n => MIGRATION_FILE.test(n))) fail('migration_dir_unexpected_file')
  return { base: names.filter(n => n.slice(0, 14) < T_FIRST_VERSION), rest: names.filter(n => n.slice(0, 14) >= T_FIRST_VERSION) }
}

/**
 * The committed manifest's release section, validated for shape. Every release artifact path is repo-relative and maps
 * to a SHA-256; the T list, count, terminal version, base prefix and guard digests are present.
 */
export function parseManifest(text) {
  let m
  try { m = JSON.parse(text) } catch { fail('manifest_not_json') }
  if (!isPlain(m) || m.status !== MANIFEST_STATUS_FROZEN || !isPlain(m.release)) fail('manifest_not_frozen')
  const r = m.release
  const t = r.migrations_T_ordered
  if (!Array.isArray(t) || t.length === 0 || !t.every(n => MIGRATION_FILE.test(n)) || r.migrations_T_count !== t.length) fail('manifest_t_invalid')
  if (r.terminal_migration_version !== t[t.length - 1].slice(0, 14)) fail('manifest_terminal_invalid')
  const b = r.migrations_base_prefix
  if (!isPlain(b) || !MIGRATION_FILE.test(b.terminal_base_file ?? '') || !Number.isSafeInteger(b.expected_count)) fail('manifest_base_invalid')
  if (typeof r.supabase_cli_version !== 'string' || !/^\d+\.\d+\.\d+$/.test(r.supabase_cli_version)) fail('manifest_cli_invalid')
  const a = r.artifact_sha256
  if (!isPlain(a) || Object.keys(a).length === 0) fail('manifest_artifacts_invalid')
  for (const [p, h] of Object.entries(a)) {
    if (path.isAbsolute(p) || path.normalize(p) !== p || p.startsWith('..') || !HEX64.test(h)) fail('manifest_artifacts_invalid')
  }
  for (const n of t) if (!Object.hasOwn(a, `${MIGRATIONS_DIR}/${n}`)) fail('manifest_t_not_artifact')
  const g = r.v10_guard_definition_sha256
  if (!isPlain(g) || !GUARD_FUNCTIONS.every(k => HEX64.test(g[k] ?? '')) || Object.keys(g).length !== GUARD_FUNCTIONS.length) fail('manifest_guard_digests_invalid')
  return Object.freeze({ release: r, t: Object.freeze([...t]), versionsT: Object.freeze(t.map(n => n.slice(0, 14))) })
}

// ---- context and guarded execution ------------------------------------------------------------------------------
/** A production-only context. `run` is the injectable spawnSync stand-in; `readFile`/`listDir` are test seams. */
export function makeContext({ run = defaultRun, runDir, env = process.env, repo = REPO_ROOT, caSha256 = CA_SHA256,
  readFile = p => readFileSync(p), listDir = p => readdirSync(p), lstat = p => lstatSync(p), writeFile = writeFileSync,
  realpath = p => realpathSync(p), mkdir = (p, o) => mkdirSync(p, o) } = {}) {
  return { target: PROD, run, runDir, env, repo, caSha256, readFile, listDir, lstat, writeFile, realpath, mkdir }
}

const SUPABASE_VERSION_ARGS = ['--version']
function exec(ctx, cmd, args, { env = {}, allowFail = false, minimalEnv = false } = {}) {
  if (!(cmd === 'supabase' && same(args, SUPABASE_VERSION_ARGS))) guardCommand(ctx.target, cmd, args)
  const base = minimalEnv ? Object.fromEntries(DB_CHILD_ENV.filter(k => ctx.env[k] !== undefined).map(k => [k, ctx.env[k]])) : { ...ctx.env }
  const childEnv = { ...base, ...env }
  for (const k of CREDENTIAL_ENV) if (!(k in env)) delete childEnv[k]
  const r = ctx.run(cmd, args, { env: childEnv, cwd: ctx.repo })
  if (!allowFail && r.status !== 0) fail(`command_failed:${cmd} ${args.slice(0, 2).join(' ')}`)
  return r
}

/** Read the owner password inside one call (1Password, Kenji's session) and hand it only to `fn`'s child env. */
function withPassword(ctx, fn) {
  const r = exec(ctx, 'op', ['read', ctx.target.passwordRef], { allowFail: true })
  const pw = r.status === 0 ? r.stdout.replace(/\r?\n$/, '') : ''
  if (!pw) fail('credential_unavailable')
  return fn({ PGPASSWORD: pw })
}

function assertRunDir(ctx) {
  const d = ctx.runDir
  if (!d || !path.isAbsolute(d)) fail('run_dir_required')
  let st
  try { st = ctx.lstat(d) } catch { fail('run_dir_missing') }
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700) fail('run_dir_not_private_0700')
  // Canonical containment (finding 3): no symlink anywhere in the path, and the real path is outside the real repo.
  let real, repoReal
  try { real = ctx.realpath(d); repoReal = ctx.realpath(ctx.repo) } catch { fail('run_dir_unresolvable') }
  if (real !== path.resolve(d)) fail('run_dir_not_canonical')
  if (real === repoReal || real.startsWith(repoReal + path.sep)) fail('run_dir_inside_repo')
  return d
}

/** Save evidence once (O_EXCL, 0600) and return its path and digest. */
export function save(ctx, name, text) {
  if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(name)) fail('bad_label')
  const p = path.join(assertRunDir(ctx), name)
  try { ctx.writeFile(p, text, { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL }) } catch (e) {
    fail(e?.code === 'EEXIST' ? `already_recorded:${name}` : `write_failed:${name}`)
  }
  return { file: p, sha256: sha256(Buffer.from(text)) }
}

const caPath = env => path.join(env.HOME ?? '', '.b5', 'supabase-prod-ca.crt')
function checkCa(ctx) {
  let buf
  try { buf = ctx.readFile(caPath(ctx.env)) } catch { fail('ca_missing') }
  if (sha256(buf) !== ctx.caSha256) fail('ca_sha256_mismatch')
  return caPath(ctx.env)
}
const dbHost = () => `db.${PROD.ref}.supabase.co`
const connInfo = ca => `host=${dbHost()} port=5432 dbname=postgres user=postgres sslmode=verify-full sslrootcert=${ca} connect_timeout=10`
const pushUrl = ca => `postgresql://postgres@${dbHost()}:5432/postgres?sslmode=verify-full`
  + `&sslrootcert=${encodeURIComponent(ca)}&options=${encodeURIComponent('-c lock_timeout=5s -c statement_timeout=120s')}`

/** One read-only psql run of a pinned SQL file whose digest the release check verified; returns trimmed stdout. */
function psqlReadOnly(ctx, release, rel, vars = []) {
  const want = release.release.artifact_sha256[rel]
  if (!HEX64.test(want ?? '')) fail(`sql_not_release_artifact:${rel}`)
  const file = path.join(ctx.repo, rel)
  if (sha256(ctx.readFile(file)) !== want) fail(`sql_changed:${rel}`)
  const ca = checkCa(ctx)
  const r = withPassword(ctx, pw => exec(ctx, 'psql', ['-X', '-w', '-v', 'ON_ERROR_STOP=1', ...vars, '-At', connInfo(ca), '-f', file],
    { env: { ...pw, PGOPTIONS: '-c default_transaction_read_only=on' }, allowFail: true, minimalEnv: true }))
  if (r.status !== 0) fail(`sql_error:${rel}`)
  return r.stdout.trim()
}
const readJson = (ctx, release, rel, vars) => {
  const out = psqlReadOnly(ctx, release, rel, vars)
  try { return { text: out, json: JSON.parse(out) } } catch { return fail(`sql_output_not_json:${rel}`) }
}

// ---- R1/R3 release-only check -----------------------------------------------------------------------------------
/**
 * HEAD = the quoted PIN_REL; clean supabase/, scripts/, ops/; the committed manifest equal to the quoted digest and
 * FROZEN; the pinned CLI version; every artifact re-hashed equal; the migration directory exactly B then T.
 */
export function releaseCheck(ctx, { pin, manifestSha256 }) {
  if (!SHA40.test(pin ?? '')) fail('pin_required')
  if (!HEX64.test(manifestSha256 ?? '')) fail('manifest_sha256_required')
  const head = exec(ctx, 'git', ['rev-parse', 'HEAD']).stdout.trim()
  if (head !== pin) fail('head_is_not_pin')
  const st = exec(ctx, 'git', ['status', '--porcelain', '--untracked-files=all', '--', 'supabase/', 'scripts/', 'ops/'])
  if (st.stdout.trim()) fail('tree_not_clean')
  // Finding 1: every pinned byte is read from the commit itself, and the working tree must hold the same bytes.
  const committed = rel => {
    const r = exec(ctx, 'git', ['show', `${pin}:${rel}`], { allowFail: true })
    if (r.status !== 0) fail(`not_committed_at_pin:${rel}`)
    return Buffer.from(r.stdout, 'utf8')
  }
  const working = rel => { try { return ctx.readFile(path.join(ctx.repo, rel)) } catch { return fail(`artifact_missing:${rel}`) } }
  const text = committed(MANIFEST_PATH)
  if (sha256(text) !== manifestSha256) fail('manifest_sha256_mismatch')
  if (sha256(working(MANIFEST_PATH)) !== manifestSha256) fail('manifest_working_tree_differs')
  const m = parseManifest(text.toString('utf8'))
  const cli = exec(ctx, 'supabase', SUPABASE_VERSION_ARGS, { allowFail: true })
  if (cli.status !== 0 || cli.stdout.trim() !== m.release.supabase_cli_version) fail('cli_version_not_pinned')
  for (const [rel, want] of Object.entries(m.release.artifact_sha256)) {
    if (sha256(committed(rel)) !== want) fail(`artifact_changed_at_pin:${rel}`)
    if (sha256(working(rel)) !== want) fail(`artifact_changed:${rel}`)
  }
  const tree = exec(ctx, 'git', ['ls-tree', '--name-only', pin, `${MIGRATIONS_DIR}/`]).stdout.split('\n').filter(Boolean).map(p => path.basename(p))
  const listed = [...ctx.listDir(path.join(ctx.repo, MIGRATIONS_DIR))].sort()
  if (!same([...tree].sort(), listed)) fail('migration_dir_differs_from_pin')
  const { base, rest } = splitMigrations(tree)
  if (!same(rest, [...m.t])) fail('migration_dir_not_b_plus_t')
  const b = m.release.migrations_base_prefix
  if (base.length !== b.expected_count || base[base.length - 1] !== b.terminal_base_file) fail('migration_base_prefix_mismatch')
  return Object.freeze({ ...m, base: Object.freeze(base.map(n => n.slice(0, 14))), baseFiles: Object.freeze(base), pin, manifestSha256, committed })
}

/**
 * Finding 1: the private push workdir. Every migration file (B and T) is written from the commit into
 * <runDir>/<tag>-workdir/supabase/migrations (0700 dirs, 0400 files, exclusive create), so both CLI calls read the
 * pinned bytes and never the mutable repository. `recheck` re-lists the directory and re-hashes every file against the
 * committed bytes; `migrate` calls it inside the credential callback, immediately before each CLI call.
 */
export function materializeWorkdir(ctx, rel, tag) {
  const root = path.join(assertRunDir(ctx), `${tag}-workdir`)
  const dir = path.join(root, MIGRATIONS_DIR)
  try { ctx.mkdir(root, { mode: 0o700 }); ctx.mkdir(path.join(root, 'supabase'), { mode: 0o700 }); ctx.mkdir(dir, { mode: 0o700 }) } catch { fail('workdir_create_failed') }
  const want = new Map()
  for (const n of [...rel.baseFiles, ...rel.t]) {
    const bytes = rel.committed(`${MIGRATIONS_DIR}/${n}`)
    want.set(n, sha256(bytes))
    try { ctx.writeFile(path.join(dir, n), bytes, { mode: 0o400, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL }) } catch (e) {
      if (e instanceof R14Error) throw e
      fail('workdir_write_failed')
    }
  }
  for (const n of rel.t) if (want.get(n) !== rel.release.artifact_sha256[`${MIGRATIONS_DIR}/${n}`]) fail('workdir_changed')
  /** Every B and T file, by listing and by the committed bytes' digest (Codex round 2). */
  const recheck = () => {
    let names
    try { names = [...ctx.listDir(dir)].sort() } catch { fail('workdir_changed') }
    if (!same(names, [...want.keys()].sort())) fail('workdir_changed')
    for (const [n, h] of want) {
      let b
      try { b = ctx.readFile(path.join(dir, n)) } catch { fail('workdir_changed') }
      if (sha256(b) !== h) fail('workdir_changed')
    }
  }
  recheck()
  return { root, recheck }
}

// ---- operations -------------------------------------------------------------------------------------------------
/** P1: state-read.sql, classified by R4 and the table-presence rule; saved as D-P1. */
export function stateRead(ctx, { pin, manifestSha256, label = 'd-p1' }) {
  const rel = releaseCheck(ctx, { pin, manifestSha256 })
  const { text, json } = readJson(ctx, rel, SQL.stateRead)
  const saved = save(ctx, `${label}-state-read.json`, `${text}\n`)
  const c = classifyState(json, rel.base, rel.versionsT)
  if (!c.ok) fail(`p1_stop:${c.reason}`)
  return { ok: true, k: c.k, pending: c.pending.length, event_count: c.eventCount, deal_count: c.dealCount, file: saved.file, sha256: saved.sha256 }
}

/** R5: the raw functions list through fnObserve; sign-checkpoint must be absent at P1 unless separately approved. */
export function functionsRead(ctx, { label = 'd-p1', expect = 'absent' }) {
  const r = exec(ctx, 'supabase', ['functions', 'list', '--project-ref', PROD.ref, '-o', 'json'])
  const saved = save(ctx, `${label}-functions.json`, r.stdout)
  let obs
  try { obs = fnObserve(r.stdout, 'sign-checkpoint') } catch { fail('functions_list_unreadable') }
  const present = obs?.state !== 'absent'
  if (expect === 'absent' && present) fail('r5_stop:sign_checkpoint_present')
  return { ok: true, sign_checkpoint: present ? 'present' : 'absent', file: saved.file, sha256: saved.sha256 }
}

/** P1: no TF_CHECKPOINT_* secret name at Edge scope (repository and organisation scope are read by Kenji in the UI). */
export function edgeSecretsRead(ctx, { label = 'd-p1', expect = [] }) {
  const r = exec(ctx, 'supabase', ['secrets', 'list', '--project-ref', PROD.ref, '-o', 'json'])
  let rows
  try { rows = JSON.parse(r.stdout) } catch { fail('secrets_list_not_json') }
  if (!Array.isArray(rows) || rows.some(s => typeof s?.name !== 'string')) fail('secrets_list_malformed')
  const names = rows.map(s => s.name).filter(n => n.startsWith('TF_CHECKPOINT_')).sort()
  const saved = save(ctx, `${label}-tf-checkpoint-secrets.txt`, `${names.join('\n')}\n`)
  if (!same(names, [...expect].sort())) fail('tf_checkpoint_secrets_unexpected')
  return { ok: true, names: names.length, file: saved.file }
}

/** R6: reconcile.sql saved; the operator compares expected vs observed and stops. */
export function reconcile(ctx, { pin, manifestSha256, label }) {
  if (!label) fail('label_required')
  const rel = releaseCheck(ctx, { pin, manifestSha256 })
  const { text } = readJson(ctx, rel, SQL.reconcile)
  const saved = save(ctx, `${label}-reconcile.json`, `${text}\n`)
  return { ok: true, file: saved.file, sha256: saved.sha256 }
}

/** R7: prod-events-schema.sql must print exactly one JSON row with verdict PASS. */
export function assertR7(ctx, { pin, manifestSha256, signerTimezone, label }) {
  if (!label) fail('label_required')
  if (typeof signerTimezone !== 'string' || !/^[A-Za-z0-9_+\-/]{1,64}$/.test(signerTimezone)) fail('signer_timezone_required')
  const rel = releaseCheck(ctx, { pin, manifestSha256 })
  const { text, json } = readJson(ctx, rel, SQL.eventsSchema, ['-v', `signer_timezone=${signerTimezone}`])
  const saved = save(ctx, `${label}-r7.json`, `${text}\n`)
  if (!isPlain(json) || json.verdict !== 'PASS') fail('r7_not_pass')
  return { ok: true, verdict: 'PASS', file: saved.file, sha256: saved.sha256 }
}

/** Read a saved D-P1 state read by its recorded digest; returns its counts. */
export function readP1(ctx, file, expectSha256) {
  if (!HEX64.test(expectSha256 ?? '')) fail('p1_sha256_required')
  let buf
  try { buf = ctx.readFile(file) } catch { fail('p1_unreadable') }
  if (sha256(buf) !== expectSha256) fail('p1_sha256_mismatch')
  let s
  try { s = JSON.parse(buf.toString('utf8')) } catch { fail('p1_malformed') }
  if (!Number.isSafeInteger(s?.event_count) || !Number.isSafeInteger(s?.deal_count)) fail('p1_malformed')
  return { eventCount: s.event_count, dealCount: s.deal_count }
}

/**
 * P2. Without `apply`: the release check, a fresh R4 classification and a dry run listing exactly T[k+1..N].
 * With `apply`: the same, then `db push --yes`, then the readback verdict (verifyP2). From the push on, any failure
 * is AMBIGUOUS (exit 3): reconcile, never retry.
 */
export function migrate(ctx, { pin, manifestSha256, apply = false, p1File, p1Sha256 }) {
  const p1Counts = apply ? readP1(ctx, p1File, p1Sha256) : null
  const rel = releaseCheck(ctx, { pin, manifestSha256 })
  const tag = apply ? 'p2-apply' : 'p2-dryrun'
  const pre = readJson(ctx, rel, SQL.stateRead)
  save(ctx, `${tag}-pre-state-read.json`, `${pre.text}\n`)
  const c = classifyState(pre.json, rel.base, rel.versionsT)
  if (!c.ok) fail(`r4_stop:${c.reason}`)
  if (c.k > 0 && apply) fail('partial_prefix_needs_r6_and_new_approval')
  const preCounts = { eventCount: c.eventCount, dealCount: c.dealCount }
  if (apply) {
    const preDelta = classifyCountDelta(p1Counts, preCounts)
    if (preDelta === 'decreased' || preDelta === 'unknown') {
      throw new R14Error('event_or_deal_counts_decreased_before_apply', COUNTS_CHANGED)
    }
  }
  const wantPending = rel.t.slice(c.k)
  if (wantPending.length === 0) fail('nothing_pending')
  const ca = checkCa(ctx)
  const url = pushUrl(ca)
  const wd = materializeWorkdir(ctx, rel, tag)
  const dry = withPassword(ctx, pw => { wd.recheck(); return exec(ctx, 'supabase', ['db', 'push', '--workdir', wd.root, '--db-url', url, '--dry-run'],
    { env: pw, allowFail: true, minimalEnv: true }) })
  save(ctx, `${tag}-dryrun.stdout.txt`, dry.stdout)
  save(ctx, `${tag}-dryrun.stderr.txt`, dry.stderr ?? '')
  if (dry.status !== 0) fail('dry_run_failed')
  if (!same(dryRunList(dry.stdout, dry.stderr), wantPending)) fail('dry_run_list_mismatch')
  if (!apply) return { ok: true, mode: 'dry-run', k: c.k, pending: wantPending.length }

  // The final recheck runs inside the credential callback, after the (possibly blocking) password read and immediately
  // before the push. A refusal there, or a failed credential read, is a known state: nothing was dispatched.
  let push
  let dispatched = false
  try {
    push = withPassword(ctx, pw => {
      wd.recheck()
      dispatched = true // from here on a write may have happened
      return exec(ctx, 'supabase', ['db', 'push', '--workdir', wd.root, '--db-url', url, '--yes'], { env: pw, allowFail: true, minimalEnv: true })
    })
  } catch (e) {
    if (!dispatched) throw e
    return ambiguous(`apply_outcome_unknown:${e.label ?? 'error'}`)
  }
  try { save(ctx, `${tag}.stdout.txt`, push.stdout) } catch { /* evidence only */ }
  try { save(ctx, `${tag}.stderr.txt`, push.stderr ?? '') } catch { /* evidence only */ }
  let post
  try {
    const state = readJson(ctx, rel, SQL.stateRead)
    const rec = readJson(ctx, rel, SQL.reconcile)
    const p2 = readJson(ctx, rel, SQL.p2Verify)
    save(ctx, `${tag}-post-state-read.json`, `${state.text}\n`)
    save(ctx, `${tag}-post-reconcile.json`, `${rec.text}\n`)
    save(ctx, `${tag}-post-p2-verify.json`, `${p2.text}\n`)
    post = verifyP2({ state: state.json, reconcile: rec.json, p2: p2.json, p1Counts, preCounts, base: rel.base, t: rel.versionsT,
      guardSha256: rel.release.v10_guard_definition_sha256 })
    const countsRecord = {
      status: post.countsDelta,
      p1: p1Counts,
      pre: preCounts,
      post: { eventCount: state.json.event_count, dealCount: state.json.deal_count },
    }
    save(ctx, `${tag}-counts.json`, `${JSON.stringify(countsRecord, null, 2)}\n`)
    post.countsRecord = countsRecord
  } catch (e) { return ambiguous(`${push.status === 0 ? 'postapply' : 'apply_failed'}_unverified:${e.label ?? 'error'}`) }
  if (!post.ok) return ambiguous(`postapply_failed:${post.failures.slice(0, 5).join(',')}`)
  if (push.status !== 0) return ambiguous('apply_reported_failure_but_postapply_passes')
  if (post.countsDelta === 'decreased' || post.countsDelta === 'unknown') {
    throw new R14Error('verified_but_event_or_deal_counts_decreased_since_p1', COUNTS_CHANGED)
  }
  return {
    ok: true, mode: 'apply', k: rel.t.length, applied: wantPending.length,
    counts: post.countsRecord,
    next: 'assert-r7 now (runbook P2), before P3 or any deploy',
  }
}

// ---- CLI --------------------------------------------------------------------------------------------------------
export function parseArgs(argv, allowed) {
  const [op, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]
    if (!k?.startsWith('--') || !allowed.includes(k.slice(2)) || rest[i + 1] === undefined || Object.hasOwn(opts, k.slice(2))) fail(`bad_argument:${k ?? ''}`)
    opts[k.slice(2)] = rest[i + 1]
  }
  return { op, opts }
}

export const operations = Object.freeze({
  'release-check': (ctx, o) => { const r = releaseCheck(ctx, { pin: o.pin, manifestSha256: o['manifest-sha256'] }); return { ok: true, t: r.t.length, base: r.base.length } },
  'state-read': (ctx, o) => stateRead(ctx, { pin: o.pin, manifestSha256: o['manifest-sha256'], label: o.label }),
  'functions-read': (ctx, o) => functionsRead(ctx, { label: o.label, expect: o.expect ?? 'absent' }),
  'edge-secrets-read': (ctx, o) => edgeSecretsRead(ctx, { label: o.label }),
  reconcile: (ctx, o) => reconcile(ctx, { pin: o.pin, manifestSha256: o['manifest-sha256'], label: o.label }),
  'assert-r7': (ctx, o) => assertR7(ctx, { pin: o.pin, manifestSha256: o['manifest-sha256'], signerTimezone: o['signer-timezone'], label: o.label }),
  migrate: (ctx, o) => migrate(ctx, { pin: o.pin, manifestSha256: o['manifest-sha256'] }),
  apply: (ctx, o) => migrate(ctx, { pin: o.pin, manifestSha256: o['manifest-sha256'], apply: true, p1File: o.p1, p1Sha256: o['p1-sha256'] }),
})
const ALLOWED = ['run-dir', 'pin', 'manifest-sha256', 'label', 'expect', 'signer-timezone', 'p1', 'p1-sha256']

/** One operation; one JSON line out; exit code by outcome. */
export function main({ argv = process.argv.slice(2), env = process.env, run = defaultRun, exit = c => process.exit(c), out = s => console.log(s), ctxOverrides = {} } = {}) {
  try {
    refuseForeignTarget(PROD, argv, env)
    const { op, opts } = parseArgs(argv, ALLOWED)
    const handler = operations[op]
    if (!handler) fail(`unknown_operation:${op ?? ''}`)
    const ctx = makeContext({ run, runDir: opts['run-dir'], env, ...ctxOverrides })
    const result = handler(ctx, opts)
    out(JSON.stringify({ target: PROD.name, op, ...result }))
    exit(0)
  } catch (e) {
    const label = e instanceof R14Error ? e.label : 'unexpected_error'
    const code = e instanceof R14Error ? e.exitCode : 1
    out(JSON.stringify({ target: PROD.name, ok: false, error: label, ambiguous: code === AMBIGUOUS }))
    exit(code)
  }
}

// ---- shared with the P4 registration tools (scripts/prod-setup-keys.mjs, scripts/prod-pin-incident.mjs) ---------
/** The same guarded execution, owner-password scoping, CA pin and connection string the operations above use. */
export const execGuarded = exec
export const withOwnerPassword = withPassword
export const checkProdCa = checkCa
export const prodConnInfo = connInfo
