// The admin UI's shell in a browser, ported from the shell tests of EmailEngine's pages-admin e2e spec and rewritten on
// roles and accessible names: the sidebar is the Main navigation and its Configuration group folds; the top bar's user
// menu, theme toggle and the toast helper work; the dashboard's period links, add-account dialog and software versions;
// the copy buttons fall back when the Clipboard API is missing; the retired swagger page sends old deep links to the
// reference; the add-account dialog leads to the signed hosted form; an unknown admin path is a themed 404; on a phone
// the sidebar is a drawer; a signed-out visitor is sent to sign in; the public index and license pages render. No license
// needed.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');

let instance: Instance;
let browser: AdminBrowser;
let page: Page;

before(async () => {
    instance = await startInstance();
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

const main = () => page.getByRole('navigation', { name: 'Main' });

test('the sidebar is the Main navigation, and its Configuration group folds', { timeout: 30000 }, async () => {
    await page.goto('/admin');
    for (const name of ['Dashboard', 'Accounts', 'Webhook Routes']) {
        await main().getByRole('link', { name, exact: true }).waitFor();
    }
    await page
        .getByRole('contentinfo')
        .getByText(/Postal Systems/)
        .waitFor();
    const general = main().getByRole('link', { name: 'General', exact: true });
    assert.equal(await general.isVisible(), false);
    await main().getByRole('button', { name: 'Configuration' }).click();
    await general.waitFor();
    await main().getByRole('button', { name: 'Configuration' }).click();
    await general.waitFor({ state: 'hidden' });
    assert.deepEqual(browser.takeErrors(), []);
});

test('the top bar: the user menu opens, the theme toggle persists, and a toast comes and goes', { timeout: 30000 }, async () => {
    await page.goto('/admin');
    const topBar = page.getByRole('navigation', { name: 'Top bar' });
    const security = page.getByRole('menuitem', { name: 'Account security' });
    assert.equal(await security.isVisible(), false);
    await topBar.getByRole('button', { name: 'User menu' }).click();
    await security.waitFor();
    await page.keyboard.press('Escape');

    const theme = () => page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await topBar.getByRole('button', { name: 'Toggle theme' }).click();
    assert.equal(await theme(), 'dark');
    await page.reload();
    assert.equal(await theme(), 'dark', 'the choice survives a reload');
    await topBar.getByRole('button', { name: 'Toggle theme' }).click();
    assert.equal(await theme(), 'light');

    await page.evaluate(() => (window as unknown as { showToast(text: string, icon: string): void }).showToast('conformance toast', 'info'));
    const toast = page.getByText('conformance toast');
    await toast.waitFor();
    await toast.waitFor({ state: 'detached', timeout: 10000 });
    assert.deepEqual(browser.takeErrors(), []);
});

test('the dashboard: stat cards, period links, the add-account dialog and the software versions', { timeout: 30000 }, async () => {
    await page.goto('/admin');
    await page.getByRole('heading', { name: 'Dashboard', level: 1 }).waitFor();
    for (const card of ['Total accounts', 'Needs attention', 'Webhooks queue']) {
        await page.getByText(card).first().waitFor();
    }
    await page.getByRole('link', { name: '1h', exact: true }).click();
    await page.waitForURL(url => url.searchParams.get('seconds') === '3600');
    await page.getByText('New emails', { exact: true }).waitFor();
    await page.getByRole('link', { name: '24h', exact: true }).click();
    await page.waitForURL(url => url.pathname === '/admin' && !url.search);

    await page.getByRole('button', { name: 'Add account', exact: true }).click();
    const dialog = page
        .getByRole('dialog')
        .filter({ has: page.getByRole('textbox') })
        .filter({ visible: true });
    await dialogOpened(dialog);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    const imapflow = page.getByText('ImapFlow');
    assert.equal(await imapflow.isVisible(), false, 'the versions start folded');
    await page.getByText('Software versions').click();
    await imapflow.waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a copy button falls back to execCommand without the Clipboard API', { timeout: 30000 }, async () => {
    const fallback = await browser.page();
    await fallback.addInitScript(() => {
        Object.defineProperty(window.navigator, 'clipboard', { value: undefined });
        const calls: { cmd: string; value: string | null }[] = [];
        (window as unknown as { copyCalls: typeof calls }).copyCalls = calls;
        const original = document.execCommand.bind(document);
        document.execCommand = (cmd: string) => {
            const active = document.activeElement as HTMLInputElement | null;
            calls.push({ cmd, value: active && 'value' in active ? active.value : null });
            return original(cmd);
        };
    });
    await adminLogin(fallback, ADMIN_PASSWORD);
    await fallback.goto('/admin/tokens');
    // the token ids on the listing carry copy buttons
    const copy = fallback.getByRole('button', { name: 'Copy Token ID' }).first();
    await copy.click();
    const calls = await fallback.evaluate(() => (window as unknown as { copyCalls: { cmd: string; value: string | null }[] }).copyCalls);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'copy');
    assert.match(calls[0].value || '', /^[0-9a-f]{64}$/, 'the token id is what was copied');
    await fallback.close();
    assert.deepEqual(browser.takeErrors(), []);
});

test('the retired swagger page sends old deep links to the reference', { timeout: 60000 }, async () => {
    await page.goto('/admin/swagger#/Account/postV1Account');
    await page.waitForURL(url => url.pathname === '/admin/reference/account' && url.hash === '#postV1Account', { timeout: 20000 });
    await page.locator('#postV1Account').waitFor();
    await page.goto('/admin/swagger#/Service%20Settings/getV1Settings');
    await page.waitForURL(url => /^\/admin\/reference\/[a-z-]+$/.test(url.pathname) && url.hash === '#getV1Settings', { timeout: 20000 });
    await page.goto('/admin/swagger');
    await page.waitForURL(url => url.pathname === '/admin/reference' && !url.hash, { timeout: 20000 });
    await page.goto('/admin/swagger#/Nope/getV1DoesNotExist');
    await page.waitForURL(url => url.pathname === '/admin/reference', { timeout: 20000 });
    assert.deepEqual(browser.takeErrors(), []);
});

test('the add-account dialog leads to the signed hosted form', { timeout: 30000 }, async () => {
    await page.goto('/admin/accounts');
    await page
        .getByRole('button', { name: /Add account/ })
        .first()
        .click();
    const dialog = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(dialog);
    await dialog.getByRole('textbox').first().fill('Conformance dialog');
    await dialog
        .getByRole('button', { name: /continue|next|add|connect/i })
        .last()
        .click();
    await page.waitForURL(url => url.pathname === '/accounts/new' && url.searchParams.has('data'));
    assert.deepEqual(browser.takeErrors(), []);
});

test('an unknown admin path is a themed page with a 404', { timeout: 30000 }, async () => {
    const response = await page.goto('/admin/definitely-not-a-page');
    assert.equal(response?.status(), 404);
    await page.getByRole('heading', { name: 'Something went wrong' }).waitFor();
    await page.getByRole('link', { name: 'Dashboard' }).first().waitFor();
    assert.deepEqual(
        browser.takeErrors().filter(error => !/status of 404/.test(error)),
        []
    );
});

test('on a phone the sidebar is a drawer', { timeout: 30000 }, async () => {
    const phone = await browser.page();
    await adminLogin(phone, ADMIN_PASSWORD);
    await phone.setViewportSize({ width: 390, height: 844 });
    await phone.goto('/admin');
    const dashboard = phone.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Dashboard' });
    assert.equal(await dashboard.isVisible(), false);
    await phone.getByRole('button', { name: 'Open menu' }).click();
    await dashboard.waitFor();
    await phone.getByRole('complementary', { name: 'Sidebar' }).getByRole('button', { name: 'Close' }).click();
    await dashboard.waitFor({ state: 'hidden' });
    await phone.close();
    assert.deepEqual(browser.takeErrors(), []);
});

test('a signed-out visitor is sent to sign in, and the public pages render', { timeout: 30000 }, async () => {
    const visitor = await browser.page();
    await visitor.goto('/admin');
    await visitor.waitForURL(url => url.pathname === '/admin/login');
    await visitor.getByRole('textbox', { name: 'Username' }).waitFor();
    await visitor.getByRole('textbox', { name: 'Password' }).waitFor();

    await visitor.goto('/');
    await visitor.getByRole('img', { name: 'EmailEngine' }).first().waitFor();
    await visitor.getByRole('link', { name: 'Manage EmailEngine' }).waitFor();
    await visitor
        .getByText(/Postal Systems/)
        .first()
        .waitFor();
    await visitor.goto('/license.html');
    await visitor.getByRole('img', { name: 'EmailEngine' }).first().waitFor();
    assert.ok(((await visitor.locator('body').textContent()) || '').length > 500, 'the license text is there');
    await visitor.close();
    assert.deepEqual(browser.takeErrors(), []);
});
