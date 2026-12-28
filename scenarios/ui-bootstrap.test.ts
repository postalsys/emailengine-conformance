// A fresh instance as an operator first meets it, ported from the bootstrap half of EmailEngine's happy-path e2e spec
// (the mail half, register an account, send and read it back, is the API scenarios' ground). No license and no admin
// password: the dashboard says authentication is off and offers to turn it on; the password set there protects the admin
// UI and opens it to the operator; the trial button asks the license server for a trial and, when it is refused, says
// why and leaves the instance unlicensed. The real license server would issue a signed trial license, which a test run
// cannot get, so only the refusal is played out (the fake license server refuses every trial).

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { adminLogin, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

let instance: Instance;
let browser: AdminBrowser;
let page: Page;

before(async () => {
    instance = await startInstance({ unlicensed: true });
    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

test('without a license the API refuses from the first request on, not some time after the start', async () => {
    const res = await instance.api('GET', '/v1/accounts');
    assert.equal(res.status, 403, JSON.stringify(res.body));
    assert.equal((res.body as { code: string }).code, 'LicenseRequired');
});

test('without a password the dashboard says so, and the password set from it protects the admin UI', { timeout: 60000 }, async () => {
    await page.goto('/admin');
    await page.getByText('Authentication not enabled').waitFor();
    await page.getByRole('link', { name: 'Enable authentication' }).click();
    await page.getByRole('heading', { name: 'Create password' }).waitFor();
    assert.equal(await page.getByRole('textbox', { name: 'Username' }).inputValue(), 'admin');
    await page.getByRole('textbox', { name: 'New password', exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole('textbox', { name: 'Confirm new password' }).fill(ADMIN_PASSWORD);
    await page.getByRole('button', { name: 'Create password' }).click();
    await page.waitForLoadState('load');

    // a browser without the session is sent to sign in
    const stranger = await browser.page();
    await stranger.goto('/admin');
    await stranger.waitForURL(url => url.pathname === '/admin/login');
    // where the password lets them in
    await adminLogin(stranger, ADMIN_PASSWORD);
    await stranger.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    await stranger.close();

    // creating the password signed the operator in, and the warning is gone
    await page.goto('/admin');
    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    assert.equal(await page.getByText('Authentication not enabled').count(), 0);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a refused trial says why, and the instance stays unlicensed', { timeout: 60000 }, async () => {
    await page.goto('/admin');
    await page.getByRole('button', { name: 'Start a 14-day trial' }).click();
    const asked = await instance.licenseServer.waitFor(request => request.method === 'POST' && request.path === '/licenses/trial', 15000);
    const sent = asked.json as { app?: string; version?: string; hostname?: string };
    assert.equal(sent.app, '@postalsys/emailengine-app');
    assert.match(sent.version || '', /^\d+\.\d+\.\d+/);
    assert.ok(sent.hostname, 'the request names the host');

    // the license server's own reason reaches the operator
    await page.getByText('Trials are not issued to test runs').waitFor({ timeout: 15000 });
    await page.getByRole('button', { name: 'Start a 14-day trial' }).waitFor();
    await page.reload();
    await page.getByText('License key missing').waitFor();
    // a refusal is an expected answer, not a page failure
    assert.deepEqual(
        browser.takeErrors().filter(error => !/status of 403/.test(error)),
        []
    );
});
