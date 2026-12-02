// src/components/AgentCredentialsPanel.jsx
//
// Minimal owner-only credential management UI (Schedule Row 6).
// Default-off behind `VITE_OWNER_CREDENTIALS_UI === 'on'` (enforced by parent).
// Allows the deal owner to list, issue (scoped, <= 30d expiry, secret shown
// once), and revoke per-deal `owner_account` agent grants.
//
// SECRET & SESSION HANDLING
// - The issued token `<lowercase-uuid>.<64 hex>` lives only in transient
//   controller state inside a ModalDialog and is wiped on dismiss, revoke,
//   SIGNED_OUT / user-id change (including cross-tab), deal switch, or unmount.
// - Late responses arriving after sign-out, user change, or deal switch are
//   discarded without displaying the secret and without automatic destructive
//   cleanup; any unseen issued grant remains visible and revocable from the
//   agreement's credential list once signed in as the owner.
// - Unknown outcomes (B4): when an issue request gets no clear answer, a
//   non-secret mark in this tab's sessionStorage keeps a warning for the rest
//   of the tab. Plain Issue stays off; the explicit "issue anyway" action is
//   enabled by the controller only after a fresh list has loaded.
//
// The body is `CredentialsPanel` (CredentialsPanel.jsx), parametrised by who
// issues (Row 10 Slice 3): this passes the owner's values, so the owner panel
// renders exactly as before; CounterpartEntrySection passes the counterpart's.

import { useCallback } from 'react'
import { supabase } from '../lib/supabase.js'
import { OWNER_SCOPES, MAX_GRANT_DAYS, mountCredentialPanelSession } from '../lib/entryCredentials.js'
import { CredentialsPanel } from './CredentialsPanel.jsx'

const OWNER_COPY = Object.freeze({
  subtitle: `Scoped, revocable credentials for your agent on this agreement only (max ${MAX_GRANT_DAYS} days).`,
  formHeading: 'Issue a new owner credential',
})

/** The deal owner's panel: owner scopes, the shared session, owner wording. */
export default function AgentCredentialsPanel({ contract, ownerUserId }) {
  const contractId = contract?.id ?? null
  const mountSession = useCallback((onState, onInvalidated) => mountCredentialPanelSession({
    authClient: supabase?.auth,
    contractId,
    ownerUserId,
    onState,
    onAuthInvalidated: onInvalidated,
  }), [contractId, ownerUserId])
  return (
    <CredentialsPanel
      contractId={contractId}
      issuerUserId={ownerUserId}
      role={contract?.performed_by === 'counterparty' ? 'receiver' : 'performer'}
      scopes={OWNER_SCOPES}
      mountSession={mountSession}
      copy={OWNER_COPY}
    />
  )
}
