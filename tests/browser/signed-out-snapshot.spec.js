// A signed-out visitor makes no runtime_snapshots request at all (T445/T447):
// the table admits `authenticated` only, and with no session the app's actor id
// is a device id, so any request could only be a wasted read or a 42501 write.
import { test, expect } from '@playwright/test';

const SUPABASE_ORIGIN = 'http://127.0.0.1:54399';
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
};

test('@flag-off a signed-out visit (intro, skip, Sign in) sends no runtime_snapshots request', async ({ context }) => {
  const snapshotCalls = [];
  await context.route(`${SUPABASE_ORIGIN}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    if (new URL(req.url()).pathname.includes('runtime_snapshots')) snapshotCalls.push(`${req.method()} ${req.url()}`);
    return route.fulfill({ status: 401, contentType: 'application/json', headers: CORS, body: '{"code":"42501"}' });
  });
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name: /skip intro/i }).click();
  await page.getByRole('button', { name: 'Sign in' }).first().click();
  await expect(page.getByLabel('Email address')).toBeVisible();
  // The save is debounced by 900 ms after each state change; wait past it.
  await page.waitForTimeout(2500);
  expect(snapshotCalls).toEqual([]);
});
