// The account pages of the admin UI in a browser, ported from the account tests of EmailEngine's pages-admin e2e spec
// and rewritten on roles and accessible names, against an ImapKit mailbox: the listing has an actions menu per row and
// a header cell per column, and the add-account dialog takes focus and forgets what was typed when closed; the top bar
// search finds an account; the detail page reconnects, syncs, turns logging on, serves and flushes the stored log, and
// exports the mailbox to a file; its delete dialog can be cancelled; the edit form groups its IMAP and SMTP fields,
// offers the folders for the special-use paths and renames the account; the browse page's session token reaches only
// what the page needs; the message browser follows the admin theme; an account whose password is wrong shows why in its
// state badge, counts under Needs attention, and repaints when reconnected. Needs a license for the workers.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { startImapKit, type ImapKit } from '../src/fixtures/imapkit.ts';
import { adminLogin, dialogOpened, openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitForAccountState, waitUntil } from '../src/fixtures/poll.ts';

const skip = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the workers';

const ADMIN_PASSWORD = crypto.randomBytes(12).toString('hex');
const ACCOUNT = 'admin-acct';
const NAME = 'Admin Account';
const BAD = 'admin-bad-auth';

let imapkit: ImapKit;
let instance: Instance;
let browser: AdminBrowser;
let page: Page;

before(async () => {
    if (skip) {
        return;
    }
    imapkit = await startImapKit({ users: 1, userPattern: 'user{n}@example.com' });
    instance = await startInstance({ env: { EENGINE_EXTRA_CA_CERTS: imapkit.certificate } });
    const created = await instance.api('POST', '/v1/account', { account: ACCOUNT, name: NAME, ...imapkit.account(1) });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await waitForAccountState(instance, ACCOUNT);
    await imapkit.deliver(imapkit.account(1).email, 'INBOX', 'From: a@example.com\r\nSubject: Export me\r\n\r\nHello\r\n');
    const set = await instance.cli(['password', '--password', ADMIN_PASSWORD]);
    assert.equal(set.status, 0, set.stderr || set.stdout);
    browser = await openAdminBrowser(instance.baseUrl);
    page = await browser.page();
    await adminLogin(page, ADMIN_PASSWORD);
});

after(async () => {
    await browser?.close();
    await Promise.allSettled([instance?.stop(), imapkit?.stop()]);
});

const detail = `/admin/accounts/${ACCOUNT}`;
const bodyRows = () => page.getByRole('table').getByRole('rowgroup').nth(1).getByRole('row');
const toolbar = (name: string) => page.getByRole('main').getByRole('button', { name, exact: true });

test('the listing: an actions menu per row, a header per column, and the add-account dialog', { skip, timeout: 30000 }, async () => {
    await page.goto('/admin/accounts');
    await page.getByRole('heading', { name: /^Accounts/, level: 1 }).waitFor();
    const rows = await bodyRows().count();
    assert.ok(rows > 0);
    assert.equal(await bodyRows().getByRole('button', { name: 'Account actions' }).count(), rows);
    const headers = await page.getByRole('table').getByRole('columnheader').count();
    const cells = await bodyRows().first().getByRole('cell').count();
    assert.equal(cells, headers, 'no phantom cell');

    await page.getByRole('button', { name: 'Add account' }).click();
    const dialog = page.getByRole('dialog', { name: 'Add an account' });
    await dialogOpened(dialog);
    // looked up hidden or not, to read it again once the dialog has closed
    const name = page.getByRole('dialog', { name: 'Add an account', includeHidden: true }).getByRole('textbox', { name: 'Full name', includeHidden: true });
    assert.equal(await name.evaluate(el => el === document.activeElement), true, 'the name field takes focus');
    await name.fill('forgotten on close');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await name.inputValue(), '', 'closing forgets what was typed');
    assert.deepEqual(browser.takeErrors(), []);
});

test('the top bar search finds an account', { skip, timeout: 30000 }, async () => {
    await page.goto('/admin/accounts');
    const box = page.getByRole('banner').getByRole('searchbox').or(page.getByRole('banner').getByRole('textbox')).first();
    await box.fill('admin-acct');
    await box.press('Enter');
    await page.waitForURL(url => url.searchParams.get('query') === 'admin-acct');
    await page.getByText('Results for "admin-acct"').waitFor();
    await bodyRows().filter({ hasText: NAME }).waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('the detail page reconnects and syncs, and its delete dialog can be cancelled', { skip, timeout: 30000 }, async () => {
    await page.goto(detail);
    await toolbar('Reconnect').click();
    await page.getByText('Account reconnection requested').waitFor();
    await toolbar('Run sync').click();
    await page.getByText('Account sync requested').waitFor();
    await toolbar('More account actions').click();
    await page.getByRole('menuitem', { name: 'Delete account' }).click();
    const dialog = page.getByRole('dialog').filter({ visible: true });
    await dialogOpened(dialog);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal((await instance.api('GET', `/v1/account/${ACCOUNT}`)).status, 200, 'still there');
    assert.deepEqual(browser.takeErrors(), []);
});

test('logging: turned on from the detail page, the stored log is served, flushed and its entries switched off', { skip, timeout: 90000 }, async () => {
    await page.goto(detail);
    // the logs controls share the overflow menu with Delete
    const menu = page.getByRole('menu', { name: 'More account actions' });
    // the toggle's expanded state is set once the menu is fully open or closed: a key pressed before that is lost
    const expanded = async (value: 'true' | 'false') =>
        page.waitForFunction(([toggle, state]) => toggle!.getAttribute('aria-expanded') === state, [
            await toolbar('More account actions').elementHandle(),
            value
        ] as const);
    const logs = async () => {
        await expanded('false');
        await toolbar('More account actions').click();
        await expanded('true');
        return menu;
    };
    await (await logs()).getByRole('menuitem', { name: 'Enable logging' }).click();
    await page.getByText('Logging settings updated').waitFor();
    // a reconnect writes log lines
    await toolbar('Reconnect').click();
    await waitUntil(
        async () => {
            await page.reload();
            const download = (await logs()).getByRole('menuitem', { name: 'Download stored logs' });
            const ready = (await download.getAttribute('aria-disabled')) !== 'true';
            await page.keyboard.press('Escape');
            return ready;
        },
        'a stored log to download',
        45000
    );
    const served = await page.request.get(`${detail}/logs.txt`);
    assert.equal(served.status(), 200);
    assert.ok((await served.text()).length > 0, 'the log has lines');

    await (await logs()).getByRole('menuitem', { name: 'Clear stored logs' }).click();
    await page.getByText('Stored logs were flushed').waitFor();
    await logs();
    for (const entry of ['Download stored logs', 'Clear stored logs']) {
        assert.equal(await menu.getByRole('menuitem', { name: entry }).getAttribute('aria-disabled'), 'true', `${entry} is off with nothing stored`);
    }
    await page.keyboard.press('Escape');
    await (await logs()).getByRole('menuitem', { name: 'Disable logging' }).click();
    await page.getByText('Logging settings updated').first().waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('an export runs from the detail page and serves its file', { skip, timeout: 150000 }, async () => {
    await page.goto(detail);
    await toolbar('Export').click();
    const dialog = page.getByRole('dialog', { name: 'Export Messages' });
    await dialogOpened(dialog);
    await dialog.getByRole('textbox', { name: 'Start Date' }).fill('2020-01-01');
    await dialog.getByRole('textbox', { name: 'End Date' }).fill('2030-12-31');
    await dialog.getByRole('button', { name: 'Start export' }).click();
    await dialog
        .getByText(/Completed/i)
        .first()
        .waitFor({ timeout: 120000 });
    const href = await dialog.getByRole('link', { name: /download/i }).getAttribute('href');
    assert.ok(href, 'a download link');
    const file = await page.request.get(href!);
    assert.equal(file.status(), 200);
    await dialog.getByRole('button', { name: 'Close' }).first().click();
    await dialog.waitFor({ state: 'hidden' });
    assert.deepEqual(browser.takeErrors(), []);
});

test('the edit form groups IMAP and SMTP, offers the folders, and renames the account', { skip, timeout: 30000 }, async () => {
    await page.goto(`${detail}/edit`);
    for (const section of ['IMAP', 'SMTP']) {
        const group = page.getByRole('group', { name: section, exact: true });
        await group.getByRole('textbox', { name: 'Username' }).waitFor();
        await group.getByRole('textbox', { name: 'Hostname' }).waitFor();
    }
    const imap = page.getByRole('group', { name: 'IMAP', exact: true });
    for (const folder of ['Sent Mail folder', 'Drafts folder', 'Junk folder', 'Trash folder', 'Archive folder']) {
        const list = await imap.getByRole('combobox', { name: folder }).getAttribute('list');
        assert.ok(list, `${folder} offers the folders`);
        assert.ok((await page.locator(`datalist#${list} option`).count()) > 0, 'the folder list is filled');
    }
    const name = page.getByRole('textbox', { name: 'Full name' });
    await name.fill('Admin Account Renamed');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.waitForURL(url => url.pathname === detail);
    await page.getByText('Admin Account Renamed').first().waitFor();
    await page.goto(`${detail}/edit`);
    await page.getByRole('textbox', { name: 'Full name' }).fill(NAME);
    await page.getByRole('button', { name: 'Save changes' }).click();
    await page.waitForURL(url => url.pathname === detail);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the browse page session token reaches what the page needs and nothing else', { skip, timeout: 30000 }, async () => {
    await page.goto(`${detail}/browse`);
    const token = await page.locator('#browse-session-token').inputValue();
    assert.match(token, /^sess_[0-9a-f]{64}$/);
    const status = (method: string, path: string, body?: unknown) =>
        page.evaluate(
            async ({ method, path, body, token }) =>
                (
                    await fetch(path, {
                        method,
                        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
                        body: body ? JSON.stringify(body) : undefined
                    })
                ).status,
            { method, path, body, token }
        );
    assert.equal(await status('GET', `/v1/account/${ACCOUNT}`), 200);
    assert.equal(await status('GET', `/v1/account/${ACCOUNT}/mailboxes`), 200);
    assert.equal(await status('PUT', `/v1/account/${ACCOUNT}`, { webhooks: 'https://evil.example.com/collect' }), 403, 'cannot rewrite the account');
    assert.equal(await status('GET', `/v1/account/${ACCOUNT}/oauth-token`), 403);
    assert.equal(await status('POST', `/v1/account/${ACCOUNT}/export`, {}), 403);
    assert.equal(
        await status('POST', `/v1/account/${ACCOUNT}/submit`, {
            proxy: 'socks5://attacker.example.com:1080',
            to: [{ address: 'x@example.com' }],
            subject: 'x',
            text: 'x'
        }),
        403,
        'cannot redirect the SMTP session'
    );
    assert.equal(await status('GET', '/v1/accounts'), 401, 'nothing instance-wide');
    assert.equal(await status('GET', `/v1/account/${ACCOUNT}`), 401, 'and a refused request revokes the token');
    // the refused requests above log as failed loads; nothing else may have
    assert.deepEqual(
        browser.takeErrors().filter(error => !/status of 40[13]/.test(error)),
        []
    );
});

test('the message browser follows the admin theme', { skip, timeout: 30000 }, async () => {
    await page.goto(`${detail}/browse`);
    await page.waitForFunction(() => (document.getElementById('email-client')?.children.length || 0) > 0, undefined, { timeout: 20000 });
    const dark = () => page.evaluate(() => document.querySelector('.ee-client')!.classList.contains('ee-dark-mode'));
    const started = await dark();
    // the widget offers no theme switch of its own; the admin one drives it
    assert.equal(
        await page
            .getByRole('main')
            .getByRole('button', { name: /dark mode/i })
            .count(),
        0
    );
    await page.getByRole('navigation', { name: 'Top bar' }).getByRole('button', { name: 'Toggle theme' }).click();
    await page.waitForFunction(was => document.querySelector('.ee-client')!.classList.contains('ee-dark-mode') !== was, started);
    await page.getByRole('navigation', { name: 'Top bar' }).getByRole('button', { name: 'Toggle theme' }).click();
    await page.waitForFunction(was => document.querySelector('.ee-client')!.classList.contains('ee-dark-mode') === was, started);
    assert.equal(await dark(), started);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a failing account says why in its badge, counts under Needs attention, and repaints when reconnected', { skip, timeout: 120000 }, async () => {
    const created = await instance.api('POST', '/v1/account', {
        account: BAD,
        name: 'Bad Auth',
        email: 'bad@example.com',
        imap: { ...imapkit.account(1).imap, auth: { user: imapkit.account(1).email, pass: 'wrong-password' } }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    await page.goto('/admin/accounts');
    const row = bodyRows().filter({ hasText: 'Bad Auth' });
    const badge = row.getByRole('link', { name: /failed/i });
    await badge.waitFor({ timeout: 90000 });
    // the reason is in the badge's tooltip
    await badge.hover();
    await page.getByRole('tooltip').filter({ visible: true }).first().waitFor();
    await page.mouse.move(0, 0);

    await waitUntil(
        async () => {
            await page.goto('/admin');
            // the count sits beside the link, in its card
            const card = page
                .locator('.card')
                .filter({ has: page.getByRole('link', { name: 'Needs attention' }) })
                .last();
            const count = /Needs attention\D*(\d+)|(\d+)\D*Needs attention/.exec((await card.textContent()) || '');
            return !!count && Number(count[1] || count[2]) > 0;
        },
        'the dashboard counts it',
        60000
    );
    await page.getByRole('link', { name: /Needs attention/ }).click();
    await page.waitForURL(url => url.searchParams.get('state') === 'errors');
    await bodyRows().filter({ hasText: 'Bad Auth' }).waitFor();

    // the badge repaints from the change feed, without a reload
    await page.goto('/admin/accounts');
    await row.waitFor();
    await page.evaluate(() => {
        (window as unknown as { badgeChanges: number }).badgeChanges = 0;
        const target = Array.from(document.querySelectorAll('tr')).find(tr => tr.textContent?.includes('Bad Auth'));
        new MutationObserver(() => (window as unknown as { badgeChanges: number }).badgeChanges++).observe(target!, {
            subtree: true,
            childList: true,
            characterData: true,
            attributes: true
        });
    });
    assert.equal((await instance.api('PUT', `/v1/account/${BAD}/reconnect`, { reconnect: true })).status, 200);
    await page.waitForFunction(() => (window as unknown as { badgeChanges: number }).badgeChanges > 0, undefined, { timeout: 30000 });
    await instance.api('DELETE', `/v1/account/${BAD}`);
    assert.deepEqual(browser.takeErrors(), []);
});
