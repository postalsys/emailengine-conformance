// The queue browser in a browser, ported from EmailEngine's pages-queues e2e spec and rewritten on roles and accessible
// names: the overview with every queue's counts, the counts endpoint its pages poll, every state tab of every queue, the
// retired bull-board URLs, and a scheduled message that is sent now, fails, is offered for retry and removed; a waiting
// entry in a paused queue offering only its removal; the account page linking to its entries. The scheduled message
// needs the submit worker, so those tests need a license; the rest run without one.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Locator, Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { ciLicenseToken } from '../src/license.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';
import { waitUntil } from '../src/fixtures/poll.ts';

const licensed = ciLicenseToken() ? false : 'needs a license (EE_CI_LICENSE_TOKEN) for the submit worker';

const QUEUES = ['notify', 'submit', 'export'];
const STATES = ['waiting', 'active', 'delayed', 'failed', 'completed'];
const ACCOUNT = 'ui-queues';
const SEND_AT = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString();

let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    instance = await startInstance();
    browser = await openAdminBrowser(instance.baseUrl);
    if (!licensed) {
        // an account whose SMTP refuses at once, so a message sent now fails on its single attempt
        const created = await instance.api('POST', '/v1/account', {
            account: ACCOUNT,
            name: 'Queue browser',
            email: 'queue-browser@example.com',
            imap: false,
            smtp: { auth: { user: 'queue-browser@example.com', pass: 'secret' }, host: '127.0.0.1', port: 1, secure: false }
        });
        assert.equal(created.status, 200, JSON.stringify(created.body));
    }
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

async function queueMessage(subject: string, overrides: Record<string, unknown> = {}): Promise<string> {
    const res = await instance.api('POST', `/v1/account/${ACCOUNT}/submit`, {
        to: [{ address: 'nobody@example.com' }],
        subject,
        text: 'queued by the conformance suite',
        sendAt: SEND_AT,
        deliveryAttempts: 1,
        ...overrides
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return (res.body as { queueId: string }).queueId;
}

const bodyRows = (page: Page) => page.getByRole('table').getByRole('rowgroup').nth(1).getByRole('row');

/** Opens a row or page action menu and resolves the menu */
async function openMenu(scope: Locator | Page, toggle: string): Promise<Locator> {
    await scope.getByRole('button', { name: toggle }).click();
    const menu = scope.getByRole('menu');
    await menu.waitFor();
    return menu;
}

test('the overview lists every queue with its counts and links into them', async () => {
    const page = await browser.page();
    const response = await page.goto('/admin/queues');
    assert.equal(response?.status(), 200);
    for (const name of ['Webhooks', 'Outgoing messages', 'Exports']) {
        await page.getByRole('heading', { name }).getByRole('link', { name }).waitFor();
    }
    for (const state of ['Waiting', 'Active', 'Delayed', 'Failed', 'Completed']) {
        assert.equal(await page.getByRole('link', { name: new RegExp(`^\\d+ ${state}$`) }).count(), 3, `a ${state} count per queue`);
    }
    for (const name of QUEUES) {
        assert.equal(await page.locator(`a[href="/admin/queues/${name}?state=failed"]`).count(), 1, `${name} links to its failed entries`);
    }
    assert.deepEqual(browser.takeErrors(), []);
});

test('the counts endpoint the pages poll answers JSON for every queue', async () => {
    const page = await browser.page();
    await page.goto('/admin/queues');
    const body = (await page.evaluate(`fetch('/admin/queues/counts', { headers: { accept: 'application/json' } }).then(res => res.json())`)) as {
        queues: Record<string, { isPaused: boolean; counts: Record<string, number> }>;
    };
    for (const name of QUEUES) {
        assert.equal(typeof body.queues[name].isPaused, 'boolean');
        for (const state of STATES) {
            assert.equal(typeof body.queues[name].counts[state], 'number', `${name} ${state}`);
        }
    }
});

test('every queue page renders each state tab, and an unknown queue or state goes back to the overview', async () => {
    const page = await browser.page();
    for (const name of QUEUES) {
        for (const state of STATES) {
            const response = await page.goto(`/admin/queues/${name}?state=${state}`);
            assert.equal(response?.status(), 200, `${name}/${state}`);
            const current = page.getByRole('navigation', { name: 'Entries by state' }).locator('[aria-current="page"]');
            assert.match((await current.textContent()) || '', new RegExp(state, 'i'), `${name}: the ${state} tab is the current one`);
        }
    }
    await page.goto('/admin/queues/nope');
    await page.waitForURL(/\/admin\/queues$/);
    await page.goto('/admin/queues/submit?state=nope');
    await page.waitForURL(/\/admin\/queues$/);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the retired bull-board URLs redirect to the matching queue page', async () => {
    const page = await browser.page();
    await page.goto('/admin/bull-board');
    await page.waitForURL(/\/admin\/queues$/);
    await page.goto('/admin/bull-board/queue/Submission%20Queue%20-%20submit');
    await page.waitForURL(/\/admin\/queues\/submit$/);
});

test('a scheduled message is listed under Delayed, sent now, offered for retry and removed', { skip: licensed, timeout: 90000 }, async () => {
    const page = await browser.page();
    const subject = `ui queued ${Date.now()}`;
    const queueId = await queueMessage(subject);

    await page.goto(`/admin/queues/submit?state=delayed&account=${ACCOUNT}`);
    const row = bodyRows(page).filter({ hasText: subject });
    await row.waitFor();
    assert.match((await row.textContent()) || '', /Scheduled/);
    await page.getByText(`Entries for account "${ACCOUNT}"`).waitFor();
    await row.getByRole('link', { name: 'Open message' }).click();
    await page.waitForURL(new RegExp(`/admin/queues/submit/jobs/${queueId}$`));
    assert.match((await page.getByRole('heading', { level: 1 }).textContent()) || '', new RegExp(subject));

    await page.getByRole('button', { name: 'Send now' }).click();
    await page.getByText('runs at the next opportunity').waitFor();
    const failed = await waitUntil(
        async () => {
            const entry = (await instance.api('GET', `/v1/outbox/${queueId}`)).body as { state: string; attemptsMade: number };
            return entry.state === 'failed' && entry.attemptsMade > 0 && entry;
        },
        'the message was sent and failed',
        30000
    );
    assert.equal(failed.attemptsMade, 1);

    await page.goto(`/admin/queues/submit?state=failed&query=${encodeURIComponent(subject)}`);
    const listed = bodyRows(page).filter({ hasText: subject });
    assert.match((await listed.textContent()) || '', /Unreachable/);
    const rowMenu = await openMenu(listed, 'Entry actions');
    await rowMenu.getByRole('menuitem', { name: 'Retry' }).waitFor();
    // Open is an item of the same menu
    await rowMenu.getByRole('menuitem', { name: 'Open', exact: true }).click();
    await page.waitForURL(new RegExp(`/admin/queues/submit/jobs/${queueId}$`));
    await page.getByRole('button', { name: 'Retry' }).waitFor();

    const entryMenu = await openMenu(page, 'More entry actions');
    await entryMenu.getByRole('menuitem', { name: 'Remove from queue' }).click();
    const dialog = page.getByRole('dialog').filter({ hasText: subject });
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Remove' }).click();
    await page.waitForURL(/\/admin\/queues\/submit\?state=failed$/);
    await page.getByText('Removed the message from the queue').waitFor();
    assert.equal((await instance.api('GET', `/v1/outbox/${queueId}`)).status, 404);
    assert.deepEqual(browser.takeErrors(), []);
});

test('a waiting entry in a paused queue offers only its removal', { skip: licensed, timeout: 60000 }, async () => {
    const page = await browser.page();
    await page.goto('/admin/queues/submit');
    await page.getByRole('button', { name: 'Pause' }).click();
    await page.getByText('This queue is paused').waitFor();
    try {
        const subject = `ui waiting ${Date.now()}`;
        const queueId = await queueMessage(subject, { sendAt: undefined });
        await page.goto(`/admin/queues/submit/jobs/${queueId}`);
        assert.match((await page.getByRole('heading', { level: 1 }).textContent()) || '', new RegExp(subject));
        assert.equal(await page.getByRole('button', { name: 'Send now' }).count(), 0, 'a waiting entry is not sent now');

        await page.goto('/admin/queues/submit');
        const listed = bodyRows(page).filter({ hasText: subject });
        const rowMenu = await openMenu(listed, 'Entry actions');
        await rowMenu.getByRole('menuitem', { name: 'Remove' }).click();
        const dialog = page.getByRole('dialog').filter({ hasText: subject });
        await dialog.waitFor();
        await dialog.getByRole('button', { name: 'Remove' }).click();
        await page.waitForURL(/\/admin\/queues\/submit$/);
        await page.getByText('Removed the message from the queue').waitFor();
        assert.equal((await instance.api('GET', `/v1/outbox/${queueId}`)).status, 404);
        assert.deepEqual(browser.takeErrors(), []);
    } finally {
        await instance.api('PUT', '/v1/settings/queue/submit', { paused: false });
    }
});

test('the account page counts the waiting message and links to the filtered listing', { skip: licensed }, async () => {
    await queueMessage(`ui account card ${Date.now()}`);
    const page = await browser.page();
    await page.goto(`/admin/accounts/${ACCOUNT}`);
    await page.getByRole('link', { name: /waiting or scheduled/ }).click();
    await page.waitForURL(new RegExp(`/admin/queues/submit\\?account=${ACCOUNT}$`));
});
