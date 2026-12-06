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

// log-event serves owner, guest and delegated writes. Only its delegated path
// counts: delegatedAppend and the pre-dispatch body checks every request
// passes, up to the legacy contract lookup that a grant request never reaches.
function delegatedSource(routeFile) {
  const src = read(routeFile)
  if (!routeFile.includes('log-event')) return src
  const start = src.indexOf('async function delegatedAppend(')
  const end = src.indexOf('// The contract must exist.')
  expect(start, 'delegatedAppend').toBeGreaterThan(-1)
  expect(end, 'legacy path marker').toBeGreaterThan(start)
  // The guest RPC helper sits in that span but is only called on the guest path.
  // Since Row 12 the grant checks (e.g. authority_is_server_derived) live in the
  // shared dispatch that span calls, so that dispatch counts as the route too.
  return src.slice(start, end).replace(/const guestRpcUnavailable = [\s\S]*?\n {2}\}\n/, '')
    + read('supabase/functions/_shared/delegatedCounterpartAppendHandler.ts')
}

// The (error, status) pairs a route's own source can answer: literal
// `json({ error: ... }, NNN)` calls (every quoted word in the error
// expression), the shared refusal constants the route references, and the
// accepted-version words log-event answers as `json({ error: accepted.error }, 409)`.
function answerPairs(routeFile) {
  const src = delegatedSource(routeFile)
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
    expect(DOC).toMatch(/In production, the delegated\s+(?:>\s*)?routes have been checked only with requests they refuse/)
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
    // Answers only the owner or guest path gives are outside the delegated scan.
    for (const legacy of ['404 contract_not_found', '403 not_a_party', '503 guest_append_unavailable']) {
      expect(read(ROUTES.record.file)).toContain(legacy.split(' ')[1])
      expect(appendPairs, legacy).not.toContain(legacy)
    }
  })

  it('allows a resend only for an append that carried a key, and never a new key or grant', () => {
    const retries = DOC.split('**Retries.**')[1].split('\n## ')[0]
    expect(retries).toMatch(/\*\*If the original request carried a nonempty key:\*\*/)
    expect(retries).toMatch(/\*\*If it carried no key:\*\* do not resend it/)
    expect(retries).toMatch(/Never add a key, change it, or switch to another grant/)
    // A negative read never clears an unkeyed write (Codex T216): the read can
    // be capped, and the original can still be between its two RPCs.
    expect(retries).toMatch(/Absence alone never\s+clears an ambiguous write/)
    expect(retries).toMatch(/established, independently of a read, that the first request\s+ended without a commit\. Otherwise stop and ask the owner to reconcile/)
    expect(retries).toMatch(/a resend can record a second event/)
    expect(retries).not.toMatch(/would record a second event|once you know it is not there/)
    // Grounded in the server: with a null key the replay lookup answers 'none'.
    expect(read('supabase/migrations/20261124130000_delegated_owner_append.sql'))
      .toMatch(/if p_idempotency_key is null then\s+return jsonb_build_object\('status', 'none'\)/)
  })

  it('the agent protocol states the v5 preimage the server builds', () => {
    const v5 = section(PROTOCOL, '### v5 delegated events')
    const listed = v5.split('in this order:')[1].split('\n\n')[1]
    expect([...listed.matchAll(/`([a-z_]+)`/g)].map(m => m[1])).toEqual([...V5_KEYS])
    expect(v5).toContain(`\`"${V5_DOMAIN}"\``)
    expect(v5).toMatch(/exactly these 13 keys/)
    expect(V5_KEYS.length).toBe(13)
    expect(v5).toMatch(/The other twelve are the stored row's inputs, `hash_version` included as\s+the stored integer `5`/)
    expect(v5).toMatch(/carries a non-null\s+`credential_id` or `issuer_kind` is invalid evidence/)
    expect(v5).toMatch(/an absent\s+`agreement_hash` is missing, not null/)
    expect(v5).toMatch(/offset hours 00–23 and minutes 00–59 \(not `-00:00`\)/)
    expect(v5).toMatch(/converted to UTC, which must also fall in years 0001–9999/)
  })

  it('the agent protocol checks v5 links and agreement by position', () => {
    const v5 = section(PROTOCOL, '### v5 delegated events')
    // Links (eventVerifyV5.ts verifyEventsV5): GENESIS only from a known start
    // and before any stored digest; valid digests advance, absent ones leave
    // the expectation, malformed ones make the next link unknown.
    expect(v5).not.toMatch(/whatever\s+its version/)
    expect(v5).toMatch(/starts as `GENESIS` only when the read starts at the deal's\s+first event/)
    expect(v5).toMatch(/links to `GENESIS` only if no\s+earlier row stored an `event_hash`; after a hashed v1 row it links to that\s+row's hash/)
    expect(v5).toMatch(/A row with no stored\s+`event_hash` \(null or absent\) leaves the expectation unchanged/)
    expect(v5).toMatch(/A present but\s+malformed `event_hash` makes the next link indeterminate/)
    expect(v5).toMatch(/links are\s+indeterminate, never passed, until a row's valid stored `event_hash` sets\s+the expectation/)
    // Agreement (checkV5Agreement): a known pre-acceptance null passes without
    // a snapshot; an unknown position never turns a mismatch into indeterminate.
    expect(v5).toMatch(/`agreement_hash: null`,\s+which passes even when no accepted snapshot exists yet/)
    expect(v5).toMatch(/An explicit null there is invalid/)
    expect(v5).toMatch(/Position unknown[\s\S]*?a cited digest is still compared when the accepted\s+digest is available\.\s+A different digest is a mismatch, which fails; an\s+equal one is\s+indeterminate, never passed/)
    expect(v5).not.toMatch(/indeterminate, never passed, even when\s+a digest happens to match/)
    // A rejected anchor (resolveAcceptance) skips the comparison (Codex T217).
    expect(v5).toMatch(/More than one acceptance event in the read[^)]*\) rejects the anchor: agreement is indeterminate for\s+every row, never passed, and no digest is compared/)
    expect(v5).not.toMatch(/or\s+holds more than one\)/)
    expect(v5).not.toMatch(/Check `dod_hash` and `agreement_hash` as for v4/)
    expect(v5).toMatch(/receipt`[^.]*can be absent \(`null`\), and its verdict can be indeterminate/)
  })

})
