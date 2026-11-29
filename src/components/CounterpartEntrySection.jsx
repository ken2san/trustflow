// src/components/CounterpartEntrySection.jsx
//
// Row 10 Slice 2: the opt-in, authenticated counterpart entry on the invite
// screen, rendered only behind the default-off VITE_COUNTERPART_CREDENTIALS_UI
// (see canShowCounterpartEntry). It is separate from the guest acceptance
// above it and does not accept the deal.
//
// What it does: lets the invited person prove a mailbox with a code and shows
// which verified account this browser holds, with a non-authoritative hint of
// whether that address matches the invitation. Issuing an agent credential
// (Slice 3) is not mounted here.
//
// The invite is never dropped: requesting and entering a code, and switching
// account, all stay on this screen. Nothing here navigates or edits the URL.

import React from 'react';
import { Bot, Mail, Loader2, AlertTriangle, CheckCircle2, LogOut } from 'lucide-react';
import { RATE_LIMIT_MESSAGE } from '../lib/earnerAuth.js';
import { c3Advisory } from '../lib/counterpartEntry.js';

const REQUEST_ERRORS = {
  rate_limited: RATE_LIMIT_MESSAGE,
  invalid_email: 'That does not look like an email address.',
  not_configured: 'Signing in is unavailable — this build has no Supabase connection.',
  captcha_failed: 'The challenge below was not completed, or has expired. Complete it and try again.',
  error: 'The code could not be sent. Try again in a moment.',
};

const VERIFY_ERRORS = {
  invalid_code: 'That code was not correct. Check the most recent email and try again.',
  expired_code: 'That code has expired. Request a new one.',
  not_configured: 'Signing in is unavailable — this build has no Supabase connection.',
  error: 'The code could not be checked. Try again in a moment.',
};

export default function CounterpartEntrySection({
  account,
  // Pre-fill only. The invitation's address is a hint about which mailbox to
  // use, never proof of who holds this browser.
  invitedEmail = null,
  onRequestCode,
  onVerifyCode,
  onSwitchAccount,
  captchaSlot = null,
}) {
  const [email, setEmail] = React.useState(invitedEmail ?? '');
  const [code, setCode] = React.useState('');
  const [stage, setStage] = React.useState('email'); // 'email' | 'busy' | 'code' | 'verifying'
  const [error, setError] = React.useState(null);
  const [switching, setSwitching] = React.useState(false);

  const busy = stage === 'busy' || stage === 'verifying';
  const verified = account?.status === 'verified';
  const advisory = c3Advisory(account, invitedEmail);

  const sendCode = async () => {
    setError(null);
    setStage('busy');
    const { ok, reason } = await onRequestCode(email.trim());
    if (!ok) {
      setError(REQUEST_ERRORS[reason] ?? REQUEST_ERRORS.error);
      setStage('email');
      return;
    }
    setStage('code');
  };

  const submitCode = async () => {
    setError(null);
    setStage('verifying');
    const { user, reason } = await onVerifyCode(email.trim(), code.trim());
    if (!user) {
      setError(VERIFY_ERRORS[reason] ?? VERIFY_ERRORS.error);
      setStage('code');
      return;
    }
    setCode('');
    setStage('email');
  };

  const switchAccount = async () => {
    setSwitching(true);
    try {
      await onSwitchAccount();
    } finally {
      setSwitching(false);
      setStage('email');
      setCode('');
      setError(null);
    }
  };

  return (
    <section
      aria-labelledby="counterpart-entry-title"
      data-testid="counterpart-entry"
      className="max-w-md mx-auto w-full p-6 rounded-[28px] border border-dashed border-white/15 bg-white/[0.02] space-y-4"
    >
      <header className="space-y-2">
        <div className="flex items-center gap-2">
          <Bot className="w-4 h-4 text-indigo-400" />
          <h2 id="counterpart-entry-title" className="text-sm font-black text-white">
            Delegate to your AI agent (verified account required)
          </h2>
        </div>
        <p className="text-xs text-slate-400 leading-relaxed">
          Optional, and separate from reviewing and accepting above. This does not accept the
          deal. It signs you in to a verified account so that you can later give an AI agent
          limited access to it.
        </p>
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
              This invitation was sent to a different address. The server will refuse an agent
              credential unless you sign in with the address it was sent to.
            </p>
          )}
          <p className="text-[11px] text-slate-500 leading-relaxed">
            Issuing an agent credential is not available here yet. The server decides who may
            issue one; the deal's owner cannot act as its counterpart.
          </p>
          <button
            onClick={switchAccount}
            disabled={switching}
            className="flex items-center gap-2 text-xs text-slate-400 hover:text-white transition-colors disabled:opacity-40"
          >
            {switching ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LogOut className="w-3.5 h-3.5" />}
            Use a different account
          </button>
        </div>
      ) : stage === 'email' || stage === 'busy' ? (
        <div className="space-y-3">
          {account?.status === 'unconfirmed' && (
            <p className="text-xs text-amber-400">
              This browser's account has no confirmed email. Confirm one with a code below.
            </p>
          )}
          <input
            type="email"
            value={email}
            onChange={e => setEmail(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && email.trim() && !busy) sendCode(); }}
            placeholder="you@example.com"
            aria-label="Email address for your verified account"
            className="w-full bg-[#0f172a] border border-white/10 focus:border-indigo-500/50 rounded-2xl px-5 py-3 text-white text-sm outline-none transition-all placeholder:text-slate-600"
          />
          {captchaSlot}
          <button
            onClick={sendCode}
            disabled={!email.trim() || busy}
            className="w-full py-3 rounded-2xl border border-indigo-500/30 bg-indigo-500/10 text-indigo-200 text-sm font-bold hover:bg-indigo-500/20 transition-all disabled:opacity-40 flex items-center justify-center gap-2"
          >
            {busy ? <><Loader2 className="w-4 h-4 animate-spin" /> Sending…</> : <><Mail className="w-4 h-4" /> Send me a code</>}
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <p className="text-xs text-slate-500">
            A code was sent to <span className="text-slate-300">{email}</span>.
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
            {busy ? <><Loader2 className="w-4 h-4 animate-spin" /> Checking…</> : 'Confirm code'}
          </button>
          <button
            onClick={() => { setStage('email'); setCode(''); setError(null); }}
            className="w-full py-1 text-xs text-slate-500 hover:text-slate-300 transition-colors"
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
