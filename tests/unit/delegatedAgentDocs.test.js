import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { GRANT_HEADER, PUBLISHABLE_TOKEN } from '../../supabase/functions/_shared/delegatedAuth.ts'
import { DELEGATED_TYPES } from '../../supabase/functions/_shared/delegatedEvent.ts'
import { V5_KEYS, V5_DOMAIN } from '../../supabase/functions/_shared/eventCanonicalV5.ts'
import * as client from '../../scripts/lib/delegatedClient.mjs'

// Pins the delegated-agent guide (public/delegated-agent-access.md, served at
// /delegated-agent-access.md because Vite copies public/ to the site root) and
// the public documents that point to it, to the server code, the way
// tests/unit/shownTerms.test.js pins the published spec. Every documented
// (route, status, error) triple must be one that route's source can answer.

const GUIDE_PATH = 'public/delegated-agent-access.md'
const DOC = readFileSync(GUIDE_PATH, 'utf8')
const LLMS = readFileSync('public/llms.txt', 'utf8')
const PROTOCOL = readFileSync('public/agent-protocol.md', 'utf8')
const read = f => readFileSync(f, 'utf8')

const section = (text, heading) => {
  const start = text.indexOf(`\n${heading}\n`)
  expect(start, heading).toBeGreaterThan(-1)
  const level = heading.match(/^#+/)[0]
  const rest = text.slice(start + heading.length + 2)
  const next = rest.search(new RegExp(`\\n#{1,${level.length}} `))
  return next === -1 ? rest : rest.slice(0, next)
}

// The (error, status) pairs a route's own source can answer: literal
// `json({ error: ... }, NNN)` calls (every quoted word in the error
// expression), the shared refusal constants the route references, and the
// accepted-version words log-event answers as `json({ error: accepted.error }, 409)`.
function answerPairs(routeFile) {
  const src = read(routeFile)
  const pairs = new Set()
  for (const m of src.matchAll(/json\(\{\s*error:([^}]*)\},\s*(\d{3})\)/g)) {
    for (const w of m[1].matchAll(/'([a-z_]+)'/g)) pairs.add(`${m[2]} ${w[1]}`)
  }
  const constants = [read('supabase/functions/_shared/delegatedAuth.ts'), src].join('\n')
  for (const m of constants.matchAll(/export const ([A-Z_]+) = \{ error: '([a-z_]+)', status: (\d{3}) \}/g)) {
    if (new RegExp(`\\b${m[1]}\\b`).test(src.replace(m[0], ''))) pairs.add(`${m[3]} ${m[2]}`)
  }
  if (/json\(\{ error: accepted\.error \}, 409\)/.test(src)) {
    for (const m of read('supabase/functions/_shared/eventRecord.ts').matchAll(/error: '(accepted_version_[a-z]+)'/g)) {
      pairs.add(`409 ${m[1]}`)
    }
  }
  return pairs
}

const ROUTES = {
  read: { path: '/functions/v1/delegated-owner-read', file: 'supabase/functions/delegated-owner-read/index.ts' },
  record: { path: '/functions/v1/log-event', file: 'supabase/functions/log-event/index.ts' },
}

const rows = table => [...table.matchAll(/^\| (read|record) \| (\d{3}) \| ([^|]*)\|/gm)]
  .map(m => ({ route: m[1], status: m[2], words: [...m[3].matchAll(/`([a-z_]+)`/g)].map(w => w[1]) }))

describe('the delegated agent guide is published and states its production status', () => {
  it('is served from public/, not kept only under docs/', () => {
    expect(existsSync(GUIDE_PATH)).toBe(true)
    expect(existsSync('docs/api/delegated-agent-access.md')).toBe(false)
  })

  it('states production availability and the recorded verification limit, not the pre-release status', () => {
    expect(DOC).toMatch(/\*\*Status: enabled in production since 2026-11-28\.\*\*/)
    expect(DOC).toMatch(/In production only refusals\s+(?:>\s*)?have been checked so far/)
    expect(DOC).not.toMatch(/E2E only|Not available in production|draft|unpublished/i)
  })

  it('is linked from llms.txt and the agent protocol, and llms.txt no longer denies a scoped credential', () => {
    expect(LLMS).toContain('(/delegated-agent-access.md)')
    expect(PROTOCOL).toContain('(/delegated-agent-access.md)')
    expect(LLMS).not.toMatch(/No per-agent scoped/)
    expect(LLMS).not.toMatch(/Once Stage A is applied/)
  })
})

describe('the guide matches the server', () => {
  it('names the grant header and publishable key grammar the server admits', () => {
    expect(client.GRANT_HEADER).toBe(GRANT_HEADER)
    expect(client.PUBLISHABLE_TOKEN.source).toBe(PUBLISHABLE_TOKEN.source)
    const calling = section(DOC, '## Calling with a grant')
    expect(calling).toContain(`\`${GRANT_HEADER}\``)
    expect(calling).toContain('`sb_publishable_…`')
    expect(calling).toMatch(/no `Authorization` header and no `x-guest-access-token`/)
    const token = `${'a'.repeat(8)}-${'b'.repeat(4)}-${'c'.repeat(4)}-${'d'.repeat(4)}-${'e'.repeat(12)}.${'f'.repeat(64)}`
    expect(client.GRANT_TOKEN.test(token)).toBe(true)
    expect(section(DOC, '## Getting a grant')).toContain(`The whole value is ${token.length} characters`)
  })

  it('lists exactly the delegated event types, and the scope excludes acceptance and management', () => {
    const what = section(DOC, '## What a grant is')
    const list = what.split('- **Scopes:**')[1].split('\n\n')[0]
    const types = [...list.matchAll(/`([a-z]+\.[a-z]+)`/g)].map(m => m[1]).sort()
    expect(types).toEqual([...DELEGATED_TYPES].sort())
    expect(what).not.toMatch(/`accept`/)
    expect(what).toMatch(/\*\*Not covered:\*\* accepting an agreement, creating a deal, and issuing,\s+listing or revoking grants/)
  })

  it('maps each operation to the route and scope the server uses', () => {
    const map = section(DOC, '### Where a grant reads and writes')
    expect(map).toMatch(new RegExp(`\\| Read the deal \\| \`POST ${ROUTES.read.path}\` \\| \`read\` \\|`))
    expect(map).toMatch(new RegExp(`\\| Record an event \\| \`POST ${ROUTES.record.path}\` \\| that event type \\|`))
    for (const { path, file } of Object.values(ROUTES)) {
      expect(existsSync(file), path).toBe(true)
      expect(path).toBe(`/functions/v1/${file.split('/')[2]}`)
    }
  })

  it('every documented route, status and error is one that route answers', () => {
    const answers = section(DOC, '## Answers')
    const documented = rows(answers)
    expect(documented.length).toBeGreaterThan(15)
    for (const route of Object.keys(ROUTES)) {
      const pairs = answerPairs(ROUTES[route].file)
      for (const row of documented.filter(r => r.route === route)) {
        if (row.words.length === 0) continue
        for (const w of row.words) expect(pairs, `${route} ${row.status} ${w}`).toContain(`${row.status} ${w}`)
      }
    }
    // The answers an agent most needs are documented with their status.
    const has = (route, status, word) => documented.some(r => r.route === route && r.status === status
      && (word === null ? r.words.length === 0 : r.words.includes(word)))
    expect(has('read', '200', null)).toBe(true)
    expect(has('record', '201', null)).toBe(true)
    expect(has('record', '200', null)).toBe(true)
    for (const route of ['read', 'record']) expect(has(route, '403', 'delegation_refused'), route).toBe(true)
    expect(has('read', '503', 'delegated_read_unavailable')).toBe(true)
    expect(has('record', '503', 'delegated_append_unavailable')).toBe(true)
    expect(has('record', '409', 'idempotency_key_in_use')).toBe(true)
    // Role and state are separate from the uniform grant refusal.
    expect(has('record', '403', 'wrong_party_for_event_type')).toBe(true)
    expect(has('record', '409', 'wrong_state_for_event_type')).toBe(true)
    // The success statuses are the ones the routes send.
    expect(read(ROUTES.read.file)).toMatch(/status: 200, headers: \{ \.\.\.cors/)
    expect(read(ROUTES.record.file)).toMatch(/json\(\{ event, deduplicated: false \}, 201\)/)
    expect(read(ROUTES.record.file)).toMatch(/json\(\{ event, deduplicated: true \}, 200\)/)
  })

  it('the answer pin itself refuses a wrong status or a wrong route', () => {
    const appendPairs = answerPairs(ROUTES.record.file)
    const readPairs = answerPairs(ROUTES.read.file)
    expect(appendPairs).not.toContain('409 delegation_refused')
    expect(readPairs).not.toContain('503 delegated_append_unavailable')
    expect(appendPairs).not.toContain('503 delegated_read_unavailable')
    expect(readPairs).toContain('405 method_not_allowed')
  })

  it('the agent protocol states the v5 preimage the server builds', () => {
    const v5 = section(PROTOCOL, '### v5 delegated events')
    const listed = v5.split('in this order:')[1].split('\n\n')[1]
    expect([...listed.matchAll(/`([a-z_]+)`/g)].map(m => m[1])).toEqual([...V5_KEYS])
    expect(v5).toContain(`\`"${V5_DOMAIN}"\``)
    expect(v5).toMatch(/exactly these 13 keys/)
    expect(V5_KEYS.length).toBe(13)
  })
})
