import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  AMBIGUOUS, APPROVED_REMOTE, B0_SLUGS, PRIVS_FUNCTIONS, SMOKE_PRELOAD_SHA256, readE2ePrivs, E2E, MIGRATIONS, PROD, R14Error, ROLLBACK_FUNCTIONS, ROLLBACK_SOURCES, SMOKE_PRELOAD, SMOKE_SCRIPT, TARGET_FUNCTIONS,
  assertSql, baselineFunctions, deploy, dryRunList, fnRead, guardCommand, main, makeContext, migrate, push, querySql,
  refuseForeignTarget, rollback, secretsRead, smoke, verifyFinal,
} from '../../scripts/r14/lib.mjs'
import { SMOKE_ORIGINS, pinSmokeFetch } from '../../scripts/r14/smokePinPreload.mjs'
import { operations as prodOps } from '../../scripts/r14/prod-release.mjs'
import { operations as e2eOps } from '../../scripts/r14/e2e-rehearsal.mjs'

const PW = 'pw-must-never-leak-0123'
const PIN = 'a'.repeat(40)
const SHA = 'b'.repeat(40)
const BASE = 'c'.repeat(40)
const H = n => String(n).repeat(64).slice(0, 64)
/** A privs.sql-shaped evidence text: one line per expected function. */
const PRIVS_TEXT = `${PRIVS_FUNCTIONS.map(n => `${n}(uuid)|t|search_path=""|postgres|f|f|f|${n.startsWith('public.') ? 't' : 'f'}`).join('\n')}\n`
const sha = t => createHash('sha256').update(t).digest('hex')
const FUNCS = ['delegated-owner-read', 'guest-contract-events', 'log-event', 'manage-entry-agent-credential', 'reissue-guest-access', 'validate-invite-token']
const fnRows = (over = {}) => FUNCS.map((slug, i) => ({ slug, version: 10 + i, status: 'ACTIVE', verify_jwt: true, ezbr_sha256: H(i + 1), ...(over[slug] ?? {}) }))

let root, runDir, home, ca
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-r14-')))
  runDir = path.join(root, 'run'); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
  home = path.join(root, 'home'); mkdirSync(path.join(home, '.b5'), { recursive: true })
  writeFileSync(path.join(home, '.b5', 'supabase-prod-ca.crt'), 'fake ca')
  ca = createHash('sha256').update('fake ca').digest('hex')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/**
 * A stub runner: the first rule whose `when(cmd, args)` matches answers; each
 * rule may be a list consumed in order. Unmatched commands fail the test.
 */
function stub(rules) {
  const calls = []
  const queues = rules.map(r => ({ ...r, answers: Array.isArray(r.res) ? [...r.res] : null }))
  const run = (cmd, args, opts) => {
    calls.push({ cmd, args, env: opts?.env ?? {}, stdio: opts?.stdio })
    const r = queues.find(q => q.when(cmd, args))
    if (!r) throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`)
    const a = r.answers ? r.answers.shift() : r.res
    const v = typeof a === 'function' ? a(cmd, args) : a
    return { status: 0, stdout: '', stderr: '', ...v }
  }
  return { run, calls }
}
const is = (cmd, ...prefix) => (c, a) => c === cmd && prefix.every((p, i) => a[i] === p)
const opOk = { when: is('op', 'read'), res: { stdout: `${PW}\n` } }
const ctxFor = (target, run, over = {}) => makeContext({ target, run, runDir, env: { HOME: home, PATH: '/usr/bin' }, caSha256: ca, ...over })
const err = fn => { try { fn(); return null } catch (e) { return e } }
const snapshot = (label, rows) => writeFileSync(path.join(runDir, `fn-${label}.json`), `${JSON.stringify(rows, null, 1)}\n`, { mode: 0o600 })
const norm = rows => rows.map(({ slug, version, status, verify_jwt, ezbr_sha256 }) => ({ slug, version, status, verify_jwt, ezbr_sha256 }))
  .sort((a, b) => a.slug.localeCompare(b.slug))

describe('target binding: refused before anything runs', () => {
  it('each entry refuses the other ref in argv or env, --linked, and credentials in the environment', () => {
    for (const [target, foreign] of [[PROD, E2E.ref], [E2E, PROD.ref]]) {
      expect(err(() => refuseForeignTarget(target, ['fn-read', '--label', foreign], {})).label).toMatch(/_ref_in_arguments$/)
      expect(err(() => refuseForeignTarget(target, ['fn-read'], { X: `https://${foreign}.supabase.co` })).label).toMatch(/_ref_in_environment$/)
      expect(err(() => refuseForeignTarget(target, ['fn-read', '--linked'], {})).label).toBe('refused:linked')
      expect(err(() => refuseForeignTarget(target, ['fn-read'], { PGPASSWORD: 'x' })).label).toBe('refused:credential_in_environment:PGPASSWORD')
    }
  })

  it('main() runs nothing when the entry is pointed at the other target', () => {
    for (const [target, ops, foreign] of [[PROD, prodOps, E2E.ref], [E2E, e2eOps, PROD.ref]]) {
      const s = stub([])
      const lines = []
      let code
      main({ target, operations: ops, argv: ['fn-read', '--run-dir', runDir, '--label', foreign], env: {}, run: s.run, exit: c => { code = c }, out: l => lines.push(l) })
      expect(code).toBe(1)
      expect(s.calls).toEqual([])
      expect(JSON.parse(lines[0])).toMatchObject({ ok: false, ambiguous: false })
    }
  })

  it('the E2E entry has no push, migrate, apply or smoke', () => {
    for (const op of ['push', 'migrate', 'apply', 'smoke']) expect(e2eOps[op]).toBeUndefined()
    expect(err(() => push(ctxFor(E2E, stub([]).run), { sha: SHA })).label).toBe('push_is_production_only')
    expect(err(() => migrate(ctxFor(E2E, stub([]).run), { pin: PIN })).label).toBe('migrate_is_production_only')
  })

  it('every command is checked against the one target', () => {
    expect(err(() => guardCommand(PROD, 'supabase', ['functions', 'list', '-o', 'json'])).label).toMatch(/^guard:project_ref/)
    expect(err(() => guardCommand(PROD, 'supabase', ['functions', 'deploy', 'x', '--project-ref', E2E.ref])).label).toMatch(/^guard:foreign_ref/)
    expect(err(() => guardCommand(PROD, 'supabase', ['functions', 'deploy', 'x', '--linked', '--project-ref', PROD.ref])).label).toBe('guard:linked')
    expect(err(() => guardCommand(PROD, 'supabase', ['db', 'push', '--db-url', 'postgresql://postgres@db.example.com/x'])).label).toBe('guard:db_url')
    expect(err(() => guardCommand(PROD, 'supabase', ['secrets', 'set', 'A=on', '--project-ref', PROD.ref])).label).toMatch(/^guard:supabase_subcommand/)
    expect(err(() => guardCommand(E2E, 'psql', ['-At', `host=db.${PROD.ref}.supabase.co port=5432`])).label).toMatch(/^guard:foreign_ref/)
    expect(err(() => guardCommand(PROD, 'git', ['push', '--force', 'origin', 'x'])).label).toBe('guard:force')
    expect(err(() => guardCommand(PROD, 'git', ['push', 'origin', `+${SHA}:refs/heads/main`])).label).toBe('guard:force')
    expect(err(() => guardCommand(PROD, 'curl', [])).label).toBe('guard:command:curl')
    expect(err(() => guardCommand(PROD, 'git', ['push', 'origin', `${SHA}:refs/heads/main`])).label).toBe('guard:git_destination:push')
    expect(err(() => guardCommand(PROD, 'git', ['fetch', 'https://github.com/someone/else.git', 'refs/heads/main'])).label).toBe('guard:git_destination:fetch')
    expect(err(() => guardCommand(PROD, 'node', [SMOKE_SCRIPT])).label).toBe('guard:node_invocation')
    expect(err(() => guardCommand(PROD, 'node', ['-e', 'fetch("https://x")'])).label).toBe('guard:node_invocation')
    expect(guardCommand(PROD, 'supabase', ['functions', 'list', '--project-ref', PROD.ref, '-o', 'json'])).toBeUndefined()
  })
})

describe('producers fail closed', () => {
  it('functions list: a failing producer, non-JSON, malformed rows or an inactive function are failures', () => {
    const cases = [
      [{ status: 1, stdout: JSON.stringify(fnRows()) }, /^command_failed:supabase functions list/],
      [{ stdout: 'not json' }, /^functions_list_not_json$/],
      [{ stdout: JSON.stringify([{ slug: 'x' }]) }, /^functions_list_malformed$/],
      [{ stdout: JSON.stringify(fnRows({ 'log-event': { verify_jwt: false } })) }, /^function_not_active_or_jwt_off$/],
    ]
    cases.forEach(([res, re], i) => {
      const s = stub([{ when: is('supabase', 'functions', 'list'), res }])
      expect(err(() => fnRead(ctxFor(PROD, s.run), `case${i}`)).label).toMatch(re)
    })
  })

  it('secrets: failing producer or a different ENTRY_* set fails; names only are saved', () => {
    const list = names => ({ stdout: JSON.stringify(names.map(name => ({ name, value: 'digest' }))) })
    const ok = stub([{ when: is('supabase', 'secrets', 'list'), res: list(['ENTRY_DELEGATED_READ', 'OTHER', 'ENTRY_CREDENTIAL_ISSUANCE']) }])
    expect(secretsRead(ctxFor(PROD, ok.run), 'b0', ['ENTRY_CREDENTIAL_ISSUANCE', 'ENTRY_DELEGATED_READ'])).toMatchObject({ ok: true })
    expect(readFileSync(path.join(runDir, 'entry-b0.txt'), 'utf8')).toBe('ENTRY_CREDENTIAL_ISSUANCE\nENTRY_DELEGATED_READ\n')
    const extra = stub([{ when: is('supabase', 'secrets', 'list'), res: list(['ENTRY_DELEGATED_ACCEPT']) }])
    expect(err(() => secretsRead(ctxFor(PROD, extra.run), 'x', [])).label).toBe('entry_secrets_mismatch')
    const broken = stub([{ when: is('supabase', 'secrets', 'list'), res: { status: 2 } }])
    expect(err(() => secretsRead(ctxFor(PROD, broken.run), 'y', [])).label).toMatch(/^command_failed/)
  })

  it('a reused snapshot label is refused, never overwritten', () => {
    const s = stub([{ when: is('supabase', 'functions', 'list'), res: { stdout: JSON.stringify(fnRows()) } }])
    fnRead(ctxFor(PROD, s.run), 'b0')
    expect(err(() => fnRead(ctxFor(PROD, s.run), 'b0')).label).toBe('already_recorded:fn-b0.json')
  })

  it('the run dir must be private, absolute and outside the repo', () => {
    chmodSync(runDir, 0o755)
    const s = stub([{ when: is('supabase', 'functions', 'list'), res: { stdout: JSON.stringify(fnRows()) } }])
    expect(err(() => fnRead(ctxFor(PROD, s.run), 'b0')).label).toBe('run_dir_not_private_0700')
  })
})

describe('credential scope', () => {
  it('the password is read inside the one command and reaches only that child as PGPASSWORD', () => {
    const s = stub([opOk, { when: is('psql'), res: { stdout: 'PASS\n' } }])
    expect(assertSql(ctxFor(PROD, s.run), 'baseline.sql', 'true')).toEqual({ ok: true, sql: 'baseline.sql' })
    const [op, psql] = s.calls
    expect(op.args).toEqual(['read', PROD.passwordRef])
    expect(op.env.PGPASSWORD).toBeUndefined()
    expect(psql.env.PGPASSWORD).toBe(PW)
    expect(psql.env.PGOPTIONS).toBe('-c default_transaction_read_only=on')
    expect(Object.keys(psql.env).sort()).toEqual(['HOME', 'PATH', 'PGOPTIONS', 'PGPASSWORD'])
    expect(psql.args.join(' ')).not.toContain(PW)
    expect(psql.args).toContain(`host=db.${PROD.ref}.supabase.co port=5432 dbname=postgres user=postgres sslmode=verify-full sslrootcert=${path.join(home, '.b5', 'supabase-prod-ca.crt')} connect_timeout=10`)
  })

  it('a failed or empty credential read stops before psql', () => {
    for (const res of [{ status: 1 }, { stdout: '\n' }]) {
      const s = stub([{ when: is('op', 'read'), res }])
      expect(err(() => assertSql(ctxFor(PROD, s.run), 'quiet.sql', 'true')).label).toBe('credential_unavailable')
      expect(s.calls.map(c => c.cmd)).toEqual(['op'])
    }
  })

  it('assertions: only exactly PASS passes; FAIL labels, errors and odd output fail without echoing output', () => {
    const cases = [[{ stdout: 'FAIL:gate,tickets\n' }, 'assert_failed:baseline.sql:gate,tickets'],
      [{ stdout: 'PASS\nPASS\n' }, 'assert_failed:baseline.sql:unexpected_output'],
      [{ stdout: `oops ${PW}` }, 'assert_failed:baseline.sql:unexpected_output'],
      [{ status: 3, stdout: '' }, 'sql_error:baseline.sql']]
    for (const [res, label] of cases) {
      const s = stub([opOk, { when: is('psql'), res }])
      expect(err(() => assertSql(ctxFor(PROD, s.run), 'baseline.sql', 'true')).label).toBe(label)
    }
    expect(err(() => assertSql(ctxFor(PROD, stub([]).run), 'baseline.sql', 'yes')).label).toBe('gate_must_be_true_or_false')
    expect(err(() => assertSql(ctxFor(PROD, stub([]).run), 'privs.sql', 'true')).label).toBe('not_an_assertion:privs.sql')
  })

  it('database children get a minimal environment: alternate connection inputs never reach psql or db push', () => {
    const s = stub([opOk, { when: is('psql'), res: { stdout: 'PASS' } }])
    const env = { HOME: home, PATH: '/usr/bin', PGHOSTADDR: '10.0.0.1', PGSERVICE: 'other', PGHOST: 'evil', PGSSLMODE: 'disable',
      PGSSLROOTCERT: '/tmp/x', PGPORT: '6543', SUPABASE_ACCESS_TOKEN: 'tok', NODE_OPTIONS: '--require x' }
    assertSql(ctxFor(PROD, s.run, { env }), 'quiet.sql', 'true')
    const psql = s.calls.find(c => c.cmd === 'psql')
    for (const k of ['PGHOSTADDR', 'PGSERVICE', 'PGHOST', 'PGSSLMODE', 'PGSSLROOTCERT', 'PGPORT', 'SUPABASE_ACCESS_TOKEN', 'NODE_OPTIONS']) {
      expect(psql.env[k], k).toBeUndefined()
    }
  })

  it('--expect-fail passes only on exactly that FAIL line (R14-0c negative proofs)', () => {
    const run = out => stub([opOk, { when: is('psql'), res: { stdout: out } }]).run
    expect(assertSql(ctxFor(E2E, run('FAIL:cp_v5_events\n')), 'postapply.sql', 'false', { expectFail: 'cp_v5_events' }))
      .toEqual({ ok: true, sql: 'postapply.sql', expected_fail: 'cp_v5_events' })
    expect(err(() => assertSql(ctxFor(E2E, run('PASS')), 'postapply.sql', 'false', { expectFail: 'cp_v5_events' })).label)
      .toBe('assert_failed:postapply.sql:pass')
    expect(err(() => assertSql(ctxFor(E2E, run('FAIL:cp_v5_events,tickets')), 'postapply.sql', 'false', { expectFail: 'cp_v5_events' })).label)
      .toBe('assert_failed:postapply.sql:cp_v5_events,tickets')
    expect(err(() => assertSql(ctxFor(E2E, run('')), 'postapply.sql', 'false', { expectFail: 'bad label!' })).label).toBe('expect_fail_labels_malformed')
  })

  it('a CA that is missing or not the pinned one stops before any credential read', () => {
    const s = stub([])
    expect(err(() => assertSql(ctxFor(PROD, s.run, { caSha256: H(9) }), 'quiet.sql', 'true')).label).toBe('ca_sha256_mismatch')
    expect(s.calls).toEqual([])
  })
})

describe('deploy and rollback', () => {
  const pinOk = [
    { when: is('git', 'status', '--porcelain'), res: { stdout: '' } },
    { when: is('git', 'diff', '--quiet'), res: { status: 0 } },
  ]
  const list = rows => ({ stdout: JSON.stringify(rows) })
  const revParseOk = { when: is('git', 'rev-parse', '--verify'), res: (c, a) => ({ stdout: `${a[2].replace('^{commit}', '')}\n` }) }

  it('rollback sources are set per route: Task 36 artifacts from 4b571bf, Row 9 P3 artifacts from 724d75a', () => {
    expect(ROLLBACK_SOURCES).toEqual({
      'guest-contract-events': '724d75abde5a53eb60e4193422d03d783ea1b5cc',
      'validate-invite-token': '4b571bf709c2809f4d3b3e5c5d448f28c0ce6200',
      'reissue-guest-access': '4b571bf709c2809f4d3b3e5c5d448f28c0ce6200',
      'log-event': '724d75abde5a53eb60e4193422d03d783ea1b5cc',
    })
    expect(Object.isFrozen(ROLLBACK_SOURCES)).toBe(true)
    expect(ROLLBACK_FUNCTIONS).toEqual(Object.keys(ROLLBACK_SOURCES))
    for (const fn of ROLLBACK_FUNCTIONS) {
      rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
      snapshot('cur', norm(fnRows({ [fn]: { ezbr_sha256: H(7) } })))
      const s = stub([{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'restore'), res: { status: 0 } }, revParseOk,
        { when: is('supabase', 'functions', 'list'), res: [list(fnRows({ [fn]: { ezbr_sha256: H(7) } })), list(fnRows({ [fn]: { ezbr_sha256: H(3) } }))] },
        { when: is('supabase', 'functions', 'deploy'), res: { status: 0 } }])
      expect(rollback(ctxFor(PROD, s.run), fn, { expectEzbr: H(3), prevLabel: 'cur' }), fn).toMatchObject({ ok: true, ezbr: H(3), restored: true })
      const first = s.calls.find(c => c.args[0] === 'restore')
      expect(first.args.slice(1), fn).toEqual([`--source=${ROLLBACK_SOURCES[fn]}`, '--', `supabase/functions/${fn}/`, 'supabase/functions/_shared/'])
    }
  })

  it('a rollback whose deploy does not reproduce B0 exactly is refused as ambiguous (exit 3), on every route', () => {
    for (const fn of ROLLBACK_FUNCTIONS) {
      rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
      snapshot('cur', norm(fnRows({ [fn]: { ezbr_sha256: H(7) } })))
      // The rebuilt source yields a different digest (the T78 validate-invite-token case).
      const s = stub([{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'restore'), res: { status: 0 } }, revParseOk,
        { when: is('supabase', 'functions', 'list'), res: [list(fnRows({ [fn]: { ezbr_sha256: H(7) } })), list(fnRows({ [fn]: { ezbr_sha256: H(8) } }))] },
        { when: is('supabase', 'functions', 'deploy'), res: { status: 0 } }])
      const e = err(() => rollback(ctxFor(PROD, s.run), fn, { expectEzbr: H(3), prevLabel: 'cur' }))
      expect([e.label, e.exitCode], fn).toEqual([`deploy_outcome_unknown:${fn}:ezbr_${H(8).slice(0, 12)}`, AMBIGUOUS])
      expect(s.calls.filter(c => c.args[0] === 'restore').at(-1).args[1], fn).toBe('--source=HEAD')
    }
  })

  it('a rollback source commit that is not available locally refuses before anything is restored', () => {
    snapshot('cur', norm(fnRows()))
    for (const res of [{ status: 128, stdout: '' }, { stdout: `${'f'.repeat(40)}\n` }]) {
      const s = stub([{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'rev-parse', '--verify'), res }])
      expect(err(() => rollback(ctxFor(PROD, s.run), 'validate-invite-token', { expectEzbr: H(3), prevLabel: 'cur' })).label)
        .toBe('rollback_source_unavailable:validate-invite-token')
      expect(s.calls.some(c => c.args[0] === 'restore' || c.args[1] === 'deploy')).toBe(false)
    }
  })

  it('deploys only on a clean pin and an unmoved snapshot, then requires the target ezbr', () => {
    snapshot('b0', norm(fnRows()))
    const after = fnRows({ 'log-event': { version: 99, ezbr_sha256: H(7) } })
    const s = stub([...pinOk, { when: is('supabase', 'functions', 'list'), res: [list(fnRows()), list(after)] },
      { when: is('supabase', 'functions', 'deploy'), res: { status: 0 } }])
    expect(deploy(ctxFor(PROD, s.run), 'log-event', { expectEzbr: H(7), prevLabel: 'b0', pin: PIN })).toEqual({ ok: true, fn: 'log-event', version: 99, ezbr: H(7) })
    expect(s.calls.find(c => c.args[1] === 'deploy').args).toEqual(['functions', 'deploy', 'log-event', '--project-ref', PROD.ref])
  })

  it('refuses before deploying: dirty supabase/, drift from the pin, a git error, or a moved snapshot', () => {
    snapshot('b0', norm(fnRows()))
    const cases = [
      [[{ when: is('git', 'status'), res: { stdout: ' M supabase/x' } }], 'supabase_not_clean'],
      [[{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'diff'), res: { status: 1 } }], 'supabase_differs_from_pin'],
      [[{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'diff'), res: { status: 128 } }], 'git_diff_error'],
      [[...pinOk, { when: is('supabase', 'functions', 'list'), res: list(fnRows({ 'log-event': { version: 1 } })) }], 'moved_since:b0'],
    ]
    cases.forEach(([rules, label], i) => {
      rmSync(path.join(runDir, 'fn-pre-log-event.json'), { force: true })
      const s = stub(rules)
      expect(err(() => deploy(ctxFor(PROD, s.run), 'log-event', { expectEzbr: H(7), prevLabel: 'b0', pin: PIN })).label, String(i)).toBe(label)
      expect(s.calls.some(c => c.args[1] === 'deploy')).toBe(false)
    })
  })

  it('classifies outcomes: failed-unchanged is known; wrong ezbr, other drift or a lost readback is ambiguous', () => {
    const run = (deployRes, postRes) => {
      rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
      snapshot('b0', norm(fnRows()))
      const s = stub([...pinOk, { when: is('supabase', 'functions', 'list'), res: [list(fnRows()), postRes] },
        { when: is('supabase', 'functions', 'deploy'), res: deployRes }])
      return err(() => deploy(ctxFor(PROD, s.run), 'log-event', { expectEzbr: H(7), prevLabel: 'b0', pin: PIN }))
    }
    const unchanged = run({ status: 1 }, list(fnRows()))
    expect([unchanged.label, unchanged.exitCode]).toEqual(['deploy_failed_unchanged:log-event', 1])
    const wrong = run({ status: 0 }, list(fnRows({ 'log-event': { ezbr_sha256: H(8) } })))
    expect(wrong.exitCode).toBe(AMBIGUOUS)
    const failedButChanged = run({ status: 1 }, list(fnRows({ 'log-event': { ezbr_sha256: H(7) } })))
    expect(failedButChanged.exitCode).toBe(AMBIGUOUS)
    const drift = run({ status: 0 }, list(fnRows({ 'log-event': { ezbr_sha256: H(7) }, 'guest-contract-events': { version: 50 } })))
    expect([drift.label, drift.exitCode]).toEqual(['deploy_outcome_unknown:log-event:other_functions_changed', AMBIGUOUS])
    const lost = run({ status: null }, { status: 1 })
    expect(lost.exitCode).toBe(AMBIGUOUS)
    expect(lost.label).toMatch(/^deploy_outcome_unknown:log-event:readback_/)
  })

  it('rollback restores the old source, deploys, requires the B0 ezbr and always restores HEAD', () => {
    snapshot('cur', norm(fnRows({ 'log-event': { ezbr_sha256: H(7) } })))
    const s = stub([{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'restore'), res: { status: 0 } }, revParseOk,
      { when: is('supabase', 'functions', 'list'), res: [list(fnRows({ 'log-event': { ezbr_sha256: H(7) } })), list(fnRows())] },
      { when: is('supabase', 'functions', 'deploy'), res: { status: 0 } }])
    expect(rollback(ctxFor(PROD, s.run), 'log-event', { expectEzbr: H(3), prevLabel: 'cur' })).toMatchObject({ ok: true, ezbr: H(3), restored: true })
    const restores = s.calls.filter(c => c.args[0] === 'restore').map(c => c.args.slice(1))
    expect(restores).toEqual([[`--source=${ROLLBACK_SOURCES['log-event']}`, '--', 'supabase/functions/log-event/', 'supabase/functions/_shared/'], ['--source=HEAD', '--', 'supabase/functions/']])
  })

  it('rollback restores HEAD even when the deploy or readback fails, and an unrestorable checkout is ambiguous', () => {
    snapshot('cur', norm(fnRows()))
    const s = stub([{ when: is('git', 'status'), res: [{ stdout: '' }, { stdout: '' }] }, { when: is('git', 'restore'), res: { status: 0 } }, revParseOk,
      { when: is('supabase', 'functions', 'list'), res: [list(fnRows()), { status: 1 }] },
      { when: is('supabase', 'functions', 'deploy'), res: { status: 1 } }])
    const e = err(() => rollback(ctxFor(PROD, s.run), 'log-event', { expectEzbr: H(3), prevLabel: 'cur' }))
    expect(e.exitCode).toBe(AMBIGUOUS)
    expect(s.calls.filter(c => c.args[0] === 'restore').at(-1).args[1]).toBe('--source=HEAD')

    rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
    snapshot('cur', norm(fnRows()))
    const stuck = stub([{ when: is('git', 'status'), res: [{ stdout: '' }, { stdout: ' M supabase/functions/log-event/index.ts' }] },
      { when: is('git', 'restore'), res: [{ status: 0 }, { status: 1 }] }, revParseOk,
      { when: is('supabase', 'functions', 'list'), res: [list(fnRows()), list(fnRows({ 'log-event': { ezbr_sha256: H(3) } }))] },
      { when: is('supabase', 'functions', 'deploy'), res: { status: 0 } }])
    const e2 = err(() => rollback(ctxFor(PROD, stuck.run), 'log-event', { expectEzbr: H(3), prevLabel: 'cur' }))
    expect([e2.label, e2.exitCode]).toEqual(['checkout_not_restored', AMBIGUOUS])
  })

  it('rollback refuses a dirty checkout, a new route, and a missing previous snapshot before touching anything', () => {
    const dirty = stub([{ when: is('git', 'status'), res: { stdout: '?? x' } }])
    expect(err(() => rollback(ctxFor(PROD, dirty.run), 'log-event', { expectEzbr: H(3), prevLabel: 'cur' })).label).toBe('checkout_not_clean')
    expect(err(() => rollback(ctxFor(PROD, stub([]).run), 'delegated-counterpart-read', { expectEzbr: H(3), prevLabel: 'cur' })).label)
      .toBe('not_a_rollback_function:delegated-counterpart-read')
    const clean = stub([{ when: is('git', 'status'), res: { stdout: '' } }, revParseOk])
    expect(err(() => rollback(ctxFor(PROD, clean.run), 'log-event', { expectEzbr: H(3), prevLabel: 'none' })).label).toBe('snapshot_missing:none')
    expect(clean.calls.some(c => c.args[0] === 'restore')).toBe(false)
  })
})

describe('migrate', () => {
  const pinOk = [{ when: is('git', 'status'), res: { stdout: '' } }, { when: is('git', 'diff', '--quiet'), res: { status: 0 } }]
  const proof = res => ({ when: (c, a) => c === 'psql' && a.some(x => x.endsWith('url-proof.sql')), res })
  const quiet = res => ({ when: (c, a) => c === 'psql' && a.some(x => x.endsWith('quiet.sql')), res })
  const dry = res => ({ when: (c, a) => c === 'supabase' && a.includes('--dry-run'), res })
  // What CLI 2.105.0 actually prints (measured on a throwaway local Postgres, T418): the list on STDERR.
  const LIST = `Would push these migrations:\n${MIGRATIONS.map(m => ` • ${m}`).join('\n')}\n`
  const dryOut = { stdout: 'Finished supabase db push.\n',
    stderr: `DRY RUN: migrations will *not* be pushed to the database.\nConnecting to remote database...\n${LIST}A new version of Supabase CLI is available: v3.5.0 (currently installed v2.105.0)\n` }

  it('dry run: URL proof, quiet check, exact 5-file list; never pushes', () => {
    const s = stub([...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry(dryOut)])
    expect(migrate(ctxFor(PROD, s.run), { pin: PIN })).toEqual({ ok: true, mode: 'dry-run', files: 5 })
    const pushes = s.calls.filter(c => c.cmd === 'supabase' && c.args[1] === 'push')
    expect(pushes).toHaveLength(1)
    expect(pushes[0].args).toContain('--dry-run')
    const url = new URL(pushes[0].args[pushes[0].args.indexOf('--db-url') + 1])
    expect(url.hostname).toBe(`db.${PROD.ref}.supabase.co`)
    expect(url.searchParams.get('sslmode')).toBe('verify-full')
    expect(url.searchParams.get('options')).toBe('-c lock_timeout=5s -c statement_timeout=120s')
    expect(url.password).toBe('')
    expect(pushes[0].env.PGPASSWORD).toBe(PW)
    for (const c of s.calls) expect(c.args.join(' ')).not.toContain(PW)
  })

  it('stops at the first failed gate', () => {
    const cases = [
      [[...pinOk, opOk, proof({ stdout: 'FAIL:lock_timeout' })], 'url_proof_failed'],
      [[...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'FAIL:idle_in_tx' })], 'assert_failed:quiet.sql:idle_in_tx'],
      [[...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry({ status: 1 })], 'dry_run_failed'],
      [[...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry({ stdout: MIGRATIONS.slice(2).join('\n') })], 'dry_run_list_missing'],
      [[...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry({ stdout: 'Finished supabase db push.\n', stderr: `Would push these migrations:\n${MIGRATIONS.slice(1).map(m => ` • ${m}`).join('\n')}\n` })], 'dry_run_list_mismatch'],
      [[...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry({ stdout: 'Finished supabase db push.\n', stderr: 'Remote database is up to date.\n' })], 'dry_run_list_missing'],
    ]
    cases.forEach(([rules, label], i) => {
      rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
      const s = stub(rules)
      const e2ePrivs = path.join(root, 'e2e-privs-gate.txt')
      writeFileSync(e2ePrivs, PRIVS_TEXT)
      expect(err(() => migrate(ctxFor(PROD, s.run), { pin: PIN, apply: true, e2ePrivs, e2ePrivsSha256: sha(PRIVS_TEXT) })).label, String(i)).toBe(label)
      expect(s.calls.some(c => c.cmd === 'supabase' && c.args.includes('--yes'))).toBe(false)
    })
  })

  it('apply: prerequisites are checked before any write; every failure after the push starts is ambiguous', () => {
    const e2ePrivs = path.join(root, 'e2e-privs.txt')
    writeFileSync(e2ePrivs, PRIVS_TEXT)
    const post = res => ({ when: (c, a) => c === 'psql' && a.some(x => x.endsWith('postapply.sql')), res })
    const privs = res => ({ when: (c, a) => c === 'psql' && a.some(x => x.endsWith('privs.sql')), res })
    const apply = res => ({ when: (c, a) => c === 'supabase' && a.includes('--yes'), res })
    const fresh = () => { rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700) }
    const go = (extra, over = {}) => {
      fresh()
      if (over.before) over.before()
      const s = stub([...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry(dryOut), ...extra])
      return { s, r: (() => { try { return migrate(ctxFor(PROD, s.run), { pin: PIN, apply: true, e2ePrivs: over.e2ePrivs ?? e2ePrivs,
        e2ePrivsSha256: 'sha' in over ? over.sha : sha(PRIVS_TEXT) }) } catch (e) { return e } })() }
    }
    const same = { stdout: PRIVS_TEXT.trimEnd() }
    const ok = go([apply({ status: 0 }), post({ stdout: 'PASS' }), privs(same)])
    expect(ok.r).toEqual({ ok: true, mode: 'apply', files: 5 })
    const db = ok.s.calls.find(c => c.cmd === 'supabase' && c.args.includes('--yes'))
    expect(Object.keys(db.env).sort()).toEqual(['HOME', 'PATH', 'PGPASSWORD'])

    // Before any write: missing/empty E2E evidence or an occupied output path → exit 1, no push.
    const write = (name, text) => () => writeFileSync(path.join(root, name), text)
    const wrongShape = PRIVS_TEXT.replace('public.reissue_guest_access(uuid)', 'public.something_else(uuid)')
    for (const [over, label] of [[{ e2ePrivs: path.join(root, 'nope') }, 'e2e_privs_unreadable'],
      [{ sha: undefined }, 'e2e_privs_sha256_required'],
      [{ sha: 'f'.repeat(64) }, 'e2e_privs_sha256_mismatch'],
      [{ before: write('stale', 'row|t\n'), e2ePrivs: path.join(root, 'stale'), sha: sha('row|t\n') }, 'e2e_privs_malformed'],
      [{ before: write('empty', ''), e2ePrivs: path.join(root, 'empty'), sha: sha('') }, 'e2e_privs_malformed'],
      [{ before: write('other', wrongShape), e2ePrivs: path.join(root, 'other'), sha: sha(wrongShape) }, 'e2e_privs_function_set_mismatch'],
      [{ before: () => writeFileSync(path.join(runDir, 'apply.stdout.txt'), 'old', { mode: 0o600 }) }, 'already_recorded:apply.stdout.txt']]) {
      const { s, r } = go([apply({ status: 0 })], over)
      expect([r.label, r.exitCode]).toEqual([label, 1])
      expect(s.calls).toEqual([])
    }

    // After the push starts: everything unverified is exit 3.
    const cases = [
      [[apply({ status: 1 }), post({ stdout: 'FAIL:history_count' })], 'apply_failed_unverified:assert_failed:postapply.sql:history_count'],
      [[apply({ status: 0 }), post({ stdout: 'FAIL:history_count' })], 'postapply_unverified:assert_failed:postapply.sql:history_count'],
      [[apply({ status: 0 }), post({ status: 2 })], 'postapply_unverified:sql_error:postapply.sql'],
      [[apply({ status: 0 }), post({ stdout: 'PASS' }), privs({ status: 2 })], 'privileges_unverified:sql_error:privs.sql'],
      [[apply({ status: 0 }), post({ stdout: 'PASS' }), privs({ stdout: PRIVS_TEXT.trimEnd().replace('|t\n', '|f\n') })], 'privileges_differ_from_e2e'],
      [[apply({ status: 1 }), post({ stdout: 'PASS' }), privs(same)], 'apply_reported_failure_but_postapply_passes'],
    ]
    for (const [extra, label] of cases) {
      const { r } = go(extra)
      expect([r.label, r.exitCode], label).toEqual([label, AMBIGUOUS])
    }
  })

  it('dry-run evidence: both streams saved; the list is parsed from the stream that carries it, strictly', () => {
    const s = stub([...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }), dry(dryOut)])
    expect(migrate(ctxFor(PROD, s.run), { pin: PIN })).toEqual({ ok: true, mode: 'dry-run', files: 5 })
    expect(readFileSync(path.join(runDir, 'dryrun.stdout.txt'), 'utf8')).toBe(dryOut.stdout)
    expect(readFileSync(path.join(runDir, 'dryrun.stderr.txt'), 'utf8')).toBe(dryOut.stderr)
    expect(statSync(path.join(runDir, 'dryrun.stderr.txt')).mode & 0o777).toBe(0o600)
  })

  it('dryRunList: header exactly once, bullet lines only, nothing stray', () => {
    const bullets = names => names.map(m => ` • ${m}`).join('\n')
    const H = 'Would push these migrations:'
    // stderr-only (CLI 2.105.0) and stdout-only (a future CLI) both parse.
    expect(dryRunList('Finished supabase db push.\n', `x\n${H}\n${bullets(MIGRATIONS)}\nnotice\n`)).toEqual([...MIGRATIONS])
    expect(dryRunList(`${H}\n${bullets(MIGRATIONS)}\n`, '')).toEqual([...MIGRATIONS])
    expect(dryRunList(`${H}\r\n${bullets(MIGRATIONS).replace(/\n/g, '\r\n')}\r\n`, '')).toEqual([...MIGRATIONS])
    // An empty list parses as empty, and then fails the exact comparison in migrate().
    expect(dryRunList('', `${H}\nFinished.\n`)).toEqual([])
    // Order is kept, so a reordered list fails the exact comparison.
    expect(dryRunList('', `${H}\n${bullets([MIGRATIONS[1], MIGRATIONS[0]])}\n`)).toEqual([MIGRATIONS[1], MIGRATIONS[0]])
    const refusals = [
      [['Finished supabase db push.\n', 'Remote database is up to date.\n'], 'dry_run_list_missing'],
      [['', `${MIGRATIONS.join('\n')}\n`], 'dry_run_list_missing'],
      [[`${H}\n${bullets(MIGRATIONS)}\n`, `${H}\n${bullets(MIGRATIONS)}\n`], 'dry_run_list_ambiguous'],
      [['', `${H}\n${bullets(MIGRATIONS)}\n${H}\n`], 'dry_run_list_ambiguous'],
      [['', `${H}\n${bullets(MIGRATIONS.slice(0, 2))}\nthen 20261211140000_row12_reissue_and_guest_lookup.sql\n`], 'dry_run_list_stray_names'],
      [[`also 20990101000000_extra.sql\n`, `${H}\n${bullets(MIGRATIONS)}\n`], 'dry_run_list_stray_names'],
      // A sixth bullet outside the strict grammar must not end the list silently (Codex T348).
      [['', `${H}\n${bullets(MIGRATIONS)}\n • 20990101000000_Extra-Name.sql\n`], 'dry_run_list_unrecognized_item'],
      [['', `${H}\n${bullets(MIGRATIONS)}\n • something else\n`], 'dry_run_list_unrecognized_item'],
      [['', `${H}\n${bullets(MIGRATIONS)}\n•20990101000000_x.sql\n`], 'dry_run_list_unrecognized_item'],
      [['', `${H}\n${bullets(MIGRATIONS)}\nnote 20990101000000_Upper.SQL\n`], 'dry_run_list_stray_names'],
    ]
    for (const [[out, errText], label] of refusals) expect(err(() => dryRunList(out, errText)).label, label).toBe(label)
  })

  it('migrate refuses a dry run with an extra, missing or duplicated file', () => {
    const H = 'Would push these migrations:'
    for (const names of [[...MIGRATIONS, '20990101000000_extra.sql'], MIGRATIONS.slice(0, 4), [...MIGRATIONS.slice(0, 4), MIGRATIONS[3]]]) {
      rmSync(runDir, { recursive: true }); mkdirSync(runDir, { mode: 0o700 }); chmodSync(runDir, 0o700)
      const s = stub([...pinOk, opOk, proof({ stdout: 'PASS' }), quiet({ stdout: 'PASS' }),
        dry({ stdout: 'Finished supabase db push.\n', stderr: `${H}\n${names.map(m => ` • ${m}`).join('\n')}\n` })])
      expect(err(() => migrate(ctxFor(PROD, s.run), { pin: PIN })).label).toBe('dry_run_list_mismatch')
    }
  })
})

describe('push: the scanned commit is the pushed commit, to the release repository URL', () => {
  const rules = (over = {}) => [
    { when: is('git', 'rev-parse', '--verify', `${SHA}^{commit}`), res: { stdout: `${SHA}\n` } },
    { when: is('git', 'config', '--get-regexp'), res: over.rewrite ?? { status: 1 } },
    { when: is('git', 'remote', 'get-url', 'origin'), res: over.fetchUrl ?? { stdout: `${APPROVED_REMOTE}\n` } },
    { when: is('git', 'remote', 'get-url', '--push'), res: over.pushUrl ?? { stdout: `${APPROVED_REMOTE}\n` } },
    { when: is('git', 'fetch', APPROVED_REMOTE, 'refs/heads/main'), res: over.fetch ?? { status: 0 } },
    { when: is('git', 'rev-parse', '--verify', 'FETCH_HEAD^{commit}'), res: { stdout: `${BASE}\n` } },
    { when: is('git', 'merge-base'), res: over.anc ?? { status: 0 } },
    { when: is('git', 'diff', BASE, SHA), res: over.diff ?? { stdout: '+ harmless change\n' } },
    { when: is('git', 'push', APPROVED_REMOTE), res: over.push ?? { status: 0 } },
    { when: is('git', 'ls-remote', APPROVED_REMOTE), res: over.remote ?? { stdout: `${BASE}\trefs/heads/main\n` } },
  ]
  it('pushes exactly <sha>:refs/heads/main to the literal release URL after a fresh fetch, ancestor check and clean scan', () => {
    const s = stub(rules())
    expect(push(ctxFor(PROD, s.run), { sha: SHA })).toEqual({ ok: true, pushed: SHA, from: BASE, remote: APPROVED_REMOTE })
    expect(s.calls.find(c => c.args[0] === 'push').args).toEqual(['push', APPROVED_REMOTE, `${SHA}:refs/heads/main`])
    expect(s.calls.find(c => c.args[0] === 'fetch').args).toEqual(['fetch', APPROVED_REMOTE, 'refs/heads/main'])
  })
  it('refuses destination drift, rewrites, non-fast-forward, scan errors and secret-like text before pushing', () => {
    const cases = [
      [{ rewrite: { status: 0, stdout: 'url.git@evil:.insteadof https://github.com/' } }, 'git_url_rewrite_configured'],
      [{ rewrite: { status: 128 } }, 'git_config_error'],
      [{ fetchUrl: { stdout: 'https://github.com/someone/fork.git' } }, 'origin_is_not_the_release_repository'],
      [{ pushUrl: { stdout: 'git@github.com:someone/fork.git' } }, 'origin_is_not_the_release_repository'],
      [{ anc: { status: 1 } }, 'not_fast_forward'], [{ anc: { status: 128 } }, 'merge_base_error'],
      [{ diff: { status: 128, stdout: '' } }, /^command_failed:git diff/], [{ diff: { stdout: '+ key sb_secret_abcdef\n' } }, 'secret_like_strings:1'],
      [{ fetch: { status: 1 } }, /^command_failed:git fetch/]]
    for (const [over, want] of cases) {
      const s = stub(rules(over))
      const e = err(() => push(ctxFor(PROD, s.run), { sha: SHA }))
      if (want instanceof RegExp) expect(e.label).toMatch(want); else expect(e.label).toBe(want)
      expect(s.calls.some(c => c.args[0] === 'push')).toBe(false)
      expect(e.message).not.toContain('sb_secret_abcdef')
    }
    expect(err(() => push(ctxFor(PROD, stub([]).run), { sha: 'HEAD' })).label).toBe('full_sha_required')
  })
  it('a failed push is reconciled against the remote', () => {
    expect(err(() => push(ctxFor(PROD, stub(rules({ push: { status: 1 } })).run), { sha: SHA })).label).toBe('push_failed_remote_unchanged')
    const now = err(() => push(ctxFor(PROD, stub(rules({ push: { status: 1 }, remote: { stdout: `${SHA}\trefs/heads/main` } })).run), { sha: SHA }))
    expect(now.exitCode).toBe(AMBIGUOUS)
    const lost = err(() => push(ctxFor(PROD, stub(rules({ push: { status: 1 }, remote: { status: 2 } })).run), { sha: SHA }))
    expect([lost.label, lost.exitCode]).toEqual(['push_outcome_unknown', AMBIGUOUS])
  })
})

describe('smoke target preflight (offline, before any request)', () => {
  let repo
  beforeEach(() => { repo = path.join(root, 'repo'); mkdirSync(repo) })
  const envFile = text => writeFileSync(path.join(repo, '.env'), text)
  const nodeRule = { when: is('node'), res: { status: 0 } }

  it('runs smoke-production.mjs only when both origins are the approved targets, without TF_PROD_URL', () => {
    envFile(`VITE_SUPABASE_URL=https://${PROD.ref}.supabase.co\nVITE_SUPABASE_ANON_KEY=secret-anon\n`)
    const s = stub([nodeRule])
    const ctx = makeContext({ target: PROD, run: s.run, runDir, repo, env: { HOME: home, TF_PROD_URL: 'https://project-trustflow.vercel.app' } })
    expect(smoke(ctx)).toEqual({ ok: true, app: 'https://project-trustflow.vercel.app', supabase: `${PROD.ref}.supabase.co` })
    expect(s.calls).toHaveLength(1)
    expect(s.calls[0].args).toEqual(['--import', SMOKE_PRELOAD, SMOKE_SCRIPT])
    expect(s.calls[0].env.TF_PROD_URL).toBeUndefined()
    expect(Object.keys(s.calls[0].env).sort()).toEqual(['HOME'])
    expect(s.calls[0].stdio).toBe('inherit')
  })

  it('a changed or missing preload, and NODE_* startup input, never reach a smoke child', () => {
    envFile(`VITE_SUPABASE_URL=https://${PROD.ref}.supabase.co\n`)
    const s = stub([nodeRule])
    const changed = makeContext({ target: PROD, run: s.run, runDir, repo, env: { HOME: home }, smokePreloadSha256: H(4) })
    expect(err(() => smoke(changed)).label).toBe('smoke_preload_changed')
    expect(s.calls).toEqual([])
    const ok = stub([nodeRule])
    smoke(makeContext({ target: PROD, run: ok.run, runDir, repo, env: { HOME: home, PATH: '/usr/bin', NODE_OPTIONS: '--require /tmp/evil.js',
      NODE_EXTRA_CA_CERTS: '/tmp/ca', NODE_TLS_REJECT_UNAUTHORIZED: '0', HTTPS_PROXY: 'http://proxy' } }))
    expect(Object.keys(ok.calls[0].env).sort()).toEqual(['HOME', 'PATH'])
    expect(SMOKE_PRELOAD_SHA256).toBe(sha(readFileSync(SMOKE_PRELOAD)))
  })

  it('refuses with no child started, never echoing the configured value', () => {
    const cases = [
      [`VITE_SUPABASE_URL=https://${E2E.ref}.supabase.co\n`, {}, 'smoke_supabase_origin_not_approved'],
      [`VITE_SUPABASE_URL=https://${PROD.ref}.supabase.co\nVITE_SUPABASE_URL=https://evil.example\n`, {}, 'smoke_supabase_origin_not_approved'],
      [`VITE_SUPABASE_URL=http://${PROD.ref}.supabase.co\n`, {}, 'smoke_supabase_origin_not_approved'],
      ['OTHER=1\n', {}, 'smoke_supabase_origin_not_approved'],
      [`VITE_SUPABASE_URL=https://${PROD.ref}.supabase.co\n`, { TF_PROD_URL: 'https://preview.example' }, 'smoke_app_origin_not_approved'],
      [null, {}, 'smoke_env_file_missing'],
    ]
    for (const [text, env, label] of cases) {
      rmSync(path.join(repo, '.env'), { force: true })
      if (text !== null) envFile(text)
      const s = stub([nodeRule])
      const e = err(() => smoke(makeContext({ target: PROD, run: s.run, runDir, repo, env: { HOME: home, ...env } })))
      expect(e.label).toBe(label)
      expect(e.message).not.toMatch(/evil|yqjtaw|preview/)
      expect(s.calls).toEqual([])
    }
  })
})

describe('smoke request-time pin (preload in the child)', () => {
  it('allows only the approved production origins and turns redirects into errors', async () => {
    const seen = []
    const base = async (input, init) => { seen.push({ url: String(input), redirect: init.redirect }); return new Response('ok') }
    const f = pinSmokeFetch(base)
    for (const o of SMOKE_ORIGINS) await f(`${o}/x?y=1`, { method: 'POST' })
    expect(seen.map(x => x.redirect)).toEqual(['error', 'error'])
    for (const bad of [`https://${E2E.ref}.supabase.co/x`, 'https://project-trustflow-git-x.vercel.app/', 'http://project-trustflow.vercel.app/',
      'https://fqgpzhwvvfsxswlnbbgg.supabase.co.evil.example/', 'not a url']) {
      await expect(f(bad)).rejects.toThrow(/refused a destination/)
    }
    expect(seen).toHaveLength(2)
  })
})

describe('E2E privilege evidence (R14-0c → R14-5)', () => {
  it('query-sql reports the digest R14-0c records; readE2ePrivs accepts only that digest and the privs.sql shape', () => {
    const s = stub([opOk, { when: is('psql'), res: { stdout: PRIVS_TEXT.trimEnd() } }])
    const r = querySql(ctxFor(E2E, s.run), 'privs.sql', 'e2e')
    expect(r.sha256).toBe(sha(PRIVS_TEXT))
    expect(readE2ePrivs(r.file, r.sha256)).toBe(PRIVS_TEXT)
    const p = path.join(root, 'x.txt')
    const cases = [
      [PRIVS_TEXT.replace(/\n$/, ''), 'e2e_privs_malformed'],
      [PRIVS_TEXT.replace('|postgres|', '|postgres|x|'), 'e2e_privs_malformed'],
      [PRIVS_TEXT.replace('|t|search_path', '|yes|search_path'), 'e2e_privs_malformed'],
      [PRIVS_TEXT + PRIVS_TEXT.split('\n')[0] + '\n', 'e2e_privs_function_set_mismatch'],
      [PRIVS_TEXT.split('\n').slice(1).join('\n'), 'e2e_privs_function_set_mismatch'],
    ]
    for (const [text, label] of cases) {
      writeFileSync(p, text)
      expect(err(() => readE2ePrivs(p, sha(text))).label, label).toBe(label)
    }
    expect(PRIVS_FUNCTIONS).toHaveLength(21)
  })
})

describe('acceptance comparators (R14-1, R14-7)', () => {
  const list = rows => ({ stdout: JSON.stringify(rows) })
  it('baseline-functions requires exactly the 6 pre-Row 14 slugs', () => {
    expect(baselineFunctions(ctxFor(PROD, stub([{ when: is('supabase', 'functions', 'list'), res: list(fnRows()) }]).run), 'b0')).toEqual({ ok: true, functions: 6 })
    const extra = [...fnRows(), { slug: 'delegated-counterpart-read', version: 1, status: 'ACTIVE', verify_jwt: true, ezbr_sha256: H(9) }]
    expect(err(() => baselineFunctions(ctxFor(PROD, stub([{ when: is('supabase', 'functions', 'list'), res: list(extra) }]).run), 'b1')).label)
      .toBe('baseline_function_set_mismatch')
    expect(B0_SLUGS).toEqual(FUNCS)
  })
  it('verify-final: B0 ∪ 2 new routes, 6 targets at the E2E ezbr, untouched functions byte-equal to B0', () => {
    snapshot('b0', norm(fnRows()))
    const e2eFile = path.join(root, 'fn-e2e-m3.json')
    const e2e = TARGET_FUNCTIONS.map((slug, i) => ({ slug, version: 40 + i, status: 'ACTIVE', verify_jwt: true, ezbr_sha256: H(i + 5) }))
    writeFileSync(e2eFile, JSON.stringify(e2e))
    const finalRows = over => {
      const rows = fnRows(Object.fromEntries(TARGET_FUNCTIONS.filter(f => FUNCS.includes(f)).map(f => [f, { version: 90, ezbr_sha256: e2e.find(x => x.slug === f).ezbr_sha256 }])))
      for (const f of ['delegated-counterpart-accept', 'delegated-counterpart-read']) rows.push({ slug: f, version: 1, status: 'ACTIVE', verify_jwt: true, ezbr_sha256: e2e.find(x => x.slug === f).ezbr_sha256 })
      return over ? over(rows) : rows
    }
    const check = (rows, label) => err(() => verifyFinal(ctxFor(PROD, stub([{ when: is('supabase', 'functions', 'list'), res: list(rows) }]).run), { label, b0Label: 'b0', e2eFile }))
    expect(verifyFinal(ctxFor(PROD, stub([{ when: is('supabase', 'functions', 'list'), res: list(finalRows()) }]).run), { label: 'f0', b0Label: 'b0', e2eFile }))
      .toEqual({ ok: true, functions: 8 })
    expect(check(finalRows(r => r.filter(f => f.slug !== 'delegated-counterpart-read')), 'f1').label).toBe('final_function_set_mismatch')
    expect(check(finalRows(r => r.map(f => f.slug === 'log-event' ? { ...f, ezbr_sha256: H(1) } : f)), 'f2').label).toBe('final_ezbr_mismatch:log-event')
    expect(check(finalRows(r => r.map(f => f.slug === 'delegated-owner-read' ? { ...f, version: 99 } : f)), 'f3').label).toBe('untouched_function_changed:delegated-owner-read')
    writeFileSync(e2eFile, JSON.stringify(e2e.filter(f => f.slug !== 'log-event')))
    expect(check(finalRows(), 'f4').label).toBe('e2e_target_missing:log-event')
  })
})

describe('query-sql saves catalog output privately', () => {
  it('writes the output 0600 under the label', () => {
    const s = stub([opOk, { when: is('psql'), res: { stdout: 'public.x()|t|search_path=""|postgres|f|f|f|t\n' } }])
    const r = querySql(ctxFor(E2E, s.run), 'privs.sql', 'e2e')
    expect(path.basename(r.file)).toBe('e2e-privs.txt')
    expect(statSync(r.file).mode & 0o777).toBe(0o600)
    expect(s.calls[0].args).toEqual(['read', E2E.passwordRef])
    expect(s.calls[1].args.join(' ')).toContain(`host=db.${E2E.ref}.supabase.co`)
  })
})

it('R14Error carries the ambiguous exit code', () => {
  expect(new R14Error('x', AMBIGUOUS).exitCode).toBe(3)
})
