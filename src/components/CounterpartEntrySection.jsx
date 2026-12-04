// src/components/CounterpartEntrySection.jsx
//
// Row 10 Slice 2: the opt-in, authenticated counterpart entry on the invite
// screen, rendered only behind the default-off VITE_COUNTERPART_CREDENTIALS_UI
// (see canShowCounterpartEntry). It is separate from the guest acceptance
// above it and does not accept the deal.
//
// What it does: lets the invited person prove a mailbox with a code and shows
// which verified account this browser holds, with a non-authoritative hint of
// whether that address matches the invitation. Once, and only while, an
// account is verified, it shows that account's agent credentials for this
// deal (Slice 3): list, issue and revoke, every call on this form's private
// client (mountCounterpartCredentialSession), never the shared session.
//
// The invite is never dropped: requesting and entering a code, and switching
// account, all stay on this screen. Nothing here navigates or edits the URL.
//
// The OTP transaction lives in createCounterpartOtpFlow: the code is verified
// only against the address it was sent to, and the address and stage cannot
// change while a send or verify is in flight.
//
// The section owns its auth (createCounterpartAuth): a private, in-memory
// client created when this form mounts and disposed when it unmounts. App
// keys the section by invite, so a different invite is a new form and a new
// client. Nothing here reads or writes the shared session, App's account or
// Home (docs/row10-auth-design-v2.md §2.1).

import React from 'react';
import { Bot, Mail, Loader2, AlertTriangle, CheckCircle2, LogOut } from 'lucide-react';
import { RATE_LIMIT_MESSAGE } from '../lib/earnerAuth.js';
import { c3Advisory, counterpartAccountFromUser, createCounterpartOtpFlow } from '../lib/counterpartEntry.js';
import { createCounterpartAuth } from '../lib/counterpartAuth.js';
import { COUNTERPART_SCOPES, MAX_GRANT_DAYS, mountCounterpartCredentialSession } from '../lib/entryCredentials.js';
import { CredentialsPanel } from './CredentialsPanel.jsx';
import { CAPTCHA_INCOMPLETE_MESSAGE, takeTokenForSend } from '../lib/captcha.js';

const REQUEST_ERRORS = {
  rate_limited: RATE_LIMIT_MESSAGE,
  invalid_email: 'That does not look like an email address.',
  not_configured: 'Signing in is unavailable — this build has no Supabase connection.',
  captcha_failed: CAPTCHA_INCOMPLETE_MESSAGE,
  error: 'The code could not be sent. Try again in a moment.',
};

const VERIFY_ERRORS = {
  invalid_code: 'That code was not correct. Check the most recent email and try again.',
  expired_code: 'That code has expired. Request a new one.',
  not_configured: 'Signing in is unavailable — this build has no Supabase connection.',
  error: 'The code could not be checked. Try again in a moment.',
  unconfirmed: 'That code was accepted, but the account behind it has no confirmed email at this address. Request a new code.',
  needs_new_code: 'That code could not be confirmed, and it may already have been used. Send a new code to this address.',
};

// The guest agreement page's copy (T385): the deal is already accepted.
const MANAGE_FORM_COPY = Object.freeze({
  testId: 'counterpart-manage',
  heading: 'Agent credentials you issued (verified account required)',
  intro: 'Sign in with the account you used to give an AI agent access to this deal, to see '
    + 'those credentials and revoke them. This does not change the agreement.',
});

const UNAVAILABLE = Object.freeze({ ok: false, reason: 'error' });
const UNAVAILABLE_VERIFY = Object.freeze({ user: null, reason: 'error' });

/**
 * The section as App mounts it: one private auth controller per mount. It is
 * created in an effect, not at render, so StrictMode's mount, unmount, mount
 * leaves a live one; the discarded one never made a client.
 */
export default function CounterpartEntrySection({
  invitedEmail = null, takeCaptchaToken = () => null, captchaSlot = null, sendBlocked = false,
  contractId = null, inviteToken = null, performedBy = null,
  // 'manage' (T385): on the guest agreement page after acceptance, list and
  // revoke only. No invite, no issue form; same private client and OTP.
  mode = 'invite',
}) {
  const manage = mode === 'manage';
  const [account, setAccount] = React.useState(() => counterpartAccountFromUser(null));
  const authRef = React.useRef(null);
  // The invite this form serves, captured at mount (App keys the section by
  // invite), never read later from App state.
  const [invite] = React.useState(() => inviteToken);
  const verified = account.status === 'verified';
  const issuerUserId = verified ? account.userId : null;
  // Called by the panel's effect, once per (deal, verified account); the
  // panel's cleanup ends the session on a switch, an account change or unmount.
  const mountSession = React.useCallback((onState) => mountCounterpartCredentialSession({
    auth: authRef.current, contractId, invite: manage ? null : invite, issuerUserId, onState,
    ...(manage ? { manageOnly: true } : {}),
  }), [contractId, invite, issuerUserId, manage]);
  React.useEffect(() => {
    const auth = createCounterpartAuth({ onAccount: setAccount });
    authRef.current = auth;
    return () => {
      if (authRef.current === auth) authRef.current = null;
      auth.dispose();
    };
  }, []);

  return (
    <CounterpartEntryForm
      account={account}
      {...(manage ? MANAGE_FORM_COPY : {})}
      invitedEmail={invitedEmail}
      captchaSlot={captchaSlot}
      sendBlocked={sendBlocked}
      onRequestCode={(email) => {
        // Taken here, synchronously before requestCode's signInWithOtp; no
        // fresh token for this widget means no send (Codex T231).
        const { ok, token } = takeTokenForSend(takeCaptchaToken);
        if (!ok) return Promise.resolve({ ok: false, reason: 'captcha_failed' });
        return authRef.current?.requestCode(email, token) ?? Promise.resolve(UNAVAILABLE);
      }}
      onVerifyCode={(email, code) => authRef.current?.verify(email, code) ?? Promise.resolve(UNAVAILABLE_VERIFY)}
      onSwitchAccount={() => { authRef.current?.switchAccount(); }}
      credentialSlot={verified ? (
        <CredentialsPanel
          key={`${contractId}:${issuerUserId}`}
          contractId={contractId}
          issuerUserId={issuerUserId}
          // The counterpart's side is the one the owner does not perform.
          role={performedBy === 'counterparty' ? 'performer' : 'receiver'}
          scopes={COUNTERPART_SCOPES}
          mountSession={mountSession}
          canIssue={!manage}
          copy={manage ? {
            subtitle: `Credentials issued by your verified account ${account.email} for this deal. You can revoke them here; new ones cannot be issued from this page.`,
          } : {
            subtitle: `Credentials you issue here act for your verified account ${account.email} on this deal only (max ${MAX_GRANT_DAYS} days).`,
            formHeading: 'Issue a new credential for your agent',
          }}
        />
      ) : null}
    />
  );
}

/** The form itself, from the account its controller verified. */
export function CounterpartEntryForm({
  account,
  // Pre-fill only. The invitation's address is a hint about which mailbox to
  // use, never proof of who holds this browser.
  invitedEmail = null,
  onRequestCode,
  onVerifyCode,
  onSwitchAccount,
  captchaSlot = null,
  // True while the challenge has no fresh token: a send would be refused.
  sendBlocked = false,
  // The verified account's credential panel; rendered only while verified.
  credentialSlot = null,
  testId = 'counterpart-entry',
  heading = 'Delegate to your AI agent (verified account required)',
  intro = 'Optional, and separate from reviewing and accepting above. This does not accept the '
    + 'deal. It signs you in to a verified account so that you can later give an AI agent '
    + 'limited access to it.',
}) {
  const [email, setEmail] = React.useState(invitedEmail ?? '');
  const [code, setCode] = React.useState('');
  const [otp, setOtp] = React.useState({ stage: 'email', sentTo: null, error: null });

  const [flow] = React.useState(() => createCounterpartOtpFlow({ onChange: setOtp }));
  // An unmount abandons any in-flight send or verify.
  React.useEffect(() => () => flow.reset(), [flow]);

  const { stage, sentTo } = otp;
  const busy = stage === 'busy' || stage === 'verifying';
  const verified = account?.status === 'verified';
  const advisory = c3Advisory(account, invitedEmail);
  const errorTable = otp.error?.kind === 'request' ? REQUEST_ERRORS : VERIFY_ERRORS;
  const error = otp.error ? (errorTable[otp.error.reason] ?? errorTable.error) : null;

  const sendCode = () => { flow.send(email, onRequestCode); };

  const submitCode = async () => {
    const result = await flow.verify(code, onVerifyCode);
    if (result?.user || result?.reason === 'needs_new_code') setCode('');
  };

  const changeAddress = () => { if (flow.changeAddress()) setCode(''); };

  // Forgets this form's account at once; its own client, which nothing else
  // reads, asks the server to revoke its session in the background.
  const switchAccount = () => {
    flow.reset();
    setCode('');
    onSwitchAccount();
  };

  return (
    <section
      aria-labelledby="counterpart-entry-title"
      data-testid={testId}
      className="max-w-md mx-auto w-full p-6 rounded-[28px] border border-dashed border-white/15 bg-white/[0.02] space-y-4"
    >
      <header className="space-y-2">
        <div className="flex items-center gap-2">
          <Bot className="w-4 h-4 text-indigo-400" />
          <h2 id="counterpart-entry-title" className="text-sm font-black text-white">
            {heading}
          </h2>
        </div>
        <p className="text-xs text-slate-400 leading-relaxed">{intro}</p>
      </header>

      {verified ? (
        <div className="space-y-3">
          <p className="flex items-start gap-2 text-xs text-slate-300">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0 mt-0.5 text-emerald-400" />
            <span>
              Signed in as <span className="font-bold text-white">{account.email}</span> (email confirmed).
            </span>
          </p>
          {advisory === 'mismatch' && (
            <p role="status" className="flex items-start gap-2 text-xs text-amber-400 leading-relaxed">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              This invitation was sent to a different address. The server makes the final
              check, and is likely to refuse an agent credential unless you sign in with the
              address it was sent to.
            </p>
          )}
          <p className="text-[11px] text-slate-500 leading-relaxed">
            The server decides who may issue a credential; the deal's owner cannot act as its
            counterpart.
          </p>
          {credentialSlot}
          <button
            onClick={switchAccount}
            className="flex items-center gap-2 text-xs text-slate-400 hover:text-white transition-colors"
          >
            <LogOut className="w-3.5 h-3.5" />
            Use a different account
          </button>
        </div>
      ) : stage === 'email' || stage === 'busy' ? (
        <div className="space-y-3">
          <input
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && email.trim() && !busy && !sendBlocked) sendCode(); }}
            // Locked while a code is being requested for this address.
            disabled={busy}
            placeholder="you@example.com"
            aria-label="Email address for your verified account"
            className="w-full bg-[#0f172a] border border-white/10 focus:border-indigo-500/50 rounded-2xl px-5 py-3 text-white text-sm outline-none transition-all placeholder:text-slate-600"
          />
          {captchaSlot}
          <button
            onClick={sendCode}
            disabled={!email.trim() || busy || sendBlocked}
            className="w-full py-3 rounded-2xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-200 text-sm font-bold hover:bg-indigo-500/20 transition-all disabled:opacity-40 flex items-center justify-center gap-2"
          >
            {stage === 'busy' ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending…</> : <><Mail className="w-4 h-4" /> Send me a code</>}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-slate-500">
            A code was sent to <span className="text-slate-300">{sentTo}</span>.
          </p>
          <input
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={code}
            // This project's OTP length is 8, as in SignInView.
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 8))}
            onKeyDown={e => { if (e.key === 'Enter' && code.trim() && !busy) submitCode(); }}
            placeholder="12345678"
            aria-label="Verification code"
            className="w-full bg-[#0f172a] border border-white/10 focus:border-indigo-500/50 rounded-2xl px-5 py-3 text-white text-xl font-mono tracking-[0.4em] text-center outline-none transition-all placeholder:text-slate-700"
          />
          <button
            onClick={submitCode}
            disabled={!code.trim() || busy}
            className="w-full py-3 rounded-2xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-200 text-sm font-bold hover:bg-indigo-500/20 transition-all disabled:opacity-40 flex items-center justify-center gap-2"
          >
            {stage === 'verifying' ? <><Loader2 className="w-4 h-4 animate-spin" /> Checking…</> : 'Confirm code'}
          </button>
          <button
            onClick={changeAddress}
            // The code being checked belongs to the address above; it cannot
            // be abandoned mid-check.
            disabled={busy}
            className="w-full py-1 text-xs text-slate-500 hover:text-slate-300 transition-colors disabled:opacity-40"
          >
            Use a different address
          </button>
        </div>
      )}

      {error && (
        <p role="alert" className="flex items-start gap-2 text-xs text-amber-400 leading-relaxed">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          {error}
        </p>
      )}
    </section>
  );
}
