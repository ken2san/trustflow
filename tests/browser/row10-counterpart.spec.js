// Offline browser regression harness for Row 10 Slice 3: the counterpart's
// agent credentials on the invite screen.
//
// Runs strictly offline against the row6 config's local Vite servers and a
// closed mock of the Supabase origin (`http://127.0.0.1:54399`). Any request
// to that origin not matched below is aborted and recorded as a failure.
//
// SCOPE BOUNDARY
// - Covers the real browser path: the counterpart's private client proving a
//   mailbox (OTP send, verify, live user), the verified-only panel, issue,
//   reveal, list and revoke on that client's bearer, switch account, a late
//   201, the unknown-outcome warning across a reload, and the flag gate.
// - T385: list and revoke on the accepted guest agreement page (no issue form),
//   and nothing at all there with the flag off.
// - Does NOT replace the E2E run against a real project (real OTP mail, C3,
//   the server's invite and distinct-owner checks, real RLS).

import { test, expect } from '@playwright/test';

const SUPABASE_ORIGIN = 'http://127.0.0.1:54399';
const OWNER_STORAGE_KEY = 'sb-127-auth-token';
const DEAL_ID = '11111111-1111-4111-8111-111111111111';
const INVITE = 'abcdef66-6666-4666-8666-66666666abcd';
const OWNER_ID = '44444444-4444-4444-8444-444444444444';
const OWNER_BEARER = `offline-access-token-${OWNER_ID}`;
const USERS = {
  'cp@example.invalid': '77777777-7777-4777-8777-777777777777',
  'other@example.invalid': '88888888-8888-4888-8888-888888888888',
};
const GRANT_ID = '33333333-3333-4333-8333-333333333333';
const SECRET = 'c'.repeat(64);
const TOKEN = `${GRANT_ID}.${SECRET}`;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

const PREVIEW = {
  contract_id: DEAL_ID,
  project_name: 'Row 10 Offline Deal',
  dod: ['Deliver the logo'],
  amount_jpy: null,
  amount_minor: 50000,
  currency: 'CAD',
  deadline: '2026-12-20',
  earner_display_name: 'Offline Owner',
  invited_hirer_email: 'cp@example.invalid',
  performed_by: 'creator',
};

// T385: the guest agreement page after acceptance. A version 1 body with no
// events is one the page reads (parseGuestEvidence); only the contract matters.
const GUEST_TOKEN = 'offline-guest-access-token';
const GUEST_EVIDENCE = {
  contract: {
    id: DEAL_ID, project_name: 'Row 10 Accepted Deal', dod: ['Deliver the logo'], amount_jpy: null,
    amount_minor: 50000, currency: 'CAD', deadline: '2026-12-20', state: 'accepted', performed_by: 'creator',
    earner_display_name: 'Offline Owner', viewer_role: 'receiver',
  },
  events: [],
  chain: { verified: true, truncated: false },
};

const reply = (route, body, status = 200) => route.fulfill({
  status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body),
});

function userFor(email) {
  return {
    id: USERS[email], aud: 'authenticated', role: 'authenticated', email,
    email_confirmed_at: '2026-11-30T00:00:00Z', is_anonymous: false,
  };
}

/**
 * The closed backend. `onIssue(ctx)` may answer an issue itself; `holdIssue`
 * parks the next issue until `releaseIssue()` is called.
 */
async function installBackend(context, { onIssue = null } = {}) {
  // Past the first-run overlay, as the owner specs do; it would cover the page.
  await context.addInitScript(() => { localStorage.setItem('tf_onboarded', '1'); });
  const calls = { credential: [], auth: [], unexpected: [], guest: [] };
  const sessions = new Map(); // bearer -> email
  const grants = new Map(); // issuer id -> rows
  let n = 0;

  await context.route(`${SUPABASE_ORIGIN}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const path = url.pathname;
    const bearer = (req.headers().authorization ?? '').replace(/^Bearer /, '');

    if (path === '/functions/v1/validate-invite-token') return reply(route, PREVIEW);
    if (path === '/functions/v1/guest-contract-events') {
      calls.guest.push(req.headers()['x-guest-access-token'] ?? null);
      return reply(route, GUEST_EVIDENCE);
    }

    if (path === '/auth/v1/otp') {
      calls.auth.push({ path, body: req.postDataJSON() });
      return reply(route, {});
    }
    if (path === '/auth/v1/verify') {
      const body = req.postDataJSON();
      calls.auth.push({ path, body });
      const user = userFor(body.email);
      const token = `cp-at-${++n}`;
      sessions.set(token, body.email);
      return reply(route, {
        access_token: token, token_type: 'bearer', expires_in: 3600,
        expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: `cp-rt-${n}`, user,
      });
    }
    if (path === '/auth/v1/user') {
      if (sessions.has(bearer)) return reply(route, userFor(sessions.get(bearer)));
      if (bearer === OWNER_BEARER) {
        return reply(route, { id: OWNER_ID, aud: 'authenticated', role: 'authenticated', email: 'owner@example.invalid', is_anonymous: false });
      }
      return reply(route, { message: 'Invalid JWT' }, 401);
    }
    if (path === '/auth/v1/logout') {
      calls.auth.push({ path, bearer });
      sessions.delete(bearer);
      return route.fulfill({ status: 204, headers: CORS });
    }
    if (path === '/rest/v1/contracts' || path === '/rest/v1/events' || path === '/rest/v1/runtime_snapshots') {
      return reply(route, []);
    }

    if (path === '/functions/v1/manage-entry-agent-credential') {
      const body = req.postDataJSON() ?? {};
      calls.credential.push({ action: body.action, bearer, body });
      const email = sessions.get(bearer);
      if (!email) return reply(route, { error: 'not_authorized' }, 403);
      const issuer = USERS[email];
      const rows = grants.get(issuer) ?? [];
      grants.set(issuer, rows);

      if (body.action === 'list') {
        return reply(route, { grants: rows, live_count: rows.filter(r => !r.revoked_at).length, inactive_omitted: 0 });
      }
      if (body.action === 'issue') {
        if (onIssue) return onIssue({ route, body, rows, issuer, reply });
        const row = {
          status: 'issued', id: GRANT_ID, contract_id: body.contract_id, issuer_id: issuer,
          issuer_kind: 'counterpart_account', scopes: body.scopes, created_at: new Date().toISOString(),
          expires_at: body.expires_at, revoked_at: null,
        };
        rows.push(row);
        return reply(route, { grant: row, secret: SECRET }, 201);
      }
      if (body.action === 'revoke') {
        const target = rows.find(r => r.id === body.id);
        if (target) target.revoked_at = new Date().toISOString();
        return reply(route, { status: 'revoked' });
      }
    }

    calls.unexpected.push(`${req.method()} ${path}`);
    return route.abort();
  });

  return { calls, grants };
}

async function seedOwnerSession(context) {
  const nowSec = Math.floor(Date.now() / 1000);
  const session = {
    access_token: OWNER_BEARER, refresh_token: `offline-refresh-token-${OWNER_ID}`, token_type: 'bearer',
    expires_in: 3600, expires_at: nowSec + 3600,
    user: { id: OWNER_ID, aud: 'authenticated', role: 'authenticated', email: 'owner@example.invalid', is_anonymous: false },
  };
  await context.addInitScript(({ key, value }) => {
    localStorage.setItem('tf_onboarded', '1');
    localStorage.setItem(key, JSON.stringify(value));
  }, { key: OWNER_STORAGE_KEY, value: session });
}

async function openInvite(page) {
  await page.goto(`/?token=${INVITE}`);
  await expect(page.getByText('Row 10 Offline Deal').first()).toBeVisible({ timeout: 15_000 });
}

function section(page) {
  return page.getByTestId('counterpart-entry');
}

async function verifyAs(page, email) {
  const form = section(page);
  const address = form.getByLabel('Email address for your verified account');
  await address.fill(email);
  await form.getByRole('button', { name: 'Send me a code' }).click();
  await form.getByLabel('Verification code').fill('12345678');
  await form.getByRole('button', { name: 'Confirm code' }).click();
  await expect(form.getByText(`Signed in as ${email}`)).toBeVisible();
}

function panelOf(page) {
  return section(page).getByRole('region', { name: 'Agent credentials' });
}

async function issueRead(page) {
  const panel = panelOf(page);
  await panel.getByLabel('Read deal & receipt').check();
  await panel.getByRole('button', { name: 'Issue credential' }).click();
}

test('@flag-off the invite screen mounts no counterpart section and calls nothing', async ({ context }) => {
  const { calls } = await installBackend(context);
  const page = await context.newPage();
  await openInvite(page);
  await expect(section(page)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Agent credentials' })).toHaveCount(0);
  expect(calls.credential).toEqual([]);
  expect(calls.auth).toEqual([]);
  expect(calls.unexpected).toEqual([]);
});

test('@flag-on verify, then issue and reveal, then list and revoke, on the counterpart client', async ({ context }) => {
  const { calls } = await installBackend(context);
  const page = await context.newPage();
  await openInvite(page);
  await expect(section(page)).toBeVisible();
  // No panel before an account is verified.
  await expect(panelOf(page)).toHaveCount(0);

  await verifyAs(page, 'cp@example.invalid');
  const panel = panelOf(page);
  await expect(panel).toBeVisible();
  await expect(panel.getByText(/act for your verified account cp@example\.invalid on this deal only/)).toBeVisible();
  await expect(panel.getByText('Accept the deal')).toBeVisible();

  await issueRead(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(TOKEN)).toBeVisible();
  const issue = calls.credential.find(c => c.action === 'issue');
  expect(issue.body).toMatchObject({ contract_id: DEAL_ID, issuer_kind: 'counterpart_account', invite: INVITE, scopes: ['read'] });
  await dialog.getByRole('button', { name: 'Done' }).click();

  await expect(panel.getByText('33333333…')).toBeVisible();
  await panel.getByRole('button', { name: 'Revoke' }).click();
  await expect(panel.getByText('revoked', { exact: true })).toBeVisible();
  // Exactly one issue and one revoke, in that order. Lists come around them;
  // the dev server's StrictMode mounts the panel twice, so the first session's
  // list is started and then discarded.
  const writes = calls.credential.map(c => c.action).filter(a => a !== 'list');
  expect(writes).toEqual(['issue', 'revoke']);
  expect(calls.credential.every(c => ['list', 'issue', 'revoke'].includes(c.action))).toBe(true);
  expect(calls.unexpected).toEqual([]);
});

test('@flag-on every credential call carries the counterpart bearer, never the owner session in the same browser', async ({ context }) => {
  await seedOwnerSession(context);
  const { calls } = await installBackend(context);
  const page = await context.newPage();
  await openInvite(page);
  await verifyAs(page, 'cp@example.invalid');
  await issueRead(page);
  await expect(page.getByRole('dialog').getByText(TOKEN)).toBeVisible();

  expect(calls.credential.length).toBeGreaterThanOrEqual(2);
  for (const call of calls.credential) {
    expect(call.bearer).toMatch(/^cp-at-\d+$/);
    expect(call.bearer).not.toBe(OWNER_BEARER);
  }
  // The owner's stored session is still the owner's.
  const stored = await page.evaluate(k => JSON.parse(localStorage.getItem(k) ?? 'null')?.access_token ?? null, OWNER_STORAGE_KEY);
  expect(stored).toBe(OWNER_BEARER);
  expect(calls.unexpected).toEqual([]);
});

test('@flag-on switching account clears an open reveal, and a late 201 after a switch is never shown', async ({ context }) => {
  let release = null;
  let issues = 0;
  const { calls } = await installBackend(context, {
    onIssue: async ({ route, body, rows, issuer, reply: answer }) => {
      issues += 1;
      if (issues === 2) await new Promise((resolve) => { release = resolve; });
      const row = {
        status: 'issued', id: GRANT_ID, contract_id: body.contract_id, issuer_id: issuer,
        issuer_kind: 'counterpart_account', scopes: body.scopes, created_at: new Date().toISOString(),
        expires_at: body.expires_at, revoked_at: null,
      };
      rows.push(row);
      return answer(route, { grant: row, secret: SECRET }, 201).catch(() => {});
    },
  });
  const page = await context.newPage();
  await openInvite(page);

  // An open reveal is cleared by a switch. The modal covers the page, so the
  // switch is dispatched as the click a script or a second control would make.
  await verifyAs(page, 'cp@example.invalid');
  await issueRead(page);
  await expect(page.getByRole('dialog').getByText(TOKEN)).toBeVisible();
  await section(page).getByRole('button', { name: 'Use a different account' }).dispatchEvent('click');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(TOKEN)).toHaveCount(0);
  await expect(panelOf(page)).toHaveCount(0);

  // A held issue, then a switch, then the 201 arrives: nothing is revealed.
  await verifyAs(page, 'cp@example.invalid');
  await issueRead(page);
  await expect.poll(() => typeof release).toBe('function');
  await section(page).getByRole('button', { name: 'Use a different account' }).click();
  await expect(panelOf(page)).toHaveCount(0);
  release();
  await page.waitForTimeout(500);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByText(TOKEN)).toHaveCount(0);
  expect(calls.unexpected).toEqual([]);
});

test('@flag-on a 500 on issue leaves a warning that returns after a reload for the same address only', async ({ context }) => {
  const { calls } = await installBackend(context, {
    onIssue: ({ route, reply: answer }) => answer(route, { error: 'issue_failed' }, 500),
  });
  const page = await context.newPage();
  await openInvite(page);
  await verifyAs(page, 'cp@example.invalid');
  await issueRead(page);
  const unclear = /did not get a clear answer/;
  await expect(panelOf(page).getByText(unclear)).toBeVisible();
  await expect(panelOf(page).getByRole('button', { name: 'Issue credential' })).toBeDisabled();

  // Reload: the private client is gone, so the account must be proved again.
  await page.reload();
  await expect(section(page)).toBeVisible({ timeout: 15_000 });
  await expect(panelOf(page)).toHaveCount(0);
  await verifyAs(page, 'cp@example.invalid');
  await expect(panelOf(page).getByText(unclear)).toBeVisible();

  // Another address on the same deal has no warning.
  await section(page).getByRole('button', { name: 'Use a different account' }).click();
  await verifyAs(page, 'other@example.invalid');
  await expect(panelOf(page)).toBeVisible();
  await expect(panelOf(page).getByText(unclear)).toHaveCount(0);
  await expect(panelOf(page).getByRole('button', { name: 'Issue credential' })).toBeDisabled(); // no scope selected yet
  await panelOf(page).getByLabel('Read deal & receipt').check();
  await expect(panelOf(page).getByRole('button', { name: 'Issue credential' })).toBeEnabled();
  expect(calls.unexpected).toEqual([]);
});

// ── T385: list and revoke after acceptance, on the guest agreement page ─────
function manageSection(page) {
  return page.getByTestId('counterpart-manage');
}

async function openAccepted(page) {
  await page.goto(`/?guest=${GUEST_TOKEN}`);
  await expect(page.getByText('Row 10 Accepted Deal').first()).toBeVisible({ timeout: 15_000 });
}

test('@flag-off the accepted guest page mounts no counterpart section and calls nothing', async ({ context }) => {
  const { calls } = await installBackend(context);
  const page = await context.newPage();
  await openAccepted(page);
  // The dev build's StrictMode may run the opening effect twice.
  expect(calls.guest.length).toBeGreaterThan(0);
  expect(calls.guest.every(t => t === GUEST_TOKEN)).toBe(true);
  await page.waitForTimeout(300);
  await expect(manageSection(page)).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Agent credentials' })).toHaveCount(0);
  expect(calls.credential).toEqual([]);
  expect(calls.unexpected).toEqual([]);
});

test('@flag-on after acceptance the counterpart lists and revokes their own credentials, with no issue form', async ({ context }) => {
  const { calls, grants } = await installBackend(context);
  grants.set(USERS['cp@example.invalid'], [{
    id: GRANT_ID, contract_id: DEAL_ID, issuer_kind: 'counterpart_account', scopes: ['read'],
    created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86_400_000).toISOString(), revoked_at: null,
  }]);
  const page = await context.newPage();
  await openAccepted(page);
  const form = manageSection(page);
  await expect(form).toBeVisible();
  await expect(form.getByText('Agent credentials you issued')).toBeVisible();
  await expect(page.getByTestId('counterpart-entry')).toHaveCount(0);

  await form.getByLabel('Email address for your verified account').fill('cp@example.invalid');
  await form.getByRole('button', { name: 'Send me a code' }).click();
  await form.getByLabel('Verification code').fill('12345678');
  await form.getByRole('button', { name: 'Confirm code' }).click();
  await expect(form.getByText('Signed in as cp@example.invalid')).toBeVisible();

  const panel = form.getByRole('region', { name: 'Agent credentials' });
  await expect(panel.getByText('33333333…')).toBeVisible();
  await expect(panel.getByText(/new ones cannot be issued from this page/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Issue credential' })).toHaveCount(0);
  await expect(panel.getByLabel('Read deal & receipt')).toHaveCount(0);

  await panel.getByRole('button', { name: 'Revoke' }).click();
  await expect(panel.getByText('revoked', { exact: true })).toBeVisible();

  const bearer = calls.credential[0].bearer;
  expect(bearer).toMatch(/^cp-at-/);
  expect(calls.credential.every(c => c.bearer === bearer)).toBe(true);
  expect(calls.credential.map(c => c.action)).not.toContain('issue');
  expect(calls.credential.find(c => c.action === 'revoke').body).toEqual({ action: 'revoke', contract_id: DEAL_ID, id: GRANT_ID });

  // Another address sees only its own (none): the server filters by issuer.
  await form.getByRole('button', { name: 'Use a different account' }).click();
  await expect(panel).toHaveCount(0);
  expect(calls.unexpected).toEqual([]);
});
