// Row 14 (Phase 2 production release) wrappers: the shared, target-bound core.
// Runbook: .ada/r14-prod-runbook.md. Entry points: prod-release.mjs (production
// only) and e2e-rehearsal.mjs (E2E only). Nothing here runs a command without
// guardCommand() approving it for the context's one target.
//
// FAIL CLOSED
//   * Every child process's exit status is checked; a producer that fails is a
//     failure, never "no output".
//   * Exit codes: 0 done and verified; 1 refused or failed with a KNOWN state;
//     3 AMBIGUOUS: the hosted state is not known (reconcile read-only, escalate).
//   * Output is labels, ids and non-secret digests only.
// CREDENTIALS
//   * The DB password is read with `op read` inside the one command that needs
//     it, passed only as PGPASSWORD in that child's environment, and dropped.
//     It is never an argument, never printed, never written.

import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { constants, existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const SQL_DIR = path.join(REPO_ROOT, 'scripts', 'r14', 'sql')

export const PROD = Object.freeze({
  name: 'production', ref: 'fqgpzhwvvfsxswlnbbgg',
  passwordRef: 'op://Private/Supabase_Kenji/trustflow password DB',
})
export const E2E = Object.freeze({
  name: 'e2e', ref: 'yqjtawffpesplqyurlpj',
  passwordRef: 'op://Private/Supabase_Kenji/trustflow e2e password DB',
})
const other = target => (target.ref === PROD.ref ? E2E : PROD)

/**
 * Per route, the commit whose `<fn>/` + `_shared/` tree built production's B0
 * artifact (T416):
 *   - validate-invite-token and reissue-guest-access still run the Task 36
 *     artifacts built from 4b571bf (Row 9 P3 left them untouched);
 *   - guest-contract-events and log-event run the Row 9 P3 artifacts built from
 *     a8501f9, whose functions tree equals 724d75a.
 * A rollback must reproduce B0's ezbr exactly; there is no weaker criterion.
 */
export const ROLLBACK_SOURCES = Object.freeze({
  'guest-contract-events': '724d75abde5a53eb60e4193422d03d783ea1b5cc',
  'validate-invite-token': '4b571bf709c2809f4d3b3e5c5d448f28c0ce6200',
  'reissue-guest-access': '4b571bf709c2809f4d3b3e5c5d448f28c0ce6200',
  'log-event': '724d75abde5a53eb60e4193422d03d783ea1b5cc',
})
export const CA_SHA256 = '700723581420dd1ac98fd7e9ac529f0ef210eadcaf87fc868a3ad7d114c2f3b7'
export const APPROVED_APP = 'https://project-trustflow.vercel.app'
/** The release repository; fetch and push go to this URL literally, never via a remote name. */
export const APPROVED_REMOTE = 'https://github.com/ken2san/trustflow.git'
export const SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'smoke-production.mjs')
export const SMOKE_PRELOAD = path.join(REPO_ROOT, 'scripts', 'r14', 'smokePinPreload.mjs')
/** The reviewed request-time pin; a changed preload is refused before smoke starts. */
export const SMOKE_PRELOAD_SHA256 = '426dd6659010f295c513f596e729494c6f2fcf45f198a1666785cf2f8b251094'
/** What `privs.sql` must list (schema.name), each exactly once: 7 public, 14 private. */
export const PRIVS_FUNCTIONS = Object.freeze([
  ...['accept_invitation_delegated', 'append_delegated_counterpart_event', 'authorize_delegated_counterpart_append', 'counterpart_accept_receipt',
    'lookup_guest_contract_by_token', 'read_delegated_counterpart_deal', 'reissue_guest_access'].map(n => `public.${n}`),
  ...['agreement_snapshot_v1', 'counterpart_accept_precheck', 'counterpart_read_payload', 'normalized_email', 'resolve_counterpart_accept_grant',
    'resolve_counterpart_append_grant', 'resolve_counterpart_read_grant', 'sha256_stable', 'shown_terms_v2', 'shown_terms_v2_from_snapshot',
    'stable_stringify', 'v5_counterpart_reserved_fields_status', 'v5_counterpart_role_permits', 'valid_counterparty_name'].map(n => `private.${n}`),
].sort())
/** Production's Edge Functions before Row 14 (R14-1 asserts exactly these). */
export const B0_SLUGS = Object.freeze(['delegated-owner-read', 'guest-contract-events', 'log-event',
  'manage-entry-agent-credential', 'reissue-guest-access', 'validate-invite-token'])
/** The only environment a database child (psql, supabase db push) receives besides PGPASSWORD/PGOPTIONS. */
const DB_CHILD_ENV = Object.freeze(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR'])
// The smoke child gets the same minimal set: no NODE_OPTIONS or other NODE_*
// startup input can load another module or displace the pinned preload.
export const MIGRATIONS = Object.freeze([
  '20261209120000_counterpart_accept_canonical.sql',
  '20261209130000_counterpart_delegated_accept.sql',
  '20261211120000_delegated_counterpart_read.sql',
  '20261211130000_delegated_counterpart_append.sql',
  '20261211140000_row12_reissue_and_guest_lookup.sql',
])
export const TARGET_FUNCTIONS = Object.freeze(['guest-contract-events', 'validate-invite-token', 'delegated-counterpart-read',
  'delegated-counterpart-accept', 'reissue-guest-access', 'log-event'])
/** Existing production routes that ROLLBACK may restore (the 2 new routes roll back by their flags). */
export const ROLLBACK_FUNCTIONS = Object.freeze(Object.keys(ROLLBACK_SOURCES))
/** Reviewed assertion SQL, pinned; a changed file is refused. */
export const SQL_FILES = Object.freeze({
  'baseline.sql': 'e4ead4162ec9b444e182bd5c6208734ef55822e8f3fa9a3114576911fa115659',
  'postapply.sql': '80355abf48406b01cf060d01dbff19df7e2122a14a256f21e434542be8973b6b',
  'privs.sql': 'cd76fcfc73f8733b98bfae8db8b7d0709603e743e4c874a3fe80bb867229daca',
  'quiet.sql': '5fc90abaff277b57ab8647890cb40f253cf04814caf596234077e03d98213aaa',
  'record.sql': 'c7ee33b76cf0a6c9718cc48138e4612fb7deeb014cafc278e9cd6599285ea08e',
  'url-proof.sql': '205f04d5c23e56c9e81a8cf7ffca4f2a8692fbd7f268253dd04f9464f1ff288c',
})
/** Assertions that print one PASS line; queries whose output is saved. */
const ASSERTIONS = new Set(['baseline.sql', 'postapply.sql', 'quiet.sql'])
const QUERIES = new Set(['privs.sql', 'record.sql'])
const SECRET_LIKE = Object.freeze([/sb_secret_[A-Za-z0-9]/g, /eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, /SUPABASE_SERVICE_ROLE_KEY\s*=/g])
/** Variables that would put a credential in scope outside the one command. */
const CREDENTIAL_ENV = ['PGPASSWORD', 'SUPABASE_DB_PASSWORD', 'PGPASSFILE', 'DATABASE_URL', 'SUPABASE_DB_URL']
export const AMBIGUOUS = 3

export class R14Error extends Error {
  constructor(label, exitCode = 1) { super(label); this.label = label; this.exitCode = exitCode }
}
const fail = label => { throw new R14Error(label) }
const ambiguous = label => { throw new R14Error(label, AMBIGUOUS) }

/** spawnSync with captured output; never a shell. */
export function defaultRun(cmd, args, { env, cwd = REPO_ROOT, stdio = 'pipe' } = {}) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', stdio, maxBuffer: 256 * 1024 * 1024, timeout: 15 * 60_000 })
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

/**
 * Refuse before anything runs: the other project's ref anywhere in argv or the
 * environment, `--linked`, or a credential already in the environment.
 */
export function refuseForeignTarget(target, argv, env) {
  const foreign = other(target).ref
  if (argv.some(a => String(a).includes(foreign))) fail(`refused:${other(target).name}_ref_in_arguments`)
  if (Object.values(env).some(v => typeof v === 'string' && v.includes(foreign))) fail(`refused:${other(target).name}_ref_in_environment`)
  if (argv.includes('--linked')) fail('refused:linked')
  const held = CREDENTIAL_ENV.filter(k => env[k] !== undefined)
  if (held.length) fail(`refused:credential_in_environment:${held.join(',')}`)
}

const dbHost = target => `db.${target.ref}.supabase.co`
const caPath = env => path.join(env.HOME ?? '', '.b5', 'supabase-prod-ca.crt')

/** Every command this module runs, checked against the context's one target. */
export function guardCommand(target, cmd, args) {
  const foreign = other(target).ref
  if (args.some(a => String(a).includes(foreign))) fail(`guard:foreign_ref:${cmd}`)
  if (cmd === 'supabase') {
    if (args.includes('--linked')) fail('guard:linked')
    const sub = args.slice(0, 2).join(' ')
    if (['functions list', 'functions deploy', 'secrets list'].includes(sub)) {
      const i = args.indexOf('--project-ref')
      if (i < 0 || args[i + 1] !== target.ref) fail(`guard:project_ref:${sub}`)
    } else if (sub === 'db push') {
      const i = args.indexOf('--db-url')
      let host = null
      try { host = new URL(args[i + 1]).hostname } catch { /* checked below */ }
      if (i < 0 || host !== dbHost(target)) fail('guard:db_url')
    } else fail(`guard:supabase_subcommand:${sub}`)
  } else if (cmd === 'psql') {
    const conn = args.find(a => a.startsWith('host=') || a.startsWith('postgresql://'))
    const host = conn?.startsWith('host=') ? /^host=(\S+)/.exec(conn)[1] : (() => { try { return new URL(conn).hostname } catch { return null } })()
    if (host !== dbHost(target)) fail('guard:psql_host')
  } else if (cmd === 'git') {
    if (args.includes('--force') || args.includes('-f') || args.some(a => a.startsWith('+') || a.startsWith('--force'))) fail('guard:force')
    if (['fetch', 'push', 'ls-remote'].includes(args[0]) && args[1] !== APPROVED_REMOTE) fail(`guard:git_destination:${args[0]}`)
  } else if (cmd === 'node') {
    if (!same(args, ['--import', SMOKE_PRELOAD, SMOKE_SCRIPT])) fail('guard:node_invocation')
  } else if (cmd !== 'op') fail(`guard:command:${cmd}`)
}

/**
 * A context binds one target, the runner, the run dir and the environment.
 * `run` is injectable so every path is testable offline.
 */
export function makeContext({ target, run = defaultRun, runDir, env = process.env, repo = REPO_ROOT, out = s => console.log(s), caSha256 = CA_SHA256,
  smokePreloadSha256 = SMOKE_PRELOAD_SHA256 }) {
  if (target !== PROD && target !== E2E) fail('no_target')
  return { target, run, runDir, env, repo, out, caSha256, smokePreloadSha256 }
}

/** Run one guarded command; a non-zero exit is a failure unless the caller handles it. */
function exec(ctx, cmd, args, { env = {}, allowFail = false, stdio, minimalEnv = false } = {}) {
  guardCommand(ctx.target, cmd, args)
  const base = minimalEnv ? Object.fromEntries(DB_CHILD_ENV.filter(k => ctx.env[k] !== undefined).map(k => [k, ctx.env[k]])) : { ...ctx.env }
  const childEnv = { ...base, ...env }
  for (const k of CREDENTIAL_ENV) if (!(k in env)) delete childEnv[k]
  const r = ctx.run(cmd, args, { env: childEnv, cwd: ctx.repo, stdio })
  if (!allowFail && r.status !== 0) fail(`command_failed:${cmd} ${args.slice(0, 2).join(' ')}`)
  return r
}

/** Read the DB password inside one call and hand it only to `fn`'s child env. */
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
  try { st = lstatSync(d) } catch { fail('run_dir_missing') }
  if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o777) !== 0o700) fail('run_dir_not_private_0700')
  if (path.resolve(d).startsWith(ctx.repo + path.sep)) fail('run_dir_inside_repo')
  return d
}

function save(ctx, name, text) {
  if (!/^[a-z0-9][a-z0-9._-]{0,80}$/.test(name)) fail('bad_label')
  const p = path.join(assertRunDir(ctx), name)
  try {
    writeFileSync(p, text, { mode: 0o600, flag: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL })
  } catch (e) {
    fail(e?.code === 'EEXIST' ? `already_recorded:${name}` : `write_failed:${name}`)
  }
  return p
}

const sha256 = buf => createHash('sha256').update(buf).digest('hex')

function sqlFile(name) {
  if (!SQL_FILES[name]) fail(`sql_unknown:${name}`)
  const p = path.join(SQL_DIR, name)
  if (sha256(readFileSync(p)) !== SQL_FILES[name]) fail(`sql_changed:${name}`)
  return p
}

function checkCa(ctx) {
  const p = caPath(ctx.env)
  let buf
  try { buf = readFileSync(p) } catch { fail('ca_missing') }
  if (sha256(buf) !== ctx.caSha256) fail('ca_sha256_mismatch')
  return p
}

const connInfo = (ctx, ca) =>
  `host=${dbHost(ctx.target)} port=5432 dbname=postgres user=postgres sslmode=verify-full sslrootcert=${ca} connect_timeout=10`

/** The push URL: no password; verify-full, pinned CA, lock and statement timeouts. */
export const pushUrl = (target, ca) => `postgresql://postgres@${dbHost(target)}:5432/postgres?sslmode=verify-full`
  + `&sslrootcert=${encodeURIComponent(ca)}&options=${encodeURIComponent('-c lock_timeout=5s -c statement_timeout=120s')}`

/** One read-only psql run of a pinned SQL file; returns trimmed stdout. */
function psqlReadOnly(ctx, name, gate) {
  const file = sqlFile(name)
  const ca = checkCa(ctx)
  const vars = gate === undefined ? [] : ['-v', `gate=${gate}`]
  const r = withPassword(ctx, pw => exec(ctx, 'psql', ['-X', '-w', '-v', 'ON_ERROR_STOP=1', ...vars, '-At', connInfo(ctx, ca), '-f', file],
    { env: { ...pw, PGOPTIONS: '-c default_transaction_read_only=on' }, allowFail: true, minimalEnv: true }))
  if (r.status !== 0) fail(`sql_error:${name}`)
  return r.stdout.trim()
}

/** An assertion file must print exactly PASS. */
export function assertSql(ctx, name, gate, { expectFail } = {}) {
  if (!ASSERTIONS.has(name)) fail(`not_an_assertion:${name}`)
  if (gate !== 'true' && gate !== 'false') fail('gate_must_be_true_or_false')
  if (expectFail !== undefined && !/^[a-z0-9_]+(,[a-z0-9_]+)*$/.test(expectFail)) fail('expect_fail_labels_malformed')
  const outText = psqlReadOnly(ctx, name, gate)
  const want = expectFail === undefined ? 'PASS' : `FAIL:${expectFail}`
  if (outText !== want) fail(`assert_failed:${name}:${/^FAIL:[a-z0-9_,]*$/.test(outText) ? outText.slice(5) : outText === 'PASS' ? 'pass' : 'unexpected_output'}`)
  return { ok: true, sql: name, ...(expectFail === undefined ? {} : { expected_fail: expectFail }) }
}

/** A recorded query: output saved to the run dir (non-secret counts/catalog rows). */
export function querySql(ctx, name, label) {
  if (!QUERIES.has(name)) fail(`not_a_query:${name}`)
  const outText = psqlReadOnly(ctx, name)
  if (!outText) fail(`empty_output:${name}`)
  const text = `${outText}\n`
  return { ok: true, sql: name, file: save(ctx, `${label}-${name.replace('.sql', '')}.txt`, text), sha256: sha256(text) }
}

/** Functions snapshot: every row ACTIVE with verify_jwt; normalized and saved. */
export function fnRead(ctx, label) {
  const r = exec(ctx, 'supabase', ['functions', 'list', '--project-ref', ctx.target.ref, '-o', 'json'])
  let rows
  try { rows = JSON.parse(r.stdout) } catch { fail('functions_list_not_json') }
  if (!Array.isArray(rows) || !rows.length) fail('functions_list_empty')
  const norm = rows.map(f => ({ slug: f?.slug, version: f?.version, status: f?.status, verify_jwt: f?.verify_jwt, ezbr_sha256: f?.ezbr_sha256 }))
  if (norm.some(f => typeof f.slug !== 'string' || !Number.isInteger(f.version) || !/^[0-9a-f]{64}$/.test(f.ezbr_sha256 ?? ''))) {
    fail('functions_list_malformed')
  }
  norm.sort((a, b) => a.slug.localeCompare(b.slug))
  save(ctx, `fn-${label}.json`, `${JSON.stringify(norm, null, 1)}\n`)
  if (norm.some(f => f.status !== 'ACTIVE' || f.verify_jwt !== true)) fail('function_not_active_or_jwt_off')
  return norm
}

function readSnapshot(ctx, label) {
  try { return JSON.parse(readFileSync(path.join(assertRunDir(ctx), `fn-${label}.json`), 'utf8')) } catch { return fail(`snapshot_missing:${label}`) }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const without = (rows, slug) => rows.filter(f => f.slug !== slug)

/** ENTRY_* secret names, exactly the expected set. */
export function secretsRead(ctx, label, expected) {
  const r = exec(ctx, 'supabase', ['secrets', 'list', '--project-ref', ctx.target.ref, '-o', 'json'])
  let rows
  try { rows = JSON.parse(r.stdout) } catch { fail('secrets_list_not_json') }
  if (!Array.isArray(rows) || rows.some(s => typeof s?.name !== 'string')) fail('secrets_list_malformed')
  const names = rows.map(s => s.name).filter(n => n.startsWith('ENTRY_')).sort()
  save(ctx, `entry-${label}.txt`, `${names.join('\n')}\n`)
  if (!same(names, [...expected].sort())) fail('entry_secrets_mismatch')
  return { ok: true, names }
}

/** Clean supabase/ at the pin (git exit 1 = drift, anything else = git error). */
function checkoutAtPin(ctx, pin, { wholeTree = false } = {}) {
  if (!/^[0-9a-f]{7,40}$/.test(pin ?? '')) fail('pin_required')
  const st = exec(ctx, 'git', ['status', '--porcelain', ...(wholeTree ? [] : ['--', 'supabase/'])])
  if (st.stdout.trim()) fail(wholeTree ? 'checkout_not_clean' : 'supabase_not_clean')
  const d = exec(ctx, 'git', ['diff', '--quiet', pin, '--', 'supabase/'], { allowFail: true })
  if (d.status === 1) fail('supabase_differs_from_pin')
  if (d.status !== 0) fail('git_diff_error')
}

/** Deploy one function and classify the outcome from a fresh readback. */
function deployAndClassify(ctx, fn, { expectEzbr, pre, tag }) {
  const d = exec(ctx, 'supabase', ['functions', 'deploy', fn, '--project-ref', ctx.target.ref], { allowFail: true })
  let post
  try { post = fnRead(ctx, `post-${tag}`) } catch (e) {
    return ambiguous(`deploy_outcome_unknown:${fn}:readback_${e.label ?? 'error'}`)
  }
  const before = pre.find(f => f.slug === fn) ?? null
  const after = post.find(f => f.slug === fn) ?? null
  if (!same(without(pre, fn), without(post, fn))) ambiguous(`deploy_outcome_unknown:${fn}:other_functions_changed`)
  if (d.status === 0 && after?.ezbr_sha256 === expectEzbr) return { ok: true, fn, version: after.version, ezbr: after.ezbr_sha256 }
  if (d.status !== 0 && same(before, after)) fail(`deploy_failed_unchanged:${fn}`)
  return ambiguous(`deploy_outcome_unknown:${fn}:ezbr_${after ? after.ezbr_sha256.slice(0, 12) : 'absent'}`)
}

/**
 * DEPLOY: clean supabase/ at the pin, nothing moved since the previous
 * snapshot, then deploy and require the target ezbr.
 */
export function deploy(ctx, fn, { expectEzbr, prevLabel, pin }) {
  if (!TARGET_FUNCTIONS.includes(fn)) fail(`not_a_target_function:${fn}`)
  if (!/^[0-9a-f]{64}$/.test(expectEzbr ?? '')) fail('expected_ezbr_required')
  checkoutAtPin(ctx, pin)
  const prev = readSnapshot(ctx, prevLabel)
  const pre = fnRead(ctx, `pre-${fn}`)
  if (!same(pre, prev)) fail(`moved_since:${prevLabel}`)
  return deployAndClassify(ctx, fn, { expectEzbr, pre, tag: fn })
}

/** Restore supabase/functions/ to HEAD and prove the checkout is clean. */
function restoreHead(ctx) {
  const r = exec(ctx, 'git', ['restore', '--source=HEAD', '--', 'supabase/functions/'], { allowFail: true })
  const st = exec(ctx, 'git', ['status', '--porcelain'], { allowFail: true })
  return r.status === 0 && st.status === 0 && st.stdout.trim() === ''
}

/**
 * ROLLBACK: restore that route's ROLLBACK_SOURCES commit for one function (+ _shared) in the main
 * checkout, deploy, require `expectEzbr`, and ALWAYS restore HEAD, including
 * on a signal. A checkout that cannot be restored is reported ambiguous.
 */
export function rollback(ctx, fn, { expectEzbr, prevLabel }) {
  if (!ROLLBACK_FUNCTIONS.includes(fn)) fail(`not_a_rollback_function:${fn}`)
  if (!/^[0-9a-f]{64}$/.test(expectEzbr ?? '')) fail('expected_ezbr_required')
  const source = ROLLBACK_SOURCES[fn]
  if (!/^[0-9a-f]{40}$/.test(source ?? '')) fail(`rollback_source_missing:${fn}`)
  const st = exec(ctx, 'git', ['status', '--porcelain'])
  if (st.stdout.trim()) fail('checkout_not_clean')
  // The source commit must exist locally before anything is restored.
  const v = exec(ctx, 'git', ['rev-parse', '--verify', `${source}^{commit}`], { allowFail: true })
  if (v.status !== 0 || v.stdout.trim() !== source) fail(`rollback_source_unavailable:${fn}`)
  const prev = readSnapshot(ctx, prevLabel)
  const pre = fnRead(ctx, `pre-rb-${fn}`)
  if (!same(pre, prev)) fail(`moved_since:${prevLabel}`)
  const onSignal = () => { restoreHead(ctx); process.exit(AMBIGUOUS) }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const s of signals) process.on(s, onSignal)
  let result
  let error = null
  try {
    exec(ctx, 'git', ['restore', `--source=${source}`, '--', `supabase/functions/${fn}/`, 'supabase/functions/_shared/'])
    result = deployAndClassify(ctx, fn, { expectEzbr, pre, tag: `rb-${fn}` })
  } catch (e) {
    error = e
  } finally {
    for (const s of signals) process.off(s, onSignal)
    if (!restoreHead(ctx)) error = new R14Error(`checkout_not_restored${error ? `:after_${error.label ?? 'error'}` : ''}`, AMBIGUOUS)
  }
  if (error) throw error
  return { ...result, restored: true }
}

const DRY_RUN_HEADER = 'Would push these migrations:'
const DRY_RUN_BULLET = /^\s*•/
const DRY_RUN_ITEM = /^\s*•\s+(\d{14}_[a-z0-9_]+\.sql)\s*$/
// Any migration-like token, any case and characters, so nothing outside the
// strict item grammar can hide from the count.
const MIGRATION_NAME = /\d{14}_\S*?\.sql/gi

/**
 * The migration list a `db push --dry-run` prints, in order. CLI 2.105.0
 * writes it to STDERR (stdout holds only "Finished supabase db push."):
 *   Would push these migrations:
 *    • 20261209120000_….sql
 * Both streams are read. The header must appear exactly once in total; the
 * list is every contiguous bullet line directly under it, and each one must be
 * a well-formed migration file name (else `dry_run_list_unrecognized_item`);
 * any migration-like name elsewhere in either stream is refused. Returns the
 * names (may be empty).
 */
export function dryRunList(stdout, stderr) {
  const blocks = []
  for (const text of [stdout ?? '', stderr ?? '']) {
    const lines = text.split(/\r?\n/)
    lines.forEach((l, i) => { if (l.trim() === DRY_RUN_HEADER) blocks.push({ lines, i }) })
  }
  if (blocks.length === 0) fail('dry_run_list_missing')
  if (blocks.length > 1) fail('dry_run_list_ambiguous')
  const { lines, i } = blocks[0]
  const names = []
  for (let j = i + 1; j < lines.length && DRY_RUN_BULLET.test(lines[j]); j += 1) {
    const m = DRY_RUN_ITEM.exec(lines[j])
    if (!m) fail('dry_run_list_unrecognized_item')
    names.push(m[1])
  }
  const mentioned = [...`${stdout ?? ''}\n${stderr ?? ''}`.matchAll(MIGRATION_NAME)].length
  if (mentioned !== names.length) fail('dry_run_list_stray_names')
  return names
}

/**
 * MIGRATE (production only): pin, CA, URL proof over the identical push URL,
 * quiet check, dry run listing exactly MIGRATIONS; with apply, the push and
 * the post-apply assertion plus a privilege diff against E2E.
 */
/**
 * The R14-0c E2E privilege evidence, bound by the digest recorded then and
 * checked for the catalog shape privs.sql produces: one line per expected
 * function (PRIVS_FUNCTIONS, each once), 8 `|` fields, booleans where
 * booleans belong. Returns the exact text compared after the apply.
 */
export function readE2ePrivs(file, expectSha256) {
  if (!/^[0-9a-f]{64}$/.test(expectSha256 ?? '')) fail('e2e_privs_sha256_required')
  let buf
  try { buf = readFileSync(file) } catch { fail('e2e_privs_unreadable') }
  if (sha256(buf) !== expectSha256) fail('e2e_privs_sha256_mismatch')
  const text = buf.toString('utf8')
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : null
  if (!lines || lines.some(l => !l)) fail('e2e_privs_malformed')
  const names = []
  for (const l of lines) {
    const f = l.split('|')
    if (f.length !== 8 || !/^(public|private)\.[a-z0-9_]+\(.*\)$/.test(f[0]) || ![f[1], ...f.slice(4)].every(x => x === 't' || x === 'f')) {
      fail('e2e_privs_malformed')
    }
    names.push(f[0].slice(0, f[0].indexOf('(')))
  }
  if (!same([...names].sort(), [...PRIVS_FUNCTIONS])) fail('e2e_privs_function_set_mismatch')
  return text
}

export function migrate(ctx, { apply = false, pin, e2ePrivs, e2ePrivsSha256 }) {
  if (ctx.target !== PROD) fail('migrate_is_production_only')
  let want = null
  if (apply) {
    // Everything the post-apply verdict needs is checked before any credential
    // read or write: the E2E evidence by its recorded digest and shape.
    if (!e2ePrivs) fail('e2e_privs_required')
    want = readE2ePrivs(e2ePrivs, e2ePrivsSha256)
    for (const f of ['dryrun-apply.stdout.txt', 'dryrun-apply.stderr.txt', 'apply.stdout.txt', 'apply.stderr.txt', 'prod-privs.txt']) {
      if (existsSync(path.join(assertRunDir(ctx), f))) fail(`already_recorded:${f}`)
    }
  }
  checkoutAtPin(ctx, pin)
  const ca = checkCa(ctx)
  const url = pushUrl(ctx.target, ca)
  const proof = withPassword(ctx, pw => exec(ctx, 'psql', ['-X', '-w', '-v', 'ON_ERROR_STOP=1', '-At', url, '-f', sqlFile('url-proof.sql')],
    { env: pw, allowFail: true, minimalEnv: true }))
  if (proof.status !== 0 || proof.stdout.trim() !== 'PASS') fail('url_proof_failed')
  assertSql(ctx, 'quiet.sql', 'true')
  const dry = withPassword(ctx, pw => exec(ctx, 'supabase', ['db', 'push', '--db-url', url, '--dry-run'], { env: pw, allowFail: true, minimalEnv: true }))
  // Both streams are evidence; the list is on stderr with CLI 2.105.0.
  const tag = `dryrun${apply ? '-apply' : ''}`
  save(ctx, `${tag}.stdout.txt`, dry.stdout)
  save(ctx, `${tag}.stderr.txt`, dry.stderr ?? '')
  if (dry.status !== 0) fail('dry_run_failed')
  if (!same(dryRunList(dry.stdout, dry.stderr), MIGRATIONS)) fail('dry_run_list_mismatch')
  if (!apply) return { ok: true, mode: 'dry-run', files: MIGRATIONS.length }

  // From here on a write may have happened: every failure is exit 3 unless
  // the readback below establishes the state.
  let push
  try {
    push = withPassword(ctx, pw => exec(ctx, 'supabase', ['db', 'push', '--db-url', url, '--yes'], { env: pw, allowFail: true, minimalEnv: true }))
  } catch (e) { return ambiguous(`apply_outcome_unknown:${e.label ?? 'error'}`) }
  try { save(ctx, 'apply.stdout.txt', push.stdout) } catch { /* evidence only; the readback below decides */ }
  try { save(ctx, 'apply.stderr.txt', push.stderr ?? '') } catch { /* evidence only */ }
  try { assertSql(ctx, 'postapply.sql', 'true') } catch (e) {
    return ambiguous(`${push.status === 0 ? 'postapply' : 'apply_failed'}_unverified:${e.label ?? 'error'}`)
  }
  let got
  try { got = readFileSync(querySql(ctx, 'privs.sql', 'prod').file, 'utf8') } catch (e) { return ambiguous(`privileges_unverified:${e.label ?? 'error'}`) }
  if (got !== want) return ambiguous('privileges_differ_from_e2e')
  if (push.status !== 0) return ambiguous('apply_reported_failure_but_postapply_passes')
  return { ok: true, mode: 'apply', files: MIGRATIONS.length }
}

/**
 * PUSH (production only): the scanned commit IS the pushed commit. Fast-forward
 * from a freshly fetched origin/main, a diff scan that reports counts only (a
 * git error is an error, not "no matches"), then `git push origin <sha>:main`.
 */
export function push(ctx, { sha }) {
  if (ctx.target !== PROD) fail('push_is_production_only')
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) fail('full_sha_required')
  const v = exec(ctx, 'git', ['rev-parse', '--verify', `${sha}^{commit}`])
  if (v.stdout.trim() !== sha) fail('sha_not_a_local_commit')
  // No URL rewriting may redirect the literal destination (git exit 1 = none set).
  const rw = exec(ctx, 'git', ['config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$'], { allowFail: true })
  if (rw.status === 0) fail('git_url_rewrite_configured')
  if (rw.status !== 1) fail('git_config_error')
  for (const args of [['remote', 'get-url', 'origin'], ['remote', 'get-url', '--push', 'origin']]) {
    if (exec(ctx, 'git', args).stdout.trim() !== APPROVED_REMOTE) fail('origin_is_not_the_release_repository')
  }
  exec(ctx, 'git', ['fetch', APPROVED_REMOTE, 'refs/heads/main'])
  const base = exec(ctx, 'git', ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']).stdout.trim()
  if (!/^[0-9a-f]{40}$/.test(base)) fail('remote_main_unresolved')
  const anc = exec(ctx, 'git', ['merge-base', '--is-ancestor', base, sha], { allowFail: true })
  if (anc.status === 1) fail('not_fast_forward')
  if (anc.status !== 0) fail('merge_base_error')
  const diff = exec(ctx, 'git', ['diff', base, sha])
  const hits = SECRET_LIKE.reduce((n, re) => n + (diff.stdout.match(re)?.length ?? 0), 0)
  if (hits) fail(`secret_like_strings:${hits}`)
  const p = exec(ctx, 'git', ['push', APPROVED_REMOTE, `${sha}:refs/heads/main`], { allowFail: true })
  if (p.status === 0) return { ok: true, pushed: sha, from: base, remote: APPROVED_REMOTE }
  const remote = exec(ctx, 'git', ['ls-remote', APPROVED_REMOTE, 'refs/heads/main'], { allowFail: true })
  const now = remote.status === 0 ? remote.stdout.trim().split(/\s+/)[0] : null
  if (now === base) fail('push_failed_remote_unchanged')
  if (now === sha) return ambiguous('push_reported_failure_but_remote_is_sha')
  return ambiguous('push_outcome_unknown')
}

/** The .env parsing smoke-production.mjs uses (later lines win). */
function envFileValue(text, key) {
  let v
  for (const line of text.split('\n')) {
    const eq = line.indexOf('=')
    if (eq < 1 || line.trim().startsWith('#')) continue
    if (line.slice(0, eq).trim() === key) v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
  }
  return v
}

/**
 * SMOKE (production only): an offline preflight that exits before any request
 * unless the app origin and the Supabase origin are the approved targets; the
 * values themselves are never printed. Then smoke-production.mjs runs with
 * TF_PROD_URL removed.
 */
export function smoke(ctx) {
  if (ctx.target !== PROD) fail('smoke_is_production_only')
  const app = ctx.env.TF_PROD_URL
  if (app !== undefined && app !== APPROVED_APP) fail('smoke_app_origin_not_approved')
  const envPath = path.join(ctx.repo, '.env')
  if (!existsSync(envPath)) fail('smoke_env_file_missing')
  const value = envFileValue(readFileSync(envPath, 'utf8'), 'VITE_SUPABASE_URL')
  let u = null
  try { u = new URL(value) } catch { /* refused below */ }
  if (!u || u.protocol !== 'https:' || u.hostname !== `${PROD.ref}.supabase.co` || u.port || u.pathname.replace(/\/$/, '') !== '') {
    fail('smoke_supabase_origin_not_approved')
  }
  let preload
  try { preload = readFileSync(SMOKE_PRELOAD) } catch { fail('smoke_preload_missing') }
  if (sha256(preload) !== ctx.smokePreloadSha256) fail('smoke_preload_changed')
  // The preload pins every request of the child to the approved origins and
  // makes redirects errors, so the boundary holds at request time too. The
  // child's environment is minimal (no TF_PROD_URL, no NODE_*).
  const r = exec(ctx, 'node', ['--import', SMOKE_PRELOAD, SMOKE_SCRIPT], { stdio: 'inherit', allowFail: true, minimalEnv: true })
  if (r.status !== 0) fail('smoke_failed')
  return { ok: true, app: APPROVED_APP, supabase: `${PROD.ref}.supabase.co` }
}

/** R14-1: the functions snapshot holds exactly production's pre-Row 14 set. */
export function baselineFunctions(ctx, label) {
  const rows = fnRead(ctx, label)
  if (!same(rows.map(f => f.slug), [...B0_SLUGS])) fail('baseline_function_set_mismatch')
  return { ok: true, functions: rows.length }
}

/**
 * R14-7: a fresh snapshot equal to B0 plus the 2 new routes; the 6 targets
 * carry the E2E (M3) ezbr from `e2eFile`; every untouched function is
 * byte-equal to snapshot `b0Label`.
 */
export function verifyFinal(ctx, { label, b0Label, e2eFile }) {
  let e2e
  try { e2e = JSON.parse(readFileSync(e2eFile, 'utf8')) } catch { fail('e2e_snapshot_unreadable') }
  const b0 = readSnapshot(ctx, b0Label)
  const rows = fnRead(ctx, label)
  const wantSlugs = [...new Set([...b0.map(f => f.slug), ...TARGET_FUNCTIONS])].sort()
  if (!same(rows.map(f => f.slug), wantSlugs)) fail('final_function_set_mismatch')
  for (const fn of TARGET_FUNCTIONS) {
    const target = Array.isArray(e2e) ? e2e.find(f => f?.slug === fn)?.ezbr_sha256 : undefined
    if (!/^[0-9a-f]{64}$/.test(target ?? '')) fail(`e2e_target_missing:${fn}`)
    if (rows.find(f => f.slug === fn).ezbr_sha256 !== target) fail(`final_ezbr_mismatch:${fn}`)
  }
  for (const f of b0.filter(x => !TARGET_FUNCTIONS.includes(x.slug))) {
    if (!same(rows.find(r => r.slug === f.slug), f)) fail(`untouched_function_changed:${f.slug}`)
  }
  return { ok: true, functions: rows.length }
}

/** --key value pairs after the operation name; unknown keys refused. */
export function parseArgs(argv, allowed) {
  const [op, ...rest] = argv
  const opts = {}
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]
    if (!k?.startsWith('--') || !allowed.includes(k.slice(2)) || rest[i + 1] === undefined) fail(`bad_argument:${k ?? ''}`)
    opts[k.slice(2)] = rest[i + 1]
  }
  return { op, opts }
}

/** Run one operation for an entry point; one JSON line out, exit code by outcome. */
export function main({ target, operations, argv = process.argv.slice(2), env = process.env, run = defaultRun, exit = c => process.exit(c), out = s => console.log(s) }) {
  try {
    refuseForeignTarget(target, argv, env)
    const { op, opts } = parseArgs(argv, ['run-dir', 'label', 'fn', 'expect', 'ezbr', 'prev', 'pin', 'gate', 'e2e-privs', 'e2e-privs-sha256', 'sha', 'sql', 'expect-fail', 'e2e', 'b0'])
    const handler = operations[op]
    if (!handler) fail(`unknown_operation:${op ?? ''}`)
    const ctx = makeContext({ target, run, runDir: opts['run-dir'], env, out })
    const result = handler(ctx, opts)
    out(JSON.stringify({ target: target.name, op, ...result }))
    exit(0)
  } catch (e) {
    const label = e instanceof R14Error ? e.label : 'unexpected_error'
    const code = e instanceof R14Error ? e.exitCode : 1
    out(JSON.stringify({ target: target.name, ok: false, error: label, ambiguous: code === AMBIGUOUS }))
    exit(code)
  }
}

/** Operations both entry points share, bound to the entry's own target. */
export const sharedOperations = {
  'fn-read': (ctx, o) => ({ ok: true, functions: fnRead(ctx, o.label ?? fail('label_required')).length }),
  'secrets-read': (ctx, o) => secretsRead(ctx, o.label ?? fail('label_required'), (o.expect ?? '').split(',').filter(Boolean)),
  deploy: (ctx, o) => deploy(ctx, o.fn, { expectEzbr: o.ezbr, prevLabel: o.prev ?? fail('prev_required'), pin: o.pin }),
  rollback: (ctx, o) => rollback(ctx, o.fn, { expectEzbr: o.ezbr, prevLabel: o.prev ?? fail('prev_required') }),
  'assert-sql': (ctx, o) => assertSql(ctx, o.sql, o.gate, { expectFail: o['expect-fail'] }),
  'query-sql': (ctx, o) => querySql(ctx, o.sql, o.label ?? fail('label_required')),
}
