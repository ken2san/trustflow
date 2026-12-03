import { describe, it, expect } from 'vitest'
import { markKey, readMark, writeMark, clearMark, defaultMarkStorage } from '../../src/lib/issueOutcomeMark.js'

const DEAL = '11111111-1111-4111-8111-111111111111'
const OWNER = '44444444-4444-4444-8444-444444444444'
const OTHER = '55555555-5555-4555-8555-555555555555'
const ATTEMPT = '66666666-6666-4666-8666-666666666666'
const AT = '2026-12-02T15:00:00.000Z'

const memStorage = () => {
  const m = new Map()
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: k => { m.delete(k) },
    map: m,
  }
}
const inFlight = { warned: false, warnAt: null, attempt: ATTEMPT, attemptAt: AT }
const warning = { warned: true, warnAt: AT, attempt: null, attemptAt: null }

describe('issue outcome mark (sessionStorage, non-secret)', () => {
  it('round-trips a record and reads back exactly what was written', () => {
    const storage = memStorage()
    expect(readMark(DEAL, OWNER, storage)).toEqual({ ok: true, record: null })
    expect(writeMark(DEAL, OWNER, inFlight, storage)).toBe(true)
    expect(readMark(DEAL, OWNER, storage)).toEqual({ ok: true, record: inFlight })
    expect(writeMark(DEAL, OWNER, { ...warning, attempt: ATTEMPT, attemptAt: AT }, storage)).toBe(true)
    expect(readMark(DEAL, OWNER, storage).record).toEqual({ ...warning, attempt: ATTEMPT, attemptAt: AT })
  })

  it('stores only the version, the warning and the attempt: nothing secret', () => {
    const storage = memStorage()
    writeMark(DEAL, OWNER, { ...inFlight, token: 'x', secret: 'y', scopes: ['read'] }, storage)
    const stored = JSON.parse(storage.map.get(markKey(DEAL, OWNER)))
    expect(Object.keys(stored).sort()).toEqual(['attempt', 'attemptAt', 'v', 'warnAt', 'warned'])
  })

  it('reports a failed write when the readback differs, and a failed read or write when storage throws', () => {
    const lying = { ...memStorage(), getItem: () => 'something else', setItem: () => {} }
    expect(writeMark(DEAL, OWNER, inFlight, lying)).toBe(false)
    const throwing = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('quota') }, removeItem: () => { throw new Error('x') } }
    expect(writeMark(DEAL, OWNER, inFlight, throwing)).toBe(false)
    expect(readMark(DEAL, OWNER, throwing)).toEqual({ ok: false })
    expect(clearMark(DEAL, OWNER, throwing)).toBe(false)
    expect(readMark(DEAL, OWNER, null)).toEqual({ ok: false })
    expect(writeMark(DEAL, OWNER, inFlight, null)).toBe(false)
  })

  it('reads a value it did not write as a warning with an unknown time, never as no mark', () => {
    const storage = memStorage()
    const key = markKey(DEAL, OWNER)
    const unreadable = { warned: true, warnAt: null, attempt: null, attemptAt: null }
    for (const raw of [
      'not json', '{}', 'null', '[]',
      JSON.stringify({ v: 1, warnAt: AT, attempt: null, attemptAt: null }),
      JSON.stringify({ v: 2, warned: false, warnAt: null, attempt: null, attemptAt: null }),
      JSON.stringify({ v: 2, warned: true, warnAt: AT, attempt: 'NOT-A-UUID', attemptAt: AT }),
      JSON.stringify({ v: 2, warned: true, warnAt: AT, attempt: ATTEMPT, attemptAt: null }),
      JSON.stringify({ v: 2, warned: 'yes', warnAt: AT, attempt: null, attemptAt: null }),
      JSON.stringify({ v: 2, warned: true, warnAt: 'soon', attempt: null, attemptAt: null }),
      JSON.stringify({ ...warning, v: 2, token: 'leak' }),
    ]) {
      storage.map.set(key, raw)
      expect(readMark(DEAL, OWNER, storage), raw).toEqual({ ok: true, record: unreadable })
    }
  })

  it('keys the mark by contract and issuer, so another account reads none', () => {
    const storage = memStorage()
    writeMark(DEAL, OWNER, warning, storage)
    expect(readMark(DEAL, OTHER, storage)).toEqual({ ok: true, record: null })
    expect(markKey(DEAL, OWNER)).toBe(`tf.credentialIssue.v2:${DEAL}:${OWNER}`)
  })

  it('clears and confirms the record is gone', () => {
    const storage = memStorage()
    writeMark(DEAL, OWNER, warning, storage)
    expect(clearMark(DEAL, OWNER, storage)).toBe(true)
    expect(readMark(DEAL, OWNER, storage)).toEqual({ ok: true, record: null })
  })

  it('has no default storage outside a browser', () => {
    expect(defaultMarkStorage()).toBeNull()
  })
})

describe('issue outcome mark: owner and counterpart kinds are separate (T251)', () => {
  it('keeps the owner key exactly as before, and gives the counterpart its own', () => {
    expect(markKey(DEAL, OWNER)).toBe(`tf.credentialIssue.v2:${DEAL}:${OWNER}`)
    expect(markKey(DEAL, OWNER, 'owner_account')).toBe(`tf.credentialIssue.v2:${DEAL}:${OWNER}`)
    expect(markKey(DEAL, OWNER, 'counterpart_account')).toBe(`tf.credentialIssue.v2:counterpart:${DEAL}:${OWNER}`)
  })

  it('the same account and deal under the two kinds never see each other', () => {
    const storage = memStorage()
    expect(writeMark(DEAL, OWNER, inFlight, storage)).toBe(true)
    expect(readMark(DEAL, OWNER, storage, 'counterpart_account')).toEqual({ ok: true, record: null })
    expect(writeMark(DEAL, OWNER, warning, storage, 'counterpart_account')).toBe(true)
    expect(readMark(DEAL, OWNER, storage).record).toEqual(inFlight)
    expect(clearMark(DEAL, OWNER, storage, 'counterpart_account')).toBe(true)
    expect(readMark(DEAL, OWNER, storage).record).toEqual(inFlight)
  })
})
