import { describe, it, expect, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {
  parseYaml, checkTree, YamlError, APPROVED_FILE, GATE_FILE, GATE_COMMAND, SECRET_NAME,
} from '../../scripts/check-production-boundary.mjs'

// Runbook P0 / R2: the boundary checker runs over synthetic fixture trees in a
// temporary directory, never over the real repository. Every fixture is inert
// text; nothing here holds a real credential or reaches a network.

const SCRIPT = path.resolve(__dirname, '../../scripts/check-production-boundary.mjs')
// The shipped gate workflow is a fixture input: the tree must contain it, and it must pass its own rules.
const GATE = readFileSync(path.resolve(__dirname, '../..', GATE_FILE), 'utf8')

const BENIGN = `name: lint
on:
  push:
    branches: [main]
  pull_request:
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
`

const PRODUCTION = `name: sign-checkpoint-production
on:
  workflow_dispatch:
permissions:
  contents: read
jobs:
  sign:
    runs-on: ubuntu-latest
    environment: production-rehearsal
    steps:
      - uses: actions/checkout@v4
      - run: node scripts/trigger-sign-checkpoint.mjs
        env:
          ${SECRET_NAME}: \${{ secrets.${SECRET_NAME} }}
`

const dirs = []
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }) })

/** A temporary tree holding the gate and the given files (path → text; null leaves a default out). */
function tree(files = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'tf-boundary-'))
  dirs.push(root)
  const all = { [GATE_FILE]: GATE, '.github/workflows/lint.yml': BENIGN, ...files }
  for (const [rel, text] of Object.entries(all)) {
    if (text === null) continue
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
    writeFileSync(path.join(root, rel), text)
  }
  return root
}

const check = files => checkTree(tree(files))
const gateWith = (from, to) => {
  if (!GATE.includes(from)) throw new Error(`fixture: gate text not found: ${from}`)
  return GATE.replace(from, to)
}
const workflow = jobBody => `on: push
jobs:
  j:
    runs-on: ubuntu-latest
${jobBody}`

describe('parseYaml (strict subset)', () => {
  it('reads mappings, compact and indented sequences, flow sequences, quoted scalars and comments', () => {
    const doc = parseYaml(`# comment
---
name: "a \\"b\\" \\u0041"
on:
  push:
    branches: [main, 'rel-1']   # trailing comment
  pull_request:
jobs:
  x:
    steps:
    - uses: actions/checkout@v4
      with:
        k: 'it''s'
    -   run: echo hi # not part of the value
    - plain
    - {}
`)
    expect(doc.name).toBe('a "b" A')
    expect(doc.on.push.branches).toEqual(['main', 'rel-1'])
    expect(doc.on.pull_request).toBeNull()
    expect(doc.jobs.x.steps).toEqual([
      { uses: 'actions/checkout@v4', with: { k: "it's" } },
      { run: 'echo hi' },
      'plain',
      {},
    ])
  })

  it('reads literal block scalars with each chomping indicator', () => {
    const doc = parseYaml('a: |\n  one\n    two\n\n  # three\nb: |-\n  x\nc: |+\n  y\n\nd: x\n')
    expect(doc).toEqual({ a: 'one\n  two\n\n# three\n', b: 'x', c: 'y\n\n', d: 'x' })
  })

  it.each([
    ['an anchor and alias', 'a: &x 1\nb: *x\n'],
    ['a tag', 'a: !!str 1\n'],
    ['a merge key', 'a:\n  <<: 1\n'],
    ['a folded scalar', 'a: >\n  x\n'],
    ['a non-empty flow mapping', 'a: {b: 1}\n'],
    ['a nested flow sequence', 'a: [[1]]\n'],
    ['a second document', 'a: 1\n---\nb: 2\n'],
    ['a directive', '%YAML 1.2\n---\na: 1\n'],
    ['a duplicate key', 'a: 1\na: 2\n'],
    ['a tab in indentation', 'a:\n\tb: 1\n'],
    ['a multi-line plain scalar', 'a: one\n  two\n'],
    ['a multi-line quoted scalar', 'a: "one\n  two"\n'],
    ['a complex key', '? a\n: 1\n'],
    ['an explicit block indentation indicator', 'a: |2\n  x\n'],
    ['a plain scalar holding ": "', 'a: b: c\n'],
    ['a byte-order mark', '\ufeffa: 1\n'],
    ['an empty document', '# nothing\n'],
  ])('rejects %s', (_, source) => {
    expect(() => parseYaml(source)).toThrow(YamlError)
  })
})

describe('checkTree: a clean tree', () => {
  it('passes with the gate, a benign workflow and the approved production workflow', () => {
    const result = check({ [APPROVED_FILE]: PRODUCTION })
    expect(result).toEqual({ ok: true, violations: [], workflows: 3 })
  })

  it('fails when the gate workflow is missing', () => {
    expect(check({ [GATE_FILE]: null }).violations).toEqual([`${GATE_FILE}: missing`])
  })

  it('fails when .github holds a symbolic link', () => {
    const root = tree()
    symlinkSync('lint.yml', path.join(root, '.github/workflows/alias.yml'))
    expect(checkTree(root).violations).toEqual(['.github/workflows/alias.yml: a symbolic link or special file under .github'])
  })

  it('fails on a workflow it cannot parse', () => {
    const { ok, violations } = check({ '.github/workflows/odd.yml': 'on: push\njobs: &j\n  a: 1\n' })
    expect(ok).toBe(false)
    expect(violations[0]).toMatch(/^\.github\/workflows\/odd\.yml: cannot parse/)
  })
})

describe('checkTree: the trigger secret', () => {
  const other = '.github/workflows/other.yml'
  it.each([
    ['as secrets.NAME', `      - run: x\n        env:\n          V: \${{ secrets.${SECRET_NAME} }}\n`],
    ['in lower case', `      - run: x\n        env:\n          V: \${{ secrets.${SECRET_NAME.toLowerCase()} }}\n`],
    ["as secrets['NAME']", `      - run: x\n        env:\n          V: \${{ secrets['${SECRET_NAME}'] }}\n`],
    ['in a comment', `    # ${SECRET_NAME}\n    steps:\n      - run: x\n`],
  ])('is rejected outside the approved file when referenced %s', (_, body) => {
    const { violations } = check({ [other]: workflow(body.startsWith('    #') ? body : `    steps:\n${body}`) })
    expect(violations).toContain(`${other}: ${SECRET_NAME} is referenced outside ${APPROVED_FILE}`)
  })

  it('is rejected in YAML anywhere under .github, not only in workflows', () => {
    const action = '.github/actions/x/action.yml'
    expect(check({ [action]: `inputs:\n  v:\n    default: ${SECRET_NAME}\n` }).violations)
      .toEqual([`${action}: ${SECRET_NAME} is referenced outside ${APPROVED_FILE}`])
  })

  it('is rejected in a .yaml twin of the approved file', () => {
    const twin = APPROVED_FILE.replace(/\.yml$/, '.yaml')
    expect(check({ [twin]: PRODUCTION }).violations).toContain(`${twin}: ${SECRET_NAME} is referenced outside ${APPROVED_FILE}`)
  })

  it.each([
    ['an index expression', "secrets[format('{0}', 'X')]"],
    ['toJSON(secrets)', 'toJSON(secrets)'],
  ])('dynamic access by %s is rejected, in the approved file too', (_, expr) => {
    const body = `    steps:\n      - run: x\n        env:\n          V: \${{ ${expr} }}\n`
    expect(check({ '.github/workflows/other.yml': workflow(body) }).violations.join('\n')).toMatch(/dynamic access to the secrets context/)
    const approved = PRODUCTION.replace('runs-on: ubuntu-latest', `runs-on: ubuntu-latest\n    env:\n      V: \${{ ${expr} }}`)
    expect(check({ [APPROVED_FILE]: approved }).violations.join('\n')).toMatch(/dynamic access to the secrets context/)
  })

  it('allows other named secrets outside the approved file', () => {
    const body = `    steps:\n      - run: x\n        env:\n          V: \${{ secrets.OTHER_TOKEN }}\n`
    expect(check({ '.github/workflows/other.yml': workflow(body) }).ok).toBe(true)
  })

  it('rejects secrets: inherit everywhere, the approved file included', () => {
    const caller = 'on: push\njobs:\n  call:\n    uses: ./.github/workflows/lint.yml\n    secrets: inherit\n'
    expect(check({ '.github/workflows/caller.yml': caller }).violations).toEqual(['.github/workflows/caller.yml: secrets: inherit'])
    const approved = PRODUCTION.replace('    environment:', '    secrets: inherit\n    environment:')
    expect(check({ [APPROVED_FILE]: approved }).violations).toContain(`${APPROVED_FILE}: secrets: inherit`)
  })
})

describe('checkTree: environments', () => {
  const other = '.github/workflows/other.yml'
  it.each([
    ['a production-* name', '    environment: production-rehearsal\n'],
    ['a production-* name in mapping form', '    environment:\n      name: production-scheduled\n      url: https://example.invalid\n'],
    ['an upper-case name', '    environment: Production-Scheduled\n'],
    ['the bare name production', '    environment: production\n'],
  ])('rejects %s outside the approved file', (_, env) => {
    expect(check({ [other]: workflow(`${env}    steps:\n      - run: x\n`) }).violations.join('\n')).toMatch(/is named outside/)
  })

  it('rejects an expression environment anywhere, the approved file included', () => {
    const expr = '    environment: ${{ inputs.target }}\n    steps:\n      - run: x\n'
    expect(check({ [other]: workflow(expr) }).violations).toEqual([`${other}: job j: environment is an expression`])
    const approved = PRODUCTION.replace('environment: production-rehearsal', 'environment: ${{ vars.TARGET }}')
    expect(check({ [APPROVED_FILE]: approved }).violations).toEqual([`${APPROVED_FILE}: job sign: environment is an expression`])
  })

  it('allows a non-production environment elsewhere and a production one in the approved file', () => {
    expect(check({
      [other]: workflow('    environment: staging\n    steps:\n      - run: x\n'),
      [APPROVED_FILE]: PRODUCTION.replace('production-rehearsal', 'production-scheduled'),
    }).ok).toBe(true)
  })
})

describe('checkTree: the approved file cannot be called', () => {
  it.each([
    ['a string', 'on: workflow_call\n'],
    ['a list', 'on: [workflow_dispatch, workflow_call]\n'],
    ['a mapping', 'on:\n  workflow_dispatch:\n  workflow_call:\n'],
  ])('rejects a workflow_call trigger written as %s', (_, on) => {
    const approved = PRODUCTION.replace('on:\n  workflow_dispatch:\n', on)
    expect(check({ [APPROVED_FILE]: approved }).violations).toEqual([`${APPROVED_FILE}: ${APPROVED_FILE} may not have a workflow_call trigger`])
  })

  it.each([
    './.github/workflows/sign-checkpoint-production.yml',
    './.github/workflows/sign-checkpoint-production.yml@main',
    'example-owner/example-repo/.github/workflows/sign-checkpoint-production.yml@v1',
    './.github/workflows/../workflows/Sign-Checkpoint-Production.yaml',
  ])('rejects uses: %s', uses => {
    const caller = `on: push\njobs:\n  call:\n    uses: ${uses}\n`
    expect(check({ '.github/workflows/caller.yml': caller }).violations).toEqual([`.github/workflows/caller.yml: job call uses ${APPROVED_FILE}`])
  })
})

describe('checkTree: the gate workflow keeps its fixed shape', () => {
  it('the shipped gate runs exactly the checker over the tree', () => {
    expect(parseYaml(GATE).jobs['production-boundary'].steps.at(-1)).toEqual({ run: GATE_COMMAND })
    expect(check().ok).toBe(true)
  })

  it.each([
    ['a path filter', ['  push:\n    branches: [main]\n', '  push:\n    branches: [main]\n    paths: [src]\n'], /push has a path filter \(paths\)/],
    ['paths-ignore', ['  pull_request:\n    branches: [main]\n', '  pull_request:\n    branches: [main]\n    paths-ignore: [docs]\n'], /pull_request has a path filter \(paths-ignore\)/],
    ['another branch', ['  push:\n    branches: [main]\n', '  push:\n    branches: [main, dev]\n'], /push must target exactly branches \[main\]/],
    ['a bare pull_request (every base branch)', ['  pull_request:\n    branches: [main]\n', '  pull_request:\n'], /pull_request must be a map with exactly branches \[main\]/],
    ['a bare push (every branch)', ['  push:\n    branches: [main]\n', '  push:\n'], /push must be a map with exactly branches \[main\]/],
    ['a push body that is a list', ['  push:\n    branches: [main]\n', '  push: [main]\n'], /push must be a map with exactly branches \[main\]/],
    ['an extra trigger', ['  push:\n    branches: [main]\n', '  push:\n    branches: [main]\n  workflow_dispatch:\n'], /only triggers must be pull_request and push/],
    ['a missing trigger', ['  pull_request:\n    branches: [main]\n', ''], /only triggers must be pull_request and push/],
    ['an if: on the job', ['    timeout-minutes: 5\n', "    timeout-minutes: 5\n    if: github.actor == 'x'\n"], /the job has an if:/],
    ['an if: on a step', ['      - run: node', "      - if: github.actor == 'x'\n        run: node"], /step 3 has an if:/],
    ['continue-on-error on the job', ['    timeout-minutes: 5\n', '    timeout-minutes: 5\n    continue-on-error: true\n'], /the job has continue-on-error/],
    ['continue-on-error on a step', ['      - run: node', '      - continue-on-error: true\n        run: node'], /step 3 has continue-on-error/],
    ['write permissions', ['  contents: read\n', '  contents: write\n'], /permissions must be exactly contents: read/],
    ['an extra permission', ['  contents: read\n', '  contents: read\n  id-token: write\n'], /permissions must be exactly contents: read/],
    ['permissions write-all', ['permissions:\n  contents: read\n', 'permissions: write-all\n'], /permissions must be exactly contents: read/],
    ['a wider job permission', ['    timeout-minutes: 5\n', '    timeout-minutes: 5\n    permissions:\n      contents: write\n'], /job permissions must be exactly contents: read/],
    ['another command', [GATE_COMMAND, 'node scripts/check-production-boundary.mjs scripts'], /step 3 must be run: node scripts\/check-production-boundary\.mjs \./],
    ['a second run step', [`      - run: ${GATE_COMMAND}`, `      - run: echo ok\n      - run: ${GATE_COMMAND}`], /must have exactly 3 steps/],
    ['an environment variable', [`      - run: ${GATE_COMMAND}`, `      - run: ${GATE_COMMAND}\n        env:\n          NODE_OPTIONS: --require=x`], /step 3 has an unexpected key env/],
    ['a secret', ['      - uses: actions/setup-node@v4\n', '      - uses: actions/setup-node@v4\n        env:\n          T: ${{ secrets.OTHER }}\n'], /expressions are not allowed/],
    ['a checkout of another ref', ['          persist-credentials: false\n', '          persist-credentials: false\n          ref: other\n'], /step 1 must be actions\/checkout with exactly persist-credentials: false/],
    ['a third-party action', ['actions/setup-node@v4', 'example/setup@v1'], /step 2 must be actions\/setup-node with exactly node-version/],
    ['a second job', ['    steps:\n', '    steps:\n      - run: x\n  other:\n    runs-on: ubuntu-latest\n    steps:\n'], /exactly one job, production-boundary/],
    ['a top-level env', ['permissions:\n', 'env:\n  A: b\npermissions:\n'], /unexpected top-level key env/],
  ])('rejects %s', (_, [from, to], message) => {
    const { ok, violations } = check({ [GATE_FILE]: gateWith(from, to) })
    expect(ok).toBe(false)
    expect(violations.join('\n')).toMatch(message)
  })
})

describe('checkTree: the gate job has exactly checkout, setup-node, run, in order (Codex review)', () => {
  const CHECKOUT = '      - uses: actions/checkout@v4\n        with:\n          persist-credentials: false\n\n'
  const SETUP = '      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n\n'
  const RUN = `      - run: ${GATE_COMMAND}\n`
  const withSteps = steps => {
    const at = GATE.indexOf('    steps:\n') + '    steps:\n'.length
    return GATE.slice(0, at) + steps
  }

  it('the shipped gate is exactly that sequence', () => {
    expect(GATE.endsWith(CHECKOUT + SETUP + RUN)).toBe(true)
    expect(check({ [GATE_FILE]: withSteps(CHECKOUT + SETUP + RUN) }).ok).toBe(true)
  })

  it('accepts a step name', () => {
    expect(check({ [GATE_FILE]: withSteps(CHECKOUT.replace('      - uses', '      - name: checkout\n        uses') + SETUP + RUN) }).ok).toBe(true)
  })

  it.each([
    ['the checkout missing', SETUP + RUN, [/exactly 3 steps/, /step 1 must be actions\/checkout/, /step 2 must be actions\/setup-node/]],
    ['setup-node missing', CHECKOUT + RUN, [/exactly 3 steps/, /step 2 must be actions\/setup-node/]],
    ['only the run step', RUN, [/exactly 3 steps/, /step 1 must be actions\/checkout/]],
    ['checkout after setup-node', SETUP + CHECKOUT + RUN, [/step 1 must be actions\/checkout/, /step 2 must be actions\/setup-node/]],
    ['the run before setup-node', CHECKOUT + RUN + SETUP, [/step 2 must be actions\/setup-node/, /step 3 must be run:/]],
    ['a second checkout', CHECKOUT + CHECKOUT + SETUP + RUN, [/exactly 3 steps/, /step 2 must be actions\/setup-node/]],
    ['checkout with no inputs (credentials persisted by default)', CHECKOUT.replace('        with:\n          persist-credentials: false\n', '') + SETUP + RUN, [/step 1 must be actions\/checkout with exactly persist-credentials: false/]],
    ['persist-credentials: true', CHECKOUT.replace('false', 'true') + SETUP + RUN, [/step 1 must be actions\/checkout/]],
    ['persist-credentials as another spelling', CHECKOUT.replace('false', 'False') + SETUP + RUN, [/step 1 must be actions\/checkout/]],
    ['checkout with an extra input', CHECKOUT.replace('false\n', 'false\n          fetch-depth: 0\n') + SETUP + RUN, [/step 1 must be actions\/checkout/]],
    ['setup-node with no inputs', CHECKOUT + SETUP.replace('        with:\n          node-version: 22\n', '') + RUN, [/step 2 must be actions\/setup-node/]],
    ['setup-node with an extra input', CHECKOUT + SETUP.replace('22\n', '22\n          cache: npm\n') + RUN, [/step 2 must be actions\/setup-node/]],
    ['setup-node with a spaced version', CHECKOUT + SETUP.replace('node-version: 22', "node-version: '22 x'") + RUN, [/step 2 must be actions\/setup-node/]],
    ['a run step carrying uses', CHECKOUT + SETUP + RUN.replace('      - run', '      - uses: actions/checkout@v4\n        run'), [/step 3 must be run:/]],
  ])('rejects %s', (_, steps, messages) => {
    const { ok, violations } = check({ [GATE_FILE]: withSteps(steps) })
    expect(ok).toBe(false)
    for (const m of messages) expect(violations.join('\n')).toMatch(m)
  })
})

describe('command line', () => {
  const run = (...args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' }) }
    } catch (e) {
      return { code: e.status, out: e.stdout }
    }
  }

  it('exits 0 on a clean tree, 1 with one line per violation, 2 on a usage error', () => {
    expect(run(tree())).toEqual({ code: 0, out: 'production-boundary: OK (2 workflow files checked)\n' })
    const bad = run(tree({ '.github/workflows/caller.yml': 'on: push\njobs:\n  c:\n    uses: ./x.yml\n    secrets: inherit\n' }))
    expect(bad).toEqual({ code: 1, out: 'production-boundary: .github/workflows/caller.yml: secrets: inherit\nproduction-boundary: FAIL (1 violations)\n' })
    expect(run().code).toBe(2)
    expect(run(path.join(tree(), 'absent')).code).toBe(2)
  })
})
