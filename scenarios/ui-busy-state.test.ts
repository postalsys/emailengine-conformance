// A slow action shows a busy button and a repeat submit is dropped, in a browser, ported from EmailEngine's
// pages-ui-busy-state e2e spec and rewritten on roles and accessible names. The original also checked the spinner's
// CSS class; here busy is what an operator and assistive technology observe: the pressed button is disabled until the
// answer arrives. A POST answered with 204 leaves the page alone, so the busy state stays on screen and the recorded
// requests prove a repeat submit never left the browser. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { adminLogin, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import crypto from 'node:crypto';
import { waitUntil } from '../src/fixtures/poll.ts';

let instance: Instance;
let browser: AdminBrowser;
// approving an MCP client takes a signed-in admin, so the instance gets a password
const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

before(async () => {
    instance = await startInstance();
    // a hosted form link is built on the Service URL
    assert.equal((await instance.api('POST', '/v1/settings', { serviceUrl: instance.baseUrl })).status, 200);
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
});

/** A page signed in to the admin UI */
async function adminPage(): Promise<Page> {
    const page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
    return page;
}

after(async () => {
    await browser?.close();
    await instance?.stop();
});

/** Answers every POST to the URL with 204, which leaves the page as it is; resolves the request bodies seen */
async function stubPosts(page: Page, url: string): Promise<string[]> {
    const posts: string[] = [];
    await page.route(url, async route => {
        if (route.request().method() !== 'POST') {
            return route.continue();
        }
        posts.push(route.request().postData() || '');
        await route.fulfill({ status: 204 });
    });
    return posts;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 500));

test('an admin form: the submit button goes busy and a repeat submit is dropped', async () => {
    const page = await adminPage();
    const posts = await stubPosts(page, '**/admin/config/logging');
    await page.goto('/admin/config/logging');
    const save = page.getByRole('button', { name: 'Save changes' });
    await save.click();
    await waitUntil(async () => posts.length === 1, 'the form posted', 5000);
    assert.equal(await save.isDisabled(), true, 'the pressed button is busy');

    // Enter in a field submits the form again: it must not reach the server
    await page.getByRole('spinbutton', { name: 'Log storage limit (per account)' }).press('Enter');
    await settle();
    assert.equal(posts.length, 1, 'the repeat submit was dropped');

    // a fresh page submits again
    await page.reload();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await waitUntil(async () => posts.length === 2, 'the reloaded form posted', 5000);
    assert.deepEqual(browser.takeErrors(), []);
});

test('MCP consent: Approve goes busy and still posts its decision', async () => {
    const page = await adminPage();
    await page.goto('/admin/config/mcp');
    await page.getByRole('checkbox', { name: 'Enable the MCP endpoint' }).setChecked(true);
    await page.getByRole('checkbox', { name: 'Enable OAuth sign-in for MCP clients' }).setChecked(true);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.waitForLoadState('load');
    assert.equal(await page.getByRole('checkbox', { name: 'Enable OAuth sign-in for MCP clients' }).isChecked(), true);

    const redirectUri = `${instance.baseUrl}/admin`;
    const registered = await fetch(`${instance.baseUrl}/mcp/oauth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_name: 'UI busy state', redirect_uris: [redirectUri] })
    });
    assert.equal(registered.status, 201);
    const clientId = ((await registered.json()) as { client_id: string }).client_id;
    const authorize = `/admin/mcp/authorize?${new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        state: 'ui-busy-state',
        code_challenge: 'a'.repeat(43),
        code_challenge_method: 'S256'
    })}`;

    const posts = await stubPosts(page, '**/admin/mcp/authorize');
    await page.goto(authorize);
    const approve = page.getByRole('button', { name: /^Approve/ });
    await approve.click();
    await waitUntil(async () => posts.length === 1, 'the decision posted', 5000);
    assert.equal(await approve.isDisabled(), true, 'Approve is busy');
    assert.equal(await page.getByRole('button', { name: /^Deny/ }).isDisabled(), true, 'Deny is off while Approve works');
    // the submitter's own name and value survive the busy state
    assert.equal(new URLSearchParams(posts[0]).get('decision'), 'approve');
    await page.unroute('**/admin/mcp/authorize');

    // approving for real returns an authorization code to the client
    await page.goto(authorize);
    await page.getByRole('button', { name: /^Approve/ }).click();
    await page.waitForURL(/[?&]code=/, { timeout: 15000 });
    assert.equal(new URL(page.url()).searchParams.get('state'), 'ui-busy-state');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the hosted setup form: Continue goes busy while the server looks the mail server up', async () => {
    const form = await instance.api('POST', '/v1/authentication/form', {
        account: 'ui-busy-state',
        name: 'Busy state',
        email: 'busy-state@example.com',
        redirectUrl: `${instance.baseUrl}/admin`
    });
    assert.equal(form.status, 200, JSON.stringify(form.body));
    const page = await browser.page();
    const posts = await stubPosts(page, '**/accounts/new/imap');
    await page.goto((form.body as { url: string }).url);
    await page.getByRole('textbox', { name: 'Password' }).fill('not-a-real-password');
    const go = page.getByRole('button', { name: 'Continue' });
    await go.click();
    await waitUntil(async () => posts.length === 1, 'the form posted', 5000);
    assert.equal(await go.isDisabled(), true, 'Continue is busy');
    await page.getByRole('textbox', { name: 'Password' }).press('Enter');
    await settle();
    assert.equal(posts.length, 1, 'the repeat submit was dropped');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the gateway connection test keeps its button busy for the round trip', async () => {
    const page = await adminPage();
    await page.goto('/admin/gateways/new');
    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    let calls = 0;
    await page.route('**/admin/gateways/test', async route => {
        calls++;
        await held;
        await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, message: 'Connection successful' }) });
    });
    await page.getByRole('textbox', { name: 'Server Address' }).fill('smtp.example.com');
    await page.getByRole('spinbutton', { name: 'Port' }).fill('587');
    const testButton = page.getByRole('button', { name: 'Test connection' });
    await testButton.click();
    await waitUntil(async () => calls === 1, 'the test was requested', 5000);
    assert.equal(await testButton.isDisabled(), true, 'busy while the test runs');
    release();
    await page.getByText('Connection successful').waitFor();
    assert.equal(await testButton.isEnabled(), true, 'enabled again once answered');
    assert.equal(calls, 1);
    assert.deepEqual(browser.takeErrors(), []);
});
