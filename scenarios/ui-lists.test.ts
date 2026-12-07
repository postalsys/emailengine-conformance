// Filter pills on the lists besides accounts, and bulk delete on the access tokens list, in a browser, ported from
// EmailEngine's pages-lists e2e spec and rewritten on roles and accessible names. A pill travels pill -> query string
// -> the list's own listing, and a bulk delete travels the toolbar -> the dialog -> one request per token. The tokens
// come from the build's CLI, the gateway, account and suppression entries from the REST API. Runs without a license.

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import type { Page } from 'playwright';

import { startInstance, type Instance } from '../src/instance.ts';
import { openAdminBrowser, type AdminBrowser } from '../src/fixtures/browser.ts';

let instance: Instance;
let browser: AdminBrowser;

before(async () => {
    instance = await startInstance();
    for (const description of ['bulk first', 'bulk second', 'lists api']) {
        const issued = await instance.cli(['tokens', 'issue', '--scope', 'api', '--description', description]);
        assert.match(issued.stdout.trim(), /^[0-9a-f]{64}$/, issued.stderr || issued.stdout);
    }
    browser = await openAdminBrowser(instance.baseUrl);
});

after(async () => {
    await browser?.close();
    await instance?.stop();
});

const bodyRows = (page: Page) => page.getByRole('table').getByRole('rowgroup').nth(1).getByRole('row');

/** Opens a filter pill, ticks one option and applies it by clicking outside the menu */
async function applyPill(page: Page, pill: string, option: string) {
    await page.getByRole('button', { name: pill, exact: true }).click();
    await page.getByRole('dialog', { name: pill }).getByRole('checkbox', { name: option, exact: true }).check();
    await page.getByRole('heading', { level: 1 }).click();
}

test('the status pill narrows the gateways list', async () => {
    const created = await instance.api('POST', '/v1/gateway', { gateway: 'lists-gw', name: 'Lists gateway', host: '127.0.0.1', port: 9, secure: false });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const page = await browser.page();

    await page.goto('/admin/gateways?query=Lists');
    await page.getByText('Lists gateway').waitFor();
    // never used, so an Error filter hides it and a Not used filter shows it
    await page.goto('/admin/gateways?query=Lists&state=error');
    assert.equal(await page.getByText('Lists gateway').count(), 0);
    await page.goto('/admin/gateways?query=Lists');
    await applyPill(page, 'Status', 'Not used');
    await page.waitForURL(/state=unused/);
    assert.match(page.url(), /query=Lists/, 'the search is kept');
    await page.getByText('Lists gateway').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});

test('selected tokens are deleted in bulk after typing the word', async () => {
    const page = await browser.page();
    await page.goto('/admin/tokens?query=bulk');
    const rows = bodyRows(page).filter({ hasText: /bulk (first|second)/ });
    assert.equal(await rows.count(), 2);
    for (const box of await rows.getByRole('checkbox').all()) {
        await box.check();
    }
    const bar = page.getByRole('toolbar', { name: 'Bulk actions' });
    assert.match((await bar.textContent()) || '', /2\s*selected/);
    await bar.getByRole('button', { name: 'Delete' }).click();
    const confirm = page.getByRole('textbox', { name: 'Type delete to confirm' });
    await confirm.waitFor();
    const go = page.getByRole('button', { name: /^Delete 2 tokens$/ });
    assert.equal(await go.isDisabled(), true);
    await confirm.fill('delete');
    await go.click();
    await page.getByText('Deleted 2 tokens').waitFor();
    await page.getByRole('button', { name: 'Done' }).click();
    await page.waitForLoadState('load');
    await page.getByText('Deleted 2 tokens').waitFor({ state: 'hidden' });
    assert.equal(
        await bodyRows(page)
            .filter({ hasText: /bulk (first|second)/ })
            .count(),
        0
    );
    assert.deepEqual(browser.takeErrors(), []);
});

test('the scope pill narrows the tokens list and keeps the search', async () => {
    const page = await browser.page();
    await page.goto(`/admin/tokens?query=${encodeURIComponent('lists api')}`);
    assert.equal(await bodyRows(page).count(), 1);
    await applyPill(page, 'Scope', 'Metrics');
    await page.waitForURL(/scope=metrics/);
    await page.getByText(/No results for/).waitFor();
    // the pill's remove link drops the scope and keeps the search
    await page.getByRole('link', { name: 'Remove the Scope filter' }).click();
    await page.waitForURL(url => !/scope=/.test(url.search));
    assert.equal(await bodyRows(page).count(), 1);
    assert.deepEqual(browser.takeErrors(), []);
});

test('the reason pill narrows a suppression list', async () => {
    const created = await instance.api('POST', '/v1/account', {
        account: 'lists-sl',
        name: 'Suppression',
        email: 'sl@example.com',
        smtp: { host: '127.0.0.1', port: 9, secure: false }
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    for (const [recipient, reason] of [
        ['one@example.com', 'unsubscribe'],
        ['two@example.com', 'block']
    ]) {
        const res = await instance.api('POST', '/v1/blocklist/lists-sl-list', { account: 'lists-sl', recipient, reason });
        assert.equal(res.status, 200, JSON.stringify(res.body));
    }
    const page = await browser.page();
    await page.goto('/admin/suppression-lists/list/lists-sl-list');
    assert.equal(await bodyRows(page).count(), 2);
    await page.getByRole('button', { name: 'Reason', exact: true }).click();
    await page.getByRole('dialog', { name: 'Reason' }).getByRole('checkbox', { name: 'unsubscribe', exact: true }).check();
    await page.getByRole('dialog', { name: 'Reason' }).getByRole('button', { name: 'Apply' }).click();
    await page.waitForURL(/reason=unsubscribe/);
    assert.equal(await bodyRows(page).count(), 1);
    await page.getByText('one@example.com').waitFor();
    await page.getByText('1 suppressed address matches the filters').waitFor();
    assert.deepEqual(browser.takeErrors(), []);
});
