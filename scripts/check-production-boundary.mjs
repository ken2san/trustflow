#!/usr/bin/env node
// The production boundary check (runbook P0 / R2, T405-3, T406-3).
//
// Scans the tree it is given (one directory argument) and rejects any GitHub
// Actions configuration that could reach the production signer credential or
// a production Environment from outside the one approved workflow file:
//   - an `environment:` that is an expression, or that names `production` or
//     `production-*` outside the approved file;
//   - any reference to TF_CHECKPOINT_TRIGGER_SECRET outside it (any case; a
//     literal, `secrets.NAME` or `secrets['NAME']`), and any dynamic access to
//     the secrets context (`secrets[<expression>]`, `toJSON(secrets)`);
//   - `secrets: inherit`, anywhere;
//   - any `workflow_call` trigger in the approved file, and any `uses:` of it;
//   - a symbolic link anywhere under .github.
// It also holds its own required-check workflow to a fixed shape: the triggers
// `pull_request` and `push` on main with no path filter, `permissions:
// contents: read` and nothing wider, one job `production-boundary` running
// exactly GATE_COMMAND, no `if:`, no `continue-on-error`, no expression.
//
// Workflow files are read with a strict YAML subset parser, Node built-ins
// only: anything it does not understand (anchors, aliases, tags, folded or
// multi-line scalars, flow mappings, several documents, duplicate keys, tabs
// in indentation) is a violation, never a guess.
//
// What it establishes: before merge it is accident prevention. A PR that also
// rewrites this gate runs its own rewritten gate; the trust anchor is PROT
// item 3, which hashes the gate files against the manifest's release section.
//
// USAGE
//   node scripts/check-production-boundary.mjs <dir>
// Exit 0: no violation. Exit 1: violations, one per line. Exit 2: usage error.

import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const APPROVED_FILE = '.github/workflows/sign-checkpoint-production.yml'
export const GATE_FILE = '.github/workflows/production-boundary.yml'
export const GATE_COMMAND = 'node scripts/check-production-boundary.mjs .'
export const SECRET_NAME = 'TF_CHECKPOINT_TRIGGER_SECRET'

const WORKFLOW_DIR = '.github/workflows'
const YAML_FILE = /\.ya?ml$/i
const PRODUCTION_ENVIRONMENT = /^production(-|$)/i
const PRODUCTION_FILE_USE = /(^|\/)\.github\/workflows\/sign-checkpoint-production\.ya?ml$/i
const SECRETS_INHERIT = /secrets\s*:\s*['"]?inherit\b/i
const PLAIN_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

// ── Strict YAML subset ───────────────────────────────────────────────────────

export class YamlError extends Error {
  constructor(line, message) {
    super(line ? `line ${line}: ${message}` : message)
  }
}

const isSeqItem = text => text === '-' || text.startsWith('- ')

/** Reads a single-line quoted scalar starting at text[start]; returns its value and the index after it. */
function readQuoted(text, start, line) {
  const quote = text[start]
  let value = ''
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i]
    if (quote === "'") {
      if (c !== "'") { value += c; continue }
      if (text[i + 1] === "'") { value += "'"; i++; continue }
      return { value, end: i + 1 }
    }
    if (c === '"') return { value, end: i + 1 }
    if (c !== '\\') { value += c; continue }
    const e = text[++i]
    const simple = { '\\': '\\', '"': '"', '/': '/', n: '\n', t: '\t', r: '\r' }
    if (e in simple) { value += simple[e]; continue }
    if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) {
      value += String.fromCharCode(parseInt(text.slice(i + 1, i + 5), 16))
      i += 4
      continue
    }
    throw new YamlError(line, `unsupported escape \\${e ?? ''} in a double-quoted scalar`)
  }
  throw new YamlError(line, 'a quoted scalar must end on its own line')
}

/** Only whitespace or a comment may follow a complete value. */
function expectEnd(rest, line) {
  if (rest.trim() !== '' && !/^\s+#/.test(rest)) throw new YamlError(line, `unexpected text after a value: ${rest.trim()}`)
}

/** The part of a plain scalar before a comment (" #"). */
const stripComment = text => {
  const i = text.search(/(^|\s)#/)
  return (i < 0 ? text : text.slice(0, i)).trim()
}

/** `{key, rest}` for a mapping entry, or null when the text is not one. */
function splitKey(text, line) {
  if (text.startsWith('?')) throw new YamlError(line, 'complex keys are not supported')
  if (text.startsWith('"') || text.startsWith("'")) {
    const { value, end } = readQuoted(text, 0, line)
    const after = text.slice(end)
    if (!/^:(\s|$)/.test(after)) return null
    return { key: value, rest: after.slice(1).trim() }
  }
  const comment = text.search(/(^|\s)#/)
  const colon = text.search(/:(\s|$)/)
  if (colon < 0 || (comment >= 0 && comment < colon)) return null
  const key = text.slice(0, colon).trim()
  if (!PLAIN_KEY.test(key)) throw new YamlError(line, `unsupported key, or a plain scalar containing ": ": ${text}`)
  if (key === '<<') throw new YamlError(line, 'merge keys are not supported')
  return { key, rest: text.slice(colon + 1).trim() }
}

function parseFlowSequence(text, line) {
  const items = []
  let i = 1
  const skip = () => { while (text[i] === ' ') i++ }
  skip()
  if (text[i] === ']') return { value: items, end: i + 1 }
  for (;;) {
    skip()
    if (text[i] === '"' || text[i] === "'") {
      const q = readQuoted(text, i, line)
      items.push(q.value)
      i = q.end
    } else {
      const m = /^[^,\][{}#&*!|>'"%@`]+/.exec(text.slice(i))
      const item = m ? m[0].trim() : ''
      if (item === '' || item.startsWith('- ') || /:(\s|$)/.test(item)) throw new YamlError(line, 'unsupported flow sequence item')
      items.push(item)
      i += m[0].length
    }
    skip()
    if (text[i] === ']') return { value: items, end: i + 1 }
    if (text[i] !== ',') throw new YamlError(line, 'unsupported flow sequence (only plain or quoted scalars, comma separated)')
    i++
    skip()
    if (text[i] === ']') throw new YamlError(line, 'a trailing comma in a flow sequence is not supported')
  }
}

/** A value written on the same line as its key or dash (not a block scalar). */
function parseInline(rest, line) {
  const c = rest[0]
  if (c === '"' || c === "'") {
    const { value, end } = readQuoted(rest, 0, line)
    expectEnd(rest.slice(end), line)
    return value
  }
  if (c === '[') {
    const { value, end } = parseFlowSequence(rest, line)
    expectEnd(rest.slice(end), line)
    return value
  }
  if (c === '{') {
    if (stripComment(rest) !== '{}') throw new YamlError(line, 'flow mappings are not supported (only {})')
    return Object.create(null)
  }
  if (c === '>') throw new YamlError(line, 'folded block scalars (>) are not supported')
  if ('&*!%@`?'.includes(c)) throw new YamlError(line, `unsupported YAML construct starting with ${c}`)
  if (isSeqItem(rest)) throw new YamlError(line, 'a sequence cannot start on the line of its key')
  const value = stripComment(rest)
  if (/:(\s|$)/.test(value)) throw new YamlError(line, `a plain scalar may not contain ": ": ${value}`)
  return value
}

/**
 * Parses the strict subset of YAML used by workflow files: block mappings and
 * sequences, plain and single-line quoted scalars, literal block scalars (|, |-,
 * |+), flow sequences of scalars, {} and comments. Every scalar stays a string;
 * an empty value is null. Throws YamlError on anything else.
 */
export function parseYaml(source) {
  if (source.includes('\0')) throw new YamlError(0, 'NUL byte')
  if (source.charCodeAt(0) === 0xfeff) throw new YamlError(1, 'byte-order mark')
  const text = source.replace(/\r\n/g, '\n')
  if (text.includes('\r')) throw new YamlError(0, 'bare carriage return')
  const lines = text.split('\n')
  let pos = 0
  let pending = null
  let started = false

  const blank = i => lines[i].trim() === ''
  function peek() {
    if (pending) return pending
    for (; pos < lines.length; pos++) {
      const raw = lines[pos]
      if (blank(pos) || raw.trimStart().startsWith('#')) continue
      const indent = raw.length - raw.replace(/^ +/, '').length
      if (raw[indent] === '\t') throw new YamlError(pos + 1, 'tab in indentation')
      const body = raw.slice(indent).trimEnd()
      if (indent === 0 && body.startsWith('%')) throw new YamlError(pos + 1, 'directives are not supported')
      if (indent === 0 && (body === '---' || body.startsWith('--- ') || body === '...')) {
        if (body === '---' && !started) { started = true; continue }
        throw new YamlError(pos + 1, 'only one document is supported')
      }
      return { line: pos + 1, indent, text: body }
    }
    return null
  }
  function consume(l) {
    started = true
    if (l === pending) pending = null
    else pos = l.line
  }

  function blockScalar(header, parentIndent, line) {
    const m = /^\|([+-]?)(\s+#.*)?$/.exec(header)
    if (!m) throw new YamlError(line, `unsupported block scalar header ${header}`)
    let stop = pos
    let contentIndent = null
    const body = []
    for (; stop < lines.length; stop++) {
      if (blank(stop)) { body.push(''); continue }
      const indent = lines[stop].length - lines[stop].replace(/^ +/, '').length
      if (contentIndent === null) {
        if (indent <= parentIndent) break
        contentIndent = indent
      }
      if (indent < contentIndent) break
      body.push(lines[stop].slice(contentIndent))
    }
    pos = stop
    let trailing = 0
    while (body.length && body[body.length - 1] === '') { body.pop(); trailing++ }
    if (!body.length) return ''
    const content = body.join('\n')
    if (m[1] === '-') return content
    if (m[1] === '+') return `${content}\n${'\n'.repeat(trailing)}`
    return `${content}\n`
  }

  function parseChild(parentIndent, compactSequence) {
    const l = peek()
    if (!l) return null
    if (l.indent > parentIndent) return parseBlock(l)
    if (compactSequence && l.indent === parentIndent && isSeqItem(l.text)) return parseSequence(l.indent)
    return null
  }
  function parseBlock(l) {
    return isSeqItem(l.text) ? parseSequence(l.indent) : parseMapping(l.indent)
  }
  function parseValue(rest, indent, line, compactSequence) {
    if (rest === '' || rest.startsWith('#')) return parseChild(indent, compactSequence)
    if (rest.startsWith('|')) return blockScalar(rest, indent, line)
    return parseInline(rest, line)
  }
  function parseMapping(indent) {
    const map = Object.create(null)
    for (;;) {
      const l = peek()
      if (!l || l.indent < indent) return map
      if (l.indent > indent) throw new YamlError(l.line, 'unexpected indentation (multi-line plain scalars are not supported)')
      if (isSeqItem(l.text)) throw new YamlError(l.line, 'a sequence item where a mapping key was expected')
      const entry = splitKey(l.text, l.line)
      if (!entry) throw new YamlError(l.line, `expected "key: value": ${l.text}`)
      consume(l)
      if (Object.hasOwn(map, entry.key)) throw new YamlError(l.line, `duplicate key ${entry.key}`)
      map[entry.key] = parseValue(entry.rest, indent, l.line, true)
    }
  }
  function parseSequence(indent) {
    const items = []
    for (;;) {
      const l = peek()
      if (!l || l.indent < indent) return items
      if (l.indent > indent) throw new YamlError(l.line, 'unexpected indentation (multi-line plain scalars are not supported)')
      if (!isSeqItem(l.text)) return items
      consume(l)
      const after = l.text.slice(1)
      const rest = after.trimStart()
      if (rest === '' || rest.startsWith('#')) { items.push(parseChild(indent, false)); continue }
      if (rest.startsWith('|')) { items.push(blockScalar(rest, indent, l.line)); continue }
      if (isSeqItem(rest) || splitKey(rest, l.line)) {
        pending = { line: l.line, indent: indent + 1 + after.length - rest.length, text: rest }
        items.push(parseBlock(pending))
        continue
      }
      items.push(parseInline(rest, l.line))
    }
  }

  const first = peek()
  if (!first) throw new YamlError(0, 'empty document')
  if (first.indent !== 0) throw new YamlError(first.line, 'the document must start at column 1')
  const doc = parseBlock(first)
  const extra = peek()
  if (extra) throw new YamlError(extra.line, 'unexpected content after the document')
  return doc
}

// ── Policy ───────────────────────────────────────────────────────────────────

const isMap = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const keysOf = v => (isMap(v) ? Object.keys(v) : [])

/** Every scalar string in a parsed value, with the key it sits under. */
function* scalars(value, key = null) {
  if (typeof value === 'string') yield { key, value }
  else if (Array.isArray(value)) for (const v of value) yield* scalars(v, key)
  else if (isMap(value)) for (const k of Object.keys(value)) yield* scalars(value[k], k)
}

/** The expressions in a scalar: every ${{ … }}, and the whole value under an `if:` key. */
function expressionsIn({ key, value }) {
  const found = [...value.matchAll(/\$\{\{([\s\S]*?)\}\}/g)].map(m => m[1])
  if (key === 'if') found.push(value)
  return found
}

/** Violations for one expression's use of the secrets context. */
function secretAccess(expression, approved) {
  const problems = []
  for (const m of expression.matchAll(/secrets/gi)) {
    const before = expression[m.index - 1] ?? ''
    if (/[\w.-]/.test(before) || /\w/.test(expression[m.index + m[0].length] ?? '')) continue
    const tail = expression.slice(m.index + m[0].length)
    const named = /^\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(tail) ?? /^\s*\[\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*\]/.exec(tail)
    if (!named) problems.push(`dynamic access to the secrets context: ${expression.trim()}`)
    else if (!approved && named[1].toUpperCase() === SECRET_NAME) problems.push(`${SECRET_NAME} is referenced outside ${APPROVED_FILE}`)
  }
  return problems
}

function eventsOf(on) {
  if (typeof on === 'string') return [on]
  if (Array.isArray(on) && on.every(e => typeof e === 'string')) return on
  if (isMap(on)) return Object.keys(on)
  return null
}

function usesProductionFile(uses) {
  if (typeof uses !== 'string') return false
  const target = path.posix.normalize(uses.split('@')[0].trim().replace(/^\.\//, ''))
  return PRODUCTION_FILE_USE.test(target)
}

/** Policy violations in one parsed workflow file. */
export function checkWorkflow(rel, doc) {
  const problems = []
  const approved = rel === APPROVED_FILE
  if (!isMap(doc)) return ['a workflow must be a mapping']
  const events = eventsOf(doc.on)
  if (!events) problems.push('unsupported or missing `on:`')
  else if (approved && events.some(e => e.toLowerCase() === 'workflow_call')) problems.push(`${APPROVED_FILE} may not have a workflow_call trigger`)

  if (!isMap(doc.jobs)) problems.push('`jobs:` must be a mapping')
  for (const [id, job] of Object.entries(isMap(doc.jobs) ? doc.jobs : {})) {
    if (!isMap(job)) { problems.push(`job ${id} must be a mapping`); continue }
    if (Object.hasOwn(job, 'environment')) {
      const env = job.environment
      const name = isMap(env) ? env.name : env
      if (typeof name !== 'string' || name.trim() === '') problems.push(`job ${id}: unsupported environment`)
      else if (name.includes('${{')) problems.push(`job ${id}: environment is an expression`)
      else if (!approved && PRODUCTION_ENVIRONMENT.test(name.trim())) problems.push(`job ${id}: environment ${name.trim()} is named outside ${APPROVED_FILE}`)
    }
    if (usesProductionFile(job.uses)) problems.push(`job ${id} uses ${APPROVED_FILE}`)
    if (Object.hasOwn(job, 'steps') && !Array.isArray(job.steps)) problems.push(`job ${id}: steps must be a sequence`)
    for (const step of Array.isArray(job.steps) ? job.steps : []) {
      if (isMap(step) && usesProductionFile(step.uses)) problems.push(`job ${id}: a step uses ${APPROVED_FILE}`)
    }
  }

  for (const s of scalars(doc)) {
    for (const expression of expressionsIn(s)) problems.push(...secretAccess(expression, approved))
  }
  return problems
}

const exactlyMainBranches = trigger => isMap(trigger) && keysOf(trigger).join() === 'branches'
  && Array.isArray(trigger.branches) && trigger.branches.length === 1 && trigger.branches[0] === 'main'
const readOnlyPermissions = p => isMap(p) && keysOf(p).join() === 'contents' && p.contents === 'read'

/**
 * The gate job's steps, required in this order and nothing else (Codex review of
 * T405-3/T406-3): check out the commit under test without persisting the token,
 * set up Node, then run the checker over the checkout.
 */
const GATE_STEPS = Object.freeze([
  { label: 'actions/checkout with exactly persist-credentials: false', uses: /^actions\/checkout@[\w.-]+$/,
    with: { 'persist-credentials': v => v === 'false' } },
  { label: 'actions/setup-node with exactly node-version', uses: /^actions\/setup-node@[\w.-]+$/,
    with: { 'node-version': v => /^[\w.-]+$/.test(v) } },
  { label: `run: ${GATE_COMMAND}`, run: GATE_COMMAND },
])

/** A step equals its expected entry: the same action and exactly the required inputs, or exactly the command. */
function gateStepMatches(step, expected) {
  if (expected.run) return step.run === expected.run && !Object.hasOwn(step, 'uses') && !Object.hasOwn(step, 'with')
  if (Object.hasOwn(step, 'run') || typeof step.uses !== 'string' || !expected.uses.test(step.uses) || !isMap(step.with)) return false
  const keys = keysOf(step.with).sort()
  const required = Object.keys(expected.with).sort()
  return keys.join() === required.join() && required.every(k => typeof step.with[k] === 'string' && expected.with[k](step.with[k]))
}

/** The fixed shape of the gate's own required-check workflow. */
export function checkGateWorkflow(doc) {
  const problems = []
  if (!isMap(doc)) return ['the gate workflow must be a mapping']
  for (const k of keysOf(doc)) if (!['name', 'on', 'permissions', 'jobs'].includes(k)) problems.push(`gate: unexpected top-level key ${k}`)

  const on = doc.on
  const triggers = keysOf(on).sort().join()
  if (triggers !== 'pull_request,push') problems.push('gate: the only triggers must be pull_request and push')
  for (const t of ['pull_request', 'push']) {
    const trigger = isMap(on) ? on[t] : undefined
    if (!isMap(on) || !Object.hasOwn(on, t)) continue // reported once above as a wrong trigger set
    // A bare `pull_request:` (null) runs for every base branch: each body must be a map with exactly branches [main] (Codex T415-3).
    if (!isMap(trigger)) { problems.push(`gate: ${t} must be a map with exactly branches [main]`); continue }
    for (const k of keysOf(trigger)) {
      if (/^(paths|paths-ignore)$/.test(k)) problems.push(`gate: ${t} has a path filter (${k})`)
      else if (k !== 'branches') problems.push(`gate: ${t} has an unexpected filter ${k}`)
    }
    if (!exactlyMainBranches(trigger)) problems.push(`gate: ${t} must target exactly branches [main]`)
  }
  if (!readOnlyPermissions(doc.permissions)) problems.push('gate: permissions must be exactly contents: read')

  const jobs = doc.jobs
  if (keysOf(jobs).join() !== 'production-boundary') problems.push('gate: exactly one job, production-boundary')
  const job = isMap(jobs) ? jobs['production-boundary'] : undefined
  if (isMap(job)) {
    for (const k of keysOf(job)) {
      if (k === 'if') problems.push('gate: the job has an if:')
      else if (k === 'continue-on-error') problems.push('gate: the job has continue-on-error')
      else if (!['runs-on', 'timeout-minutes', 'steps', 'permissions'].includes(k)) problems.push(`gate: unexpected job key ${k}`)
    }
    if (Object.hasOwn(job, 'permissions') && !readOnlyPermissions(job.permissions)) problems.push('gate: job permissions must be exactly contents: read')
    const steps = Array.isArray(job.steps) ? job.steps : []
    if (steps.length !== GATE_STEPS.length) problems.push(`gate: the job must have exactly ${GATE_STEPS.length} steps: ${GATE_STEPS.map(e => e.label).join(', then ')}`)
    steps.forEach((step, i) => {
      if (!isMap(step)) { problems.push(`gate: step ${i + 1} must be a mapping`); return }
      for (const k of keysOf(step)) {
        if (k === 'if') problems.push(`gate: step ${i + 1} has an if:`)
        else if (k === 'continue-on-error') problems.push(`gate: step ${i + 1} has continue-on-error`)
        else if (!['name', 'uses', 'with', 'run'].includes(k)) problems.push(`gate: step ${i + 1} has an unexpected key ${k}`)
      }
      if (Object.hasOwn(step, 'name') && typeof step.name !== 'string') problems.push(`gate: step ${i + 1} name must be a string`)
      const expected = GATE_STEPS[i]
      if (expected && !gateStepMatches(step, expected)) problems.push(`gate: step ${i + 1} must be ${expected.label}`)
    })
  }
  if ([...scalars(doc)].some(s => s.value.includes('${{'))) problems.push('gate: expressions are not allowed in the gate workflow')
  return problems
}

// ── Tree scan ────────────────────────────────────────────────────────────────

/** Every entry under <root>/.github, as posix paths relative to root; symlinks are reported, not followed. */
function walk(root, rel, out) {
  const abs = path.join(root, rel)
  const stat = lstatSync(abs)
  if (stat.isSymbolicLink()) out.links.push(rel)
  else if (stat.isDirectory()) for (const name of readdirSync(abs).sort()) walk(root, `${rel}/${name}`, out)
  else if (stat.isFile()) out.files.push(rel)
  else out.links.push(rel)
}

/** Checks the tree at `root`; returns `{ ok, violations, workflows }`. */
export function checkTree(root) {
  const violations = []
  const out = { files: [], links: [] }
  let hasGithub = true
  try { lstatSync(path.join(root, '.github')) } catch { hasGithub = false }
  if (hasGithub) walk(root, '.github', out)
  for (const rel of out.links) violations.push(`${rel}: a symbolic link or special file under .github`)

  let workflows = 0
  for (const rel of out.files.filter(f => YAML_FILE.test(f))) {
    const source = readFileSync(path.join(root, rel), 'utf8')
    if (rel !== APPROVED_FILE && source.toUpperCase().includes(SECRET_NAME)) violations.push(`${rel}: ${SECRET_NAME} is referenced outside ${APPROVED_FILE}`)
    if (SECRETS_INHERIT.test(source)) violations.push(`${rel}: secrets: inherit`)
    if (path.posix.dirname(rel) !== WORKFLOW_DIR) continue
    workflows++
    let doc
    try {
      doc = parseYaml(source)
    } catch (e) {
      if (!(e instanceof YamlError)) throw e
      violations.push(`${rel}: cannot parse (${e.message})`)
      continue
    }
    for (const p of checkWorkflow(rel, doc)) violations.push(`${rel}: ${p}`)
    if (rel === GATE_FILE) for (const p of checkGateWorkflow(doc)) violations.push(`${rel}: ${p}`)
  }
  if (!out.files.includes(GATE_FILE)) violations.push(`${GATE_FILE}: missing`)
  const unique = [...new Set(violations)]
  return { ok: unique.length === 0, violations: unique, workflows }
}

export function main(argv, log = console.log) {
  if (argv.length !== 1) { log('usage: node scripts/check-production-boundary.mjs <dir>'); return 2 }
  let isDir = false
  try { isDir = lstatSync(argv[0]).isDirectory() } catch { isDir = false }
  if (!isDir) { log(`production-boundary: not a directory: ${argv[0]}`); return 2 }
  const { ok, violations, workflows } = checkTree(argv[0])
  for (const v of violations) log(`production-boundary: ${v}`)
  log(ok ? `production-boundary: OK (${workflows} workflow files checked)` : `production-boundary: FAIL (${violations.length} violations)`)
  return ok ? 0 : 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main(process.argv.slice(2))
}
