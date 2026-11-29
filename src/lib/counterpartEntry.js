// src/lib/counterpartEntry.js
//
// Row 10 Slice 2: pure decisions for the authenticated counterpart entry on
// the invite screen. Nothing here authorizes anything. The server's
// `issue_entry_agent_credential` decides C3, the invite, the distinct owner
// and a confirmed email, and refuses all of them with one `403 not_authorized`.

import { isCounterpartCredentialsUiEnabled, emailsMatchC3 } from './entryCredentials.js'

/**
 * Whether the opt-in counterpart section may appear on the invite screen: the
 * separate default-off flag is on, and an unaccepted invite preview is loaded.
 * An accepted, expired or unreadable invite arrives as `tokenError` with no
 * preview, so it never shows the section.
 */
export function canShowCounterpartEntry({
  uiEnabled = isCounterpartCredentialsUiEnabled(),
  inviteData,
  tokenError,
} = {}) {
  return uiEnabled === true
    && !tokenError
    && inviteData !== null && typeof inviteData === 'object'
    && typeof inviteData.contract_id === 'string' && inviteData.contract_id.length > 0
}

/**
 * Describe the account this browser currently holds, from the live
 * authenticated user only: never a guest-typed address, never a remembered one.
 *
 * @returns {{ status: 'none'|'anonymous'|'unconfirmed'|'verified', userId: string|null, email: string|null }}
 *   'verified' means non-anonymous with a confirmed email — the client-side
 *   hint of what the server will require. The server still decides.
 */
export function counterpartAccountFromUser(user) {
  if (!user || typeof user !== 'object' || typeof user.id !== 'string' || !user.id) {
    return { status: 'none', userId: null, email: null }
  }
  if (user.is_anonymous !== false) {
    return { status: 'anonymous', userId: user.id, email: null }
  }
  const email = typeof user.email === 'string' && user.email.trim() ? user.email : null
  const confirmed = typeof user.email_confirmed_at === 'string' && user.email_confirmed_at.length > 0
  return { status: email && confirmed ? 'verified' : 'unconfirmed', userId: user.id, email }
}

/**
 * Non-authoritative C3 advisory for a verified account. 'match' and
 * 'mismatch' are hints only; 'unknown' when either address is missing.
 */
export function c3Advisory(account, invitedEmail) {
  if (account?.status !== 'verified' || !account.email) return 'unknown'
  if (typeof invitedEmail !== 'string' || !invitedEmail.trim()) return 'unknown'
  return emailsMatchC3(account.email, invitedEmail) ? 'match' : 'mismatch'
}
