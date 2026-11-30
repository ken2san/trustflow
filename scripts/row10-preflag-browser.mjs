#!/usr/bin/env node
// Row 10 pre-flag browser checks (T301; docs/row10-auth-design-v2.md §5).
//
// Runs a real Chromium with `navigator.locks` removed against local dev
// servers that point at hosted E2E (never production):
//   --on  <url>  dev server with VITE_COUNTERPART_CREDENTIALS_UI=on
//   --off <url>  dev server with the flag unset
//
// Automated checks (default):
//   B  two tabs + reload during verify: the counterpart's OTP never touches
//      the owner's shared session, storage or Home, and the invite survives.
//   C  owner session restore and sign-out without Web Locks, flag off and on.
//
// The owner is the E2E QA earner, on a fresh password-grant session made here
// (not the shared test cache), so its sign-out revokes only that session.
// The invite preview is stubbed, so no contract is written. The counterpart's
// OTP traffic is stubbed on the wire, matched only by its own requests.
//
// `--manual <url>` opens a headed window with Web Locks removed and no
// stubs, for the steps that need a real emailed code; close it to finish.
//
// Prints no token or key.

import { chromium } from '@playwright/test'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { SUPABASE_URL, SUPABASE_KEY, EARNER_EMAIL, EARNER_PASSWORD } from '../tests/e2e/liveEnv.js'

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]?.startsWith('--') ? true : (all[i + 1] ?? true)])
  return acc
}, []))

const REF = new URL(SUPABASE_URL).hostname.split('.')[0]
if (REF !== 'yqjtawffpesplqyurlpj') {
  console.error(`refusing: not the E2E project (${REF})`)
  process.exit(2)
}
const OWNER_KEY = `sb-${REF}-auth-token`
const INVITE_TOKEN = 'row10-preflag-stub-invite'
const CP_EMAIL = 'counterpart-preflag@example.invalid'
const CP_USER = {
  id: '00000000-0000-4000-8000-00000000c0de', aud: 'authenticated', role: 'authenticated',
  email: CP_EMAIL, email_confirmed_at: '2026-11-30T00:00:00Z', is_anonymous: false,
  app_metadata: {}, user_metadata: {}, created_at: '2026-11-30T00:00:00Z',
}

// Removes Web Locks before any app script runs, and records every storage
// write and BroadcastChannel name/post the page makes.
const INIT = () => {
  try { delete Navigator.prototype.locks } catch { /* ignore */ }
  try { Object.defineProperty(navigator, 'locks', { value: undefined, configurable: true }) } catch { /* ignore */ }
  window.__probe = { storage: [], channels: [], posts: [] }
  const proto = Storage.prototype
  for (const m of ['setItem', 'removeItem']) {
    const orig = proto[m]
    proto[m] = function (k, ...rest) {
      if (this === window.localStorage) window.__probe.storage.push(`${m}:${k}`)
      return orig.call(this, k, ...rest)
    }
  }
  const BC = window.BroadcastChannel
  if (BC) {
    window.BroadcastChannel = class extends BC {
      constructor(name) { super(name); window.__probe.channels.push(name) }
      postMessage(msg) { window.__probe.posts.push(this.name); return super.postMessage(msg) }
    }
  }
}

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })

async function ownerSession() {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ email: EARNER_EMAIL, password: EARNER_PASSWORD }),
  })
  if (!res.ok) throw new Error(`owner password grant failed: HTTP ${res.status}`)
  const s = await res.json()
  return { ...s, expires_at: s.expires_at ?? Math.floor(Date.now() / 1000) + s.expires_in }
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) { console.log('Stopping at the first anomaly.'); throw new Error(`check failed: ${name}`) }
}

async function newContext(browser, base, session) {
  const context = await browser.newContext({ baseURL: base })
  await context.addInitScript(INIT)
  const seed = await context.newPage()
  await seed.goto('/favicon.ico').catch(() => {})
  await seed.evaluate(([key, value]) => {
    localStorage.setItem('tf_onboarded', '1')
    if (value) localStorage.setItem(key, value)
  }, [OWNER_KEY, session ? JSON.stringify(session) : null])
  await seed.close()
  return context
}

const ownerToken = (page) => page.evaluate(k => {
  const raw = localStorage.getItem(k)
  if (!raw) return null
  const s = JSON.parse(raw)
  return { userId: s.user?.id ?? null, tail: String(s.access_token ?? '').slice(-12) }
}, OWNER_KEY)

const headerEmail = (page) => page.getByRole('button', { name: 'Sign out' })

// Stub the invite preview and the counterpart client's own OTP traffic.
async function stubCounterpart(context, { holdVerify } = {}) {
  let n = 0
  const held = []
  await context.route('**/functions/v1/validate-invite-token', route => json(route, {
    contract_id: '00000000-0000-4000-8000-000000000301',
    project_name: 'Row 10 preflag stub deal', dod: ['Stub only.'], amount_jpy: 1000,
    currency: 'JPY', deadline: '2026-12-31', earner_display_name: 'Owner',
    invited_hirer_email: CP_EMAIL, performed_by: 'earner', guest_access_token: 'stub-guest-token',
  }))
  await context.route('**/auth/v1/otp', route => json(route, {}))
  await context.route('**/auth/v1/verify', async route => {
    const token = `cp-at-${++n}`
    const reply = () => json(route, {
      access_token: token, token_type: 'bearer', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: `cp-rt-${n}`, user: CP_USER,
    })
    if (holdVerify?.()) held.push(reply)
    else await reply()
  })
  // Only the counterpart client's bearer is answered here; the owner's own
  // reads and logout go to E2E.
  await context.route('**/auth/v1/user', route => {
    const auth = route.request().headers().authorization ?? ''
    if (/Bearer cp-at-/.test(auth)) return json(route, CP_USER)
    return route.continue()
  })
  await context.route('**/auth/v1/logout**', route => {
    const auth = route.request().headers().authorization ?? ''
    if (/Bearer cp-at-/.test(auth)) return route.fulfill({ status: 204 })
    return route.continue()
  })
  return { release: async () => { for (const r of held.splice(0)) await r().catch(() => {}) } }
}

async function counterpartSignIn(page, { confirm = true } = {}) {
  const section = page.getByTestId('counterpart-entry')
  await section.waitFor({ timeout: 20_000 })
  await section.getByLabel('Email address for your verified account').fill(CP_EMAIL)
  await section.getByRole('button', { name: 'Send me a code' }).click()
  await section.getByLabel('Verification code').fill('12345678')
  if (confirm) await section.getByRole('button', { name: 'Confirm code' }).click()
  return section
}

async function runB(browser, base) {
  console.log(`\n== B: two tabs + reload during verify (flag on, no Web Locks) ${base}`)
  const session = await ownerSession()
  const context = await newContext(browser, base, session)
  let holding = false
  const stubs = await stubCounterpart(context, { holdVerify: () => holding })

  const owner = await context.newPage()
  await owner.goto('/')
  await headerEmail(owner).waitFor({ timeout: 20_000 })
  check('B0 owner tab restores the session without Web Locks', await owner.evaluate(() => navigator.locks === undefined))
  const before = await ownerToken(owner)
  check('B0 owner session present', before?.userId === session.user.id)

  const cp = await context.newPage()
  await cp.goto(`/?token=${INVITE_TOKEN}`)
  const section = await counterpartSignIn(cp)
  await section.getByText(`Signed in as`).waitFor({ timeout: 15_000 })
  check('B1 counterpart verified in tab A', await section.getByText(CP_EMAIL).first().isVisible())

  const afterVerify = await ownerToken(owner)
  check('B2 owner session unchanged after counterpart verify', JSON.stringify(afterVerify) === JSON.stringify(before))
  check('B2 owner tab still signed in', await headerEmail(owner).isVisible())
  const probe = await cp.evaluate(() => window.__probe)
  const cpKeys = probe.storage.filter(k => /tf-counterpart/.test(k))
  const cpChannels = probe.channels.filter(c => /tf-counterpart/.test(c))
  check('B3 counterpart wrote no localStorage key', cpKeys.length === 0, cpKeys.join(','))
  check('B3 counterpart opened no BroadcastChannel', cpChannels.length === 0, cpChannels.join(','))
  check('B3 counterpart wrote nothing to the owner key', !probe.storage.some(k => k === `setItem:${OWNER_KEY}` || k === `removeItem:${OWNER_KEY}`),
    probe.storage.filter(k => k.includes(OWNER_KEY)).join(','))
  check('B3 invite still in the URL', new URL(cp.url()).searchParams.get('token') === INVITE_TOKEN)

  // Reload while a counterpart verify is held open.
  await section.getByRole('button', { name: 'Use a different account' }).click()
  holding = true
  await counterpartSignIn(cp)
  await section.getByText('Checking…').waitFor({ timeout: 10_000 })
  await cp.reload()
  holding = false
  await stubs.release()
  await cp.getByTestId('counterpart-entry').waitFor({ timeout: 20_000 })
  check('B4 after reload mid-verify, the invite and section are back with no account',
    new URL(cp.url()).searchParams.get('token') === INVITE_TOKEN
      && await cp.getByRole('button', { name: 'Send me a code' }).isVisible())
  const afterReload = await ownerToken(owner)
  check('B4 owner session unchanged after the reload', JSON.stringify(afterReload) === JSON.stringify(before))
  await owner.reload()
  await headerEmail(owner).waitFor({ timeout: 20_000 })
  check('B4 owner tab still signed in after its own reload', (await ownerToken(owner))?.userId === session.user.id)
  const probe2 = await cp.evaluate(() => window.__probe)
  check('B4 reloaded counterpart tab wrote no counterpart key or channel',
    !probe2.storage.some(k => /tf-counterpart/.test(k)) && !probe2.channels.some(c => /tf-counterpart/.test(c)))

  // Clean up: revoke this run's owner session through the app.
  await headerEmail(owner).click()
  await owner.getByText('Signed out').first().waitFor({ timeout: 15_000 })
  await context.close()
}

async function runC(browser, base, label) {
  console.log(`\n== C: owner session restore and sign-out, no Web Locks, flag ${label} ${base}`)
  const session = await ownerSession()
  const context = await newContext(browser, base, session)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(String(e)))
  page.on('console', m => { if (m.type() === 'error' && /navigator\.locks|LockManager|\blocks?\b/i.test(m.text())) errors.push(m.text()) })
  await page.goto('/')
  await headerEmail(page).waitFor({ timeout: 20_000 })
  check(`C1 [flag ${label}] signed in with no navigator.locks`, await page.evaluate(() => navigator.locks === undefined))
  const flagSection = await page.goto(`/?token=${INVITE_TOKEN}`).then(() => page.getByTestId('counterpart-entry'))
  await page.waitForTimeout(1500)
  // Without the invite stub the preview fails, so the section must not show
  // in either build; with the flag off it must never exist.
  check(`C2 [flag ${label}] no counterpart section on an unreadable invite`, (await flagSection.count()) === 0)
  await page.goto('/')
  await headerEmail(page).click()
  await page.getByText('Signed out').first().waitFor({ timeout: 15_000 })
  check(`C3 [flag ${label}] sign-out completes and clears the shared session`, (await ownerToken(page)) === null)
  check(`C3 [flag ${label}] no page error or lock error`, errors.length === 0, errors.join(' | ').slice(0, 200))
  await context.close()
}

async function runFlagOffInvite(browser, base) {
  console.log(`\n== B-off: invite with the flag off shows no counterpart section ${base}`)
  const context = await newContext(browser, base, null)
  await stubCounterpart(context)
  const page = await context.newPage()
  await page.goto(`/?token=${INVITE_TOKEN}`)
  await page.getByText('Row 10 preflag stub deal').first().waitFor({ timeout: 20_000 })
  check('B-off counterpart section absent with the flag off', (await page.getByTestId('counterpart-entry').count()) === 0)
  await context.close()
}

// --record (T303): logs every auth send the page makes (status, error code,
// and a short sha256 of its CAPTCHA token, never the token), flags a token
// sent twice, and replays the first successfully used token once, to a
// non-existent address with create_user false (no mail, no user), to show a
// reused token is refused. The token lives only in memory until that replay.
const AUTH_SEND = /\/auth\/v1\/(otp|signup|recover|token\?grant_type=password)/

function attachRecorder(context, logFile) {
  const seen = new Set()
  let replayed = false
  const log = (line) => {
    const stamped = `${new Date().toISOString()} ${line}`
    console.log(stamped)
    if (logFile) appendFileSync(logFile, `${stamped}\n`)
  }
  context.on('response', async (res) => {
    const req = res.request()
    if (req.method() !== 'POST' || !AUTH_SEND.test(req.url())) return
    let token = null
    try { token = JSON.parse(req.postData() ?? '{}')?.gotrue_meta_security?.captcha_token ?? null } catch { /* no body */ }
    const hash = token ? createHash('sha256').update(token).digest('hex').slice(0, 10) : 'none'
    const reused = token && seen.has(hash)
    if (token) seen.add(hash)
    let code = ''
    try { code = (await res.json())?.error_code ?? '' } catch { /* empty body */ }
    const path = new URL(req.url()).pathname.replace('/auth/v1/', '') + (req.url().includes('grant_type=password') ? '?password' : '')
    log(`[send] ${path} HTTP ${res.status()} ${code} token=${hash}${reused ? ' REUSED' : token ? ' new' : ''}`)
    if (res.status() === 200 && token && !replayed) {
      replayed = true
      const replay = await fetch(`${SUPABASE_URL}/auth/v1/otp`, {
        method: 'POST',
        headers: { apikey: SUPABASE_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'tf-captcha-reuse-probe@example.invalid', create_user: false, gotrue_meta_security: { captcha_token: token } }),
      })
      let rcode = ''
      try { rcode = (await replay.json())?.error_code ?? '' } catch { /* empty */ }
      token = null
      log(`[replay] token=${hash} reused once -> HTTP ${replay.status} ${rcode} (${rcode === 'captcha_failed' ? 'refused: PASS' : 'NOT refused: FAIL'})`)
    }
  })
}

async function manual(url, { record = false, logFile = null } = {}) {
  const browser = await chromium.launch({ headless: false })
  const context = await browser.newContext()
  await context.addInitScript(INIT)
  if (record) attachRecorder(context, logFile)
  const page = await context.newPage()
  await page.goto(url)
  console.log(`Opened ${url} with Web Locks removed${record ? ', recording auth sends' : ''}. Close every tab when done.`)
  // Finish when the last tab closes, not the first.
  await new Promise((resolve) => {
    const check = () => { if (context.pages().length === 0) resolve() }
    context.on('page', p => p.on('close', check))
    page.on('close', check)
    browser.on('disconnected', resolve)
  })
  await browser.close().catch(() => {})
}

if (args.manual) {
  await manual(args.manual, { record: Boolean(args.record), logFile: typeof args.log === 'string' ? args.log : null })
} else {
  const browser = await chromium.launch()
  try {
    if (args.on) { await runB(browser, args.on); await runC(browser, args.on, 'on') }
    if (args.off) { await runFlagOffInvite(browser, args.off); await runC(browser, args.off, 'off') }
    console.log(`\n${results.length} checks passed.`)
  } catch (e) {
    console.error(String(e?.message ?? e))
    process.exitCode = 1
  } finally {
    await browser.close()
  }
}
