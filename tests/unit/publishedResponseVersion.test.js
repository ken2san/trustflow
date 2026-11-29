import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { requestedResponseVersion } from '../../supabase/functions/_shared/guestResponse.ts'

// The public agent documents ship with the frontend, but guest-contract-events
// ships separately. Response version 2 is deployed (production v15, T22), so
// the documents describe both versions as served, with version 1 the default,
// and keep the later refusal of unversioned requests as future behaviour
// (Codex T214). When that flip ships, change the documents and this test together.

const protocol = readFileSync('public/agent-protocol.md', 'utf8')
const llms = readFileSync('public/llms.txt', 'utf8')
const section = protocol.slice(protocol.indexOf('### Guest response versions'))
  .split('\n### ')[0]
const at = q => requestedResponseVersion(`https://x.test/functions/v1/guest-contract-events${q}`)

describe('published guest response versions, after the version 2 function release', () => {
  it('says both versions are served, version 1 by default', () => {
    expect(section).toMatch(/\*\*Status: versions 1 and 2 are both served\.\*\*/)
    expect(section).toMatch(/gets version 1, the default/)
    expect(llms).toMatch(/Response version 1 is the\s+default; version 2 is served on request with `\?response_version=2`/)
    for (const text of [section, llms]) {
      expect(text).not.toMatch(/planned and not yet deployed|planned,\s+not deployed|ignores\s+`\?response_version=2`/)
    }
    expect(at('')).toEqual({ ok: true, version: 1 })
    expect(at('?response_version=2')).toEqual({ ok: true, version: 2 })
  })

  it('keeps the warning about the version 1 trust_model label', () => {
    expect(section).toMatch(/Those values name the hash format only\. They do not\s+identify who wrote an event/)
    expect(llms).toMatch(/`trust_model: "server_attested"` names the hash format, not who\s+wrote an event/)
  })

  it('states the version errors the function returns, and the flip as future behaviour', () => {
    expect(section).toMatch(/other than `2` \(no leading zeros\) is `400 unsupported_response_version`/)
    expect(section).toMatch(/duplicate, empty or otherwise malformed value is\s+`400 invalid_response_version`/)
    expect(at('?response_version=3')).toMatchObject({ ok: false, status: 400, error: 'unsupported_response_version' })
    for (const q of ['?response_version=', '?response_version=02', '?response_version=2&response_version=2']) {
      expect(at(q), q).toMatchObject({ ok: false, status: 400, error: 'invalid_response_version' })
    }
    expect(section).toMatch(/will be\s+refused with `400 response_version_required`/)
    expect(section).not.toMatch(/Planned errors/)
  })

  it('documents the version 2 recorded credential beside unchanged provenance', () => {
    expect(section).toMatch(/copies the stored\s+`payload\._authentication\.credential` when that is a nonblank string/)
    expect(section).toMatch(/does not validate the label, and it does not prove that a grant\s+was used/)
  })

  it('labels the 500-row cap rule as version 1 and keeps v5 blocks exact', () => {
    expect(protocol).toMatch(/In response version 1,\s+`chain\.truncated` means the 500-row cap was reached/)
    expect(protocol).not.toMatch(/`chain\.truncated` means the 500-row cap was\s+reached, including exactly 500; no guest/)
    expect(section).toMatch(/An input that is not\s+recorded is absent, never synthesized as null; an input recorded as null\s+stays null/)
    expect(section).toMatch(/a malformed row carrying a non-null\s+credential id or issuer kind/)
    // The contract_id fallback qualifies "exact copy" in the same sentence (Codex T217).
    expect(section).toMatch(/is an exact copy of the\s+recorded values of the twelve format 5 inputs[^.]*, except that `contract_id` comes from the\s+deal the guest token resolves to when the row lacks it\./)
    // Legacy dispatch: only a non-null authority value leaves the v1–v4 rules.
    expect(protocol).toMatch(/or carrying a non-null `credential_id` or `issuer_kind`, follows/)
  })
})
