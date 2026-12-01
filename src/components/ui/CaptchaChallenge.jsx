// src/components/ui/CaptchaChallenge.jsx
//
// The Turnstile widget, rendered where a person is already filling in a form.
//
// It appears in exactly two places — claiming an email to create the first
// contract, and signing back in — because those are the two Supabase endpoints
// CAPTCHA protection covers (see lib/captcha.js). It deliberately does NOT
// appear on load: a challenge shown to someone who has only opened the page is
// a toll on reading, and the anonymous session that used to be minted there is
// no longer created at all.
//
// When Turnstile cannot be reached it says so in one line. A challenge that
// failed to load must not look like a challenge that was failed; and since
// Send stays disabled until a fresh token arrives (T306), silence would leave
// a dead button with no reason.

import { useEffect, useRef, useState } from 'react';
import { renderCaptcha, captchaConfigured, captchaIsTestKey } from '../../lib/captcha.js';

export default function CaptchaChallenge({ onToken, className = '' }) {
  const host = useRef(null);
  const [available, setAvailable] = useState(true);

  // onToken is held in a ref so that a parent re-render does not tear down and
  // rebuild the widget: Turnstile issues one token per render, and remounting
  // discards a solved challenge the person has already sat through.
  const latest = useRef(onToken);
  useEffect(() => { latest.current = onToken; }, [onToken]);

  useEffect(() => {
    let dispose = null;
    let alive = true;
    // Each token is reported with the mount that issued it, and the mount
    // releases its own token when it goes: a token must not outlive its
    // widget and be spent from another screen or a reopened modal (Codex
    // T231). Releasing is this component's own synchronous clear, not a
    // Turnstile callback, so the post-cleanup guard in renderCaptcha stands.
    const owner = {};

    renderCaptcha(host.current, (token) => latest.current?.(token, owner), { isAlive: () => alive }).then((d) => {
      if (!alive) { d?.(); return; }
      dispose = d;
      if (!d) setAvailable(false);
    });

    return () => { alive = false; dispose?.(); latest.current?.(null, owner); };
  }, []);

  // Unconfigured is not a failure and must leave no trace on the page: a
  // deployment without a site key has no CAPTCHA, and saying so to a visitor
  // would be noise about someone else's settings.
  if (!captchaConfigured()) return null;
  if (!available) {
    return (
      <p role="status" className={`text-xs text-amber-400 ${className}`}>
        The security check could not load. Reload the page, or try another browser.
      </p>
    );
  }

  return (
    <div className={className}>
      <div ref={host} />
      {captchaIsTestKey() && (
        // Visible on purpose. A build carrying Cloudflare's always-passes test
        // key looks identical to a protected one until an auth call fails, and
        // that ambiguity is what made the 2026-11-06 outage hard to read.
        <p className="mt-2 text-[10px] font-bold tracking-wider text-amber-400/80 uppercase">
          Test challenge key — not configured for this deployment
        </p>
      )}
    </div>
  );
}
