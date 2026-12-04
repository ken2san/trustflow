import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as delegatedClient from '../../scripts/lib/delegatedClient.mjs'

// Focused unit & session/component regression tests for Row 6 (minimal owner
// credential UI):
// - default-off UI exposure (env flag + AgreementView render)
// - lowercase token UUID parity with delegatedAuth.ts & delegatedClient.mjs
// - late issue after SIGNED_OUT (incl. cross-tab), user-id change, or deal switch
// - revoke clears open secret reveal
// - foreign-deal & non-owner list rejection
// - fail-closed issuance_disabled, 30-day cap, zero secret logging

const invoke = vi.fn()
const invokeErrorReason = vi.fn()

vi.mock('../../src/lib/supabase.js', () => ({
  supabase: {
    functions: { invoke: (...a) => invoke(...a) },
    auth: { onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }) },
  },
  invokeErrorReason: (...a) => invokeErrorReason(...a),
}))

const {
  OWNER_SCOPES,
  EXPIRY_PRESETS,
  MAX_GRANT_MS,
  UUID_RE,
  GRANT_TOKEN_RE,
  isOwnerCredentialsUiEnabled,
  canShowOwnerCredentials,
  validateOwnerScopes,
  computeExpiryIso,
  validateExpiryIso,
  formatGrantToken,
  grantStatus,
  credentialErrorMessage,
  listOwnerCredentials,
  issueOwnerCredential,
  revokeOwnerCredential,
  createCredentialSessionController,
  resolveAppAuthChange,
  subscribeAppAuthBoundary,
  mountCredentialPanelSession,
  isCounterpartCredentialsUiEnabled,
  COUNTERPART_SCOPES,
  validateCounterpartScopes,
  emailsMatchC3,
  isGrantForContract,
  listCounterpartCredentials,
  issueCounterpartCredential,
  revokeCounterpartCredential,
  invokeCredentialFunction,
  classifyIssue,
  credentialLimitMessage,
  CREDENTIAL_DEADLINE_MS,
  mountCounterpartCredentialSession,
} = await import('../../src/lib/entryCredentials.js')
const { createClient } = await import('@supabase/supabase-js')
const { createCounterpartAuth } = await import('../../src/lib/counterpartAuth.js')
const { readMark, writeMark, markKey } = await import('../../src/lib/issueOutcomeMark.js')
const http = await import('node:http')

const { default: AgreementView } = await import('../../src/views/AgreementView.jsx')

const DEAL = '11111111-1111-4111-8111-111111111111'
const OTHER_DEAL = '22222222-2222-4222-8222-222222222222'
const GRANT_ID = '33333333-3333-4333-8333-333333333333'
const OWNER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_OWNER_ID = '55555555-5555-4555-8555-555555555555'
const SECRET = 'a'.repeat(64)
const NOW = Date.parse('2026-11-27T12:00:00.000Z')

const deferred = () => {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// In-memory sessionStorage double for the issue mark.
const memStorage = () => {
  const m = new Map()
  return {
    getItem: k => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: k => { m.delete(k) },
    map: m,
  }
}
// The function's own 201, as the pinned SDK returns it.
const created = data => ({ data, error: null, response: new Response(null, { status: 201 }) })
// A non-2xx answer as the pinned SDK returns it: data null, error, response.
const httpError = (status, body) => ({
  data: null,
  error: { name: 'FunctionsHttpError' },
  response: new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
})

beforeEach(() => {
  invoke.mockReset()
  invokeErrorReason.mockReset()
  invokeErrorReason.mockResolvedValue(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Row 6 default-off UI exposure & owner gating', () => {
  const ownerContract = {
    id: DEAL,
    earner_user_id: OWNER_ID,
    project_name: 'Audit deal',
    state: 'TERMS_ACCEPTED',
    performed_by: 'creator',
    dod: ['Deliver work'],
  }

  it('is hidden by default unless VITE_OWNER_CREDENTIALS_UI === "on"', () => {
    for (const env of [{}, { VITE_OWNER_CREDENTIALS_UI: '' }, { VITE_OWNER_CREDENTIALS_UI: 'true' },
      { VITE_OWNER_CREDENTIALS_UI: 'ON' }, { VITE_OWNER_CREDENTIALS_UI: '1' }, { VITE_OWNER_CREDENTIALS_UI: 'false' }]) {
      expect(isOwnerCredentialsUiEnabled(env), JSON.stringify(env)).toBe(false)
    }
    expect(isOwnerCredentialsUiEnabled({ VITE_OWNER_CREDENTIALS_UI: 'on' })).toBe(true)

    // Default-off: canShowOwnerCredentials refuses even for a valid signed-in owner.
    expect(canShowOwnerCredentials({
      agreementSource: 'owner',
      authStatus: 'signed_in',
      authUserId: OWNER_ID,
      contract: ownerContract,
    })).toBe(false)
  })

  it('requires uiEnabled + owner source + signed_in + matching earner_user_id', () => {
    expect(canShowOwnerCredentials({
      uiEnabled: true,
      agreementSource: 'owner',
      authStatus: 'signed_in',
      authUserId: OWNER_ID,
      contract: ownerContract,
    })).toBe(true)

    expect(canShowOwnerCredentials({
      uiEnabled: true,
      agreementSource: 'guest',
      authStatus: 'signed_in',
      authUserId: OWNER_ID,
      contract: ownerContract,
    })).toBe(false)

    expect(canShowOwnerCredentials({
      uiEnabled: true,
      agreementSource: 'owner',
      authStatus: 'anonymous',
      authUserId: OWNER_ID,
      contract: ownerContract,
    })).toBe(false)

    expect(canShowOwnerCredentials({
      uiEnabled: true,
      agreementSource: 'owner',
      authStatus: 'signed_in',
      authUserId: OTHER_OWNER_ID,
      contract: ownerContract,
    })).toBe(false)

    expect(canShowOwnerCredentials({
      uiEnabled: true,
      agreementSource: 'owner',
      authStatus: 'signed_in',
      authUserId: OWNER_ID,
      contract: { ...ownerContract, earner_user_id: undefined },
    })).toBe(false)
  })

  it('AgreementView does not render Agent credentials when hidden by default, and renders when enabled', () => {
    const hiddenHtml = renderToStaticMarkup(React.createElement(AgreementView, {
      contract: ownerContract,
      events: [],
      viewerRole: 'performer',
      canManageCredentials: false,
      ownerUserId: OWNER_ID,
    }))
    expect(hiddenHtml).not.toContain('Agent credentials')

    const shownHtml = renderToStaticMarkup(React.createElement(AgreementView, {
      contract: ownerContract,
      events: [],
      viewerRole: 'performer',
      canManageCredentials: true,
      ownerUserId: OWNER_ID,
    }))
    expect(shownHtml).toContain('Agent credentials')
    expect(shownHtml).toContain('Issue a new owner credential')
  })
})

describe('Row 6 pure validation & lowercase token parity', () => {
  it('exposes only the 7 owner_account scopes and never offers accept', () => {
    const ids = OWNER_SCOPES.map(s => s.id)
    expect(ids).toEqual([
      'read',
      'performance.asserted',
      'performance.accepted',
      'performance.rejected',
      'payment.reported',
      'payment.acknowledged',
      'payment.disputed',
    ])
    expect(ids).not.toContain('accept')
  })

  it('validates owner scopes strictly and rejects empty, duplicate, unknown, and accept', () => {
    expect(validateOwnerScopes(['read', 'performance.asserted'])).toEqual({
      ok: true,
      scopes: ['read', 'performance.asserted'],
    })
    expect(validateOwnerScopes([])).toEqual({ ok: false, reason: 'scopes_required' })
    expect(validateOwnerScopes(null)).toEqual({ ok: false, reason: 'scopes_required' })
    expect(validateOwnerScopes(['accept'])).toEqual({ ok: false, reason: 'invalid_scope' })
    expect(validateOwnerScopes(['read', 'manage'])).toEqual({ ok: false, reason: 'invalid_scope' })
    expect(validateOwnerScopes(['read', 'read'])).toEqual({ ok: false, reason: 'duplicate_scope' })
  })

  it('enforces the 30-day technical expiry cap across presets and custom ISO instants', () => {
    for (const preset of EXPIRY_PRESETS) {
      const res = computeExpiryIso(preset.ms, NOW)
      expect(res.ok, preset.id).toBe(true)
      expect(Date.parse(res.expiresAt)).toBeGreaterThan(NOW)
      expect(Date.parse(res.expiresAt)).toBeLessThanOrEqual(NOW + MAX_GRANT_MS)
    }

    expect(computeExpiryIso(0, NOW)).toEqual({ ok: false, reason: 'expiry_too_short' })
    expect(computeExpiryIso(-1000, NOW)).toEqual({ ok: false, reason: 'expiry_too_short' })
    expect(computeExpiryIso(MAX_GRANT_MS + 1, NOW)).toEqual({ ok: false, reason: 'expiry_exceeds_cap' })

    expect(validateExpiryIso(new Date(NOW + 60_000).toISOString(), NOW).ok).toBe(true)
    expect(validateExpiryIso(new Date(NOW + MAX_GRANT_MS).toISOString(), NOW).ok).toBe(true)
    expect(validateExpiryIso(new Date(NOW).toISOString(), NOW)).toEqual({ ok: false, reason: 'expiry_in_past' })
    expect(validateExpiryIso(new Date(NOW - 1000).toISOString(), NOW)).toEqual({ ok: false, reason: 'expiry_in_past' })
    expect(validateExpiryIso(new Date(NOW + MAX_GRANT_MS + 1000).toISOString(), NOW)).toEqual({
      ok: false,
      reason: 'expiry_exceeds_cap',
    })
    expect(validateExpiryIso('not-a-date', NOW)).toEqual({ ok: false, reason: 'invalid_expiry' })
  })

  it('enforces strict lowercase UUID token parity with delegatedAuth.ts and delegatedClient.mjs', () => {
    const token = formatGrantToken(GRANT_ID, SECRET)
    expect(token).toBe(`${GRANT_ID}.${SECRET}`)
    expect(token.length).toBe(101)
    expect(GRANT_TOKEN_RE.test(token)).toBe(true)
    expect(delegatedClient.GRANT_TOKEN.test(token)).toBe(true)
    expect(UUID_RE.source).toBe(delegatedClient.UUID.source)
    expect(GRANT_TOKEN_RE.source).toBe(delegatedClient.GRANT_TOKEN.source)

    // Pin against server `GRANT_FORMAT` in supabase/functions/_shared/delegatedAuth.ts.
    const authSrc = readFileSync('supabase/functions/_shared/delegatedAuth.ts', 'utf8')
    const match = /const GRANT_FORMAT = \/(.+)\//.exec(authSrc)
    expect(match).not.toBeNull()
    const serverGrantRe = new RegExp(match[1])
    expect(serverGrantRe.test(token)).toBe(true)

    // Uppercase UUID or secret must be rejected (parity with server).
    const upperUuid = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA'
    expect(formatGrantToken(upperUuid, SECRET)).toBeNull()
    expect(serverGrantRe.test(`${upperUuid}.${SECRET}`)).toBe(false)
    expect(formatGrantToken('not-a-uuid', SECRET)).toBeNull()
    expect(formatGrantToken(GRANT_ID, 'short')).toBeNull()
    expect(formatGrantToken(GRANT_ID, 'A'.repeat(64))).toBeNull()
    expect(formatGrantToken(GRANT_ID, null)).toBeNull()
  })

  it('computes grant status fail-closed (revoked > expired > active)', () => {
    const future = new Date(NOW + 3600_000).toISOString()
    const past = new Date(NOW - 3600_000).toISOString()
    expect(grantStatus({ expires_at: future, revoked_at: null }, NOW)).toBe('active')
    expect(grantStatus({ expires_at: future, revoked_at: past }, NOW)).toBe('revoked')
    expect(grantStatus({ expires_at: past, revoked_at: null }, NOW)).toBe('expired')
    expect(grantStatus({ expires_at: 'bad', revoked_at: null }, NOW)).toBe('expired')
  })

  it('maps known errors to fixed text without echoing raw input', () => {
    expect(credentialErrorMessage('issuance_disabled')).toContain('disabled')
    expect(credentialErrorMessage('not_authorized')).toContain('not authorized')
    expect(credentialErrorMessage('expiry_exceeds_cap')).toContain('30 days')
    expect(credentialErrorMessage(`secret_${SECRET}`)).not.toContain(SECRET)
  })
})

describe('listOwnerCredentials, issueOwnerCredential, revokeOwnerCredential', () => {
  const validExpiry = new Date(NOW + 86_400_000).toISOString()

  it('lists grants for the requested deal only and rejects foreign-deal or non-owner rows', async () => {
    expect(await listOwnerCredentials('not-a-uuid')).toEqual({ grants: null, reason: 'invalid_contract', counts: null })
    expect(invoke).not.toHaveBeenCalled()

    const row = {
      id: GRANT_ID,
      contract_id: DEAL,
      issuer_kind: 'owner_account',
      scopes: ['read'],
      created_at: new Date(NOW).toISOString(),
      expires_at: validExpiry,
      revoked_at: null,
    }
    invoke.mockResolvedValue(created({ grants: [row] }))
    expect(await listOwnerCredentials(DEAL)).toEqual({ grants: [row], reason: null, counts: null })

    // Foreign deal row fails closed.
    invoke.mockResolvedValue(created({ grants: [{ ...row, contract_id: OTHER_DEAL }] }))
    expect(await listOwnerCredentials(DEAL)).toEqual({ grants: null, reason: 'invalid_response', counts: null })

    // Counterpart row fails closed.
    invoke.mockResolvedValue(created({ grants: [{ ...row, issuer_kind: 'counterpart_account' }] }))
    expect(await listOwnerCredentials(DEAL)).toEqual({ grants: null, reason: 'invalid_response', counts: null })

    // Unexpected throw fails closed.
    invoke.mockRejectedValue(new Error('network down'))
    expect(await listOwnerCredentials(DEAL)).toEqual({ grants: null, reason: 'error', counts: null })
  })

  it('issues owner_account grant, enforces lowercase UUID + 503 fail-closed, and never logs the secret', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const grant = {
      status: 'issued',
      id: GRANT_ID,
      contract_id: DEAL,
      issuer_id: OWNER_ID,
      issuer_kind: 'owner_account',
      scopes: ['read', 'performance.asserted'],
      expires_at: validExpiry,
    }
    invoke.mockResolvedValue(created({ grant, secret: SECRET }))

    const res = await issueOwnerCredential({
      contractId: DEAL,
      scopes: ['read', 'performance.asserted'],
      expiresAt: validExpiry,
      issuerUserId: OWNER_ID,
      nowMs: NOW,
    })
    expect(res).toEqual({ outcome: 'issued', grant, token: `${GRANT_ID}.${SECRET}`, reason: null, limit: null })
    expect(invoke.mock.calls[0][1].body).toEqual({
      action: 'issue',
      contract_id: DEAL,
      issuer_kind: 'owner_account',
      scopes: ['read', 'performance.asserted'],
      expires_at: validExpiry,
    })
    expect(logSpy).not.toHaveBeenCalled()
    expect(warnSpy).not.toHaveBeenCalled()
    expect(errSpy).not.toHaveBeenCalled()

    // Uppercase grant id in a 201: the server may have issued, so the outcome
    // is unknown and no secret is returned.
    invoke.mockResolvedValue(created({ grant: { ...grant, id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' }, secret: SECRET }))
    expect(await issueOwnerCredential({
      contractId: DEAL,
      scopes: ['read'],
      expiresAt: validExpiry,
      issuerUserId: OWNER_ID,
      nowMs: NOW,
    })).toEqual({ outcome: 'unknown', grant: null, token: null, reason: 'invalid_response', limit: null })

    // 503 issuance_disabled is a confirmed refusal.
    invoke.mockResolvedValue(httpError(503, { error: 'issuance_disabled' }))
    expect(await issueOwnerCredential({
      contractId: DEAL,
      scopes: ['read'],
      expiresAt: validExpiry,
      issuerUserId: OWNER_ID,
      nowMs: NOW,
    })).toEqual({ outcome: 'not_issued', grant: null, token: null, reason: 'issuance_disabled', limit: null })
  })

  it('revokes with exact contract_id and grant id and fails closed on errors', async () => {
    expect(await revokeOwnerCredential({ contractId: 'bad', grantId: GRANT_ID })).toEqual({
      revoked: false,
      reason: 'invalid_contract',
    })
    expect(await revokeOwnerCredential({ contractId: DEAL, grantId: 'bad' })).toEqual({
      revoked: false,
      reason: 'invalid_grant_id',
    })
    expect(invoke).not.toHaveBeenCalled()

    invoke.mockResolvedValue({ data: { status: 'revoked' }, error: null })
    expect(await revokeOwnerCredential({ contractId: DEAL, grantId: GRANT_ID })).toEqual({
      revoked: true,
      reason: null,
    })
    expect(invoke).toHaveBeenCalledWith('manage-entry-agent-credential', {
      body: { action: 'revoke', contract_id: DEAL, id: GRANT_ID },
      signal: expect.any(AbortSignal),
    })
  })
})

describe('Row 6 session controller regressions (sign-out, cross-tab user change, deal switch, revoke)', () => {
  const validExpiry = new Date(NOW + 86_400_000).toISOString()
  const issuedPayload = {
    outcome: 'issued',
    grant: {
      status: 'issued',
      id: GRANT_ID,
      contract_id: DEAL,
      issuer_id: OWNER_ID,
      issuer_kind: 'owner_account',
      scopes: ['read'],
      expires_at: validExpiry,
    },
    token: `${GRANT_ID}.${SECRET}`,
    reason: null,
    limit: null,
  }

  it('discards a late issue response after SIGNED_OUT (incl. cross-tab) without revealing secret or auto-revoking', async () => {
    const pendingIssue = deferred()
    const revokeFn = vi.fn()
    const states = []
    const ctrl = createCredentialSessionController({
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      markStorage: memStorage(),
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null }),
      issueFn: () => pendingIssue.promise,
      revokeFn,
      onState: (s) => states.push(s),
    })

    const issuePromise = ctrl.issue({ scopes: ['read'], expiresAt: validExpiry })
    expect(ctrl.getState().issuing).toBe(true)

    // Cross-tab or same-tab SIGNED_OUT arrives before issue resolves.
    expect(ctrl.handleAuthEvent('SIGNED_OUT', null)).toBe(true)
    expect(ctrl.getState().issuing).toBe(false)
    expect(ctrl.getState().revealed).toBeNull()

    pendingIssue.resolve(issuedPayload)
    const outcome = await issuePromise
    expect(outcome).toEqual({ ok: false, discarded: true })
    expect(ctrl.getState().revealed).toBeNull()
    expect(states.every(s => s.revealed === null)).toBe(true)
    expect(revokeFn).not.toHaveBeenCalled()
  })

  it('discards a late issue response and clears an existing reveal on cross-tab user-id change', async () => {
    const pendingIssue = deferred()
    const revokeFn = vi.fn()
    const ctrl = createCredentialSessionController({
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      markStorage: memStorage(),
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null }),
      issueFn: () => pendingIssue.promise,
      revokeFn,
    })

    const issuePromise = ctrl.issue({ scopes: ['read'], expiresAt: validExpiry })
    // Another account signs in in another tab.
    expect(ctrl.handleAuthEvent('SIGNED_IN', { user: { id: OTHER_OWNER_ID, is_anonymous: false } })).toBe(true)

    pendingIssue.resolve(issuedPayload)
    expect(await issuePromise).toEqual({ ok: false, discarded: true })
    expect(ctrl.getState().revealed).toBeNull()
    expect(revokeFn).not.toHaveBeenCalled()
  })

  it('discards a late issue response on deal switch / unmount (invalidate) without auto-revoking', async () => {
    const pendingIssue = deferred()
    const revokeFn = vi.fn()
    const ctrl = createCredentialSessionController({
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      markStorage: memStorage(),
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null }),
      issueFn: () => pendingIssue.promise,
      revokeFn,
    })

    const issuePromise = ctrl.issue({ scopes: ['read'], expiresAt: validExpiry })
    ctrl.invalidate()
    pendingIssue.resolve(issuedPayload)
    expect(await issuePromise).toEqual({ ok: false, discarded: true })
    expect(ctrl.getState().revealed).toBeNull()
    expect(revokeFn).not.toHaveBeenCalled()
  })

  it('clears an open secret reveal immediately when that grant is revoked', async () => {
    const listFn = vi.fn()
      .mockResolvedValueOnce({
        grants: [{
          id: GRANT_ID, contract_id: DEAL, issuer_kind: 'owner_account',
          scopes: ['read'], expires_at: validExpiry, revoked_at: null,
        }],
        reason: null,
      })
      .mockResolvedValueOnce({
        grants: [{
          id: GRANT_ID, contract_id: DEAL, issuer_kind: 'owner_account',
          scopes: ['read'], expires_at: validExpiry, revoked_at: new Date(NOW).toISOString(),
        }],
        reason: null,
      })
    const ctrl = createCredentialSessionController({
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      markStorage: memStorage(),
      listFn,
      issueFn: vi.fn().mockResolvedValue(issuedPayload),
      revokeFn: vi.fn().mockResolvedValue({ revoked: true, reason: null }),
    })

    const issued = await ctrl.issue({ scopes: ['read'], expiresAt: validExpiry })
    expect(issued.ok).toBe(true)
    expect(ctrl.getState().revealed?.grantId).toBe(GRANT_ID)
    expect(ctrl.getState().revealed?.token).toBe(`${GRANT_ID}.${SECRET}`)

    const revoked = await ctrl.revoke(GRANT_ID)
    expect(revoked.ok).toBe(true)
    expect(ctrl.getState().revealed).toBeNull()
    expect(ctrl.getState().grants[0].revoked_at).toBeTruthy()
  })

  it('clears grants and surfaces error when load receives foreign-deal list rejection', async () => {
    const ctrl = createCredentialSessionController({
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      markStorage: memStorage(),
      listFn: vi.fn().mockResolvedValue({ grants: null, reason: 'invalid_response' }),
    })
    await ctrl.load()
    expect(ctrl.getState().grants).toEqual([])
    expect(ctrl.getState().listError).toContain('unexpected response')
  })
})

describe('Row 6 App-level auth transitions (expired vs anonymous preservation)', () => {
  const signedInOwner = { status: 'signed_in', email: 'owner@example.com', userId: OWNER_ID }
  const expiredAuth = { status: 'expired', email: 'owner@example.com', userId: null }
  const anonymousAuth = { status: 'anonymous', email: null, userId: 'anon-1111' }

  it('preserves expired UX on SIGNED_OUT when an earner email is still remembered (e.g. failed refresh)', () => {
    const res = resolveAppAuthChange(signedInOwner, 'SIGNED_OUT', null, {
      rememberedEmail: 'owner@example.com',
    })
    expect(res).toEqual({
      changed: true,
      clearOwnerState: true,
      nextAuth: { status: 'expired', email: 'owner@example.com', userId: null },
    })
  })

  it('transitions to anonymous on SIGNED_OUT when remembered email was forgotten (explicit sign-out)', () => {
    const res = resolveAppAuthChange(signedInOwner, 'SIGNED_OUT', null, {
      rememberedEmail: null,
    })
    expect(res).toEqual({
      changed: true,
      clearOwnerState: true,
      nextAuth: { status: 'anonymous', email: null, userId: null },
    })
  })

  it('clears owner state and switches user when a different verified user signs in', () => {
    const res = resolveAppAuthChange(
      signedInOwner,
      'SIGNED_IN',
      { user: { id: OTHER_OWNER_ID, email: 'other@example.com', is_anonymous: false } },
      { rememberedEmail: 'owner@example.com' },
    )
    expect(res).toEqual({
      changed: true,
      clearOwnerState: true,
      nextAuth: { status: 'signed_in', email: 'other@example.com', userId: OTHER_OWNER_ID },
    })
  })

  it('clears owner state and preserves expired-vs-anonymous when downgraded to anonymous or null session', () => {
    const expiredRes = resolveAppAuthChange(
      signedInOwner,
      'USER_UPDATED',
      { user: { id: 'anon-9999', is_anonymous: true } },
      { rememberedEmail: 'owner@example.com' },
    )
    expect(expiredRes).toEqual({
      changed: true,
      clearOwnerState: true,
      nextAuth: { status: 'expired', email: 'owner@example.com', userId: null },
    })

    const anonRes = resolveAppAuthChange(signedInOwner, 'USER_UPDATED', null, {
      rememberedEmail: null,
    })
    expect(anonRes).toEqual({
      changed: true,
      clearOwnerState: true,
      nextAuth: { status: 'anonymous', email: null, userId: null },
    })
  })

  it('treats TOKEN_REFRESHED / SIGNED_IN / USER_UPDATED for the same verified user as a no-op', () => {
    const sameSession = { user: { id: OWNER_ID, email: 'owner@example.com', is_anonymous: false } }
    for (const event of ['TOKEN_REFRESHED', 'SIGNED_IN', 'USER_UPDATED']) {
      expect(resolveAppAuthChange(signedInOwner, event, sameSession, {
        rememberedEmail: 'owner@example.com',
      })).toEqual({
        changed: false,
        clearOwnerState: false,
        nextAuth: signedInOwner,
      })
    }
  })

  it('treats INITIAL_SESSION on mount or resubscribe as a no-op across all auth states', () => {
    const sameSession = { user: { id: OWNER_ID, email: 'owner@example.com', is_anonymous: false } }
    expect(resolveAppAuthChange(signedInOwner, 'INITIAL_SESSION', sameSession, {
      rememberedEmail: 'owner@example.com',
    })).toEqual({ changed: false, clearOwnerState: false, nextAuth: signedInOwner })

    expect(resolveAppAuthChange(signedInOwner, 'INITIAL_SESSION', null, {
      rememberedEmail: 'owner@example.com',
    })).toEqual({ changed: false, clearOwnerState: false, nextAuth: signedInOwner })

    expect(resolveAppAuthChange(expiredAuth, 'INITIAL_SESSION', null, {
      rememberedEmail: 'owner@example.com',
    })).toEqual({ changed: false, clearOwnerState: false, nextAuth: expiredAuth })
  })

  it('does not treat an anonymous user with non-null userId as a signed-in owner changing users', () => {
    const anonSession = { user: { id: 'anon-1111', is_anonymous: true } }
    expect(resolveAppAuthChange(anonymousAuth, 'TOKEN_REFRESHED', anonSession)).toEqual({
      changed: false,
      clearOwnerState: false,
      nextAuth: anonymousAuth,
    })
    expect(resolveAppAuthChange(expiredAuth, 'TOKEN_REFRESHED', anonSession, {
      rememberedEmail: 'owner@example.com',
    })).toEqual({
      changed: false,
      clearOwnerState: false,
      nextAuth: expiredAuth,
    })
  })
})

describe('Row 6 actual subscription & component wiring regressions', () => {
  const validExpiry = new Date(NOW + 86_400_000).toISOString()
  const ownerContract = {
    id: DEAL,
    earner_user_id: OWNER_ID,
    project_name: 'Audit deal',
    state: 'TERMS_ACCEPTED',
    performed_by: 'creator',
    dod: ['Deliver work'],
  }

  function createFakeAuthClient() {
    let listener = null
    const unsubscribe = vi.fn(() => { listener = null })
    const onAuthStateChange = vi.fn((cb) => {
      listener = cb
      return { data: { subscription: { unsubscribe } } }
    })
    return {
      authClient: { onAuthStateChange },
      unsubscribe,
      emit: (event, session) => listener?.(event, session),
    }
  }

  it('subscribeAppAuthBoundary wires live auth events, preserves expired UX, clears owner state only, and unsubscribes', () => {
    const { authClient, unsubscribe, emit } = createFakeAuthClient()
    let auth = { status: 'signed_in', email: 'owner@example.com', userId: OWNER_ID }
    let remembered = 'owner@example.com'
    let myContracts = [ownerContract]
    let agreement = { source: 'owner', contract: ownerContract }
    const setAuth = vi.fn((next) => { auth = next })
    const clearOwnerState = vi.fn(() => {
      myContracts = []
      agreement = agreement?.source === 'owner' ? null : agreement
    })

    const cleanup = subscribeAppAuthBoundary({
      authClient,
      getAuth: () => auth,
      getRememberedEmail: () => remembered,
      setAuth,
      clearOwnerState,
    })
    expect(authClient.onAuthStateChange).toHaveBeenCalledTimes(1)

    // INITIAL_SESSION and same-user TOKEN_REFRESHED are no-ops.
    emit('INITIAL_SESSION', { user: { id: OWNER_ID, email: 'owner@example.com', is_anonymous: false } })
    emit('TOKEN_REFRESHED', { user: { id: OWNER_ID, email: 'owner@example.com', is_anonymous: false } })
    expect(setAuth).not.toHaveBeenCalled()
    expect(clearOwnerState).not.toHaveBeenCalled()
    expect(agreement?.source).toBe('owner')

    // Refresh-token failure emits SIGNED_OUT while email is still remembered -> expired + owner cleared.
    emit('SIGNED_OUT', null)
    expect(auth).toEqual({ status: 'expired', email: 'owner@example.com', userId: null })
    expect(myContracts).toEqual([])
    expect(agreement).toBeNull()

    // Explicit sign-out (remembered email cleared) on a guest agreement keeps guest agreement intact.
    auth = { status: 'signed_in', email: 'owner@example.com', userId: OWNER_ID }
    remembered = null
    agreement = { source: 'guest', contract: ownerContract }
    emit('SIGNED_OUT', null)
    expect(auth).toEqual({ status: 'anonymous', email: null, userId: null })
    expect(agreement?.source).toBe('guest')

    // Cleanup unsubscribes so later events do not fire.
    cleanup()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    setAuth.mockClear()
    clearOwnerState.mockClear()
    emit('SIGNED_OUT', null)
    expect(setAuth).not.toHaveBeenCalled()
    expect(clearOwnerState).not.toHaveBeenCalled()
  })

  it('mountCredentialPanelSession wires initial load, live auth invalidation, late-issue discard, and cleanup', async () => {
    const { authClient, unsubscribe, emit } = createFakeAuthClient()
    const pendingIssue = deferred()
    const listFn = vi.fn().mockResolvedValue({ grants: [], reason: null })
    const revokeFn = vi.fn()
    const onAuthInvalidated = vi.fn()
    let latestState = null

    const { controller, cleanup } = mountCredentialPanelSession({
      authClient,
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      onState: (s) => { latestState = s },
      onAuthInvalidated,
      listFn,
      issueFn: () => pendingIssue.promise,
      revokeFn,
      markStorage: memStorage(),
    })

    expect(listFn).toHaveBeenCalledWith(DEAL)
    expect(authClient.onAuthStateChange).toHaveBeenCalledTimes(1)

    // Same-user token refresh must not invalidate the active panel.
    emit('TOKEN_REFRESHED', { user: { id: OWNER_ID, is_anonymous: false } })
    expect(onAuthInvalidated).not.toHaveBeenCalled()

    // In-flight issue invalidated by live SIGNED_OUT event on the wired listener.
    const issuePromise = controller.issue({ scopes: ['read'], expiresAt: validExpiry })
    emit('SIGNED_OUT', null)
    expect(onAuthInvalidated).toHaveBeenCalledTimes(1)
    expect(latestState.revealed).toBeNull()

    pendingIssue.resolve({
      outcome: 'issued',
      grant: {
        status: 'issued',
        id: GRANT_ID,
        contract_id: DEAL,
        issuer_id: OWNER_ID,
        issuer_kind: 'owner_account',
        scopes: ['read'],
        expires_at: validExpiry,
      },
      token: `${GRANT_ID}.${SECRET}`,
      reason: null,
    })
    expect(await issuePromise).toEqual({ ok: false, discarded: true })
    expect(latestState.revealed).toBeNull()
    expect(revokeFn).not.toHaveBeenCalled()

    // Cleanup unsubscribes and invalidates.
    cleanup()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
    onAuthInvalidated.mockClear()
    emit('SIGNED_OUT', null)
    expect(onAuthInvalidated).not.toHaveBeenCalled()
  })

  it('wires App -> AgreementView -> AgentCredentialsPanel default-off, keyed remount, and clipboard warning', () => {
    // End-to-end predicate -> AgreementView render check (default-off vs enabled).
    const defaultOffAllowed = canShowOwnerCredentials({
      agreementSource: 'owner',
      authStatus: 'signed_in',
      authUserId: OWNER_ID,
      contract: ownerContract,
    })
    expect(defaultOffAllowed).toBe(false)
    const defaultHtml = renderToStaticMarkup(React.createElement(AgreementView, {
      contract: ownerContract,
      events: [],
      viewerRole: 'performer',
      canManageCredentials: defaultOffAllowed,
      ownerUserId: OWNER_ID,
    }))
    expect(defaultHtml).not.toContain('Agent credentials')

    const enabledAllowed = canShowOwnerCredentials({
      uiEnabled: true,
      agreementSource: 'owner',
      authStatus: 'signed_in',
      authUserId: OWNER_ID,
      contract: ownerContract,
    })
    expect(enabledAllowed).toBe(true)
    const enabledHtml = renderToStaticMarkup(React.createElement(AgreementView, {
      contract: ownerContract,
      events: [],
      viewerRole: 'performer',
      canManageCredentials: enabledAllowed,
      ownerUserId: OWNER_ID,
    }))
    expect(enabledHtml).toContain('Agent credentials')

    // Source-level wiring pins across App.jsx, AgreementView.jsx, and AgentCredentialsPanel.jsx.
    const appSrc = readFileSync('src/App.jsx', 'utf8')
    const agreementSrc = readFileSync('src/views/AgreementView.jsx', 'utf8')
    const panelSrc = readFileSync('src/components/AgentCredentialsPanel.jsx', 'utf8')

    expect(appSrc).toContain('subscribeAppAuthBoundary({')
    expect(appSrc).toContain('getRememberedEmail: recallEarnerEmail')
    expect(appSrc).toContain('canManageCredentials={canShowOwnerCredentials({')
    expect(agreementSrc).toContain('<AgentCredentialsPanel key={`${contract.id}:${ownerUserId}`} contract={contract} ownerUserId={ownerUserId} />')
    expect(panelSrc).toContain('mountCredentialPanelSession({')
    expect(panelSrc).toContain('scopes={OWNER_SCOPES}')
    expect(panelSrc).toContain("formHeading: 'Issue a new owner credential'")
    // The shared body (S3-4): no Supabase client of its own.
    const bodySrc = readFileSync('src/components/CredentialsPanel.jsx', 'utf8')
    expect(bodySrc).not.toMatch(/lib\/supabase\.js|mountCredentialPanelSession|onAuthStateChange/)
    expect(bodySrc).toContain('Clear your clipboard after pasting.')
    // B4: plain Issue is blocked by the warning; the explicit action goes through the controller.
    expect(bodySrc).toContain('plainIssueBlocked || selectedScopes.length === 0')
    expect(bodySrc).toContain('controller.issueAnyway')
    expect(bodySrc).toContain('disabled={!panel.canIssueAnyway || selectedScopes.length === 0}')
    expect(bodySrc).toContain('Issue a new credential anyway. The earlier request may have created one.')
  })
})

// ── Row 10 Slice 1: counterpart helpers ─────────────────────────────────────
// The server refuses C3, invite, distinct-owner and unconfirmed-email cases
// with one 403 `not_authorized`
// (manage-entry-agent-credential/index.ts, 20261118214020_entry_agent_credentials.sql).
describe('Row 10 counterpart credential helpers', () => {
  const INVITE = 'abcdef66-6666-4666-8666-66666666abcd'
  const validExpiry = new Date(NOW + 86_400_000).toISOString()
  const cpGrant = {
    status: 'issued',
    id: GRANT_ID,
    contract_id: DEAL,
    issuer_id: OWNER_ID,
    issuer_kind: 'counterpart_account',
    scopes: ['read', 'accept'],
    expires_at: validExpiry,
  }

  it('has its own default-off flag, independent of the owner flag', () => {
    expect(isCounterpartCredentialsUiEnabled({})).toBe(false)
    expect(isCounterpartCredentialsUiEnabled(undefined)).toBe(false)
    expect(isCounterpartCredentialsUiEnabled({ VITE_COUNTERPART_CREDENTIALS_UI: 'true' })).toBe(false)
    expect(isCounterpartCredentialsUiEnabled({ VITE_OWNER_CREDENTIALS_UI: 'on' })).toBe(false)
    expect(isCounterpartCredentialsUiEnabled({ VITE_COUNTERPART_CREDENTIALS_UI: 'on' })).toBe(true)
    expect(isOwnerCredentialsUiEnabled({ VITE_COUNTERPART_CREDENTIALS_UI: 'on' })).toBe(false)
  })

  it('offers the owner scopes plus accept, and validates them strictly', () => {
    expect(COUNTERPART_SCOPES.map(s => s.id).sort())
      .toEqual([...OWNER_SCOPES.map(s => s.id), 'accept'].sort())
    expect(COUNTERPART_SCOPES.find(s => s.id === 'accept').note).toMatch(/cannot accept a deal yet/)
    expect(validateCounterpartScopes(['read', 'accept'])).toEqual({ ok: true, scopes: ['read', 'accept'] })
    expect(validateCounterpartScopes([])).toEqual({ ok: false, reason: 'scopes_required' })
    expect(validateCounterpartScopes(['accept', 'accept'])).toEqual({ ok: false, reason: 'duplicate_scope' })
    expect(validateCounterpartScopes(['admin'])).toEqual({ ok: false, reason: 'invalid_scope' })
    // The owner path still refuses accept.
    expect(validateOwnerScopes(['accept'])).toEqual({ ok: false, reason: 'invalid_scope' })
  })

  it('emailsMatchC3 mirrors lower(btrim()) and is false on empty', () => {
    expect(emailsMatchC3('  Alice@Example.COM ', 'alice@example.com')).toBe(true)
    expect(emailsMatchC3('alice@example.com', 'bob@example.com')).toBe(false)
    expect(emailsMatchC3('', '')).toBe(false)
    expect(emailsMatchC3('   ', '   ')).toBe(false)
    expect(emailsMatchC3(null, null)).toBe(false)
    expect(emailsMatchC3(undefined, 'a@b.c')).toBe(false)
    // Postgres btrim strips spaces only, so a tab is not trimmed.
    expect(emailsMatchC3('\ta@b.c', 'a@b.c')).toBe(false)
  })

  it('isGrantForContract defaults to owner_account and checks a named kind', () => {
    const row = { ...cpGrant, revoked_at: null }
    expect(isGrantForContract(row, DEAL)).toBe(false)
    expect(isGrantForContract(row, DEAL, 'counterpart_account')).toBe(true)
    expect(isGrantForContract({ ...row, issuer_kind: 'owner_account' }, DEAL)).toBe(true)
    expect(isGrantForContract({ ...row, issuer_kind: 'owner_account' }, DEAL, 'counterpart_account')).toBe(false)
    expect(isGrantForContract(row, OTHER_DEAL, 'counterpart_account')).toBe(false)
  })

  it('issues with issuer_kind counterpart_account and the invite on the given client, and validates locally first', async () => {
    const cpInvoke = vi.fn().mockResolvedValue(created({ grant: cpGrant, secret: SECRET }))
    const cpClient = { functions: { invoke: cpInvoke } }
    const res = await issueCounterpartCredential({
      client: cpClient, contractId: DEAL, invite: INVITE, scopes: ['read', 'accept'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW,
    })
    expect(res).toEqual({ outcome: 'issued', grant: cpGrant, token: `${GRANT_ID}.${SECRET}`, reason: null, limit: null })
    expect(cpInvoke).toHaveBeenCalledTimes(1)
    expect(invoke).not.toHaveBeenCalled()
    expect(cpInvoke.mock.calls[0][1].body).toEqual({
      action: 'issue',
      contract_id: DEAL,
      issuer_kind: 'counterpart_account',
      scopes: ['read', 'accept'],
      expires_at: validExpiry,
      invite: INVITE,
    })

    cpInvoke.mockClear()
    const base = { client: cpClient, contractId: DEAL, invite: INVITE, scopes: ['read'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW }
    expect((await issueCounterpartCredential({ ...base, contractId: 'bad' })).reason).toBe('invalid_contract')
    expect((await issueCounterpartCredential({ ...base, invite: undefined })).reason).toBe('invite_required')
    expect((await issueCounterpartCredential({ ...base, invite: '' })).reason).toBe('invite_required')
    expect((await issueCounterpartCredential({ ...base, invite: INVITE.toUpperCase() })).reason).toBe('invalid_invite')
    expect((await issueCounterpartCredential({ ...base, invite: 42 })).reason).toBe('invalid_invite')
    expect((await issueCounterpartCredential({ ...base, scopes: ['admin'] })).reason).toBe('invalid_scope')
    expect((await issueCounterpartCredential({
      ...base, expiresAt: new Date(NOW + MAX_GRANT_MS + 1000).toISOString(),
    })).reason).toBe('expiry_exceeds_cap')
    expect(cpInvoke).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })

  it('fails closed on an owner-kind or foreign-deal response, 403 not_authorized and 503', async () => {
    const cpInvoke = vi.fn()
    const cpClient = { functions: { invoke: cpInvoke } }
    const args = { client: cpClient, contractId: DEAL, invite: INVITE, scopes: ['read'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW }
    const unknown = { outcome: 'unknown', grant: null, token: null, reason: 'invalid_response', limit: null }
    cpInvoke.mockResolvedValue(created({ grant: { ...cpGrant, issuer_kind: 'owner_account' }, secret: SECRET }))
    expect(await issueCounterpartCredential(args)).toEqual(unknown)
    cpInvoke.mockResolvedValue(created({ grant: { ...cpGrant, contract_id: OTHER_DEAL }, secret: SECRET }))
    expect(await issueCounterpartCredential(args)).toEqual(unknown)
    cpInvoke.mockResolvedValue(created({ grant: cpGrant, secret: 'A'.repeat(64) }))
    expect(await issueCounterpartCredential(args)).toEqual(unknown)

    cpInvoke.mockResolvedValue(httpError(403, { error: 'not_authorized' }))
    expect(await issueCounterpartCredential(args)).toEqual({ outcome: 'not_issued', grant: null, token: null, reason: 'not_authorized', limit: null })
    cpInvoke.mockResolvedValue(httpError(503, { error: 'issuance_disabled' }))
    expect(await issueCounterpartCredential(args)).toEqual({ outcome: 'not_issued', grant: null, token: null, reason: 'issuance_disabled', limit: null })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('lists counterpart rows only, and revokes on the given client without touching the shared singleton', async () => {
    const cpInvoke = vi.fn()
    const cpClient = { functions: { invoke: cpInvoke } }
    const row = { ...cpGrant, created_at: new Date(NOW).toISOString(), revoked_at: null }
    delete row.status
    cpInvoke.mockResolvedValue(created({ grants: [row] }))
    expect(await listCounterpartCredentials({ contractId: DEAL, client: cpClient })).toEqual({ grants: [row], reason: null, counts: null })
    expect(cpInvoke.mock.calls[0][1].body).toEqual({ action: 'list', contract_id: DEAL })
    cpInvoke.mockResolvedValue(created({ grants: [{ ...row, issuer_kind: 'owner_account' }] }))
    expect(await listCounterpartCredentials({ contractId: DEAL, client: cpClient })).toEqual({ grants: null, reason: 'invalid_response', counts: null })
    expect(await listCounterpartCredentials({ contractId: 'bad', client: cpClient })).toEqual({ grants: null, reason: 'invalid_contract', counts: null })

    cpInvoke.mockReset()
    expect(await revokeCounterpartCredential({ contractId: 'bad', grantId: GRANT_ID, client: cpClient })).toEqual({
      revoked: false, reason: 'invalid_contract',
    })
    expect(await revokeCounterpartCredential({ contractId: DEAL, grantId: 'bad', client: cpClient })).toEqual({
      revoked: false, reason: 'invalid_grant_id',
    })
    expect(cpInvoke).not.toHaveBeenCalled()

    cpInvoke.mockResolvedValue({ data: { status: 'revoked' }, error: null })
    expect(await revokeCounterpartCredential({ contractId: DEAL, grantId: GRANT_ID, client: cpClient })).toEqual({ revoked: true, reason: null })
    expect(cpInvoke.mock.calls[0][1].body).toEqual({ action: 'revoke', contract_id: DEAL, id: GRANT_ID })
    expect(cpInvoke.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)

    cpInvoke.mockResolvedValue(httpError(403, { error: 'not_authorized' }))
    expect(await revokeCounterpartCredential({ contractId: DEAL, grantId: GRANT_ID, client: cpClient })).toEqual({
      revoked: false, reason: 'not_authorized',
    })
    cpInvoke.mockResolvedValue({ data: { status: 'unexpected' }, error: null })
    expect(await revokeCounterpartCredential({ contractId: DEAL, grantId: GRANT_ID, client: cpClient })).toEqual({
      revoked: false, reason: 'invalid_response',
    })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('refuses missing or non-invoke client with no_client and zero requests on all three counterpart helpers (S3-1)', async () => {
    const badClients = [undefined, null, {}, { functions: null }, { functions: {} }, { functions: { invoke: 'nope' } }, 42]
    for (const client of badClients) {
      const label = JSON.stringify(client)
      expect(await listCounterpartCredentials({ contractId: DEAL, client }), `list ${label}`)
        .toEqual({ grants: null, reason: 'no_client', counts: null })
      expect(await issueCounterpartCredential({
        client, contractId: DEAL, invite: INVITE, scopes: ['read'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW,
      }), `issue ${label}`).toEqual({ outcome: 'not_issued', grant: null, token: null, reason: 'no_client', limit: null })
      expect(await revokeCounterpartCredential({ contractId: DEAL, grantId: GRANT_ID, client }), `revoke ${label}`)
        .toEqual({ revoked: false, reason: 'no_client' })
    }
    expect(await listCounterpartCredentials()).toEqual({ grants: null, reason: 'no_client', counts: null })
    expect(await issueCounterpartCredential()).toEqual({ outcome: 'not_issued', grant: null, token: null, reason: 'no_client', limit: null })
    expect(await revokeCounterpartCredential()).toEqual({ revoked: false, reason: 'no_client' })
    expect(invoke).not.toHaveBeenCalled()
  })

  it('uses the given counterpart client rather than the shared singleton on list, issue and revoke (S3-1)', async () => {
    const cpInvoke = vi.fn()
    const cpClient = { functions: { invoke: cpInvoke } }
    const row = { ...cpGrant, created_at: new Date(NOW).toISOString(), revoked_at: null }
    delete row.status

    cpInvoke.mockResolvedValueOnce(created({ grants: [row], live_count: 1, inactive_omitted: 0 }))
    expect(await listCounterpartCredentials({ contractId: DEAL, client: cpClient })).toEqual({
      grants: [row], reason: null, counts: { liveCount: 1, inactiveOmitted: 0 },
    })

    cpInvoke.mockResolvedValueOnce(created({ grant: cpGrant, secret: SECRET }))
    expect(await issueCounterpartCredential({
      client: cpClient, contractId: DEAL, invite: INVITE, scopes: ['read', 'accept'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW,
    })).toEqual({ outcome: 'issued', grant: cpGrant, token: `${GRANT_ID}.${SECRET}`, reason: null, limit: null })

    cpInvoke.mockResolvedValueOnce({ data: { status: 'revoked' }, error: null })
    expect(await revokeCounterpartCredential({ contractId: DEAL, grantId: GRANT_ID, client: cpClient }))
      .toEqual({ revoked: true, reason: null })

    expect(cpInvoke).toHaveBeenCalledTimes(3)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('uses only wire codes and local codes, with counterpart wording opt-in', () => {
    const cp = { issuerKind: 'counterpart_account' }
    const refused = credentialErrorMessage('not_authorized', cp)
    expect(refused).toMatch(/verified email this invite was sent to/)
    expect(refused).toMatch(/owner cannot act as its counterpart/)
    expect(credentialErrorMessage('invite_required', cp)).toMatch(/invite link/)
    expect(credentialErrorMessage('invalid_invite', cp)).toMatch(/invite link/)
    expect(credentialErrorMessage('invalid_scope', cp)).not.toMatch(/owner/)
    expect(credentialErrorMessage('issuance_disabled', cp)).toBe(credentialErrorMessage('issuance_disabled'))
    expect(credentialErrorMessage(`secret_${SECRET}`, cp)).not.toContain(SECRET)
    // The module never names the server refusal codes the stale plan invented.
    const src = readFileSync('src/lib/entryCredentials.js', 'utf8')
    for (const code of ['email_not_confirmed', 'invite_invalid', 'invite_expired', 'email_mismatch']) {
      expect(src, code).not.toContain(`'${code}'`)
    }
    expect(src).not.toContain('tf_grant_')
  })
})

describe('Row 6 owner helpers are unchanged by Row 10', () => {
  it('keeps the owner wording, scopes and gate exactly', () => {
    expect(credentialErrorMessage('not_authorized'))
      .toBe('You are not authorized to manage credentials for this agreement.')
    expect(credentialErrorMessage('invalid_scope'))
      .toBe('One or more selected scopes are not allowed for an owner grant.')
    // An owner caller passing nothing never gets invite wording.
    expect(credentialErrorMessage('invite_required'))
      .toBe('That credential request could not be completed. Try again in a moment.')
    expect(OWNER_SCOPES.map(s => s.id)).not.toContain('accept')
    expect(OWNER_SCOPES).toHaveLength(7)
    expect(isOwnerCredentialsUiEnabled({ VITE_OWNER_CREDENTIALS_UI: 'on' })).toBe(true)
  })

  it('never sends invite or counterpart_account from the owner issue path, and rejects counterpart rows', async () => {
    const validExpiry = new Date(NOW + 86_400_000).toISOString()
    const grant = { status: 'issued', id: GRANT_ID, contract_id: DEAL, issuer_kind: 'owner_account', scopes: ['read'], expires_at: validExpiry }
    invoke.mockResolvedValue(created({ grant, secret: SECRET }))
    await issueOwnerCredential({ contractId: DEAL, scopes: ['read'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW, invite: 'x' })
    const body = invoke.mock.calls[0][1].body
    expect(body).not.toHaveProperty('invite')
    expect(body.issuer_kind).toBe('owner_account')

    invoke.mockResolvedValue(created({ grant: { ...grant, issuer_kind: 'counterpart_account' }, secret: SECRET }))
    expect((await issueOwnerCredential({ contractId: DEAL, scopes: ['read'], expiresAt: validExpiry, issuerUserId: OWNER_ID, nowMs: NOW })).reason)
      .toBe('invalid_response')
  })

  it('keeps owner helpers async: a missing argument rejects rather than throwing', async () => {
    await expect(issueOwnerCredential()).rejects.toThrow()
    expect(listOwnerCredentials()).toBeInstanceOf(Promise)
  })
})

// ── B4: caps, unknown outcomes and the issue mark ───────────────────────────
// Plans: .ada/claude-report-327.md as changed by 329 and 331 (Codex T246 GO).

const B4_EXPIRY = new Date(NOW + 86_400_000).toISOString()
const b4Grant = (over = {}) => ({
  status: 'issued', id: GRANT_ID, contract_id: DEAL, issuer_id: OWNER_ID,
  issuer_kind: 'owner_account', scopes: ['read'], expires_at: B4_EXPIRY, ...over,
})
const issueArgs = { contractId: DEAL, scopes: ['read'], expiresAt: B4_EXPIRY, issuerUserId: OWNER_ID, nowMs: NOW }
const issuedResult = (over = {}) => ({ outcome: 'issued', grant: b4Grant(), token: `${GRANT_ID}.${SECRET}`, reason: null, limit: null, ...over })
const notIssuedResult = (reason, limit = null) => ({ outcome: 'not_issued', grant: null, token: null, reason, limit })
const unknownResult = (reason = 'error') => ({ outcome: 'unknown', grant: null, token: null, reason, limit: null })
const okList = (grants = []) => ({ grants, reason: null, counts: { liveCount: grants.length, inactiveOmitted: 0 } })
const flush = () => new Promise(r => setTimeout(r, 0))

describe('B4 issue classification: (status, error word) pairs only', () => {
  const cases = [
    ['400 invalid_body', httpError(400, { error: 'invalid_body' }), 'not_issued', 'invalid_body'],
    ['400 invalid_grant', httpError(400, { error: 'invalid_grant' }), 'not_issued', 'invalid_grant'],
    ['403 not_authorized', httpError(403, { error: 'not_authorized' }), 'not_issued', 'not_authorized'],
    ['503 issuance_disabled', httpError(503, { error: 'issuance_disabled' }), 'not_issued', 'issuance_disabled'],
    ['503 without the word (gateway)', httpError(503, { message: 'Service Unavailable' }), 'unknown', 'error'],
    ['503 with another word', httpError(503, { error: 'boot_error' }), 'unknown', 'boot_error'],
    ['500 issue_failed', httpError(500, { error: 'issue_failed' }), 'unknown', 'issue_failed'],
    ['500 internal_error', httpError(500, { error: 'internal_error' }), 'unknown', 'internal_error'],
    ['401 from the gateway', httpError(401, { code: 401, message: 'Invalid JWT' }), 'unknown', 'error'],
    ['known word with the wrong status', httpError(403, { error: 'issuance_disabled' }), 'unknown', 'issuance_disabled'],
    ['400 with a refusal word of another status', httpError(400, { error: 'not_authorized' }), 'unknown', 'not_authorized'],
    ['429 without issue_limit (platform)', httpError(429, { message: 'Too Many Requests' }), 'unknown', 'error'],
    ['429 issue_limit with a malformed kind', httpError(429, { error: 'issue_limit', kind: 'daily', retry_at: null }), 'unknown', 'issue_limit'],
    ['429 window without retry_at', httpError(429, { error: 'issue_limit', kind: 'window', retry_at: null }), 'unknown', 'issue_limit'],
    ['429 window with an invalid instant', httpError(429, { error: 'issue_limit', kind: 'window', retry_at: 'soon' }), 'unknown', 'issue_limit'],
    ['429 live with a time', httpError(429, { error: 'issue_limit', kind: 'live', retry_at: '2026-12-03T00:00:00Z' }), 'unknown', 'issue_limit'],
    ['a relay error, whatever its body', { data: null, error: { name: 'FunctionsRelayError' }, response: new Response(JSON.stringify({ error: 'issuance_disabled' }), { status: 503 }) }, 'unknown', 'error'],
    ['a fetch failure (no response)', { data: null, error: { name: 'FunctionsFetchError' } }, 'unknown', 'error'],
    ['a non-JSON error body', { data: null, error: { name: 'FunctionsHttpError' }, response: new Response('<html>bad gateway</html>', { status: 502 }) }, 'unknown', 'error'],
    ['a 201 for another issuer', created({ grant: b4Grant({ issuer_id: OTHER_OWNER_ID }), secret: SECRET }), 'unknown', 'invalid_response'],
    ['a 201 without issuer_id', created({ grant: b4Grant({ issuer_id: undefined }), secret: SECRET }), 'unknown', 'invalid_response'],
    ['a 201 with a text body', created('ok'), 'unknown', 'invalid_response'],
    ['a valid body on a 200', { data: { grant: b4Grant(), secret: SECRET }, error: null, response: new Response(null, { status: 200 }) }, 'unknown', 'invalid_response'],
    ['a valid body on a 202', { data: { grant: b4Grant(), secret: SECRET }, error: null, response: new Response(null, { status: 202 }) }, 'unknown', 'invalid_response'],
    ['a valid body with no status reported', { data: { grant: b4Grant(), secret: SECRET }, error: null }, 'unknown', 'invalid_response'],
    ['429 window on February 30 (Date.parse would roll it over)', httpError(429, { error: 'issue_limit', kind: 'window', retry_at: '2027-02-30T00:00:00Z' }), 'unknown', 'issue_limit'],
    ['429 window at hour 24', httpError(429, { error: 'issue_limit', kind: 'window', retry_at: '2027-02-20T24:00:00Z' }), 'unknown', 'issue_limit'],
    ['429 window on April 31', httpError(429, { error: 'issue_limit', kind: 'window', retry_at: '2027-04-31T10:00:00+09:00' }), 'unknown', 'issue_limit'],
    ['a 201 with a bad secret', created({ grant: b4Grant(), secret: 'A'.repeat(64) }), 'unknown', 'invalid_response'],
  ]
  for (const [name, answer, outcome, reason] of cases) {
    it(`${name} → ${outcome}`, async () => {
      invoke.mockResolvedValue(answer)
      const res = await issueOwnerCredential(issueArgs)
      expect(res.outcome).toBe(outcome)
      expect(res.reason).toBe(reason)
      expect(res.token).toBeNull()
    })
  }

  it('429 issue_limit carries kind and the body instant verbatim', async () => {
    invoke.mockResolvedValue(httpError(429, { error: 'issue_limit', kind: 'window', retry_at: '2026-12-03T12:00:10.000001+00:00' }))
    expect(await issueOwnerCredential(issueArgs)).toEqual(notIssuedResult('issue_limit', { kind: 'window', retryAt: '2026-12-03T12:00:10.000001+00:00' }))
    invoke.mockResolvedValue(httpError(429, { error: 'issue_limit', kind: 'live', retry_at: null }))
    expect(await issueOwnerCredential(issueArgs)).toEqual(notIssuedResult('issue_limit', { kind: 'live', retryAt: null }))
  })

  it('a thrown invoke is unknown; a 201 shows the secret only to the confirmed issuer', async () => {
    invoke.mockRejectedValue(new Error('network down'))
    expect((await issueOwnerCredential(issueArgs)).outcome).toBe('unknown')
    invoke.mockResolvedValue(created({ grant: b4Grant(), secret: SECRET }))
    expect(await issueOwnerCredential(issueArgs)).toEqual(issuedResult())
  })

  it('refuses a missing or invalid issuer before sending, in both helpers', async () => {
    const cpInvoke = vi.fn().mockResolvedValue(created({ grant: b4Grant({ issuer_kind: 'counterpart_account' }), secret: SECRET }))
    const cpClient = { functions: { invoke: cpInvoke } }
    invoke.mockResolvedValue(created({ grant: b4Grant(), secret: SECRET }))
    const cp = { client: cpClient, contractId: DEAL, invite: 'abcdef66-6666-4666-8666-66666666abcd', scopes: ['read'], expiresAt: B4_EXPIRY, nowMs: NOW }
    for (const issuerUserId of [undefined, null, '', 'not-a-uuid', 'ABCDEF66-6666-4666-8666-66666666ABCD', 42]) {
      expect(await issueOwnerCredential({ ...issueArgs, issuerUserId }), String(issuerUserId)).toEqual(notIssuedResult('invalid_issuer'))
      expect(await issueCounterpartCredential({ ...cp, issuerUserId }), String(issuerUserId)).toEqual(notIssuedResult('invalid_issuer'))
    }
    expect(invoke).not.toHaveBeenCalled()
    expect(cpInvoke).not.toHaveBeenCalled()
  })

  it('keeps the mark when a valid-looking body arrives without a 201', async () => {
    const storage = memStorage()
    const ctrl = createCredentialSessionController({
      contractId: DEAL, ownerUserId: OWNER_ID, markStorage: storage,
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null, counts: null }),
      issueFn: issueOwnerCredential, revokeFn: vi.fn(),
    })
    await ctrl.start()
    invoke.mockResolvedValue({ data: { grant: b4Grant(), secret: SECRET }, error: null, response: new Response(null, { status: 200 }) })
    await ctrl.issue({ scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    expect(ctrl.getState().revealed).toBeNull()
    expect(readMark(DEAL, OWNER_ID, storage).record).toMatchObject({ warned: true, attempt: null })
  })

  it('keeps the mark when a 429 names an impossible date', async () => {
    const storage = memStorage()
    const ctrl = createCredentialSessionController({
      contractId: DEAL, ownerUserId: OWNER_ID, markStorage: storage,
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null, counts: null }),
      issueFn: issueOwnerCredential, revokeFn: vi.fn(),
    })
    await ctrl.start()
    invoke.mockResolvedValue(httpError(429, { error: 'issue_limit', kind: 'window', retry_at: '2027-02-30T00:00:00Z' }))
    await ctrl.issue({ scopes: ['read'], expiresAt: new Date(Date.now() + 86_400_000).toISOString() })
    expect(ctrl.getState().unconfirmedIssue).toBeTruthy()
    expect(readMark(DEAL, OWNER_ID, storage).record).toMatchObject({ warned: true, attempt: null })
  })

  it('passes its own abort signal and never the SDK timeout option', async () => {
    invoke.mockResolvedValue(httpError(503, { error: 'issuance_disabled' }))
    await issueOwnerCredential(issueArgs)
    const options = invoke.mock.calls[0][1]
    expect(options.signal).toBeInstanceOf(AbortSignal)
    expect(options).not.toHaveProperty('timeout')
  })

  it('classifyIssue treats a missing exchange as unknown', () => {
    expect(classifyIssue(undefined, { contractId: DEAL, issuerKind: 'owner_account', issuerUserId: OWNER_ID }).outcome).toBe('unknown')
    expect(classifyIssue({ answered: false, timedOut: true }, { contractId: DEAL }).reason).toBe('timeout')
  })
})

describe('B4 list counts and list_incomplete', () => {
  const row = { id: GRANT_ID, contract_id: DEAL, issuer_kind: 'owner_account', scopes: ['read'], expires_at: B4_EXPIRY, revoked_at: null }

  it('accepts the counts, treats absent counts as not reported, and rejects malformed ones', async () => {
    invoke.mockResolvedValue(created({ grants: [row], live_count: 1, inactive_omitted: 3 }))
    expect(await listOwnerCredentials(DEAL)).toEqual({ grants: [row], reason: null, counts: { liveCount: 1, inactiveOmitted: 3 } })
    invoke.mockResolvedValue(created({ grants: [row] }))
    expect((await listOwnerCredentials(DEAL)).counts).toBeNull()
    for (const bad of [{ live_count: -1, inactive_omitted: 0 }, { live_count: 1 }, { inactive_omitted: 1.5, live_count: 1 }, { live_count: '1', inactive_omitted: 0 }]) {
      invoke.mockResolvedValue(created({ grants: [row], ...bad }))
      expect(await listOwnerCredentials(DEAL)).toEqual({ grants: null, reason: 'invalid_response', counts: null })
    }
  })

  it('surfaces list_incomplete with its own message, and other failures generically', async () => {
    invoke.mockResolvedValue(httpError(500, { error: 'list_incomplete' }))
    expect((await listOwnerCredentials(DEAL)).reason).toBe('list_incomplete')
    expect(credentialErrorMessage('list_incomplete')).toMatch(/could not be listed, so the list is hidden/)
    invoke.mockResolvedValue(httpError(500, { error: 'list_failed' }))
    expect(credentialErrorMessage((await listOwnerCredentials(DEAL)).reason)).toBe(credentialErrorMessage('anything'))
  })

  it('words the limit from the body, rounding the time up and never using a past time', () => {
    expect(credentialLimitMessage({ kind: 'live', retryAt: null })).toMatch(/already have 5 active credentials.*Revoke one/)
    const future = credentialLimitMessage({ kind: 'window', retryAt: '2026-11-27T13:00:30Z' }, NOW)
    expect(future).toMatch(/issued 10 credentials on this agreement in the last 24 hours\. You can issue again after /)
    expect(future).toContain(new Date('2026-11-27T13:01:00Z').toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }))
    expect(credentialLimitMessage({ kind: 'window', retryAt: '2026-11-27T11:00:00Z' }, NOW)).toMatch(/You can try again now\.$/)
  })
})

describe('B4 one deadline over the whole exchange', () => {
  afterEach(() => { vi.useRealTimers() })
  const stalledBody = () => new ReadableStream({ start() {} })
  // A real supabase-js client whose fetch and access token the test controls.
  const realClient = ({ fetch, accessToken = async () => 'user-token' }) => createClient('http://127.0.0.1:1', 'anon-key', {
    global: { fetch },
    accessToken,
  })

  it('returns unknown at exactly 30 s from an invoke that ignores abort and never settles', async () => {
    vi.useFakeTimers()
    invoke.mockImplementation(() => new Promise(() => {}))
    let settled = null
    const p = issueOwnerCredential(issueArgs).then(r => { settled = r })
    await vi.advanceTimersByTimeAsync(CREDENTIAL_DEADLINE_MS - 1)
    expect(settled).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(settled).toEqual(unknownResult('timeout'))
  })

  it('returns unknown at 30 s when a 2xx body stalls inside the SDK', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response(stalledBody(), { status: 201, headers: { 'Content-Type': 'application/json' } }))
    let settled = null
    const p = invokeCredentialFunction({ action: 'issue' }, { client: realClient({ fetch }) }).then(r => { settled = r })
    await vi.advanceTimersByTimeAsync(CREDENTIAL_DEADLINE_MS - 1)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(settled).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(settled).toEqual({ answered: false, timedOut: true })
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  })

  it('returns unknown at 30 s when a non-2xx body stalls after the headers (the SDK has cleared its own timer)', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response(stalledBody(), { status: 503, headers: { 'Content-Type': 'application/json' } }))
    let settled = null
    const p = invokeCredentialFunction({ action: 'issue' }, { client: realClient({ fetch }) }).then(r => { settled = r })
    await vi.advanceTimersByTimeAsync(CREDENTIAL_DEADLINE_MS - 1)
    expect(settled).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(settled).toEqual({ answered: false, timedOut: true })
    expect(classifyIssue(settled, { contractId: DEAL, issuerKind: 'owner_account', issuerUserId: OWNER_ID }).outcome).toBe('unknown')
  })

  it('returns unknown at 30 s while the access token is still pending', async () => {
    vi.useFakeTimers()
    const token = deferred()
    const fetch = vi.fn()
    let settled = null
    const p = invokeCredentialFunction({ action: 'issue' }, { client: realClient({ fetch, accessToken: () => token.promise }) })
      .then(r => { settled = r })
    await vi.advanceTimersByTimeAsync(CREDENTIAL_DEADLINE_MS)
    await p
    expect(settled).toEqual({ answered: false, timedOut: true })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('classifies a body that arrives at 29.9 s normally', async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      start(c) { setTimeout(() => { c.enqueue(new TextEncoder().encode('{"error":"issuance_disabled"}')); c.close() }, 29_900) },
    }), { status: 503, headers: { 'Content-Type': 'application/json' } }))
    let settled = null
    const p = invokeCredentialFunction({ action: 'issue' }, { client: realClient({ fetch }) }).then(r => { settled = r })
    await vi.advanceTimersByTimeAsync(29_900)
    await p
    expect(settled).toMatchObject({ answered: true, ok: false, status: 503, data: { error: 'issuance_disabled' } })
  })

  it('drops a late result: a 201 after the deadline changes nothing', async () => {
    vi.useFakeTimers()
    const late = deferred()
    invoke.mockImplementation(() => late.promise)
    const p = issueOwnerCredential(issueArgs)
    await vi.advanceTimersByTimeAsync(CREDENTIAL_DEADLINE_MS)
    const first = await p
    late.resolve(created({ grant: b4Grant(), secret: SECRET }))
    await vi.advanceTimersByTimeAsync(1_000)
    expect(first).toEqual(unknownResult('timeout'))
  })

  describe('against a real local server (real fetch, real supabase-js)', () => {
    let server
    let requests
    let base
    beforeEach(async () => {
      requests = []
      server = http.createServer((req, res) => {
        requests.push(`${req.method} ${req.url}`)
        res.writeHead(503, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'issuance_disabled' }))
      })
      await new Promise(r => server.listen(0, '127.0.0.1', r))
      base = `http://127.0.0.1:${server.address().port}`
    })
    afterEach(async () => { await new Promise(r => server.close(r)) })

    it('sends one request when the token is ready (control)', async () => {
      const client = createClient(base, 'anon-key', { accessToken: async () => 'user-token' })
      const res = await invokeCredentialFunction({ action: 'issue' }, { client, deadlineMs: 2_000 })
      expect(classifyIssue(res, { contractId: DEAL, issuerKind: 'owner_account', issuerUserId: OWNER_ID }).outcome).toBe('not_issued')
      expect(requests).toEqual(['POST /functions/v1/manage-entry-agent-credential'])
    })

    it('sends nothing when the access token resolves after the deadline abort', async () => {
      const token = deferred()
      const client = createClient(base, 'anon-key', { accessToken: () => token.promise })
      const res = await invokeCredentialFunction({ action: 'issue' }, { client, deadlineMs: 50 })
      expect(res).toEqual({ answered: false, timedOut: true })
      token.resolve('user-token')
      await new Promise(r => setTimeout(r, 300))
      expect(requests).toEqual([])
    })
  })
})

describe('B4 controller: the issue mark', () => {
  const makeCtrl = (over = {}) => {
    const storage = over.markStorage ?? memStorage()
    const ctrl = createCredentialSessionController({
      contractId: DEAL,
      ownerUserId: OWNER_ID,
      listFn: vi.fn().mockResolvedValue(okList()),
      issueFn: vi.fn().mockResolvedValue(issuedResult()),
      revokeFn: vi.fn(),
      ...over,
      markStorage: storage,
    })
    return { ctrl, storage }
  }
  const record = storage => readMark(DEAL, OWNER_ID, storage).record
  const seedWarning = (storage, warnAt = '2026-12-02T15:00:00.000Z') => writeMark(DEAL, OWNER_ID, { warned: true, warnAt, attempt: null, attemptAt: null }, storage)
  const issueBody = { scopes: ['read'], expiresAt: B4_EXPIRY }

  it('does not send when the mark cannot be recorded', async () => {
    const issueFn = vi.fn()
    const blocked = { getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem: () => {} }
    const { ctrl } = makeCtrl({ issueFn, markStorage: blocked })
    await ctrl.start()
    expect(await ctrl.issue(issueBody)).toEqual({ ok: false, reason: 'mark_unavailable' })
    expect(issueFn).not.toHaveBeenCalled()
    expect(ctrl.getState().markUnavailable).toBe(true)
    expect(ctrl.getState().issueError).toMatch(/blocking the storage/)
  })

  it('does not send when the mark cannot be read', async () => {
    const issueFn = vi.fn()
    const unreadable = { getItem: () => { throw new Error('denied') }, setItem: () => {}, removeItem: () => {} }
    const { ctrl } = makeCtrl({ issueFn, markStorage: unreadable })
    await ctrl.start()
    expect(ctrl.getState().markUnavailable).toBe(true)
    expect((await ctrl.issue(issueBody)).reason).toBe('mark_unavailable')
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('mark_unavailable')
    expect(issueFn).not.toHaveBeenCalled()
  })

  it('records the attempt before the request is sent', async () => {
    let seen = null
    const storage = memStorage()
    const issueFn = vi.fn(async () => { seen = record(storage); return issuedResult() })
    const { ctrl } = makeCtrl({ issueFn, markStorage: storage })
    await ctrl.start()
    await ctrl.issue(issueBody)
    expect(seen).toMatchObject({ warned: false, warnAt: null })
    expect(seen.attempt).toMatch(/^[0-9a-f-]{36}$/)
    expect(issueFn.mock.calls[0][0]).toMatchObject({ contractId: DEAL, issuerUserId: OWNER_ID })
  })

  it('clears the mark on a confirmed outcome of a plain attempt (issued or refused)', async () => {
    for (const result of [issuedResult(), notIssuedResult('not_authorized'), notIssuedResult('issue_limit', { kind: 'live', retryAt: null })]) {
      const { ctrl, storage } = makeCtrl({ issueFn: vi.fn().mockResolvedValue(result) })
      await ctrl.start()
      await ctrl.issue(issueBody)
      expect(record(storage)).toBeNull()
      expect(ctrl.getState().unconfirmedIssue).toBeNull()
    }
  })

  it('turns an unknown outcome into a warning, refreshes once, and then refuses plain Issue', async () => {
    const listFn = vi.fn().mockResolvedValue(okList())
    const issueFn = vi.fn().mockResolvedValue(unknownResult('issue_failed'))
    const { ctrl, storage } = makeCtrl({ listFn, issueFn })
    await ctrl.start()
    expect(listFn).toHaveBeenCalledTimes(1)
    await ctrl.issue(issueBody)
    const rec = record(storage)
    expect(rec).toMatchObject({ warned: true, attempt: null, attemptAt: null })
    expect(rec.warnAt).toBeTruthy()
    expect(listFn).toHaveBeenCalledTimes(2)
    expect(ctrl.getState().unconfirmedIssue).toEqual({ at: rec.warnAt })
    expect(ctrl.getState().issueError).toMatch(/may have created a credential/)
    expect(ctrl.getState().revealed).toBeNull()
    issueFn.mockClear()
    expect(await ctrl.issue(issueBody)).toEqual({ ok: false, reason: 'unconfirmed_issue' })
    expect(issueFn).not.toHaveBeenCalled()
  })

  it('keeps the warning on an empty successful list', async () => {
    const { ctrl, storage } = makeCtrl({ listFn: vi.fn().mockResolvedValue(okList([])) })
    seedWarning(storage)
    await ctrl.start()
    await ctrl.load()
    expect(record(storage)?.warned).toBe(true)
    expect(ctrl.getState().unconfirmedIssue).toEqual({ at: '2026-12-02T15:00:00.000Z' })
  })

  it('refuses the explicit issue until a list started after the last write has succeeded', async () => {
    const pendingList = deferred()
    const listFn = vi.fn()
    const issueFn = vi.fn().mockResolvedValue(issuedResult())
    const { ctrl, storage } = makeCtrl({ listFn, issueFn })
    seedWarning(storage)

    // No load yet.
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('refresh_required')
    // Load in flight.
    listFn.mockReturnValueOnce(pendingList.promise)
    const started = ctrl.start()
    expect(ctrl.getState().canIssueAnyway).toBe(false)
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('refresh_required')
    pendingList.resolve(okList())
    await started
    // Load failed: the earlier success is not reused.
    listFn.mockResolvedValueOnce({ grants: null, reason: 'error', counts: null })
    await ctrl.load()
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('refresh_required')
    expect(issueFn).not.toHaveBeenCalled()

    listFn.mockResolvedValue(okList())
    await ctrl.load()
    expect(ctrl.getState().canIssueAnyway).toBe(true)
    expect((await ctrl.issueAnyway(issueBody)).ok).toBe(true)
    expect(issueFn).toHaveBeenCalledTimes(1)
  })

  it('does not count a list that started before the last mark write', async () => {
    const pendingList = deferred()
    const listFn = vi.fn().mockResolvedValueOnce(okList())
    const issueFn = vi.fn().mockResolvedValue(unknownResult())
    const { ctrl } = makeCtrl({ listFn, issueFn })
    await ctrl.start()
    // A list starts, then an unknown outcome writes the warning while it is in flight.
    listFn.mockReturnValueOnce(pendingList.promise)
    const slow = ctrl.load()
    listFn.mockResolvedValueOnce({ grants: null, reason: 'error', counts: null })
    await ctrl.issue(issueBody)
    pendingList.resolve(okList())
    await slow
    expect(ctrl.getState().canIssueAnyway).toBe(false)
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('refresh_required')
  })

  it('lets exactly one explicit send through per successful list', async () => {
    const issueFn = vi.fn().mockResolvedValue(notIssuedResult('not_authorized'))
    const { ctrl, storage } = makeCtrl({ issueFn })
    seedWarning(storage)
    await ctrl.start()
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('not_authorized')
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('refresh_required')
    expect(issueFn).toHaveBeenCalledTimes(1)
    await ctrl.load()
    await ctrl.issueAnyway(issueBody)
    expect(issueFn).toHaveBeenCalledTimes(2)
  })

  it('keeps the earlier warning when the explicit attempt is refused, issued or unknown', async () => {
    const warnAt = '2026-12-02T15:00:00.000Z'
    for (const result of [
      notIssuedResult('issue_limit', { kind: 'window', retryAt: '2026-12-03T15:00:00Z' }),
      notIssuedResult('issuance_disabled'),
      issuedResult(),
      unknownResult(),
    ]) {
      const issueFn = vi.fn().mockResolvedValue(result)
      const { ctrl, storage } = makeCtrl({ issueFn })
      seedWarning(storage, warnAt)
      await ctrl.start()
      await ctrl.issueAnyway(issueBody)
      expect(record(storage), result.outcome).toEqual({ warned: true, warnAt, attempt: null, attemptAt: null })
      expect(ctrl.getState().unconfirmedIssue).toEqual({ at: warnAt })
      // Plain Issue stays refused (issuance_disabled refuses it before the mark check).
      expect((await ctrl.issue(issueBody)).ok).toBe(false)
      expect(issueFn).toHaveBeenCalledTimes(1)
    }
  })

  it('reveals an explicit 201 with the earlier-request note and still keeps the warning', async () => {
    const { ctrl, storage } = makeCtrl()
    seedWarning(storage)
    await ctrl.start()
    expect((await ctrl.issueAnyway(issueBody)).ok).toBe(true)
    expect(ctrl.getState().revealed).toMatchObject({ grantId: GRANT_ID, earlierMayExist: true })
    expect(record(storage)?.warned).toBe(true)
  })

  it('words a window limit from the body instant', async () => {
    const { ctrl } = makeCtrl({ issueFn: vi.fn().mockResolvedValue(notIssuedResult('issue_limit', { kind: 'window', retryAt: '2099-01-01T00:00:00Z' })) })
    await ctrl.start()
    await ctrl.issue(issueBody)
    expect(ctrl.getState().issueError).toMatch(/You can issue again after /)
  })

  it('keeps the attempt and reveals nothing when a 201 reaches an invalidated controller', async () => {
    const pending = deferred()
    const { ctrl, storage } = makeCtrl({ issueFn: () => pending.promise })
    await ctrl.start()
    const p = ctrl.issue(issueBody)
    const attempt = record(storage).attempt
    ctrl.invalidate()
    pending.resolve(issuedResult())
    expect(await p).toEqual({ ok: false, discarded: true })
    expect(ctrl.getState().revealed).toBeNull()
    expect(record(storage).attempt).toBe(attempt)
  })

  it('ignores a response whose attempt is no longer the stored one', async () => {
    const pending = deferred()
    const { ctrl, storage } = makeCtrl({ issueFn: () => pending.promise })
    await ctrl.start()
    const p = ctrl.issue(issueBody)
    seedWarning(storage, '2026-12-02T16:00:00.000Z')
    pending.resolve(issuedResult())
    expect(await p).toEqual({ ok: false, discarded: true })
    expect(ctrl.getState().revealed).toBeNull()
    expect(record(storage)).toEqual({ warned: true, warnAt: '2026-12-02T16:00:00.000Z', attempt: null, attemptAt: null })
  })

  it('takes over a leftover attempt: writes and reads back the warning before the first list', async () => {
    const storage = memStorage()
    writeMark(DEAL, OWNER_ID, { warned: false, warnAt: null, attempt: '66666666-6666-4666-8666-666666666666', attemptAt: '2026-12-02T14:00:00.000Z' }, storage)
    let atList = null
    const listFn = vi.fn(async () => { atList = record(storage); return okList() })
    const { ctrl } = makeCtrl({ listFn, markStorage: storage })
    await ctrl.start()
    expect(atList).toEqual({ warned: true, warnAt: '2026-12-02T14:00:00.000Z', attempt: null, attemptAt: null })
    expect(ctrl.getState().unconfirmedIssue).toEqual({ at: '2026-12-02T14:00:00.000Z' })
    expect(ctrl.getState().canIssueAnyway).toBe(true)
  })

  it('keeps an existing warning time when taking over an explicit attempt', async () => {
    const storage = memStorage()
    writeMark(DEAL, OWNER_ID, { warned: true, warnAt: '2026-12-02T13:00:00.000Z', attempt: '66666666-6666-4666-8666-666666666666', attemptAt: '2026-12-02T14:00:00.000Z' }, storage)
    const { ctrl } = makeCtrl({ markStorage: storage })
    await ctrl.start()
    expect(record(storage)).toEqual({ warned: true, warnAt: '2026-12-02T13:00:00.000Z', attempt: null, attemptAt: null })
  })

  it('blocks both sends when the takeover cannot be written', async () => {
    const storage = memStorage()
    writeMark(DEAL, OWNER_ID, { warned: false, warnAt: null, attempt: '66666666-6666-4666-8666-666666666666', attemptAt: '2026-12-02T14:00:00.000Z' }, storage)
    storage.setItem = () => { throw new Error('quota') }
    const issueFn = vi.fn()
    const { ctrl } = makeCtrl({ issueFn, markStorage: storage })
    await ctrl.start()
    expect(ctrl.getState().markUnavailable).toBe(true)
    expect(ctrl.getState().unconfirmedIssue).toEqual({ at: '2026-12-02T14:00:00.000Z' })
    expect((await ctrl.issue(issueBody)).reason).toBe('mark_unavailable')
    expect((await ctrl.issueAnyway(issueBody)).reason).toBe('mark_unavailable')
    expect(issueFn).not.toHaveBeenCalled()
  })

  it('mount keeps one live controller per deal and issuer, invalidating the old one before the takeover', async () => {
    const storage = memStorage()
    const events = []
    const watched = {
      getItem: k => storage.getItem(k),
      setItem: (k, v) => { events.push(`write ${JSON.parse(v).attempt ? 'attempt' : 'warning'}`); storage.setItem(k, v) },
      removeItem: k => storage.removeItem(k),
    }
    const authClient = { onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }) }
    const pending = deferred()
    const first = mountCredentialPanelSession({
      authClient, contractId: DEAL, ownerUserId: OWNER_ID, markStorage: watched,
      listFn: vi.fn().mockResolvedValue(okList()), issueFn: () => pending.promise, revokeFn: vi.fn(),
    })
    await flush()
    const originalInvalidate = first.controller.invalidate
    first.controller.invalidate = () => { events.push('first invalidated'); return originalInvalidate() }
    const issuing = first.controller.issue(issueBody)
    expect(first.controller.getState().issuing).toBe(true)

    const second = mountCredentialPanelSession({
      authClient, contractId: DEAL, ownerUserId: OWNER_ID, markStorage: watched,
      listFn: vi.fn().mockResolvedValue(okList()), issueFn: vi.fn(), revokeFn: vi.fn(),
    })
    expect(first.controller.getState().issuing).toBe(false)
    expect(events.indexOf('first invalidated')).toBeGreaterThan(-1)
    expect(events.indexOf('first invalidated')).toBeLessThan(events.lastIndexOf('write warning'))

    pending.resolve(issuedResult())
    expect(await issuing).toEqual({ ok: false, discarded: true })
    expect(first.controller.getState().revealed).toBeNull()
    expect(readMark(DEAL, OWNER_ID, storage).record).toMatchObject({ warned: true, attempt: null })
    await flush()
    expect(second.controller.getState().unconfirmedIssue).toBeTruthy()
    second.cleanup()
    first.cleanup()
  })

  it('a remount after a reload restores the warning even with an empty list, and explicit waits for that list', async () => {
    const storage = memStorage()
    const firstIssue = deferred()
    const one = makeCtrl({ issueFn: () => firstIssue.promise, markStorage: storage }).ctrl
    await one.start()
    void one.issue(issueBody)
    // Reload: the page dies with the request in flight; a new controller mounts.
    const pendingList = deferred()
    const issueFn = vi.fn().mockResolvedValue(issuedResult())
    const two = makeCtrl({ listFn: vi.fn(() => pendingList.promise), issueFn, markStorage: storage }).ctrl
    const started = two.start()
    expect(two.getState().unconfirmedIssue).toBeTruthy()
    expect((await two.issueAnyway(issueBody)).reason).toBe('refresh_required')
    pendingList.resolve(okList([]))
    await started
    expect(two.getState().unconfirmedIssue).toBeTruthy()
    expect((await two.issue(issueBody)).reason).toBe('unconfirmed_issue')
    expect((await two.issueAnyway(issueBody)).ok).toBe(true)
    expect(issueFn).toHaveBeenCalledTimes(1)
    expect(markKey(DEAL, OWNER_ID)).toContain(DEAL)
  })
})

// ── Slice 3 S3-3: the counterpart credential session ────────────────────────
describe('S3-3 counterpart credential session', () => {
  const CP_USER = '77777777-7777-4777-8777-777777777777'
  const CP_INVITE = 'abcdef66-6666-4666-8666-66666666abcd'
  const expiry = () => new Date(Date.now() + 86_400_000).toISOString()
  const cpGrant = () => ({
    status: 'issued', id: GRANT_ID, contract_id: DEAL, issuer_id: CP_USER,
    issuer_kind: 'counterpart_account', scopes: ['read'], expires_at: expiry(),
  })
  const listOk = rows => ({ data: { grants: rows, live_count: rows.length, inactive_omitted: 0 }, error: null, response: new Response(null, { status: 200 }) })

  // The real createCounterpartAuth on a stub client, so S3-2's dispatch rules run.
  async function verifiedCounterpart({ secondsLeft = 3600, userId = CP_USER } = {}) {
    const cpInvoke = vi.fn(async (name, { body }) => {
      if (body.action === 'list') return listOk([])
      if (body.action === 'revoke') return { data: { status: 'revoked' }, error: null, response: new Response(null, { status: 200 }) }
      return created({ grant: cpGrant(), secret: SECRET })
    })
    const user = { id: userId, email: 'cp@example.com', email_confirmed_at: '2026-11-30T00:00:00Z', is_anonymous: false }
    const client = {
      auth: {
        verifyOtp: async () => ({ data: { user, session: { expires_at: Math.floor(Date.now() / 1000) + secondsLeft } }, error: null }),
        getUser: async () => ({ data: { user }, error: null }),
        signOut: async () => ({ error: null }),
      },
      functions: { invoke: cpInvoke },
    }
    const auth = createCounterpartAuth({ makeClient: () => client })
    expect((await auth.verify('cp@example.com', '123456')).reason).toBeNull()
    return { auth, cpInvoke }
  }
  const mount = (auth, storage, over = {}) => mountCounterpartCredentialSession({
    auth, contractId: DEAL, invite: CP_INVITE, issuerUserId: CP_USER, markStorage: storage, ...over,
  })
  const actions = cpInvoke => cpInvoke.mock.calls.map(c => c[1].body.action)
  const record = (storage, issuer = CP_USER, kind = 'counterpart_account') => readMark(DEAL, issuer, storage, kind).record
  const body = () => ({ scopes: ['read'], expiresAt: expiry() })

  it('runs list, issue and revoke on the counterpart client only, with the invite captured at mount', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    expect((await controller.issue(body())).ok).toBe(true)
    expect(controller.getState().revealed).toMatchObject({ grantId: GRANT_ID, token: `${GRANT_ID}.${SECRET}` })
    expect((await controller.revoke(GRANT_ID)).ok).toBe(true)

    expect(invoke).not.toHaveBeenCalled() // the shared (owner) client
    expect(actions(cpInvoke)).toEqual(['list', 'issue', 'list', 'revoke', 'list'])
    const issueBody = cpInvoke.mock.calls[1][1].body
    expect(issueBody).toMatchObject({ action: 'issue', contract_id: DEAL, issuer_kind: 'counterpart_account', invite: CP_INVITE })
    expect(cpInvoke.mock.calls[3][1].body).toEqual({ action: 'revoke', contract_id: DEAL, id: GRANT_ID })
    expect(record(storage)).toBeNull()
    cleanup()
  })

  // T385: after acceptance, list and revoke only.
  it('manageOnly lists and revokes on the counterpart client, and its issue sends nothing', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage, { invite: null, manageOnly: true })
    expect(controller).not.toBeNull()
    await flush()
    const issued = await controller.issue(body())
    expect(issued.ok).toBe(false)
    expect(controller.getState().revealed).toBeNull()
    expect((await controller.revoke(GRANT_ID)).ok).toBe(true)
    expect(invoke).not.toHaveBeenCalled()
    expect(actions(cpInvoke)).toEqual(['list', 'revoke', 'list'])
    expect(cpInvoke.mock.calls[1][1].body).toEqual({ action: 'revoke', contract_id: DEAL, id: GRANT_ID })
    expect(record(storage)).toBeNull()
    cleanup()
  })

  it('manageOnly takes no invite, and the issuing session requires one: otherwise no controller', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    expect(mount(auth, memStorage(), { manageOnly: true }).controller).toBeNull()
    expect(mount(auth, memStorage(), { invite: null }).controller).toBeNull()
    await flush()
    expect(cpInvoke).not.toHaveBeenCalled()
  })

  it('cleanup clears an open reveal', async () => {
    const { auth } = await verifiedCounterpart()
    const { controller, cleanup } = mount(auth, memStorage())
    await flush()
    await controller.issue(body())
    expect(controller.getState().revealed).not.toBeNull()
    cleanup()
    expect(controller.getState().revealed).toBeNull()
  })

  it('drops a 201 that lands after a switch and cleanup: no reveal, the attempt stays in the mark', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    const late = deferred()
    cpInvoke.mockImplementationOnce(() => late.promise)
    const pending = controller.issue(body())
    await flush()
    const attempt = record(storage).attempt
    const switched = auth.switchAccount()
    cleanup()
    late.resolve(created({ grant: cpGrant(), secret: SECRET }))
    expect(await pending).toEqual({ ok: false, discarded: true })
    await switched
    expect(controller.getState().revealed).toBeNull()
    expect(record(storage).attempt).toBe(attempt)
  })

  it('a switch mid-issue ends the session at once: no reveal, the attempt stays and the next mount warns (T253)', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    const late = deferred()
    cpInvoke.mockImplementationOnce(() => late.promise)
    const pending = controller.issue(body())
    await flush()
    const attempt = record(storage).attempt
    // The slot is switched while the session is still mounted (no React cleanup
    // yet): the session is invalidated synchronously, before any result.
    const switched = auth.switchAccount()
    expect(controller.getState()).toMatchObject({ issuing: false, revealed: null })
    late.resolve(created({ grant: cpGrant(), secret: SECRET }))
    expect(await pending).toEqual({ ok: false, discarded: true })
    await switched
    expect(controller.getState().revealed).toBeNull()
    // The attempt may have been sent: it is kept, never cleared.
    expect(record(storage).attempt).toBe(attempt)
    cleanup()
    // The same account verifying again: the next mount turns it into a warning.
    expect((await auth.verify('cp@example.com', '123456')).reason).toBeNull()
    const next = mount(auth, storage)
    await flush()
    expect(next.controller.getState().unconfirmedIssue).toBeTruthy()
    expect(record(storage)).toMatchObject({ warned: true, attempt: null })
    next.cleanup()
  })

  it('a session near expiry sends nothing: not issued, the mark cleared, a new code asked for', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart({ secondsLeft: 120 })
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    const res = await controller.issue(body())
    expect(res).toMatchObject({ ok: false, outcome: 'not_issued', reason: 'needs_new_code' })
    expect(cpInvoke).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
    expect(record(storage)).toBeNull()
    expect(controller.getState().issueError).toMatch(/Send a new code/)
    cleanup()
  })

  it('shows the counterpart wording for the server single refusal', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const { controller, cleanup } = mount(auth, memStorage())
    await flush()
    cpInvoke.mockResolvedValueOnce(httpError(403, { error: 'not_authorized' }))
    await controller.issue(body())
    expect(controller.getState().issueError).toMatch(/verified email this invite was sent to/)
    cleanup()
  })

  it('keys the mark by the counterpart account under its own kind, never the owner key', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    cpInvoke.mockResolvedValueOnce(httpError(500, { error: 'issue_failed' }))
    await controller.issue(body())
    expect(record(storage)).toMatchObject({ warned: true })
    // Not under the owner key, for the counterpart's id or the owner's.
    expect(record(storage, CP_USER, 'owner_account')).toBeNull()
    expect(record(storage, OWNER_ID, 'owner_account')).toBeNull()
    expect(markKey(DEAL, CP_USER, 'counterpart_account')).toBe(`tf.credentialIssue.v2:counterpart:${DEAL}:${CP_USER}`)
    cleanup()
  })

  it('the same user and deal: a counterpart mount leaves the owner controller and its in-flight mark alone (T251)', async () => {
    const storage = memStorage()
    const pendingOwner = deferred()
    const authClient = { onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }) }
    const owner = mountCredentialPanelSession({
      authClient, contractId: DEAL, ownerUserId: OWNER_ID, markStorage: storage,
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null, counts: null }),
      issueFn: () => pendingOwner.promise, revokeFn: vi.fn(),
    })
    await flush()
    const ownerIssue = owner.controller.issue(body())
    const ownerRecord = readMark(DEAL, OWNER_ID, storage).record
    expect(ownerRecord.attempt).toBeTruthy()

    // The same account opens its own invite and verifies as the counterpart.
    const { auth } = await verifiedCounterpart({ userId: OWNER_ID })
    const cp = mountCounterpartCredentialSession({ auth, contractId: DEAL, invite: CP_INVITE, issuerUserId: OWNER_ID, markStorage: storage })
    await flush()
    expect(owner.controller.getState().issuing).toBe(true)
    expect(readMark(DEAL, OWNER_ID, storage).record).toEqual(ownerRecord)
    expect(cp.controller.getState().unconfirmedIssue).toBeNull()
    expect(readMark(DEAL, OWNER_ID, storage, 'counterpart_account').record).toBeNull()

    pendingOwner.resolve({ outcome: 'not_issued', grant: null, token: null, reason: 'not_authorized', limit: null })
    expect((await ownerIssue).outcome).toBe('not_issued')
    expect(readMark(DEAL, OWNER_ID, storage).record).toBeNull()
    cp.cleanup()
    owner.cleanup()
  })

  it('a session mounted for one slot sends nothing once the form verifies again, for list, issue or revoke (T251)', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    const before = cpInvoke.mock.calls.length
    // A switch and a new verify on the same form, before React has cleaned up:
    // the switch already ended this session (T253), so nothing can be sent.
    await auth.switchAccount()
    expect((await auth.verify('cp@example.com', '123456')).reason).toBeNull()
    await controller.load()
    expect((await controller.issue(body())).ok).toBe(false)
    expect((await controller.revoke(GRANT_ID)).ok).toBe(false)
    expect(record(storage)).toBeNull()
    expect(cpInvoke.mock.calls.length).toBe(before)
    cleanup()
  })

  it('a re-verify on the same form mid-issue: the 201 is not revealed and the attempt stays (T253)', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    const storage = memStorage()
    const { controller, cleanup } = mount(auth, storage)
    await flush()
    const late = deferred()
    cpInvoke.mockImplementationOnce(() => late.promise)
    const pending = controller.issue(body())
    await flush()
    const attempt = record(storage).attempt
    // A verify on the already verified slot swaps the session: same slot
    // object, new generation. The session ends synchronously.
    const reverify = auth.verify('cp@example.com', '123456')
    expect(controller.getState().issuing).toBe(false)
    late.resolve(created({ grant: cpGrant(), secret: SECRET }))
    expect(await pending).toEqual({ ok: false, discarded: true })
    await reverify
    expect(controller.getState().revealed).toBeNull()
    expect(record(storage).attempt).toBe(attempt)
    cleanup()
  })

  it('the controller re-checks the binding before applying a result even without a slot event (T253)', async () => {
    let bound = true
    const storage = memStorage()
    const issueFn = vi.fn(async () => {
      bound = false // the identity changes while the request is out
      return { outcome: 'issued', grant: b4Grant(), token: `${GRANT_ID}.${SECRET}`, reason: null, limit: null }
    })
    const ctrl = createCredentialSessionController({
      contractId: DEAL, ownerUserId: OWNER_ID, markStorage: storage, stillBound: () => bound,
      listFn: vi.fn().mockResolvedValue({ grants: [], reason: null, counts: null }), issueFn, revokeFn: vi.fn(),
    })
    await ctrl.start()
    const res = await ctrl.issue(body())
    expect(res).toEqual({ ok: false, discarded: true })
    expect(ctrl.getState().revealed).toBeNull()
    // Kept, not cleared: the attempt may have been sent.
    expect(readMark(DEAL, OWNER_ID, storage).record.attempt).toBeTruthy()
  })

  it('mounts nothing when the form has no verified slot or it belongs to another account (T251)', async () => {
    const { auth } = await verifiedCounterpart()
    expect(mount(auth, memStorage(), { issuerUserId: OWNER_ID }).controller).toBeNull()
    await auth.switchAccount()
    expect(mount(auth, memStorage()).controller).toBeNull()
  })

  it('mounts nothing and sends nothing on a missing or malformed argument', async () => {
    const { auth, cpInvoke } = await verifiedCounterpart()
    for (const over of [
      { auth: null }, { auth: {} }, { contractId: 'bad' }, { invite: undefined }, { invite: CP_INVITE.toUpperCase() },
      { issuerUserId: '' }, { issuerUserId: 'user-cp' },
    ]) {
      const { controller, cleanup } = mount(auth, memStorage(), over)
      expect(controller, JSON.stringify(over)).toBeNull()
      cleanup()
    }
    await flush()
    expect(cpInvoke).not.toHaveBeenCalled()
    expect(invoke).not.toHaveBeenCalled()
  })
})
