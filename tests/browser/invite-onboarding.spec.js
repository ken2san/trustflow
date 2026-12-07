// A first-time visitor who opens an invite link sees the intro first. Finishing
// or skipping it must leave them on that invite, not on an empty Home: the
// token has already been stripped from the address bar, so Home is a dead end
// (T438). A first visit with no link must still land on Home.
import { test, expect } from '@playwright/test';

const SUPABASE_ORIGIN = 'http://127.0.0.1:54399';
const INVITE = 'abcdef66-6666-4666-8666-66666666abcd';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};
const PREVIEW = {
  contract_id: '11111111-1111-4111-8111-111111111111',
  project_name: 'First Visit Deal',
  dod: ['Deliver the logo'],
  amount_jpy: null,
  amount_minor: 50000,
  currency: 'CAD',
  deadline: '2026-12-20',
  earner_display_name: 'Offline Owner',
  invited_hirer_email: 'friend@example.invalid',
  performed_by: 'creator',
};

// No `tf_onboarded`: this is a first visit. Only the invite preview answers.
async function installBackend(context) {
  await context.route(`${SUPABASE_ORIGIN}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (new URL(req.url()).pathname === '/functions/v1/validate-invite-token') {
      return route.fulfill({ status: 200, contentType: 'application/json', headers: CORS, body: JSON.stringify(PREVIEW) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', headers: CORS, body: '{}' });
  });
}

async function finishIntro(page) {
  for (let i = 0; i < 6; i += 1) {
    const next = page.getByRole('button', { name: /^(Next|Start protecting my work)$/ });
    if (!(await next.count())) return;
    await next.click();
  }
  throw new Error('the intro did not finish');
}

test('@flag-off a first-time invitee who finishes the intro lands on the invite', async ({ context }) => {
  await installBackend(context);
  const page = await context.newPage();
  await page.goto(`/?token=${INVITE}`);
  await expect(page.getByRole('button', { name: 'Next' })).toBeVisible();
  await finishIntro(page);
  await expect(page.getByRole('button', { name: /Review Agreement/ })).toBeVisible();
  await expect(page.getByText('No contracts yet')).toHaveCount(0);
});

test('@flag-off a first-time invitee who skips the intro lands on the invite', async ({ context }) => {
  await installBackend(context);
  const page = await context.newPage();
  await page.goto(`/?token=${INVITE}`);
  await page.getByRole('button', { name: /skip intro/i }).click();
  await expect(page.getByRole('button', { name: /Review Agreement/ })).toBeVisible();
});

test('@flag-off a first visit with no link still lands on Home after the intro', async ({ context }) => {
  await installBackend(context);
  const page = await context.newPage();
  await page.goto('/');
  await finishIntro(page);
  await expect(page.getByRole('heading', { name: 'Contracts' })).toBeVisible();
});
