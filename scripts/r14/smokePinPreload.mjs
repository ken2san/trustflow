// Preloaded into the Row 14 smoke child (`node --import`): from before the
// smoke script's first line, every request goes to the approved production app
// or the approved production Supabase origin, or nowhere. Redirects are errors,
// so the origin checked is the one that answers (the scripts/lib/pinnedFetch.mjs
// pattern, bound to production instead of E2E). The origins are constants in
// source control, never read from the environment or .env being checked.

export const SMOKE_ORIGINS = Object.freeze(['https://project-trustflow.vercel.app', 'https://fqgpzhwvvfsxswlnbbgg.supabase.co'])
const PINNED = Symbol.for('trustflow.r14SmokePin')

/** Wrap `base` so that only SMOKE_ORIGINS are reachable and redirects fail. */
export function pinSmokeFetch(base) {
  const pinned = (input, init = {}) => {
    const url = input instanceof Request ? input.url : String(input)
    let origin = null
    try { origin = new URL(url).origin } catch { /* refused below */ }
    // Fixed text: the URL may carry a query worth not printing.
    if (!SMOKE_ORIGINS.includes(origin)) return Promise.reject(new Error('r14 smoke pin: refused a destination outside the approved production origins'))
    return base(input, { ...init, redirect: 'error' })
  }
  pinned[PINNED] = true
  return pinned
}

export const isSmokePinned = f => f?.[PINNED] === true

if (!isSmokePinned(globalThis.fetch)) globalThis.fetch = pinSmokeFetch(globalThis.fetch)
