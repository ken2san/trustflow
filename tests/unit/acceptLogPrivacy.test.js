import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, chmodSync, rmSync, realpathSync, readFileSync, statSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { writePrivacy, PRIVACY_FILE } from '../../scripts/agents/accept-log-privacy.mjs'
import { ClientError } from '../../scripts/lib/delegatedClient.mjs'

// privacy.json builder, offline, invented fixture input only.

const ADDRESS = 'Invented.Counterpart@Example.test'
let dir
const writePrivate = (name, content) => {
  writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
  chmodSync(path.join(dir, name), 0o600)
}
const input = (over = {}) => ({ project_ref: 'yqjtawffpesplqyurlpj', run: 'r11-6-test', approved_earner_user_id: 'x',
  invited_hirer_email: ADDRESS, counterpart_lookup: { normalized_email: ADDRESS.toLowerCase() }, ...over })
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tf-log-privacy-')))
  chmodSync(dir, 0o700)
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
const privacy = () => JSON.parse(readFileSync(path.join(dir, PRIVACY_FILE), 'utf8'))
const exists = () => { try { statSync(path.join(dir, PRIVACY_FILE)); return true } catch { return false } }

describe('privacy.json builder (invented fixture input, offline)', () => {
  it('writes the invited address and no guest tokens, 0600', () => {
    writePrivate('fixture-input.json', input())
    expect(writePrivacy({ dir })).toBe('published')
    expect(privacy()).toEqual({ counterpart_address: ADDRESS, guest_tokens: [] })
    expect(statSync(path.join(dir, PRIVACY_FILE)).mode & 0o7777).toBe(0o600)
  })

  it('accepts an input without counterpart_lookup', () => {
    writePrivate('fixture-input.json', input({ counterpart_lookup: undefined }))
    expect(writePrivacy({ dir })).toBe('published')
  })

  it.each([
    ['a missing address', { invited_hirer_email: undefined }, 'malformed:fixture-input.json'],
    ['a non-address', { invited_hirer_email: 'not an address' }, 'malformed:fixture-input.json'],
    ['a lookup for another address', { counterpart_lookup: { normalized_email: 'other@example.test' } }, 'address_mismatch'],
  ])('writes nothing on %s', (_l, over, label) => {
    writePrivate('fixture-input.json', input(over))
    expect(writePrivacy({ dir })).toBe(label)
    expect(exists()).toBe(false)
  })

  it('accepts an existing privacy.json only when it matches exactly (address case-insensitive, no guest tokens)', () => {
    writePrivate('fixture-input.json', input())
    writePrivate(PRIVACY_FILE, { counterpart_address: ADDRESS.toUpperCase(), guest_tokens: [] })
    expect(writePrivacy({ dir })).toBe('exists_verified')
  })

  it.each([
    ['another address', { counterpart_address: 'other@example.test', guest_tokens: [] }],
    ['guest tokens present', { counterpart_address: ADDRESS, guest_tokens: ['invented-guest-token'] }],
    ['guest tokens missing', { counterpart_address: ADDRESS }],
    ['an extra key', { counterpart_address: ADDRESS, guest_tokens: [], note: 'x' }],
    ['not an object', [ADDRESS]],
  ])('refuses (and never overwrites) an existing privacy.json with %s', (_l, existing) => {
    writePrivate('fixture-input.json', input())
    writePrivate(PRIVACY_FILE, existing)
    expect(writePrivacy({ dir })).toBe('existing_mismatch')
    expect(privacy()).toEqual(existing)
  })

  it('refuses an existing privacy.json that cannot be read safely', () => {
    writePrivate('fixture-input.json', input())
    writePrivate(PRIVACY_FILE, { counterpart_address: ADDRESS, guest_tokens: [] })
    chmodSync(path.join(dir, PRIVACY_FILE), 0o644)
    expect(writePrivacy({ dir })).toBe('existing_unreadable')
  })

  it('refuses an unsafe, missing, symlinked, malformed or oversized input', () => {
    expect(() => writePrivacy({ dir })).toThrow(/missing/)
    writePrivate('fixture-input.json', input())
    chmodSync(path.join(dir, 'fixture-input.json'), 0o644)
    expect(() => writePrivacy({ dir })).toThrow(/unsafe_file/)
    rmSync(path.join(dir, 'fixture-input.json'))
    writePrivate('real.json', input())
    symlinkSync(path.join(dir, 'real.json'), path.join(dir, 'fixture-input.json'))
    expect(() => writePrivacy({ dir })).toThrow(/missing/)
    rmSync(path.join(dir, 'fixture-input.json'))
    writePrivate('fixture-input.json', '{not json')
    expect(() => writePrivacy({ dir })).toThrow(/malformed/)
    writePrivate('fixture-input.json', 'x'.repeat(70_000))
    expect(() => writePrivacy({ dir })).toThrow(/oversized/)
    chmodSync(dir, 0o755)
    expect(() => writePrivacy({ dir })).toThrow(ClientError)
    chmodSync(dir, 0o700)
    expect(exists()).toBe(false)
  })

  it('the CLI prints READY or a label, never the address', () => {
    const script = path.resolve('scripts/agents/accept-log-privacy.mjs')
    writePrivate('fixture-input.json', input())
    const out = execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, encoding: 'utf8' })
    expect(out.trim()).toBe('privacy: READY')
    const again = execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, encoding: 'utf8' })
    expect(again.trim()).toBe('privacy: EXISTS (verified to match)')
    writePrivate(PRIVACY_FILE, { counterpart_address: 'other@example.test', guest_tokens: [] })
    let bad
    try { execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, TF_CHANNEL_DIR: dir }, stdio: 'pipe' }) } catch (e) { bad = e }
    expect(bad?.status).toBe(1)
    expect(String(bad.stdout)).toContain('privacy: FAIL (existing_mismatch)')
    expect(String(bad.stdout) + String(bad.stderr)).not.toContain('other@example.test')
    for (const o of [out, again]) expect(o.toLowerCase()).not.toContain(ADDRESS.toLowerCase())
  })
})
