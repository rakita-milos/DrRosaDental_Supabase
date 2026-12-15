const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const user = { id: 42, email: 'synthetic@example.test', role: 'staff' };

async function setup(context, { permissions = [] } = {}) {
  let rejected = false;
  const sessionUser = { ...user, permissions };
  const session = { ...sessionUser, sessionId: 'synthetic-session',
    idleExpiresAt: new Date(Date.now() + 20 * 60000).toISOString(),
    sessionExpiresAt: new Date(Date.now() + 8 * 3600000).toISOString() };
  await context.addInitScript(value => {
    if (!sessionStorage.getItem('fixture-initialized')) {
      sessionStorage.setItem('fixture-initialized', '1');
      if (!localStorage.getItem('drrosa-session')) localStorage.setItem('drrosa-session', JSON.stringify(value));
    }
  }, session);
  await context.route('http://drrosa.test/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) {
      if (url.pathname === '/api/auth/logout') return route.fulfill({ json: { success: true } });
      if (url.pathname === '/api/auth/login') rejected = false;
      if (!rejected && url.pathname === '/api/auth/activity') {
        session.idleExpiresAt = new Date(Date.now() + 20 * 60000).toISOString();
      }
      if (url.pathname.startsWith('/api/auth/')) return route.fulfill({
        status: rejected ? 401 : 200,
        json: rejected ? { code: 'SESSION_ENDED' } : { ...session, user: sessionUser, serverTime: new Date().toISOString() },
      });
      return route.fulfill({ json: [] });
    }
    const file = path.resolve(root, '.' + url.pathname);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file)) return route.fulfill({ status: 404 });
    return route.fulfill({ path: file });
  });
  return {
    reject: () => { rejected = true; },
    setPermissions: permissions => { sessionUser.permissions = permissions; }
  };
}

test('staff can view the initial condition with its specific permission and keeps the session after revocation', async ({ page, context }) => {
  const session = await setup(context, { permissions: ['clinical:write'] });
  const patient = { id: 42, firstName: 'Test', lastName: 'Pacijent' };
  let initialConditionReads = 0;
  const otherClinicalReads = [];
  let denied = false;
  await page.route('**/api/patients', route => route.fulfill({ json: [patient] }));
  await page.route(/\/api\/patients\/42\/(clinical-chart|tooth-states)$/, route => {
    otherClinicalReads.push(route.request().url());
    return route.fulfill({ status: 403, json: { error: 'Permission required' } });
  });
  await page.route('**/api/patients/42/initial-condition', route => {
    initialConditionReads++;
    return denied
      ? route.fulfill({ status: 403, json: { error: 'Permission required' } })
      : route.fulfill({ json: [{ toothNumber: '11', notes: 'Sintetičko stanje' }] });
  });

  await page.goto('/src/pages/new-entry.html?patientId=42');
  await expect(page.locator('#patient-name')).toHaveValue('Test Pacijent');
  const button = page.getByRole('button', { name: 'Zatečeno stanje', exact: true });
  const accessNote = page.locator('#initial-condition-access-note');
  const summary = page.locator('#initial-condition-summary');
  await expect(button).toBeDisabled();
  await expect(accessNote).toHaveText('Nemate dozvolu za pregled zatečenog stanja.');
  await expect(accessNote).toBeVisible();
  expect(initialConditionReads).toBe(0);

  session.setPermissions(['patients:read', 'records:write', 'initial-condition:read']);
  await page.evaluate(() => window.DrRosaApi.verifySession());
  await expect(button).toBeEnabled();
  await expect(accessNote).toBeHidden();
  await button.click();
  await expect(summary).toContainText('Sintetičko stanje');

  session.setPermissions([]);
  denied = true;
  await button.click();
  await expect(page.locator('#save-status')).toHaveText('Nemate dozvolu za pregled zatečenog stanja.');
  await expect(summary).toBeEmpty();
  await expect(button).toBeDisabled();
  await expect(page).toHaveURL(/new-entry\.html/);
  expect(initialConditionReads).toBe(2);
  expect(otherClinicalReads).toEqual([]);
});

test('idle deadline warns then opens standard login, discards draft and allows login', async ({ page, context }) => {
  await setup(context);
  await page.clock.install();
  await page.goto('/src/pages/new-patient.html');
  await page.waitForFunction(() => Number.isFinite(window.DrRosaApi.getSession()?.clockOffsetMs));
  const initialDeadline = await page.evaluate(() => window.DrRosaApi.getSession().idleExpiresAt);
  await page.locator('#first-name').fill('Unsaved synthetic draft');
  // Advance the clock only after the activity response has updated the local deadline.
  await page.waitForFunction(previous => window.DrRosaApi.getSession()?.idleExpiresAt !== previous, initialDeadline);
  const remaining = await page.evaluate(() => {
    const { idleExpiresAt, clockOffsetMs } = window.DrRosaApi.getSession();
    return Date.parse(idleExpiresAt) - Date.now() - clockOffsetMs;
  });
  await page.clock.fastForward(remaining - 30000);
  await expect(page.locator('#drrosa-session-warning')).toBeVisible();
  await page.clock.fastForward(60000);
  await expect(page).toHaveURL(/login\.html\?reason=session-ended/);
  await expect(page.locator('#error-msg')).toContainText('Sesija je istekla');
  expect(await page.evaluate(() => localStorage.getItem('drrosa-session'))).toBeNull();
  await page.locator('#email').fill(user.email);
  await page.locator('#password').fill('synthetic-password');
  await page.locator('button[type=submit]').click();
  await expect(page).toHaveURL(/index\.html/);
  await page.goto('/src/pages/new-patient.html');
  await expect(page.locator('#first-name')).toHaveValue('');
});

test('confirmed server expiration sends both tabs to login', async ({ page, context }) => {
  const api = await setup(context);
  await page.goto('/src/pages/index.html');
  await page.goto('/src/pages/new-patient.html');
  const tab = await context.newPage();
  await tab.goto('/src/pages/new-patient.html');
  api.reject();
  await page.evaluate(() => window.DrRosaApi.verifySession()).catch(error => {
    if (!/Execution context was destroyed/.test(error.message)) throw error;
  });
  await expect(page).toHaveURL(/login\.html/);
  await expect(tab).toHaveURL(/login\.html/);
  await expect(tab.locator('#error-msg')).toContainText('Sesija je istekla');
  await page.goBack();
  await expect(page).toHaveURL(/login\.html/);
});

test('manual logout sends both tabs to login', async ({ page, context }) => {
  await setup(context);
  await page.goto('/src/pages/index.html');
  const tab = await context.newPage();
  await tab.goto('/src/pages/index.html');
  await page.locator('#logout-btn').click();
  await expect(page).toHaveURL(/login\.html/);
  await expect(tab).toHaveURL(/login\.html/);
  expect(await tab.evaluate(() => localStorage.getItem('drrosa-session'))).toBeNull();
});

test('absolute deadline warns then redirects on a narrow screen', async ({ page, context }) => {
  await setup(context);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.install();
  await page.goto('/src/pages/index.html');
  await page.evaluate(() => {
    const session = window.DrRosaApi.getSession();
    session.sessionExpiresAt = new Date(Date.now() + 3000).toISOString();
    localStorage.setItem('drrosa-session', JSON.stringify(session));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
  });
  await expect(page.locator('#drrosa-session-warning')).toContainText('maksimalnog trajanja');
  await page.clock.fastForward(4000);
  await expect(page).toHaveURL(/login\.html/);
  await expect(page.locator('#login-form')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
});

test('restored page with removed session redirects to login', async ({ page, context }) => {
  await setup(context);
  await page.goto('/src/pages/index.html');
  await page.evaluate(() => {
    localStorage.removeItem('drrosa-session');
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await expect(page).toHaveURL(/login\.html/);
  await expect(page.locator('#login-form')).toBeVisible();
});
