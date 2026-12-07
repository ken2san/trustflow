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

const STORAGE_KEY = 'sb-127-auth-token';
const USER_A = '44444444-4444-4444-8444-444444444444';
const USER_B = '55555555-5555-4555-8555-555555555555';
const sessionFor = (id) => ({
  access_token: `offline-access-token-${id}`, refresh_token: `offline-refresh-${id}`, token_type: 'bearer',
  expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: { id, aud: 'authenticated', role: 'authenticated', email: `${id.slice(0, 4)}@example.invalid`, is_anonymous: false },
});

// Signed in as A; every runtime_snapshots call is recorded with the actor it names.
async function signedInBackend(context) {
  const saves = [];
  await context.addInitScript(({ key, value }) => {
    localStorage.setItem('tf_onboarded', '1');
    if (!sessionStorage.getItem('seeded')) { localStorage.setItem(key, JSON.stringify(value)); sessionStorage.setItem('seeded', '1'); }
  }, { key: STORAGE_KEY, value: sessionFor(USER_A) });
  await context.route(`${SUPABASE_ORIGIN}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
    if (url.pathname === '/auth/v1/user') {
      const id = (req.headers().authorization ?? '').replace('Bearer offline-access-token-', '');
      return json(sessionFor(id).user);
    }
    if (url.pathname === '/rest/v1/runtime_snapshots') {
      if (req.method() === 'POST') { saves.push(req.postDataJSON()?.actor_id ?? null); return json({}, 201); }
      return json([]);
    }
    if (url.pathname.startsWith('/rest/v1/')) return json([]);
    return json({}, 404);
  });
  return saves;
}

async function broadcast(context, event, session) {
  const other = await context.newPage(); // another tab of the same origin
  await other.goto('/');
  await other.evaluate(({ key, event, session }) => new BroadcastChannel(key).postMessage({ event, session }), { key: STORAGE_KEY, event, session });
  await other.close();
}

async function changeState(page) {
  await page.getByRole('button', { name: /switch to/i }).first().click();
  await page.waitForTimeout(2500); // past the 800 ms mode switch and the 900 ms save debounce
}

test('@flag-off snapshot sync follows the live session: signed in, signed out in another tab, then another account', async ({ context }) => {
  const saves = await signedInBackend(context);
  const page = await context.newPage();
  await page.goto('/');
  await changeState(page);
  expect(saves.length).toBeGreaterThan(0);
  expect(new Set(saves)).toEqual(new Set([USER_A]));

  // Signed out elsewhere: nothing more is sent, under any id.
  await broadcast(context, 'SIGNED_OUT', null);
  const afterSignOut = saves.length;
  await changeState(page);
  expect(saves.slice(afterSignOut)).toEqual([]);

  // Another account signs in elsewhere: saves go out under it, never the old one.
  await broadcast(context, 'SIGNED_IN', sessionFor(USER_B));
  const afterSwitch = saves.length;
  await changeState(page);
  expect(saves.slice(afterSwitch).length).toBeGreaterThan(0);
  expect(new Set(saves.slice(afterSwitch))).toEqual(new Set([USER_B]));
});

test('@flag-off delayed snapshot load for A is discarded after switching to B, and B hydrates and saves', async ({ context }) => {
  const saves = [];
  const loads = [];
  let onALoadInFlight;
  const aLoadInFlight = new Promise((resolve) => { onALoadInFlight = resolve; });
  let releaseALoad;
  const aLoadReleased = new Promise((resolve) => { releaseALoad = resolve; });
  let delayedOnce = false;

  await context.addInitScript(({ key, value }) => {
    localStorage.setItem('tf_onboarded', '1');
    if (!sessionStorage.getItem('seeded')) { localStorage.setItem(key, JSON.stringify(value)); sessionStorage.setItem('seeded', '1'); }
  }, { key: STORAGE_KEY, value: sessionFor(USER_A) });

  await context.route(`${SUPABASE_ORIGIN}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = new URL(req.url());
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: CORS, body: JSON.stringify(body) });
    if (url.pathname === '/auth/v1/user') {
      const id = (req.headers().authorization ?? '').replace('Bearer offline-access-token-', '');
      return json(sessionFor(id).user);
    }
    if (url.pathname === '/rest/v1/runtime_snapshots') {
      if (req.method() === 'POST') { saves.push(req.postDataJSON()?.actor_id ?? null); return json({}, 201); }
      loads.push(url.searchParams.get('actor_id'));
      if (!delayedOnce && url.searchParams.get('actor_id') === `eq.${USER_A}`) {
        delayedOnce = true;
        onALoadInFlight();
        await aLoadReleased;
        return json([{
          payload: { hasOnboarded: false, mode: 'hirer', view: 'home' },
          created_at: new Date().toISOString(),
        }]);
      }
      return json([]);
    }
    if (url.pathname.startsWith('/rest/v1/')) return json([]);
    return json({}, 404);
  });

  const page = await context.newPage();
  await page.goto('/');
  await aLoadInFlight;

  // Switch the live session from A to B while A's remote snapshot load is still in flight.
  await broadcast(context, 'SIGNED_IN', sessionFor(USER_B));
  await page.waitForTimeout(300);

  // Now let A's stale snapshot resolve; it must not overwrite B's screen or trigger a save under A.
  releaseALoad();
  await page.waitForTimeout(2500);

  // A's snapshot was not applied: still onboarded, still in the default mode.
  await expect(page.getByRole('button', { name: /skip intro/i })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /switch to hire/i }).first()).toBeVisible();
  // Hydration completed for B: its own server copy was read, and B can save.
  expect(loads).toContain(`eq.${USER_B}`);
  const before = saves.length;
  await changeState(page);
  const after = saves.slice(before);
  expect(after.length).toBeGreaterThan(0);
  expect(new Set(after)).toEqual(new Set([USER_B]));
  expect(saves.filter((id) => id === USER_A)).toEqual([]);
});
