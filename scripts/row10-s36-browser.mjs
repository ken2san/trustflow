#!/usr/bin/env node
// Row 10 Slice 3, S3-6: the counterpart's agent credentials in a real browser
// against hosted E2E (T377). Never production: refuses any other project ref.
//
// Needs a local dev server on http://localhost:5173 pointed at E2E with the
// counterpart flag on (E2E functions allow only that origin):
//   VITE_COUNTERPART_CREDENTIALS_UI=on VITE_TURNSTILE_SITE_KEY= npm run dev:e2e
//
// Default (automated, headless): the E2E QA earner owns a new deal that
// invites its own address, then proves that address as the counterpart. Only
// the emailed code is replaced on the wire: /auth/v1/verify is answered with
// a fresh password-grant session of that same account, so /auth/v1/user, the
// list, the issue and the logout all reach E2E for real. The server must then
// refuse the issue (the owner cannot be the counterpart): no grant row.
//
// `--manual`: Kenji's run with a real second mailbox. The address comes from
// S36_CP_EMAIL in his own shell and is never printed. A new deal owned by the
// QA earner invites it; a headed window opens on the invite with no stubs.
// Every issue response is held 6 s, so "Use a different account" can be
// clicked while one is in flight. Credential responses are logged without
// secrets; close the window to finish.
//
// `--drive` (T379): M1–M7 of the manual run, driven by Playwright with the
// real second mailbox. The address is read from /tmp/s36-cp-email. At each
// code step it writes `WAITING FOR OTP #n` to the report, wakes 棟梁 once,
// and polls /tmp/s36-otp.txt for up to 5 minutes (then deletes it). Neither
// the address nor the code is printed. Revokes every live grant at the end.
//
// Writes on E2E: one contract per run; in --manual, the grants Kenji issues.
// Prints no token, key, secret or address.

import { chromium } from '@playwright/test'
import { readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { SUPABASE_URL, SUPABASE_KEY, EARNER_EMAIL, EARNER_PASSWORD } from '../tests/e2e/liveEnv.js'

const REF = new URL(SUPABASE_URL).hostname.split('.')[0]
if (REF !== 'yqjtawffpesplqyurlpj') {
  console.error(`refusing: not the E2E project (${REF})`)
  process.exit(2)
}
const APP = 'http://localhost:5173'
const MANUAL = process.argv.includes('--manual')
const DRIVE = process.argv.includes('--drive')
const FN = '/functions/v1/manage-entry-agent-credential'
const tail = (s) => String(s ?? '').slice(-8)

async function passwordSession() {
  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ email: EARNER_EMAIL, password: EARNER_PASSWORD }),
  })
  if (!res.ok) throw new Error(`password grant failed: HTTP ${res.status}`)
  const s = await res.json()
  return { ...s, expires_at: s.expires_at ?? Math.floor(Date.now() / 1000) + s.expires_in }
}

async function createDeal(ownerToken, invitedEmail, label) {
  const deadline = new Date(Date.now() + 21 * 864e5).toLocaleDateString('en-CA')
  const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/create_entry_contract`, {
    method: 'POST',
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      p_project_name: `S3-6 ${label} ${new Date().toISOString()}`, p_dod: ['S3-6 counterpart credential run'],
      p_amount_minor: 1000, p_currency: 'CAD', p_deadline: deadline,
      p_invited_hirer_email: invitedEmail, p_performed_by: 'creator', p_earner_display_name: 'S3-6 Owner',
    }),
  })
  const body = await res.json().catch(() => null)
  if (res.status !== 200 || body?.status !== 'created') throw new Error(`create_entry_contract: HTTP ${res.status} ${body?.status ?? ''}`)
  return { id: body.contract.id, invite: body.contract.invite_token }
}

function recordCredentialCalls(context, log, { holdIssueMs = 0 } = {}) {
  return context.route(`**${FN}`, async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.continue()
    const body = req.postDataJSON() ?? {}
    let res, text
    try { res = await route.fetch(); text = await res.text() } catch {
      // Context closing mid-call: abort quietly (Playwright's error would print the request headers).
      return route.abort().catch(() => {})
    }
    let out = null
    try { out = JSON.parse(text) } catch { /* not JSON */ }
    if (out && 'secret' in out) out = { ...out, secret: '<redacted>' }
    log.push({ at: new Date().toISOString(), action: body.action, issuer_kind: body.issuer_kind, scopes: body.scopes,
      bearer: tail((req.headers().authorization ?? '').replace(/^Bearer /, '')), status: res.status(),
      error: out?.error ?? null, grant: out?.grant?.id ?? null, grants: Array.isArray(out?.grants) ? out.grants.map(g => `${g.id}:${g.revoked_at ? 'revoked' : 'live'}`) : null })
    if (body.action === 'issue' && holdIssueMs) await new Promise(r => setTimeout(r, holdIssueMs))
    await route.fulfill({ response: res, body: text }).catch(() => {})
  })
}

const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`)
  if (!ok) throw new Error(`check failed: ${name}`)
}

// The issue gate is read only for action 'issue', so probe with that action and
// an invalid contract id: 503 = gate off, 400 = gate on. Writes nothing.
async function gateOn() {
  const res = await fetch(`${SUPABASE_URL}${FN}`, {
    method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, 'Content-Type': 'application/json', Origin: APP },
    body: JSON.stringify({ action: 'issue', contract_id: 'not-a-uuid' }),
  })
  const out = await res.json().catch(() => null)
  console.log(`E2E issue gate probe: ${res.status} ${out?.error ?? ''}`)
  return res.status === 400 && out?.error === 'invalid_body'
}

async function automated() {
  if (!await gateOn()) throw new Error('E2E ENTRY_CREDENTIAL_ISSUANCE is not on; nothing written')
  const owner = await passwordSession()
  const deal = await createDeal(owner.access_token, EARNER_EMAIL, 'self-invite')
  console.log(`E2E contract written: ${deal.id}`)
  const cp = await passwordSession()
  check('A0 counterpart session is a different session of the same account', cp.access_token !== owner.access_token && cp.user.id === owner.user.id)

  const browser = await chromium.launch()
  const context = await browser.newContext({ baseURL: APP })
  await context.addInitScript(() => {
    localStorage.setItem('tf_onboarded', '1')
    window.__writes = []
    const orig = Storage.prototype.setItem
    Storage.prototype.setItem = function (k, ...rest) { if (this === window.localStorage) window.__writes.push(k); return orig.call(this, k, ...rest) }
  })
  const log = []
  const auth = []
  await recordCredentialCalls(context, log)
  await context.route('**/auth/v1/otp', (route) => { auth.push('otp-stubbed'); return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) })
  await context.route('**/auth/v1/verify', (route) => { auth.push('verify-stubbed'); return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cp) }) })
  await context.route('**/auth/v1/logout**', async (route) => {
    auth.push(`logout:${tail((route.request().headers().authorization ?? '').replace(/^Bearer /, ''))}`)
    return route.continue()
  })

  try {
    const page = await context.newPage()
    await page.goto(`/?token=${deal.invite}`)
    const section = page.getByTestId('counterpart-entry')
    await section.waitFor({ timeout: 20_000 })
    check('A1 real invite preview loads and the counterpart section mounts', await page.getByText('S3-6 self-invite').first().isVisible())

    await section.getByLabel('Email address for your verified account').fill(EARNER_EMAIL)
    await section.getByRole('button', { name: 'Send me a code' }).click()
    await section.getByLabel('Verification code').fill('12345678')
    await section.getByRole('button', { name: 'Confirm code' }).click()
    await section.getByText('Signed in as').waitFor({ timeout: 15_000 })
    check('A2 verified on the live E2E user (only the emailed code replaced)', auth.includes('verify-stubbed'))

    const panel = section.getByRole('region', { name: 'Agent credentials' })
    await panel.waitFor({ timeout: 15_000 })
    await expect200List(log)
    check('A3 list reached E2E on the counterpart session bearer', log.some(c => c.action === 'list' && c.status === 200 && c.bearer === tail(cp.access_token)),
      JSON.stringify(log.filter(c => c.action === 'list').map(c => c.status)))

    await panel.getByLabel('Read deal & receipt').check()
    await panel.getByRole('button', { name: 'Issue credential' }).click()
    await waitFor(() => log.some(c => c.action === 'issue'))
    const issue = log.find(c => c.action === 'issue')
    check('A4 E2E refuses the owner as counterpart: 403 not_authorized, no grant',
      issue.status === 403 && issue.error === 'not_authorized' && !issue.grant && issue.issuer_kind === 'counterpart_account' && issue.bearer === tail(cp.access_token),
      `${issue.status} ${issue.error}`)
    await page.waitForTimeout(500)
    check('A4 no reveal dialog', (await page.getByRole('dialog').count()) === 0)
    console.log(`      panel says: ${(await panel.innerText()).replace(/\s+/g, ' ').slice(0, 300)}`)

    const writes = await page.evaluate(() => window.__writes)
    check('A5 nothing written to the shared auth storage key', !writes.some(k => /^sb-.*-auth-token/.test(k)), writes.join(','))
    check('A5 every credential call used the counterpart bearer', log.every(c => c.bearer === tail(cp.access_token)))

    await section.getByRole('button', { name: 'Use a different account' }).click()
    await waitFor(() => auth.some(a => a.startsWith('logout:')))
    check('A6 switch retires the slot: logout to E2E with the counterpart bearer', auth.includes(`logout:${tail(cp.access_token)}`))
    check('A6 panel gone after switch', (await panel.count()) === 0)
  } finally {
    console.log(`credential calls: ${JSON.stringify(log)}`)
    await browser.close()
    // The owner's grant session is not reused anywhere; end it on E2E.
    await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${owner.access_token}` } }).catch(() => {})
  }
  console.log(`\n${results.filter(r => r.ok).length}/${results.length} PASS. E2E rows: contract ${deal.id}; no grant.`)
}

async function expect200List(log) { await waitFor(() => log.some(c => c.action === 'list')) }
async function waitFor(fn, ms = 15_000) {
  const end = Date.now() + ms
  while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 100)) }
}

async function manual() {
  const email = process.env.S36_CP_EMAIL
  if (!email || !email.includes('@')) { console.error('Set S36_CP_EMAIL to the second mailbox first.'); process.exit(2) }
  if (email.trim().toLowerCase() === EARNER_EMAIL.trim().toLowerCase()) { console.error('S36_CP_EMAIL must not be the QA earner.'); process.exit(2) }
  if (!await gateOn()) { console.error('STOP: E2E ENTRY_CREDENTIAL_ISSUANCE is not on; nothing written'); process.exit(1) }
  const owner = await passwordSession()
  const deal = await createDeal(owner.access_token, email, 'manual')
  console.log(`E2E contract written: ${deal.id}`)
  const browser = await chromium.launch({ headless: false })
  const context = await browser.newContext({ baseURL: APP })
  await context.addInitScript(() => localStorage.setItem('tf_onboarded', '1'))
  const log = []
  await recordCredentialCalls(context, log, { holdIssueMs: 6000 })
  context.on('request', (r) => { if (/\/auth\/v1\/(otp|verify|logout)/.test(r.url())) console.log(`auth ${r.method()} ${new URL(r.url()).pathname}`) })
  const page = await context.newPage()
  await page.goto(`/?token=${deal.invite}`)
  console.log('Window open. Follow the steps in .ada/claude-report-377.md, then close the window.')
  let last = 0
  const timer = setInterval(() => { for (const c of log.slice(last)) console.log(`credential ${JSON.stringify(c)}`); last = log.length }, 500)
  await new Promise((resolve) => browser.on('disconnected', resolve))
  clearInterval(timer)
  for (const c of log.slice(last)) console.log(`credential ${JSON.stringify(c)}`)
  await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${owner.access_token}` } }).catch(() => {})
  console.log(`\nE2E rows: contract ${deal.id}; grants: ${[...new Set(log.filter(c => c.grant).map(c => c.grant))].join(', ') || 'none'}`)
}

const TOKEN_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[0-9a-f]{64}/
const OTP_FILE = '/tmp/s36-otp.txt'
const REPORT = '.ada/claude-report-379.md'

async function waitForOtp(n) {
  rmSync(OTP_FILE, { force: true })
  writeFileSync(REPORT, `WAITING FOR OTP #${n}\n\nT379 harness (scripts/row10-s36-browser.mjs --drive) sent a sign-in code to the second mailbox and is polling /tmp/s36-otp.txt for up to 5 minutes. Write only the code there.\n`)
  console.log(`waiting for OTP #${n} (polling ${OTP_FILE}, 5 min)`)
  try {
    execFileSync(`${process.env.HOME}/code/project-ada-mcp/bin/touryou-wake`,
      ['project-trustflow', 'claude', 'blocked', '--task', '379', '--report', REPORT], { stdio: 'ignore' })
    console.log('wake sent')
  } catch { console.log('wake failed') }
  const end = Date.now() + 5 * 60_000
  while (Date.now() < end) {
    if (existsSync(OTP_FILE)) {
      const code = readFileSync(OTP_FILE, 'utf8').trim()
      if (/^\d{6,10}$/.test(code)) { rmSync(OTP_FILE, { force: true }); console.log(`OTP #${n} received`); return code }
    }
    await new Promise(r => setTimeout(r, 1000))
  }
  throw new Error(`no OTP #${n} within 5 minutes`)
}

async function drive() {
  const email = readFileSync('/tmp/s36-cp-email', 'utf8').trim()
  if (!email.includes('@')) throw new Error('/tmp/s36-cp-email holds no address')
  if (email.toLowerCase() === EARNER_EMAIL.trim().toLowerCase()) throw new Error('the counterpart address must not be the QA earner')
  if (!await gateOn()) throw new Error('E2E ENTRY_CREDENTIAL_ISSUANCE is not on; nothing written')
  const owner = await passwordSession()
  const deal = await createDeal(owner.access_token, email, 'drive')
  console.log(`E2E contract written: ${deal.id}`)
  const browser = await chromium.launch({ headless: false })
  const context = await browser.newContext({ baseURL: APP })
  await context.addInitScript(() => localStorage.setItem('tf_onboarded', '1'))
  const log = []
  await recordCredentialCalls(context, log, { holdIssueMs: 6000 })
  const page = await context.newPage()
  const section = page.getByTestId('counterpart-entry')
  const panel = section.getByRole('region', { name: 'Agent credentials' })
  const noToken = async () => !TOKEN_SHAPE.test(await page.locator('body').innerText())
  let otps = 0

  const verify = async () => {
    await section.getByLabel('Email address for your verified account').fill(email)
    await section.getByRole('button', { name: 'Send me a code' }).click()
    await section.getByLabel('Verification code').waitFor({ timeout: 20_000 })
    const code = await waitForOtp(++otps)
    await section.getByLabel('Verification code').fill(code)
    await section.getByRole('button', { name: 'Confirm code' }).click()
    await section.getByText('Signed in as').waitFor({ timeout: 20_000 })
    await panel.waitFor({ timeout: 15_000 })
  }
  const issueRead = async () => {
    await panel.getByLabel('Read deal & receipt').check()
    await panel.getByRole('button', { name: 'Issue credential' }).click()
  }
  const liveIds = () => {
    const last = [...log].reverse().find(c => c.action === 'list' && c.status === 200)
    return (last?.grants ?? []).filter(g => g.endsWith(':live')).map(g => g.split(':')[0])
  }
  const revokeAll = async () => {
    for (let i = 0; i < 10; i++) {
      const btn = panel.getByRole('button', { name: 'Revoke', exact: true })
      if (await btn.count() === 0) break
      const before = log.filter(c => c.action === 'revoke').length
      await btn.first().click()
      await waitFor(() => log.filter(c => c.action === 'revoke').length > before)
      const r = log.filter(c => c.action === 'revoke').at(-1)
      check(`revoke → 200`, r.status === 200, `${r.status} ${r.error ?? ''}`)
      await page.waitForTimeout(800)
    }
  }

  try {
    await page.goto(`/?token=${deal.invite}`)
    await section.waitFor({ timeout: 20_000 })

    // M1
    await verify()
    check('M1 real code verifies the second mailbox; panel shows', await panel.isVisible())

    // M2
    await issueRead()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor({ timeout: 20_000 })
    const m2 = log.filter(c => c.action === 'issue').at(-1)
    check('M2 issue → 201 counterpart_account, grant id', m2?.status === 201 && Boolean(m2.grant), `${m2?.status} ${m2?.error ?? ''}`)
    check('M2 dialog reveals a token of the issued grant', TOKEN_SHAPE.test(await dialog.innerText()) && (await dialog.innerText()).includes(m2.grant))
    await dialog.getByRole('button', { name: 'Done' }).click()
    await page.waitForTimeout(1500)
    check('M2 reveal closed, no token on the page', (await page.getByRole('dialog').count()) === 0 && await noToken())
    check('M2 list shows the grant live', liveIds().includes(m2.grant) && await panel.getByText(`${m2.grant.slice(0, 8)}…`).isVisible())

    // M3
    await revokeAll()
    await page.waitForTimeout(1000)
    check('M3 grant revoked (UI and list)', await panel.getByText('revoked', { exact: true }).first().isVisible() && !liveIds().includes(m2.grant))

    // M4
    const issuesBefore = log.filter(c => c.action === 'issue').length
    await issueRead()
    await page.waitForTimeout(1000)
    await section.getByRole('button', { name: 'Use a different account' }).click()
    await waitFor(() => log.filter(c => c.action === 'issue').length > issuesBefore, 20_000)
    await page.waitForTimeout(7000)
    const m4 = log.filter(c => c.action === 'issue').at(-1)
    check('M4 superseded issue still reached E2E (201, grant written)', m4.status === 201 && Boolean(m4.grant), `${m4.status} ${m4.error ?? ''}`)
    check('M4 no dialog and no token anywhere after the switch', (await page.getByRole('dialog').count()) === 0 && await noToken())
    check('M4 panel gone after the switch', (await panel.count()) === 0)

    // M5
    await verify()
    await page.waitForTimeout(1500)
    check('M5 re-verified: the M4 grant is listed live, no token', liveIds().includes(m4.grant) && await noToken())
    console.log(`      M5 unclear-answer note shown: ${await panel.getByText(/did not get a clear answer|may have created a credential/).count() > 0}`)
    await revokeAll()
    await panel.getByRole('button', { name: 'Refresh' }).click()
    await page.waitForTimeout(2000)
    check('M5 no live grant left after revoke + refresh', liveIds().length === 0 && (await panel.getByRole('button', { name: 'Revoke', exact: true }).count()) === 0)

    // M6
    await section.getByRole('button', { name: 'Use a different account' }).click()
    await section.getByLabel('Email address for your verified account').fill(email)
    await section.getByRole('button', { name: 'Send me a code' }).click()
    await section.getByLabel('Verification code').waitFor({ timeout: 20_000 })
    await page.reload()
    await section.waitFor({ timeout: 20_000 })
    check('M6 reload mid-verify: invite kept, section starts over with no account',
      new URL(page.url()).searchParams.get('token') === deal.invite
      && await section.getByLabel('Email address for your verified account').isVisible()
      && (await section.getByText('Signed in as').count()) === 0)
  } finally {
    const grants = [...new Set(log.filter(c => c.grant).map(c => c.grant))]
    console.log(`credential calls: ${JSON.stringify(log)}`)
    await browser.close()
    await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, { method: 'POST', headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${owner.access_token}` } }).catch(() => {})
    console.log(`\n${results.filter(r => r.ok).length}/${results.length} PASS. E2E rows: contract ${deal.id}; grants: ${grants.join(', ') || 'none'}`)
  }
}

try {
  if (DRIVE) await drive()
  else if (MANUAL) await manual()
  else await automated()
} catch (e) {
  console.error(`STOP: ${e.message}`)
  process.exit(1)
}
