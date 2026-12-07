// The accounts list's filter pills and bulk actions in a browser, ported from EmailEngine's pages-accounts e2e spec and
// rewritten on roles and accessible names. A filter travels pill -> query string -> the listing, and a bulk action
// travels the toolbar -> the confirmation dialog -> one request per account -> the outcome list, so only a browser shows
// the chain agreeing. Accounts are registered over the REST API under a domain of their own. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

const DOMAIN = 'bulk.example.com';
const SMTP = { host: '127.0.0.1', port: 9, secure: false, auth: { user: 'u', pass: 'p' } };
// an IMAP account the worker cannot reach: port 9 refuses at once
const ACCOUNTS = [
    { account: 'bulk-imap', name: 'Bulk IMAP', email: `imap@${DOMAIN}`, imap: SMTP, smtp: SMTP },
    { account: 'bulk-smtp', name: 'Bulk SMTP', email: `smtp@${DOMAIN}`, smtp: SMTP },
    { account: 'bulk-sub', name: 'Bulk Subdomain', email: `sub@eu.${DOMAIN}`, smtp: SMTP },
    // must never match: the domain is only a suffix of its own
    { account: 'bulk-other', name: 'Bulk Other', email: `other@not${DOMAIN}`, smtp: SMTP }
];

let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    instance = await startInstance();
    for (const data of ACCOUNTS) {
        const created = await instance.api('POST', '/v1/account', data);
        assert.equal(created.status, 200, JSON.stringify(created.body));
    }
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

// the body rows of the accounts table
const rows = (page: Page) => page.getByRole('table').getByRole('rowgroup').nth(1).getByRole('row');

async function waitForUrl(page: Page, pattern: RegExp) {
    await page.waitForURL(pattern, { timeout: 10000 });
}

test('the domain pill lists the domain and its subdomains only', async () => {
    const page = await browser.page();
    await page.goto('/admin/accounts');
    await page.getByRole('button', { name: 'Domain', exact: true }).click();
    const menu = page.getByRole('dialog', { name: 'Domain' });
    await menu.getByRole('textbox', { name: 'Domain' }).fill(DOMAIN);
    await menu.getByRole('textbox', { name: 'Domain' }).press('Enter');
    await waitForUrl(page, new RegExp(`domain=${DOMAIN.replace(/\./g, '\\.')}`));

    assert.equal(await rows(page).count(), 3);
    assert.equal(await page.getByText(`other@not${DOMAIN}`).count(), 0);
    assert.ok(await page.getByRole('button', { name: `Domain: ${DOMAIN}, change filter` }).isVisible());
    // the heading counts the matches out of the whole
    assert.match((await page.getByRole('heading', { level: 1 }).textContent()) || '', /Accounts\s*3 of 4/);
    assert.deepEqual(browser.errors, []);
});

test('a pill applies when its menu closes, and Escape throws the change away', async () => {
    const page = await browser.page();
    const start = `/admin/accounts?domain=${DOMAIN}`;
    await page.goto(start);

    // Escape: nothing applied, and the box is unticked again for the next opening
    await page.getByRole('button', { name: 'Type', exact: true }).click();
    const smtpOnly = page.getByRole('dialog', { name: 'Type' }).getByRole('checkbox', { name: 'SMTP only' });
    await smtpOnly.check();
    await page.keyboard.press('Escape');
    // the menu has closed once its button reports it collapsed
    await page.getByRole('button', { name: 'Type', exact: true, expanded: false }).waitFor();
    assert.ok(page.url().endsWith(start), page.url());

    // reopened, the box is unticked again; a click elsewhere closes the menu and applies what was ticked
    await page.getByRole('button', { name: 'Type', exact: true }).click();
    assert.equal(await smtpOnly.isChecked(), false);
    await smtpOnly.check();
    await page.getByRole('heading', { level: 1 }).click();
    await waitForUrl(page, /type=sending/);
    assert.equal(await rows(page).count(), 2);

    // the pill's remove link drops only that filter
    await page.getByRole('link', { name: 'Remove the Type filter' }).click();
    await waitForUrl(page, new RegExp(`\\?domain=${DOMAIN.replace(/\./g, '\\.')}$`));
    assert.equal(await rows(page).count(), 3);
    assert.deepEqual(browser.errors, []);
});

test('pause skips what it does not apply to, and delete needs the word typed', async () => {
    const page = await browser.page();
    await page.goto(`/admin/accounts?domain=${DOMAIN}`);
    const bar = page.getByRole('toolbar', { name: 'Bulk actions' });
    assert.equal(await bar.isVisible(), false);
    await page.getByRole('checkbox', { name: 'Select all accounts on this page' }).check();
    await bar.waitFor({ state: 'visible' });
    assert.match((await bar.textContent()) || '', /3\s*selected/);

    // pause: a light confirmation naming the accounts, then the outcome
    await bar.getByRole('button', { name: 'Pause' }).click();
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /Pause 3 accounts/ }) });
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.getByRole('listitem').count(), 3);
    await dialog.getByRole('button', { name: /^Pause 3 accounts$/ }).click();
    const results = page.getByText('Paused 1 account');
    await results.waitFor({ state: 'visible' });
    assert.ok(await page.getByText('Skipped 2 accounts: Sends only, nothing to sync').isVisible());
    await page.getByRole('button', { name: 'Done' }).click();
    await page.waitForLoadState('load');
    await page.getByRole('dialog').filter({ hasText: 'Paused 1 account' }).waitFor({ state: 'hidden' });

    // delete: the button stays off until "delete" is typed
    await page.getByRole('checkbox', { name: 'Select all accounts on this page' }).check();
    await bar.getByRole('button', { name: 'Delete' }).click();
    const confirm = page.getByRole('textbox', { name: 'Type delete to confirm' });
    await confirm.waitFor({ state: 'visible' });
    const go = page.getByRole('button', { name: /^Delete 3 accounts$/ });
    assert.equal(await go.isDisabled(), true);
    await confirm.fill('delet');
    assert.equal(await go.isDisabled(), true);
    await confirm.fill('delete');
    assert.equal(await go.isEnabled(), true);
    await go.click();
    await page.getByText('Deleted 3 accounts').waitFor({ state: 'visible' });
    await page.getByRole('button', { name: 'Done' }).click();
    await page.waitForLoadState('load');
    await page.getByText('No accounts match the current filter.').waitFor({ state: 'visible' });
    assert.deepEqual(browser.errors, []);
});
